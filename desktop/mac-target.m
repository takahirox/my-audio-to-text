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

static id attributeWithStatus(AXUIElementRef element, CFStringRef key, BOOL *queryFailed, AXError *readStatus) {
    if (!element || *queryFailed) return nil;
    CFTypeRef value = NULL;
    AXError status = AXUIElementCopyAttributeValue(element, key, &value);
    if (readStatus) *readStatus = status;
    if (status == kAXErrorSuccess) return CFBridgingRelease(value);
    *queryFailed = status != kAXErrorAttributeUnsupported && status != kAXErrorNoValue &&
        status != kAXErrorNotImplemented;
    return nil;
}

static id attribute(AXUIElementRef element, CFStringRef key, BOOL *queryFailed) {
    return attributeWithStatus(element, key, queryFailed, NULL);
}

static id elementAttribute(AXUIElementRef element, CFStringRef key, BOOL *queryFailed, AXError *status) {
    id value = attributeWithStatus(element, key, queryFailed, status);
    if (value && CFGetTypeID((__bridge CFTypeRef)value) != AXUIElementGetTypeID()) {
        *queryFailed = YES;
        return nil;
    }
    return value;
}

static BOOL allowsPaste(AXUIElementRef field, BOOL retained, BOOL *queryFailed) {
    id role = attribute(field, kAXRoleAttribute, queryFailed);
    id subrole = attribute(field, kAXSubroleAttribute, queryFailed);
    id editable = attribute(field, CFSTR("AXEditable"), queryFailed);
    BOOL allowed = ![attribute(field, kAXFocusedAttribute, queryFailed) isEqual:@NO] &&
        ![role isEqual:(__bridge NSString *)kAXSecureTextFieldSubrole] &&
        ![subrole isEqual:(__bridge NSString *)kAXSecureTextFieldSubrole] &&
        ![role isEqual:(__bridge NSString *)kAXMenuRole] &&
        ![role isEqual:(__bridge NSString *)kAXMenuBarRole] &&
        ![role isEqual:(__bridge NSString *)kAXMenuItemRole] &&
        ![role isEqual:(__bridge NSString *)kAXMenuBarItemRole] &&
        ![attribute(field, kAXEnabledAttribute, queryFailed) isEqual:@NO] &&
        ![attribute(field, CFSTR("AXReadOnly"), queryFailed) isEqual:@YES] &&
        ![attribute(field, CFSTR("AXProtectedContent"), queryFailed) isEqual:@YES] &&
        ![editable isEqual:@NO];
    if (!allowed || [editable isEqual:@YES]) return allowed;
    if ([role isEqual:(__bridge NSString *)kAXButtonRole] ||
        [role isEqual:(__bridge NSString *)kAXStaticTextRole] ||
        [role isEqual:@"AXLink"] ||
        [role isEqual:(__bridge NSString *)kAXCheckBoxRole] ||
        [role isEqual:(__bridge NSString *)kAXRadioButtonRole]) return NO;
    if (!field || *queryFailed) return !retained;
    // Selectable read-only text views can have both a text role and a selection.
    Boolean valueSettable = false;
    AXError status = AXUIElementIsAttributeSettable(field, kAXValueAttribute, &valueSettable);
    if (status == kAXErrorSuccess) {
        if (!valueSettable) return NO;
    } else if (retained && status != kAXErrorAttributeUnsupported && status != kAXErrorNoValue &&
               status != kAXErrorNotImplemented) {
        *queryFailed = YES;
        return NO;
    }
    // Ordinary native paste also works in apps with incomplete AX metadata.
    // Releasing buffered text needs a field with some evidence of text editing.
    if (!retained) return YES;
    return [role isEqual:(__bridge NSString *)kAXTextFieldRole] ||
        [role isEqual:(__bridge NSString *)kAXTextAreaRole] ||
        [role isEqual:(__bridge NSString *)kAXComboBoxRole] ||
        attribute(field, kAXSelectedTextRangeAttribute, queryFailed) != nil;
}

