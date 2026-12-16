#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Carbon/Carbon.h>
#import <assert.h>

// Exercise the production helper with a real, private pasteboard and AppKit
// editor. Substitute focus, event posting and time to avoid OS permissions,
// real clipboard changes or timing dependencies in delayed consumption.
static NSPasteboard *clipboard;
static NSTextView *editors[3];
static id fields[3], systemElement;
static NSUInteger focused, keyDowns, keyUps;
static pid_t frontPid = 100;
static pid_t systemFieldPID;
static BOOL trusted = YES, canPost = YES;
static BOOL secureInput, protectedField, disabledField, readOnly, notEditable;
static BOOL modifiers, noField, systemField, noRole, menu, button, missingField;
static BOOL appFieldNoValue, protectedContent, valueNotSettable;
static NSString *fieldRole;
static CGEventFlags postedModifiers;
static BOOL failSnapshot, failStage, failRestore, copyAfterStage, pauseAfterStage;
static BOOL switchDuringProtection, switchLayoutAfterStage;
static pid_t switchAppAfterStage;
static NSString *axFailure;
static NSString *fixtureSelection;
static NSDictionary *provider;
static NSUInteger markerReads, chromeEnables, chromeDisables;
static NSUInteger selectionReads, focusReads;
static float globalAXTimeout, elementAXTimeout;
static AXUIElementRef timedElement;
static BOOL currentHostOnly;
static CGKeyCode layoutPasteKey = kVK_ANSI_Period;
static dispatch_semaphore_t resumeFocus;
static int64_t focusStallMs;
static NSString *quitReport;
static dispatch_block_t consumePaste, settlePaste;
static uint64_t timeMs, consumeAt, settleAt, pollMs;
static const uint64_t targetReadDelayMs = 150;
static NSMutableArray<NSString *> *reads;
static NSMutableArray<NSNumber *> *keyCodes;
static void emitMessage(NSDictionary *message);

@interface FixtureWorkspace : NSObject
@property (readonly) NSRunningApplication *frontmostApplication;
@property (readonly) pid_t processIdentifier;
@property (readonly) NSString *bundleIdentifier;
+ (instancetype)sharedWorkspace;
@end

@implementation FixtureWorkspace
+ (instancetype)sharedWorkspace { return [self new]; }
- (NSRunningApplication *)frontmostApplication { return (NSRunningApplication *)self; }
- (pid_t)processIdentifier { return frontPid; }
- (NSString *)bundleIdentifier { return provider[@"bundle"]; }
@end

static void copyText(NSString *text) {
    currentHostOnly = NO;
    [clipboard clearContents];
    assert([clipboard setString:text forType:NSPasteboardTypeString]);
}

@interface FixturePasteboard : NSObject
@property (class, readonly) FixturePasteboard *generalPasteboard;
@property (readonly) NSInteger changeCount;
@property (readonly) NSArray<NSPasteboardItem *> *pasteboardItems;
- (NSInteger)clearContents;
- (NSInteger)prepareForNewContentsWithOptions:(NSPasteboardContentsOptions)options;
- (BOOL)writeObjects:(NSArray<id<NSPasteboardWriting>> *)objects;
@end

@implementation FixturePasteboard
+ (instancetype)generalPasteboard { return [self new]; }
- (NSInteger)changeCount { return clipboard.changeCount; }
- (NSArray<NSPasteboardItem *> *)pasteboardItems { return failSnapshot ? nil : clipboard.pasteboardItems; }
- (NSInteger)clearContents {
    currentHostOnly = NO;
    return [clipboard clearContents];
}
- (NSInteger)prepareForNewContentsWithOptions:(NSPasteboardContentsOptions)options {
    currentHostOnly = (options & NSPasteboardContentsCurrentHostOnly) != 0;
    return [clipboard prepareForNewContentsWithOptions:options];
}
- (BOOL)writeObjects:(NSArray<id<NSPasteboardWriting>> *)objects {
    BOOL staging = [[(NSPasteboardItem *)objects.firstObject types] containsObject:@"org.nspasteboard.TransientType"];
    if (staging ? failStage : failRestore) return NO;
    BOOL wrote = [clipboard writeObjects:objects];
    if (staging && switchAppAfterStage) {
        focused = 2;
        frontPid = switchAppAfterStage;
    }
    if (staging && switchLayoutAfterStage) layoutPasteKey = kVK_ANSI_V;
    if (staging && copyAfterStage) copyText(@"copied before dispatch");
    return wrote;
}
@end

