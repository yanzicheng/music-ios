'use strict'
/**
 * Cordova hook：after_prepare
 *
 * v55（真机问题 1「音乐在放但没声音」/ 问题 8 自检）：
 * iOS 上 WKWebView 播放媒体时，进程的 AVAudioSession 默认是 Ambient 类别 ——
 *   1. 受静音拨片控制：拨片一拨到静音，进度条照走，但一点声音都没有；
 *   2. 不允许后台出声：config.xml/hook 里已经声明 UIBackgroundModes=audio，
 *      但类别不是 Playback 时，切后台/锁屏立刻被掐断。
 * 安卓版没有这层概念，所以这是 iOS 独有的"没声音"来源。
 *
 * 因此这里在 AppDelegate 启动时显式设置：
 *   AVAudioSessionCategoryPlayback（音乐类 App 标准类别，忽略静音拨片、支持后台）
 *   AVAudioSessionCategoryOptionMixWithOthers 之外的默认选项（不加，保证独占清晰）
 *
 * platforms/ 每次 CI 都会重新生成，所以必须用 hook 打补丁，手改无效。
 * 同时兼容 Objective-C（AppDelegate.m / .mm）与 Swift（AppDelegate.swift）两种模板，
 * 脚本只做文本级插入，不依赖任何 npm 包。
 */

const fs = require('fs')
const path = require('path')

const MARK = 'LXAudioSessionV64'
const OBJC_IMPORT = '#import <AVFoundation/AVFoundation.h>\n'

/* v64：把会话配置补全成"后台播放最小完整集"
   —— v55 只做了 setCategory(Playback) + setActive(1)，缺 mode / 采样率 / 缓冲时长，
      也没有在"被系统打断"和"回到前台"之后重新激活。一旦 WebKit 把会话置为非激活，
      进程随即被系统挂起，表现就是"一进后台就停"。 */
