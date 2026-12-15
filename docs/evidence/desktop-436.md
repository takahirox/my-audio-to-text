# macOS Selected Text verification for #436

Checked on 2026-12-15 with macOS 27.2.1 arm64 and Node 26.12.1.

## Live application checks

**Blocked before selection capture.** All four apps were installed.
`AXIsProcessTrusted()` returned `false` in this test session. The production
`focused-text` helper built from this worktree also rejected
`observe-selection` with its Accessibility permission message. No external
selection was read and no system permissions were changed. These checks are
required before merge.

| Context | Live result | Controlled AX fixture result |
| --- | --- | --- |
| Google Chrome page | Blocked by Accessibility | Passed. A focused child returned empty text. Its web area resolved the opaque marker range. |
| Google Chrome text field | Blocked by Accessibility | Passed. The direct selection replaced the previous snapshot. |
| Safari page | Blocked by Accessibility | Passed for a simulated focused web area with a WebKit marker range. The remote WebContent process boundary remains unverified. |
| Terminal.app | Blocked by Accessibility | Passed for a simulated window containing a scroll area and focused text area. Both plain and attributed range reads preserved the text. An inactive text area was ignored. |
| TextEdit | Blocked by Accessibility | Passed for a simulated text area with direct selected text and an explicit clear. |

To repeat on a Mac with Accessibility granted to the desktop build, start
`Selected Text.text → Floating Display.text` in Live. Use the following
two lines in ordinary page text, a multiline Chrome field, a plain TextEdit
document and Terminal output with Secure Keyboard Entry off.

```text
English café 東京🙂
 next line
```

Select from the first E through the final e, excluding the trailing newline.
Check the exact output including the single leading space on line two. Clear
the selection between contexts so identical samples are separate changes.
For Terminal, also repeat with long scrollback. Check that a slow or
unsupported view leaves the last snapshot intact, then select different text
in a readable control and verify recovery in the same session.

## Automated checks

- The production helper compiled with the packaging flags including
  `-mmacosx-version-min=13.0 -Wall -Wextra -Werror`.
- `npm run test:desktop -- --test-name-pattern="macOS (reads AX selection|Selected Text|clipboard paste)"`
  reported 20 passes and zero failures. The AppKit fixture compiles the
  production helper, substitutes AX responses and a clock, and connects it
  through `FocusedTarget` and `DesktopSession`. It compares emitted strings
  exactly, including spaces, Unicode and newlines. A simulated 1.5-second
  marker lookup exceeded the one-second timeout and succeeded on the
  two-second retry. Repeated failures produced one warning per reason per
  session. Recovery cleared the warning even for unchanged text. Focus
  changes during a read discarded stale text. The selection checks posted
  zero keys and left the private pasteboard unchanged.
- `npm test` passed 972 tests with zero failures. One unrelated runtime
  archive check skipped because optional ASR assets were absent.

Required post-merge verification is **none**.