static NSString *token;
static EventHotKeyRef hotkey;
static UInt32 hotkeyID;
static NSString *shortcut;
static BOOL held;
static NSNumber *shortcutContext;
static NSNumber *heldContext;
static BOOL waitingForRelease;
static NSString *pendingText;
static NSNumber *pendingRequest;
static BOOL pendingRetained;
static BOOL pasteInFlight;
static CFAbsoluteTime writeAfter;
static CFAbsoluteTime nextWaitingNotice;
// The stdin reader publishes revocations while the main queue is in AX calls.
// Synchronize only this state so the reader never has to wait for an AX call.
static NSMutableSet<NSString *> *releaseRequests;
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

static void finishWriteWithOutcome(NSString *error, NSString *outcome) {
    // Cancellation revokes dispatch immediately. Keep the clipboard available
    // to an already posted Paste, and keep the queue blocked through cleanup.
    if (pasteInFlight) return;
    NSNumber *request = pendingRequest;
    pendingRequest = nil;
    pendingText = nil;
    waitingForRelease = NO;
    if (request && !error && outcome) emitMessage(@{@"request": request, @"outcome": outcome});
    else if (request) respond(request, error);
}

static void finishWrite(NSString *error) { finishWriteWithOutcome(error, nil); }

static pid_t foregroundPID(void) {
    return NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
}

static id focusedField(AXUIElementRef application, pid_t pid, BOOL *unverifiedOwner, BOOL *queryFailed, BOOL *missingField) {
    *unverifiedOwner = NO;
    if (missingField) *missingField = NO;
    AXError appStatus = kAXErrorAttributeUnsupported, systemStatus = kAXErrorAttributeUnsupported;
    id field = elementAttribute(application, kAXFocusedUIElementAttribute, queryFailed, &appStatus);
    if (field || *queryFailed) return field;

    AXUIElementRef system = AXUIElementCreateSystemWide();
    field = elementAttribute(system, kAXFocusedUIElementAttribute, queryFailed, &systemStatus);
    CFRelease(system);
    if (!field) {
        if (missingField) *missingField = appStatus == kAXErrorNoValue || systemStatus == kAXErrorNoValue;
        return nil;
    }
    pid_t owner = 0;
    if (AXUIElementGetPid((__bridge AXUIElementRef)field, &owner) != kAXErrorSuccess) {
        *queryFailed = YES;
        return nil;
    }
    *unverifiedOwner = owner != pid;
    return field;
}

static NSString *selectionToken;
static NSString *lastSelection;
static pid_t selectionPID;
static id selectionFocus;
static AXObserverRef selectionObserver;
static id selectionElement;
static CFAbsoluteTime nextSelectionRead;

static void selectionChanged(AXObserverRef observer, AXUIElementRef element, CFStringRef notification, void *data) {
    (void)observer; (void)element; (void)notification; (void)data;
    nextSelectionRead = 0;
}

static void watchSelection(id element, pid_t pid) {
    if (selectionElement == element || [selectionElement isEqual:element]) return;
    if (selectionObserver) {
        CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(selectionObserver), kCFRunLoopCommonModes);
        CFRelease(selectionObserver);
        selectionObserver = NULL;
    }
    selectionElement = element;
    if (element && AXObserverCreate(pid, selectionChanged, &selectionObserver) == kAXErrorSuccess) {
        AXObserverAddNotification(selectionObserver, (__bridge AXUIElementRef)element, kAXSelectedTextChangedNotification, NULL);
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(selectionObserver), kCFRunLoopCommonModes);
    }
}

static void stopSelection(void) {
    watchSelection(nil, 0);
    selectionToken = nil;
    lastSelection = nil;
    selectionPID = 0;
    selectionFocus = nil;
}

