#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Carbon/Carbon.h>
#import <signal.h>
#import <stdio.h>
#import <unistd.h>

static NSString *const permissionError =
    @"Allow My Audio to Text in System Settings → Privacy & Security → Device Control and Data Access (Accessibility), then start again.";
static NSString *const authorizationError = @"The voice typing session is no longer authorized.";
static NSString *const keyboardPermissionError =
    @"Allow My Audio to Text to post keyboard events under Device Control and Data Access (Accessibility) in System Settings → Privacy & Security, then start again.";
static NSString *const keyboardError = @"Could not send the Paste shortcut. Voice typing stopped.";
static NSString *const snapshotError = @"Could not read the existing clipboard for restoration. Voice typing stopped.";
static NSString *const clipboardError = @"Could not stage text on the clipboard. Voice typing stopped.";
static NSString *const clipboardChangedError = @"The clipboard changed before Paste. Voice typing stopped.";
static NSString *const restoreError = @"Could not restore the clipboard. Voice typing stopped.";
static const int64_t pasteSettleTime = 250 * NSEC_PER_MSEC;

typedef struct {
    AXError error;
    CFAbsoluteTime deadline;
} AXQuery;

static id attribute(AXUIElementRef element, CFStringRef key, AXQuery *query) {
    if (!element || query->error) return nil;
    if (query->deadline && CFAbsoluteTimeGetCurrent() >= query->deadline) {
        query->error = kAXErrorCannotComplete;
        return nil;
    }
    CFTypeRef value = NULL;
    AXError status = AXUIElementCopyAttributeValue(element, key, &value);
    if (status == kAXErrorSuccess) return CFBridgingRelease(value);
    if (value) CFRelease(value);
    if (status != kAXErrorNoValue && status != kAXErrorAttributeUnsupported && status != kAXErrorNotImplemented)
        query->error = status;
    return nil;
}

static id elementAttribute(AXUIElementRef element, CFStringRef key, AXQuery *query) {
    id value = attribute(element, key, query);
    if (value && CFGetTypeID((__bridge CFTypeRef)value) != AXUIElementGetTypeID()) {
        query->error = kAXErrorFailure;
        return nil;
    }
    return value;
}

static BOOL allowsPaste(AXUIElementRef field, AXQuery *query) {
    id role = attribute(field, kAXRoleAttribute, query);
    id subrole = attribute(field, kAXSubroleAttribute, query);
    return ![attribute(field, kAXFocusedAttribute, query) isEqual:@NO] &&
        ![role isEqual:(__bridge NSString *)kAXSecureTextFieldSubrole] &&
        ![subrole isEqual:(__bridge NSString *)kAXSecureTextFieldSubrole] &&
        ![role isEqual:(__bridge NSString *)kAXMenuRole] &&
        ![role isEqual:(__bridge NSString *)kAXMenuBarRole] &&
        ![role isEqual:(__bridge NSString *)kAXMenuItemRole] &&
        ![role isEqual:(__bridge NSString *)kAXMenuBarItemRole] &&
        ![attribute(field, kAXEnabledAttribute, query) isEqual:@NO] &&
        ![attribute(field, CFSTR("AXReadOnly"), query) isEqual:@YES] &&
        ![attribute(field, CFSTR("AXEditable"), query) isEqual:@NO];
}

// Only the transaction at the head of the host queue may stage a Paste.
static NSString *token;
static NSMutableSet<NSString *> *authorized;

@interface Shortcut : NSObject
@property EventHotKeyRef hotkey;
@property UInt32 identifier;
@property(copy) NSString *value;
@property(strong) NSNumber *context;
@property(strong) NSNumber *heldContext;
@end
@implementation Shortcut
@end
static NSMutableDictionary<NSString *, Shortcut *> *shortcuts;
static UInt32 hotkeyID;
static BOOL waitingForRelease;
static NSString *pendingText;
static NSNumber *pendingRequest;
static BOOL pasteInFlight;
static CFAbsoluteTime writeAfter;
static CFAbsoluteTime nextWaitingNotice;
// The stdin reader publishes revocations while the main queue is in AX calls.
// Synchronize only this state so the reader never has to wait for an AX call.
static NSMutableSet<NSString *> *releaseRequests, *selectionStops;
static BOOL inputClosed;

