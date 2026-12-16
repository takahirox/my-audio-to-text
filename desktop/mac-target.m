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
    float messageTimeout;
    AXUIElementRef system;
    BOOL noValue;
} AXQuery;

// AX timeouts apply per message. Selection shares one deadline across the
// whole poll. Paste uses its own process default without a poll deadline.
static AXError axMessage(AXUIElementRef element, const AXQuery *query, AXError (^send)(void)) {
    if (!query->deadline) return send();
    CFTimeInterval remaining = query->deadline - CFAbsoluteTimeGetCurrent();
    if (remaining < 0.001) return kAXErrorCannotComplete;
    BOOL limit = remaining < query->messageTimeout;
    if (limit) {
        AXError status = AXUIElementSetMessagingTimeout(element, (float)remaining);
        if (status) return status;
    }
    AXError status = send();
    if (limit) {
        // Zero restores inheritance on an individual object, but resets the
        // process default on the system-wide object used for focus fallback.
        AXError restore = AXUIElementSetMessagingTimeout(element, element == query->system ? query->messageTimeout : 0);
        if (restore) return restore;
    }
    return status;
}

static id queryValue(AXUIElementRef element, CFStringRef key, id parameter, AXQuery *query) {
    if (!element || query->error) return nil;
    __block CFTypeRef value = NULL;
    AXError status = axMessage(element, query, ^{
        return parameter
            ? AXUIElementCopyParameterizedAttributeValue(element, key, (__bridge CFTypeRef)parameter, &value)
            : AXUIElementCopyAttributeValue(element, key, &value);
    });
    if (query->deadline && CFAbsoluteTimeGetCurrent() > query->deadline) status = kAXErrorCannotComplete;
    if (status == kAXErrorSuccess) return CFBridgingRelease(value);
    if (value) CFRelease(value);
    if (status == kAXErrorNoValue) query->noValue = YES;
    else if (status != kAXErrorAttributeUnsupported &&
        status != kAXErrorNotImplemented && !(parameter && status == kAXErrorParameterizedAttributeUnsupported))
        query->error = status;
    return nil;
}

static id attribute(AXUIElementRef element, CFStringRef key, AXQuery *query) {
    return queryValue(element, key, nil, query);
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

    AXUIElementRef system = query->system ?: AXUIElementCreateSystemWide();
    field = elementAttribute(system, kAXFocusedUIElementAttribute, query);
    if (!query->system) CFRelease(system);
    if (!field) return nil;
    pid_t owner = 0;
    if (AXUIElementGetPid((__bridge AXUIElementRef)field, &owner) != kAXErrorSuccess) {
        query->error = kAXErrorFailure;
        return nil;
    }
    *unverifiedOwner = owner != pid;
    return field;
}

// The AX observer is shared. Each execution retains its own value and warnings.
@interface SelectionSubscriber : NSObject
@property(copy) NSString *lastSelection;
@property(strong) NSMutableSet<NSString *> *warnings;
@property BOOL showingWarning;
@end
@implementation SelectionSubscriber
@end

typedef enum {
    DescendantNeedsDirect, DescendantNeedsRange, DescendantVerified
} DescendantSample;

// Keep the verified page text and its child separate from the next retry.
// This association survives observer timeouts and completed retry passes.
@interface WebSelection : NSObject
@property pid_t frontPID;
@property pid_t provider;
@property(strong) id focus;
@property(strong) id area;
@property(copy) NSString *descendant;
@property DescendantSample sample;
@property CFTimeInterval recheckCost;
@property(copy) NSString *completeText;
@property BOOL hasPageFallback;
@end
@implementation WebSelection
@end
static WebSelection *webSelection;
static NSMutableDictionary<NSString *, SelectionSubscriber *> *selections;
static NSMutableDictionary<NSNumber *, id> *chromeApplications;
static NSMutableSet<NSNumber *> *chromeActivationUnsupported;
static pid_t deferredActivationPID;
static pid_t slowSelectionPID;
typedef enum {
    SelectionInitial, SelectionFallbacks, SelectionFocusFirst, SelectionWebDirect, SelectionRange
} SelectionPass;
static id retryFocus;
static SelectionPass retryPass;
static id checkedFocus;
static CFTimeInterval lastRecheckCost;
static AXObserverRef selectionObserver;
static id selectionElement;
static CFAbsoluteTime nextSelectionRead;

