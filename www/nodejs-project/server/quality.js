'use strict'
/**
 * 音质档位单一事实来源（服务端）
 * -----------------------------------------------------------
 * 背景：第三方洛雪音源脚本早已声明 jymaster(臻品母带) / master(母带) /
 * atmos(杜比全景声) / hires(Hi-Res) 等母带级档位，但服务端此前用一份只有
 * 4 档（128k/320k/flac/flac24bit）的白名单把脚本声明的档位全部过滤掉，
 * 取流永远停在 flac24bit。
 *
 * 本模块把全部档位集中在两张有序表里，白名单、降级链、候选排序、
 * 诊断统计、前端下拉全部以它为准，避免多处硬编码出现不一致：
 *   1) TIER_ORDER     —— 音质由好到差的全局顺序（母带/空间音频优先于 flac24bit）
 *   2) QUALITY_CHAINS —— 每个档位对应的降级链（取该档位在 TIER_ORDER 中的后缀）
 *
 * 约束（不可破坏）：
 *   - 档位只是"请求档位"，真实音质一律由 probe 实测（魔数/位深/体积）校正，
 *     母带档位不会因为标签就放行。
 *   - 严格无损（lossless）语义不变：只接受实测真 FLAC，有损冒充一律换源。
 */

/**
 * 全部档位（由好到差）
 * 母带级（jymaster / master）与空间音频（atmos_plus / atmos / dolby）
 * 一律排在 flac24bit 之前 —— 这是"先释放音源母带档位"的核心顺序约定。
 */
const TIER_ORDER = [
  'jymaster',   // 臻品母带（QQ音乐 最高档）
  'master',     // 母带
  'atmos_plus', // 杜比全景声 Plus
  'atmos',      // 杜比全景声
  'dolby',      // 部分脚本使用的 dolby 别名（语义等同 atmos）
  'hires',      // Hi-Res
  'flac24bit',
  'flac',
  '192k',
  '320k',
  '128k',
]

/** 母带 / 高解析类档位：实测只有 16bit FLAC 时视为"标称未达标" */
const MASTER_TIERS = new Set(['jymaster', 'master', 'hires'])

/** 空间音频类档位：Chromium 通常无法解码 E-AC3 封装，只能如实判死并降级 */
const SPATIAL_TIERS = new Set(['atmos', 'atmos_plus', 'dolby'])

/**
 * 允许从音源脚本声明中保留的档位白名单
 * （超出此表的声明仍会被过滤，避免未知自有格式混进取址流程）
 */
const DECLARABLE_QUALITYS = TIER_ORDER.concat(['jyeffect', 'sky'])

/**
 * 严格无损档位的降级链
 * 母带档位若实测为 24bit FLAC 同样算达标，但不含 atmos 类（多为不可解码容器）
 */
const LOSSLESS_CHAIN = ['jymaster', 'master', 'hires', 'flac24bit', 'flac']

/** 取某档位起的降级链（TIER_ORDER 后缀） */
function chainOf(quality) {
  const i = TIER_ORDER.indexOf(quality)
  return i < 0 ? null : TIER_ORDER.slice(i)
}

/** 档位 -> 降级链 */
const QUALITY_CHAINS = (() => {
  const map = {}
  for (const q of TIER_ORDER) map[q] = chainOf(q)
  // auto：从最高档一路往下试，能上母带就上母带，界面按实测真实标注
  map.auto = TIER_ORDER.slice()
  // lossless：严格无损
  map.lossless = LOSSLESS_CHAIN.slice()
  return map
})()

/**
 * 在降级链中为某音源挑出最高可用档位
 * @returns {{quality:string|null, rank:number}} rank 越小越好，未命中为 999
 */
function pickTier(chain, supported) {
  const list = supported || []
  const order = chain || TIER_ORDER
  for (let i = 0; i < order.length; i++) {
    if (list.includes(order[i])) return { quality: order[i], rank: i }
  }
  return { quality: null, rank: 999 }
}

/** 档位中文名（服务端提示 / 日志 / 诊断用） */
const TIER_LABEL = {
  jymaster: '臻品母带',
  master: '母带',
  atmos_plus: '杜比全景声 Plus',
  atmos: '杜比全景声',
  dolby: '杜比全景声',
  hires: 'Hi-Res',
  flac24bit: 'Hi-Res 24Bit',
  flac: '无损 FLAC',
  '192k': '较高 192K',
  '320k': '较高 320K',
  '128k': '标准 128K',
  auto: '自动',
  lossless: '严格无损',
}

module.exports = {
  TIER_ORDER,
  MASTER_TIERS,
  SPATIAL_TIERS,
  DECLARABLE_QUALITYS,
  LOSSLESS_CHAIN,
  QUALITY_CHAINS,
  chainOf,
  pickTier,
  TIER_LABEL,
}