static void emitMessage(NSDictionary *message) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:message options:0 error:NULL];
    fwrite(data.bytes, 1, data.length, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}

static void respond(NSNumber *request, NSString *error) {
    if (error) emitMessage(@{@"request": request, @"error": error});
    else emitMessage(@{@"request": request});
}

static void finishWrite(NSString *error) {
    // Cancellation revokes dispatch immediately. Keep the clipboard available
    // to an already posted Paste, and keep the queue blocked through cleanup.
    if (pasteInFlight) return;
    NSNumber *request = pendingRequest;
    token = nil;
    pendingRequest = nil;
    pendingText = nil;
    waitingForRelease = NO;
    if (request) respond(request, error);
}

static pid_t foregroundPID(void) {
    return NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
}

static id focusedField(AXUIElementRef application, pid_t pid, BOOL *unverifiedOwner, AXQuery *query) {
    *unverifiedOwner = NO;
    id field = elementAttribute(application, kAXFocusedUIElementAttribute, query);
    if (field || query->error) return field;

    AXUIElementRef system = AXUIElementCreateSystemWide();
    field = elementAttribute(system, kAXFocusedUIElementAttribute, query);
    CFRelease(system);
    if (!field) return nil;
    pid_t owner = 0;
    if (AXUIElementGetPid((__bridge AXUIElementRef)field, &owner) != kAXErrorSuccess) {
        query->error = kAXErrorFailure;
        return nil;
    }
    *unverifiedOwner = owner != pid;
    return field;
}

// A single gesture monitor serves all graphs. Each keeps its last nonempty text.
static NSMutableDictionary<NSString *, NSString *> *selections;
static id selectionMonitor;
static pid_t dragPID, shiftPID;

static void stopSelection(void) {
    if (selectionMonitor) [NSEvent removeMonitor:selectionMonitor];
    selectionMonitor = nil;
    dragPID = shiftPID = 0;
    [selections removeAllObjects];
}

static BOOL setAXTimeout(float timeout) {
    // A system-wide object sets the process default, including for newly
    // returned field objects. An application timeout only covers that object.
    AXUIElementRef system = AXUIElementCreateSystemWide();
    AXError timeoutStatus = AXUIElementSetMessagingTimeout(system, timeout);
    CFRelease(system);
    return timeoutStatus == kAXErrorSuccess;
}

static pid_t pasteTarget(void) {
    if (!setAXTimeout(0.25)) return 0;

    // Inspect only the current foreground app. Refresh once if it or the
    // focused element changes during the protection checks.
    for (unsigned attempt = 0; attempt < 2; attempt++) {
        pid_t pid = foregroundPID();
        if (pid <= 0) return 0;
        id application = CFBridgingRelease(AXUIElementCreateApplication(pid));
        AXQuery query = {0};
        BOOL unverifiedOwner, latestUnverifiedOwner;
        id field = focusedField((__bridge AXUIElementRef)application, pid, &unverifiedOwner, &query);
        if (query.error) return 0;
        if (unverifiedOwner) continue;
        BOOL allowed = allowsPaste((__bridge AXUIElementRef)field, &query);
        if (query.error) return 0;
        id latest = focusedField((__bridge AXUIElementRef)application, pid, &latestUnverifiedOwner, &query);
        if (query.error) return 0;
        // Unsupported metadata still lets the foreground app handle Paste.
        if (!latestUnverifiedOwner &&
            foregroundPID() == pid && (field == latest || [field isEqual:latest])) return allowed ? pid : 0;
    }
    return 0;
}