static BOOL providerTimedOut(AXUIElementRef element, NSString *key) {
    float delay = [provider[key] floatValue];
    float timeout = element == timedElement ? elementAXTimeout : globalAXTimeout;
    timeMs += MIN(delay, timeout) * 1000;
    return delay > timeout;
}

static AXError copyAttribute(AXUIElementRef element, CFStringRef attribute, CFTypeRef *value) {
    NSString *key = (__bridge NSString *)attribute;
    id object = (__bridge id)element;
    if ([key isEqual:axFailure] || (object == systemElement && [axFailure isEqual:@"system focus"])) {
        return kAXErrorCannotComplete;
    }
    id result = nil;
    if ([key isEqual:@"AXFocusedUIElement"]) {
        BOOL recheck = object != systemElement && focusReads++ && provider[@"recheckDelay"];
        if (providerTimedOut(element, recheck ? @"recheckDelay" : @"focusDelay")) return kAXErrorCannotComplete;
        if (missingField || (appFieldNoValue && object != systemElement)) return kAXErrorNoValue;
        if (object == systemElement ? systemField : !noField) result = fields[focused];
    } else if ([key isEqual:@"AXFocusedWindow"] && provider[@"terminal"]) {
        result = fields[0];
    } else if ([key isEqual:@"AXRole"] && !noRole) {
        if (providerTimedOut(element, @"roleDelay")) return kAXErrorCannotComplete;
        if (provider[@"webParent"]) result = object == fields[2] ? @"AXWebArea" : (fieldRole ?: @"AXStaticText");
        else if (provider[@"terminal"]) result = object == fields[2] ? @"AXTextArea" :
            object == fields[1] ? @"AXScrollArea" : @"AXWindow";
        else if (button) result = @"AXButton";
        else result = menu ? @"AXMenuItem" : fieldRole ?: @"AXTextArea";
    }
    else if ([key isEqual:@"AXParent"] && provider[@"webParent"] && object != fields[2]) {
        if (providerTimedOut(element, @"parentDelay")) return kAXErrorCannotComplete;
        result = fields[2];
    }
    else if ([key isEqual:@"AXChildren"] && provider[@"terminal"]) result = @[object == fields[0] ? fields[1] : fields[2]];
    else if ([key isEqual:@"AXSubrole"]) {
        // Move focus after the post-staging identity and AXFocused reads.
        if (switchDuringProtection && object == fields[0] &&
            [clipboard availableTypeFromArray:@[@"org.nspasteboard.TransientType"]]) {
            switchDuringProtection = NO;
            focused = 1;
        }
        if (protectedField) result = @"AXSecureTextField";
    } else if ([key isEqual:@"AXEnabled"]) result = @(!disabledField);
    else if ([key isEqual:@"AXFocused"]) result = @(object == fields[focused] ||
        (provider[@"terminal"] && object == fields[2] && !provider[@"inactive"]));
    else if ([key isEqual:@"AXReadOnly"] && readOnly) result = @YES;
    else if ([key isEqual:@"AXEditable"]) result = notEditable ? @NO : provider[@"editable"];
    else if ([key isEqual:@"AXProtectedContent"] && protectedContent) result = @YES;
    else if ([key isEqual:@"AXSelectedText"]) {
        selectionReads++;
        if (providerTimedOut(element, @"directDelay")) return kAXErrorCannotComplete;
        if (provider[@"noValue"]) return kAXErrorNoValue;
        if (provider[@"childDirect"] && object != fields[2]) result = provider[@"childDirect"];
        else if (!button) result = provider ? provider[@"direct"] : fixtureSelection;
    } else if ([key isEqual:@"AXSelectedTextMarkerRange"] && provider[@"marker"] &&
               (!provider[@"webParent"] || object == fields[2])) {
        result = provider[@"marker"];
    } else if ([key isEqual:@"AXSelectedTextRange"] && provider[@"webParent"] &&
               object != fields[2] && providerTimedOut(element, @"childRangeDelay")) {
        return kAXErrorCannotComplete;
    } else if ([key isEqual:@"AXSelectedTextRange"] && provider[@"range"] &&
               (!provider[@"terminal"] || object == fields[2])) {
        if (providerTimedOut(element, @"rangeDelay")) return kAXErrorCannotComplete;
        if (provider[@"moveOnRange"]) focused = 1;
        CFRange range = CFRangeMake(123, [provider[@"range"] length]);
        result = CFBridgingRelease(AXValueCreate(kAXValueCFRangeType, &range));
    }
    *value = CFBridgingRetain(result);
    if ([key isEqual:@"AXFocusedUIElement"] && pauseAfterStage && [clipboard availableTypeFromArray:@[@"org.nspasteboard.TransientType"]]) {
        pauseAfterStage = NO;
        if (focusStallMs) {
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, focusStallMs * NSEC_PER_MSEC),
                           dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
                dispatch_semaphore_signal(resumeFocus);
            });
        }
        emitMessage(@{@"focusReadPaused": @YES});
        assert(dispatch_semaphore_wait(resumeFocus,
            dispatch_time(DISPATCH_TIME_NOW, focusStallMs * NSEC_PER_MSEC + 5 * NSEC_PER_SEC)) == 0);
    }
    return result ? kAXErrorSuccess : kAXErrorAttributeUnsupported;
}

