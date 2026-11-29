/* v66（build-27）：真机诊断日志（内存环形缓冲 + 一键导出）

   背景：build-25 / build-26 两轮都是"读代码推根因 → 改 → 出包"，但真机上
   「快进卡顿 / 歌词跟不上 / 黑屏暂停 / 退后台暂停」四个问题一个都没好，
   说明靠读代码推断根因这条路已经不可靠了。这一版不再猜，改成"把现场带回来"：
   把关键事件按时间戳记进 500 条环形缓冲，用户复现完点一下导出，就能拿到现场。

   记录范围（与需求一一对应）：
     - visibilitychange / pagehide / pageshow / focus / blur / cordova pause|resume
     - audio 元素事件：play / pause / waiting / stalled / error / playing / seeked /
       emptied / ended / loadedmetadata / durationchange / abort / suspend
       （每条带事件名、当前时间、readyState、networkState、src 前 80 字符、是哪个元素）
     - AudioContext.state 变化（由 audiofx.js 调 DiagLog 记录）
     - bgEl / liveEl 的切换（player.js 调 DiagLog 记录，带当前出声元素与后台模式）
     - seek 操作与对应请求（是否 206 / 416，由 server/index.js 在 Node 侧另存一份）
     - timeupdate 与歌词时钟的推进差值（每 3 秒一条，带 drift / clockAge）
     - AudioSession 相关原生回调（由 hooks/ios-avsession-patch.js 写到沙盒原生日志，
       导出时由 Node 侧合并进同一份文件）
     - 每 10 秒一条状态快照，便于对齐"哪一刻开始不对"

   纪律（性能优先，同步路径内禁止重操作）：
     - 只做字符串拼接 + 数组下标写入，不做 IO、不碰 DOM、不 JSON.stringify 大对象
     - 日志本身用 try/catch 包住，任何异常都不允许影响播放
     - 高频级别的事件（timeupdate / suspend）一律节流
*/
;(function () {
  'use strict'

  var CAP = 500          /* 环形缓冲容量：需求指定约 500 条 */
  var MAXLEN = 300       /* 单条正文上限，防止超长 src / error message 撑爆缓冲 */
  var buf = new Array(CAP)
  var head = 0
  var size = 0
  var seq = 0
  var t0 = (window.performance && window.performance.now) ? window.performance.now() : Date.now()
  var thr = {}
  var snapTimer = 0

  function p2(n) { return n < 10 ? '0' + n : '' + n }
  function p3(n) { return n < 10 ? ('00' + n) : (n < 100 ? ('0' + n) : ('' + n)) }

  function mono() {
    var p = (window.performance && window.performance.now) ? window.performance.now() : Date.now()
    return Math.round((p - t0) * 10) / 10
  }
  function wall() {
    var d = new Date()
    return p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds()) + '.' + p3(d.getMilliseconds())
  }
  function fmtT(v) {
    if (v === null || v === undefined) return '-'
    var n = Number(v)
    if (!isFinite(n)) return 'NaN'
    return (Math.round(n * 1000) / 1000).toFixed(3)
  }

  /* 唯一写入口：所有埋点都走这里 */
  function add(tag, msg) {
    try {
      var s = (msg === null || msg === undefined) ? '' : String(msg)
      if (s.length > MAXLEN) s = s.slice(0, MAXLEN) + '…'
      seq++
      buf[head] = '#' + seq + ' +' + mono() + 'ms ' + wall() + ' [' + tag + '] ' + s
      head = (head + 1) % CAP
      if (size < CAP) size++
    } catch (e) { /* 埋点不允许影响播放 */ }
  }

  /* 节流写入口：高频事件（timeupdate / suspend）用 */
  function addT(key, gap, tag, msg) {
    var t = Date.now()
    if (thr[key] && (t - thr[key]) < gap) return
    thr[key] = t
    add(tag, msg)
  }

  /* src 只保留前 80 字符：够看清是 /api/stream?songId=... 还是 blob:，又不至于占满缓冲 */
  function src80(el) {
    try {
      var s = (el && (el.currentSrc || el.src)) || ''
      if (!s) return '(empty)'
      if (s.indexOf('blob:') === 0 || s.indexOf('data:') === 0) return s.slice(0, 24) + '...(inline)'
      return s.length > 80 ? (s.slice(0, 80) + '…') : s
    } catch (e) { return '?' }
  }

  function elTag(el) {
    try {
      var P = window.Player
      if (P && P.el) return (P.el === el) ? 'LIVE' : 'IDLE'
      if (P && P.audio && P.audio === el) return 'LIVE'
      return el === el0() ? 'bg?' : '?'
    } catch (e) { return '?' }
  }

  function el0() {
    try { return document.getElementById('bgAudio') || null } catch (e) { return null }
  }

  function playerState() {
    try {
      var s = window.Player && window.Player.state
      if (!s) return null
      return s
    } catch (e) { return null }
  }

  function fxState() {
    try {
      if (window.AudioFX && AudioFX.diag) return AudioFX.diag()
    } catch (e) {}
    return null
  }

  /* 状态快照：一次性把"当前处于什么状态"压成一行，便于和事件流对齐 */
  /* bgMode 由 player.js 维护（AudioFX 不知道前后台通道），优先取 Player.lyricDiag()，
     再回落到 AudioFX.diag()，两边都没有时记 '-' */
  function bgModeOf(d) {
    try {
      if (d && d.bgMode !== undefined) return String(d.bgMode)
      if (window.Player && Player.lyricDiag) {
        var ld = Player.lyricDiag() || {}
        if (ld.bgMode !== undefined) return String(ld.bgMode)
      }
    } catch (e) {}
    return '-'
  }

  function snap(label) {
    var s = playerState() || {}
    var d = fxState() || {}
    var bg = bgModeOf(d)
    add('snap:' + (label || 't'), 'vis=' + (document.visibilityState || '?') +
      ' hid=' + (document.hidden ? 1 : 0) +
      ' playing=' + (s.playing ? 1 : 0) +
      ' t=' + fmtT(s.currentTime) +
      ' src=' + (s.url ? String(s.url).slice(0, 60) : '-') +
      ' fx=' + (d.enabled ? 1 : 0) + '/' + (d.attached ? 1 : 0) + '/' + (d.ctx || 'none') +
      ' bgMode=' + bg +
      ' el=' + elTag(window.Player && window.Player.el))
  }

  /* ---------------- audio 元素事件绑定 ---------------- */
  var EVS = ['play', 'pause', 'waiting', 'stalled', 'error', 'playing', 'seeked',
    'emptied', 'ended', 'loadedmetadata', 'durationchange', 'abort']

  function detail(el, ev) {
    var out = 't=' + fmtT(el.currentTime) +
      ' dur=' + fmtT(el.duration) +
      ' rs=' + el.readyState +
      ' ns=' + el.networkState +
      ' paused=' + (el.paused ? 1 : 0) +
      ' live=' + elTag(el) +
      ' src=' + src80(el)
    if (ev === 'error' && el.error) {
      out += ' err=' + el.error.code + (el.error.message ? (':' + String(el.error.message).slice(0, 60)) : '')
    }
    return out
  }

  function bindEl(el, name) {
    if (!el || el.__dgBound) return
    el.__dgBound = true
    EVS.forEach(function (ev) {
      el.addEventListener(ev, function () {
        try {
          add('a:' + name + '.' + ev, detail(el, ev))
          if (ev === 'waiting' || ev === 'stalled' || ev === 'pause' || ev === 'error') snap(ev)
        } catch (e) {}
      }, false)
    })
    /* timeupdate 只用来量"事件与歌词时钟差多少"，3 秒一条足够，避免刷爆缓冲 */
    el.addEventListener('timeupdate', function () {
      try {
        var s = playerState() || {}
        var st = Number(s.currentTime)
        var drift = isFinite(st) ? (el.currentTime - st) : NaN
        var ld = null
        try { if (window.Player && Player.lyricDiag) ld = Player.lyricDiag() } catch (e) {}
        addT('tu:' + name, 3000, 'a:' + name + '.timeupdate',
          'el=' + fmtT(el.currentTime) + ' state=' + fmtT(st) +
          ' drift=' + fmtT(drift) +
          ' clockAge=' + (ld && ld.clockAgeMs !== undefined ? Math.round(ld.clockAgeMs) : '-') +
          ' rs=' + el.readyState + ' src=' + src80(el))
      } catch (e) {}
    }, false)
  }

  /* ---------------- 可见性 / 生命周期 ---------------- */
  function bindGlobals() {
    try {
      document.addEventListener('visibilitychange', function () {
        add('vis', 'state=' + (document.visibilityState || '?') + ' hidden=' + (document.hidden ? 1 : 0))
        snap('vis')
      }, false)

      window.addEventListener('pagehide', function (e) {
        add('life:pagehide', 'persisted=' + (e && e.persisted ? 1 : 0))
        snap('pagehide')
      }, false)

      window.addEventListener('pageshow', function (e) {
        add('life:pageshow', 'persisted=' + (e && e.persisted ? 1 : 0))
        snap('pageshow')
      }, false)

      window.addEventListener('focus', function () { add('life:focus', 'vis=' + (document.visibilityState || '?')) }, false)
      window.addEventListener('blur', function () { add('life:blur', 'vis=' + (document.visibilityState || '?')) }, false)

      /* play() 被拒是"后台起播失败"最直接的证据：iOS 上会抛 NotAllowedError */
      document.addEventListener('pause', function () { add('life:cordova-pause', ''); snap('cordova-pause') }, false)
      document.addEventListener('resume', function () { add('life:cordova-resume', ''); snap('cordova-resume') }, false)

      window.addEventListener('error', function (e) {
        add('js:error', (e && e.message ? e.message : 'unknown') + ' @' + (e && e.filename ? String(e.filename).slice(-32) : '?') + ':' + (e && e.lineno ? e.lineno : '-'))
      }, false)
      window.addEventListener('unhandledrejection', function (e) {
        var r = e && e.reason
        add('js:reject', (r && r.message) ? r.message : String(r))
      }, false)
    } catch (e) {}
  }

  /* ---------------- 导出 ---------------- */
  function bi() {
    var b = window.BUILD_INFO || {}
    return {
      build: b.build || 'unknown',
      commit: b.commit || 'unknown',
      builtAt: b.builtAt || 'unknown'
    }
  }

  function envLines() {
    var out = []
    var p = bi()
    out.push('构建: ' + p.build + ' / 提交: ' + p.commit + ' / 打包: ' + p.builtAt)
    var d = new Date()
    out.push('导出: ' + d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' +
      p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds()))
    out.push('设备: ' + (navigator.userAgent || '?'))
    out.push('屏幕: ' + window.innerWidth + 'x' + window.innerHeight + ' dpr=' + (window.devicePixelRatio || 1))
    out.push('平台: ' + (window.cordova && cordova.platformId ? cordova.platformId : 'browser') +
      ' cordova=' + (window.cordova && cordova.version ? cordova.version : '-') +
      ' standalone=' + ((window.navigator.standalone === undefined) ? '-' : (window.navigator.standalone ? 1 : 0)))
    var s = playerState() || {}
    var fx = fxState() || {}
    out.push('音效: enabled=' + (fx.enabled ? 1 : 0) + ' attached=' + (fx.attached ? 1 : 0) +
      ' ctx=' + (fx.ctx || 'none') +
      ' mastering=' + ((fx.mastering && fx.mastering.on) ? 1 : 0) +
      ' bypassed=' + (fx.bypassed ? 1 : 0) +
      ' bgMode=' + bgModeOf(fx))
    out.push('播放: playing=' + (s.playing ? 1 : 0) + ' t=' + fmtT(s.currentTime) +
      ' url=' + (s.url ? String(s.url).slice(0, 120) : '-'))
    try {
      if (window.Player && Player.lyricDiag) {
        var ld = Player.lyricDiag() || {}
        out.push('歌词: source=' + (ld.source || '-') + ' el=' + fmtT(ld.elTime) +
          ' state=' + fmtT(ld.stateTime) + ' drift=' + fmtT(ld.drift) +
          ' clockAge=' + (ld.clockAgeMs === undefined ? '-' : Math.round(ld.clockAgeMs)) +
          ' bgMode=' + (ld.bgMode === undefined ? '-' : ld.bgMode))
      }
    } catch (e) {}
    try {
      if (window.API && API.base) {
        var b = API.base()
        out.push('API: base=' + (b && b.base ? b.base : '-') + ' fail=' + (b && b.fail ? (b.fail.path + '/' + b.fail.reason) : '-'))
      }
    } catch (e) {}
    return out
  }

  /* 按时间顺序取全部条目（环形缓冲需要还原顺序） */
  function lines() {
    var out = []
    var start = (head - size + CAP) % CAP
    for (var i = 0; i < size; i++) {
      var v = buf[(start + i) % CAP]
      if (v) out.push(v)
    }
    return out
  }

  function dump() {
    var p = bi()
    var head1 = '=== 音乐App 诊断日志 ==='
    var out = [head1].concat(envLines())
    out.push('--- 事件流（共 ' + size + ' 条 / 缓冲容量 ' + CAP + '，格式：#序号 +启动耗时 时刻 [标签] 内容）---')
    var ls = lines()
    for (var i = 0; i < ls.length; i++) out.push(ls[i])
    out.push('--- 事件流结束 ---')
    out.push('原生 AudioSession 日志见同目录 native-audiosession.log（导出时由本地服务合并）')
    return out.join('\n')
  }

  /* 导出到 App 沙盒：Node 侧写 <Documents>/MusicPlayerData/诊断/，iOS 可从"文件"App 直接取走 */
  function exportAll() {
    var text = dump()
    var p = bi()
    if (!window.API || !API.request) {
      return Promise.reject(new Error('本地服务未就绪，稍后重试'))
    }
    return API.request('/api/diag/log', {
      method: 'POST',
      body: JSON.stringify({ text: text, build: p.build, commit: p.commit, entries: size })
    })
  }

  var globalsBound = false

  function start() {
    if (!globalsBound) { globalsBound = true; bindGlobals() }
    if (snapTimer) return
    snap('start')
    snapTimer = setInterval(function () { snap('tick') }, 10000)
  }

  window.DiagLog = {
    add: add,
    addT: addT,
    snap: snap,
    bindEl: bindEl,
    start: start,
    dump: dump,
    exportAll: exportAll,
    count: function () { return size },
    info: bi,
    src80: src80
  }
})()