static NSString *permissionFailure(void) {
    if (!AXIsProcessTrusted()) return permissionError;
    return CGPreflightPostEventAccess() ? nil : keyboardPermissionError;
}

static BOOL shortcutHeld(void) {
    // Check hardware modifiers so synthetic Command flags from Copy or
    // Paste cannot hold up the next transaction.
    const CGEventFlags modifiers = kCGEventFlagMaskCommand | kCGEventFlagMaskShift |
        kCGEventFlagMaskAlternate | kCGEventFlagMaskControl;
    for (Shortcut *binding in shortcuts.allValues) if (binding.heldContext) return YES;
    return (CGEventSourceFlagsState(kCGEventSourceStateHIDSystemState) & modifiers);
}

static void notifyWriteWaiting(CFAbsoluteTime now) {
    if (now < nextWaitingNotice) return;
    emitMessage(@{@"request": pendingRequest, @"waiting": @YES});
    nextWaitingNotice = now + 1;
}

static BOOL releaseRequested(void) {
    @synchronized (releaseRequests) {
        return inputClosed || (token && [releaseRequests containsObject:token]);
    }
}

static BOOL commandKey(UniChar letter, CGKeyCode *key) {
    // Resolve the letter under Command in the active layout. The ANSI position can
    // invoke a different shortcut on layouts such as Dvorak.
    __attribute__((objc_precise_lifetime)) id source = CFBridgingRelease(TISCopyCurrentKeyboardLayoutInputSource());
    CFDataRef data = source ? TISGetInputSourceProperty((__bridge TISInputSourceRef)source, kTISPropertyUnicodeKeyLayoutData) : NULL;
    if (!data) {
        source = CFBridgingRelease(TISCopyCurrentASCIICapableKeyboardLayoutInputSource());
        if (source) data = TISGetInputSourceProperty((__bridge TISInputSourceRef)source, kTISPropertyUnicodeKeyLayoutData);
    }
    if (!data) return NO;
    const UCKeyboardLayout *layout = (const UCKeyboardLayout *)CFDataGetBytePtr(data);
    UInt32 keyboardType = LMGetKbdType();
    for (CGKeyCode code = 0; code < 128; code++) {
        UInt32 dead = 0;
        UniChar chars[4];
        UniCharCount length = 0;
        if (UCKeyTranslate(layout, code, kUCKeyActionDisplay, cmdKey >> 8, keyboardType,
                kUCKeyTranslateNoDeadKeysMask, &dead, 4, &length, chars) == noErr &&
            length == 1 && (chars[0] == letter || chars[0] == letter - 'a' + 'A')) {
            *key = code;
            return YES;
        }
    }
    return NO;
}

static void postCommand(CGEventRef down, CGEventRef up) {
    CGEventSetFlags(down, kCGEventFlagMaskCommand);
    CGEventSetFlags(up, kCGEventFlagMaskCommand);
    CGEventPost(kCGSessionEventTap, down);
    CGEventPost(kCGSessionEventTap, up);
}

static NSArray<NSPasteboardItem *> *snapshotClipboard(NSPasteboard *board, BOOL requireAll) {
    NSMutableArray *snapshot = [NSMutableArray array];
    NSArray<NSPasteboardItem *> *items = board.pasteboardItems;
    if (!items) return nil;
    for (NSPasteboardItem *item in items) {
        NSPasteboardItem *copy = [NSPasteboardItem new];
        for (NSPasteboardType type in item.types) {
            NSData *data = [item dataForType:type];
            if ((!data || ![copy setData:data forType:type]) && requireAll) return nil;
        }
        // Some formats are promised by their source and can't be materialized.
        if (copy.types.count) [snapshot addObject:copy];
        else if (requireAll) return nil;
    }
    return items.count && !snapshot.count ? nil : snapshot;
}