static AXError copyParameterized(AXUIElementRef element, CFStringRef attribute, CFTypeRef parameter, CFTypeRef *value) {
    if ([(__bridge NSString *)attribute isEqual:axFailure]) return kAXErrorCannotComplete;
    if (CFEqual(attribute, CFSTR("AXStringForTextMarkerRange"))) {
        assert((__bridge id)parameter == provider[@"marker"]);
        if (provider[@"webParent"]) assert((__bridge id)element == fields[2]);
        markerReads++;
        if (provider[@"unresolved"]) return kAXErrorParameterizedAttributeUnsupported;
        if (provider[@"moveFocus"]) focused = 1;
        if (providerTimedOut(element, @"delay")) return kAXErrorCannotComplete;
        *value = CFBridgingRetain(provider[@"text"]);
    } else {
        CFRange range;
        assert(AXValueGetValue((AXValueRef)parameter, kAXValueCFRangeType, &range));
        assert(range.location == 123 && range.length == (CFIndex)[provider[@"range"] length]);
        if (provider[@"terminal"]) assert((__bridge id)element == fields[2]);
        if (CFEqual(attribute, kAXStringForRangeParameterizedAttribute)) {
            if (provider[@"styled"]) return kAXErrorParameterizedAttributeUnsupported;
            *value = CFBridgingRetain(provider[@"range"]);
        } else {
            assert(CFEqual(attribute, kAXAttributedStringForRangeParameterizedAttribute));
            *value = CFBridgingRetain([[NSAttributedString alloc] initWithString:provider[@"range"]]);
        }
    }
    return kAXErrorSuccess;
}

static AXError setAttribute(AXUIElementRef element, CFStringRef attribute, CFTypeRef value) {
    assert(CFEqual(attribute, CFSTR("AXEnhancedUserInterface")));
    if (value == kCFBooleanTrue) {
        chromeEnables++;
        if (provider[@"activationUnsupported"]) return kAXErrorAttributeUnsupported;
        if (providerTimedOut(element, @"activationDelay")) return kAXErrorCannotComplete;
    } else chromeDisables++;
    return kAXErrorSuccess;
}

// Used when running the fixture against the helper before #429.
static __attribute__((unused)) AXError isAttributeSettable(AXUIElementRef element, CFStringRef attribute, Boolean *settable) {
    assert((__bridge id)element == fields[focused] && CFEqual(attribute, kAXValueAttribute));
    if (!valueNotSettable) return kAXErrorAttributeUnsupported;
    *settable = false;
    return kAXErrorSuccess;
}

static AXError setMessagingTimeout(AXUIElementRef element, float timeout) {
    if ((__bridge id)element == systemElement) globalAXTimeout = timeout;
    else {
        assert(timeout ? !timedElement : element == timedElement);
        timedElement = timeout ? element : NULL;
        elementAXTimeout = timeout;
    }
    return kAXErrorSuccess;
}

static AXError getPid(AXUIElementRef element, pid_t *pid) {
    assert((__bridge id)element == fields[focused] || (provider && (__bridge id)element == fields[2]) ||
        (provider[@"terminal"] && (__bridge id)element == fields[1]));
    *pid = systemFieldPID ?: frontPid;
    if (provider[@"webParent"] && (__bridge id)element == fields[2] && provider[@"parentPID"])
        *pid = [provider[@"parentPID"] intValue];
    return kAXErrorSuccess;
}