static void selectionChanged(AXObserverRef observer, AXUIElementRef element, CFStringRef notification, void *data) {
    (void)observer; (void)element; (void)notification; (void)data;
    nextSelectionRead = 0;
}

static void watchSelection(id element, pid_t pid, const AXQuery *query) {
    if (selectionElement == element || [selectionElement isEqual:element]) return;
    if (selectionObserver) {
        CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(selectionObserver), kCFRunLoopCommonModes);
        CFRelease(selectionObserver);
        selectionObserver = NULL;
    }
    selectionElement = element;
    if (element && AXObserverCreate(pid, selectionChanged, &selectionObserver) == kAXErrorSuccess) {
        AXUIElementRef target = (__bridge AXUIElementRef)element;
        axMessage(target, query, ^{
            return AXObserverAddNotification(selectionObserver, target, kAXSelectedTextChangedNotification, NULL);
        });
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(selectionObserver), kCFRunLoopCommonModes);
    }
}

static void stopSelection(void) {
    watchSelection(nil, 0, NULL);
    [selections removeAllObjects];
    slowSelectionPID = 0;
    retryFocus = nil;
    checkedFocus = nil;
    webSelection = nil;
    deferredActivationPID = 0;
    for (id application in chromeApplications.allValues) {
        // Balance Chrome's reference-counted request, including on pipe closure.
        AXUIElementSetAttributeValue((__bridge AXUIElementRef)application,
            CFSTR("AXEnhancedUserInterface"), kCFBooleanFalse);
    }
    chromeApplications = nil;
    chromeActivationUnsupported = nil;
}

static void warnSelection(AXError error) {
    NSString *warning = error == kAXErrorCannotComplete
        ? @"Selected Text timed out or could not reach the app. Retrying."
        : error ? @"Selected Text could not read the focused item. Retrying."
                : @"The focused item does not expose Selected Text.";
    for (NSString *owner in selections) {
        SelectionSubscriber *subscriber = selections[owner];
        if ([subscriber.warnings containsObject:warning]) continue;
        [subscriber.warnings addObject:warning];
        subscriber.showingWarning = YES;
        emitMessage(@{@"selection": owner, @"warning": warning});
    }
}

static BOOL protectedElement(AXUIElementRef field, id role, AXQuery *query) {
    return [role isEqual:(__bridge NSString *)kAXSecureTextFieldSubrole] ||
        [attribute(field, kAXSubroleAttribute, query) isEqual:(__bridge NSString *)kAXSecureTextFieldSubrole] ||
        [attribute(field, CFSTR("AXProtectedContent"), query) isEqual:@YES];
}

// Leave room for a full retry where possible. Even on a tight budget,
// briefly check for a recovered marker or a fast direct selection.
static void limitProbe(AXQuery *query) {
    CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
    CFTimeInterval spare = query->deadline - now - query->messageTimeout;
    query->deadline = MIN(query->deadline, now + MIN(0.2, MAX(0.02, spare)));
}

static NSString *directSelection(AXUIElementRef field, AXQuery *query, BOOL reserveRange) {
    if (reserveRange) limitProbe(query);
    id text = attribute(field, kAXSelectedTextAttribute, query);
    return [text isKindOfClass:NSString.class] ? text : nil;
}

// If all representations fail, keep a timeout eligible for the longer retry.
static AXError selectionError(AXError first, AXError next) {
    return !first || next == kAXErrorCannotComplete ? next : first;
}

