// One ScreenCaptureKit window per request. No persistent stream, audio, or display fallback.
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <ImageIO/ImageIO.h>
#import <CommonCrypto/CommonDigest.h>

static NSString *AppForBundle(NSString *bundle) {
    if ([bundle isEqualToString:@"com.google.Chrome"]) return @"chrome";
    if ([bundle isEqualToString:@"com.microsoft.edgemac"]) return @"edge";
    if ([@[@"com.bytedance.macos.feishu", @"com.bytedance.macos.feishu.iron",
           @"com.electron.lark", @"com.electron.lark.iron"] containsObject:bundle]) return @"feishu";
    return nil;
}

static BOOL MeetingTitle(NSString *title, NSString *bundle) {
    NSString *app = AppForBundle(bundle);
    if (!title.length || !app) return NO;
    // Match the meeting product and its window-title separators, not arbitrary
    // documents, mail or search results mentioning meetings.
    NSString *name = [title stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    // Feishu 8's Iron helper may present a named meeting and an untitled
    // companion window. Do not generalize this suffix to chat or browser tabs.
    if ([bundle hasSuffix:@".iron"] && [name hasSuffix:@"会议"] && name.length > 2) {
        for (NSString *excluded in @[@"纪要", @"聊天", @"日历", @"记录", @"文档", @"预约", @"创建会议", @"加入会议", @"历史会议"]) {
            if ([name containsString:excluded]) return NO;
        }
        return YES;
    }
    if (![app isEqualToString:@"feishu"]) {
        for (NSString *suffix in @[@" - Google Chrome", @" - Microsoft Edge", @" – Google Chrome", @" – Microsoft Edge"]) {
            if ([name hasSuffix:suffix]) {
                name = [name substringToIndex:name.length - suffix.length];
                break;
            }
        }
        if ([name rangeOfString:@"^(Google )?Meet [–—-] [a-z]{3}-[a-z]{4}-[a-z]{3}$"
                        options:NSRegularExpressionSearch | NSCaseInsensitiveSearch].location != NSNotFound) return YES;
    }
    NSArray *products = [app isEqualToString:@"feishu"]
        ? @[@"飞书会议", @"飞书视频会议", @"Feishu Meetings", @"Lark Meetings", @"视频会议"]
        : @[@"飞书会议", @"飞书视频会议", @"Feishu Meetings", @"Lark Meetings", @"Google Meet",
            @"Zoom Meeting", @"Zoom 会议", @"腾讯会议", @"Microsoft Teams Meeting"];
    for (NSString *product in products) {
        if ([name isEqualToString:product]) return YES;
        for (NSString *separator in @[@" - ", @" – ", @" — ", @" | ", @" · "]) {
            if ([name hasSuffix:[separator stringByAppendingString:product]] ||
                [name hasPrefix:[product stringByAppendingString:separator]]) return YES;
        }
    }
    return NO;
}

// Pin both the window and the current browser tab title. Never switch windows
// silently. Only manual selection sends the visible window titles to the UI.
static NSString *WindowKey(SCWindow *window) {
    SCRunningApplication *owner = window.owningApplication;
    NSString *identity = [NSString stringWithFormat:@"%@:%d:%u:%@", owner.bundleIdentifier,
                          owner.processID, window.windowID, window.title ?: @""];
    NSData *data = [identity dataUsingEncoding:NSUTF8StringEncoding];
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
    // The prefix can rule out a closed window even if its tab or title changed.
    NSString *hash = [[NSData dataWithBytes:digest length:sizeof digest] base64EncodedStringWithOptions:0];
    return [NSString stringWithFormat:@"%u:%@", window.windowID, hash];
}

static BOOL VisibleOnly(BOOL automatic, NSString *key) {
    return !automatic && !key.length;
}

static NSArray<SCWindow *> *MatchingWindows(NSArray<SCWindow *> *inventory, NSString *scope, BOOL automatic, NSString *key, BOOL *present) {
    BOOL visibleOnly = VisibleOnly(automatic, key);
    if (present) *present = NO;
    NSMutableArray *windows = [NSMutableArray array];
    for (SCWindow *window in inventory) {
        if (present && key.length && [key hasPrefix:[NSString stringWithFormat:@"%u:", window.windowID]]) *present = YES;
        NSString *bundle = window.owningApplication.bundleIdentifier;
        if (!bundle || (visibleOnly && !window.isOnScreen) || window.windowLayer != 0 ||
            window.frame.size.width < 320 || window.frame.size.height < 180) continue;
        NSString *app = AppForBundle(bundle);
        if (!app || !([scope isEqualToString:@"all"] || [scope isEqualToString:app] ||
                      ([scope isEqualToString:@"browser"] && ![app isEqualToString:@"feishu"]))) continue;
        if (automatic && !MeetingTitle(window.title, bundle)) continue;
        [windows addObject:window];
    }
    return windows;
}

static NSArray<SCWindow *> *Windows(NSString *scope, BOOL automatic, NSString *key, BOOL *present) {
    dispatch_semaphore_t ready = dispatch_semaphore_create(0);
    __block SCShareableContent *content;
    // The manual picker lists visible windows. A meeting on another Space
    // or under another app can still be captured as an independent window.
    BOOL visibleOnly = VisibleOnly(automatic, key);
    [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:visibleOnly
        completionHandler:^(SCShareableContent *result, NSError *error) {
            if (!error) content = result;
            dispatch_semaphore_signal(ready);
        }];
    if (dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC)) || !content) return nil;
    return MatchingWindows(content.windows, scope, automatic, key, present);
}

