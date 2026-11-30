'use strict'
/**
 * Cordova hook：after_prepare
 *
 * v68（build-29）原生后台播放接管。
 *
 * 真机现象：退后台 / 锁屏 / 息屏 / 切到别的 App，音乐停下来。
 * 真实原因（不是音效链的问题，也不是会话类别没设对 —— v55/v64 已经把 AVAudioSession 设成
 * Playback 并在 willResignActive 时重新激活，但依然会停）：
 *   出声的是 WKWebView 里的 <audio> 元素（无论它是否被 WebAudio 的 MediaElementSource 接管）。
 *   App 一进后台，WebKit 的 WebContent 进程会被系统降级/挂起，媒体播放与 JS 计时器一起被冻结；
 *   AVAudioSession 只负责"允许后台出声"，采音/解码的进程被挂起之后照样没有声音。
 *   之前 v64 的 bgEl 直出元素只是绕开了 WebAudio 图挂起，仍然跑在 WebKit 媒体栈里，一样会被冻。
 *   唯一稳定的做法：后台这段时间由原生 AVPlayer 用同一路音频地址接着播。
 *
 * 本 hook 往 AppDelegate 注入一个 CDVPlugin（LXBGPlayer）：
 *   - arm：前台播放时把"地址 + 位置 + 位置时间戳 + 下一首"预约给原生，存着不动；
 *     位置是按"位置 + (now - 位置时间戳)"线性推算的，所以不必高频上报也能对齐；
 *   - willResignActive / didEnterBackground：若已预约且在播，原生立刻用 AVPlayer 起播（位置对齐）；
 *   - 后台期间：锁屏/控制中心的播放暂停、快进、下一首都走 MPRemoteCommandCenter；
 *     播完自动接预约的下一首（地址在前台已由 JS 解析好，后台不需要网络解析）；
 *   - 回前台：JS 调 stop 取回真实位置与播放状态，网页侧按同一位置续播（音效/歌词回到 WebAudio 链）；
 *   - 位置 tick（0.5s）通过 keepCallback 推给 JS，用于进度与歌词同步。
 *
 * 注意：platforms/ 每次 CI 都重新生成，必须用 hook 打补丁，手改无效。
 * 只用 cordova-ios 7.x（Objective-C 模板）验证过的 API，不依赖任何 npm 包。
 */

const fs = require('fs')
const path = require('path')

const MARK = 'LXBGPlayerV68'
const FEATURE = 'LXBGPlayer'

const OBJC_IMPORTS = [
  '#import <AVFoundation/AVFoundation.h>',
  '#import <MediaPlayer/MediaPlayer.h>',
  '#import <UIKit/UIKit.h>',
  '#import <Cordova/CDV.h>',
]

/* 原生插件类：整段追加到 AppDelegate 文件末尾（在 @implementation AppDelegate 之后，
   文件作用域内合法；AppDelegate 之外不改任何模板方法体，回归风险最小）。 */
