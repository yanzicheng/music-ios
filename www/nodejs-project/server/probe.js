'use strict'
/**
 * 播放地址可用性探测
 * 目的：第三方音源经常返回"试听片段"或 HTML 错误页，必须校验后再交给播放器，
 * 否则表现为"能播但只有几十秒"或"直接报错"。
 */
const { rawRequest } = require('./net')

// 各档位大致字节率（用于按时长估算最小合理体积）
// v3.20：补齐母带/空间音频档位，避免新档位回落到 128k 的宽松阈值而放过试听片段
const RATE = {
  '128k': 14 * 1024,
  '192k': 20 * 1024,
  '320k': 36 * 1024,
  flac: 55 * 1024,
  flac24bit: 100 * 1024,
  hires: 100 * 1024,     // Hi-Res：24bit/48~96kHz FLAC
  master: 105 * 1024,    // 母带
  jymaster: 110 * 1024,  // 臻品母带（比母带更高规格）
  atmos: 60 * 1024,      // 杜比全景声（E-AC3/AC-4 封装，码率低于无损）
  atmos_plus: 70 * 1024,
  dolby: 60 * 1024,
}

const AUDIO_CT = /^(audio\/|application\/(octet-stream|ogg|x-flac))/i

/**
 * Chromium（WebView 内 Audio / MediaSource）可解码的 MP4 音频编码四字码
 * 只认 AAC(mp4a)。E-AC3(ec-3)/AC3(ac-3)/AC4(ac-4)/ALAC/DTS 等一律解不了，
 * 表现为"进度条在走但没声音"或直接 error。这类地址必须在探测阶段判死并降级，
 * 绝不能因为标称 atmos/全景声就放行。
 */
const MP4_PLAYABLE = new Set(['mp4a'])

/** 从 m4a/mp4 首包里嗅探音频编码四字码（仅当 moov/stsd 落在首个 8KB 内才能看到） */
function mp4Codec(buf) {
  if (!buf || buf.length < 12) return ''
  if (buf.slice(4, 8).toString('latin1') !== 'ftyp') return ''
  const scan = buf.slice(0, Math.min(buf.length, 8192))
  const cands = ['ec-3', 'ac-3', 'ac-4', 'alac', 'dtsc', 'mp4a', 'fLaC', 'Opus']
  for (const c of cands) if (scan.indexOf(Buffer.from(c, 'latin1')) >= 0) return c
  return ''
}

function magicInfo(buf) {
  if (!buf || buf.length < 4) return { magic: '', audio: false }
  const h = buf.slice(0, 4).toString('latin1')
  let audio = false
  if (h === 'fLaC') audio = true
  else if (h === 'OggS') audio = true
  else if (h.startsWith('ID3')) audio = true
  else if (h.startsWith('RIFF')) audio = true
  else if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) audio = true // MPEG/AAC 帧同步
  else if (buf.slice(4, 8).toString('latin1') === 'ftyp') audio = true // m4a
  return { magic: h, audio }
}

/** 解析 FLAC STREAMINFO，返回真实采样率 / 声道 / 位深 */
function flacInfo(buf) {
  if (!buf || buf.length < 26 || buf.slice(0, 4).toString('latin1') !== 'fLaC') return null
  // 'fLaC' + 4 字节块头 + STREAMINFO 前 10 字节，其后 8 字节打包 sampleRate/channels/bits/totalSamples
  const o = 18
  const hi = buf.readUInt32BE(o)
  const lo = buf.readUInt32BE(o + 4)
  const sampleRate = Math.floor(hi / 4096) // hi >> 12
  const channels = ((hi >> 9) & 0x07) + 1
  const bitsPerSample = ((hi >> 4) & 0x1f) + 1
  const totalSamples = (hi & 0x0f) * 4294967296 + lo
  return { sampleRate, channels, bitsPerSample, totalSamples }
}

