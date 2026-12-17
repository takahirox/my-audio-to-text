# Current-tab transcription Chrome extension

Use the [offline graph CLI or experimental WebMCP tools](graph-authoring.md)
to prepare graphs for the extension's Graph Library.

The extension uses the shared Node/Port runtime:

```text
Shared offscreen tab capture → ExtensionTab subscription → ExtensionTabAudioNode.audio
  → Moonshine Node.audio
    ├─ provisional → TranscriptOutputNode.provisional
    └─ final       → TranscriptOutputNode.final
```

The small extension audio adapter reuses the Web capture lifecycle and mono
16 kHz PCM contract. `TabSession` targets the invoked tab and renders the UI;
the shared speech node owns the existing ASR core and workers.

The extension keeps its own toolbar/transcript UI and packaging; it is not a Node Playground page.

The extension has three screens. Live uses a light reading surface; Graph Editor
and Models keep their dark appearance:

- **Live** puts graph-configured text displays and generated audio first. It
  supports zero, one or multiple independently labeled text regions, committed
  items and distinct Preview/Current value blocks. Each Display input is a
  switchable tab whose pane shows only content, without a repeated heading or
  Copy text control. Select and copy text using the browser's native commands. A compact
  recording panel retains Start/Stop and an accurate session-state pill.
  Button sources appear in a separate Graph Actions band by default. Buttons
  set to **Floating** appear on the authorized page while running.
  Actionable errors, graph-change warnings and model recovery remain
  visible. Only the overall session state and permission instructions appear
  alongside recording controls; routine per-Node waiting, loading, inference,
  queue and completion diagnostics are available on demand in **Session details**.
  Live has no input/output target panel or selector.
- **Graph Editor** opens a separate wide tab dominated by the typed-port canvas.
  **Add Node** opens search and categories; node settings appear only on
  selection. Zoom and Fit graph stay visible; Undo and Redo sit in the toolbar. Graph actions
  groups reset, validation, import/export and optional warnings. Edits save automatically. Saving prepares required optional
  model weights with progress, cancellation and retry. Models provides asset
  requirements and terms. Changes apply next session; external revisions retain recoverable drafts and offer Reload latest graph in recovery controls. Reset is undoable.
- **Models** opens a dedicated tab from Graph Library, Graph Editor or Live.
  It manages the two Moonshine streaming recognizers, text/translation models,
  speech synthesis models and their dependencies. Each card has one collapsed
  **Details** disclosure with verified files, requirements and source/license
  notices. Opening Models checks storage without downloading weights.

The execution window's **Library**, **Edit graph** and **Models** links open
separate tabs while capture continues. **Edit graph** opens this window's active
session graph, or its selected saved graph when idle, regardless of the toolbar
default. Graph Editor offers **Library** and **Models** navigation; Models offers
only **Library**, opening Graph Library in a separate tab. Use the toolbar action
to open a new execution window. Closing auxiliary tabs does not end the session.
A missing optional model links from Live
to Models for direction/voice-specific recovery; retry preparation, then start a new session.
See [graph editing](extension-graph.md), [model caching](extension-model-cache.md)
and [Live control validation/screenshots](evidence/live-225.md).

## Build and load unpacked

Requirements: Chrome 116 or later, Python 3 and Node.js/npm.

From a fresh checkout, run this single command in the repository root:

```sh
npm run setup:extension
```

Setup stages pinned, weight-free runtimes and frontend resources. The shared
Moonshine release build is archive/member-checksummed and contains no speech
weights. OpenJTalk's frontend voice remains an on-demand Kokoro TTS dependency.

Every model's weights follow successful **Auto Save** or explicit **Download** or
**Retry** in Models. Setup/build does not prepare the model cache. Building copies
only the reviewed runtime paths and verifies their hashes; obsolete weights left
in `vendor`, `tts-assets`, or another generated directory cannot leak into the
artifact. `dist/chrome-extension/asset-inventory.json` lists every packaged file,
size and SHA-256 and records zero model weights. See the [audit and reproduction
commands](model-assets.md). Generated runtime directories and developer `.cache/`
files are ignored by Git.

Once assets are prepared, use the quick packaging command after source changes:

```sh
npm run build:extension
```

After rebuilding, open `chrome://extensions` and click **Reload** on the
extension's card. This reloads the unpacked `dist/chrome-extension` directory;
loading it again is unnecessary.

The toolbar and native extension UI use the bold microphone icon
in [`extension/icons/`](../extension/icons/README.md). Its editable SVG master
and 16/32/48/128 px PNGs are committed; normal builds need no graphics tools.
See the [icon validation evidence](evidence/extension-icon-345.md) for light/dark
previews and the packaged-icon browser check.

1. Open `chrome://extensions` and enable **Developer mode**.
2. Choose **Load unpacked** and select **`dist/chrome-extension`** (the directory
   containing the generated root `manifest.json`).
