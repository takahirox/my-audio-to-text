# Desktop voice typing

My Audio to Text Desktop runs saved graphs locally from a resident menu-bar
or tray application. macOS on Apple Silicon is the primary v1 target. The
macOS app pastes into the active editor, browser field, or other editable text
control using the system clipboard and Command+V. The X11 app uses AT-SPI
editing. Compatibility depends on the focused field and the input it accepts.

For external graph editors and AI agents, see [CLI and MCP setup](graph-authoring.md#connect-the-desktop-app).
The local Graph Library socket is opt-in.

## Build and launch

Both builds use Node.js 22.12 or newer, npm, Python 3, and curl. The build pins
Electron and verifies the shared Workers, JS/WASM runtime files, and other
packaged assets against the repository checksums. The package includes
manifests and license notices. **Models → Prepare** downloads weights into
the desktop profile.

### Apple Silicon macOS

Install the Xcode Command Line Tools. In an Aqua session run:

```sh
npm ci --prefix desktop
npm exec --prefix desktop -- install-electron
npm run build:desktop
open 'dist/desktop/My Audio to Text.app'
```

The archive is `dist/my-audio-to-text-macos-arm64.tar.gz`. Extract it, keep
the `.app` bundle intact, and open it. The build ad-hoc signs its bundle for
local execution. It is a development package. Signing for distribution,
notarization and public installation are outside this issue.

### Debian X11

Use an X11 session with AT-SPI, an XEmbed tray, and either PulseAudio or
PipeWire with its PulseAudio service. This Debian example installs PulseAudio,
libpulse headers for the build, and the desktop runtime dependencies.

```sh
sudo apt-get install at-spi2-core dbus-x11 gir1.2-atspi-2.0 libgtk-3-0 \
  libgbm1 libnss3 libasound2 libpulse-dev pkg-config build-essential \
  pulseaudio python3-gi python3-xlib
npm ci --prefix desktop
npm exec --prefix desktop -- install-electron
npm run build:desktop
./dist/desktop/my-audio-to-text
```

On another Debian 12 machine with the runtime dependencies (including `libpulse0`), extract
`dist/my-audio-to-text-linux-arm64.tar.gz` and keep the companion runtime files
alongside the executable.

Use an EWMH-compatible X11 window manager such as Openbox. Install `trayer`
and run `trayer --edge top --align right` before launching the app. Disable
any StatusNotifierItem tray hosts or plugins in that session so Electron uses
its GTK/XEmbed fallback. [Electron Linux tray behavior](https://www.electronjs.org/docs/latest/api/tray#linux).

## Transcribe playback audio

1. Prepare the Japanese or English Moonshine model in **Models**. In Graph
   Editor connect **Playback Audio** `audio` to Moonshine `audio`. Connect
   Moonshine `final` → Text accumulator `append` → Display `input1`.
2. Open **Run graphs**, select the graph, and press **Start**. On macOS, allow
   **Screen & System Audio Recording** for My Audio to Text in System Settings
   → Privacy & Security. Older macOS versions call it **Screen Recording**. Reopen the app and start again if macOS requires it.
3. Play a video in your browser or media player. Playback stays audible. Read
   the transcript in the graph’s Display and press **Stop** to finish accepted audio or
   **Cancel** to discard pending work.

On Apple Silicon macOS 13 and later, ScreenCaptureKit uses the primary
display's session to capture playback. The app consumes only audio samples.
A graphical session and a display must be available. Protected or otherwise
restricted app audio can be silent. Meeting playback depends on the OS and app.
[Apple ScreenCaptureKit documentation](https://developer.apple.com/documentation/screencapturekit).

On Linux X11, Playback Audio uses the monitor of the default output when
Start is pressed. Route the player to that output. PulseAudio and
PipeWire's `pipewire-pulse` service both expose monitor sources through
libpulse. Restart the graph after changing the output. If the selected
monitor disappears, capture stops. Direct ALSA or JACK streams that bypass
the selected output are outside this capture path.

## Run several graphs and set shortcuts

In **Graph Library**, enter an optional global shortcut on each saved parent
graph and click **Save shortcut**. Use two or more distinct modifiers from
`Control`, `Alt`, `Shift`, and `Super`, followed by A–Z, 0–9, or F1–F12.
On macOS, Alt means Option and Super means Command. If another graph or the
OS owns the combination, the previous binding stays active. Choose another
combination or click **Remove shortcut** on the graph that owns it.

The shortcut acts on key release. It starts an idle graph, cancels preparation,
or stops a running graph. Presses during Stop or Cancel have no effect. Using
a shortcut leaves the management window in the background. Closing that window
keeps the tray and shortcuts available. **Quit** releases all shortcuts,
capture devices, and executions.

Choose **Launch** on a Graph Library entry to open its view without starting
it. The heading and window title show the graph name. You can also select
a graph in **Run graphs**. Click **Start** to run it. Choose an activity button to
inspect a different execution, use its Graph Actions, play or save its clips,
and stop or cancel it. The indicator names each active graph and marks
recording with a red dot. The tray also lists controls by graph name. Choose
**Launch** in the tray to open a graph's details. **Stop**
finishes accepted work for that graph. **Cancel** discards pending work.
Each Floating Display belongs to one graph execution and Node.

For example, assign `Control+Alt+T` to a graph connecting Selected Text to
TranslateGemma 4B and then Floating Display. Connect Text constants `en` and
`ja` to `source_lang` and `target_lang`. Start it, select English text, then
use the voice typing shortcut below to dictate in a different field. Stop
dictation with the same shortcut. The translation stays visible and updates
when you select different text. Press `Control+Alt+T` to stop translation.

Each saved ID runs once at a time. A new Start snapshots the saved graph and
its Subgraphs. Edits apply to the next run. Independent executions can
prepare and infer concurrently. Each loads its own Workers and model state,
so budget RAM and GPU memory for their combined requirements. The verified
file cache is shared. Device access, permissions and available memory can
limit which graphs run together. Every microphone graph listens to the
default device. If two graphs send the same speech to focused output, both
can insert it. The app serializes insertions across graphs and waits for
macOS clipboard cleanup before the next Paste.

### Upgrading an existing desktop library

The first launch keeps a copy of the original library as
`desktop-library.json.v1` beside the profile file and atomically replaces
the library with version 2. The old shortcut stays with the previously
selected graph. Selecting a different graph in **Run graphs** never moves a shortcut. New,
duplicated and imported graphs have no binding. Subgraph definitions cannot
own one. Stop a graph before deleting it. Deletion releases its shortcut.
Portable JSON, bundles and CLI/MCP graph edits keep desktop shortcuts separate.
If the library cannot be read, quit the app, preserve the damaged file, and
restore a known good copy to `desktop-library.json` before relaunching.

## Voice typing

1. Open **Models**, prepare Moonshine Small Streaming Japanese, and wait for
   **Ready**. Allow at least 300 MB of free disk space and 2 GB of available RAM.
2. Place the caret in the field you want to dictate into. On macOS, you can
   also select text to replace.
3. Press **Control+Option+Command+D** on macOS or **Ctrl+Alt+Shift+D** on X11.
   The indicator shows **Preparing** while the graph loads and **Recording**
   once microphone capture starts.
4. Speak Japanese. With the default graph, a Floating Display window shows the
   latest hypothesis and clears it when the recognizer completes the utterance.
   Each final result goes to the field focused when it is delivered. Switch
   fields, windows, or apps while recording. Press the shortcut again or click
   **Stop** on the indicator to finish
   and drain accepted output. **Cancel** beside the graph name in the tray
   discards work still pending.

The app uses the default system audio input. Grant microphone access through
the normal OS dialog after an intentional Start. See the
[macOS permissions](#packaged-app-permissions) for recovery on macOS. On X11,
enable assistive technology in the session and reopen the target application.

### Focused fields

Each nonempty TEXT chunk delivered to the focused output follows the current
focus. Recording and other graph branches continue when a destination is
unavailable.

On macOS, the helper waits for the shortcut and modifiers to be released,
stages the text on the system clipboard, and checks the current focus just
before sending Command+V. The helper stages Unicode, whitespace, line breaks,
and tabs as plain text. The current app handles Paste normally, including
selection replacement, formatting, truncation, or rejection. The helper
attempts Paste even when editors expose incomplete Accessibility metadata or
an Accessibility value that cannot be set. If there is no usable destination
or Secure Keyboard Entry is on, the app skips that delivery. The helper also
skips secure text fields and controls marked disabled, read-only, or
non-editable. The next chunk uses the focus at its own delivery. To keep a
transcript, connect the TEXT stream to a Text accumulator and Display in the graph.

The helper gives each Paste 250 ms to read the clipboard before attempting
to restore the previous clipboard and starting the next chunk. It preserves
clipboard items and formats it can read, including non-text data. Some
source-provided formats, such as unavailable promised data, may be lost.
If the helper cannot read the existing clipboard at all, it stops before
staging text.
Restoration checks the clipboard generation to preserve a newer copy. macOS
provides neither an atomic clipboard swap nor confirmation that a field
completed Paste. Posting Command+V consumes that chunk even if the app ignores
the shortcut or rejects the edit. Stop drains accepted deliveries. Cancel or
Quit discards pending deliveries and finishes clipboard cleanup for any Paste
already sent. An app that reads very late or during a concurrent copy
can receive different clipboard contents. Dictation stages text and restores
clipboard items for the current Mac only. It marks the temporary text as
transient. Clipboard history or clipboard managers can still record the
temporary text or restored items.

Switching focus as a Paste is sent can affect which field receives it.
Allow a chunk to appear before switching if it needs to land in a particular
field.

On X11, the helper resolves the current focused field for each chunk. The
control must expose AT-SPI `Text` and `EditableText` interfaces. Place a
caret in an editable span and clear any selection. AT-SPI inserts at the
caret offset and can apply the field's native constraints. While focus is
unavailable, protected, or unsupported, the indicator shows **Waiting for an
input field**. The session holds up to 128 chunks or 1,000,000 UTF-16 code units
in memory and reports if additional text cannot be retained. On return to a
usable field, the app sends pending chunks in order, even during a pause in
speech. Stop finishes capture and sends what it can. Choose the graph under
**Launch** in the tray and use **Review retained text** to
manually copy remaining text before restarting that graph. Cancel or Quit
discards pending chunks.
The helper consumes an edit with an uncertain result and reports it. A browser or
custom editor may expose text for reading without an editing interface. In
the Debian X11 fixture, Chromium 156 exposes its tested web fields that way.
The shortcut starts or stops on key release. The desktop app supports macOS
and Linux X11. Use **Run graphs** to [transcribe playback audio](#transcribe-playback-audio).

## Manual test on macOS

This procedure is optional. Build and launch the revision you want to try
using the [Apple Silicon build commands](#apple-silicon-macos).

### Packaged app permissions

- On intentional Start, accept the microphone prompt for **My Audio to
  Text**, or enable it under **System Settings → Privacy & Security →
  Microphone**.
- Under **Privacy & Security → Device Control and Data Access** on macOS
  27.2, enable **My Audio to Text** for focused-field access, selection
  gestures, and posting Command+C and Command+V. The setting is called
  **Accessibility** on older releases and again on macOS 27.3.
  Use **+** to select the actual built
  bundle if it is missing. If macOS identifies the native helper separately,
  add that executable using **Command+Shift+G** in the file picker. Its
  path inside the bundle is `Contents/MacOS/focused-text`. The app
  executable is `Contents/MacOS/my-audio-to-text`. [Apple's privacy settings update](https://developer.apple.com/news/?id=oqng0zjk).
- If macOS asks for clipboard access, allow it so the helper can save and
  restore the existing clipboard. [Apple's pasteboard access documentation](https://developer.apple.com/documentation/appkit/nspasteboard/accessbehavior-swift.enum/default).
- Quit from the app's menu and relaunch the same bundle after changing
  authorization. Repeat Start after any permission prompt. If the same
  denial persists after moving or rebuilding the ad-hoc-signed bundle,
  remove the stale entry and add the current bundle or helper again.

### Try an editor or browser field

1. Prepare **Moonshine Small Streaming Japanese** in **Models** and wait
   for **Ready**. Check the default voice typing graph's shortcut in
   **Graph Library**.
2. Copy a short sample so you can check clipboard restoration. Focus an
   ordinary text field in a native app such as TextEdit and place the caret
   or select text to replace.
3. Press **Control+Option+Command+D** and wait for **Recording**. Dictate
   a few short phrases with pauses, such as `こんにちは` and `ありがとう`.
   Check that successive chunks appear while you are still recording.
4. While still recording, move to a second field in the same app and dictate
   another phrase. Switch to a browser and try the ChatGPT and Twitter/X
   compose fields. Check that successive chunks appear in the fields focused
   at delivery and that the indicator stays on **Recording** throughout.
5. Press the shortcut again to Stop. When the session finishes, use Paste in
   a scratch field to confirm the original sample is still on the clipboard.
   In a separate run, choose **Cancel voice typing** to discard pending chunks.

## Graphs and models

**Focused application text output** uses the same node type and port schema
as the browser's focused output. It accepts TEXT from any supported producer,
including **Text** and **Text formatter**.
Each nonempty delivery is a separate insertion, including repeated values.
Empty strings leave the field as it is.

### Floating Display

New default dictation graphs connect the recognizer's `provisional` output to
**Floating Display** and its `final` output to **Focused application text output**.
To add the preview to an existing graph, add **Floating Display** in Graph Editor
and connect `provisional` to its `text` input. Keep the `final` connection to
the focused output.

Each connected **Floating Display** opens its own window on the first
nonempty TEXT delivery. Drag the top bar to move it or a window edge to
resize it. By default the window is 300 pixels wide and grows or shrinks
to fit the text. Scroll inside it when the text exceeds the available
screen height.

Connect **Number** or another NUMBER output to either optional input,
`width` or `height`, to set that dimension in pixels. For example, set
`width` to 480 and leave `height` disconnected for automatic wrapping and
height. Sizes are limited to the screen's work area. Manual resizing
persists across text updates. A new NUMBER delivery adjusts only its own
dimension.

Click **×** or send empty text to hide just that window. The graph,
other outputs and recording indicator keep running. The next nonempty text
delivery brings the window back, which can happen immediately during
continuous input. Stop and Cancel close all floating windows owned by
that execution.

To try two windows, connect **Selected Text** to one **Floating Display**
and a **Text** Node with a fixed string to another. Save the graph and start
it in **Run graphs**, then select text in another app. Move both windows by their
handles. Select different text to check that only the first window updates.
Clear the selection or switch to an app with no selection. Both windows
should keep showing their text until you press **Stop** to close them.

### Supported Nodes

| Category | Desktop Nodes |
| --- | --- |
| Sources and controls | Playback Audio, Microphone audio, Selected Text, Text, Number, Button |
| Speech recognition | Moonshine Small Streaming Japanese, Moonshine Medium Streaming English |
| Translation | TranslateGemma 4B, experimental PLaMo 3 Translate 2B |
| AI text and conditions | LFM2.5 1.2B JP, Qwen3.5 2B, IfCondition (XtremeDistil) |
| Speech synthesis | Supertonic 3, Kokoro 82M, Qwen3-TTS Streaming, CosyVoice3 Streaming |
| Text processors | Text formatter, Text accumulator, Text sliding window, Text window, Hold, Keyed text pair, Keyed text coalesce, Keyed paired text accumulator |
| Outputs | Display, Floating Display, Focused application text output, Speaker, Audio player / WAV |

Use **Graph Library** to create, duplicate, edit, and import or export graphs.
Desktop uses the shared graph JSON, typed ports, settings, and validation.
Import compatible extension graphs directly. For a parent with dependencies,
use **Export JSON** and import the resulting Subgraph bundle from Graph Library.
Select connected processing Nodes and choose **Create Subgraph** to make a
reusable definition. Keep audio capture Nodes and output destinations in the parent graph.
Nested Subgraphs are outside the shared format. Existing version 15 graphs
with `ChromeTabAudio` open as Playback Audio. Focused text output uses the
current native caret on desktop.

To run a graph, connect a Display, Floating Display, Speaker,
Audio player / WAV, or Focused Application Text Output. Button Nodes with executable paths appear under **Graph
Actions** by default. Choose **Floating** in a Button's presentation setting
to show it under the graph name in the always-on-top status panel while running.
Drag the top handle to move the panel. It accepts clicks without taking focus
from the foreground app. Several Buttons and graphs can share the panel.
Stop or Cancel removes the controls for that execution.

Each accepted Button click triggers a connected Hold to emit its stored
`TEXT`. Display renders text, keyed pairs, and keyed history snapshots
in their configured tabs. Speaker plays clips and streaming audio. Audio player
/ WAV retains generated clips for replay and saving. For focused output, use a
shortcut or the tray to keep the intended field focused at Start. You can
also start from **Run graphs** and switch focus before the first delivery.

### Process selected text

Add **Selected Text** from **Sources / inputs**. It has no inputs or settings.
On macOS and X11, it reads the selection in the foreground app and emits
`text: TEXT` only when the selection is nonempty and differs from the last
value. It preserves Unicode, spaces, and line breaks.

Clearing the selection, moving focus to a control without a selection, or
switching to an app with no selection leaves the last value in place. You
can keep reading a translation in **Floating Display** while working in
another app. Selecting different text replaces the value. **Stop** and
**Cancel** end the session and close its floating windows.

- Automatic translation — `Selected Text.text → TranslateGemma.text → Floating Display.text`.
  To translate English into Japanese, connect two **Text** Nodes with
  values `en` and `ja` to `source_lang` and `target_lang`, respectively.
- On-demand processing — connect `Selected Text.text → Hold.input` and
  `Button.trigger → Hold.trigger`, then connect
  `Hold.value → Text Processing.input1` and `Text Processing.result → Display.input1`.
  Each accepted click in **Run graphs → Graph Actions** or on a floating Button processes the latest selection,
  including when it matches the previous click. Select text before pressing
  the Button because Text Processing requires a nonempty input.

Prepare the processor's model as usual. Start the graph in **Run graphs**,
from the tray, or with its assigned shortcut. Then select text in another
app. Start requires neither microphone access nor a focused output Node.
Use **Stop** to finish and drain accepted work, or **Cancel** to discard
pending work.

On macOS, grant [Accessibility and clipboard access](#packaged-app-permissions).
After Start, drag across text and release, double-click a word, or select
with Shift and the arrow keys and release Shift. The helper sends one
**Command+C** to the foreground app for all listening graphs. You don't need
to press Copy. An existing selection at Start needs to be selected again.
Ordinary single clicks and idle time never trigger Copy.

The app can copy from read-only views even when Accessibility exposes no
selection. The helper checks for secure input, protected content and focus
changes. It skips gestures while a focused-output Paste is in progress.
Other gestures can be missed, and a drag or double-click can trigger the
app's Copy action even if you didn't select text. If Copy fails, produces
no new clipboard generation or returns no text, the previous value stays
in place.

**Clipboard privacy and limits.** Before Copy, the helper saves the current
clipboard items in memory, including readable non-text formats. It skips
the attempt if it can't save them. It waits up to about 150 ms for new text,
then restores the saved items on this Mac unless it observes another write.
This is a best effort. Clipboard history and other apps can see the
temporary copy. Unsupported formats may prevent restoration. A delayed
Copy can arrive after the wait and replace the clipboard. macOS offers no
atomic swap, so a concurrent external write can be indistinguishable from
the requested Copy or race with restoration.

On X11, enable AT-SPI accessibility in the desktop session. The helper
reads exposed selections directly without using the clipboard or sending
a shortcut. On macOS and X11, floating Buttons and Graph Actions use the
last selection from an external app.

### Models and hardware

Choose a model and, where applicable, a voice in **Models**. Each entry lists
download size, requirements, and license or source notices. The editor and
**Run graphs** link directly to graph requirements. Start verifies files for the
executable graph, downloads missing ones with progress and cancellation,
and initializes its Workers before requesting microphone access or running
sources. Prepared files are reverified and reused offline.

You can start a ready graph while other graphs or **Models** download files.
Select another model and click **Prepare** to prepare it independently.
Switch back to see its progress, **Cancel download**, or **Retry** after a
failure. Graphs and manual requests share a transfer for the same file.
Canceling a request leaves the transfer running for anyone still waiting.
A failed download affects only graphs that need that file. Retry reuses
files already verified in the cache.

**Delete** is available for unused files while other graphs run. The app
reserves a graph's files from Start through teardown, including dependencies
in Subgraphs and weights shared by different voices. If Delete is unavailable,
check the message in **Models** for the graph or operation using those files.
During deletion, wait for it to finish before starting a graph that needs
any of those files. Other graphs can start immediately.

- **CPU/WASM** runs both Moonshine recognizers, IfCondition, Supertonic 3, and
  Kokoro. Kokoro's Japanese `jf_alpha` voice also requires the OpenJTalk
  frontend voice listed in Models. PLaMo uses CPU/WASM and requires
  WebAssembly JSPI in Electron. Allow about 5 GB of free storage and 6 GB of
  available RAM for PLaMo.
- **Worker WebGPU** runs TranslateGemma, LFM2.5, Qwen3.5, Qwen3-TTS, and
  CosyVoice3. LFM2.5 and Qwen3.5 also require `shader-f16`. Models can need
  several GB of free RAM/GPU memory per Node. The graph view reports the specific
  capability or initialization error if the machine cannot load a model.
  WebGPU availability depends on the GPU, driver, and OS. Linux X11 can run
  the same graphs where its Chromium Worker exposes the required features.

See the [verified asset lifecycle](model-assets.md) for integrity and cache
details and [Moonshine pins and notices](optional-asr-nodes.md) for ASR.

### Example graphs

Add the listed Nodes in Graph Editor, wire their named ports, and choose the
saved graph in **Run graphs**.

- **Translation**. For Japanese to English, connect a Japanese `Text.value`
  to `TranslateGemma4B.text`, then connect the translation's `text` output
  to `Display.input1`. For PLaMo use the equivalent ports. Wire a second Text
  Node holding `en` to `target_lang` to always request English.
- **Text processing**. Connect `Text.value → TextProcessingLfm2.input1` and
  `TextProcessingLfm2.result → Display.input1`. Set the system prompt to
  “Summarize Input 1 in one English sentence.” Qwen3.5 uses the same ports.
- **Speech synthesis**. Set Kokoro's voice to `af_heart` for English. Connect
  `Text.value → Kokoro.text` and `Kokoro.audio → AudioOutput.audio` for
  replay or WAV export. For automatic playback connect `audio` to
  `SpeakerOutput.audio`. For Qwen3-TTS or CosyVoice3 connect the `stream`
  output to `SpeakerOutput.audio`.

## Host boundaries

Electron provides the Web Audio, Worker and WASM APIs used by the existing
processing code, with a sandbox for each renderer. The macOS helper uses
Apple's Carbon, Accessibility and AppKit frameworks. The Linux helper uses
the distribution's AT-SPI and X11 bindings.

The main process owns the tray, global shortcuts, permission policy, saved
graph snapshots, and session authorization for focused output. At delivery
the X11 helper matches the active window to its process and focused AT-SPI
object, checks the caret, and uses the object's
[EditableText insertion method](https://gnome.pages.gitlab.gnome.org/at-spi2-core/libatspi/method.EditableText.insert_text.html).
Both platform helpers use private process pipes. They send text and leave
submission to the user.

Each live execution has a sandboxed hidden renderer that owns its capture,
Pipeline, inference Workers, and Speaker playback. The management and indicator use
their own narrowly scoped bridges. Only the runtime can request microphone
access during an intentional Start. Packaged resources load through a local
Electron protocol. Cache operations run in separate sandboxed
renderers. The main process authorizes each transfer for a single pinned
file and its requesting renderer. Speech and text are processed locally.

The Electron profile holds `desktop-library.json`, graph editor draft
recovery state, and the verified model cache. The profile lives in
`~/Library/Application Support/My Audio to Text/` on macOS and
`${XDG_CONFIG_HOME:-~/.config}/My Audio to Text/` on X11. The Chrome extension
and Web Playground have their own storage, model caches, runtimes, and
lifecycle. Each application can launch and run independently.

## Automated checks

Install the repository test dependencies with `npm ci` and run `npm test`.
Build the target package before running its desktop tests.

On macOS, use a graphical test session and the extracted executable:

```sh
mkdir -p dist/verify-macos
tar -xzf dist/my-audio-to-text-macos-arm64.tar.gz -C dist/verify-macos
export DESKTOP_TEST_BINARY="$PWD/dist/verify-macos/My Audio to Text.app/Contents/MacOS/my-audio-to-text"
npm run test:desktop
DESKTOP_REAL_ASR=1 npm run test:desktop
```

The packaged concurrency fixtures run two graphs with identical Node IDs,
exercise independent Graph Actions, displays and shortcuts, and keep a
Selected Text translation visible across a dictation session. They use
synthetic microphone input, selection events and model Worker replies.
Separate helper tests cover overlapping native authorization and selection,
including cancellation while another Paste is in flight. See the
[concurrency validation record](evidence/desktop-439.md) for the tested hosts
and fixture limits.

The basic macOS check exercises the packaged management and graph renderers,
native shortcut conflicts, residency after closing the window, and shortcut
release at Quit. The suite also relaunches the package to verify Auto Save
draft recovery. A controlled AppKit editor uses its native pasteboard
reader with a private pasteboard and simulated delayed consumption. The tests
exercise ordered provisional and final chunks during recording, multi-item
clipboard preservation, intervening copies, held modifiers, protection, focus
changes, Paste with incomplete Accessibility metadata, skipping unavailable
destinations without replay, Stop, and cancellation without external
keyboard-event authorization.
The real-model smoke routes the licensed fixture through BlackHole 2ch and
the app's microphone input. It temporarily selects BlackHole as the default
input and restores the prior device.

The packaged graph suite also exercises Subgraph extraction, Graph Actions,
keyed display history, construction and startup boundaries for every AI
Worker, and download cancellation, retry, and integrity checks. On a WebGPU
machine the opt-in graph smoke uses real IfCondition, LFM2.5, and Kokoro
weights, blocks the network during inference, and verifies WAV export.

```sh
DESKTOP_REAL_GRAPH_MODELS=1 npm run test:desktop
```

Use `DESKTOP_GRAPH_TEST_PROFILE` with a disposable test profile to reuse
verified model files across graph smoke runs. If another desktop instance
owns the default shortcut, run the macOS suite with a free
`DESKTOP_TEST_SHORTCUT`, such as `Control+Alt+Super+F10`.

### Issue #441 validation

On Apple Silicon macOS 27.2.1, the desktop build and extracted app signature
check passed. All 983 Node tests passed. The desktop suite passed 62 tests
and skipped seven platform-specific or opt-in cases. Two shortcut tests
couldn't register the default shortcut. Both passed on rerun with
`DESKTOP_TEST_SHORTCUT=Control+Alt+Super+F10`.

The [native fixture](../tests/desktop/macos-dispatch-fixture.m) simulated
gestures, focus and key delivery with no Accessibility selection data.
It used a private AppKit pasteboard. The [host tests](../tests/desktop/macos.test.js)
verified one Copy across two subscribers, repeated and failed reads, idle
and protected input, Stop and Cancel, restoration of text, HTML and binary
data, preservation of a newer copy and coordination with Paste. Live Copy
in Chrome, Terminal, Safari and TextEdit was not tested.

### Issue #417 validation

| Environment | Checks and results |
| --- | --- |
| Apple Silicon macOS 27.2.1, Electron 45.4.1 | Built, verified the ad-hoc signature, extracted, and launched the weight-free package. The desktop suite and opt-in real graph smoke passed. IfCondition ran on CPU/WASM and LFM2.5 ran on WebGPU with `shader-f16` in the same offline graph. Kokoro produced real offline audio, loaded it in the player, recovered Speaker playback after a test device failure, and saved a 24 kHz WAV. |
| Debian 12 arm64, X11 in Docker | Built and tested the extracted Linux archive. With `DESKTOP_REAL_ASR=1`, the suite passed and Japanese Moonshine recognized the PulseAudio fixture offline and inserted TEXT at the Mousepad caret. |
| Shared code and Chrome MV3 | `npm test` passed 947 tests. `npm run build:extension` verified 223 weight-free files. The focused MV3 graph, Subgraph, model/cache, and audio suites passed 47 tests. Chromium Playground TTS and PLaMo fixtures passed 25 tests. |

The packaged boundary checks covered construction, pinned requirements, and
Worker startup for all 11 AI Nodes on both desktop targets. Real desktop
inference was exercised for IfCondition, LFM2.5, Kokoro (English), and Moonshine
Small Japanese. The other seven AI Nodes had packaged boundary checks and
shared regression coverage. The macOS native cross-application and virtual
microphone options, Linux GPU inference, and the heavyweight MV3 streaming
decoder smokes were skipped.

### Optional native Swift driver

The optional native suite uses the packaged app permissions described above
and a separate Swift driver. The driver sends the shortcut and uses
Accessibility to observe TextEdit and exercise the menu. The tests open
a separate instance of Safari from `/Applications`. Use a test account with
Safari extensions disabled. A local page checks Unicode insertion in order at
the current caret, normal length limits, password-field refusal, unchanged
read-only values, and zero form submissions.

Build the driver at a stable path, then run its permission preflight.

```sh
mkdir -p dist
export DESKTOP_MACOS_TEST_DRIVER="$PWD/dist/desktop-macos-test-driver"
xcrun swiftc -O tests/desktop/macos-fixture.swift -o "$DESKTOP_MACOS_TEST_DRIVER"
"$DESKTOP_MACOS_TEST_DRIVER" permissions
DESKTOP_MACOS_EDITOR=1 npm run test:desktop
```

In an authorized Aqua session, use **+** and **Command+Shift+G** to select
`dist/desktop-macos-test-driver` under **Device Control and Data Access**
(**Accessibility** on releases that use that label). Authorize the driver
for keyboard event posting through the normal OS mechanism as well. Rerun
the driver after any settings change. Its `permissions` command checks
`AXIsProcessTrusted` and `CGPreflightPostEventAccess`. The optional cases
skip before interacting with external fields if either result is `false`.
The driver is only needed for automation.

On X11:

```sh
sudo apt-get install chromium xvfb xauth openbox trayer xdotool pulseaudio-utils \
  gir1.2-gtk-3.0 mousepad
npm run test:desktop
DESKTOP_REAL_ASR=1 npm run test:desktop
```

The X11 suite starts the packaged application, Mousepad, a GTK safety fixture,
and Chromium with a fresh profile and extensions disabled. The Mousepad tests
check shortcut Start and Stop, exactly-once Unicode insertion at the caret,
and final delivery to a newly focused tab when the Stop shortcut is
released. The separate GTK fixture checks delivery across fields, native
limits in single-line and multiline controls, and safe skips for password
fields and locked text. The Chromium 156 fixture checks skips when AT-SPI
editing is unavailable, confirms that field values, caret, focus, and form
submission state are preserved, and verifies the next chunk reaches an
eligible editor in another app. Put
`chromium` on `PATH` or set `DESKTOP_TEST_CHROMIUM` to its executable path.
The Playback Audio smoke plays a fixture into a separate default output,
checks its 16 kHz mono monitor stream and displayed transcript with fixture ASR,
then checks cleanup on Stop and monitor removal.
The model smoke additionally downloads the pinned
weights, plays a licensed speech fixture into a virtual microphone, and tests
the prepared cache with HTTP blocked. Run the Desktop suite in an isolated
session. Its test profile and virtual audio server are disposable.

On a machine with Docker running Linux containers, the same environment can
be prepared from the repository root:

```sh
docker build --platform linux/arm64 -t local-voice-x11-test -f tests/desktop/Dockerfile tests/desktop
docker run --rm --init --platform linux/arm64 --cap-add SYS_ADMIN --security-opt seccomp=unconfined --shm-size=1g \
  -v "$PWD:/source:ro" local-voice-x11-test bash -lc '
    set -euo pipefail
    tar -C /source --exclude=.git --exclude=node_modules --exclude=dist \
        --exclude=.cache --exclude=web/vendor --exclude=web/tts-assets \
        --exclude=test-results --exclude=playwright-report -cf - . | tar -xf -
    npm ci && npm ci --prefix desktop && npm exec --prefix desktop -- install-electron &&
    npm run build:desktop &&
    mkdir -p dist/verify &&
    tar -xzf dist/my-audio-to-text-linux-arm64.tar.gz -C dist/verify &&
    DESKTOP_TEST_BINARY=dist/verify/my-audio-to-text/my-audio-to-text \
      DESKTOP_REAL_ASR=1 npm run test:desktop'
```

The container settings allow the Electron and Chromium sandboxes to run inside the VM.
See the [issue #401 validation record](evidence/desktop-401.md) for historical
environment details and fixture output.