/**
 * @param {string} url
 * @param {{quality?:string, interval?:number, referer?:string, timeout?:number}} opts
 * @returns {Promise<{ok:boolean, reason?:string, total:number, contentType:string, magic:string}>}
 */
async function probePlayable(url, opts = {}) {
  const quality = opts.quality || '128k'
  const seconds = Number(opts.interval) > 0 ? Number(opts.interval) : 0
  const needBytes = seconds
    ? Math.max(300 * 1024, seconds * (RATE[quality] || RATE['128k']) * 0.5)
    : 700 * 1024

  let resp
  try {
    resp = await rawRequest(url, {
      method: 'get',
      headers: {
        Range: 'bytes=0-8191',
        Referer: opts.referer || 'https://www.kuwo.cn/',
        Accept: '*/*',
      },
      /* v3.19：探测只是取 8KB 首包校验魔数与体积，正常几十毫秒就回。
         旧值 12s 会让一个卡住的直链把整轮解析拖到超时（实测有探测 12s 才超时的音源），
         这里压到 3.2s，卡住的直接判不可用、立刻换下一个音源。 */
      timeout: opts.timeout || 3200,
    })
  } catch (e) {
    return { ok: false, reason: 'NET: ' + e.message, total: 0, contentType: '', magic: '' }
  }

  const status = resp.statusCode
  if (status >= 400) return { ok: false, reason: 'HTTP ' + status, total: 0, contentType: '', magic: '' }

  const ct = String(resp.headers['content-type'] || '').split(';')[0]
  const cr = String(resp.headers['content-range'] || '')
  let total = Number((cr.split('/')[1] || '').trim()) || 0
  if (!total) total = Number(resp.headers['content-length'] || resp.bytes || 0)

  if (/^text\//i.test(ct)) return { ok: false, reason: '返回 HTML/文本而非音频', total, contentType: ct, magic: '' }

  const { magic, audio } = magicInfo(resp.raw)
  // 加密封装（酷我 mgg/mflac 等）：content-type 为 octet-stream，但文件头不是任何已知音频魔数，
  // 浏览器解码器无法识别，表现为"能下载但播放失败"。实测这类直链必须判为不可用，
  // 否则会被 actualQuality 当成高码率无损，造成界面虚假标称。
  if (!audio && /^application\/octet-stream$/i.test(ct)) {
    return { ok: false, reason: '未知音频容器（第三方加密封装，无法解码播放）', total, contentType: ct, magic }
  }
  if (!audio && !AUDIO_CT.test(ct)) {
    return { ok: false, reason: '不是音频数据 (' + ct + ' ' + magic + ')', total, contentType: ct, magic }
  }
  /* v3.20：母带/全景声档位的容器嗅探。
     atmos 档位常见返回 E-AC3(ec-3)/AC4(ac-4) 封装的 m4a，Chromium 音频解码链不支持，
     播放表现为无声或直接 error；这里如实判死，让上层降级到 flac24bit/flac/320k，
     绝不靠"脚本声明了 atmos"就放行。 */
  const m4a = mp4Codec(resp.raw)
  if (m4a && !MP4_PLAYABLE.has(m4a)) {
    return {
      ok: false,
      reason: `容器编码 ${m4a.toUpperCase()}，Chromium 无法解码（全景声等封装需降级）`,
      total, contentType: ct, magic, mp4Codec: m4a,
    }
  }
  if (total < needBytes) {
    return { ok: false, reason: `体积不足(${(total / 1048576).toFixed(2)}MB < ${(needBytes / 1048576).toFixed(2)}MB)，疑似试听片段`, total, contentType: ct, magic }
  }
  const fi = magic === 'fLaC' ? flacInfo(resp.raw) : null
  return { ok: true, total, contentType: ct, magic, flac: fi, mp4Codec: m4a }
}

module.exports = { probePlayable, magicInfo, flacInfo, mp4Codec, RATE }
