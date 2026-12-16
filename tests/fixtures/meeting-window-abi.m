// Exercise the shipped matcher and JPEG encoder without any screen access.
#import "../../apps/desktop/src-tauri/native/meeting-window.m"
#include <assert.h>

int main(void) {
    @autoreleasepool {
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
        assert(!MeetingTitle(@"飞书", @"com.bytedance.macos.feishu"));
        assert(!MeetingTitle(@"会议安排 - 邮箱", @"com.google.Chrome"));
        assert(!MeetingTitle(@"Meet - search results", @"com.google.Chrome"));
        assert(!MeetingTitle(@"Google Meet 教程 - Google 搜索", @"com.google.Chrome"));
        CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
        CGContextRef context = CGBitmapContextCreate(NULL, 1280, 720, 8, 0, rgb, (CGBitmapInfo)kCGImageAlphaPremultipliedLast);
        CGContextSetRGBFillColor(context, 0.3, 0.7, 0.5, 1);
        CGContextFillRect(context, CGRectMake(0, 0, 1280, 720));
        CGImageRef image = CGBitmapContextCreateImage(context);
        NSData *jpeg = Encode(image);
        assert(jpeg.length > 16 && jpeg.length <= 240 * 1024);
        assert(fwrite(jpeg.bytes, 1, jpeg.length, stdout) == jpeg.length);
        CGImageRelease(image);
        CGContextRelease(context);
        CGColorSpaceRelease(rgb);
    }
    return 0;
}