static NSString *readSelectedText(AXUIElementRef field, BOOL *queryFailed) {
    id role = attribute(field, kAXRoleAttribute, queryFailed);
    id subrole = attribute(field, kAXSubroleAttribute, queryFailed);
    if (*queryFailed || !role) return nil;
    if ([role isEqual:(__bridge NSString *)kAXSecureTextFieldSubrole] ||
        [subrole isEqual:(__bridge NSString *)kAXSecureTextFieldSubrole] ||
        [attribute(field, CFSTR("AXProtectedContent"), queryFailed) isEqual:@YES]) return @"";
    if (*queryFailed) return nil;
    CFTypeRef value = NULL;
    AXError status = AXUIElementCopyAttributeValue(field, kAXSelectedTextAttribute, &value);
    if (status == kAXErrorSuccess) {
        id text = CFBridgingRelease(value);
        if ([text isKindOfClass:NSString.class]) return text;
    }
    id rangeValue = attribute(field, kAXSelectedTextRangeAttribute, queryFailed);
    CFRange range;
    if (rangeValue && CFGetTypeID((__bridge CFTypeRef)rangeValue) == AXValueGetTypeID() &&
        AXValueGetValue((__bridge AXValueRef)rangeValue, kAXValueCFRangeType, &range)) {
        if (range.length == 0) return @"";
        if (range.location >= 0 && range.length > 0 &&
            AXUIElementCopyParameterizedAttributeValue(field, kAXStringForRangeParameterizedAttribute,
                (__bridge CFTypeRef)rangeValue, &value) == kAXErrorSuccess) {
            id text = CFBridgingRelease(value);
            if ([text isKindOfClass:NSString.class]) return text;
        }
        return nil;
    }
    *queryFailed |= status == kAXErrorCannotComplete || status == kAXErrorInvalidUIElement;
    return status == kAXErrorNoValue && !*queryFailed ? @"" : nil;
}

static void pollSelection(void) {
    if (!selectionToken || CFAbsoluteTimeGetCurrent() < nextSelectionRead) return;
    nextSelectionRead = CFAbsoluteTimeGetCurrent() + 0.35;
    if (!AXIsProcessTrusted()) {
        emitMessage(@{@"selection": selectionToken, @"error": permissionError});
        stopSelection();
        return;
    }
    pid_t pid = foregroundPID();
    // Live and Graph Actions can take focus without changing external selection.
    if (pid <= 0 || pid == getppid()) return;
    NSString *text = nil;
    id focus = nil;
    if (IsSecureEventInputEnabled()) {
        text = @"";
        watchSelection(nil, 0);
    } else {
        id application = CFBridgingRelease(AXUIElementCreateApplication(pid));
        BOOL unverifiedOwner, queryFailed = NO;
        id field = focusedField((__bridge AXUIElementRef)application, pid, &unverifiedOwner, &queryFailed, NULL);
        if (unverifiedOwner || queryFailed) return;
        id element = field;
        // Some read-only document views expose the selection on a container.
        for (unsigned depth = 0; element && depth < 4; depth++) {
            AXUIElementRef candidate = (__bridge AXUIElementRef)element;
            pid_t owner = 0;
            if (AXUIElementGetPid(candidate, &owner) != kAXErrorSuccess || owner != pid) break;
            if (depth == 0) focus = field;
            text = readSelectedText(candidate, &queryFailed);
            if (text || queryFailed) break;
            element = elementAttribute(candidate, kAXParentAttribute, &queryFailed, NULL);
        }
        if (pid != foregroundPID()) return;
        watchSelection(text ? element : field, pid);
        if (queryFailed) focus = nil;
    }
    BOOL appChanged = selectionPID && pid != selectionPID;
    BOOL focusChanged = focus && selectionFocus && ![focus isEqual:selectionFocus];
    // A non-text control can take focus as the external selection clears.
    if (!text && (appChanged || focusChanged)) text = @"";
    if (focus || appChanged) selectionFocus = focus;
    selectionPID = pid;
    if (text && ![lastSelection isEqualToString:text]) {
        lastSelection = text;
        emitMessage(@{@"selection": selectionToken, @"text": text});
    }
}

static pid_t pasteTarget(BOOL retained) {
    // A system-wide object sets the process default, including for newly
    // returned field objects. An application timeout only covers that object.
    AXUIElementRef system = AXUIElementCreateSystemWide();
    AXError timeoutStatus = AXUIElementSetMessagingTimeout(system, 0.25);
    CFRelease(system);
    if (timeoutStatus != kAXErrorSuccess) return 0;

    // Inspect only the current foreground app. Refresh once if it or the
    // focused element changes during the protection checks.
    for (unsigned attempt = 0; attempt < 2; attempt++) {
        pid_t pid = foregroundPID();
        if (pid <= 0) return 0;
        id application = CFBridgingRelease(AXUIElementCreateApplication(pid));
        BOOL queryFailed = NO;
        BOOL unverifiedOwner, latestUnverifiedOwner, missingField, latestMissingField;
        id field = focusedField((__bridge AXUIElementRef)application, pid, &unverifiedOwner, &queryFailed, &missingField);
        if (queryFailed) return 0;
        if (unverifiedOwner) continue;
        BOOL allowed = !missingField && allowsPaste((__bridge AXUIElementRef)field, retained, &queryFailed);
        if (queryFailed) return 0;
        id latest = focusedField((__bridge AXUIElementRef)application, pid, &latestUnverifiedOwner, &queryFailed, &latestMissingField);
        if (queryFailed) return 0;
        // Unsupported metadata still lets the foreground app handle Paste.
        if (!latestUnverifiedOwner &&
            foregroundPID() == pid && (field == latest || [field isEqual:latest])) return allowed && !latestMissingField ? pid : 0;
    }
    return 0;
}

