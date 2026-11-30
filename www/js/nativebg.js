/* v68（build-29）网页侧 ↔ 原生后台播放桥
 *
 * 只有一个职责：把"网页正在播什么、播到哪"翻译成原生层的预约信息，并把原生层的
 * 播放状态回灌给网页。真正的出声交接由原生 LXBGPlayer（hooks/ios-native-bgplayer.js）完成。
 *
 * 为什么要做这件事：App 进后台后 WKWebView 的 WebContent 进程会被系统挂起，
 * <audio> 与 WebAudio 一起冻结；AVAudioSession 设成 Playback 只解决"允许出声"，
 * 不解决"进程被冻住没人解码"。所以后台必须由原生 AVPlayer 用同一路音频地址接着播。
 *
 * 降级约定：非 iOS / 原生插件不可用时，所有方法都是安全 no-op 并返回 false/null，
 * 上层（player.js）据此回落到原来的直出元素通道，绝不会因为本模块出问题而停播。
 */
(function (global) {
  'use strict'

  var PLUGIN = 'LXBGPlayer'
  var TICK_MS = 500

  var State = {
    available: false,
    probed: false,
    probing: false,
    active: false,
    starting: false,
    url: '',
    lastPos: 0,
    lastTickAt: 0,
    lastPlaying: false,
    advanced: 0,
    duration: 0,
    listeners: []
  }

  function nowMs () {
    return Date.now()
  }

  function isIos () {
    try {
      if (global.cordova && global.cordova.platformId) return global.cordova.platformId === 'ios'
      return /iPad|iPhone|iPod/.test(navigator.userAgent || '')
    } catch (e) {
      return false
    }
  }

  function exec (method, args, success, fail) {
    try {
      if (!global.cordova || typeof global.cordova.exec !== 'function') return false
      global.cordova.exec(success || function () {}, fail || function () {}, PLUGIN, method, args || [])
      return true
    } catch (e) {
      return false
    }
  }

  function emit (ev) {
    var list = State.listeners.slice()
    for (var i = 0; i < list.length; i++) {
      try {
        list[i](ev)
      } catch (e) {}
    }
  }

  /* 统一的预约信息格式（原生侧按 position + (now - positionAt) 线性推算真实位置，
     所以不需要高频上报，1~2 秒一次足够） */
  function buildState (s) {
    s = s || {}
    var pos = Number(s.position)
    if (!isFinite(pos) || pos < 0) pos = 0
    var dur = Number(s.duration)
    if (!isFinite(dur) || dur < 0) dur = 0
    var meta = s.meta || {}
    var next = s.next || null
    var out = {
      url: s.url || '',
      fallbackUrl: s.fallbackUrl || '',
      position: pos,
      positionAt: nowMs(),
      playing: s.playing ? 1 : 0,
      duration: dur,
      meta: {
        title: meta.title || '',
        artist: meta.artist || '',
        album: meta.album || '',
        artwork: meta.artwork || ''
      }
    }
    if (next && next.url) {
      out.next = {
        url: next.url,
        title: next.title || '',
        artist: next.artist || '',
        album: next.album || '',
        artwork: next.artwork || ''
      }
    }
    return out
  }

  function onNativeEvents (msg) {
    if (!msg || typeof msg !== 'object') return
    var type = msg.type || ''
    if (type === 'started') {
      State.active = true
      State.starting = false
      if (isFinite(Number(msg.position))) State.lastPos = Number(msg.position)
      State.lastPlaying = !!Number(msg.playing)
      State.lastTickAt = nowMs()
      emit({ type: 'started', from: msg.from || '', position: State.lastPos })
      emit({ type: 'state', position: State.lastPos, playing: State.lastPlaying })
      return
    }
    if (type === 'tick') {
      var pos = Number(msg.position)
      if (isFinite(pos)) State.lastPos = pos
      var dur = Number(msg.duration)
      if (isFinite(dur) && dur > 0) State.duration = dur
      State.lastTickAt = nowMs()
      var playing = !!Number(msg.playing)
      if (playing !== State.lastPlaying) {
        State.lastPlaying = playing
        emit({ type: 'state', position: State.lastPos, playing: playing })
      }
      emit({ type: 'tick', position: State.lastPos, duration: State.duration, playing: playing })
      return
    }
    if (type === 'ready') {
      var d2 = Number(msg.duration)
      if (isFinite(d2) && d2 > 0) State.duration = d2
      emit({ type: 'ready', duration: State.duration })
      return
    }
    if (type === 'ended') {
      State.lastPlaying = false
      emit({ type: 'ended', position: State.lastPos })
      emit({ type: 'state', position: State.lastPos, playing: false })
      return
    }
    if (type === 'advanced') {
      State.advanced = Number(msg.index) || State.advanced + 1
      State.lastPos = 0
      emit({ type: 'advanced', index: State.advanced, title: msg.title || '' })
      return
    }
    if (type === 'remote') {
      var action = msg.action || ''
      if (action === 'play') State.lastPlaying = true
      if (action === 'pause') State.lastPlaying = false
      if (action === 'seek' && isFinite(Number(msg.position))) {
        State.lastPos = Number(msg.position)
        State.lastTickAt = nowMs()
      }
      emit({ type: 'remote', action: action, position: State.lastPos })
      if (action === 'play' || action === 'pause') {
        emit({ type: 'state', position: State.lastPos, playing: State.lastPlaying })
      }
      return
    }
    if (type === 'error') {
      emit({ type: 'error', message: msg.message || 'native-error' })
    }
  }

  var NativeBG = {
    get available () {
      return State.available
    },
    get active () {
      return State.active
    },
    get advanced () {
      return State.advanced
    },
    get url () {
      return State.url
    },

    on: function (fn) {
      if (typeof fn === 'function') State.listeners.push(fn)
    },
    off: function (fn) {
      var i = State.listeners.indexOf(fn)
      if (i >= 0) State.listeners.splice(i, 1)
    },

    /* 探测原生插件是否可用（deviceready 后调用；重复调用会合并） */
    probe: function () {
      if (!isIos()) return false
      if (State.probing) return false
      State.probing = true
      var ok = exec('probe', [], function (res) {
        State.probing = false
        State.probed = true
        State.available = !!(res && Number(res.available))
        if (State.available && res && res.active) State.active = true
        emit({ type: 'probe', available: State.available })
      }, function () {
        State.probing = false
        State.probed = true
        State.available = false
        emit({ type: 'probe', available: false })
      })
      if (!ok) {
        State.probing = false
        State.probed = true
        State.available = false
      }
      return ok
    },

    /* 前台播放中：把当前进度预约给原生（进后台时原生据此立刻起播） */
    arm: function (s) {
      if (!State.available) return false
      var st = buildState(s)
      if (!st.url) return false
      State.url = st.url
      State.lastPos = st.position
      State.lastPlaying = !!st.playing
      State.lastTickAt = nowMs()
      if (!State.active) {
        /* 原生未接管时，预约信息就是"进后台要播什么"的唯一来源；
           这里同时维护一份本地状态，供 leave()/estimatedPosition() 使用 */
        State.duration = st.duration
      }
      return exec('arm', [st], function () {}, function () {})
    },

    /* 已判定要进后台（或已进后台）：立刻交给原生接着播 */
    start: function (s) {
      if (!State.available) return false
      if (State.starting) return true
      var st = buildState(s)
      if (!st.url) return false
      State.starting = true
      State.url = st.url
      State.lastPos = st.position
      State.lastPlaying = !!st.playing
      State.lastTickAt = nowMs()
      if (st.duration > 0) State.duration = st.duration
      var sent = exec('start', [st], function (res) {
        /* 原生 start 用 keepCallback 挂在同一个回调上持续推送 tick / ended / advanced / remote，
           这里按 type 分流：带 type 的是后续事件，不带 type 的才是本次起播回执 */
        if (res && typeof res === 'object' && res.type) {
          onNativeEvents(res)
          return
        }
        State.starting = false
        if (!res) return
        if (!Number(res.ok)) {
          State.active = false
          emit({ type: 'error', message: res.reason || 'start-rejected' })
          emit({ type: 'state', position: State.lastPos, playing: false })
          return
        }
        State.active = true
        if (isFinite(Number(res.position))) State.lastPos = Number(res.position)
        if (isFinite(Number(res.duration)) && Number(res.duration) > 0) State.duration = Number(res.duration)
        if (res.playing !== undefined) State.lastPlaying = !!Number(res.playing)
        State.lastTickAt = nowMs()
        emit({ type: 'started', from: 'js', position: State.lastPos, reused: !!Number(res.reused) })
        emit({ type: 'state', position: State.lastPos, playing: State.lastPlaying })
      }, function () {
        State.starting = false
        State.active = false
        emit({ type: 'error', message: 'start-failed' })
        emit({ type: 'state', position: State.lastPos, playing: false })
      })
      if (!sent) {
        State.starting = false
        return false
      }
      return true
    },

    pause: function () {
      if (!State.available || !State.active) return false
      State.lastPlaying = false
      State.lastPos = this.estimatedPosition()
      State.lastTickAt = nowMs()
      return exec('pause', [], function () {}, function () {})
    },

    resume: function () {
      if (!State.available || !State.active) return false
      State.lastPlaying = true
      State.lastTickAt = nowMs()
      return exec('resume', [], function () {}, function () {})
    },

    seek: function (pos, playing) {
      if (!State.available || !State.active) return false
      var p = Number(pos)
      if (!isFinite(p) || p < 0) p = 0
      State.lastPos = p
      State.lastTickAt = nowMs()
      if (playing !== undefined) State.lastPlaying = !!playing
      return exec('seekTo', [{ position: p }], function () {}, function () {})
    },

    /* 回前台：原生交出真实位置后彻底退出，网页侧按这个位置续播 */
    leave: function () {
      if (!State.available) return null
      if (!State.active && !State.starting) return null
      var self = this
      var result = null
      var done = false
      exec('stop', [], function (res) {
        done = true
        result = res || null
        State.active = false
        State.starting = false
        if (res) {
          if (isFinite(Number(res.position))) State.lastPos = Number(res.position)
          if (isFinite(Number(res.duration)) && Number(res.duration) > 0) State.duration = Number(res.duration)
          if (res.playing !== undefined) State.lastPlaying = !!Number(res.playing)
          State.advanced = Number(res.advanced) || 0
        }
        result = {
          position: State.lastPos,
          duration: State.duration,
          playing: State.lastPlaying,
          advanced: State.advanced,
          url: (res && res.url) || State.url
        }
        emit({ type: 'leave', position: result.position, playing: result.playing, advanced: result.advanced })
      }, function () {
        done = true
        State.active = false
        State.starting = false
        emit({ type: 'error', message: 'stop-failed' })
      })
      /* cordova.exec 是异步的，但 stop 必须尽快生效；这里返回一个同步快照，
         真正的权威位置通过 onEvent('leave') 回灌。 */
      return done || true
    },

    /* 向原生要一次权威状态：回前台时网页侧可能因为进程被挂起而不知道原生已经自动起播，
       直接查一次可以避免"原生还在放 + 网页元素接着放"的双路出声。 */
    refresh: function (cb) {
      var self = this
      var finish = function (active) {
        State.active = !!active
        if (!active) State.starting = false
        emit({ type: 'refresh', active: State.active })
        if (typeof cb === 'function') {
          try { cb(State.active, self.status()) } catch (e) {}
        }
      }
      if (!State.available) { finish(false); return false }
      var sent = exec('status', [], function (res) {
        if (res && typeof res === 'object') {
          if (res.position !== undefined && isFinite(Number(res.position))) State.lastPos = Number(res.position)
          if (res.playing !== undefined) State.lastPlaying = !!Number(res.playing)
          if (isFinite(Number(res.duration)) && Number(res.duration) > 0) State.duration = Number(res.duration)
          if (res.url) State.url = res.url
          finish(!!Number(res.active))
          return
        }
        finish(false)
      }, function () { finish(false) })
      if (!sent) finish(false)
      return true
    },

    /* 立刻收掉原生播放（清队列/换歌时用，不等回调） */
    stop: function (cb) {
      State.active = false
      State.starting = false
      State.lastPlaying = false
      if (!State.available) { if (typeof cb === 'function') cb(null); return false }
      return exec('stop', [], function (res) {
        if (typeof cb === 'function') cb(res || null)
      }, function () { if (typeof cb === 'function') cb(null) })
    },

    status: function () {
      return {
        available: State.available,
        active: State.active,
        position: State.lastPos,
        playing: State.lastPlaying,
        duration: State.duration,
        advanced: State.advanced,
        url: State.url
      }
    },

    /* 原生 0.5s 上报一次，两次上报之间按播放状态线性外推，保证歌词与进度不生跳 */
    estimatedPosition: function () {
      var p = State.lastPos || 0
      if (State.lastPlaying && State.lastTickAt) {
        var dt = (nowMs() - State.lastTickAt) / 1000
        if (dt > 0 && dt < 5) p += dt
      }
      if (State.duration > 0 && p > State.duration) p = State.duration
      return p
    },

    isPlaying: function () {
      return !!(State.active && State.lastPlaying)
    },

    /* 沙盒里已启动就绪后调一次；deviceready 之后 + 1.2s / 4s 各探一次兜底 */
    init: function () {
      if (!isIos()) return
      var self = this
      self.probe()
      setTimeout(function () {
        if (!State.probed || !State.available) self.probe()
      }, 1200)
      setTimeout(function () {
        if (!State.available) self.probe()
      }, 4000)
      try {
        global.addEventListener('resign', function () {
          emit({ type: 'app-resign' })
        }, false)
      } catch (e) {}
    }
  }

  global.NativeBG = NativeBG
  global.__NativeBGReady = true

  if (global.cordova) {
    NativeBG.init()
  } else {
    document.addEventListener('deviceready', function () {
      NativeBG.init()
    }, false)
  }
})(window)

/* 挂到 Player 上（player.js 先加载，这里补挂；player.js 里也会尝试自己取用） */
(function () {
  'use strict'
  function attach () {
    if (window.Player && window.NativeBG) {
      try {
        window.Player.nativeBg = window.NativeBG
      } catch (e) {}
    }
  }
  if (window.Player) attach()
  else document.addEventListener('DOMContentLoaded', attach, false)
})()