const OBJC_HELPERS = [
  '',
  '#include <stdarg.h>',
  '/* ' + MARK + '：原生侧诊断日志（v66）—— 会话事件写进沙盒，导出诊断日志时由本地 Node 服务合并。',
  '   只在会话事件（启动/回前台/打断/路由变更）时调用，不进音频回调路径，不影响播放性能。 */',
  'static void LXDiagLog(NSString *lxFmt, ...) {',
  '    @try {',
  '        NSString *lxDir = [NSHomeDirectory() stringByAppendingPathComponent:@"Documents/MusicPlayerData/诊断"];',
  '        NSFileManager *lxFM = [NSFileManager defaultManager];',
  '        if (![lxFM fileExistsAtPath:lxDir]) {',
  '            [lxFM createDirectoryAtPath:lxDir withIntermediateDirectories:YES attributes:nil error:NULL];',
  '        }',
  '        NSString *lxFile = [lxDir stringByAppendingPathComponent:@"native-audiosession.log"];',
  '        va_list lxAp; va_start(lxAp, lxFmt);',
  '        NSString *lxBody = [[NSString alloc] initWithFormat:lxFmt arguments:lxAp];',
  '        va_end(lxAp);',
  '        NSDateFormatter *lxDF = [[NSDateFormatter alloc] init];',
  '        [lxDF setDateFormat:@"HH:mm:ss.SSS"];',
  '        NSString *lxLine = [NSString stringWithFormat:@"%@ [native] %@\\n", [lxDF stringFromDate:[NSDate date]], lxBody];',
  '        NSData *lxData = [lxLine dataUsingEncoding:NSUTF8StringEncoding];',
  '        if (![lxFM fileExistsAtPath:lxFile]) {',
  '            [lxData writeToFile:lxFile atomically:YES];',
  '        } else {',
  '            NSFileHandle *lxFH = [NSFileHandle fileHandleForWritingAtPath:lxFile];',
  '            if (lxFH) { [lxFH seekToEndOfFile]; [lxFH writeData:lxData]; [lxFH closeFile]; }',
  '        }',
  '        /* 单文件上限 256KB（约 1500 行），超限直接丢弃旧文件，避免长期使用无限膨胀 */',
  '        NSDictionary *lxAttr = [lxFM attributesOfItemAtPath:lxFile error:NULL];',
  '        if (lxAttr && [[lxAttr objectForKey:NSFileSize] unsignedLongLongValue] > 262144) {',
  '            [lxFM removeItemAtPath:lxFile error:NULL];',
  '        }',
  '    } @catch (NSException *lxEx) { /* 诊断日志绝不影响播放 */ }',
  '}',
  '',
  '/* ' + MARK + '：后台播放的最小完整 AVAudioSession 配置（CI 每次重新生成 platforms，故由 hook 注入） */',
  'static void LXAudioSessionActivate(void) {',
  '    NSError *lxErr = nil;',
  '    AVAudioSession *lxSession = [AVAudioSession sharedInstance];',
  '    [lxSession setCategory:AVAudioSessionCategoryPlayback',
  '                      mode:AVAudioSessionModeDefault',
  '                   options:AVAudioSessionCategoryOptionAllowBluetoothA2DP',
  '                     error:&lxErr];',
  '    if (lxErr) { NSLog(@"[LX] setCategory failed: %@", lxErr); }',
  '    /* WebAudio 图固定 48kHz 输出，硬件采样率对齐后避免二次重采样；10ms 缓冲兼顾耗电与切歌响应 */',
  '    [lxSession setPreferredSampleRate:48000.0 error:NULL];',
  '    [lxSession setPreferredIOBufferDuration:0.010 error:NULL];',
  '    [lxSession setActive:YES withOptions:0 error:&lxErr];',
  '    if (lxErr) { NSLog(@"[LX] setActive failed: %@", lxErr); }',
  '    [[UIApplication sharedApplication] beginReceivingRemoteControlEvents];',
  '    LXDiagLog(@"session activate cat=%@ mode=%@ rate=%.0f io=%.3f active=%d err=%@",',
  '              lxSession.category, lxSession.mode, lxSession.sampleRate, lxSession.IOBufferDuration,',
  '              (int)lxSession.isOtherAudioPlaying, lxErr ? [lxErr localizedDescription] : @"none");',
  '}',
  '',
  '/* ' + MARK + '：被打断结束、以及每次回到前台都重新激活会话，避免后台期间会话被系统收走 */',
  'static void LXAudioSessionWatch(void) {',
  '    static BOOL lxWatched = NO;',
  '    if (lxWatched) { return; }',
  '    lxWatched = YES;',
  '    NSNotificationCenter *lxNC = [NSNotificationCenter defaultCenter];',
  '    [lxNC addObserverForName:UIApplicationDidBecomeActiveNotification',
  '                      object:nil',
  '                       queue:[NSOperationQueue mainQueue]',
  '                  usingBlock:^(NSNotification *lxNote) { LXDiagLog(@"UIApplicationDidBecomeActive"); LXAudioSessionActivate(); }];',
  '    [lxNC addObserverForName:UIApplicationWillResignActiveNotification',
  '                      object:nil',
  '                       queue:[NSOperationQueue mainQueue]',
  '                  usingBlock:^(NSNotification *lxNote) { LXDiagLog(@"UIApplicationWillResignActive"); LXAudioSessionActivate(); }];',
  '    [lxNC addObserverForName:UIApplicationDidEnterBackgroundNotification',
  '                      object:nil',
  '                       queue:[NSOperationQueue mainQueue]',
  '                  usingBlock:^(NSNotification *lxNote) { LXDiagLog(@"UIApplicationDidEnterBackground playing=%d otherAudio=%d",',
  '                                                                  (int)[UIApplication sharedApplication].applicationState,',
  '                                                                  (int)[[AVAudioSession sharedInstance] isOtherAudioPlaying]); }];',
  '    [lxNC addObserverForName:AVAudioSessionInterruptionNotification',
  '                      object:nil',
  '                       queue:[NSOperationQueue mainQueue]',
  '                  usingBlock:^(NSNotification *lxNote) {',
  '        NSNumber *lxType = [lxNote.userInfo objectForKey:AVAudioSessionInterruptionTypeKey];',
  '        NSNumber *lxOpt = [lxNote.userInfo objectForKey:AVAudioSessionInterruptionOptionKey];',
  '        NSString *lxName = ([lxType unsignedIntegerValue] == AVAudioSessionInterruptionTypeBegan) ? @"interruption begin" : @"interruption end";',
  '        LXDiagLog(@"%@ type=%lu opt=%lu", lxName, (unsigned long)[lxType unsignedIntegerValue], (unsigned long)[lxOpt unsignedIntegerValue]);',
  '        if ([lxType unsignedIntegerValue] == AVAudioSessionInterruptionTypeEnded) {',
  '            LXAudioSessionActivate();',
  '        }',
  '    }];',
  '    [lxNC addObserverForName:AVAudioSessionRouteChangeNotification',
  '                      object:nil',
  '                       queue:[NSOperationQueue mainQueue]',
  '                  usingBlock:^(NSNotification *lxNote) {',
  '        NSNumber *lxReason = [lxNote.userInfo objectForKey:AVAudioSessionRouteChangeReasonKey];',
  '        LXDiagLog(@"route change reason=%lu", (unsigned long)[lxReason unsignedIntegerValue]);',
  '    }];',
  '    [lxNC addObserverForName:AVAudioSessionMediaServicesWereResetNotification',
  '                      object:nil',
  '                       queue:[NSOperationQueue mainQueue]',
  '                  usingBlock:^(NSNotification *lxNote) { LXDiagLog(@"media services reset"); LXAudioSessionActivate(); }];',
  '}',
  ''
].join('\n')