static NSString *permissionFailure(void) {
    if (!AXIsProcessTrusted()) return permissionError;
    return CGPreflightPostEventAccess() ? nil : keyboardPermissionError;
}

static BOOL shortcutHeld(void) {
    // The synthetic Command+V is posted to the session. Wait on hardware
    // modifiers so flags from that Paste cannot hold up the next one.
    const CGEventFlags modifiers = kCGEventFlagMaskCommand | kCGEventFlagMaskShift |
        kCGEventFlagMaskAlternate | kCGEventFlagMaskControl;
    return held || (CGEventSourceFlagsState(kCGEventSourceStateHIDSystemState) & modifiers);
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

static BOOL pasteKey(CGKeyCode *key) {
    // Resolve V under Command in the active layout. The ANSI V position can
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
            length == 1 && (chars[0] == 'v' || chars[0] == 'V')) {
            *key = code;
            return YES;
        }
    }
    return NO;
}

static NSArray<NSPasteboardItem *> *snapshotClipboard(NSPasteboard *board) {
    NSMutableArray *snapshot = [NSMutableArray array];
    NSArray<NSPasteboardItem *> *items = board.pasteboardItems;
    if (!items) return nil;
    for (NSPasteboardItem *item in items) {
        NSPasteboardItem *copy = [NSPasteboardItem new];
        for (NSPasteboardType type in item.types) {
            NSData *data = [item dataForType:type];
            if (data) [copy setData:data forType:type];
        }
        // Some formats are promised by their source and can't be materialized.
        if (copy.types.count) [snapshot addObject:copy];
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

static void pasteText(void) {
    NSString *error = permissionFailure();
    if (error || IsSecureEventInputEnabled() || foregroundPID() <= 0 || (pendingRetained && !pasteTarget(YES))) {
        finishWriteWithOutcome(error, @"unavailable");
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
    NSArray<NSPasteboardItem *> *snapshot = snapshotClipboard(board);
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
    pid_t pid = !error && !releaseRequested() ? pasteTarget(pendingRetained) : 0;
    if (!error) error = permissionFailure();

    CGEventRef down = NULL, up = NULL;
    if (!error && pid > 0 && !IsSecureEventInputEnabled()) {
        // Staging and Accessibility calls can outlast a keyboard layout change.
        CGKeyCode key;
        if (pasteKey(&key)) {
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
                CGEventSetFlags(down, kCGEventFlagMaskCommand);
                CGEventSetFlags(up, kCGEventFlagMaskCommand);
                CGEventPost(kCGSessionEventTap, down);
                CGEventPost(kCGSessionEventTap, up);
                posted = YES;
            }
        }
    }
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    if (!posted) {
        NSString *cleanupError = restoreClipboard(board, generation, snapshot);
        if (!error && !cleanupError && waitForModifiers) writeAfter = CFAbsoluteTimeGetCurrent() + 0.08;
        else finishWriteWithOutcome(cleanupError ?: error, @"unavailable");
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

static NSString *setShortcut(NSString *value) {
    if ([value isEqual:shortcut]) return nil;
    NSArray<NSString *> *parts = [value componentsSeparatedByString:@"+"];
    NSNumber *key = keys()[parts.lastObject];
    NSDictionary *modifiers = @{@"Control": @(controlKey), @"Alt": @(optionKey), @"Shift": @(shiftKey), @"Super": @(cmdKey)};
    UInt32 mask = 0;
    for (NSUInteger i = 0; i + 1 < parts.count; i++) mask |= [modifiers[parts[i]] unsignedIntValue];

    EventHotKeyRef replacement = NULL;
    if (value.length && (!key || !mask ||
        RegisterEventHotKey(key.unsignedIntValue, mask, (EventHotKeyID){'matt', hotkeyID + 1},
                            GetApplicationEventTarget(), kEventHotKeyExclusive, &replacement) != noErr)) {
        return @"The shortcut is unavailable. Choose a different combination in Settings.";
    }
    if (hotkey) UnregisterEventHotKey(hotkey);
    hotkey = replacement;
    hotkeyID++;
    shortcut = value;
    held = NO;
    heldContext = nil;
    return nil;
}

static OSStatus shortcutEvent(EventHandlerCallRef call, EventRef event, void *context) {
    (void)call;
    (void)context;
    EventHotKeyID eventID;
    if (GetEventParameter(event, kEventParamDirectObject, typeEventHotKeyID, NULL,
                          sizeof(eventID), NULL, &eventID) != noErr || eventID.id != hotkeyID) {
        return eventNotHandledErr;
    }
    if (GetEventKind(event) == kEventHotKeyPressed) {
        if (!held) {
            held = YES;
            heldContext = shortcutContext;
        }
    } else if (held) {
        held = NO;
        writeAfter = CFAbsoluteTimeGetCurrent() + 0.08;
        emitMessage(@{@"shortcut": shortcut, @"context": heldContext ?: @0});
        heldContext = nil;
    }
    return noErr;
}

static void handle(NSDictionary *message) {
    NSString *action = message[@"action"];
    NSString *id = message[@"token"];
    NSNumber *request = message[@"request"];
    if ([action isEqualToString:@"set-shortcut"]) {
        respond(request, setShortcut(message[@"text"]));
    } else if ([action isEqualToString:@"shortcut-context"]) {
        shortcutContext = message[@"text"];
        respond(request, nil);
    } else if ([action isEqualToString:@"observe-selection"]) {
        if (selectionToken || ![id isKindOfClass:NSString.class]) {
            respond(request, @"A selection observer is already active.");
        } else if (!AXIsProcessTrusted()) {
            respond(request, permissionError);
        } else {
            AXUIElementRef system = AXUIElementCreateSystemWide();
            AXUIElementSetMessagingTimeout(system, 0.25);
            CFRelease(system);
            selectionToken = id;
            nextSelectionRead = 0;
            pollSelection();
            respond(request, nil);
        }
    } else if ([action isEqualToString:@"stop-selection"]) {
        if ([id isEqual:selectionToken]) stopSelection();
        respond(request, nil);
    } else if ([action isEqualToString:@"authorize"]) {
        if (token || pendingRequest || ![id isKindOfClass:NSString.class]) {
            respond(request, authorizationError);
            return;
        }
        if (!AXIsProcessTrusted()) {
            AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)@{(__bridge NSString *)kAXTrustedCheckOptionPrompt: @YES});
            respond(request, permissionError);
            return;
        }
        NSString *error = permissionFailure();
        if (!error) token = id;
        respond(request, error);
    } else if ([action isEqualToString:@"release"]) {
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
    } else if ([action isEqualToString:@"insert"] && [id isEqual:token] && !pendingRequest) {
        pendingRequest = request;
        pendingText = message[@"text"];
        pendingRetained = [message[@"retained"] isEqual:@YES];
        waitingForRelease = YES;
        insertWhenReleased();
    } else {
        respond(request, authorizationError);
    }
}

static void readRequests(void (^receive)(NSDictionary *)) {
    releaseRequests = [NSMutableSet set];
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
                if ([message[@"action"] isEqual:@"release"] && [id isKindOfClass:NSString.class]) {
                    @synchronized (releaseRequests) {
                        [releaseRequests addObject:id];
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
            if (token && !AXIsProcessTrusted()) {
                emitMessage(@{@"failed": token, @"error": permissionError});
                token = nil;
                finishWrite(permissionError);
            }
            insertWhenReleased();
            pollSelection();
        });
        dispatch_resume(poll);
        readRequests(^(NSDictionary *message) {
            dispatch_async(dispatch_get_main_queue(), ^{ handle(message); });
        });
        [NSApplication.sharedApplication run];
    }
    return 0;
}
