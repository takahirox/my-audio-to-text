# Desktop concurrency validation for #439

Both hosts built the app with `npm run build:desktop` and ran
`npm run test:desktop`. macOS used the signed local build in `dist/desktop`.
Linux used `DESKTOP_TEST_BINARY` to run the extracted release archive.

| Environment | Result |
| --- | --- |
| Node | `npm test` passed 979 tests. These include graph reservations during authorization and Stop, late inspection results, subscriber progress, permission failure, stale callbacks, Quit, migration and CLI/MCP revision checks. |
| Apple Silicon macOS | 56 passed, 7 skipped. Native registration and conflict checks used `DESKTOP_TEST_SHORTCUT=Control+Alt+Super+F10` because the default shortcut was unavailable in the earlier run. |
| Debian arm64, Docker, X11 and Xvfb | 41 passed, 2 skipped. Electron used the container sandbox settings in the [desktop guide](../desktop.md). Tests used real X11 grabs, XTest key events, AT-SPI, GTK, Mousepad and a PulseAudio monitor fixture. |
| Chrome MV3 | `npm run build:extension` verified 227 files. All 22 Playwright Chromium tests passed across `graph-actions`, `graph-concurrent`, `shared-tab-capture`, `subgraphs`, `model-cache`, `model-asset-voices` and `live-model-preparation`. |
| Source checks | `git diff --check` passed. The desktop file catalog and default Android catalog had matching source URLs and sizes for all 14 model and voice entries. |

The packaged tests held downloads open with controlled responses and used
small checksum-bearing files and simulated inference Workers. On both hosts,
a ready graph started, processed text and stopped during manual and
graph-initiated downloads. Tests covered independent Models controls, shared
transfers across graphs and voices, cancellation, corrupt data and retry.
They also held a cache lock during deletion to check conflicting and unrelated
starts, and checked that shared voice files stayed protected.

The first Linux run exposed a crash fixture that still paused the graph
renderer. The revised test holds a Web Lock and crashes the independent
cache renderer. Both hosts passed the retry checks and a separate test
that triggers the status timeout while a graph continues handling actions.
The packaged UI checks cover **Run graphs**, **Launch** without starting,
graph names in headings and window titles, and independent outputs.

The packaged translation and dictation test used synthetic input, simulated
shortcut releases and model Worker replies. It checked the same Floating
Display before and after dictation stopped, then selected new text and
verified the translation updated. Separate macOS and X11 tests exercised
production shortcut registration and cleanup. The macOS clipboard regressions
used a private pasteboard with controlled focus, key posting and timing.

The first extension run lacked the pinned Chromium executable. After a
worktree-local Playwright browser install, all seven suites passed. The
shared tab test exercised offscreen capture and toolbar authorization.
Extension production code was unchanged.

Optional physical microphone, real-model inference, and permission-dependent
cross-application TextEdit and Safari checks were not run. The X11 playback
test ran only on Linux. Android device tests were not run.