static AXError createSelectionObserver(pid_t pid, AXObserverCallback callback, AXObserverRef *observer) {
    (void)pid; (void)callback; (void)observer;
    return kAXErrorNotificationUnsupported;
}

static TISInputSourceRef fixtureInputSource(void) {
    return (TISInputSourceRef)CFBridgingRetain([NSData dataWithBytes:&layoutPasteKey length:sizeof(layoutPasteKey)]);
}

static const void *layoutProperty(TISInputSourceRef source, CFStringRef property) {
    assert(CFEqual(property, kTISPropertyUnicodeKeyLayoutData));
    return source;
}

static OSStatus translateKey(const UCKeyboardLayout *layout, UInt16 key, UInt16 action, UInt32 modifiers,
                             UInt32 keyboardType, OptionBits options, UInt32 *dead,
                             UniCharCount maximum, UniCharCount *length, UniChar *result) {
    (void)keyboardType; (void)options; (void)dead; (void)maximum;
    assert(action == kUCKeyActionDisplay && modifiers == cmdKey >> 8);
    CGKeyCode pasteKey;
    memcpy(&pasteKey, layout, sizeof(pasteKey));
    *length = key == pasteKey;
    result[0] = 'v';
    return noErr;
}

static void postKey(CGEventTapLocation tap, CGEventRef event) {
    assert(tap == kCGSessionEventTap && frontPid > 0 && trusted && canPost && !secureInput && !protectedField &&
           !disabledField && !readOnly && !notEditable && !modifiers && !menu);
    [keyCodes addObject:@(CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode))];
    // Model a session retaining the posted Command flag while the physical
    // keyboard remains untouched between deliveries.
    postedModifiers = CGEventGetFlags(event);
    assert(postedModifiers == kCGEventFlagMaskCommand);
    if (CGEventGetType(event) == kCGEventKeyUp) {
        assert(keyUps + 1 == keyDowns);
        keyUps++;
        return;
    }
    assert(CGEventGetType(event) == kCGEventKeyDown && keyUps == keyDowns && !consumePaste);
    keyDowns++;
    NSUInteger target = focused;
    consumeAt = timeMs + targetReadDelayMs;
    consumePaste = ^{
        // The receiving editor reads the clipboard later, by reference.
        NSString *text = [clipboard stringForType:NSPasteboardTypeString];
        [reads addObject:text ?: @""];
        [editors[target] readSelectionFromPasteboard:clipboard type:NSPasteboardTypeString];
    };
}

static CGEventFlags modifierFlags(CGEventSourceStateID state) {
    CGEventFlags physical = modifiers ? kCGEventFlagMaskCommand : 0;
    return state == kCGEventSourceStateHIDSystemState ? physical : physical | postedModifiers;
}

static dispatch_time_t delayTime(dispatch_time_t start, int64_t ns) {
    assert(start == DISPATCH_TIME_NOW && ns >= 0);
    return timeMs + (uint64_t)ns / NSEC_PER_MSEC;
}

static void scheduleSettle(dispatch_time_t deadline, dispatch_queue_t queue, dispatch_block_t block) {
    assert(queue == dispatch_get_main_queue() && !settlePaste);
    settleAt = deadline;
    settlePaste = block;
}

static void advanceTime(uint64_t ms) {
    uint64_t end = timeMs + ms;
    while ((consumePaste && consumeAt <= end) || (settlePaste && settleAt <= end)) {
        if (consumePaste && (!settlePaste || consumeAt < settleAt)) {
            timeMs = consumeAt;
            dispatch_block_t consume = consumePaste;
            consumePaste = nil;
            consume();
        } else {
            timeMs = settleAt;
            dispatch_block_t settle = settlePaste;
            settlePaste = nil;
            settle();
        }
    }
    timeMs = end;
}