const OBJC_BODY = [
  '',
  '    // ' + MARK + '：启动即激活 Playback 会话（忽略静音拨片、支持后台/锁屏播放）',
  '    LXAudioSessionActivate();',
  '    LXAudioSessionWatch();',
  ''
].join('\n')

const SWIFT_IMPORT = 'import AVFoundation\n'
const SWIFT_HELPERS = [
  '',
  '/* ' + MARK + '：原生侧诊断日志（v66）—— 会话事件写进沙盒，导出诊断日志时由本地 Node 服务合并 */',
  'func LXDiagLog(_ lxFmt: String) {',
  '    let lxDir = (NSHomeDirectory() as NSString).appendingPathComponent("Documents/MusicPlayerData/诊断")',
  '    let lxFm = FileManager.default',
  '    if !lxFm.fileExists(atPath: lxDir) {',
  '        try? lxFm.createDirectory(atPath: lxDir, withIntermediateDirectories: true, attributes: nil)',
  '    }',
  '    let lxFile = (lxDir as NSString).appendingPathComponent("native-audiosession.log")',
  '    let lxDf = DateFormatter()',
  '    lxDf.dateFormat = "HH:mm:ss.SSS"',
  '    let lxLine = lxDf.string(from: Date()) + " [native] " + lxFmt + "\\n"',
  '    guard let lxData = lxLine.data(using: .utf8) else { return }',
  '    if !lxFm.fileExists(atPath: lxFile) {',
  '        lxFm.createFile(atPath: lxFile, contents: lxData, attributes: nil)',
  '    } else if let lxH = FileHandle(forWritingAtPath: lxFile) {',
  '        lxH.seekToEndOfFile()',
  '        lxH.write(lxData)',
  '        lxH.closeFile()',
  '    }',
  '    /* 单文件上限 256KB，超限丢弃旧文件，避免长期使用无限膨胀 */',
  '    if let lxAttr = try? lxFm.attributesOfItem(atPath: lxFile),',
  '       let lxNum = lxAttr[.size] as? NSNumber, lxNum.uint64Value > 262144 {',
  '        try? lxFm.removeItem(atPath: lxFile)',
  '    }',
  '}',
  '',
  '/* ' + MARK + '：后台播放的最小完整 AVAudioSession 配置（CI 每次重新生成 platforms，故由 hook 注入） */',
  'func LXAudioSessionActivate() {',
  '    do {',
  '        let lxSession = AVAudioSession.sharedInstance()',
  '        try lxSession.setCategory(.playback, mode: .default, options: [.allowBluetoothA2DP])',
  '        try lxSession.setPreferredSampleRate(48000)',
  '        try lxSession.setPreferredIOBufferDuration(0.010)',
  '        try lxSession.setActive(true)',
  '        LXDiagLog("session activate cat=\\(lxSession.category.rawValue) rate=\\(lxSession.sampleRate) io=\\(lxSession.ioBufferDuration)")',
  '    } catch {',
  '        NSLog("[LX] AVAudioSession 配置失败: \\(error)")',
  '        LXDiagLog("session activate FAILED \\(error)")',
  '    }',
  '    UIApplication.shared.beginReceivingRemoteControlEvents()',
  '}',
  '',
  '/* ' + MARK + '：被打断结束、以及每次回到前台都重新激活会话 */',
  'func LXAudioSessionWatch() {',
  '    let lxCenter = NotificationCenter.default',
  '    lxCenter.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in',
  '        LXDiagLog("UIApplication.didBecomeActive")',
  '        LXAudioSessionActivate()',
  '    }',
  '    lxCenter.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { _ in',
  '        LXDiagLog("UIApplication.willResignActive")',
  '        /* v67（build-28）：锁屏瞬间系统会把会话置为不可用，这里立刻重新激活，避免亮屏回来时音频被系统按住 */',
  '        LXAudioSessionActivate()',
  '    }',
  '    lxCenter.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in',
  '        LXDiagLog("UIApplication.didEnterBackground otherAudio=\\(AVAudioSession.sharedInstance().isOtherAudioPlaying)")',
  '    }',
  '    lxCenter.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { lxNote in',
  '        if let lxRaw = lxNote.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,',
  '           let lxType = AVAudioSession.InterruptionType(rawValue: lxRaw) {',
  '            if lxType == .ended {',
  '                LXDiagLog("interruption ended")',
  '                LXAudioSessionActivate()',
  '            } else {',
  '                LXDiagLog("interruption began")',
  '            }',
  '        }',
  '    }',
  '    lxCenter.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { lxNote in',
  '        if let lxRaw = lxNote.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt {',
  '            LXDiagLog("route change reason=\\(lxRaw)")',
  '        }',
  '    }',
  '}',
  ''
].join('\n')