static NSString *readSelectedText(AXUIElementRef field, BOOL webArea, SelectionPass pass, AXQuery *query,
                                  BOOL *unresolvedRange, BOOL *webFallback) {
    // Optional representations share a deadline, but a failure in one must
    // not short-circuit another. Only nonempty text overrides a read error.
    BOOL reserveRange = pass == SelectionFallbacks || pass == SelectionRange;
    AXQuery directQuery = *query;
    NSString *direct = webArea ? nil : directSelection(field, &directQuery, reserveRange);
    if (direct.length) return direct;

    // Web areas prefer markers for selections spanning DOM nodes, but either
    // representation can be empty while the other still has selected text.
    AXQuery markerQuery = *query;
    // After a full marker retry, share one short probe across both marker calls.
    if (pass == SelectionWebDirect || pass == SelectionRange)
        limitProbe(&markerQuery);
    id markers = attribute(field, CFSTR("AXSelectedTextMarkerRange"), &markerQuery);
    NSString *markerText = nil;
    if (markers) {
        id text = queryValue(field, CFSTR("AXStringForTextMarkerRange"), markers, &markerQuery);
        if ([text isKindOfClass:NSString.class]) markerText = text;
        if (markerText.length) return markerText;
    }
    // Give complete markers the longer retry before accepting a conventional
    // selection. Both paths share the deadline for the final focus check.
    if (markerQuery.error == kAXErrorCannotComplete && pass == SelectionInitial) {
        query->error = markerQuery.error;
        return nil;
    }
    if (webArea) {
        *webFallback = YES;
        direct = directSelection(field, &directQuery, reserveRange);
    }
    if (direct.length) return direct;
    AXQuery rangeQuery = *query;
    id rangeValue = attribute(field, kAXSelectedTextRangeAttribute, &rangeQuery);
    CFRange range;
    BOOL emptyRange = NO;
    if (rangeValue && CFGetTypeID((__bridge CFTypeRef)rangeValue) == AXValueGetTypeID() &&
        AXValueGetValue((__bridge AXValueRef)rangeValue, kAXValueCFRangeType, &range) && range.location >= 0) {
        emptyRange = !range.length;
        if (range.length > 0) {
            AXQuery plainQuery = *query;
            id text = queryValue(field, kAXStringForRangeParameterizedAttribute, rangeValue, &plainQuery);
            if ([text isKindOfClass:NSString.class] && [text length]) return text;
            id styled = queryValue(field, kAXAttributedStringForRangeParameterizedAttribute, rangeValue, &rangeQuery);
            if ([styled isKindOfClass:NSAttributedString.class] && [styled length]) return [styled string];
            rangeQuery.error = selectionError(plainQuery.error, rangeQuery.error);
        }
    }
    // A direct-only provider may itself need the longer timeout.
    if (reserveRange && directQuery.error == kAXErrorCannotComplete) {
        directQuery = *query;
        direct = directSelection(field, &directQuery, NO);
        if (direct.length) return direct;
    }
    // An unresolved range or failed query is not evidence of a clear.
    query->error = selectionError(directQuery.error, selectionError(markerQuery.error, rangeQuery.error));
    if (query->error) return nil;
    if (emptyRange && (!markers || markerText)) return @"";
    if (rangeValue || (markers && !markerText)) {
        *unresolvedRange = YES;
        return nil;
    }
    if (!markers && (directQuery.noValue || markerQuery.noValue || rangeQuery.noValue)) return @"";
    return markers ? markerText : direct;
}

// Terminal can report a window or scroll area instead of its text view.
// Follow only containers and require the text view itself to have focus.
static id terminalTextArea(AXUIElementRef container, pid_t pid, unsigned depth, AXQuery *query) {
    id children = attribute(container, kAXChildrenAttribute, query);
    if (![children isKindOfClass:NSArray.class]) return nil;
    for (id child in children) {
        if (query->error || CFGetTypeID((__bridge CFTypeRef)child) != AXUIElementGetTypeID()) return nil;
        AXUIElementRef element = (__bridge AXUIElementRef)child;
        pid_t owner = 0;
        if (AXUIElementGetPid(element, &owner) != kAXErrorSuccess || owner != pid) continue;
        id role = attribute(element, kAXRoleAttribute, query);
        if ([role isEqual:@"AXTextArea"] && [attribute(element, kAXFocusedAttribute, query) isEqual:@YES]) return child;
        if (depth && ([role isEqual:@"AXScrollArea"] || [role isEqual:@"AXGroup"]) &&
            !protectedElement(element, role, query)) {
            id area = terminalTextArea(element, pid, depth - 1, query);
            if (area) return area;
        }
    }
    return nil;
}

static id selectionFocus(AXUIElementRef app, NSRunningApplication *front, AXQuery *query) {
    BOOL unverifiedOwner;
    id field = focusedField(app, front.processIdentifier, &unverifiedOwner, query);
    if (query->error || unverifiedOwner) return nil;
    if (!field && [front.bundleIdentifier isEqual:@"com.apple.Terminal"])
        return elementAttribute(app, kAXFocusedWindowAttribute, query);
    return field;
}