#define NSWorkspace FixtureWorkspace
#define NSPasteboard FixturePasteboard
#define AXIsProcessTrusted() (trusted)
#define AXIsProcessTrustedWithOptions(options) (trusted)
#define AXUIElementCopyAttributeValue copyAttribute
#define AXUIElementCopyParameterizedAttributeValue copyParameterized
#define AXUIElementSetAttributeValue setAttribute
#define AXUIElementIsAttributeSettable isAttributeSettable
#define AXUIElementCreateSystemWide() ((__bridge_retained AXUIElementRef)systemElement)
#define AXUIElementGetPid getPid
#define AXObserverCreate createSelectionObserver
#define AXUIElementSetMessagingTimeout setMessagingTimeout
#define IsSecureEventInputEnabled() (secureInput)
#define CGPreflightPostEventAccess() (canPost)
// Keep modeling the legacy Carbon lookup so restoring it reintroduces the stall.
#define GetCurrentKeyModifiers() (modifierFlags(kCGEventSourceStateCombinedSessionState) ? cmdKey : 0)
#define CGEventSourceFlagsState modifierFlags
#define CGEventPost postKey
#define TISCopyCurrentKeyboardLayoutInputSource fixtureInputSource
#define TISGetInputSourceProperty layoutProperty
#define UCKeyTranslate translateKey
#define CFAbsoluteTimeGetCurrent() ((CFAbsoluteTime)timeMs / 1000)
#define dispatch_time delayTime
#define dispatch_after scheduleSettle
#define main nativeMain
#include "../../desktop/mac-target.m"
#undef main
#undef NSPasteboard

static NSDictionary *fixtureState(void) {
    assert(!timedElement);
    NSMutableArray *items = [NSMutableArray array];
    for (NSPasteboardItem *item in clipboard.pasteboardItems) {
        NSMutableDictionary *formats = [NSMutableDictionary dictionary];
        for (NSPasteboardType type in item.types) {
            formats[type] = [type isEqual:NSPasteboardTypeString] || [type isEqual:NSPasteboardTypeHTML]
                ? [item stringForType:type] : [[item dataForType:type] base64EncodedStringWithOptions:0];
        }
        [items addObject:formats];
    }
    return @{@"text": editors[0].string, @"other": editors[1].string, @"external": editors[2].string, @"reads": reads,
             @"keyDowns": @(keyDowns), @"keyUps": @(keyUps), @"keyCodes": keyCodes, @"clipboard": items,
             @"currentHostOnly": @(currentHostOnly), @"globalAXTimeout": @(globalAXTimeout), @"selectionReads": @(selectionReads),
             @"pollMs": @(pollMs), @"markerReads": @(markerReads),
             @"chromeEnables": @(chromeEnables), @"chromeDisables": @(chromeDisables)};
}

static void reportQuit(void) {
    if (!quitReport) return;
    NSData *state = [NSJSONSerialization dataWithJSONObject:fixtureState() options:0 error:NULL];
    assert([state writeToFile:quitReport atomically:YES]);
}