static NSString *restoreClipboard(NSPasteboard *board, NSInteger generation, NSArray<NSPasteboardItem *> *snapshot) {
    // AppKit doesn't expose a compare-and-swap. Check ownership immediately
    // before claiming the board, and let an intervening owner keep its data.
    if (board.changeCount != generation) return nil;
    // The snapshot contains item data, but AppKit doesn't expose the original
    // sharing options. Keep restored contents on this Mac.
    NSInteger restoration = [board prepareForNewContentsWithOptions:NSPasteboardContentsCurrentHostOnly];
    if (!snapshot.count) return nil;
    if ([board writeObjects:snapshot] || board.changeCount != restoration) return nil;
    return restoreError;
}

// Missing focus metadata is fine. Reject observed conflicts, protected fields
// and failed safety checks without asking the provider for selection data.
static BOOL copyFocus(pid_t pid, id *field) {
    id app = CFBridgingRelease(AXUIElementCreateApplication(pid));
    AXQuery query = { .deadline = CFAbsoluteTimeGetCurrent() + 0.25 };
    BOOL unverified;
    *field = focusedField((__bridge AXUIElementRef)app, pid, &unverified, &query);
    if (unverified || query.error) return NO;
    id item = *field;
    for (unsigned depth = 0; item && depth < 12; depth++) {
        AXUIElementRef element = (__bridge AXUIElementRef)item;
        pid_t owner;
        if (AXUIElementGetPid(element, &owner) == kAXErrorSuccess && owner != pid) return NO;
        id role = attribute(element, kAXRoleAttribute, &query);
        if ([role isEqual:(__bridge NSString *)kAXSecureTextFieldSubrole] ||
            [attribute(element, kAXSubroleAttribute, &query) isEqual:(__bridge NSString *)kAXSecureTextFieldSubrole] ||
            [attribute(element, CFSTR("AXProtectedContent"), &query) isEqual:@YES]) return NO;
        if ([role isEqual:@"AXWindow"] || [role isEqual:@"AXApplication"] ||
            [role isEqual:@"AXWebArea"] || [role isEqual:@"AXTextField"] || [role isEqual:@"AXTextArea"]) break;
        item = elementAttribute(element, kAXParentAttribute, &query);
    }
    return !query.error && foregroundPID() == pid && !IsSecureEventInputEnabled();
}

static BOOL sameCopyFocus(pid_t pid, id field) {
    id latest;
    return copyFocus(pid, &latest) && (field == latest || [field isEqual:latest]);
}

static BOOL checkSelectionAccess(void) {
    if (!selections.count) return NO;
    NSString *error = permissionFailure();
    if (!error) return YES;
    for (NSString *owner in selections) emitMessage(@{@"selection": owner, @"error": error});
    stopSelection();
    return NO;
}

static BOOL postCopy(pid_t pid, NSPasteboard *board, NSInteger original) {
    CGKeyCode key;
    if (!commandKey('c', &key)) return NO;
    CGEventRef down = CGEventCreateKeyboardEvent(NULL, key, true);
    CGEventRef up = CGEventCreateKeyboardEvent(NULL, key, false);
    BOOL posted = NO;
    if (down && up && checkSelectionAccess() && board.changeCount == original) {
        @synchronized (releaseRequests) {
            if (!inputClosed && !shortcutHeld() && !IsSecureEventInputEnabled() && foregroundPID() == pid) {
                for (NSString *owner in selections) {
                    if ([selectionStops containsObject:owner]) continue;
                    postCommand(down, up);
                    posted = YES;
                    break;
                }
            }
        }
    }
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    return posted;
}