static NSString *selectionSnapshot(NSRunningApplication *front, AXQuery *query, BOOL *stale) {
    pid_t pid = front.processIdentifier;
    BOOL retry = slowSelectionPID == pid;
    AXError activationError = kAXErrorSuccess;
    id application = CFBridgingRelease(AXUIElementCreateApplication(pid));
    AXUIElementRef app = (__bridge AXUIElementRef)application;
    if (deferredActivationPID == pid) {
        // Reserve a full poll for reads. Another two-second activation attempt
        // could leave too little time for web markers and the focus recheck.
        deferredActivationPID = 0;
        activationError = kAXErrorCannotComplete;
    } else if ([front.bundleIdentifier isEqual:@"com.google.Chrome"] && !chromeApplications[@(pid)] &&
        ![chromeActivationUnsupported containsObject:@(pid)]) {
        // Chrome builds its web tree asynchronously. Repeated writes restart
        // its debounce timer. Only successful requests need balancing on Stop.
        AXError status = axMessage(app, query, ^{
            return AXUIElementSetAttributeValue(app, CFSTR("AXEnhancedUserInterface"), kCFBooleanTrue);
        });
        if (status == kAXErrorSuccess) {
            chromeApplications[@(pid)] = application;
        } else if (status == kAXErrorAttributeUnsupported || status == kAXErrorNotImplemented) {
            [chromeActivationUnsupported addObject:@(pid)];
        } else if (status == kAXErrorCannotComplete) {
            // Don't spend a web/range retry on the fraction of a poll left
            // after slow activation. Chrome may already expose the selection.
            if (retry) deferredActivationPID = pid;
            query->error = status;
            return nil;
        } else {
            activationError = status;
        }
    }
    AXQuery check = *query;
    CFAbsoluteTime focusStart = CFAbsoluteTimeGetCurrent();
    id field = selectionFocus(app, front, query);
    if (!field) {
        if (query->error != kAXErrorCannotComplete) webSelection = nil;
        if (!query->error) query->error = activationError;
        return nil;
    }
    // Even a timed-out read can finish with a fast focus check. On retry
    // that measurement can free time for the same field's text. The final
    // check still runs against the original poll deadline.
    CFTimeInterval focusCost = CFAbsoluteTimeGetCurrent() - focusStart;
    CFTimeInterval defaultReserve = MAX(0.25, focusCost + 0.01);
    query->deadline -= retry && [field isEqual:checkedFocus]
        ? MIN(defaultReserve, lastRecheckCost + 0.01) : defaultReserve;
    checkedFocus = nil;
    id element = field;
    BOOL sameFocus = retry && [field isEqual:retryFocus];
    SelectionPass pass = sameFocus ? retryPass : (retry ? SelectionFallbacks : SelectionInitial);
    if (!sameFocus) retryFocus = nil;
    if (![field isEqual:webSelection.focus]) webSelection = nil;
    BOOL webFirst = pass == SelectionFallbacks || pass == SelectionWebDirect || pass == SelectionRange;
    BOOL protected = NO;
    id terminalArea = nil;
    id webArea = nil, textField = nil;
    NSMutableArray *candidates = [NSMutableArray array];
    pid_t provider = pid;
    for (unsigned depth = 0; element && depth < 12; depth++) {
        AXUIElementRef candidate = (__bridge AXUIElementRef)element;
        pid_t owner = 0;
        if (AXUIElementGetPid(candidate, &owner) != kAXErrorSuccess) {
            [candidates removeAllObjects];
            break;
        }
        // Safari may directly identify a remote WebContent object as focus.
        // Never cross from that focused tree to another process via a parent.
        if (!depth && owner != pid && [front.bundleIdentifier isEqual:@"com.apple.Safari"] &&
            [[NSRunningApplication runningApplicationWithProcessIdentifier:owner].bundleIdentifier
                isEqual:@"com.apple.WebKit.WebContent"]) provider = owner;
        id role = owner == provider ? attribute(candidate, kAXRoleAttribute, query) : nil;
        if (!role) {
            [candidates removeAllObjects];
            break;
        }
        if (protectedElement(candidate, role, query)) {
            protected = YES;
            [candidates removeAllObjects];
            break;
        }
        if (query->error) break;
        if (!depth && [front.bundleIdentifier isEqual:@"com.apple.Terminal"] &&
            ([role isEqual:@"AXWindow"] || [role isEqual:@"AXScrollArea"] || [role isEqual:@"AXGroup"])) {
            terminalArea = terminalTextArea(candidate, pid, 3, query);
            if (query->error) break;
            if (terminalArea) {
                element = terminalArea;
                continue;
            }
        }
        // Validate the path before reading. On retry a two-second descendant
        // timeout could otherwise starve the complete web selection and focus
        // recheck. Keep descendants available if the web area has no text.
        if ([role isEqual:@"AXWebArea"]) webArea = element;
        if (webFirst && webArea) [candidates insertObject:element atIndex:0];
        else [candidates addObject:element];
        if (webArea || [role isEqual:@"AXWindow"] || [role isEqual:@"AXApplication"]) break;
        // An editable control owns its selection even when it cannot be read.
        if ([role isEqual:@"AXTextField"] || [role isEqual:@"AXTextArea"]) textField = element;
        if (textField || [attribute(candidate, CFSTR("AXEditable"), query) isEqual:@YES]) break;
        element = elementAttribute(candidate, kAXParentAttribute, query);
    }
    BOOL discoveryTimedOut = query->error == kAXErrorCannotComplete;
    if (provider != webSelection.provider || (!discoveryTimedOut && ![webArea isEqual:webSelection.area]))
        webSelection = nil;
    id textElement = nil;
    NSString *descendant = nil;
    NSString *text = protected ? @"" : nil;
    AXError readError = kAXErrorSuccess;
    BOOL unresolvedRange = NO, unresolvedWebRange = NO;
    BOOL webTimeout = NO, descendantTimeout = NO, webFallback = NO;
    for (id item in candidates) {
        if (query->error) break;
        if (text.length && item != webArea && item != textField) continue;
        AXQuery attempt = *query;
        attempt.noValue = NO;
        if (pass == SelectionFallbacks && item == webArea && candidates.count > 1) {
            // Save time for a fresh child without shortening the marker retry.
            CFTimeInterval spare = attempt.deadline - CFAbsoluteTimeGetCurrent() - attempt.messageTimeout;
            attempt.deadline -= MIN(0.5, MAX(0, spare));
        } else if (pass == SelectionFocusFirst && item == webArea && text.length) {
            // The final focus lookup can be slower than the first. Once this
            // turn has a child, only probe for a fast, preferred page result.
            limitProbe(&attempt);
        }
        BOOL *unresolved = item == webArea ? &unresolvedWebRange : &unresolvedRange;
        NSString *selection = readSelectedText((__bridge AXUIElementRef)item, item == webArea, pass,
                                               &attempt, unresolved, &webFallback);
        if (attempt.error == kAXErrorCannotComplete) {
            if (item == webArea) webTimeout = YES;
            else descendantTimeout = YES;
        }
        readError = selection.length || (item == webArea && text.length)
            ? kAXErrorSuccess : selectionError(readError, attempt.error);
        // Unsupported ancestors must not erase a confirmed empty selection.
        if (selection && (!text.length || selection.length)) {
            if (item != webArea) descendant = selection;
            text = selection;
            textElement = item;
        }
        if (item == webArea && selection.length) break;
    }
    BOOL complete = webArea && field != webArea && textElement == webArea && text.length;
    BOOL newPage = complete && ![text isEqualToString:webSelection.completeText];
    DescendantSample sample = newPage ? DescendantNeedsDirect : webSelection.sample;
    BOOL probeChild = complete && webFirst && sample != DescendantVerified;
    if (probeChild) {
        // Keep the first page delivery cheap. On subsequent reads give both
        // direct and range lookups a turn with the remaining text budget.
        // Optional failures must not invalidate the page or its focus check.
        AXQuery probe = *query;
        if (newPage) {
            descendant = directSelection((__bridge AXUIElementRef)field, &probe, YES);
        } else {
            // The initial lookup has already spent its share of this poll.
            // Reserve the last recheck's cost for a fresh check on this page,
            // with a minimum even when the previous check was instantaneous.
            probe.deadline = check.deadline - MAX(0.01, webSelection.recheckCost);
            BOOL reserveRange = sample == DescendantNeedsRange;
            SelectionPass childPass = reserveRange ? SelectionRange : SelectionFocusFirst;
            BOOL childUnresolved = NO, childFallback = NO;
            descendant = readSelectedText((__bridge AXUIElementRef)field, NO, childPass,
                                          &probe, &childUnresolved, &childFallback);
            sample = reserveRange ? DescendantNeedsDirect : DescendantNeedsRange;
        }
    }
    // A reported range without readable text contradicts a clear on another element.
    if ((unresolvedRange || unresolvedWebRange) && !text.length) text = nil;
    if (!query->error) query->error = readError;
    // A failed query short-circuits further AX calls. Recheck focus within
    // the same deadline before attributing either text or a warning to it.
    CFAbsoluteTime recheckStart = CFAbsoluteTimeGetCurrent();
    if (![field isEqual:selectionFocus(app, front, &check)] ||
        (terminalArea && ![attribute((__bridge AXUIElementRef)terminalArea,
                                     kAXFocusedAttribute, &check) isEqual:@YES]) ||
        pid != foregroundPID()) {
        if (!check.error) {
            *stale = YES;
            return nil;
        }
        // A timeout still consumes this turn. Never publish its unverified
        // result, but let a cheaper path leave more time for the next check.
        query->error = selectionError(query->error, check.error);
    } else {
        checkedFocus = field;
        lastRecheckCost = CFAbsoluteTimeGetCurrent() - recheckStart;
    }
    // No candidate was read. Keep this focus's pending pass for a fresh poll.
    if (discoveryTimedOut) return nil;
    if (!protected && !text.length && !query->error) query->error = activationError;
    // Give a previously successful conventional page read its dedicated turns
    // even if the last poll succeeded through markers.
    BOOL retryPage = webSelection.hasPageFallback;
    retryFocus = nil;
    if (probeChild && !newPage && check.error == kAXErrorCannotComplete) {
        // A slower recheck invalidates this poll, but the page read worked.
        // Retry that path with the normal focus reserve and the other child
        // lookup. Keep no sampled text.
        webSelection.sample = sample;
        webSelection.recheckCost = defaultReserve;
        retryFocus = field;
        retryPass = pass;
        return nil;
    }
    if (query->error == kAXErrorCannotComplete || webTimeout) {
        // Without a known page fallback, try the child early. Otherwise give it
        // a fresh turn only if the last page attempt left no verified text.
        if (field != webArea && (!text.length || check.error) &&
            ((pass == SelectionFallbacks && !retryPage) || (pass == SelectionRange && retryPage))) {
            retryFocus = field;
            retryPass = SelectionFocusFirst;
        } else if (webArea && (pass == SelectionFallbacks || (pass == SelectionFocusFirst && !retryPage))) {
            retryFocus = field;
            retryPass = SelectionWebDirect;
        } else if ((webArea && pass == SelectionWebDirect) || (!webArea && pass == SelectionFocusFirst)) {
            // A field has no enclosing page retry. After full marker and
            // direct attempts, limit both probes so its range gets a turn.
            retryFocus = field;
            retryPass = SelectionRange;
        }
    }
    if (query->error) return nil;
    if (webTimeout) slowSelectionPID = pid;
    if ((webTimeout || unresolvedWebRange) && text.length && webSelection.completeText) {
        // An unreadable page can leave only its unchanged child. Associate
        // the first verified fragment, then compare only that exact child
        // so a change to another part of the page can still be delivered.
        if (!webSelection.descendant && [webSelection.completeText containsString:text])
            webSelection.descendant = text;
        if ((retryPage && retryFocus) || [text isEqualToString:webSelection.descendant]) return @"";
    }
    if (webArea && field != webArea && text.length) {
        if (!webSelection) {
            webSelection = [WebSelection new];
            webSelection.frontPID = pid;
            webSelection.provider = provider;
            webSelection.focus = field;
            webSelection.area = webArea;
        }
        // Only a child read alongside this page verifies the association.
        // A fragment from a child-only poll can suppress a duplicate in the
        // meantime, but must not prevent sampling the newly readable page.
        if (!descendant.length) descendant = nil;
        if (complete) {
            webSelection.sample = descendant ? DescendantVerified : sample;
            webSelection.recheckCost = lastRecheckCost;
            // The page satisfied this poll, but its child may still need the
            // longer, page-first retry to verify the fragment on the next one.
            if (descendantTimeout && webSelection.sample != DescendantVerified) slowSelectionPID = pid;
        }
        if (newPage && !webSelection.completeText && !descendant && webSelection.descendant &&
            [text containsString:webSelection.descendant])
            descendant = webSelection.descendant;
        if (descendant || newPage) webSelection.descendant = descendant;
        webSelection.completeText = complete ? text : nil;
        webSelection.hasPageFallback = complete && (webFallback || retryPage);
    } else {
        webSelection = nil;
    }
    if (text) watchSelection(textElement, provider, &check);
    return text;
}