const OBJC_CLASS = `
/* ===== ${MARK} 原生后台播放接管（build-29）=====
   后台出声交给 AVPlayer，网页层（WKWebView）此时被系统挂起也不影响继续播放；
   回前台由 JS 调用 stop 取回位置后无缝切回 WebAudio 链。 */
#include <stdarg.h>
#include <math.h>

/* 原生侧诊断日志：写入沙盒 Documents/MusicPlayerData/诊断/native-bgplayer.log，
   由 App 内自带的诊断导出（与 native-audiosession.log 同目录）一起取走。
   只在前后台切换、起播、暂停、切歌等低频事件调用，不进音频回调路径。 */
static void LXBGDiag(NSString *lxFmt, ...) {
    @try {
        NSString *lxDir = [NSHomeDirectory() stringByAppendingPathComponent:@"Documents/MusicPlayerData/诊断"];
        NSFileManager *lxFM = [NSFileManager defaultManager];
        if (![lxFM fileExistsAtPath:lxDir]) {
            [lxFM createDirectoryAtPath:lxDir withIntermediateDirectories:YES attributes:nil error:NULL];
        }
        NSString *lxFile = [lxDir stringByAppendingPathComponent:@"native-bgplayer.log"];
        va_list lxAp; va_start(lxAp, lxFmt);
        NSString *lxBody = [[NSString alloc] initWithFormat:lxFmt arguments:lxAp];
        va_end(lxAp);
        NSDateFormatter *lxDF = [[NSDateFormatter alloc] init];
        [lxDF setDateFormat:@"HH:mm:ss.SSS"];
        NSString *lxLine = [NSString stringWithFormat:@"%@ [bgplayer] %@\\n", [lxDF stringFromDate:[NSDate date]], lxBody];
        NSData *lxData = [lxLine dataUsingEncoding:NSUTF8StringEncoding];
        if (![lxFM fileExistsAtPath:lxFile]) {
            [lxData writeToFile:lxFile atomically:YES];
        } else {
            NSFileHandle *lxFH = [NSFileHandle fileHandleForWritingAtPath:lxFile];
            [lxFH seekToEndOfFile];
            [lxFH writeData:lxData];
            [lxFH closeFile];
        }
    } @catch (NSException *e) {}
}

/* Playback 类别 + 激活 + 允许远程控制：原生起播前必须做，否则锁屏/后台一样没声 */
static void LXBGActivateSession(void) {
    @try {
        AVAudioSession *lxS = [AVAudioSession sharedInstance];
        [lxS setCategory:AVAudioSessionCategoryPlayback withOptions:0 error:NULL];
        [lxS setActive:YES error:NULL];
        [[UIApplication sharedApplication] beginReceivingRemoteControlEvents];
    } @catch (NSException *e) {}
}

static double LXBGNum(NSDictionary *lxD, NSString *lxK, double lxDef) {
    @try {
        id lxV = [lxD objectForKey:lxK];
        if (!lxV || lxV == [NSNull null]) return lxDef;
        if ([lxV respondsToSelector:@selector(doubleValue)]) return [lxV doubleValue];
    } @catch (NSException *e) {}
    return lxDef;
}

static NSString *LXBGStr(NSDictionary *lxD, NSString *lxK) {
    @try {
        id lxV = [lxD objectForKey:lxK];
        if (!lxV || lxV == [NSNull null]) return nil;
        if ([lxV isKindOfClass:[NSString class]]) return (NSString *)lxV;
        return [lxV description];
    } @catch (NSException *e) {}
    return nil;
}

@interface LXBGPlayer : CDVPlugin
@property (nonatomic, strong) AVPlayer *lxPlayer;
@property (nonatomic, strong) AVPlayerItem *lxItem;
@property (nonatomic, strong) id lxTimeObs;
@property (nonatomic, copy) NSString *lxEventCb;
@property (nonatomic, copy) NSString *lxUrl;
@property (nonatomic, copy) NSString *lxFallbackUrl;
@property (nonatomic, assign) BOOL lxFallbackUsed;
@property (nonatomic, strong) NSDictionary *lxArmed;
@property (nonatomic, strong) NSDictionary *lxMeta;
@property (nonatomic, strong) NSDictionary *lxNext;
@property (nonatomic, strong) NSDictionary *lxArtCache;
@property (nonatomic, assign) BOOL lxActive;
@property (nonatomic, assign) BOOL lxWantPlay;
@property (nonatomic, assign) NSInteger lxAdvanced;
@property (nonatomic, assign) NSInteger lxTickCount;
@property (nonatomic, assign) double lxSeekTarget;
@end

@implementation LXBGPlayer

- (void)pluginInitialize {
    [super pluginInitialize];
    self.lxActive = NO;
    self.lxWantPlay = NO;
    self.lxAdvanced = 0;
    self.lxTickCount = 0;
    self.lxArtCache = [NSDictionary dictionary];
    [[NSNotificationCenter defaultCenter] addObserver:self selector:@selector(lxOnResignActive)
                                                 name:UIApplicationWillResignActiveNotification object:nil];
    [[NSNotificationCenter defaultCenter] addObserver:self selector:@selector(lxOnEnterBackground)
                                                 name:UIApplicationDidEnterBackgroundNotification object:nil];
    [self lxRegisterRemote];
    LXBGDiag(@"plugin init");
}

- (void)dealloc {
    [[NSNotificationCenter defaultCenter] removeObserver:self];
}

/* ---------------- 基础工具 ---------------- */

- (NSDictionary *)lxArgDict:(CDVInvokedUrlCommand *)command {
    @try {
        if (command.arguments.count > 0) {
            id first = [command.arguments objectAtIndex:0];
            if ([first isKindOfClass:[NSDictionary class]]) return (NSDictionary *)first;
        }
    } @catch (NSException *e) {}
    return [NSDictionary dictionary];
}

- (void)lxReplyFinal:(CDVInvokedUrlCommand *)command dict:(NSDictionary *)dict {
    CDVPluginResult *res = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsDictionary:dict];
    [self.commandDelegate sendPluginResult:res callbackId:command.callbackId];
}

- (void)lxReplyKeep:(CDVInvokedUrlCommand *)command dict:(NSDictionary *)dict {
    CDVPluginResult *res = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsDictionary:dict];
    [res setKeepCallbackAsBool:YES];
    [self.commandDelegate sendPluginResult:res callbackId:command.callbackId];
}

- (void)lxSendEvent:(NSDictionary *)ev {
    NSString *cb = self.lxEventCb;
    if (!cb) return;
    @try {
        CDVPluginResult *res = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsDictionary:ev];
        [res setKeepCallbackAsBool:YES];
        [self.commandDelegate sendPluginResult:res callbackId:cb];
    } @catch (NSException *e) {}
}

/* 收起挂在 start 上的 keepCallback，避免每次接管的 JS 回调长期滞留 */
- (void)lxCloseEventCb {
    NSString *cb = self.lxEventCb;
    if (!cb) return;
    self.lxEventCb = nil;
    @try {
        CDVPluginResult *res = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK
                                             messageAsDictionary:@{@"type": @"closed"}];
        [res setKeepCallbackAsBool:NO];
        [self.commandDelegate sendPluginResult:res callbackId:cb];
    } @catch (NSException *e) {}
}

- (double)lxCurrentPosition {
    double pos = 0;
    @try {
        if (self.lxPlayer) pos = CMTimeGetSeconds(self.lxPlayer.currentTime);
    } @catch (NSException *e) {}
    if (!isfinite(pos) || pos < 0) pos = self.lxSeekTarget > 0 ? self.lxSeekTarget : 0;
    return pos;
}

- (double)lxCurrentDuration {
    double dur = 0;
    @try {
        if (self.lxPlayer.currentItem) dur = CMTimeGetSeconds(self.lxPlayer.currentItem.duration);
    } @catch (NSException *e) {}
    if (!isfinite(dur) || dur < 0) dur = 0;
    return dur;
}

- (NSDictionary *)lxStatusDict {
    NSMutableDictionary *d = [NSMutableDictionary dictionary];
    [d setObject:@([self lxCurrentPosition]) forKey:@"position"];
    [d setObject:@([self lxCurrentDuration]) forKey:@"duration"];
    [d setObject:@(self.lxWantPlay ? 1 : 0) forKey:@"playing"];
    [d setObject:@(self.lxActive ? 1 : 0) forKey:@"active"];
    [d setObject:@(self.lxAdvanced) forKey:@"advanced"];
    if (self.lxUrl) [d setObject:self.lxUrl forKey:@"url"];
    return d;
}

/* ---------------- 播放器生命周期 ---------------- */

- (void)lxTeardownPlayer {
    @try {
        if (self.lxTimeObs && self.lxPlayer) {
            [self.lxPlayer removeTimeObserver:self.lxTimeObs];
        }
    } @catch (NSException *e) {}
    self.lxTimeObs = nil;
    @try {
        if (self.lxItem) {
            [self.lxItem removeObserver:self forKeyPath:@"status"];
            [[NSNotificationCenter defaultCenter] removeObserver:self
                                                            name:AVPlayerItemDidPlayToEndTimeNotification
                                                          object:self.lxItem];
        }
    } @catch (NSException *e) {}
    @try {
        if (self.lxPlayer) {
            [self.lxPlayer pause];
            [self.lxPlayer replaceCurrentItemWithPlayerItem:nil];
        }
    } @catch (NSException *e) {}
    self.lxPlayer = nil;
    self.lxItem = nil;
    self.lxActive = NO;
    self.lxTickCount = 0;
}

- (void)lxInstallTimeObserver {
    if (!self.lxPlayer || self.lxTimeObs) return;
    __weak LXBGPlayer *weakSelf = self;
    self.lxTimeObs = [self.lxPlayer addPeriodicTimeObserverForInterval:CMTimeMakeWithSeconds(0.5, 600)
                                                                  queue:dispatch_get_main_queue()
                                                             usingBlock:^(CMTime time) {
        LXBGPlayer *ss = weakSelf;
        if (!ss) return;
        @try {
            [ss lxTick:time];
        } @catch (NSException *e) {}
    }];
}

- (void)lxTick:(CMTime)time {
    if (!self.lxActive) return;
    double pos = CMTimeGetSeconds(time);
    if (!isfinite(pos) || pos < 0) return;
    double dur = [self lxCurrentDuration];
    self.lxTickCount += 1;
    if (self.lxTickCount % 2 == 0) {
        [self lxNowPlayingWithPosition:pos duration:dur];
    }
    NSMutableDictionary *ev = [NSMutableDictionary dictionary];
    [ev setObject:@"tick" forKey:@"type"];
    [ev setObject:@(pos) forKey:@"position"];
    [ev setObject:@(dur) forKey:@"duration"];
    [ev setObject:@(self.lxWantPlay ? 1 : 0) forKey:@"playing"];
    [self lxSendEvent:ev];
}

- (void)lxStartWith:(NSString *)url position:(double)pos autoplay:(BOOL)play from:(NSString *)from {
    if (!url || url.length == 0) return;
    LXBGActivateSession();
    [self lxTeardownPlayer];
    self.lxUrl = url;
    self.lxWantPlay = play;
    self.lxSeekTarget = (isfinite(pos) && pos > 0) ? pos : 0;
    NSURL *u = [NSURL URLWithString:url];
    if (!u) {
        [self lxSendEvent:@{@"type": @"error", @"message": @"bad-url"}];
        return;
    }
    AVPlayerItem *item = [AVPlayerItem playerItemWithURL:u];
    self.lxItem = item;
    [item addObserver:self forKeyPath:@"status" options:NSKeyValueObservingOptionNew context:NULL];
    [[NSNotificationCenter defaultCenter] addObserver:self selector:@selector(lxOnItemEnded)
                                                 name:AVPlayerItemDidPlayToEndTimeNotification object:item];
    self.lxPlayer = [AVPlayer playerWithPlayerItem:item];
    @try {
        self.lxPlayer.actionAtItemEnd = AVPlayerActionAtItemEndPause;
        self.lxPlayer.automaticallyWaitsToMinimizeStalling = YES;
    } @catch (NSException *e) {}
    self.lxActive = YES;
    [self lxInstallTimeObserver];
    if (self.lxSeekTarget > 0) {
        @try {
            [self.lxPlayer seekToTime:CMTimeMakeWithSeconds(self.lxSeekTarget, 600)
                      toleranceBefore:kCMTimeZero
                       toleranceAfter:kCMTimeZero
                    completionHandler:^(BOOL finished) {}];
        } @catch (NSException *e) {}
    }
    if (play) {
        @try { [self.lxPlayer play]; } @catch (NSException *e) {}
    }
    [self lxNowPlayingWithPosition:self.lxSeekTarget duration:[self lxCurrentDuration]];
    [self lxEnsureArtwork];
    LXBGDiag(@"start pos=%.2f play=%d from=%@ url=%@", self.lxSeekTarget, (int)play, from ? from : @"-",
             [url length] > 90 ? [url substringFromIndex:[url length] - 90] : url);
    NSMutableDictionary *ev = [NSMutableDictionary dictionary];
    [ev setObject:@"started" forKey:@"type"];
    [ev setObject:@(self.lxSeekTarget) forKey:@"position"];
    [ev setObject:@(play ? 1 : 0) forKey:@"playing"];
    [ev setObject:(from ? from : @"js") forKey:@"from"];
    [self lxSendEvent:ev];
}

- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object
                        change:(NSDictionary *)change context:(void *)context {
    if ([keyPath isEqualToString:@"status"] && [object isKindOfClass:[AVPlayerItem class]]) {
        AVPlayerItem *item = (AVPlayerItem *)object;
        if (item != self.lxItem) return;
        if (item.status == AVPlayerItemStatusReadyToPlay) {
            double dur = [self lxCurrentDuration];
            LXBGDiag(@"item ready dur=%.2f want=%d", dur, (int)self.lxWantPlay);
            if (self.lxWantPlay) {
                @try { [self.lxPlayer play]; } @catch (NSException *e) {}
            }
            [self lxNowPlayingWithPosition:[self lxCurrentPosition] duration:dur];
            [self lxSendEvent:@{@"type": @"ready", @"duration": @(dur)}];
        } else if (item.status == AVPlayerItemStatusFailed) {
            NSString *msg = item.error ? [item.error localizedDescription] : @"item-failed";
            LXBGDiag(@"item failed: %@", msg ? msg : @"-");
            if (!self.lxFallbackUsed && self.lxFallbackUrl && self.lxFallbackUrl.length > 0) {
                self.lxFallbackUsed = YES;
                double pos = [self lxCurrentPosition];
                if (pos <= 0) pos = self.lxSeekTarget;
                [self lxStartWith:self.lxFallbackUrl position:pos autoplay:self.lxWantPlay from:@"fallback"];
            } else {
                [self lxSendEvent:@{@"type": @"error", @"message": (msg ? msg : @"item-failed")}];
            }
        }
        return;
    }
    [super observeValueForKeyPath:keyPath ofObject:object change:change context:context];
}

- (void)lxOnItemEnded {
    if (!self.lxActive) return;
    LXBGDiag(@"item ended advanced=%d", (int)self.lxAdvanced);
    NSString *nextUrl = LXBGStr(self.lxNext, @"url");
    if (nextUrl && nextUrl.length > 0) {
        NSString *nextTitle = LXBGStr(self.lxNext, @"title");
        NSMutableDictionary *meta = [NSMutableDictionary dictionary];
        [meta setObject:(nextTitle ? nextTitle : @"") forKey:@"title"];
        NSString *artist = LXBGStr(self.lxNext, @"artist");
        [meta setObject:(artist ? artist : @"") forKey:@"artist"];
        NSString *album = LXBGStr(self.lxNext, @"album");
        [meta setObject:(album ? album : @"") forKey:@"album"];
        NSString *art = LXBGStr(self.lxNext, @"artwork");
        [meta setObject:(art ? art : @"") forKey:@"artwork"];
        self.lxMeta = meta;
        self.lxNext = nil;
        self.lxAdvanced += 1;
        [self lxSendEvent:@{@"type": @"advanced", @"index": @(self.lxAdvanced),
                            @"title": (nextTitle ? nextTitle : @"")}];
        [self lxStartWith:nextUrl position:0 autoplay:YES from:@"auto-next"];
        return;
    }
    self.lxWantPlay = NO;
    [self lxNowPlayingWithPosition:[self lxCurrentDuration] duration:[self lxCurrentDuration]];
    [self lxSendEvent:@{@"type": @"ended", @"position": @([self lxCurrentPosition])}];
}

- (void)lxPauseInternal {
    self.lxWantPlay = NO;
    @try { [self.lxPlayer pause]; } @catch (NSException *e) {}
    [self lxNowPlayingWithPosition:[self lxCurrentPosition] duration:[self lxCurrentDuration]];
    LXBGDiag(@"pause pos=%.2f", [self lxCurrentPosition]);
}

- (void)lxResumeInternal {
    LXBGActivateSession();
    self.lxWantPlay = YES;
    @try { [self.lxPlayer play]; } @catch (NSException *e) {}
    [self lxNowPlayingWithPosition:[self lxCurrentPosition] duration:[self lxCurrentDuration]];
    LXBGDiag(@"resume pos=%.2f", [self lxCurrentPosition]);
}

- (void)lxSeekInternal:(double)pos {
    if (!self.lxPlayer) return;
    double t = pos;
    if (!isfinite(t) || t < 0) t = 0;
    self.lxSeekTarget = t;
    @try {
        [self.lxPlayer seekToTime:CMTimeMakeWithSeconds(t, 600)
                  toleranceBefore:kCMTimeZero
                   toleranceAfter:kCMTimeZero
                completionHandler:^(BOOL finished) {}];
    } @catch (NSException *e) {}
    [self lxNowPlayingWithPosition:t duration:[self lxCurrentDuration]];
    LXBGDiag(@"seekTo %.2f", t);
}

/* ---------------- 锁屏信息与远程控制 ---------------- */

- (void)lxNowPlayingWithPosition:(double)pos duration:(double)dur {
    @try {
        NSMutableDictionary *info = [NSMutableDictionary dictionary];
        NSString *title = LXBGStr(self.lxMeta, @"title");
        NSString *artist = LXBGStr(self.lxMeta, @"artist");
        NSString *album = LXBGStr(self.lxMeta, @"album");
        [info setObject:(title ? title : @"未知歌曲") forKey:MPMediaItemPropertyTitle];
        if (artist) [info setObject:artist forKey:MPMediaItemPropertyArtist];
        if (album) [info setObject:album forKey:MPMediaItemPropertyAlbumTitle];
        [info setObject:@(isfinite(pos) && pos > 0 ? pos : 0) forKey:MPNowPlayingInfoPropertyElapsedPlaybackTime];
        if (dur > 0) [info setObject:@(dur) forKey:MPMediaItemPropertyPlaybackDuration];
        [info setObject:@(self.lxWantPlay ? 1.0 : 0.0) forKey:MPNowPlayingInfoPropertyPlaybackRate];
        NSString *artUrl = LXBGStr(self.lxMeta, @"artwork");
        if (artUrl && self.lxArtCache) {
            MPMediaItemArtwork *art = [self.lxArtCache objectForKey:artUrl];
            if (art) [info setObject:art forKey:MPMediaItemPropertyArtwork];
        }
        [MPNowPlayingInfoCenter defaultCenter].nowPlayingInfo = info;
    } @catch (NSException *e) {}
}

/* 封面异步取一次（不阻塞主线程）；拿到后只在该封面仍是当前封面时写回 */
- (void)lxEnsureArtwork {
    NSString *artUrl = LXBGStr(self.lxMeta, @"artwork");
    if (!artUrl || artUrl.length == 0) return;
    if ([self.lxArtCache objectForKey:artUrl]) return;
    NSURL *u = [NSURL URLWithString:artUrl];
    if (!u) return;
    __weak LXBGPlayer *weakSelf = self;
    NSURLSessionDataTask *task = [[NSURLSession sharedSession] dataTaskWithURL:u
                                                             completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
        if (!data || data.length == 0) return;
        UIImage *img = [UIImage imageWithData:data];
        if (!img) return;
        dispatch_async(dispatch_get_main_queue(), ^{
            LXBGPlayer *ss = weakSelf;
            if (!ss) return;
            NSString *now = LXBGStr(ss.lxMeta, @"artwork");
            if (!now || ![now isEqualToString:artUrl]) return;
            @try {
                MPMediaItemArtwork *art = [[MPMediaItemArtwork alloc] initWithBoundsSize:img.size
                                                                         requestHandler:^UIImage *(CGSize size) { return img; }];
                NSMutableDictionary *cache = [NSMutableDictionary dictionaryWithDictionary:ss.lxArtCache ? ss.lxArtCache : @{}];
                [cache setObject:art forKey:artUrl];
                ss.lxArtCache = cache;
                [ss lxNowPlayingWithPosition:[ss lxCurrentPosition] duration:[ss lxCurrentDuration]];
            } @catch (NSException *e) {}
        });
    }];
    [task resume];
}

- (void)lxRegisterRemote {
    MPRemoteCommandCenter *cc = [MPRemoteCommandCenter sharedCommandCenter];
    __weak LXBGPlayer *weakSelf = self;
    [[cc playCommand] addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        LXBGPlayer *ss = weakSelf;
        if (!ss || !ss.lxActive) return MPRemoteCommandHandlerStatusSuccess;
        [ss lxResumeInternal];
        [ss lxSendEvent:@{@"type": @"remote", @"action": @"play"}];
        return MPRemoteCommandHandlerStatusSuccess;
    }];
    [[cc pauseCommand] addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        LXBGPlayer *ss = weakSelf;
        if (!ss || !ss.lxActive) return MPRemoteCommandHandlerStatusSuccess;
        [ss lxPauseInternal];
        [ss lxSendEvent:@{@"type": @"remote", @"action": @"pause"}];
        return MPRemoteCommandHandlerStatusSuccess;
    }];
    [[cc togglePlayPauseCommand] addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        LXBGPlayer *ss = weakSelf;
        if (!ss || !ss.lxActive) return MPRemoteCommandHandlerStatusSuccess;
        if (ss.lxWantPlay) [ss lxPauseInternal]; else [ss lxResumeInternal];
        [ss lxSendEvent:@{@"type": @"remote", @"action": (ss.lxWantPlay ? @"play" : @"pause")}];
        return MPRemoteCommandHandlerStatusSuccess;
    }];
    [[cc nextTrackCommand] addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        LXBGPlayer *ss = weakSelf;
        if (!ss || !ss.lxActive) return MPRemoteCommandHandlerStatusSuccess;
        NSString *nextUrl = LXBGStr(ss.lxNext, @"url");
        if (nextUrl && nextUrl.length > 0) {
            ss.lxNext = nil;
            ss.lxAdvanced += 1;
            [ss lxSendEvent:@{@"type": @"advanced", @"index": @(ss.lxAdvanced)}];
            [ss lxStartWith:nextUrl position:0 autoplay:YES from:@"remote-next"];
        } else {
            [ss lxSendEvent:@{@"type": @"remote", @"action": @"next"}];
        }
        return MPRemoteCommandHandlerStatusSuccess;
    }];
    [[cc previousTrackCommand] addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        LXBGPlayer *ss = weakSelf;
        if (!ss || !ss.lxActive) return MPRemoteCommandHandlerStatusSuccess;
        if ([ss lxCurrentPosition] > 3.0) {
            [ss lxSeekInternal:0];
        } else {
            [ss lxSendEvent:@{@"type": @"remote", @"action": @"prev"}];
        }
        return MPRemoteCommandHandlerStatusSuccess;
    }];
    [[cc changePlaybackPositionCommand] addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        LXBGPlayer *ss = weakSelf;
        if (!ss || !ss.lxActive) return MPRemoteCommandHandlerStatusSuccess;
        if ([event isKindOfClass:[MPChangePlaybackPositionCommandEvent class]]) {
            MPChangePlaybackPositionCommandEvent *e = (MPChangePlaybackPositionCommandEvent *)event;
            [ss lxSeekInternal:e.positionTime];
            [ss lxSendEvent:@{@"type": @"remote", @"action": @"seek", @"position": @(e.positionTime)}];
        }
        return MPRemoteCommandHandlerStatusSuccess;
    }];
}

/* ---------------- 前后台自动接管 ---------------- */

- (void)lxOnResignActive {
    [self lxAutoStartIfNeeded:@"resign-active"];
}

- (void)lxOnEnterBackground {
    [self lxAutoStartIfNeeded:@"enter-background"];
}

- (void)lxAutoStartIfNeeded:(NSString *)why {
    if (self.lxActive) {
        LXBGDiag(@"auto skip active why=%@", why);
        return;
    }
    NSDictionary *armed = self.lxArmed;
    if (!armed) return;
    NSString *url = LXBGStr(armed, @"url");
    if (!url || url.length == 0) return;
    if (LXBGNum(armed, @"playing", 0) <= 0) {
        LXBGDiag(@"auto skip paused why=%@", why);
        return;
    }
    double pos = LXBGNum(armed, @"position", 0);
    double posAt = LXBGNum(armed, @"positionAt", 0);
    if (posAt > 0) {
        double nowMs = [[NSDate date] timeIntervalSince1970] * 1000.0;
        double dt = (nowMs - posAt) / 1000.0;
        if (dt > 0 && dt < 7200) pos += dt;
    }
    double dur = LXBGNum(armed, @"duration", 0);
    if (dur > 0 && pos > dur) pos = dur > 0.8 ? dur - 0.8 : 0;
    self.lxMeta = [armed objectForKey:@"meta"];
    self.lxNext = [armed objectForKey:@"next"];
    self.lxFallbackUrl = LXBGStr(armed, @"fallbackUrl");
    self.lxFallbackUsed = NO;
    self.lxAdvanced = 0;
    [self lxStartWith:url position:pos autoplay:YES from:why];
}

/* ---------------- JS 接口 ---------------- */

- (void)probe:(CDVInvokedUrlCommand *)command {
    NSMutableDictionary *r = [NSMutableDictionary dictionary];
    [r setObject:@(1) forKey:@"available"];
    [r setObject:@(68) forKey:@"version"];
    [r setObject:@(self.lxActive ? 1 : 0) forKey:@"active"];
    [self lxReplyFinal:command dict:r];
}

/* 预约：JS 在前台把"地址 + 位置 + 位置时间戳 + 下一首"交给这里存着；
   位置按线性推算，所以不必高频上报 */
- (void)arm:(CDVInvokedUrlCommand *)command {
    NSDictionary *a = [self lxArgDict:command];
    self.lxArmed = a;
    NSMutableDictionary *r = [NSMutableDictionary dictionary];
    [r setObject:@(1) forKey:@"ok"];
    [r setObject:@(LXBGNum(a, @"playing", 0) > 0 ? 1 : 0) forKey:@"armed"];
    [r setObject:@(LXBGNum(a, @"position", 0)) forKey:@"position"];
    [r setObject:@(([a objectForKey:@"next"] && [[a objectForKey:@"next"] isKindOfClass:[NSDictionary class]]) ? 1 : 0)
            forKey:@"hasNext"];
    [self lxReplyFinal:command dict:r];
}

/* 撤回预约：用户在前台主动暂停 / 播放结束 / 清空队列时调用，
   否则下次进后台会拿旧预约把歌放起来 */
- (void)disarm:(CDVInvokedUrlCommand *)command {
    if (!self.lxActive) {
        self.lxArmed = nil;
        self.lxNext = nil;
        self.lxFallbackUrl = nil;
    }
    NSMutableDictionary *r = [NSMutableDictionary dictionary];
    [r setObject:@1 forKey:@"ok"];
    [r setObject:@(self.lxArmed ? 1 : 0) forKey:@"armed"];
    [self lxReplyFinal:command dict:r];
}

- (void)start:(CDVInvokedUrlCommand *)command {
    NSDictionary *a = [self lxArgDict:command];
    NSString *url = LXBGStr(a, @"url");
    if (!url || url.length == 0) {
        [self lxReplyFinal:command dict:@{@"ok": @0, @"reason": @"empty-url"}];
        return;
    }
    self.lxArmed = a;
    self.lxMeta = [a objectForKey:@"meta"];
    self.lxNext = [a objectForKey:@"next"];
    self.lxFallbackUrl = LXBGStr(a, @"fallbackUrl");
    if (self.lxEventCb && ![self.lxEventCb isEqualToString:command.callbackId]) [self lxCloseEventCb];
    self.lxEventCb = command.callbackId;
    double play = LXBGNum(a, @"playing", 0);
    double pos = LXBGNum(a, @"position", 0);
    double posAt = LXBGNum(a, @"positionAt", 0);
    if (play > 0 && posAt > 0) {
        double nowMs = [[NSDate date] timeIntervalSince1970] * 1000.0;
        double dt = (nowMs - posAt) / 1000.0;
        if (dt > 0 && dt < 7200) pos += dt;
    }
    if (pos < 0) pos = 0;
    double dur = LXBGNum(a, @"duration", 0);
    if (dur > 0 && pos > dur) pos = dur > 0.8 ? dur - 0.8 : 0;

    /* 同一路流已经在播：只对齐状态，不重建播放器（避免闪断） */
    if (self.lxActive && self.lxUrl && [self.lxUrl isEqualToString:url]) {
        double cur = [self lxCurrentPosition];
        if (fabs(cur - pos) > 1.2) [self lxSeekInternal:pos];
        if (play > 0) [self lxResumeInternal]; else [self lxPauseInternal];
        self.lxFallbackUsed = NO;
        NSMutableDictionary *r = [NSMutableDictionary dictionaryWithDictionary:[self lxStatusDict]];
        [r setObject:@1 forKey:@"ok"];
        [r setObject:@1 forKey:@"reused"];
        [self lxReplyKeep:command dict:r];
        LXBGDiag(@"start reuse pos=%.2f play=%d", cur, (int)play);
        return;
    }

    self.lxFallbackUsed = NO;
    self.lxAdvanced = 0;
    [self lxStartWith:url position:pos autoplay:(play > 0) from:@"js"];
    NSMutableDictionary *r = [NSMutableDictionary dictionaryWithDictionary:[self lxStatusDict]];
    [r setObject:@1 forKey:@"ok"];
    [self lxReplyKeep:command dict:r];
}

- (void)pause:(CDVInvokedUrlCommand *)command {
    [self lxPauseInternal];
    NSMutableDictionary *r = [NSMutableDictionary dictionaryWithDictionary:[self lxStatusDict]];
    [r setObject:@1 forKey:@"ok"];
    [self lxReplyFinal:command dict:r];
}

- (void)resume:(CDVInvokedUrlCommand *)command {
    [self lxResumeInternal];
    NSMutableDictionary *r = [NSMutableDictionary dictionaryWithDictionary:[self lxStatusDict]];
    [r setObject:@1 forKey:@"ok"];
    [self lxReplyFinal:command dict:r];
}

- (void)seekTo:(CDVInvokedUrlCommand *)command {
    NSDictionary *a = [self lxArgDict:command];
    [self lxSeekInternal:LXBGNum(a, @"position", 0)];
    NSMutableDictionary *r = [NSMutableDictionary dictionaryWithDictionary:[self lxStatusDict]];
    [r setObject:@1 forKey:@"ok"];
    [self lxReplyFinal:command dict:r];
}

/* 回前台：交回真实位置、播放状态与"自动接了几首"，然后原生彻底退出 */
- (void)stop:(CDVInvokedUrlCommand *)command {
    double pos = [self lxCurrentPosition];
    double dur = [self lxCurrentDuration];
    BOOL playing = self.lxWantPlay;
    NSInteger advanced = self.lxAdvanced;
    NSString *url = self.lxUrl;
    LXBGDiag(@"stop pos=%.2f playing=%d advanced=%d", pos, (int)playing, (int)advanced);
    [self lxTeardownPlayer];
    self.lxWantPlay = NO;
    [self lxCloseEventCb];
    self.lxArmed = nil;
    self.lxNext = nil;
    self.lxFallbackUrl = nil;
    self.lxFallbackUsed = NO;
    self.lxAdvanced = 0;
    self.lxSeekTarget = 0;
    @try { [MPNowPlayingInfoCenter defaultCenter].nowPlayingInfo = nil; } @catch (NSException *e) {}
    NSMutableDictionary *r = [NSMutableDictionary dictionary];
    [r setObject:@1 forKey:@"ok"];
    [r setObject:@(pos) forKey:@"position"];
    [r setObject:@(dur) forKey:@"duration"];
    [r setObject:@(playing ? 1 : 0) forKey:@"playing"];
    [r setObject:@(advanced) forKey:@"advanced"];
    if (url) [r setObject:url forKey:@"url"];
    [self lxReplyFinal:command dict:r];
}

- (void)status:(CDVInvokedUrlCommand *)command {
    NSMutableDictionary *r = [NSMutableDictionary dictionaryWithDictionary:[self lxStatusDict]];
    [r setObject:@1 forKey:@"ok"];
    [self lxReplyFinal:command dict:r];
}

@end
`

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

