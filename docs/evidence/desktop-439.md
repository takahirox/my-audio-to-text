# Desktop concurrency validation for #439

Both desktop packages were built with `npm run build:desktop` and tested
from extracted release archives. The desktop test command was
`npm run test:desktop` with `DESKTOP_TEST_BINARY` pointing to each executable.

| Environment | Result |
| --- | --- |
| Node | `npm test` passed 976 tests, including overlapping preparation, Stop, cancellation, injected permission failure, stale callbacks, Quit, migration, and CLI/MCP revision checks. |
| Apple Silicon macOS | 50 passed, 7 skipped. The default shortcut was unavailable on this host. The native registration and conflict checks passed with `DESKTOP_TEST_SHORTCUT=Control+Alt+Super+F10`. |
| Debian arm64, Docker, X11 and Xvfb | 34 passed, 2 skipped. Electron required the container sandbox settings in the [desktop guide](../desktop.md). Tests used real X11 grabs, XTest key events, AT-SPI, GTK, Mousepad and a PulseAudio monitor fixture. |
| Chrome MV3 | `npm run build:extension` verified 227 files. All 9 tests in `graph-actions`, `graph-concurrent`, `shared-tab-capture` and `subgraphs` passed with Playwright Chromium. |

The packaged translation and dictation test used synthetic input, simulated
shortcut releases and model Worker replies. It checked the same Floating
Display before and after dictation stopped, then selected new text and
verified the translation updated. Separate macOS and X11 tests exercised
production shortcut registration and cleanup. The macOS clipboard regressions
used a private pasteboard with controlled focus, key posting and timing.
The last two packaged regressions for concurrent model download cancellation
and per-graph audio clips were added after the Linux run and passed on macOS.

The Chrome concurrency fixture initially expected the Live page to own
tab capture. It now runs the capture source in the synthetic media fixture.
The separate shared tab test exercised actual offscreen capture and toolbar
authorization. Extension production code was unchanged.

Optional physical microphone, real-model inference, and permission-dependent
cross-application TextEdit and Safari checks were not run. No post-merge
verification is required.