// Runs on the same main queue as Paste. Skip its asynchronous settle window
// and finish this bounded clipboard transaction before servicing another Paste.
static void copySelection(pid_t pid) {
    if (pid <= 0 || pid == getppid() || pasteInFlight || IsSecureEventInputEnabled() ||
        shortcutHeld() || !checkSelectionAccess() || !setAXTimeout(0.1)) return;
    id field;
    if (!copyFocus(pid, &field)) return;
    NSPasteboard *board = NSPasteboard.generalPasteboard;
    NSInteger original = board.changeCount;
    NSArray *snapshot = snapshotClipboard(board, YES);
    if (!snapshot || !sameCopyFocus(pid, field) || !postCopy(pid, board, original)) return;

    NSString *text = nil;
    NSInteger generation = original;
    for (unsigned attempt = 0; attempt < 15; attempt++) {
        usleep(10000);
        generation = board.changeCount;
        if (generation == original) continue;
        // A second change may be the user's own Copy. Leave it untouched.
        if (generation != original + 1) return;
        text = [board stringForType:NSPasteboardTypeString];
        if (text) break;
    }
    if (generation == original || board.changeCount != generation) return;
    if (restoreClipboard(board, generation, snapshot) || !text.length ||
        !sameCopyFocus(pid, field) || !checkSelectionAccess()) return;
    for (NSString *owner in selections.allKeys) {
        @synchronized (releaseRequests) {
            if (inputClosed || [selectionStops containsObject:owner]) continue;
        }
        if ([selections[owner] isEqualToString:text]) continue;
        selections[owner] = text;
        emitMessage(@{@"selection": owner, @"text": text});
    }
}

static void selectionEvent(NSEvent *event) {
    switch (event.type) {
        case NSEventTypeLeftMouseDown:
            dragPID = shiftPID = 0;
            break;
        case NSEventTypeLeftMouseDragged:
            if (!dragPID) dragPID = foregroundPID();
            break;
        case NSEventTypeLeftMouseUp: {
            pid_t pid = foregroundPID();
            if (dragPID == pid || event.clickCount == 2) copySelection(pid);
            dragPID = 0;
            break;
        }
        case NSEventTypeKeyDown:
            if ((event.modifierFlags & NSEventModifierFlagShift) &&
                event.keyCode >= kVK_LeftArrow && event.keyCode <= kVK_UpArrow) shiftPID = foregroundPID();
            break;
        case NSEventTypeFlagsChanged:
            if (shiftPID && !(event.modifierFlags & NSEventModifierFlagShift)) {
                if (shiftPID == foregroundPID()) copySelection(shiftPID);
                shiftPID = 0;
            }
            break;
        default: break;
    }
}