3. Pin **My Audio to Text** in Chrome's Extensions menu.
4. Open a normal meeting/video/audio tab and click **Transcribe this tab** in
   the toolbar. A new independent Live window opens for the persisted default
   graph and shows **Preparing models…** while it initializes
   models on the saved graph's executable paths. Start stays disabled until
   **Ready**. Press **Start** to capture the selected tab with those warm models;
   audio played before the active indication is not transcribed.
5. Return to the meeting tab; keep the transcript window open. It shows the
   active state, provisional text and committed final text. Audio-signal and
   per-Node diagnostics are available in Session details.
6. Click **Stop** to flush capture/VAD tails and drain final decoding
   and transcript output ports (and all final translations when enabled) before
   the UI reports completion.
   Copy the final text before closing the window.

**Start** retries the selected tab and clears the previous transcript.
Stop releases used Workers and restores readiness before the next Start; Start
uses the already prepared Workers without reloading. Each toolbar invocation
creates a separate window bound to its graph ID and invoking tab, including while
other windows are running. Right-click the extension toolbar icon for Chrome's
native **Graphs → Launch → <graph>** menu: selecting a graph opens it and remembers
it for subsequent left-clicks. The native checked item marks that selection. If
the selection is missing or unusable, the first runnable graph in name order is
selected automatically. **Graph Library** is alongside **Launch** under **Graphs**.
Existing windows keep their identities and running snapshots. See the
[launch and Library guide](extension-graph.md#graph-library-243) and
[toolbar validation](evidence/toolbar-launch-306.md).

Tab navigation, closing the captured tab, or Chrome ending its stream finalizes
the session. Stop during model preparation cancels before capture; use Retry models
to prepare again. Closing/reloading
the Live page/window or navigating away releases media and workers immediately,
without waiting for pending summarization or translation. Close Live to abandon
a session; there is no built-in Cancel recording control. Internal
`TabSession.cancel()` and `Pipeline.cancel()` still handle teardown and errors. Transcripts are held only in that window's
memory.
Opening Live automatically downloads missing or invalid required model files for
the chosen saved graph's executable paths, verifies them, then initializes the
models before enabling Start. Preparation failures keep Start disabled and show
the reason. After resolving network, storage or browser/GPU resource problems,
press **Retry models** inside Live to recheck and reuse intact cached files and
prepare the models again. Models remains available for manual cache management;
another save or a visit to Models is not required. See the
[model lifecycle](extension-graph.md#live-model-lifecycle-239-327).
Session errors release failed resources and leave recovery available. If Chrome's
temporary tab grant has expired (for example after navigating to another origin),
invoke the toolbar action again on that tab. Chrome-internal pages and other
restricted tabs cannot be captured. A silent or muted tab may still expose a
valid audio track; the UI shows **No audio signal yet** until nonzero PCM arrives.

### Capture one playing video

1. Save a graph that connects **Playback Audio** `audio` to Moonshine
   `audio`, Moonshine `final` to Text accumulator `append`, and
   Text accumulator `text` to Display `input1`.
2. With the video tab active, right-click the extension's toolbar icon and
   choose the saved graph under **Graphs → Launch**. This toolbar invocation
   authorizes playback capture for that tab and opens **Live**.
3. When the models are ready in Live, press **Start** and play the video.
   Read the transcript in Live. Use **Stop** to finish processing accepted
   audio and copy any text you want to keep. Close Live to discard pending
   work and release capture.

Existing version 15 graphs with `ChromeTabAudio` open using the Playback Audio node.

Chrome normally suppresses a captured tab's local playback. The extension
connects the captured source to the audio destination once to restore audible
playback; the separate ASR processor output remains muted. Only the captured
input is mixed to mono and resampled to 16 kHz using the Web helpers. Restored
playback is never an additional ASR input. See Chrome's
[tabCapture API](https://developer.chrome.com/docs/extensions/reference/api/tabCapture)
and [capture in a new extension window](https://developer.chrome.com/docs/extensions/how-to/web-platform/screen-capture#record_audio_and_video_in_a_new_tab).

## Concurrent Live windows capturing the same tab (#347)

Invoke the toolbar on the same source tab for each Live window, select each
window's saved graph through **Graphs → Launch**, then press **Start** in each
window. Two or more different graphs can process the same audio concurrently.
Opening Live, downloading/preparing models, and reaching Ready never capture
or subscribe to audio. Each window retains its graph snapshot, dedicated model
Workers, displays, destinations and Start/Stop/Cancel lifecycle.

The extension's existing offscreen document owns one native capture, one mono
16 kHz resampler/worklet and one restored speaker-playback branch **per tab ID**.
It also hosts Web dictation and graph-library operations under the same serialized
creation/idle-cleanup lifecycle. Concurrent first starts share the same pending
capture acquisition. Different tabs have separate native streams; repeated
`PlaybackAudio` Nodes within a graph share one graph subscription and receive
separate PCM buffers. Microphone capture is unchanged.

A Live window holds a private toolbar capability in session storage, bound to its
original source tab. Manually constructing a recorder URL or invoking the toolbar
on an unrelated tab does not authorize it. Navigation revokes old capabilities;
invoke the toolbar on the source tab again to open an authorized window. Closing
a Live window removes its capability. Browser restart clears these capabilities.
No authorization silently changes to the current active tab.

Chrome scopes stream IDs to the caller's renderer process when no consumer tab
is specified ([tabCapture API](https://developer.chrome.com/docs/extensions/reference/api/tabCapture#usage_restrictions)).
This extension preserves its COOP/COEP isolation for model Workers. Its isolated
Live page mints the one-use stream ID on the coordinator's request, and the
equally isolated offscreen document consumes it. Minting it in the service worker
fails with “Error starting tab capture” in the tested isolated configuration.
The Live page does not own the MediaStream, audio processing or playback: closing
the issuing window after startup leaves other subscribers running.

Subscribers receive ordered PCM from their actual joining point, with worklet
sample timestamps trimming any buffered pre-join samples. There is no speech
history/replay. Each port permits at most eight unacknowledged PCM blocks; a slow,
failed or invalid consumer ends with an actionable error while its peers continue.
Existing inference queues retain their own model-specific limits.

Stop detaches only that graph at the normalized PCM boundary. The final subscriber
flushes the worklet/resampler before receiving its terminal event; Cancel discards
its pending PCM. The last detach stops tracks, disconnects audio nodes and closes
the capture AudioContext. Teardown and pending media grants form a per-tab barrier
before another capture can start. The offscreen document closes when tab clients,
Web dictation sessions and library requests are all idle. Tab close/navigation,
stream end and port loss affect only their owners. A disconnected/restarted host
releases the old generation and reports connection loss; it never silently resumes
capture. Browser/device/permission errors remain visible without fallback to
another tab, microphone or graph.

Validation: the coordinator, authorization and browser-audio Node test files
cover races, fan-out, timestamp trimming, cancellation, authorization, bounded
delivery and cleanup. Run them with:

```sh
node --test tests/tab-capture-coordinator.test.js tests/tab-capture-authorization.test.js tests/browser-audio.test.js
``` Run the real Chrome MV3 smoke with:

```sh
npx playwright test --config playwright.extension.config.js tests/extension/shared-tab-capture.spec.js
```

The smoke uses actual toolbar invocation, native tab capture, offscreen worklet,
ports and independent Live graph/model Workers. It verifies nonzero tone-derived
outputs, one acquisition/playback branch for a shared tab, Stop/rejoin/close,
fresh capture after last release, different tabs, scoped navigation and revoked
capabilities. ASR replies use fixture Workers; this checks PCM delivery and
ownership, not speech accuracy. Speaker restoration is verified by graph
connections and stream teardown, not physical sound/echo measurements. Optional
physical listening and meeting-site tests can supplement it. Set
`TAB_CAPTURE_HEADED=1` to run the same smoke with visible Chrome windows.

## Optional page and microphone workflows

Edit a graph with whole-tab and/or microphone Inputs and
one or more outputs. Multiple independent ASRs and displays run concurrently;
parked or unfinished Nodes remain saved but inactive. See the
[execution and permission policy](extension-graph.md). Graph Editor owns source
and output choices; Live shows actionable errors without target controls. Connect `SpeechToTextMoonshineSmallJa.final → FocusedInputTextOutputNode.text`
or `TranslateGemma4B.text → FocusedInputTextOutputNode.text` directly. These plain TEXT
strings can fan out to TTS and other consumers. For final-only output, select
ASR `final` or translation `text`. Bilingual formatting uses grouped primitive
source/text/error outputs; pending/errors never reach successful translation text sinks.

Invoke the toolbar on the desired normal page. Configured focused output is
prepared automatically on that same top-level document using `activeTab`, before
Live takes window focus. Focus a supported text/search input, textarea or rich
contenteditable to receive subsequent text. No additional output authorization,
field picker or cross-tab destination is supported. If Live temporarily steals
window focus, native inputs retain their valid prior focus until superseded; rich
editors require focus in the authorized page to use browser editing safely;
no field is guessed when there was no valid focus. Dynamic YouTube-style comment
activation is covered by a controlled fixture; live YouTube compatibility has
not been manually verified. ProseMirror, Lexical, Draft.js and Quill fixtures use
the same general editing path. Open shadow roots are supported; closed roots and
restricted frames require manual copy.

Manual/selected text and existing whitespace are preserved. Incoming TEXT strings
append verbatim to native inputs in order, including leading/trailing whitespace.
Rich editors insert at the caret or replace the selected text through browser editing. No spaces,
newlines or other delimiters are added and no forms are submitted. Empty strings
are ignored; formatting and spacing belong upstream. Upstream final adapters
suppress repeated/stale IDs within the session and emit only confirmed
original/completed translations. The string input itself
needs no IDs. Sensitive, hidden and disabled fields and authentication/payment
forms are ineligible. When the page has no usable field, the output holds text
in order in memory while other branches continue. Select a usable field in the
authorized document to flush the queue automatically, even if no new TEXT
arrives. For an established target, use a pointer or Tab to select a different
field. Routine insertion counts and waiting status appear in Session details.
Stop finishes the current drain and offers remaining text in the page's recovery
panel for manual review or copy. Cancel discards pending text. Page navigation, closure or permission loss
detaches the sink. Stop and invoke the page toolbar again to recover; a running
session never retargets when another tab's action is invoked. Page targets are
not persisted. Unsupported saved field/display ports require Reset or Import of a current graph and automatic persistence of a repaired graph copy.

For microphone save **Microphone audio**
and press Start to request browser permission; denied/canceled permission is
visible and late-granted tracks are released after cancellation.
See [target policies, named ports and browser limitations](extension-graph.md).

## Process selected text in Live

Add **Selected Text** from **Sources / inputs** in Graph Editor. It emits the
current selection as `text: TEXT` when available, then emits changes including
an empty string when the selection clears. Unicode, spaces, and line breaks
pass through as selected. The Node has no inputs or settings and can be used
in a reusable Subgraph.

- Automatic translation — `Selected Text.text → TranslateGemma.text → Floating Display.text`.
- On-demand processing — connect `Selected Text.text → Hold.input` and
  `Button.trigger → Hold.trigger`, then connect
  `Hold.value → Text Processing.input1` and `Text Processing.result → Display.input1`.
  Press the Button in **Live → Graph Actions** or on the page to process the latest selection.
  You can press it again to process the same text. Text Processing requires a
  nonempty input, so select text before pressing the Button.

Save the graph, open a normal web page, and select some text. Invoke the toolbar
there using the graph as the default or via **Graphs → Launch**. In Live, wait
for the model to be ready and press **Start**. Return to the page to select
other text. Live retains the latest snapshot when you switch to its controls.
Either example runs without a microphone or a focused output Node.

To stay on the page, set the Button's **presentation** to **Floating** before
invoking the toolbar. Drag the graph name to move the panel. It can hold
several Buttons. Clicking one preserves the page selection and field focus.
Selecting text alone leaves a triggered Hold silent. An accepted click emits
the usual trigger and shares busy checks with Graph Actions. See the
[translation example](graph-actions.md#process-a-selection-on-demand).

Floating Buttons use the same toolbar authorization even in graphs without
Selected Text. They need no Web voice typing permission. Stop, closing Live,
or leaving the authorized document removes the controls. If Live reports
that floating Buttons are unavailable, invoke the toolbar on the desired
page and start a new session.

Only the toolbar-authorized top-level document is observed, and only while
the graph is running. Read-only page text and ordinary input and textarea
selections are supported. Frames, protected controls such as password fields,
and browser-internal pages are outside this source's access. Some sites clear
their selection on window blur. If that happens before Start, select the text
again after starting. After page navigation or closing the target, invoke the
toolbar on the desired page again. This uses the ordinary Live workflow and
the toolbar's existing page access.

## Opt-in Web voice typing (#247)

Right-click the extension toolbar icon and check **Microphone → Enable**. The native
checkbox requests Chrome’s optional `http://*/*` and `https://*/*` website access
from that click. Only confirmed permission, persistence and script registration
show ON. While a change is pending the checkbox is disabled. Denial or dismissal
leaves it OFF. If Chrome rejects the menu permission request, a small explicit
Enable window supplies a fresh user gesture; setup errors offer a retry there.
Turning OFF immediately cancels Web recording and removes controls while retaining
website access and the saved graph. Graph Library contains no microphone switch
or permission help. Website microphone permission is requested only when you
click its page mic.

The toolbar **Microphone → Icon position → Auto / Left / Right** radio submenu stores
`web-microphone-position-v1` independently of enablement. Auto (and invalid or
missing values) defaults to right first, then left at an edge. Left and Right
prefer that side of the editable field, falling back and clamping to the visual
viewport. The position applies live, including safe active Stop/Cancel controls,
without moving field focus or caret, and may be chosen while the feature is OFF.

Right-click an in-page mic (or focus it and press **Shift+F10**) to start dictation
with a compatible saved graph and save it as the default for later mic clicks.
The context-menu key or Alt+Down also opens the menu; arrows/Home/End navigate,
Enter/Space starts the focused graph, and Escape dismisses. Choosing a graph
restores the field and caret and immediately requests the website's microphone
permission if needed. Capture begins from that trusted click or key activation;
the exact selected graph runs after its default is saved and validated. A failed
save or unavailable graph reports an error and releases capture without running
a substitute. Launch Settings and the graph assignment dropdowns have been removed.
The preference defaults OFF on installation/upgrade, even with an existing
`assignments.webVoice`. It is a separately validated versioned boolean in
`chrome.storage.local`; graph JSON remains version 15. Assignment never grants
consent and the Live assignment is never used as a fallback.

The single default Web microphone graph ID is stored as
`web-microphone-default-v1` in `chrome.storage.local`. A compatible legacy
`assignments.webVoice` migrates on first use. One compatible graph is selected
automatically; with multiple candidates and no valid saved default, left-click
asks for explicit selection. Deletion/incompatibility clears an invalid default
and automatically falls back only if exactly one candidate remains. A saved
choice survives browser restarts and updates all page controls. Library changes
refresh eligibility; a running session retains its validated graph snapshot.
Preparing/Recording/Stopping controls cannot switch or start a second graph.
With zero compatible graphs no page mic appears; existing settings explain the
required path. Enabling remains an independent explicit opt-in.

Turning ON explains and requests optional HTTP/HTTPS host access through Chrome.
Denial leaves the feature OFF. Browser/internal pages, the Chrome Web Store,
frames and sensitive editors remain unsupported. Chrome can further restrict
site access in extension settings; restore the requested access and toggle ON
again to recover. OFF unregisters dynamic scripts, removes controls and aborts
recording without committing pending output. Previously granted optional hosts
remain in Chrome's extension settings until removed there; they cause no scripts
or models to load while OFF.

Focus a visible writable **text/search input, textarea, or rich contenteditable**
and click its small mic. The isolated floating widget preserves the original
field/selection and does not change the host control's layout. Focus alone never
records. Idle, Preparing, Recording, Stopping and Error have accessible labels;
click again to Stop, or cancel while Preparing. An active control remains visible
when focus changes. Delivery pauses when the original field loses focus, is
removed or rejects insertion. The microphone and graph keep running. Returning
to that same field automatically resumes definitely uninserted text. Stop drains
pending text while the field is usable. Cancel, OFF, navigation and permission/device
loss abort and suppress late replies. Send/Submit and browser
editing remain manual. No audio or transcript is persisted or transmitted.

The circular in-page control uses locally bundled Material Symbols Outlined SVGs:
Mic when idle, Stop while recording, an activity spinner while preparing/stopping,
and Error for recovery. Spinner motion respects reduced-motion settings; light,
dark and forced-color treatments preserve distinct icon shapes and accessible
labels. The widget stays 6 px to the right of the field, falling back to the left
when the right side does not fit in the viewport. It clamps the control and compact
status to the viewport and keeps Stop/Cancel accessible when the recording field
scrolls away. Crowded pages do not hide the idle mic or make it search for another
position. Dense pages can still have overlaps; the widget does not modify website
controls or layout.
[Icon source, pinned revision and license](../extension/icons/material-symbols/README.md)
and [Chrome UI validation](evidence/web-voice-249.md).

The original page’s mic click calls native `getUserMedia` synchronously in Chrome’s
**ISOLATED content-script world**, so the current website owns microphone consent.
First use can show Chrome’s site-scoped permission prompt. There is no extension
permission tab, popup, side panel or fallback recording window. HTTPS (or localhost)
is required; denied site permission, Permissions Policy restrictions, unavailable
APIs and hardware failures produce recovery instructions beside the original field.
The website can block capture; the extension never works around that policy.

Page-side Web Audio uses a mono 16 kHz AudioContext (native device resampling) and
an AudioWorklet with 80 ms / 1280-sample chunks. Contexts that cannot load a worklet
use a native ScriptProcessor fallback with the same output chunks. No worklet URL
or audio is placed in the DOM or a page-world message channel. Models, Workers,
VAD/ASR and output remain in the **nonvisible extension-owned offscreen document**,
with one independent existing `TabSession` and graph snapshot per page document.
The PCM source adapter feeds the ordinary `MicrophoneAudio.audio` port. Live keeps
its existing microphone acquisition and visible UI. Model preparation and the
site permission request run concurrently; PCM begins once both are ready. The mic
shows Preparing until capture can feed the graph, with Cancel available throughout.

Chrome runtime Ports use JSON serialization, so audio travels as base64 Float32
bytes, not transferable ArrayBuffers. Worklet-to-content messages do transfer their
buffers. The coordinator checks the exact control Port, top frame/document and
per-session field capability, sequence and size, then routes only to the current
authenticated offscreen generation. Each runtime receipt acknowledges one chunk.
At most eight chunks (640 ms / 40 KiB raw PCM, about 54 KiB base64 per hop) can be in
flight; worklet and main-thread queues are bounded separately. An overloaded or
unresponsive relay fails visibly, releases capture, and rejects late audio instead
of silently dropping words or growing memory. The existing ASR backlog limit still
applies downstream. See [#275 measurements and test limits](evidence/web-voice-275.md).

Stop closes the physical microphone immediately, flushes the last short audio block,
waits for runtime acknowledgments, then drains the existing graph’s finalized output.
Cancel during preparation or drain discards pending audio. Cancellation, target
invalidation, permission revocation, navigation/pagehide, Web OFF and lost connections
close tracks and AudioContext, disconnect audio nodes, remove listeners and release
that owner’s Workers. A late permission resolution stops its stream immediately.
The fixed target/caret and exactly-once insertion rules remain in force when focus
moves. Native page capture can make a document ineligible for Chrome’s back-forward
cache; back navigation still reinstalls idle controls after checking consent.

Chrome permits one offscreen document per profile and exposes only `runtime`
extension APIs there ([Chrome offscreen API](https://developer.chrome.com/docs/extensions/reference/api/offscreen)).
The service worker serializes its lifecycle, checks Web opt-in and website access,
and relays output only to the authenticated original document. Native localStorage
retains the existing Graph Library without schema changes. Last-session cleanup
closes offscreen; peers retain independent sources and Workers. A disconnected or
restarted coordinator closes the old generation and never silently resumes capture.
Page scripts cannot address these extension-only ports, read isolated-world variables,
or synthesize trusted mic clicks; there is no new `window.postMessage` bridge. Sites
can still alter the shared DOM or read text inserted into their own fields, as before.

The assigned graph is snapshotted at session start. Web voice typing runs one
executable **Focused input text output**, any connected **Floating Display**
nodes, and their complete typed ancestors in the same Pipeline. Unrelated
Live Display, speaker and other output branches are skipped. Any executable
`PlaybackAudio` path makes a graph incompatible. The eligible field path starts
at MicrophoneAudio, passes through an existing ASR's
`final`, and may use TextFormatter, TextWindow, TranslateGemma, PLaMo or
IfCondition or the existing text-summary Nodes. Number configuration and Text→ASR language / translation context configuration are allowed.
The field path rejects provisional and diagnostic outputs, startup TEXT,
multiple field sinks, cumulative snapshot processors and trigger/sampled paths.

#### Show a dictation preview

In Graph Editor, connect **Microphone audio** to a streaming **Speech Recognition**
node. Connect its `final` output to **Focused input text output** and its
`provisional` output to **Floating Display**, both at `text`. Choose the saved
graph from the page mic. While you speak, the latest hypothesis appears in a
floating panel. The final result goes into the field. The page mic keeps its
own recording and Stop/Cancel controls.

Floating Display also accepts TEXT from processors such as TextFormatter and
translation. In both the website and Live, each connected Floating Display
opens its own panel on the first nonempty delivery. Drag the top bar to move
it or the upper-left or lower-right corner to resize it. The default width
adapts to the viewport and the height grows or shrinks to fit the text.
Scroll inside the panel when the text exceeds the available height. Live
keeps its Stop control above the panels.

Connect **Number** or another NUMBER output to either optional input,
`width` or `height`, to set that dimension in pixels. For example, set
`width` to 480 and leave `height` disconnected for automatic wrapping and
height. Sizes are limited to the available space. Manual resizing persists
across text updates. A new NUMBER delivery adjusts only its own dimension.

Click **×** or send empty text to hide just that panel. The graph and
other outputs keep running. The next nonempty text delivery brings the
panel back, which can happen immediately during continuous input. Stop or
session teardown removes the session's panels. Graphs with Button actions
driving a Floating Display run in Live, where those actions are available.

To try two panels, connect **Selected Text** to one **Floating Display** and a
**Text** Node with a fixed string to another. Save and [launch the graph from
a web page](#process-selected-text-in-live), then start Live. Select text on
the page and move both panels in Live. Change and clear the selection to
check that only its panel updates and hides. Select text again to check that
the panel reopens in place, then press **Stop** to remove both panels.

Model preparation uses #239's actual runtime initialization with verified local
cached/package assets. Missing files/GPU support fail visibly with Models/Graph
recovery, before PCM streaming, without downloading while recording. A page may
already hold a gesture-acquired stream while models prepare; failure closes it.
Live windows and Web microphone sessions run independently, including overlapping
preparation, Ready/idle, recording and Stop. Each graph execution owns its own
Pipeline, Nodes, model Workers, source subscriptions, output connection and cancellation;
closing or failing one owner does not stop another. Live keeps its model preloading
and re-prepares its own resources after Stop. There is no global inference lock,
queue or application-imposed runtime count limit. Available RAM/GPU memory, browser
microphone permissions and OS/device limits can still cause real resource errors;
parallel inference speed or unlimited capacity is not guaranteed. Shared pinned
asset caches retain their verification and file-operation locks, separate from
runtime ownership.

If microphone startup fails, only that session reports the browser/device error:
allow access in Chrome and OS privacy settings for a permission failure, connect
or enable an input for a missing device, or check the device connection and OS
input settings when another audio stream cannot be opened. Retry that session
after resolving the cause. Its graph/model assignment is retained; peers are
never stopped automatically to make room.

Web microphones on different tabs/documents can record simultaneously. Within one
document the existing single widget owns one fixed field/session; duplicate Start
cannot replace it or insert twice. Stop, Cancel, navigation and
tab close affect that document only. Web voice OFF or website-permission removal
cancels all Web sessions and leaves Live running. Live selection and the Web microphone default remain
separate, and Library edits affect future sessions only. No graph schema changes
are required. This concurrency behavior supersedes #247's earlier exclusion.

The page bridge uses Chrome's isolated world and extension-only ports, exact
sender URL, tab/top-frame/document identity, a random per-field session capability
and monotonic edit sequence. It accepts no page-world messages and does not scan
other inputs. Native inputs replace the saved selection using the native value
setter plus cancelable `beforeinput`/`input` events. Both page-output routes share
these primitives while retaining their separate toolbar/document-capability grants.
Rich editors use browser `execCommand('insertText')`, preserving editor input
handling and Undo where supported, without a direct DOM mutation fallback.
The return value is not trusted: the bridge compares observable content after
asynchronous reconciliation. Private application state cannot be proved through
public DOM APIs, and a later application rewrite can still invalidate an edit.
Native setters do not reliably integrate with browser Undo stacks.

Undelivered TEXT stays in a session-local ordered queue with a limit of 128
segments or 1,000,000 UTF-16 code units. Uncertain edits stay in the recovery
panel for manual review. The queue continues to deliver definitely uninserted
text in order when an authorized field is usable. When the queue fills, the
output reports that additional text could not be retained and recording
continues. Both routes keep remaining text for manual review and copy after
Stop in the authorized document. Navigation, OFF
and security invalidation release the affected session and its recovery data.

A contextual recovery panel appears when text is retained. During the session,
**Retry in original field** is available for definitely uninserted text if the
editor needs its caret reselected. The website mic binds to the original element,
so a replacement field requires a fresh session. Use **Review text** and
**Copy for review** to check ambiguous edits for duplicates before pasting.
Clipboard writes require that explicit Copy
action; **Discard retained text** clears the queue. An active mic always remains
Stop/Cancel. Connect an ASR provisional output to a Floating Display to
show interim text during Web microphone capture.

Multiline browser edits currently reconcile safely in the plain, ProseMirror and
Quill fixtures. Chromium's multiline browser commands corrupt or discard content
in the pinned Lexical/Draft.js fixtures. Those editor types retain multiline
segments as definitely uninserted **before** editing; single-line final segments
remain supported. Reproduce with `text-insertion.spec.js` using `"\nnext"` after
three single-line segments. A focused follow-up can investigate a safe multiline
editing operation for these frameworks. No production site adapters or claims of
logged-in X, ChatGPT or Claude compatibility are added; fixtures model their
composer structures without requiring accounts.

### Web voice validation

```sh
npm test
npx playwright test --config playwright.extension.config.js tests/extension/web-voice.spec.js tests/extension/text-insertion.spec.js tests/extension/offscreen-feasibility.spec.js
npm run prepare:assets
WEB_VOICE_REAL=1 npx playwright test --config playwright.extension.config.js tests/extension/web-voice.spec.js -g 'already granted|Live and Web overlap'
```

The regular suite uses a real unpacked MV3 extension with production source and
manifest, native host access/injection, gUM, worklets, production Nodes and Pipeline,
replacing only inference Worker replies. It inspects the actual offscreen CDP
target without opening it as a tab. Coverage includes first-use site capture,
already-granted capture, site denial, pending acquisition cancellation, default OFF and
consent synchronization, sensitive fields, fixed-target/caret insertion, exactly-once
finals, no submit, multiple Web documents, overlapping Live/Web
preparation and capture, independent teardown, late-event rejection, model/cache
and device errors, permission removal, navigation/target removal, back-forward
cache, native service-worker stop/restart, offscreen loss and extension reload.

Native permission-bubble buttons are outside this automated suite. Website grants
use a disposable installation/upgrade fixture, restored to the production
optional-only manifest before feature tests. Microphone decisions use site-scoped native
`Browser.setPermission`; the first-use case uses Chrome’s fake permission UI, and
pending-acquisition cancellation delays a native stream’s promise in a test-only
isolated-world wrapper. These do not automate Chrome’s native permission bubbles.
No physical microphone or real GPU-model run is claimed. Optional owner verification
after merge: save a compatible graph, opt in, click a page mic, allow Chrome’s native
site request, speak and Stop on the same page. Deny/revoke permission and confirm an
actionable local error and released microphone. This owner check is non-blocking for
#275 implementation review, merge, closure and Project Done, as explicitly approved.

## Permissions and local execution

| Manifest entry | Purpose |
| --- | --- |
| `activeTab` | Temporary access to the specific tab where the user invokes the action; needed for `getMediaStreamId({targetTabId})`. |
| `scripting` | Inject toolbar-authorized focused output, or dynamically register the Web voice adapter only after explicit enablement and optional host grant. |
| `storage` | Persist and synchronize Web microphone enablement, position and the selected voice graph. |
| `offscreen` | Host independent Web dictation sessions and serialized library reads/default writes in one nonvisible DOM document (`WORKERS`, `LOCAL_STORAGE`). |
| `contextMenus` | Native extension-action graph launcher and explicit left-click default submenu. |
| Optional `http://*/*`, `https://*/*` | Requested only on Web voice opt-in, for top-frame mic controls. No required/global content script. |
| `tabCapture` | Obtain that tab's audio stream, without the Web sharing picker. |
| `script-src 'self' 'wasm-unsafe-eval'` | Execute packaged scripts and the existing local WASM runtime. |
| COOP/COEP | Isolate the extension page/workers for the pinned runtime's shared WASM memory. |

No required host or `tabs` permission is requested. The `offscreen` permission
adds a nonvisible extension runtime without broader website access. Optional hosts
are requested only for Web voice opt-in. Microphone uses native getUserMedia after
explicit Start in Live, or the field mic click for the current website. Basic
tab IDs and lifecycle events are available without the `tabs` permission. All
scripts and inference runtimes are packaged locally; verified model weights are cached on demand; no remote code
is loaded. The
Models page uses the existing extension-origin Cache Storage without adding permissions or changing the existing CSP. The toolbar
invocation grants capture authority; opening a window by itself does not grant
access to an arbitrary tab. The persistent window avoids a toolbar popup's
automatic teardown when the user returns to the meeting.

## Automated checks

```sh
npm run setup:extension
npx playwright install chromium webkit
npm test
npm run test:browser
npm run test:extension
```

An optional manual speech check can use Google Meet, YouTube or another tab:
confirm audible playback, evolving provisional text, final text after Stop,
and cleanup after closing the tab/window. This PoC does not include participant
labels, Web Store publication or
cross-browser extension support. No post-merge verification is required by #61.

### Simplified Live checks (#227)

1. Start a graph with `PlaybackAudio`, then a microphone graph. Verify the toolbar
   tab is used automatically and microphone permission still requires Start.
   No target panel, discovery button or media selector should exist.
2. Connect a summary, translation, condition, Hold or speech path. Waiting,
   loading, generation, completion and queue messages should be absent from the
   main flow and from live announcements. Open **Session details** to inspect
   diagnostics; close it to return to reading. Graph Actions, Display input tabs
   and generated audio players remain usable at desktop and narrow widths.
3. Cause a missing model, failed operation or denied permission. Verify one
   actionable error per Node appears in the alert (with Models recovery for
   optional models). Start a fresh healthy session: old errors must disappear.
4. For focused output, invoke the toolbar on a normal page with a supported field
   focused; successful connection/insertion counts belong in Session details,
   while unavailable output/permission errors remain visible.

## Translation / TranslateGemma 4B

Add **Translation**, subtitle **TranslateGemma 4B**, in Graph Editor. Defaults are ja → en; for English → Japanese connect Text constants `en` → `source_lang` and `ja` → `target_lang`. Connect
`PlaybackAudio → English ASR.final → TranslateGemma.text`; connect its completed
`text` to `TextAccumulator.append`, a focused field or Japanese TTS. For a
controlled text test, connect `Text.value → TranslateGemma.text → TextAccumulator.append`.
For bilingual display, connect `source/text/error` directly to a `TextFormatter`
and then Live. Japanese → English is a separate Node using the same weights.
No preset or global language/model switch is added.

Before using these Nodes, read the linked Gemma Terms and Prohibited Use Policy in
**Models**. Auto Save prepares **3.112 GB** of optional weights only when the
graph contains a Gemma Node, including parked Nodes; all language pairs reuse
one verified cache. Allow **7 GB free storage**, several GB free RAM/GPU memory
and supported **Worker WebGPU**. Each active Node owns a separate GPU session.
Auto Save remains successful if preparation fails; use Cancel/retry or Models for
recovery. Recording never fetches weights. GPU/adapter/memory failures are visible;
there is no CPU or remote fallback. The public ONNX conversion remains
subject to Google's upstream terms. See [runtime, provenance, terms and real-test
commands](translation-nodes.md#translategemma-in-the-extension-124).

Connect complete TEXT snapshots directly to `Display.input1`. For continuous source/translation history, use [portable keyed pairs](display-items.md). Unsupported saved Nodes/ports require Reset or Import and automatic persistence of a repaired graph copy.


Speech recognition uses only language-specific [Moonshine streaming Nodes](optional-asr-nodes.md). The new default graph is Japanese Small; English examples select English Medium explicitly.