/* 追加到文件末尾：AppDelegate 的 @implementation 已经闭合，再放一个独立类实现，
   不动模板里的任何方法体，回归风险最小 */
function appendClass (src, block) {
  return src.replace(/\s*$/, '\n') + block
}

function patchObjc (src) {
  if (src.indexOf(MARK) !== -1) return null
  let out = src
  const need = OBJC_IMPORTS.filter(function (line) {
    const head = line.replace('#import <', '').replace('>', '')
    return out.indexOf(head) === -1
  })
  if (need.length) {
    const m = out.match(/^#import[^\n]*\n/m)
    const head = need.join('\n') + '\n'
    if (m && m.index !== undefined) {
      out = out.slice(0, m.index) + head + out.slice(m.index)
    } else {
      out = head + out
    }
  }
  return appendClass(out, OBJC_CLASS)
}

/* cordova.exec 找插件靠 config.xml 的 <feature>：补进平台工程的 config.xml（幂等）。
   CI 每次重新 prepare，平台 config.xml 是重新生成的，所以必须由 hook 补。 */
function patchPlatformConfig (projectRoot, platformRoot) {
  const candidates = []
  const direct = path.join(platformRoot, 'MusicPlayer', 'config.xml')
  if (fs.existsSync(direct)) candidates.push(direct)
  candidates.push(path.join(platformRoot, 'config.xml'))
  let entries = []
  try { entries = fs.readdirSync(platformRoot, { withFileTypes: true }) } catch (e) { entries = [] }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    const p = path.join(platformRoot, ent.name, 'config.xml')
    if (fs.existsSync(p) && candidates.indexOf(p) === -1) candidates.push(p)
  }
  let patched = 0
  for (const file of candidates) {
    let src = ''
    try {
      src = fs.readFileSync(file, 'utf8')
    } catch (e) { continue }
    if (src.indexOf('name="' + FEATURE + '"') !== -1) continue
    const block = '    <feature name="' + FEATURE + '">\n' +
      '        <param name="ios-package" value="' + FEATURE + '" />\n' +
      '        <param name="onload" value="true" />\n' +
      '    </feature>\n'
    let out = src.replace(/<\/widget>\s*$/, block + '</widget>\n')
    if (out === src) {
      out = src + '\n' + block
    }
    try {
      fs.writeFileSync(file, out, 'utf8')
      patched++
      console.log('[ios-native-bgplayer] ' + path.relative(projectRoot, file) + ' -> 已登记 <feature ' + FEATURE + '>')
    } catch (e) {
      console.error('[ios-native-bgplayer] 写入失败 ' + file + ': ' + e.message)
    }
  }
  if (!patched) console.log('[ios-native-bgplayer] 平台 config.xml 无需改动（或未找到）')
}