static void pasteText(void) {
    NSString *error = permissionFailure();
    if (error || IsSecureEventInputEnabled() || foregroundPID() <= 0) {
        finishWrite(error);
        return;
    }

    NSPasteboard *board = NSPasteboard.generalPasteboard;
    NSPasteboardItem *item = [NSPasteboardItem new];
    if (![item setString:pendingText forType:NSPasteboardTypeString]) {
        finishWrite(clipboardError);
        return;
    }
    // Clipboard managers that honor this convention can skip temporary text.
    [item setData:[NSData data] forType:@"org.nspasteboard.TransientType"];
    NSInteger original = board.changeCount;
    NSArray<NSPasteboardItem *> *snapshot = snapshotClipboard(board, NO);
    if (releaseRequested()) {
        finishWrite(authorizationError);
        return;
    }
    if (!snapshot || board.changeCount != original) {
        finishWrite(snapshot ? clipboardChangedError : snapshotError);
        return;
    }

    NSInteger generation = [board prepareForNewContentsWithOptions:NSPasteboardContentsCurrentHostOnly];
    error = [board writeObjects:@[item]] ? nil : clipboardError;
    pid_t pid = !error && !releaseRequested() ? pasteTarget() : 0;
    if (!error) error = permissionFailure();

    CGEventRef down = NULL, up = NULL;
    if (!error && pid > 0 && !IsSecureEventInputEnabled()) {
        // Staging and Accessibility calls can outlast a keyboard layout change.
        CGKeyCode key;
        if (commandKey('v', &key)) {
            down = CGEventCreateKeyboardEvent(NULL, key, true);
            up = CGEventCreateKeyboardEvent(NULL, key, false);
        }
        if (!down || !up) error = keyboardError;
    }
    if (!error && board.changeCount != generation) error = clipboardChangedError;

    BOOL posted = NO, waitForModifiers = NO;
    @synchronized (releaseRequests) {
        // Linearize cancellation with posting the single key pair. The reader
        // can revoke while AX or clipboard calls are running outside this lock.
        if (!error && (inputClosed || [releaseRequests containsObject:token])) error = authorizationError;
        if (!error && down && up && !IsSecureEventInputEnabled() && foregroundPID() == pid) {
            waitForModifiers = shortcutHeld();
            if (!waitForModifiers) {
                postCommand(down, up);
                posted = YES;
            }
        }
    }
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    if (!posted) {
        NSString *cleanupError = restoreClipboard(board, generation, snapshot);
        if (!error && !cleanupError && waitForModifiers) writeAfter = CFAbsoluteTimeGetCurrent() + 0.08;
        else finishWrite(cleanupError ?: error);
        return;
    }

    waitingForRelease = NO;
    pendingText = nil;
    pasteInFlight = YES;
    // The target may read asynchronously. A bounded wait gives it time without
    // interpreting a key event or pasteboard read as confirmation of an edit.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, pasteSettleTime), dispatch_get_main_queue(), ^{
        NSString *cleanupError = restoreClipboard(board, generation, snapshot);
        pasteInFlight = NO;
        finishWrite(cleanupError);
        @synchronized (releaseRequests) {
            if (inputClosed) exit(0);
        }
    });
}

static void insertWhenReleased(void) {
    if (!waitingForRelease) return;
    CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
    if (shortcutHeld()) {
        writeAfter = now + 0.08;
        notifyWriteWaiting(now);
        return;
    }
    if (now < writeAfter) return;
    pasteText();
}

static NSDictionary<NSString *, NSNumber *> *keys(void) {
    return @{
        @"A": @(kVK_ANSI_A), @"B": @(kVK_ANSI_B), @"C": @(kVK_ANSI_C), @"D": @(kVK_ANSI_D), @"E": @(kVK_ANSI_E),
        @"F": @(kVK_ANSI_F), @"G": @(kVK_ANSI_G), @"H": @(kVK_ANSI_H), @"I": @(kVK_ANSI_I), @"J": @(kVK_ANSI_J),
        @"K": @(kVK_ANSI_K), @"L": @(kVK_ANSI_L), @"M": @(kVK_ANSI_M), @"N": @(kVK_ANSI_N), @"O": @(kVK_ANSI_O),
        @"P": @(kVK_ANSI_P), @"Q": @(kVK_ANSI_Q), @"R": @(kVK_ANSI_R), @"S": @(kVK_ANSI_S), @"T": @(kVK_ANSI_T),
        @"U": @(kVK_ANSI_U), @"V": @(kVK_ANSI_V), @"W": @(kVK_ANSI_W), @"X": @(kVK_ANSI_X), @"Y": @(kVK_ANSI_Y),
        @"Z": @(kVK_ANSI_Z), @"0": @(kVK_ANSI_0), @"1": @(kVK_ANSI_1), @"2": @(kVK_ANSI_2), @"3": @(kVK_ANSI_3),
        @"4": @(kVK_ANSI_4), @"5": @(kVK_ANSI_5), @"6": @(kVK_ANSI_6), @"7": @(kVK_ANSI_7), @"8": @(kVK_ANSI_8),
        @"9": @(kVK_ANSI_9), @"F1": @(kVK_F1), @"F2": @(kVK_F2), @"F3": @(kVK_F3), @"F4": @(kVK_F4), @"F5": @(kVK_F5),
        @"F6": @(kVK_F6), @"F7": @(kVK_F7), @"F8": @(kVK_F8), @"F9": @(kVK_F9), @"F10": @(kVK_F10), @"F11": @(kVK_F11),
        @"F12": @(kVK_F12),
    };
}

