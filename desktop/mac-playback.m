#import <CoreAudio/CoreAudio.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreMedia/CoreMedia.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <signal.h>
#include <unistd.h>

static void finish(NSString *message) {
    if (message) fprintf(stderr, "%s\n", message.UTF8String);
    exit(message ? EXIT_FAILURE : EXIT_SUCCESS);
}

API_AVAILABLE(macos(13.0))
@interface Playback : NSObject <SCStreamDelegate, SCStreamOutput>
@property (strong) SCStream *stream;
@end

@implementation Playback
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    if (stream == self.stream) finish([@"macOS stopped playback capture. " stringByAppendingString:error.localizedDescription]);
}

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
    if (stream != self.stream || type != SCStreamOutputTypeAudio || !CMSampleBufferDataIsReady(sample)) return;
    const AudioStreamBasicDescription *format =
        CMAudioFormatDescriptionGetStreamBasicDescription(CMSampleBufferGetFormatDescription(sample));
    if (!format || format->mFormatID != kAudioFormatLinearPCM || format->mSampleRate != 16000 ||
        format->mChannelsPerFrame != 1 || format->mBytesPerFrame != sizeof(float) ||
        !(format->mFormatFlags & kAudioFormatFlagIsFloat) || (format->mFormatFlags & kAudioFormatFlagIsBigEndian)) {
        finish(@"macOS did not provide 16 kHz mono playback PCM.");
    }
    AudioBufferList buffers = {0};
    CMBlockBufferRef backing = NULL;
    OSStatus status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
        sample, NULL, &buffers, sizeof(buffers), NULL, NULL, 0, &backing);
    if (status != noErr) finish(@"Cannot read the macOS playback audio buffer.");
    AudioBuffer buffer = buffers.mBuffers[0];
    if (buffer.mDataByteSize && fwrite(buffer.mData, 1, buffer.mDataByteSize, stdout) != buffer.mDataByteSize) finish(nil);
    if (backing) CFRelease(backing);
}
@end

int main(void) {
    @autoreleasepool {
        if (@available(macOS 13.0, *)) {
            signal(SIGPIPE, SIG_IGN);
            setvbuf(stdout, NULL, _IONBF, 0);
            Playback *capture = [Playback new];
            dispatch_queue_t samples = dispatch_queue_create("playback.pcm", DISPATCH_QUEUE_SERIAL);
            dispatch_source_t stop = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, STDIN_FILENO, 0, dispatch_get_main_queue());
            dispatch_source_set_event_handler(stop, ^{
                if (!capture.stream) finish(nil);
                [capture.stream stopCaptureWithCompletionHandler:^(NSError *error) {
                    (void)error;
                    finish(nil);
                }];
            });
            dispatch_resume(stop);
            if (!CGPreflightScreenCaptureAccess() && !CGRequestScreenCaptureAccess()) {
                finish(@"Allow My Audio to Text in System Settings → Privacy & Security → Screen & System Audio Recording (Screen Recording on older macOS), then reopen the app.");
            }
            [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES
                completionHandler:^(SCShareableContent *content, NSError *error) {
                    dispatch_async(dispatch_get_main_queue(), ^{
                        if (error) finish([@"Cannot access system playback. Check Screen & System Audio Recording permission. "
                            stringByAppendingString:error.localizedDescription]);
                        CGDirectDisplayID primary = CGMainDisplayID();
                        SCDisplay *display = content.displays.firstObject;
                        for (SCDisplay *candidate in content.displays) {
                            if (candidate.displayID == primary) { display = candidate; break; }
                        }
                        if (!display) finish(@"Playback capture needs an available macOS display and graphical session.");
                        SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:@[]];
                        SCStreamConfiguration *config = [SCStreamConfiguration new];
                        config.capturesAudio = YES;
                        config.sampleRate = 16000;
                        config.channelCount = 1;
                        config.width = config.height = 2;
                        config.minimumFrameInterval = CMTimeMake(1, 1);
                        // Only audio samples are delivered to this helper.
                        capture.stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:capture];
                        NSError *outputError = nil;
                        if (![capture.stream addStreamOutput:capture type:SCStreamOutputTypeAudio
                            sampleHandlerQueue:samples error:&outputError]) finish(outputError.localizedDescription);
                        [capture.stream startCaptureWithCompletionHandler:^(NSError *startError) {
                            if (startError) finish(startError.localizedDescription);
                            fputs("READY\n", stderr);
                            fflush(stderr);
                        }];
                    });
                }];
            dispatch_main();
        }
        finish(@"Playback capture requires macOS 13 or newer.");
    }
}