static void pollSelection(void) {
    if (!selections.count || pasteInFlight || CFAbsoluteTimeGetCurrent() < nextSelectionRead) return;
    nextSelectionRead = CFAbsoluteTimeGetCurrent() + 0.35;
    if (!AXIsProcessTrusted()) {
        for (NSString *owner in selections) emitMessage(@{@"selection": owner, @"error": permissionError});
        stopSelection();
        return;
    }
    NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
    pid_t pid = front.processIdentifier;
    if (pid != webSelection.frontPID) webSelection = nil;
    // Live and Graph Actions can take focus without changing external selection.
    if (pid <= 0 || pid == getppid()) return;
    NSString *text = nil;
    if (IsSecureEventInputEnabled()) {
        webSelection = nil;
        retryFocus = nil;
        checkedFocus = nil;
        watchSelection(nil, 0, NULL);
    } else {
        // Paste resets the process-wide timeout to 250 ms for its own checks.
        AXQuery query = { .deadline = CFAbsoluteTimeGetCurrent() + 3.0,
                          .messageTimeout = slowSelectionPID == pid ? 2.0 : 1.0,
                          .system = AXUIElementCreateSystemWide() };
        query.error = AXUIElementSetMessagingTimeout(query.system, query.messageTimeout);
        BOOL stale = NO;
        if (!query.error) text = selectionSnapshot(front, &query, &stale);
        CFRelease(query.system);
        if (stale || pid != foregroundPID() || IsSecureEventInputEnabled()) {
            webSelection = nil;
            checkedFocus = nil;
            return;
        }
        if (!text) {
            watchSelection(nil, 0, NULL);
            if (query.error == kAXErrorCannotComplete) slowSelectionPID = pid;
            if (query.error) nextSelectionRead = CFAbsoluteTimeGetCurrent() + 0.7;
            warnSelection(query.error);
            return;
        }
    }
    // Keep the last nonempty snapshot across clears and protected input.
    for (NSString *owner in selections) {
        SelectionSubscriber *subscriber = selections[owner];
        if (subscriber.showingWarning) {
            subscriber.showingWarning = NO;
            emitMessage(@{@"selection": owner, @"warning": @""});
        }
        if (!text.length || [subscriber.lastSelection isEqualToString:text]) continue;
        subscriber.lastSelection = text;
        emitMessage(@{@"selection": owner, @"text": text});
    }
}

static pid_t pasteTarget(void) {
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
    // The synthetic Command+V is posted to the session. Wait on hardware
    // modifiers so flags from that Paste cannot hold up the next one.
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
    pid_t pid = !error && !releaseRequested() ? pasteTarget() : 0;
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
        } else if (!AXIsProcessTrusted()) {
            respond(request, permissionError);
        } else {
            if (!selections.count) {
                chromeApplications = [NSMutableDictionary dictionary];
                chromeActivationUnsupported = [NSMutableSet set];
            }
            SelectionSubscriber *subscriber = [SelectionSubscriber new];
            subscriber.warnings = [NSMutableSet set];
            selections[id] = subscriber;
            nextSelectionRead = 0;
            pollSelection();
            respond(request, nil);
        }
    } else if ([action isEqualToString:@"stop-selection"]) {
        [selections removeObjectForKey:id];
        if (!selections.count) stopSelection();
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