const SWIFT_BODY = [
  '        // ' + MARK + '：启动即激活 Playback 会话（忽略静音拨片、支持后台/锁屏播放）',
  '        LXAudioSessionActivate()',
  '        LXAudioSessionWatch()',
  ''
].join('\n')

function walk (dir, depth, out) {
  if (depth > 3) return
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { return }
  for (const ent of entries) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) {
      if (ent.name === 'Pods' || ent.name === 'build' || ent.name === 'node_modules' || ent.name === '.git') continue
      walk(full, depth + 1, out)
    } else if (/^AppDelegate\.(m|mm|swift)$/.test(ent.name)) {
      out.push(full)
    }
  }
}

/* 把辅助函数块插到最后一条 import 之后（文件作用域），
   这样 AVAudioSession / UIApplication 等符号在函数体里已经有声明 */
function insertAfterLastImport (src, block) {
  const re = /^[ \t]*#?import[ \t][^\n]*\n/gm
  let last = null
  let m
  while ((m = re.exec(src)) !== null) last = m
  if (!last) return block + src
  const at = last.index + last[0].length
  return src.slice(0, at) + block + src.slice(at)
}

function patchObjc (xml) {
  let out = xml

  if (out.indexOf(MARK) !== -1) return null

  if (out.indexOf('AVFoundation/AVFoundation.h') === -1) {
    // 插到第一处 #import 之前，保证头文件可用
    const m = out.match(/^#import[^\n]*\n/m)
    if (m && m.index !== undefined) {
      out = out.slice(0, m.index) + OBJC_IMPORT + out.slice(m.index)
    } else {
      out = OBJC_IMPORT + out
    }
  }

  // v64：先落辅助函数（文件作用域），再往 didFinishLaunching 里插调用
  out = insertAfterLastImport(out, OBJC_HELPERS)

  // 定位 didFinishLaunchingWithOptions 的方法体起始大括号
  const re = /(-\s*\(BOOL\)\s*application:[\s\S]{0,120}?didFinishLaunchingWithOptions:[\s\S]{0,200}?\)\s*\{)/
  const m = out.match(re)
  if (!m) {
    // 兼容部分模板写成 (BOOL)application:(UIApplication*)application didFinishLaunchingWithOptions:(NSDictionary*)launchOptions
    const re2 = /(didFinishLaunchingWithOptions[\s\S]{0,160}?\{)/
    const m2 = out.match(re2)
    if (!m2) return null
    return out.slice(0, m2.index + m2[1].length) + OBJC_BODY + out.slice(m2.index + m2[1].length)
  }
  return out.slice(0, m.index + m[1].length) + OBJC_BODY + out.slice(m.index + m[1].length)
}

function patchSwift (src) {
  if (src.indexOf(MARK) !== -1) return null
  let out = src
  if (out.indexOf('import AVFoundation') === -1) {
    const idx = out.indexOf('import UIKit')
    if (idx === -1) out = SWIFT_IMPORT + out
    else out = out.slice(0, idx) + SWIFT_IMPORT + out.slice(idx)
  }
  out = insertAfterLastImport(out, SWIFT_HELPERS)
  const re = /(didFinishLaunchingWithOptions[\s\S]{0,200}?\{\n)/
  const m = out.match(re)
  if (!m) return null
  const at = m.index + m[1].length
  return out.slice(0, at) + SWIFT_BODY + out.slice(at)
}

module.exports = function (ctx) {
  const platforms = (ctx.opts && ctx.opts.platforms) || []
  if (platforms.length && platforms.indexOf('ios') === -1) return Promise.resolve()

  const projectRoot = (ctx.opts && ctx.opts.projectRoot) || path.resolve('.')
  const platformRoot = path.join(projectRoot, 'platforms', 'ios')
  if (!fs.existsSync(platformRoot)) {
    console.log('[ios-avsession-patch] 未找到 platforms/ios，跳过')
    return Promise.resolve()
  }

  const files = []
  walk(platformRoot, 0, files)
  if (!files.length) {
    console.warn('[ios-avsession-patch] 未找到 AppDelegate，跳过')
    return Promise.resolve()
  }

  for (const file of files) {
    const isSwift = /\.swift$/.test(file)
    let src
    try {
      src = fs.readFileSync(file, 'utf8')
    } catch (e) {
      console.error('[ios-avsession-patch] 读取失败 ' + file + ': ' + e.message)
      continue
    }
    const next = isSwift ? patchSwift(src) : patchObjc(src)
    if (!next) {
      console.log('[ios-avsession-patch] ' + path.relative(projectRoot, file) + ' 无需改动')
      continue
    }
    try {
      fs.writeFileSync(file, next, 'utf8')
      console.log('[ios-avsession-patch] ' + path.relative(projectRoot, file) + ' -> 已写入 AVAudioSession(Playback)')
    } catch (e) {
      console.error('[ios-avsession-patch] 写入失败 ' + file + ': ' + e.message)
    }
  }

  return Promise.resolve()
}