static NSString *setShortcut(NSString *graph, NSString *value) {
    Shortcut *previous = shortcuts[graph];
    if ([value isEqual:previous.value]) return nil;
    NSArray<NSString *> *parts = [value componentsSeparatedByString:@"+"];
    NSNumber *key = keys()[parts.lastObject];
    NSDictionary *modifiers = @{@"Control": @(controlKey), @"Alt": @(optionKey), @"Shift": @(shiftKey), @"Super": @(cmdKey)};
    UInt32 mask = 0;
    for (NSUInteger i = 0; i + 1 < parts.count; i++) mask |= [modifiers[parts[i]] unsignedIntValue];

    EventHotKeyRef replacement = NULL;
    if (value.length && (!key || !mask ||
        RegisterEventHotKey(key.unsignedIntValue, mask, (EventHotKeyID){'matt', hotkeyID + 1},
                            GetApplicationEventTarget(), kEventHotKeyExclusive, &replacement) != noErr)) {
        return @"The shortcut is unavailable. Choose a different combination in Graph Library.";
    }
    if (previous.hotkey) UnregisterEventHotKey(previous.hotkey);
    [shortcuts removeObjectForKey:graph];
    if (replacement) {
        Shortcut *binding = [Shortcut new];
        binding.hotkey = replacement;
        binding.identifier = ++hotkeyID;
        binding.value = value;
        shortcuts[graph] = binding;
    }
    return nil;
}

static OSStatus shortcutEvent(EventHandlerCallRef call, EventRef event, void *context) {
    (void)call;
    (void)context;
    EventHotKeyID eventID;
    if (GetEventParameter(event, kEventParamDirectObject, typeEventHotKeyID, NULL,
                          sizeof(eventID), NULL, &eventID) != noErr || eventID.signature != 'matt') {
        return eventNotHandledErr;
    }
    for (Shortcut *binding in shortcuts.allValues) {
        if (binding.identifier != eventID.id) continue;
        if (GetEventKind(event) == kEventHotKeyPressed) {
            if (!binding.heldContext) binding.heldContext = binding.context ?: @0;
        } else if (binding.heldContext) {
            writeAfter = CFAbsoluteTimeGetCurrent() + 0.08;
            emitMessage(@{@"shortcut": binding.value, @"context": binding.heldContext});
            binding.heldContext = nil;
        }
        return noErr;
    }
    return eventNotHandledErr;
}

