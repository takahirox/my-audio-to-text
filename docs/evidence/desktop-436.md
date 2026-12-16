# macOS Selected Text verification for #436

Checked on 2026-12-16 with macOS 27.2.1 arm64 and Node 26.12.1 for
PR #438, including the changes through #439 at `c870066`.

## Bounded selection reads

Each poll uses the same read order. The helper checks the focused path for
protected content and stops at editable controls. It reads selected text or
a range from a control and prefers a complete web-area selection over a
fragment from a noneditable child. Only web areas use text markers.

Each Accessibility (AX) message gets up to two seconds, capped by the time
left in the three-second poll. That deadline includes Chrome activation,
discovery and the final focus check. If the helper cannot verify the result
in time, it skips it and polls again. A persistently slow provider may
never return usable text.

The [earlier validation record](https://github.com/takahirox/my-audio-to-text/blob/c6759f96a863c753e00383244e2bb774953e03bc/docs/evidence/desktop-436.md)
includes the failures that led to five read passes, measured focus costs
and retries across polls. The 108 descendant combinations and repeated
40-poll checks required eventual delivery under combinations of artificial
delays. The revised Issue permits missed reads under those conditions.
The remaining tests check the delivered values and safety boundaries
without scheduling retries around earlier timings.

## Controlled AX results

The native AppKit fixture runs the production helper with controlled AX
responses and a simulated clock. It sends events through `FocusedTarget`
and `DesktopSession` and checks emitted text and retained values.

| Context | Fixture result |
| --- | --- |
| Chrome page | Complete markers took precedence over a partial child. Successful tree activation was balanced on Stop. |
| Chrome text field | Direct and range selections preserved Unicode, tabs, spaces and line breaks. Editable controls blocked traversal to the page. |
| Safari page | Markers worked on the focused web area and on a parent of the focused item. |
| Terminal.app | Plain and attributed range reads worked on a focused text area inside a scroll area and window. Inactive areas and stale results were ignored. |
| TextEdit | Direct and range reads worked. A clear retained the last nonempty text without an unsupported warning. |

- In the slower initial focus case, a 600 ms initial lookup, 1,400 ms child
  read, 700 ms marker read and 100 ms recheck fit in one poll. When the
  marker later timed out, unchanged `two` did not replace `two\nmore`.
  A change back to `more` emitted once. Chrome and Safari also passed both
  cases when a marker could not be resolved. The helper compares the child
  seen alongside the page for the same focus and web area.
- A 1,500 ms Safari marker read succeeded after an 800 ms focus lookup.
  The final 900 ms check exceeded the remaining time. The fixture retained
  `previous`, showed one warning and delivered the next verified selection
  when the check took 100 ms. Both polls stayed within three seconds.
- Protected targets, secure input, foreign parents and focus changes
  produced no new text. Clears and app switches retained the last nonempty
  value (#435). Cancel stopped observation, and a fresh session could emit
  the same selection again.

## Validation

- All 31 focused native checks passed. `npm test` passed all 983 Node tests.
- `npm run build:desktop` built the macOS archive. The extracted app passed
  `codesign --verify --deep --strict`.
- `npm run test:desktop` used the extracted app with
  `DESKTOP_TEST_SHORTCUT=Control+Alt+Super+F10`. It reported 92 passes,
  zero failures and seven skips (X11 playback, real models, four opt-in
  native input tests and virtual microphone ASR). Concurrent selection
  observers, Paste cleanup and translation during dictation passed (#439).
- `git diff --check` passed against the reviewed tree and `c870066`.

## Optional live application checks

Live Chrome pages and fields, Safari, Terminal.app and TextEdit are
**unverified**. No live selections were tested and no permissions were
changed. The fixtures do not establish Safari's remote WebContent behavior
or Terminal behavior with long scrollback.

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
