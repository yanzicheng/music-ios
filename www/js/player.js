/* ===========================================================
   播放器内核（移动端 / QQ音乐风格）
   -----------------------------------------------------------
   起播速度优化要点：
   1) URL 本地缓存（8 分钟，与服务端 URL_TTL 对齐）—— 二次起播 0 请求
   2) 并发去重 —— 同一首歌重复点击只发一次解析
   3) 列表预热 —— 面板打开即并行解析前 3 首，服务端同时后台预取前 10 首
   4) 邻曲预热 —— 当前曲目起播后立即解析下一首，下一首切换近乎瞬时
   5) 失败快速切换 —— 缓存未命中/解析失败/音频报错时最多重试 1 次，
      仍失败则自动跳下一首，全部失败才停止并提示
   =========================================================== */
(function () {
  'use strict'

  var audio = new Audio()
  audio.preload = 'auto'
  audio.setAttribute('playsinline', 'playsinline')
  /* v55（真机问题 1）：WKWebView 里 MediaElementSource 的 CORS 判定非常严格。
     audio 元素一旦接入 Web Audio 图（AudioFX.attach），若元素的 crossOrigin 不是
     anonymous、或资源响应不带 Access-Control-Allow-Origin，内核就会把该元素当作
     “跨域受污染”，按规范向图内输出**静音**——表现为进度条在走、却没有声音，
     且只在切换过音质/音效（会 reapply/重连音频图）之后才出现。
     服务端 /api/proxy 与静态服务均返回 Allow-Origin: *，因此这里声明 anonymous 即可。 */
  audio.crossOrigin = 'anonymous'

  /* v64（真机问题：一进后台就停）：音效链默认开启，母带总线默认打开，于是 App 一启动
     主 <audio> 就被 createMediaElementSource 摘进 Web Audio 图。该挂接**不可逆**，
     而 WKWebView 进后台会挂起/中断 AudioContext —— 主元素的声音只剩这条被挂起的图可走，
     表现就是"切后台立刻停"。所以这里再准备一个**永不接入音频图**的直出元素：
     进后台时把同一路流地址交给它由内核直接出声，回前台再交还给主元素（音效链原样复用）。 */
  var bgEl = null           // 后台直出元素（懒创建；仅原生接管不可用时的旧通道）
  var bgMode = false        // true = 当前播出方是后台直出元素
  var bgBound = false       // 前后台事件是否已绑定
  var liveEl = audio        // 当前真正在播、且被所有控制入口操作的元素

  /* v68（build-29）：原生后台接管相关状态。
     nativeMode    = true 表示此刻由原生 AVPlayer（LXBGPlayer）出声，网页层静音待命，
                     此时网页元素的 pause/play 事件一律不许改写播放状态
     nativeHandoff = true 表示正处于"原生接管中 / 交接中"，
                     供 app.js 的回前台自愈判断，避免它和后端的交接抢着 play */
  var nativeMode = false
  var nativeHandoff = false
  var handoffToken = 0
  var curNativeUrl = ''     // 当前曲目交给原生的绝对地址（与 liveEl.src 同一路流）
  var curNativeFallback = ''  // 主地址不可用时原生回退的原始直链
  var lastArmAt = 0
  var ARM_MS = 1500

  /* v66（build-27 可观测）：真机诊断埋点统一入口。
     日志对象由 diaglog.js 提供（环形缓冲 500 条），缺失时静默降级，绝不影响播放。 */
  function dlog(tag, msg) {
    try { if (window.DiagLog) DiagLog.add(tag, msg) } catch (e) {}
  }
  function dsnap(label) {
    try { if (window.DiagLog) DiagLog.snap(label) } catch (e) {}
  }

  var URL_TTL = 8 * 60 * 1000      // 与服务端 getMusicUrl 的 URL_TTL 对齐
  /* v3.19：前端兜底超时跟服务端 DEADLINE(7s) 走。旧值 6s 比服务端 15s 短太多，
     慢歌还在服务端对冲解析时前端就先判"解析超时"并切歌，这就是"歌没坏却被跳过"的根因。 */
  var URL_TIMEOUT = 10000
  /* v3.19：档位降级链。解析失败先同曲降档自救，而不是立刻换歌
     v63（母带档位释放，对齐服务端 server/quality.js 的 TIER_ORDER）：
       臻品母带 → 母带 → 全景声Plus → 全景声 → 全景声(dolby) → Hi-Res → 24Bit → 无损 → 192K → 320K → 128K
     注意：档位只是"请求档位"，真实音质由服务端 probe 实测回填（浮层显示实测值），
     全景声一类容器在 WKWebView 里解不了，服务端会在探测阶段判死并降级，不会虚标。 */
  var QUALITY_CHAIN = [
    'jymaster', 'master', 'atmos_plus', 'atmos', 'dolby', 'hires',
    'flac24bit', 'flac', '192k', '320k', '128k',
  ]

  var S = {
    queue: [],
    index: -1,
    playing: false,
    loading: false,
    quality: 'auto',   // v63：与服务端 DEFAULT_CONFIG 对齐（母带档位优先，逐档下探）
    realQuality: '',
    realInfo: null,
    playMode: 'order',      // order 列表循环 / single 单曲循环 / shuffle 随机
    currentTime: 0,
    duration: 0,
    lyric: [],
    tlyric: [],
    lyricIndex: -1,
    error: '',
    booting: false,
    localMatch: null,       // v62：当前曲目命中的本地文件（null 表示走在线音源）
  }

  var handlers = {}
  var loadToken = 0
  var urlCache = {}     // key -> { url, realQuality, expire }
  var urlInflight = {}  // key -> Promise
  var failCount = {}    // key -> 连续失败次数
  var skipStreak = 0    // 连续自动跳过次数（防死循环）

  /* v65（拖动快进卡顿 / 歌词错位）：seek 保护窗口 + 独立播放时钟 */
  var seekGuard = { target: 0, until: 0 }   // until > now 期间忽略"旧位置"的 timeupdate
  var clockTimer = 0
  var lastClockAt = 0

  function on(name, fn) {
    (handlers[name] || (handlers[name] = [])).push(fn)
  }

  function once(name, fn) {
    var wrap = function () {
      var list = handlers[name] || []
      var i = list.indexOf(wrap)
      if (i >= 0) list.splice(i, 1)
      try { fn.apply(null, arguments) } catch (e) { console.warn('[player]', name, e) }
    }
    on(name, wrap)
  }

  function emit(name) {
    var list = handlers[name] || []
    var args = Array.prototype.slice.call(arguments, 1)
    for (var i = 0; i < list.length; i++) {
      try { list[i].apply(null, args) } catch (e) { console.warn('[player]', name, e) }
    }
  }

  function songKey(song) {
    if (!song) return ''
    return (song.source || 'tx') + '_' + (song.songmid || song.songId || song.id || song.name || '')
  }

  function clampIndex(i) {
    var n = S.queue.length
    if (!n) return -1
    var v = Number(i) || 0
    return ((v % n) + n) % n
  }

  /* 音效链必须在用户手势里激活：已开启音效时建链并 resume，否则一律原声直通 */
  function ensureFx(force) {
    if (!window.AudioFX) return
    try {
      AudioFX.attach(audio, !!force)
      AudioFX.resume()
    } catch (e) { console.warn('[player] fx', e) }
  }

  /* v62：音效链（含母带总线）默认开启后，AudioContext 必须在真实用户手势里创建，
     否则 iOS WKWebView 会把它挂起到点击结束，导致 createMediaElementSource 之后整条链
     静音。起播流程要等网络解析，那时已经不在手势上下文里，因此这里在"第一次触摸/点击"
     时就把链接起来（此时还没开始播放，先接管源节点是安全的）。 */
  var fxGestureBound = false
  function bindFxGesture() {
    if (fxGestureBound) return
    fxGestureBound = true
    var fire = function () {
      document.removeEventListener('pointerdown', fire, true)
      document.removeEventListener('touchstart', fire, true)
      ensureFx()
    }
    try {
      document.addEventListener('pointerdown', fire, true)
      document.addEventListener('touchstart', fire, true)
    } catch (e) { fxGestureBound = false }
  }

  /* ---------------- 前后台播出通道切换（v64） ----------------
     只在"主元素已被音频图接管"时才需要切；音效关闭时主元素本来就是内核直出，
     进后台不会受影响（这一点也是现场自查的判据：关掉音效后进后台仍有声 = WebAudio 挂起所致）。 */
  function fxCaptured() {
    if (!window.AudioFX || !AudioFX.isAttached) return false
    try { return !!AudioFX.isAttached() } catch (e) { return false }
  }

  function isHidden() {
    try { return !!(document.hidden || document.visibilityState === 'hidden') } catch (e) { return false }
  }

  /* ---------------- v68（build-29）：原生接管（LXBGPlayer） ----------------
     真实原因：iOS 在 App 退到后台/锁屏后会把 WKWebView 的 WebContent 进程挂起，
     进程一冻，<audio> 与 WebAudio 就一起停止解码 —— AVAudioSession 设成 Playback
     只解决"允许出声"，解决不了"没人解码"。所以后台必须换成原生 AVPlayer：
     同一个音频地址（仍走本地 127.0.0.1 代理，Range 由 nodejs-mobile 服务端处理）、
     同一个播放进度，由原生进程接着播；回前台再交还网页层，音效与歌词回到原链路。 */
  function nativeApi() {
    return window.NativeBG || null
  }

  function nativeReady() {
    var n = nativeApi()
    return !!(n && n.available)
  }

  function nativeMetaOf(song) {
    var out = { title: '未知歌曲', artist: '', album: '', artwork: '' }
    if (!song) return out
    out.title = song.name || '未知歌曲'
    out.artist = song.singer || ''
    out.album = song.albumName || ''
    try { out.artwork = song.img ? API.mediaUrl(song.img, 800) : '' } catch (e) { out.artwork = '' }
    return out
  }

  /* 下一首索引（供原生后台自动接歌）：单曲循环=自己，随机=随机，列表=下一个 */
  function peekNextIndex() {
    var n = S.queue.length
    if (!n) return -1
    if (S.playMode === 'single') return S.index
    if (S.playMode === 'shuffle') {
      try { return randomIndex() } catch (e) { return clampIndex(S.index + 1) }
    }
    return clampIndex(S.index + 1)
  }

  /* 原生"下一首"载荷：只在该曲地址已缓存时提供，绝不为锁屏信息去触发一次解析 */
  function nativeNextPayload() {
    var song = S.queue[S.index]
    if (!song || S.index < 0) return null
    var ni = peekNextIndex()
    if (ni < 0) return null
    if (ni === S.index) {
      if (!curNativeUrl) return null
      var m0 = nativeMetaOf(song)
      return { url: curNativeUrl, fallbackUrl: curNativeFallback, title: m0.title, artist: m0.artist, album: m0.album, artwork: m0.artwork }
    }
    var ns = S.queue[ni]
    if (!ns) return null
    var hit = cacheGet(songKey(ns) + '|' + S.quality)
    if (!hit || !hit.url) return null
    var local = !!(hit.info && hit.info.local)
    var u = local ? hit.url : API.proxyUrl(hit.url)
    if (!u) return null
    var m1 = nativeMetaOf(ns)
    return { url: u, fallbackUrl: local ? '' : hit.url, title: m1.title, artist: m1.artist, album: m1.album, artwork: m1.artwork }
  }

  function buildNativeState(playingOverride) {
    var song = S.queue[S.index]
    if (!song || !curNativeUrl) return null
    var pos
    if (nativeMode) {
      var na = nativeApi()
      pos = (na && na.estimatedPosition) ? na.estimatedPosition() : S.currentTime
    } else {
      pos = audibleTime()
    }
    if (!isFinite(pos) || pos < 0) pos = 0
    return {
      url: curNativeUrl,
      fallbackUrl: curNativeFallback,
      position: pos,
      playing: (playingOverride == null) ? (S.playing ? 1 : 0) : (playingOverride ? 1 : 0),
      duration: S.duration || 0,
      meta: nativeMetaOf(song),
      next: nativeNextPayload(),
    }
  }

  /* 前台播放期间定期预约（1.5s 一次）。原生在 willResignActive 里可能抢在 JS 之前起播，
     靠这份预约就能接上；等网页层 hide 事件时进程可能已被挂起，来不及再说。 */
  function armNative(force) {
    if (!nativeReady() || nativeMode) return
    var now = Date.now()
    if (!force && now - lastArmAt < ARM_MS) return
    lastArmAt = now
    var st = buildNativeState(null)
    if (!st) return
    try { nativeApi().arm(st) } catch (e) {}
  }

  /* 交出声音给原生：网页元素立刻闭麦（nativeMode=true 时它的 pause 事件不改写播放状态） */
  function startNative(startPlaying) {
    if (!nativeReady() || nativeMode) return false
    var st = buildNativeState(startPlaying ? true : null)
    if (!st) { dlog('bg:native', 'skip=no-state'); return false }
    if (startPlaying) st.playing = 1
    nativeHandoff = true
    var ok = false
    try { ok = nativeApi().start(st) } catch (e) { ok = false }
    if (!ok) { nativeHandoff = false; dlog('bg:native', 'fail=start'); return false }
    nativeMode = true
    try { if (!audio.paused) audio.pause() } catch (e) {}
    try { if (bgEl && !bgEl.paused) bgEl.pause() } catch (e) {}
    dlog('bg:native', 'start pos=' + (Math.round(st.position * 100) / 100) +
      ' playing=' + st.playing + ' dur=' + (Math.round((st.duration || 0) * 100) / 100) +
      ' next=' + (st.next ? 1 : 0) + ' src=' + String(st.url).slice(-56))
    dsnap('native-start')
    return true
  }

  /* 原生接管期间用户要播新歌：先把原生收掉，避免两路同时出声 */
  function takeOverWeb() {
    if (!nativeMode) return
    nativeMode = false
    nativeHandoff = false
    handoffToken++
    try { nativeApi().leave(function () {}) } catch (e) {}
    dlog('bg:native', 'takeover=web')
  }

  /* 网页层自恢复（原生没真正接手时的兜底路径） */
  function resumeWebChain() {
    bgMode = false
    liveEl = audio
    try { if (bgEl && !bgEl.paused) bgEl.pause() } catch (e) {}
    ensureFx()
    if (S.playing && audio.paused && (audio.currentSrc || audio.src)) {
      try {
        var pr0 = audio.play()
        if (pr0 && pr0.catch) pr0.catch(function (e) { dlog('play:reject', 'resume-web ' + ((e && e.name) || 'unknown')) })
      } catch (e) {}
    }
    S.currentTime = audibleTime()
    emit('progress')
    syncLyricIndex()
    emit('state')
  }

  function nativeAdvanceIndex(adv) {
    var n = S.queue.length
    if (!n || adv <= 0) return S.index
    var idx = S.index
    for (var i = 0; i < adv; i++) {
      if (S.playMode === 'single') continue
      idx = (S.playMode === 'shuffle') ? randomIndex() : clampIndex(idx + 1)
    }
    return idx
  }

  /* 回前台交还：位置、播放状态、后台自动接了几首都以原生回报为准，网页层按这个位置续播，
     绝不从 0 或旧位置起，因此进度不跳变 */
  function restoreWebFromNative(res) {
    var pos = Number(res.position) || 0
    var playing = !!Number(res.playing)
    var adv = Number(res.advanced) || 0
    var ended = !!Number(res.ended)
    nativeMode = false
    bgMode = false
    liveEl = audio
    try { if (bgEl && !bgEl.paused) bgEl.pause() } catch (e) {}
    dlog('bg:native', 'leave pos=' + (Math.round(pos * 100) / 100) + ' playing=' + (playing ? 1 : 0) +
      ' adv=' + adv + ' ended=' + (ended ? 1 : 0))
    dsnap('native-leave')
    S.playing = playing
    /* 后台里被锁屏/耳机按了暂停：把"最近一次状态变化"记成现在，
       免得回前台的自动续播逻辑把用户主动暂停的那一下又播回去 */
    if (!playing) { S.lastToggleAt = Date.now() }

    if (adv > 0) {
      var idx = nativeAdvanceIndex(adv)
      dlog('bg:native', 'advance to=' + idx + ' startAt=' + (Math.round(pos * 100) / 100))
      playAt(idx, { startAt: pos > 0 ? pos : 0, autoplay: playing && !ended })
      return
    }
    if (!(audio.currentSrc || audio.src)) { emit('state'); return }

    /* 后台已经放完、而原生手里没有下一首地址（没 advanced）：按"放完了"处理，
       回前台直接接下一首，别让用户看到停在结尾的进度条 */
    var durNow = Number(res.duration) || S.duration || 0
    if (!playing && !ended && durNow > 0 && pos >= durNow - 0.6 && S.queue.length > 1) {
      dlog('bg:native', 'at-end -> next')
      next()
      return
    }

    seekGuard.target = pos
    seekGuard.until = Date.now() + 1500
    armSeek(audio, pos)
    S.currentTime = pos
    S.lyricIndex = -1
    ensureFx()
    emit('progress')
    syncLyricIndex()

    if (ended) {
      emit('state')
      dlog('bg:native', 'ended -> next')
      next()
      return
    }
    if (playing) {
      try {
        var pr = audio.play()
        if (pr && pr.catch) pr.catch(function (e) { dlog('play:reject', 'fg-resume ' + ((e && e.name) || 'unknown')) })
      } catch (e) {}
    } else {
      try { audio.pause() } catch (e) {}
    }
    emit('state')
  }

  /* 把声音从原生交还网页层。桥接层的 leave() 是同步发起（内部立刻 stop），
     权威位置通过 'leave' 事件回灌；事件丢了就退回桥接层快照，绝不让网页一直静音 */
  var pendingLeaveTok = 0
  function handBackFromNative() {
    var api = nativeApi()
    if (!api || typeof api.leave !== 'function') {
      nativeMode = false
      nativeHandoff = false
      resumeWebChain()
      return false
    }
    var tok = ++handoffToken
    pendingLeaveTok = tok
    var r = null
    try { r = api.leave() } catch (e) { r = null }
    if (r === null || r === false) {
      /* 原生其实没在接管（例如起播被拦下）：网页层原地续上，位置不变 */
      nativeMode = false
      nativeHandoff = false
      dlog('bg:native', 'leave=noop')
      resumeWebChain()
      return false
    }
    setTimeout(function () {
      if (tok !== handoffToken || tok !== pendingLeaveTok) return
      pendingLeaveTok = 0
      var snap = null
      try { snap = api.status() } catch (e) { snap = null }
      dlog('bg:native', 'leave=timeout snap=' + (snap ? 1 : 0))
      dsnap('native-leave-timeout')
      nativeMode = false
      nativeHandoff = false
      if (snap && !snap.active) {
        restoreWebFromNative({
          position: snap.position,
          duration: snap.duration,
          playing: snap.playing,
          advanced: snap.advanced,
        })
      } else {
        resumeWebChain()
      }
    }, 1200)
    return true
  }

  /* 原生事件回灌：锁屏/耳机按键、原生 tick 进度、后台自动接歌都以这里为准 */
  var nativeEventsBound = false
  function bindNativeEvents() {
    if (nativeEventsBound) return
    var api = nativeApi()
    if (!api || typeof api.on !== 'function') return
    nativeEventsBound = true
    api.on(function (ev) {
      if (!ev || !ev.type) return
      var t = ev.type
      if (t === 'started') {
        nativeMode = true
        nativeHandoff = true
        try { if (!audio.paused) audio.pause() } catch (e) {}
        dlog('bg:native', 'evt=started from=' + (ev.from || '-') +
          ' pos=' + (Math.round((Number(ev.position) || 0) * 100) / 100))
        return
      }
      /* 原生交还完成：位置/播放状态/后台自动接歌次数都以此为准 */
      if (t === 'leave') {
        if (!nativeMode && !nativeHandoff) return
        pendingLeaveTok = 0
        dlog('bg:native', 'evt=leave pos=' + (Math.round((Number(ev.position) || 0) * 100) / 100) +
          ' playing=' + (ev.playing ? 1 : 0) + ' adv=' + (Number(ev.advanced) || 0))
        restoreWebFromNative({
          position: ev.position,
          duration: ev.duration,
          playing: ev.playing,
          advanced: ev.advanced,
        })
        return
      }
      if (t === 'state') {
        if (!nativeMode) return
        S.playing = !!ev.playing
        emit('state')
        return
      }
      if (t === 'tick') {
        if (!nativeMode) return
        var p = Number(ev.position)
        if (isFinite(p) && p >= 0) {
          S.currentTime = p
          if (Number(ev.duration) > 0) S.duration = Number(ev.duration)
          emit('progress')
          syncLyricIndex()
        }
        return
      }
      if (t === 'advanced') {
        dlog('bg:native', 'evt=advanced idx=' + (Number(ev.index) || 0) + ' title=' + (ev.title || ''))
        return
      }
      if (t === 'ended') {
        S.playing = false
        dlog('bg:native', 'evt=ended')
        emit('state')
        return
      }
      if (t === 'remote') {
        /* 锁屏/耳机按键：同步网页状态，并把 lastToggleAt 刷新成"用户刚刚操作过"，
           回前台自愈就不会把它误判成系统掐断再 play 一次 */
        S.lastToggleAt = Date.now()
        dlog('bg:native', 'evt=remote ' + (ev.action || '-') + ' pos=' +
          (Math.round((Number(ev.position) || 0) * 100) / 100))
        if (ev.action === 'play') { S.playing = true; emit('state') }
        else if (ev.action === 'pause') { S.playing = false; emit('state') }
        else if (ev.action === 'seek') {
          var sp = Number(ev.position)
          if (isFinite(sp) && sp >= 0) { S.currentTime = sp; emit('progress'); syncLyricIndex() }
        }
        return
      }
      if (t === 'error') {
        dlog('bg:native', 'evt=error ' + (ev.message || '-'))
        dsnap('native-error')
        if (nativeMode && S.playing) {
          /* 原生起播失败：把声音尽量还给网页层，至少不会整段静音 */
          nativeMode = false
          nativeHandoff = false
          handoffToken++
          try { nativeApi().leave(function () {}) } catch (e) {}
          resumeWebChain()
        }
      }
    })
  }

  /* 换元素后立刻写 currentTime 可能被内核忽略（元数据未到），落一个待补位置，
     由 loadedmetadata 统一补一次；同一 src 复用（元数据已在）则当场写、不留待补 */
  function armSeek(el, t) {
    try { el.currentTime = t } catch (e) {}
    el.__lxSeek = el.readyState >= 1 ? null : t
  }

  function ensureBgEl() {
    if (bgEl) return bgEl
    bgEl = new Audio()
    bgEl.preload = 'auto'
    bgEl.setAttribute('playsinline', 'playsinline')
    bindAudioEl(bgEl)
    /* v66：直出元素同样进诊断日志（该元素没有 DOM id，只能在这里登记） */
    try { if (window.DiagLog) DiagLog.bindEl(bgEl, 'bg') } catch (e) {}
    return bgEl
  }

  /* 当前"真正出声"的元素：后台直出期间是 bgEl，回前台是主元素 audio */
  function audibleEl() {
    if (bgMode && bgEl) return bgEl
    if (liveEl && !liveEl.paused && !liveEl.ended) return liveEl
    if (bgEl && !bgEl.paused && !bgEl.ended) return bgEl
    return liveEl
  }

  /* 权威播放时间（秒）：只信真正出声元素的 currentTime，不回落到"可能过期"的状态缓存。
     原生接管期出声方是 AVPlayer，位置由原生 0.5s 上报 + 线性外推得到 */
  function audibleTime() {
    if (nativeMode) {
      var na = nativeApi()
      var np = (na && na.estimatedPosition) ? na.estimatedPosition() : NaN
      if (isFinite(np) && np >= 0) return np
    }
    var el = audibleEl()
    var t = el ? el.currentTime : NaN
    if (isFinite(t) && t >= 0) return t
    if (isFinite(S.currentTime) && S.currentTime >= 0) return S.currentTime
    return 0
  }

  /* v65（歌词跟不上 / 逐渐错位）：timeupdate 只有约 4Hz，靠它推进歌词天然滞后，
     且它会被内核节流（低电量、后台切换、缓冲中直接不派发），越积越偏。
     这里起一个独立 200ms 时钟直接读出声元素的 currentTime：刷新进度 + 推进歌词行，
     timeupdate 退化为兜底（元素事件缺失时仍能保证状态不冻住）。 */
  function clockTick() {
    /* 桥接层晚于本文件加载时，这里补一次事件绑定（绑定后只剩一个布尔判断） */
    if (!nativeEventsBound) bindNativeEvents()
    /* 原生接管期：网页元素已闭麦，进度与歌词一律以原生位置为准 */
    if (nativeMode) {
      var na = nativeApi()
      var nt = (na && na.estimatedPosition) ? na.estimatedPosition() : NaN
      if (isFinite(nt) && nt >= 0) {
        lastClockAt = Date.now()
        var prevN = S.currentTime
        S.currentTime = nt
        if (Math.abs(nt - prevN) >= 0.2) emit('progress')
        syncLyricIndex()
      }
      return
    }
    /* 前台在播时把"播到哪 + 下一首"预约给原生，进后台原生能立刻接上（不等网页层 hide） */
    if (S.playing && !isHidden() && nativeReady()) armNative(false)

    var el = audibleEl()
    if (!el) return
    var t = el.currentTime
    if (!isFinite(t) || t < 0) return
    var now = Date.now()
    lastClockAt = now
    /* seek 尚未落地时 currentTime 仍是旧位置：这段时间不许覆盖目标位置，否则进度条回弹 */
    if (seekGuard.until > now && Math.abs(t - seekGuard.target) > 0.6) return
    var prev = S.currentTime
    S.currentTime = t
    if (!S.duration) syncDuration(el)
    if (Math.abs(t - prev) >= 0.2) emit('progress')
    syncLyricIndex()
  }

  function startClock() {
    if (clockTimer) return
    /* v68：桥接层可能比 player.js 晚加载（nativebg.js 在 index.html 里排在后面），
       这里先尝试绑定原生事件，绑不上由 clockTick 每 200ms 重试一次 */
    bindNativeEvents()
    try { clockTimer = setInterval(clockTick, 200) } catch (e) { clockTimer = 0 }
    clockTick()
  }

  /* 把当前音源与播放位置搬到目标元素（不重建音频图、不动音质/缓存逻辑）。
     注意顺序：先停目标元素、再切 liveEl —— 否则目标元素的 pause 事件会被当成
     "当前播出元素暂停"，瞬间把 S.playing 打成 false。 */
  function moveSrcTo(el) {
    var srcNow = audio.currentSrc || audio.src
    var pos = audio.currentTime || 0
    if (!srcNow) return null
    try { el.pause() } catch (e) {}
    try { el.volume = audio.volume } catch (e) {}
    try { el.playbackRate = audio.playbackRate || 1 } catch (e) {}
    el.src = srcNow
    armSeek(el, pos)
    liveEl = el
    return el
  }

  /**
   * 进后台：把出声通道从"被音频图接管的主元素"换成直出元素
   * startPlaying=true 表示当前并未在播（用户从锁屏/通知栏点播放），由本函数负责起播
   */
  function toBackground(startPlaying) {
    /* v68：优先走原生接管（WKWebView 进程进后台会被挂起，直出元素同样会被冻住） */
    if (nativeReady()) {
      if (nativeMode) { dlog('bg:native', 'skip=already-native'); return }
      if (!nativeMode) {
        if (!startPlaying && !S.playing) { dlog('bg:native', 'skip=not-playing'); return }
        if (startNative(!!startPlaying)) return
        dlog('bg:native', 'fallback=bgEl')
      }
    }
    if (bgMode) { dlog('bg:switch', 'skip=already-bg'); return }
    /* v66 兜底后音效默认关闭，"主元素没被音频图接管"就不再需要切通道；
       跳过原因也记日志：真机上一眼能看出本次走的是直出还是压根没切 */
    if (!fxCaptured()) {
      dlog('bg:switch', 'skip=no-fx-capture playing=' + (S.playing ? 1 : 0) +
        ' fx=' + (window.AudioFX && AudioFX.isAttached ? (AudioFX.isAttached() ? 'attached' : 'off') : 'none'))
      return
    }
    if (!startPlaying && !S.playing) { dlog('bg:switch', 'skip=not-playing'); return }
    if (!(audio.currentSrc || audio.src)) { dlog('bg:switch', 'skip=no-src'); return }
    var el = moveSrcTo(ensureBgEl())
    if (!el) { liveEl = audio; dlog('bg:switch', 'fail=moveSrcTo'); return }
    bgMode = true
    dlog('bg:switch', 'to=bg startPlaying=' + (startPlaying ? 1 : 0) +
      ' pos=' + (Math.round((audio.currentTime || 0) * 100) / 100) +
      ' src=' + String(audio.currentSrc || audio.src || '').slice(0, 60))
    var pr
    try { pr = el.play() } catch (e) { pr = null }
    var rollback = function (err) {
      /* 后台起播被策略拒绝：回滚到前台通道，绝不留下"半切"的坏状态 */
      bgMode = false
      liveEl = audio
      try { el.pause() } catch (e) {}
      dlog('bg:switch', 'rollback ' + ((err && err.name) ? err.name : 'play-failed'))
      dsnap('bg-rollback')
    }
    if (pr && pr.then) {
      pr.then(function () {
        /* 直出元素接管成功后再停主元素：主元素在被图接管时本来就没有声音输出，停掉不会有可闻断点 */
        try { if (bgMode) audio.pause() } catch (e) {}
      }, rollback)
    } else {
      try { audio.pause() } catch (e) {}
    }
  }

  /* 回前台：把播放位置带回主元素，否则会被音频图里旧的解码位置拽回去 */
  function toForeground() {
    /* v68：原生接管走的交接通道 —— 位置/状态/自动接歌次数都以原生回报为准 */
    if (nativeReady()) {
      if (nativeMode || nativeHandoff) { handBackFromNative(); return }
      /* 网页侧可能因为后台被挂起，并不知道原生已经在放（willResignActive 抢在 JS 之前起播）：
         这里先向原生要一次权威状态，真的在放就立刻走交还，避免原生与网页双路出声 */
      var napi = nativeApi()
      if (napi && typeof napi.refresh === 'function') {
        /* 回调是异步的（cordova.exec 跨桥），发起成功就直接返回，
           后续由回调按原生真实状态决定"交还"还是"原地不动" */
        var asked = napi.refresh(function (active) {
          if (!active) {
            if (window.AudioFX) { try { AudioFX.resume() } catch (e) {} }
            if (bgMode) resumeWebChain()
            return
          }
          nativeMode = true
          nativeHandoff = true
          handoffToken++
          try { if (!audio.paused) audio.pause() } catch (e) {}
          try { if (bgEl && !bgEl.paused) bgEl.pause() } catch (e) {}
          dlog('bg:native', 'fg-detect active=1 -> handback')
          handBackFromNative()
        })
        if (asked) return
      }
      if (!bgMode) {
        /* 原生从未接手但已就绪：只需把音效链唤醒并把状态对齐（不重置进度） */
        if (window.AudioFX) { try { AudioFX.resume() } catch (e) {} }
        return
      }
    }
    if (bgMode) {
      var el = bgEl
      var pos = el ? (el.currentTime || 0) : 0
      var srcNow = el ? (el.currentSrc || el.src) : ''
      var wasPlaying = S.playing
      bgMode = false
      liveEl = audio
      try { if (el) el.pause() } catch (e) {}
      if (srcNow && srcNow !== (audio.currentSrc || audio.src)) {
        try { audio.src = srcNow; audio.load() } catch (e) {}
      }
      armSeek(audio, pos)
      ensureFx()
      dlog('bg:switch', 'to=main pos=' + (Math.round(pos * 100) / 100) + ' wasPlaying=' + (wasPlaying ? 1 : 0))
      if (wasPlaying) {
        try {
          var pr = audio.play()
          if (pr && pr.catch) pr.catch(function (e) { dlog('play:reject', 'fg-resume ' + ((e && e.name) || 'unknown')) })
        } catch (e) {}
      }
    }
    if (window.AudioFX) { try { AudioFX.resume() } catch (e) {} }
  }

  function bindBackgroundSwitch() {
    if (bgBound) return
    bgBound = true
    var onHide = function () { toBackground(false) }
    var onShow = function () { toForeground() }
    try {
      document.addEventListener('visibilitychange', function () {
        if (isHidden()) onHide(); else onShow()
      })
      document.addEventListener('pagehide', onHide)
      document.addEventListener('pageshow', onShow)
    } catch (e) {}
    /* WKWebView 上 visibilitychange 偶发不派发，补一层 Cordova 的前后台事件 */
    try {
      document.addEventListener('pause', onHide, false)
      document.addEventListener('resume', onShow, false)
    } catch (e) {}
  }

  /* ---------------- 播放地址：缓存 + 并发去重 + 超时 ---------------- */
  function cacheGet(key) {
    var c = urlCache[key]
    if (!c) return null
    if (c.expire < Date.now()) { delete urlCache[key]; return null }
    return c
  }

  function cacheSet(key, url, realQuality, info) {
    if (!url) return
    urlCache[key] = { url: url, realQuality: realQuality || '', info: info || null, expire: Date.now() + URL_TTL }
  }

  function withTimeout(p, ms) {
    return new Promise(function (resolve, reject) {
      var done = false
      var timer = setTimeout(function () {
        if (done) return
        done = true
        reject(new Error('解析超时，正在切换音源'))
      }, ms)
      p.then(function (v) {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(v)
      }, function (e) {
        if (done) return
        done = true
        clearTimeout(timer)
        reject(e)
      })
    })
  }

  /* ---------------- v62 在线点歌自动匹配本地高音质文件 ----------------
     播放链路新增一个「本地命中」分支：解析地址前按 歌手+歌名 查本地库，
     命中无损类文件就直接用本地文件播放，未命中才走原 API.songUrl 逻辑。
     约束：只发一次轻量查询（服务端有内存索引缓存 + 前端结果缓存），
     不新建 AudioContext、不碰 MediaElementSource，切歌依旧只换 audio.src。 */
  var LOCAL_MATCH_TTL = 10 * 60 * 1000
  var localMatchCache = {}     // songKey -> { at, hit }
  var localMatchInflight = {}  // songKey -> Promise
  var localAuto = true         // 用户可在音质面板关闭「自动使用本地无损」

  function localMatchFind(song) {
    if (!song || song.localUrl || !localAuto) return Promise.resolve(null)
    if (!API.localFind) return Promise.resolve(null)
    var k = songKey(song)
    var c = localMatchCache[k]
    if (c && c.at + LOCAL_MATCH_TTL > Date.now()) return Promise.resolve(c.hit)
    if (localMatchInflight[k]) return localMatchInflight[k]
    var p = API.localFind(song.singer || '', song.name || '', { limit: 3 }).then(function (res) {
      var hit = (res && res.ok && res.hit) ? res.hit : null
      localMatchCache[k] = { at: Date.now(), hit: hit }
      delete localMatchInflight[k]
      return hit
    }, function () {
      /* 查询失败不能拖累起播：记一个短空结果，直接回落到在线音源 */
      localMatchCache[k] = { at: Date.now(), hit: null }
      delete localMatchInflight[k]
      return null
    })
    localMatchInflight[k] = p
    return p
  }

  function localInfoOf(hit) {
    return {
      url: API.downloadFileUrl(hit.name),
      local: true,
      localMatch: hit,
      realQuality: hit.lossless ? '本地无损' : '本地',
      /* realInfo 直接缓存，命中缓存时 UI 仍能显示格式与体积 */
      realInfo: {
        local: true,
        localMatch: hit,
        codec: hit.ext,
        path: hit.name,
        size: hit.size,
        bitsPerSample: 0,
        sampleRate: 0,
        channels: 0,
      },
      cached: true,
    }
  }

  function resolveUrl(song, quality, opts) {
    opts = opts || {}
    var q = quality || S.quality
    var key = songKey(song) + '|' + q

    /* v3.10 本地已下载文件：直接返回本地地址，不再走音源解析 */
    if (song && song.localUrl) {
      return Promise.resolve({
        url: song.localUrl,
        local: true,
        realQuality: '本地',
        realInfo: { local: true, path: song.localPath || '' },
        cached: true,
      })
    }

    if (!opts.bypass) {
      var hit = cacheGet(key)
      if (hit) return Promise.resolve({ url: hit.url, local: !!(hit.info && hit.info.local), localMatch: (hit.info && hit.info.localMatch) || null, realQuality: hit.realQuality, realInfo: hit.info, cached: true })
      if (urlInflight[key]) return urlInflight[key]
    }

    function remoteResolve() {
      var p = withTimeout(API.songUrl(song, q), opts.timeout || URL_TIMEOUT).then(function (info) {
        if (!info || !info.url) throw new Error('该歌曲暂无可用音源')
        cacheSet(key, info.url, info.realQuality || info.quality || q, info)
        delete urlInflight[key]
        return info
      }, function (e) {
        delete urlInflight[key]
        throw e
      })
      if (!opts.bypass) urlInflight[key] = p
      return p
    }

    /* v62：先查本地库。命中同曲无损文件直接走本地；未命中/查询失败回落在线音源。
       bypass（失败重试）时跳过本地，避免本地文件损坏导致反复卡死同一首。 */
    if (!opts.bypass && opts.local !== false) {
      var lp = localMatchFind(song).then(function (lm) {
        if (lm && lm.url) {
          var info = localInfoOf(lm)
          cacheSet(key, info.url, info.realQuality, info.realInfo)
          return info
        }
        return remoteResolve()
      })
      urlInflight[key] = lp
      lp.catch(function () {}).then(function () { if (urlInflight[key] === lp) delete urlInflight[key] })
      return lp
    }

    return remoteResolve()
  }

  /* 预热：本地解析前 n 首 + 让服务端后台预取（服务端有并发去重与对冲竞速） */
  function warm(list, n) {
    var songs = (list || []).filter(Boolean)
    if (!songs.length) return
    var k = Math.max(1, Math.min(n || 3, songs.length))

    /* 服务端预取：一次请求把前 10 首地址解析好，命中后前端请求直接返回缓存 */
    try { API.songUrlPrefetch(songs.slice(0, 10), S.quality).catch(function () {}) } catch (e) {}

    /* 前端本地缓存：前 k 首并行解析，用户点下去即可立即赋值 audio.src */
    for (var i = 0; i < k; i++) {
      (function (song) {
        var key = songKey(song) + '|' + S.quality
        if (cacheGet(key) || urlInflight[key]) return
        resolveUrl(song, S.quality, { timeout: 9000 }).catch(function () {})
      })(songs[i])
    }
  }

  function warmNext() {
    var n = S.queue.length
    if (n < 2 || S.index < 0) return
    var nextSong = S.queue[clampIndex(S.index + 1)]
    if (!nextSong) return
    var key = songKey(nextSong) + '|' + S.quality
    if (cacheGet(key) || urlInflight[key]) return
    resolveUrl(nextSong, S.quality, { timeout: 9000 }).catch(function () {})
    /* 再往后一首交给服务端预取，降低串行等待 */
    var n2 = S.queue[clampIndex(S.index + 2)]
    if (n2) {
      try { API.songUrlPrefetch([n2], S.quality).catch(function () {}) } catch (e) {}
    }
  }

  /* ---------------- 歌词解析 ---------------- */
  function parseLrc(text) {
    var out = []
    if (!text) return out
    var lines = String(text).split(/\r?\n/)
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i]
      var re = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g
      var m
      var times = []
      while ((m = re.exec(line))) {
        var min = Number(m[1]) || 0
        var sec = Number(m[2]) || 0
        var frac = m[3] ? Number((m[3] + '00').slice(0, 3)) / 1000 : 0
        times.push(min * 60 + sec + frac)
      }
      if (!times.length) continue
      var content = line.replace(/\[[^\]]*\]/g, '').trim()
      if (!content) continue
      for (var j = 0; j < times.length; j++) out.push({ t: times[j], text: content })
    }
    out.sort(function (a, b) { return a.t - b.t })
    return out
  }

  function mergeTranslation(main, trans) {
    if (!trans || !trans.length) return main
    var map = {}
    for (var i = 0; i < trans.length; i++) map[Math.round(trans[i].t * 10)] = trans[i].text
    for (var k = 0; k < main.length; k++) {
      var tr = map[Math.round(main[k].t * 10)]
      if (tr && tr !== main[k].text) main[k].tr = tr
    }
    return main
  }

  function buildLyric(song, token) {
    S.lyric = []
    S.tlyric = []
    S.lyricIndex = -1
    emit('lyric', -1)
    /* v67（build-28）：歌词请求失败自动重试。
       真机上"锁屏暂停 → 解锁"后偶发显示「暂无歌词」，复现路径是：回前台瞬间本地 Node 服务还在
       唤醒中，第一次 /lyric 请求直接失败，旧实现一次失败就清空并定格在"暂无歌词"，只能杀掉重开。
       这里失败后按 1.2s / 2.4s 退避重试两次，仍失败才落空态。 */
    var tries = 0
    var fetchLyric = function () {
      API.lyric(song).then(function (res) {
        if (token !== loadToken) return
        var main = parseLrc(res && res.lyric)
        var trans = parseLrc(res && res.tlyric)
        S.lyric = mergeTranslation(main, trans)
        S.tlyric = trans
        S.lyricIndex = -1
        dlog('lyric:ok', 'lines=' + S.lyric.length + ' retry=' + tries)
        emit('lyric', -1)
      }).catch(function (e) {
        if (token !== loadToken) return
        if (tries < 2) {
          tries++
          dlog('lyric:retry', 'n=' + tries + ' ' + ((e && e.name) || 'error'))
          setTimeout(function () { if (token === loadToken) fetchLyric() }, 1200 * tries)
          return
        }
        dlog('lyric:fail', ((e && e.name) || 'error'))
        S.lyric = []
        emit('lyric', -1)
      })
    }
    fetchLyric()
  }

  /* ---------------- 播放控制 ---------------- */
  function cleanup() {
    loadToken++
    /* v68：清队列时把原生后台播放一起收掉，否则退后台会"凭空"继续出声 */
    if (nativeReady()) {
      nativeMode = false
      nativeHandoff = false
      handoffToken++
      try { nativeApi().stop() } catch (e) {}
    }
    curNativeUrl = ''
    curNativeFallback = ''
    try { audio.pause() } catch (e) {}
    try { audio.removeAttribute('src'); audio.load() } catch (e) {}
    if (bgEl) { try { bgEl.pause() } catch (e) {} try { bgEl.removeAttribute('src'); bgEl.load() } catch (e) {} }
    bgMode = false
    liveEl = audio
    S.index = -1
    S.playing = false
    S.loading = false
    S.booting = false
    S.duration = 0
    S.currentTime = 0
    S.lyric = []
    S.lyricIndex = -1
    emit('song')
    emit('state')
    emit('progress')
    emit('lyric', -1)
  }

  function markSongStart(idx) {
    S.index = idx
    /* 换歌期间原生预约作废，等新地址就绪后再重新预约，避免原生拿旧歌地址起播 */
    curNativeUrl = ''
    curNativeFallback = ''
    S.loading = true
    S.booting = true
    S.error = ''
    S.duration = 0
    S.currentTime = 0
    S.lyric = []
    S.lyricIndex = -1
    S.realQuality = ''
    S.realInfo = null
    emit('song')
    emit('state')
    emit('progress')
    emit('lyric', -1)
  }

  function autoNext(reason) {
    var n = S.queue.length
    if (n < 2) {
      S.loading = false
      S.booting = false
      S.playing = false
      S.error = reason || '播放失败'
      emit('state')
      emit('error', S.error)
      return
    }
    skipStreak++
    if (skipStreak > n) {
      skipStreak = 0
      S.loading = false
      S.booting = false
      S.playing = false
      S.error = '多首歌曲均无法播放，请检查音源'
      emit('state')
      emit('error', S.error)
      return
    }
    emit('error', (reason || '播放失败') + '，已切换下一首')
    setTimeout(function () { playAt(S.index + 1, { attempt: 0 }) }, 120)
  }

  /* v3.19：切歌先把上一首掐掉，再开始解析。
     旧实现只改 audio.src，而 src 要等解析（最长数秒）才赋值，
     这段空窗里上一首一直在唱 —— 就是"刷歌都翻到下一首了，声音还是上一首"。 */
  function silenceCurrent() {
    try { if (!liveEl.paused) liveEl.pause() } catch (e) {}
    S.playing = false
    S.currentTime = 0
    S.duration = 0
  }

  /* v3.19：同曲降档（Hi-Res 拿不到就退无损/320K），替代"一次失败就切歌"
     v63：auto / lossless 这类策略档位不在具体档位链里，旧实现 indexOf 得 -1 会直接掉到
     128k；这里先把策略档展开成实际下探链，再从链头逐级下降。 */
  var LOSSLESS_CHAIN_FE = ['jymaster', 'master', 'hires', 'flac24bit', 'flac']
  function descentChain(q) {
    if (q === 'lossless') return LOSSLESS_CHAIN_FE
    if (q === 'auto') return QUALITY_CHAIN.slice()
    var i = QUALITY_CHAIN.indexOf(q)
    return i < 0 ? QUALITY_CHAIN.slice() : QUALITY_CHAIN.slice(i)
  }
  function downgradeQuality(q, step) {
    var chain = descentChain(q)
    var base = (q === 'auto' || q === 'lossless') ? chain[0] : q
    var i = chain.indexOf(base)
    if (i < 0) i = 0
    return chain[Math.min(chain.length - 1, i + (step || 1))]
  }

  /**
   * 播放队列第 i 首
   * opts.attempt  当前曲目已重试次数（0 起）
   * opts.bypass   强制绕过缓存重新解析
   * opts.q        本次解析使用的音质档位（缺省用全局档位；降档自救时显式传入）
   * opts.timeout  本次解析超时
   */
  function playAt(i, opts) {
    opts = opts || {}
    if (!S.queue.length) return Promise.resolve()
    /* v68：用户在前台要播新歌 → 先把原生后台播放收掉，避免两路同时出声 */
    takeOverWeb()
    var idx = clampIndex(i)
    var song = S.queue[idx]
    var token = ++loadToken
    var attempt = opts.attempt || 0
    var key = songKey(song)
    var q = opts.q || S.quality

    markSongStart(idx)
    silenceCurrent()
    buildLyric(song, token)

    /* 命中本地缓存：立即上屏播放，杜绝"点下去先转圈" */
    var hit = cacheGet(key + '|' + q)
    var p
    if (!opts.bypass && localAuto) {
      /* v62：本地无损优先于远端缓存——预热缓存的在线地址不能盖住本地命中 */
      p = localMatchFind(song).then(function (lm) {
        if (lm && lm.url) {
          var linfo = localInfoOf(lm)
          cacheSet(key, linfo.url, linfo.realQuality, linfo.realInfo)
          return linfo
        }
        var h2 = cacheGet(key + '|' + q)
        if (h2) return { url: h2.url, local: !!(h2.info && h2.info.local), localMatch: (h2.info && h2.info.localMatch) || null, realQuality: h2.realQuality, realInfo: h2.info, cached: true }
        return resolveUrl(song, q, { bypass: !!opts.bypass, timeout: opts.timeout })
      })
    } else {
      /* bypass（失败自愈）时不能吃本地缓存，否则本地文件损坏会反复卡在同一首 */
      var useHit = hit && !(opts.bypass && hit.info && hit.info.local)
      p = useHit
        ? Promise.resolve({ url: hit.url, local: !!(hit.info && hit.info.local), localMatch: (hit.info && hit.info.localMatch) || null, realQuality: hit.realQuality, realInfo: hit.info, cached: true })
        : resolveUrl(song, q, { bypass: !!opts.bypass, timeout: opts.timeout })
    }

    return p.then(function (info) {
      if (token !== loadToken) return null
      if (!info || !info.url) throw new Error('该歌曲暂无可用音源')
      S.realQuality = info.realQuality || info.quality || q
      S.realInfo = info.realInfo || info || null
      S.localMatch = info.local ? (info.localMatch || null) : null
      /* v56：把服务端 probe 出的真实流参数交给音效引擎，供诊断面板显示 */
      if (window.AudioFX && AudioFX.setStreamInfo) {
        try {
          AudioFX.setStreamInfo({
            codec: (S.realInfo && S.realInfo.codec) || S.realQuality || '',
            bitsPerSample: (S.realInfo && S.realInfo.bitsPerSample) || 0,
            sampleRate: (S.realInfo && S.realInfo.sampleRate) || 0,
            channels: (S.realInfo && S.realInfo.channels) || 0,
          })
        } catch (e) {}
      }
      var playUrl = info.local ? info.url : API.proxyUrl(info.url)
      /* 原生接管用的地址与网页层完全同一路（本地代理同样走 Range），进度才对得上 */
      curNativeUrl = playUrl || ''
      curNativeFallback = info.local ? '' : (info.url || '')
      liveEl.src = playUrl
      liveEl.load()
      /* 回前台交接：原生可能已经把这歌唱到中段，按 startAt 落位，进度不跳变 */
      if (Number(opts.startAt) > 0) {
        seekGuard.target = Number(opts.startAt)
        seekGuard.until = Date.now() + 1500
        armSeek(liveEl, Number(opts.startAt))
        S.currentTime = Number(opts.startAt)
        emit('progress')
      }
      ensureFx()
      emit('quality', S.realQuality, 'real')
      /* v62：告知 UI 本曲是否走了本地文件，用于显示「本地无损」标识 */
      emit('local', S.localMatch)
      if (opts.autoplay === false) {
        S.loading = false
        S.booting = false
        S.playing = false
        try { liveEl.pause() } catch (e) {}
        emit('state')
        emit('song')
        setMediaSession(song)
        armNative(true)
        warmNext()
        return null
      }
      return liveEl.play()
    }).then(function (r) {
      if (r === null || token !== loadToken) return
      S.loading = false
      S.booting = false
      S.playing = true
      failCount[key] = 0
      skipStreak = 0
      emit('state')
      emit('song')
      API.historyAdd(song).catch(function () {})
      setMediaSession(song)
      /* 一开始播就把位置预约给原生：真机上 willResignActive 可能抢在 JS 之前触发，
         只靠 hide 事件再传可能已经晚了（进程已被挂起） */
      armNative(true)
      warmNext()
    }).catch(function (e) {
      if (token !== loadToken) return
      var name = (e && e.name) || ''
      var msg = (e && e.message) || '播放失败'

      /* 用户手势被拦截（自动播放策略）：保持就绪状态，等用户点播放 */
      if (/NotAllowed|AbortError|interrupted/i.test(name)) {
        S.loading = false
        S.booting = false
        S.error = '已就绪，点击播放按钮开始'
        emit('state')
        return
      }

      failCount[key] = (failCount[key] || 0) + 1

      /* v62：这一轮如果走的是本地文件（格式不被支持 / 文件损坏），把它从可命中集合里摘掉，
         并清掉指向本地地址的缓存，保证自愈重试与后续播放都回到在线音源 */
      if (S.localMatch) {
        delete urlCache[key + '|' + q]
        localMatchCache[key] = { at: Date.now(), hit: null }
        S.localMatch = null
        emit('local', null)
      }

      /* v3.19：失败不再"一次就切歌"，改成同曲自愈两轮：
         第 1 轮 绕过缓存换音源重解析（同档位），第 2 轮 同曲降档重解析。
         两轮都拿不到地址才真正切下一首，避免慢歌被误判成"解析失败"。 */
      if (attempt < 2) {
        var dq = downgradeQuality(q, attempt)
        var next = { attempt: attempt + 1, bypass: true, q: attempt === 0 ? q : dq }
        if (attempt > 0) next.timeout = 7000
        playAt(idx, next)
        return
      }
      autoNext(msg)
    })
  }

  function playList(list, startIndex) {
    S.queue = Array.isArray(list) ? list.slice() : []
    emit('queue')
    if (!S.queue.length) { cleanup(); return Promise.resolve() }
    warm(S.queue, 3)
    return playAt(typeof startIndex === 'number' ? startIndex : 0)
  }

  function setQueue(list, startIndex) {
    return playList(list, startIndex)
  }

  function addToQueue(songs, playNow) {
    if (!Array.isArray(songs) || !songs.length) return 0
    var exist = {}
    for (var i = 0; i < S.queue.length; i++) exist[songKey(S.queue[i])] = true
    var added = 0
    for (var j = 0; j < songs.length; j++) {
      var k = songKey(songs[j])
      if (exist[k]) continue
      S.queue.push(songs[j])
      exist[k] = true
      added++
    }
    emit('queue')
    if (playNow || S.index < 0) playAt(S.index < 0 ? 0 : S.index)
    return added
  }

  function toggle() {
    /* v67（build-28）：记录"最后一次用户主动播放/暂停"的时间。
       app.js 回前台自愈时用它区分「系统在锁屏时掐断」和「用户自己按了暂停」，
       只有前者才自动续播，绝不覆盖用户的暂停意图。 */
    S.lastToggleAt = Date.now()
    if (!S.queue.length) return
    /* v68：原生接管期，播/停直接下发给 AVPlayer（网页元素已闭麦，动它没用） */
    if (nativeMode) {
      var napi = nativeApi()
      if (S.playing) {
        try { napi.pause() } catch (e) {}
        S.playing = false
      } else {
        try { napi.resume() } catch (e) {}
        S.playing = true
      }
      dlog('toggle', 'native playing=' + (S.playing ? 1 : 0))
      emit('state')
      return
    }
    if (S.index < 0) { playAt(0); return }
    if (!liveEl.src) { playAt(S.index, { bypass: true }); return }
    if (S.playing) {
      /* 有淡出时长时先淡出再暂停，避免硬切（淡出只作用于音效链上的主元素） */
      if (liveEl === audio && window.AudioFX) AudioFX.fadeOut(function () { try { liveEl.pause() } catch (e) {} })
      else { try { liveEl.pause() } catch (e) {} }
      return
    }
    /* v64：后台里起播时若主元素已被音频图接管，直接走直出元素，避免"进度在走但没声" */
    if (isHidden() && fxCaptured()) {
      /* 已经在后台直出模式（如锁屏/耳机按下暂停后再起播）：直接续播直出元素 */
      if (bgMode) { try { liveEl.play() } catch (e) {} ; return }
      toBackground(true)
      return
    }
    ensureFx()
    dlog('play', 'call hidden=' + (isHidden() ? 1 : 0) + ' bgMode=' + (bgMode ? 1 : 0) +
      ' t=' + (Math.round((liveEl.currentTime || 0) * 100) / 100) + ' src=' +
      String(liveEl.currentSrc || liveEl.src || '').slice(0, 60))
    liveEl.play().catch(function (e) {
      var name = (e && e.name) || ''
      /* v66：起播被拒（NotAllowedError 等）是"后台/黑屏没声"最硬的证据，必须留痕 */
      dlog('play:reject', name + ' ' + ((e && e.message) ? String(e.message).slice(0, 80) : '') +
        ' hidden=' + (isHidden() ? 1 : 0) + ' bgMode=' + (bgMode ? 1 : 0))
      dsnap('play-reject')
      if (/NotAllowed/i.test(name)) {
        emit('error', '请再点一次播放')
        return
      }
      /* 播放位置已失效（缓存过期/链接被拒）→ 重新解析一次 */
      playAt(S.index, { attempt: 1, bypass: true })
    })
  }

  function randomIndex() {
    var n = S.queue.length
    if (n < 2) return 0
    var i = S.index
    var t = 0
    while (t < 12) {
      var r = Math.floor(Math.random() * n)
      if (r !== i) return r
      t++
    }
    return (i + 1) % n
  }

  function next() {
    if (!S.queue.length) return
    playAt(S.playMode === 'shuffle' ? randomIndex() : S.index + 1)
  }

  function prev() {
    if (!S.queue.length) return
    if (S.currentTime > 3) { seek(0); return }
    playAt(S.playMode === 'shuffle' ? randomIndex() : S.index - 1)
  }

  var MODES = ['order', 'single', 'shuffle']

  function setPlayMode(mode) {
    if (MODES.indexOf(mode) < 0) mode = 'order'
    S.playMode = mode
    try { localStorage.setItem('pmode', mode) } catch (e) {}
    emit('mode', mode)
    return mode
  }

  function cyclePlayMode() {
    var i = MODES.indexOf(S.playMode)
    return setPlayMode(MODES[(i + 1) % MODES.length])
  }

  function seek(sec) {
    var el = audibleEl() || liveEl
    var d = S.duration || (el && el.duration) || 0
    if (!d || !isFinite(d)) return
    var t = Math.max(0, Math.min(d, Number(sec) || 0))
    /* v68：原生接管期，拖动必须下发给 AVPlayer 才真的动，网页元素此时不说话 */
    if (nativeMode) {
      try { nativeApi().seek(t) } catch (e) {}
      S.currentTime = t
      S.lyricIndex = -1
      dlog('seek', 'native to=' + (Math.round(t * 100) / 100) + ' dur=' + (Math.round(d * 100) / 100))
      emit('progress')
      syncLyricIndex()
      return
    }
    /* v65（拖动快进卡顿）：seek 保护窗口。松手后内核要重新发 Range 请求再解码，
       这段等待里 timeupdate / currentTime 仍会报旧位置；不拦住的话进度条会被拽回去、
       歌词也按旧位置重算 —— 观感就是"拖了没反应/又弹回来"。只在元素未就绪时走 armSeek 补位，
       已就绪就直接写 currentTime，不重建节点、不动 src、不动音频图。 */
    seekGuard.target = t
    seekGuard.until = Date.now() + 1500
    /* v66：seek 埋点。真机上"快进卡住"到底是没发请求、请求 416、还是解码没跟上，
       只有把"从哪 seek 到哪、元素就绪状态、之后何时 playing"连起来看才能判断；
       请求侧的 206/416 由 server/index.js 记在原生日志里，导出时合并。 */
    dlog('seek', 'from=' + (Math.round((el ? (el.currentTime || 0) : 0) * 100) / 100) +
      ' to=' + (Math.round(t * 100) / 100) + ' dur=' + (Math.round(d * 100) / 100) +
      ' rs=' + (el ? el.readyState : -1) + ' ns=' + (el ? el.networkState : -1) +
      ' el=' + (el ? (el === audio ? 'main' : (el === bgEl ? 'bg' : '?')) : 'none') +
      ' src=' + (el ? String(el.currentSrc || el.src || '').slice(0, 60) : '-'))
    armSeek(el, t)
    S.currentTime = t
    /* 行号按新位置重算，避免沿用拖动前的高亮行（否则要等下一次事件才纠正） */
    S.lyricIndex = -1
    emit('progress')
    syncLyricIndex()
  }

  function setQuality(q) {
    if (!q) return
    var changed = q !== S.quality
    S.quality = q
    emit('quality', q, 'requested')
    API.setConfig({ quality: q }).catch(function () {})
    if (!changed) return
    if (S.index < 0 || !liveEl.src) return
    /* v55（真机问题 1）：换源会重建解码链，AudioContext 可能已进入 suspended，
       此时 MediaElementSource 的输出被内核挂起 → 有进度无声音。
       这里仍在点击手势栈内，直接 resume 一次成本最低、成功率最高。 */
    if (window.AudioFX) { try { AudioFX.resume() } catch (e) {} }
    var pos = S.currentTime
    var wasPlaying = S.playing
    playAt(S.index).then(function () {
      if (pos > 0) seek(pos)
      if (!wasPlaying) { try { liveEl.pause() } catch (e) {} }
    })
  }

  function removeFromQueue(i) {
    if (i < 0 || i >= S.queue.length) return
    var wasCurrent = i === S.index
    S.queue.splice(i, 1)
    emit('queue')
    if (!S.queue.length) { cleanup(); return }
    if (wasCurrent) {
      playAt(Math.min(i, S.queue.length - 1))
    } else if (i < S.index) {
      S.index--
      emit('state')
    }
  }

  /* ---------------- 歌词同步 ---------------- */
  function syncLyricIndex() {
    var list = S.lyric
    if (!list.length) return
    /* 行切换与逐字填充共用同一提前量（来自 app.js 的 LYRIC_SYNC.lead），
       保证「高亮切行」与「填字推进」严格同步，不再各自偏移 */
    var lead = (typeof window !== 'undefined' && typeof window.__LYRIC_LEAD === 'number') ? window.__LYRIC_LEAD : 0.12
    /* v65：基准时间取"真正出声元素"的 currentTime（后台时是直出元素），
       不再使用 S.currentTime —— 后者只在 timeupdate 时刷新，本身就滞后。 */
    var t = audibleTime() + lead
    var idx = -1
    var lo = 0
    var hi = list.length - 1
    while (lo <= hi) {
      var mid = (lo + hi) >> 1
      if (list[mid].t <= t) { idx = mid; lo = mid + 1 } else { hi = mid - 1 }
    }
    if (idx !== S.lyricIndex) {
      S.lyricIndex = idx
      emit('lyric', idx)
    }
  }

  /* ---------------- 系统媒体控制 ---------------- */
  function setMediaSession(song) {
    if (!('mediaSession' in navigator)) return
    try {
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: song.name || '未知歌曲',
        artist: song.singer || '',
        album: song.albumName || '',
        artwork: song.img ? [{ src: API.mediaUrl(song.img, 800), sizes: '800x800', type: 'image/jpeg' }] : [],
      })
      navigator.mediaSession.setActionHandler('play', function () { toggle() })
      navigator.mediaSession.setActionHandler('pause', function () { toggle() })
      navigator.mediaSession.setActionHandler('previoustrack', function () { prev() })
      navigator.mediaSession.setActionHandler('nexttrack', function () { next() })
    } catch (e) {}
  }

  /* ---------------- 音频事件 ---------------- */
  /* v55（真机问题 7/8）：iOS 上音频走 /api/proxy 的流式响应时，audio.duration 常常
     一直是 NaN/Infinity（未拿到 Content-Length 或 Range 响应），进度条就永远显示
     00:00 且无法拖动。这里用音源自带的 interval（"03:45"）兜底。 */
  function songDuration(song) {
    if (!song) return 0
    var v = song.interval != null ? song.interval : (song.duration != null ? song.duration : song.dt)
    if (typeof v === 'number') return isFinite(v) && v > 0 ? v : 0
    var str = String(v == null ? '' : v).trim()
    if (!str) return 0
    var m = str.match(/^(\d{1,3}):(\d{1,2})(?::(\d{1,2}))?/)
    if (m) {
      return m[3] != null
        ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
        : Number(m[1]) * 60 + Number(m[2])
    }
    var n = Number(str)
    return isFinite(n) && n > 0 ? n : 0
  }

  function syncDuration(el) {
    var node = el || liveEl
    var d = node ? node.duration : NaN
    if (isFinite(d) && d > 0) { S.duration = d; return }
    var alt = songDuration(S.queue[S.index])
    S.duration = alt > 0 ? alt : 0
  }

  /* v64：同一套事件语义绑到两个元素（音效链主元素 + 后台直出元素）。
     只有"当前播出方"的事件才允许改写状态，否则切换瞬间两个元素的事件会互相打架。 */
  function bindAudioEl(el) {
    el.addEventListener('loadedmetadata', function () {
      /* 切换元素时落的待补播放位置，在这里补上（元数据到了 seek 才生效） */
      if (el.__lxSeek != null) {
        try { el.currentTime = el.__lxSeek } catch (e) {}
        el.__lxSeek = null
      }
      if (el !== liveEl) return
      syncDuration(el)
      /* 部分内核换源后会重置 playbackRate，这里按音效配置重新下发 */
      if (el === audio && window.AudioFX) { try { AudioFX.reapply() } catch (e) {} }
      emit('progress')
    })
    el.addEventListener('durationchange', function () {
      if (el !== liveEl) return
      syncDuration(el)
      emit('progress')
    })
    el.addEventListener('timeupdate', function () {
      if (el !== liveEl) return
      var t = el.currentTime || 0
      /* v65：seek 未落地前上报的是旧位置，丢掉，别把进度和歌词拽回去 */
      if (seekGuard.until > Date.now() && Math.abs(t - seekGuard.target) > 0.6) return
      S.currentTime = t
      if (!S.duration) syncDuration(el)
      emit('progress')
      syncLyricIndex()
    })
    el.addEventListener('play', function () {
      if (el !== liveEl) return
      S.playing = true
      S.loading = false
      S.booting = false
      skipStreak = 0
      if (el === audio && window.AudioFX) { try { AudioFX.fadeIn() } catch (e) {} }
      emit('state')
    })
    el.addEventListener('pause', function () {
      if (el !== liveEl) return
      S.playing = false
      emit('state')
    })
    el.addEventListener('waiting', function () {
      if (el !== liveEl) return
      S.loading = true
      emit('state')
    })
    el.addEventListener('playing', function () {
      if (el !== liveEl) return
      /* v65：真正恢复出声说明 seek 已完成，解除保护窗口 */
      seekGuard.until = 0
      S.loading = false
      S.booting = false
      S.playing = true
      emit('state')
    })
    el.addEventListener('canplay', function () {
      if (el !== liveEl) return
      S.loading = false
      emit('state')
    })
    el.addEventListener('seeked', function () {
      if (el !== liveEl) return
      /* v65：seek 已落地，解除保护窗口并立即按新位置刷一次进度与歌词 */
      seekGuard.until = 0
      S.currentTime = el.currentTime || 0
      emit('progress')
      syncLyricIndex()
    })
    el.addEventListener('ended', function () {
      if (el !== liveEl) return
      emit('ended')
      if (S.playMode === 'single' && S.index >= 0) {
        seek(0)
        emit('state')
        try { el.play() } catch (e) {}
        return
      }
      next()
    })
    el.addEventListener('error', function () {
      if (el !== liveEl) return
      if (!el.src) return
      var song = S.queue[S.index]
      var key = songKey(song)
      failCount[key] = (failCount[key] || 0) + 1
      S.loading = false
      S.playing = false
      emit('state')
      if (failCount[key] < 2 && S.index >= 0) {
        /* 播放地址可能已过期：绕过缓存重新解析一次 */
        if (key) delete urlCache[key + '|' + S.quality]
        playAt(S.index, { attempt: 1, bypass: true })
        return
      }
      autoNext('音频加载失败')
    })
  }
  bindAudioEl(audio)
  bindBackgroundSwitch()
  /* v66：主元素登记进诊断日志（diaglog.js 按 id 找得到；这里显式 bind 一次保证不漏） */
  try {
    if (window.DiagLog) {
      DiagLog.bindEl(audio, 'main')
      DiagLog.start()
      dlog('boot', 'build=' + ((window.BUILD_INFO && BUILD_INFO.build) || '?') +
        ' commit=' + ((window.BUILD_INFO && BUILD_INFO.commit) || '?') +
        ' fx=' + (window.AudioFX && AudioFX.diag ? JSON.stringify(AudioFX.diag().enabled) : 'none'))
    }
  } catch (e) {}
  /* v65：常驻高频时钟（200ms），进度与歌词不再依赖 4Hz 的 timeupdate */
  startClock()

  window.Player = {
    on: on,
    songKey: songKey,
    bind: on,
    once: once,
    get state() { return S },
    get current() { return S.queue[S.index] || null },
    get audio() { return audio },
    /* v64：当前真正在播的元素（前台=音效链主元素 audio，后台=直出元素），UI 取进度只看这个 */
    get el() { return liveEl },
    /* v65：歌词/进度直接向这里取时间，绕开 4Hz timeupdate 的滞后 */
    now: audibleTime,
    /* v67（build-28）：回前台自愈时按当前歌曲重拉一次歌词（当前 loadToken 一致，不会打乱切歌） */
    reloadLyric: function () {
      var song = S.queue[S.index]
      if (!song) return false
      buildLyric(song, loadToken)
      return true
    },
    get audibleEl() { return audibleEl() },
    /* v65：歌词不同步的自检口径（真机上用 console 调 Player.lyricDiag() 一眼看出卡在哪层） */
    lyricDiag: function () {
      var el = audibleEl()
      return {
        source: el === bgEl ? 'bg' : (el === audio ? 'main' : 'none'),
        elTime: el ? (el.currentTime || 0) : 0,
        stateTime: S.currentTime,
        drift: el ? Math.round(((el.currentTime || 0) - S.currentTime) * 1000) / 1000 : 0,
        duration: S.duration,
        lyricIndex: S.lyricIndex,
        lyricLines: S.lyric.length,
        lead: (typeof window !== 'undefined' && typeof window.__LYRIC_LEAD === 'number') ? window.__LYRIC_LEAD : 0.12,
        bgMode: bgMode,
        clockAgeMs: lastClockAt ? (Date.now() - lastClockAt) : -1,
      }
    },
    setQueue: setQueue,
    playList: playList,
    warm: warm,
    addToQueue: addToQueue,
    playAt: playAt,
    toggle: toggle,
    next: next,
    prev: prev,
    seek: seek,
    enableDiag: function () { ensureFx(true) },
    setQuality: setQuality,
    setPlayMode: setPlayMode,
    cyclePlayMode: cyclePlayMode,
    get playMode() { return S.playMode },
    removeFromQueue: removeFromQueue,
    /* v62：在线点歌自动匹配本地高音质（本地无损优先）开关 */
    get localAuto() { return localAuto },
    setLocalAuto: function (v) {
      localAuto = !!v
      try { localStorage.setItem('localAuto', localAuto ? '1' : '0') } catch (e) {}
      if (!localAuto) {
        /* 关掉后清空本地命中缓存，下次起播走在线音源 */
        localMatchCache = {}
        S.localMatch = null
        emit('local', null)
      }
      emit('localAuto', localAuto)
      return localAuto
    },
    /* 手动刷新本地库（外部拷入新文件后立即生效，无需等 60s TTL） */
    refreshLocal: function () {
      localMatchCache = {}
      if (!API.localFind) return Promise.resolve(false)
      return API.localFind('', '', { refresh: true }).then(function () { return true }, function () { return false })
    },
    clear: cleanup,
    /* v68：原生后台接管的自检口子（真机排查用，不影响播放） */
    nativeInfo: function () {
      var api = nativeApi()
      return {
        available: nativeReady(),
        mode: nativeMode,
        handoff: nativeHandoff,
        url: curNativeUrl ? String(curNativeUrl).slice(-64) : '',
        local: !curNativeFallback,
        status: api && api.status ? api.status() : null
      }
    },
    armNative: function () { armNative(true) },
    handBackNative: function () { return handBackFromNative() },
    init: function () {
      bindFxGesture()
      try {
        var pm = localStorage.getItem('pmode')
        if (pm && MODES.indexOf(pm) >= 0) S.playMode = pm
        emit('mode', S.playMode)
        var la = localStorage.getItem('localAuto')
        if (la === '0') localAuto = false
        emit('localAuto', localAuto)
      } catch (e) {}
      return API.config().then(function (res) {
        if (res && res.config && res.config.quality) {
          S.quality = res.config.quality
          emit('quality', S.quality, 'requested')
        }
        /* v56：音效配置从 config.json 恢复；此处只载入参数，不建 AudioContext，
           避免未开音效时因上下文挂起导致没有声音 */
        if (res && res.config && window.AudioFX) {
          try { AudioFX.load(res.config.audioFx) } catch (e) { console.warn('[player] fx load', e) }
        }
        return res
      }).catch(function () {})
    },
  }
})()