static NSData *Encode(CGImageRef image) {
    for (NSNumber *quality in @[@0.72, @0.45, @0.25]) {
        NSMutableData *data = [NSMutableData data];
        CGImageDestinationRef dest = CGImageDestinationCreateWithData((__bridge CFMutableDataRef)data, CFSTR("public.jpeg"), 1, NULL);
        if (!dest) return nil;
        CGImageDestinationAddImage(dest, image, (__bridge CFDictionaryRef)@{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality:quality});
        BOOL ok = CGImageDestinationFinalize(dest);
        CFRelease(dest);
        if (ok && data.length && data.length <= 240 * 1024) return data;
    }
    return nil;
}

// Compare native frames even when the hidden WKWebView defers image.decode().
static NSDictionary *Frame(CGImageRef image) {
    unsigned char pixels[32 * 18 * 4] = {0};
    CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
    if (!rgb) return nil;
    CGContextRef context = CGBitmapContextCreate(pixels, 32, 18, 8, 32 * 4, rgb,
        kCGImageAlphaPremultipliedLast | (CGBitmapInfo)kCGBitmapByteOrder32Big);
    CGColorSpaceRelease(rgb);
    if (!context) return nil;
    CGContextSetInterpolationQuality(context, kCGInterpolationHigh);
    CGContextDrawImage(context, CGRectMake(0, 0, 32, 18), image);
    CGContextRelease(context);
    BOOL visible = NO;
    for (size_t i = 3; i < sizeof pixels; i += 4) {
        if (pixels[i]) { visible = YES; break; }
    }
    if (!visible) return nil;
    NSData *jpeg = Encode(image);
    if (!jpeg) return nil;
    return @{@"jpeg":[jpeg base64EncodedStringWithOptions:0],
             @"thumbnail":[[NSData dataWithBytes:pixels length:sizeof pixels] base64EncodedStringWithOptions:0]};
}

static NSDictionary *CaptureWindow(SCWindow *window) {
    SCContentFilter *filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:window];
    SCStreamConfiguration *config = [SCStreamConfiguration new];
    CGSize size = window.frame.size;
    double scale = MIN(1.0, 1280.0 / MAX(size.width, size.height));
    config.width = MAX(1, floor(size.width * scale));
    config.height = MAX(1, floor(size.height * scale));
    config.showsCursor = NO;
    config.capturesAudio = NO;
    config.ignoreShadowsSingleWindow = YES;
    config.includeChildWindows = NO;
    dispatch_semaphore_t ready = dispatch_semaphore_create(0);
    __block NSDictionary *frame;
    [SCScreenshotManager captureImageWithFilter:filter configuration:config completionHandler:^(CGImageRef image, NSError *error) {
        if (!error && image) frame = Frame(image);
        dispatch_semaphore_signal(ready);
    }];
    if (dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, 4 * NSEC_PER_SEC))) return nil;
    return frame;
}

static NSDictionary *Request(NSString *action, NSString *scope, NSString *key) {
    if ([action isEqualToString:@"permission"]) {
        return @{@"allowed":@(CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess())};
    }
    if (!CGPreflightScreenCaptureAccess()) return @{@"issue":@"permission"};
    BOOL probe = [action isEqualToString:@"presence"];
    BOOL automatic = probe || [action isEqualToString:@"auto"];
    BOOL present = NO;
    NSArray *windows = Windows(scope, automatic, key, &present);
    if (!windows) return @{@"issue":@"unavailable"};
    if ([action isEqualToString:@"list"]) {
        NSMutableArray *choices = [NSMutableArray array];
        for (SCWindow *window in windows) {
            NSString *app = window.owningApplication.applicationName ?: @"会议窗口";
            NSString *label = window.title.length ? [NSString stringWithFormat:@"%@ · %@", app, window.title] : app;
            [choices addObject:@{@"key":WindowKey(window), @"title":label}];
        }
        return @{@"windows":choices};
    }
    if (automatic && windows.count > 1) return @{@"issue":@"ambiguous"};
    if (automatic && key.length && !present && !windows.count) return @{@"issue":@"closed"};
    if (probe) return @{@"present":@(present)};
    for (SCWindow *window in windows) {
        NSString *candidate = WindowKey(window);
        if (key.length && ![candidate isEqualToString:key]) continue;
        NSDictionary *frame = CaptureWindow(window);
        if (!frame) return @{@"issue":@"unavailable"};
        // Discard a frame if the user switched tabs while capture was in flight.
        NSArray *verified = Windows(scope, automatic, key, NULL);
        if (automatic && verified.count != 1) break;
        for (SCWindow *current in verified) {
            if ([WindowKey(current) isEqualToString:candidate])
                return @{@"key":candidate, @"jpeg":frame[@"jpeg"], @"thumbnail":frame[@"thumbnail"]};
        }
        break;
    }
    return @{@"issue":key.length ? @"changed" : @"missing"};
}

// Called on the Rust blocking pool. The caller owns the returned C string.
char *lingji_meeting_window(const char *action, const char *scope, const char *key) {
    @autoreleasepool {
        NSDictionary *result = Request(@(action), @(scope), @(key));
        NSData *json = [NSJSONSerialization dataWithJSONObject:result options:0 error:nil];
        return json ? strdup([[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding].UTF8String) : NULL;
    }
}