static void handle(NSDictionary *message) {
    NSString *action = message[@"action"];
    NSString *id = message[@"token"];
    NSNumber *request = message[@"request"];
    if ([action isEqualToString:@"set-shortcut"]) {
        respond(request, setShortcut(id ?: @"", message[@"text"]));
    } else if ([action isEqualToString:@"shortcut-context"]) {
        shortcuts[id ?: @""].context = message[@"text"];
        respond(request, nil);
    } else if ([action isEqualToString:@"observe-selection"]) {
        if ([selections objectForKey:id] || ![id isKindOfClass:NSString.class]) {
            respond(request, @"A selection observer is already active.");
        } else {
            NSString *error = permissionFailure();
            if (!error && !selectionMonitor) {
                selectionMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:
                    NSEventMaskLeftMouseDown | NSEventMaskLeftMouseDragged | NSEventMaskLeftMouseUp |
                    NSEventMaskKeyDown | NSEventMaskFlagsChanged
                    handler:^(NSEvent *event) { selectionEvent(event); }];
                if (!selectionMonitor) error = @"Could not monitor selection gestures.";
            }
            if (!error) selections[id] = @"";
            respond(request, error);
        }
    } else if ([action isEqualToString:@"stop-selection"]) {
        [selections removeObjectForKey:id];
        if (!selections.count) stopSelection();
        @synchronized (releaseRequests) {
            [selectionStops removeObject:id];
        }
        respond(request, nil);
    } else if ([action isEqualToString:@"authorize"]) {
        if ([authorized containsObject:id] || ![id isKindOfClass:NSString.class]) {
            respond(request, authorizationError);
            return;
        }
        if (!AXIsProcessTrusted()) {
            AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)@{(__bridge NSString *)kAXTrustedCheckOptionPrompt: @YES});
            respond(request, permissionError);
            return;
        }
        NSString *error = permissionFailure();
        if (!error) [authorized addObject:id];
        respond(request, error);
    } else if ([action isEqualToString:@"release"]) {
        [authorized removeObject:id];
        if ([id isEqual:token]) {
            token = nil;
            finishWrite(authorizationError);
        }
        if ([id isKindOfClass:NSString.class]) {
            @synchronized (releaseRequests) {
                [releaseRequests removeObject:id];
            }
        }
        respond(request, nil);
    } else if ([action isEqualToString:@"insert"] && [authorized containsObject:id] && !pendingRequest) {
        token = id;
        pendingRequest = request;
        pendingText = message[@"text"];
        waitingForRelease = YES;
        insertWhenReleased();
    } else {
        respond(request, authorizationError);
    }
}

static void readRequests(void (^receive)(NSDictionary *)) {
    authorized = [NSMutableSet set];
    selections = [NSMutableDictionary dictionary];
    shortcuts = [NSMutableDictionary dictionary];
    releaseRequests = [NSMutableSet set];
    selectionStops = [NSMutableSet set];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        char *line = NULL;
        size_t capacity = 0;
        ssize_t length;
        while ((length = getline(&line, &capacity, stdin)) >= 0) {
            @autoreleasepool {
                NSData *data = [NSData dataWithBytes:line length:(NSUInteger)length];
                NSDictionary *message = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
                if (![message isKindOfClass:NSDictionary.class]) continue;
                NSString *id = message[@"token"];
                BOOL stop = [message[@"action"] isEqual:@"stop-selection"];
                if ((stop || [message[@"action"] isEqual:@"release"]) && [id isKindOfClass:NSString.class]) {
                    @synchronized (releaseRequests) {
                        [(stop ? selectionStops : releaseRequests) addObject:id];
                    }
                }
                receive(message);
            }
        }
        free(line);
        @synchronized (releaseRequests) {
            inputClosed = YES;
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            stopSelection();
            if (!pasteInFlight) exit(0);
        });
    });
}

int main(void) {
    @autoreleasepool {
        signal(SIGPIPE, SIG_IGN);
        [NSApplication.sharedApplication setActivationPolicy:NSApplicationActivationPolicyProhibited];
        const EventTypeSpec events[] = {
            { kEventClassKeyboard, kEventHotKeyPressed }, { kEventClassKeyboard, kEventHotKeyReleased },
        };
        if (InstallApplicationEventHandler(shortcutEvent, 2, events, NULL, NULL) != noErr) return 1;
        dispatch_source_t poll = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
        dispatch_source_set_timer(poll, dispatch_time(DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC), 50 * NSEC_PER_MSEC, 5 * NSEC_PER_MSEC);
        dispatch_source_set_event_handler(poll, ^{
            if (authorized.count && !AXIsProcessTrusted()) {
                for (NSString *owner in authorized) emitMessage(@{@"failed": owner, @"error": permissionError});
                [authorized removeAllObjects];
                token = nil;
                finishWrite(permissionError);
            }
            insertWhenReleased();
            checkSelectionAccess();
        });
        dispatch_resume(poll);
        readRequests(^(NSDictionary *message) {
            dispatch_async(dispatch_get_main_queue(), ^{ handle(message); });
        });
        [NSApplication.sharedApplication run];
    }
    return 0;
}