module.exports = function (ctx) {
  const platforms = (ctx.opts && ctx.opts.platforms) || []
  if (platforms.length && platforms.indexOf('ios') === -1) return Promise.resolve()

  const projectRoot = (ctx.opts && ctx.opts.projectRoot) || path.resolve('.')
  const platformRoot = path.join(projectRoot, 'platforms', 'ios')
  if (!fs.existsSync(platformRoot)) {
    console.log('[ios-native-bgplayer] 未找到 platforms/ios，跳过')
    return Promise.resolve()
  }

  const files = []
  walk(platformRoot, 0, files)
  if (!files.length) {
    console.warn('[ios-native-bgplayer] 未找到 AppDelegate，跳过')
  }

  for (const file of files) {
    const isSwift = /\.swift$/.test(file)
    if (isSwift) {
      /* cordova-ios 7.x 默认 Objective-C 模板；若将来切到 Swift 模板，
         这里不静默改坏工程，只提示，网页侧会自动回落到老的直出元素通道 */
      console.warn('[ios-native-bgplayer] ' + path.relative(projectRoot, file) +
        ' 为 Swift 模板，未注入原生后台播放（网页侧自动降级）')
      continue
    }
    let src
    try {
      src = fs.readFileSync(file, 'utf8')
    } catch (e) {
      console.error('[ios-native-bgplayer] 读取失败 ' + file + ': ' + e.message)
      continue
    }
    const next = patchObjc(src)
    if (!next) {
      console.log('[ios-native-bgplayer] ' + path.relative(projectRoot, file) + ' 无需改动')
      continue
    }
    try {
      fs.writeFileSync(file, next, 'utf8')
      console.log('[ios-native-bgplayer] ' + path.relative(projectRoot, file) + ' -> 已注入 LXBGPlayer 原生后台播放')
    } catch (e) {
      console.error('[ios-native-bgplayer] 写入失败 ' + file + ': ' + e.message)
    }
  }

  patchPlatformConfig(projectRoot, platformRoot)
  return Promise.resolve()
}