static void handleFixture(NSDictionary *message) {
    if (![message[@"action"] isEqual:@"fixture"]) {
        handle(message);
        return;
    }

    NSDictionary *options = message[@"text"];
    if (options[@"trusted"]) trusted = [options[@"trusted"] boolValue];
    if (options[@"canPost"]) canPost = [options[@"canPost"] boolValue];
    if (options[@"secureInput"]) secureInput = [options[@"secureInput"] boolValue];
    if (options[@"protected"]) protectedField = [options[@"protected"] boolValue];
    if (options[@"disabled"]) disabledField = [options[@"disabled"] boolValue];
    if (options[@"readOnly"]) readOnly = [options[@"readOnly"] boolValue];
    if (options[@"notEditable"]) notEditable = [options[@"notEditable"] boolValue];
    if (options[@"modifiers"]) modifiers = [options[@"modifiers"] boolValue];
    if (options[@"focused"]) focused = [options[@"focused"] unsignedIntegerValue];
    if (options[@"frontPid"]) frontPid = [options[@"frontPid"] intValue];
    if (options[@"noField"]) noField = [options[@"noField"] boolValue];
    if (options[@"missingField"]) missingField = [options[@"missingField"] boolValue];
    if (options[@"appFieldNoValue"]) appFieldNoValue = [options[@"appFieldNoValue"] boolValue];
    if (options[@"systemField"]) systemField = [options[@"systemField"] boolValue];
    if (options[@"systemFieldPID"]) systemFieldPID = [options[@"systemFieldPID"] intValue];
    if (options[@"menu"]) menu = [options[@"menu"] boolValue];
    if (options[@"button"]) button = [options[@"button"] boolValue];
    if (options[@"noRole"]) noRole = [options[@"noRole"] boolValue];
    if (options[@"axFailure"]) axFailure = options[@"axFailure"];
    if (options[@"selection"]) fixtureSelection = options[@"selection"];
    if (options[@"provider"]) provider = options[@"provider"];
    if (options[@"editorEditable"]) editors[0].editable = [options[@"editorEditable"] boolValue];
    if (options[@"fieldRole"]) fieldRole = options[@"fieldRole"];
    if (options[@"protectedContent"]) protectedContent = [options[@"protectedContent"] boolValue];
    if (options[@"valueNotSettable"]) valueNotSettable = [options[@"valueNotSettable"] boolValue];
    if (options[@"failSnapshot"]) failSnapshot = [options[@"failSnapshot"] boolValue];
    if (options[@"failStage"]) failStage = [options[@"failStage"] boolValue];
    if (options[@"failRestore"]) failRestore = [options[@"failRestore"] boolValue];
    if (options[@"switchAppAfterStage"]) switchAppAfterStage = [options[@"switchAppAfterStage"] intValue];
    if (options[@"switchDuringProtection"]) switchDuringProtection = [options[@"switchDuringProtection"] boolValue];
    if (options[@"switchLayoutAfterStage"]) switchLayoutAfterStage = [options[@"switchLayoutAfterStage"] boolValue];
    if (options[@"copyAfterStage"]) copyAfterStage = [options[@"copyAfterStage"] boolValue];
    if (options[@"pauseAfterStage"]) pauseAfterStage = [options[@"pauseAfterStage"] boolValue];
    if (options[@"focusStallMs"]) focusStallMs = [options[@"focusStallMs"] longLongValue];
    if (options[@"quitReport"]) quitReport = options[@"quitReport"];
    if (options[@"copy"]) copyText(options[@"copy"]);
    if ([options[@"clear"] boolValue]) [FixturePasteboard.generalPasteboard clearContents];
    if (options[@"advance"]) {
        advanceTime([options[@"advance"] unsignedLongLongValue]);
        insertWhenReleased();
        uint64_t start = timeMs;
        focusReads = 0;
        pollSelection();
        pollMs = timeMs - start;
    }

    emitMessage(@{@"request": message[@"request"], @"fixture": fixtureState()});
}

int main(void) {
    @autoreleasepool {
        [NSApplication.sharedApplication setActivationPolicy:NSApplicationActivationPolicyProhibited];
        for (NSUInteger i = 0; i < 3; i++) {
            fields[i] = CFBridgingRelease(AXUIElementCreateApplication(103 + (pid_t)i));
            editors[i] = [[NSTextView alloc] initWithFrame:NSMakeRect(0, 0, 440, 240)];
            editors[i].richText = NO;
        }
        editors[0].string = @"left|right";
        editors[0].selectedRange = NSMakeRange(4, 1);
        editors[1].string = @"other";
        editors[2].string = @"external";
        systemElement = CFBridgingRelease(AXUIElementCreateApplication(105));

        clipboard = [NSPasteboard pasteboardWithUniqueName];
        NSPasteboardItem *first = [NSPasteboardItem new];
        [first setString:@"existing" forType:NSPasteboardTypeString];
        [first setString:@"<b>existing</b>" forType:NSPasteboardTypeHTML];
        NSPasteboardItem *second = [NSPasteboardItem new];
        [second setData:[NSData dataWithBytes:"\x00\xff" length:2] forType:@"net.example.binary"];
        [FixturePasteboard.generalPasteboard prepareForNewContentsWithOptions:NSPasteboardContentsCurrentHostOnly];
        assert(([clipboard writeObjects:@[first, second]]));
        reads = [NSMutableArray array];
        keyCodes = [NSMutableArray array];
        resumeFocus = dispatch_semaphore_create(0);
        assert(atexit(reportQuit) == 0);
        readRequests(^(NSDictionary *message) {
            // Run this signal on the stdin reader while the AX call is blocked.
            if ([message[@"action"] isEqual:@"resume-focus"]) dispatch_semaphore_signal(resumeFocus);
            else dispatch_async(dispatch_get_main_queue(), ^{ handleFixture(message); });
        });
        [NSApplication.sharedApplication run];
    }
    return 0;
}
