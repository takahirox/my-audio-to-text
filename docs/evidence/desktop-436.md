# macOS Selected Text verification for #436

Checked on 2026-12-15 with macOS 27.2.1 arm64 and Node 26.12.1 after
integrating main at `c870066` (#439) into PR #438.

## Automated acceptance

The AppKit fixture runs the production selection code with controlled
Accessibility (AX) responses and a simulated clock. It sends the helper's
events through `FocusedTarget` and `DesktopSession` and checks both the
emitted strings and the retained value.

| Context | Controlled AX fixture result | Optional live result |
| --- | --- | --- |
| Google Chrome page | Passed. Web-area markers supplied the complete multiline selection when a focused child returned empty or partial text. | Unavailable without Accessibility access |
| Google Chrome text field | Passed. Field selections took precedence over the page and preserved Unicode, tabs, surrounding spaces and line breaks exactly. An empty field retained the preceding value. | Unavailable without Accessibility access |
| Safari page | Passed for a focused web area and a noneditable descendant with a selection on the enclosing web area. | Unavailable without Accessibility access. The remote WebContent process boundary remains unverified. |
| Terminal.app | Passed for a window containing a scroll area and focused text area. Plain and attributed ranges preserved the text. An inactive area was ignored. | Unavailable without Accessibility access, including long scrollback |
| TextEdit | Passed for direct and range reads. Clearing the selection kept the last value without an unsupported warning. | Unavailable without Accessibility access |

Earlier regression testing found five failures in the previous helper.
Four checks observed empty output in place of retained text. The fifth
observed a timeout warning after focus moved within the app. All passed
after the fix.

- The production `focused-text` helper compiled with the packaging flags,
  including `-O2 -mmacosx-version-min=13.0 -Wall -Wextra -Werror`.
- `npm run build:desktop` built and verified the signed macOS bundle.
  `npm run test:desktop` used the extracted archive and
  `DESKTOP_TEST_SHORTCUT=Control+Alt+Super+F10`. It reported 86 passes,
  zero failures and seven skips (X11 playback, real models, four opt-in
  editor tests and virtual microphone ASR). Concurrent observation, Paste
  cleanup and the packaged translation and dictation fixture passed.
- Two X11 selection tests passed in an arm64 Linux container under Xvfb
  during the earlier #435 integration. This macOS revision did not rerun them.
  GTK and Mousepad exercised clears, app switches and repeated selections.
  On both platforms, Cancel ended observation and a fresh session emitted
  the same text again while ignoring late events from the previous session.
- `npm test` passed all 983 tests, including `tests/selected-text.test.js`.
- `git diff --check` passed against the base commit.

The fixtures cover Chrome tree activation retries, empty marker fallbacks
and a simulated 1.5-second marker lookup that succeeded on the two-second
retry. Clears, field and app changes, protected content, secure input and
failed reads preserved the last nonempty text. Returning to identical text
produced no duplicate event. Different text resumed delivery.

A focus change during an empty marker read followed by an
`AXSelectedTextRange` timeout produced no warning. After recovery, a
timeout on the current field warned once despite repeated failures.
Successful reads cleared the warning even when the text was unchanged.

## Persistent AX timeout regressions

On the reviewed PR head `5ed4b89`, four simulated polls made no direct
selection reads in either of two fixtures. Safari's web marker lookup and
Chrome's tree activation each had a 2.5-second delay in their respective
fixtures. Both exceeded the one-second timeout and the two-second retry.

With the fixes, Safari returned exact direct and range text, discarded a
fallback after focus moved and skipped protected content. Chrome returned
the exact field text while activation kept failing. The fixture also charged
the simulated clock for both timeouts on a Chrome page. A poll without an
activation attempt left time to read the page and recheck focus. When the
provider recovered, complete markers took precedence again and Stop
balanced the one successful activation.

## Optional AX reads after integrating #439

Before the fix, four simulated polls with an `AXSelectedText` timeout
kept the previous value in Chrome fields, Terminal and TextEdit despite
a valid range. A timed-out `AXSelectedTextRange` on a noneditable child
also prevented all four marker reads in both Chrome and Safari. A
TextEdit clear returning `kAXErrorNoValue` used the unsupported warning.

The same cases now deliver exact Unicode, tabs, surrounding spaces and
line breaks once per changed selection. The page fixtures each made four
marker reads. Terminal recovered through a focused text area inside a
window and through an attributed range when the plain range lookup timed
out. Focus changes discarded the result. Protected and editable controls
blocked traversal to the page. A clear retained the last value, and a
subsequent unsupported control warned once for each observing graph.

## Web selection retries and clears

On PR head `6138806`, Chrome and Safari fixtures both retained the previous
text when a child range lookup timed out and the parent marker lookup took
1.5 seconds. The two-second child timeout on retry left too little of the
three-second poll for the marker lookup and focus check. Both fixtures now
deliver the complete selection on the first retry and discard it if focus
moves during the read.

In both fixtures, clearing a static text child's selection previously
triggered an unsupported warning when its web area exposed no selection
attributes. The clear now retains the previous text silently. Reselecting
the same text produces no duplicate event, and a subsequent unsupported
button warns once. A marker range that cannot be resolved to text still
triggers the warning when no other representation supplies text.

## Child selection after marker recovery

On 2026-12-16, the Chrome and Safari fixtures reproduced both failures on
PR head `ddec71f` with main at `c870066`. After delivering `more` during a
marker timeout, the helper kept treating it as the child of `two\nmore`.
When markers failed again, it replaced the full text with an unchanged
`two` or missed a change back to `more`. Without a prior child, a 300 ms
direct read or a range-only read also failed to identify the change.

All 48 new cases passed with the fix. Each started with a missing, empty
or timed-out sample, then allowed six successful 100 ms marker reads.
The helper verified the child and stopped probing it. Across 40 subsequent
marker timeouts, the unchanged child never replaced the full text and a
change to `more` appeared once within four polls. This also passed for an
attributed range with a persistent direct timeout and 700 ms focus checks.
Every measured poll stayed within three seconds.

The focused native suite passed all 173 checks and `npm test` passed all
983 tests. The production build and signature verification of the extracted
archive passed. With the same shortcut and skip categories listed above,
`npm run test:desktop` passed 234 tests with seven skips and no failures.
`git diff --check` passed against main. The extracted helper still reported
that Accessibility access was unavailable, so no live app checks ran.

## Slow child without an earlier marker timeout

On 2026-12-16, all 12 new Chrome and Safari fixture cases reproduced the
failure on PR head `4a69712` with main at `c870066`. Each started with
`more` and no page markers. The page then returned `two\nmore` in 100 ms
with a missing, empty or timed-out child. During six more successful page
reads, the child needed 1.5 seconds to return `two`. When markers timed
out, the helper either replaced the full selection with `two` or missed
the change back to `more`.

With the fix, the helper verified the slow child and stopped probing it.
Across 40 marker timeouts, the unchanged child never replaced the page.
The change to `more` appeared once within four polls. Every measured poll
stayed within three seconds. All 185 focused native checks and 983 Node
tests passed. The production build and signature verification of the
extracted app passed. Using the same shortcut and skip categories as above,
`npm run test:desktop` passed 246 tests with seven skips and no failures.
`git diff --check` passed against main. The packaged helper still reported
that Accessibility access was unavailable, so no live selections were tested.

## Slow focus checks and Chrome editable ranges

On 2026-12-16, the native fixtures reproduced 14 failures on PR head
`5a4bf33` with main at `c870066`. Raising both focus checks to 700 ms
reproduced the two incorrect outcomes above for all 12 Chrome and Safari
cases. In Chrome, both `AXTextField` and `AXTextArea` kept the previous
value for 40 polls despite an immediately readable range. The marker
lookup took 2.5 seconds and each focus check took 500 ms.

With the fix, repeat page reads verified the 1.5-second child and stopped
sampling it. During 40 subsequent marker timeouts, `two` never replaced
`two\nmore` and a change back to `more` appeared once within four polls.
Both Chrome controls delivered the exact range within four polls, including
combining marks, tabs, spaces and a newline. A focus change during the
range read discarded the result, and protected content produced no text.
All measured polls stayed within three seconds.

All 200 focused native checks and 983 Node tests passed. The production
build passed, and the extracted app passed strict signature verification.
The packaged helper reported that Accessibility access was unavailable,
so the per-app results remain fixture-only.

Both `npm run test:desktop` runs used the extracted archive and the same
shortcut and skip categories as above. Each reported 260 passes, seven
skips and one timeout. The first timed out in overlapping model downloads,
which passed in isolation. Closing the test app after Live Cancel also
stalled and required terminating that instance. Both checks passed on a
fresh extraction, where the Live model list test timed out instead.
All 225 applicable macOS tests passed on that run. A separate rerun of
`graph-parity.test.js` passed all 36 applicable tests, including both
previously timed-out cases. `git diff --check` passed against main.

## Slow child reads with fast focus checks

On 2026-12-16, Chrome and Safari fixtures reproduced 12 failures on
`f429dfe` with main at `c870066`. After delivering `more`, each fixture
read `two\nmore` with an initially missing, empty or timed-out child.
Six more page reads failed to associate `two` with the page. Each focus
check took 100 ms and the marker read took 800 ms. The fixed focus
reserve left 1.85 seconds for a 1.9-second child read.

With the fix, the helper verified the child and stopped sampling it.
Across 40 subsequent polls with 2.5-second marker delays, unchanged
`two` never replaced the full text. A change back to `more` appeared
once within four polls. The same outcomes held when a 200 ms final
focus check exceeded the time left after a direct read and the next
poll used a child range. A consistently slower final check with an
unavailable child produced no warning. All measured polls stayed
within three seconds.

All 99 checks in the page and child fixture and all 983 Node tests passed.
The production desktop build and strict signature verification of the
extracted app passed. With the same shortcut and skip categories as
above, `npm run test:desktop` on the extracted app reported 287 passes,
seven skips and no failures. `git diff --check` passed against main.
The packaged helper reported that Accessibility access was unavailable,
so no live app selections were tested.

## Slower initial focus lookup than final check

On 2026-12-16, all 12 added Chrome and Safari fixture cases failed on
the tree of PR head `95a0dce`. After `more`, the page delivered
`two\nmore` with a missing, empty or timed-out child. Six further page
reads left the fragment unverified. The initial lookup took 600 ms and
the marker read took 700 ms. Reserving another 600 ms for a 100 ms
focus check left only 1,100 ms for a 1,400 ms child read.

Using the measured final check cost let the helper verify `two` and
stop probing the child. With markers then delayed by 2.5 seconds,
`DesktopSession` retained the full selection for 40 polls when the
child stayed at `two`. A change back to `more` arrived once within
four polls. All 111 checks in the page and child fixture passed,
including the three-second poll bound.

All 983 Node tests passed. The production desktop build and strict
signature verification of the extracted app passed. With the same
shortcut and skip categories as above, the extracted app's desktop
suite reported 299 passes, seven skips and no failures. The macOS
test driver reported no Accessibility or keyboard access, so no live
app checks ran. `git diff --check` passed against main at `c870066`.

## Primary reads after a slow initial focus lookup

On 2026-12-16, four native fixtures reproduced the timeout on PR head
`3ab6c46`. Chrome and Safari web markers, a Chrome field's direct read
and a Terminal window's focused text area range all retained `previous`
for 40 polls. Each initial focus lookup took 800 ms. Reserving another
810 ms left only 1,390 ms for a 1,500 ms read. The final check took 100 ms.

With the fix, each fixture delivered `first\nsecond` on the first retry,
cleared its timeout warning and emitted no duplicate through poll 40.
The page and Terminal fixtures discarded a result after focus moved.
The Chrome field discarded a result when its final check slowed to 900 ms
and exceeded the remaining time. Every poll stayed within three seconds.

All 244 focused native checks and 983 Node tests passed. The production
desktop build and strict signature verification of the extracted app passed.
With the same shortcut and skip categories as above, `npm run test:desktop`
on the extracted app reported 304 passes, seven skips and no failures.
`git diff --check` passed against main at `c870066`.
The packaged helper reported no Accessibility access. Live selections in
Chrome pages and fields, Safari, Terminal and TextEdit remain unverified.

## Unresolved web markers

On 2026-12-16, the Chrome and Safari AX fixtures reproduced the regression
on `f007486`. With focus on the same static text, one unresolved marker
replaced `two\nmore` with `two` until the next poll. After the fix, both
fixtures retained the multiline value for all three polls and emitted it
once. When the child changed to `more`, both the events and the retained
snapshots followed `two\nmore`, `more`, then `two\nmore` on recovery.

The production build and strict signature check of the extracted app
passed. All 983 Node tests passed. Using the F10 shortcut above, the
packaged desktop suite passed 309 tests with the same seven skips.
`git diff --check` passed against `c870066`. The Accessibility preflight
returned false. Live Chrome pages and fields, Safari, Terminal and TextEdit
remain unverified.

## Optional live application checks

All four apps were installed. The production helper rejected
`observe-selection` with its Accessibility permission message. No live
selection was read and no permissions were changed. Live testing and
human confirmation are optional for #436.

To repeat on a Mac with Accessibility granted to the desktop build, start
`Selected Text.text → Floating Display.text` in **Run graphs**. Use the following
two lines in ordinary page text, a multiline Chrome field, a plain TextEdit
document and Terminal output with Secure Keyboard Entry off.

```text
English café 東京🙂
 next line
```

In each context, first select just the word “English” and wait for it to
appear. Then select from the first E through the final e, excluding the
trailing newline. Check the exact output including the single leading
space on line two. Clear the selection and switch to an empty field.
The two lines should remain visible until you select different text.
For Terminal, also repeat with long scrollback.

Required post-merge verification is **none**.
