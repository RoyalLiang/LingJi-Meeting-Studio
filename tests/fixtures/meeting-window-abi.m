// Exercise the shipped matcher and JPEG encoder without any screen access.
#import "../../apps/desktop/src-tauri/native/meeting-window.m"
#include <assert.h>

@interface FixtureWindow : NSObject
@property(copy) NSString *title;
@property(copy) NSString *bundleIdentifier;
@property BOOL isOnScreen;
@end
@implementation FixtureWindow
- (id)owningApplication { return self; }
- (pid_t)processID { return 777; }
- (CGWindowID)windowID { return 123; }
- (NSInteger)windowLayer { return 0; }
- (CGRect)frame { return CGRectMake(0, 0, 1280, 720); }
@end

static void backgroundWindow(void) {
    FixtureWindow *w = [FixtureWindow new];
    w.bundleIdentifier = @"com.google.Chrome";
    w.title = @"Meet - abc-defg-hij - Google Chrome";
    SCWindow *window = (SCWindow *)w;
    NSString *key = WindowKey(window);
    assert(key.length <= 64);
    NSArray *items = @[window];
    assert(VisibleOnly(NO, @"") && !VisibleOnly(YES, @"") && !VisibleOnly(NO, key));
    assert(MatchingWindows(items, @"all", NO, @"", NULL).count == 0);
    assert(MatchingWindows(items, @"chrome", YES, @"", NULL).count == 1);
    assert(MatchingWindows(items, @"edge", YES, @"", NULL).count == 0);
    BOOL present = NO;
    assert(MatchingWindows(items, @"browser", YES, key, &present).count == 1 && present);
    w.isOnScreen = YES;
    assert([key isEqual:WindowKey(window)]);
    w.title = @"A private tab - Google Chrome";
    assert(![key isEqual:WindowKey(window)]);
    assert(MatchingWindows(items, @"chrome", YES, key, &present).count == 0 && present);
    assert(MatchingWindows(@[], @"chrome", YES, key, &present).count == 0 && !present);
}

int main(void) {
    @autoreleasepool {
        backgroundWindow();
        assert([AppForBundle(@"com.bytedance.macos.feishu.iron") isEqual:@"feishu"]);
        assert(!AppForBundle(@"com.bytedance.macos.feishu-notifier"));
        assert(!AppForBundle(@"com.google.Chrome.bad"));
        NSString *iron = @"com.bytedance.macos.feishu.iron";
        assert(MeetingTitle(@"项目组的会议", iron));
        assert(!MeetingTitle(@"", iron));
        assert(!MeetingTitle(@"项目组的会议", @"com.google.Chrome"));
        assert(!MeetingTitle(@"项目组的会议", @"com.bytedance.macos.feishu"));
        assert(!MeetingTitle(@"预约会议", iron));
        assert(!MeetingTitle(@"会议纪要 - 评审会议", iron));
        assert(MeetingTitle(@"产品例会 - 飞书会议", @"com.bytedance.macos.feishu"));
        assert(MeetingTitle(@"Meet - abc-defg-hij - Google Chrome", @"com.google.Chrome"));
        assert(MeetingTitle(@"周会 - Google Meet", @"com.microsoft.edgemac"));
        assert(MeetingTitle(@"Meet — abc-defg-hij – Microsoft Edge", @"com.microsoft.edgemac"));
        assert(MeetingTitle(@"项目周会 — 飞书会议 – Google Chrome", @"com.google.Chrome"));
        assert(!MeetingTitle(@"飞书", @"com.bytedance.macos.feishu"));
        assert(!MeetingTitle(@"会议安排 - 邮箱", @"com.google.Chrome"));
        assert(!MeetingTitle(@"Meet - search results", @"com.google.Chrome"));
        assert(!MeetingTitle(@"Google Meet 教程 - Google 搜索", @"com.google.Chrome"));
        CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
        CGContextRef context = CGBitmapContextCreate(NULL, 1280, 720, 8, 0, rgb, (CGBitmapInfo)kCGImageAlphaPremultipliedLast);
        CGContextClearRect(context, CGRectMake(0, 0, 1280, 720));
        CGImageRef empty = CGBitmapContextCreateImage(context);
        assert(!Frame(empty));
        CGImageRelease(empty);
        CGContextSetRGBFillColor(context, 0.3, 0.7, 0.5, 1);
        CGContextFillRect(context, CGRectMake(0, 0, 1280, 720));
        CGImageRef image = CGBitmapContextCreateImage(context);
        NSDictionary *frame = Frame(image);
        NSData *thumb = [[NSData alloc] initWithBase64EncodedString:frame[@"thumbnail"] options:0];
        assert(thumb.length == 32 * 18 * 4);
        const unsigned char *pixel = thumb.bytes;
        assert(pixel[0] < pixel[2] && pixel[2] < pixel[1] && pixel[3] == 255);
        NSData *jpeg = [[NSData alloc] initWithBase64EncodedString:frame[@"jpeg"] options:0];
        assert(jpeg.length > 16 && jpeg.length <= 240 * 1024);
        assert(fwrite(jpeg.bytes, 1, jpeg.length, stdout) == jpeg.length);
        CGImageRelease(image);
        CGContextRelease(context);
        CGColorSpaceRelease(rgb);
    }
    return 0;
}
