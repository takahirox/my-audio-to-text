# Android

My Audio to Text runs saved processing graphs on Android. The Android app has its
own graph library, model cache and session resources. Its Graph Editor, Live,
Models, port contracts and Subgraph JSON format share source with the existing
hosts. The keyboard inserts text using Android's current `InputConnection`.

## Build and install

Use JDK 17, Node.js 22 or newer, Python 3.9 or newer, curl, and the Android SDK command-line tools.
Set `ANDROID_HOME` to your SDK directory. The minimum OS is Android 13 (API 33);
the app compiles against and targets API 35. The APK includes native runtime
libraries for `arm64-v8a` and `x86_64`. Keep Android System WebView up to date.

Run the following from the repository root.

```sh
git rev-parse HEAD
"$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" "platforms;android-35" "build-tools;35.0.0" "platform-tools"
npm ci
npm run prepare:graph-assets
./android/gradlew -p android :app:assembleDebug :app:lintDebug
"$ANDROID_HOME/platform-tools/adb" -s DEVICE_SERIAL install -r android/app/build/outputs/apk/debug/app-debug.apk
```

Accept the SDK licenses when prompted. On Windows, run `android\gradlew.bat`
in a shell that provides the Python and Node commands used above. The wrapper
pins Gradle 8.13 by SHA-256, Android Gradle Plugin is 8.13.2, and Moonshine Voice
is 0.1.6. Use `adb devices` to find the device serial and enable USB debugging
on the device before installing. You can also transfer `app-debug.apk` and open
it with Android's package installer after allowing installs from that file
source. This is a development-signed APK. A later build signed with another
development key needs the original signing key for an in-place upgrade.

The APK stages the checked-in model manifests, pinned inference runtimes and
license notices. The Android asset inventory rejects model weights at build
time. Model weights are prepared on demand in the installed app.

## Use Japanese voice typing

1. Open **My Audio to Text**. In **Models**, select **Moonshine Small Streaming
   Japanese** and choose **Prepare**. Wait for **Ready**. This downloads about
   122 MB once. **Cancel download**, **Retry**, and **Delete** are available in
   Models as appropriate.
2. In **Graph Library**, use **Japanese voice typing** as the **Keyboard
   graph**, or choose **Use for keyboard** on another graph. The default
   connects microphone audio to ASR, `final` to Focused Input Text Output, and
   `provisional` to Floating Display. Select output ports explicitly when
   editing the graph. Connecting provisional text to the keyboard commits it
   as ordinary text on every delivery.
3. In app **Settings**, open **Enable voice keyboard** and enable **My Audio to
   Text voice keyboard** in Android. Open an ordinary editable field in a
   notes app, browser, or other editor. Use Android's keyboard picker or
   **Choose keyboard** in app Settings to select the voice keyboard.
4. In the field, press **Start** and allow microphone access if prompted.
   Android may bring up an app screen briefly to grant permission or start the
   microphone foreground service. Speak two Japanese phrases with pauses.
   Completed phrases should appear during capture. **Stop** flushes the
   current recognition stream. **Cancel** discards pending work and leaves any
   text already committed in the editor. **Switch keyboard** returns to the
   previous keyboard or opens the system picker.
5. Once the model is ready, enable airplane mode and repeat. The graph should
   use the verified files on the device. Inference sends no audio, selections
   or transcript over the network.

If the voice keyboard temporarily has no usable input connection, the session
keeps text in order in memory and shows **Waiting for an input field**. Focusing
an editable field automatically sends the queue through the new connection,
even if the graph emits no more text. Protected fields leave the queue pending.
The keyboard reports capacity at 128 chunks or 1,000,000 UTF-16 code units, and
warns if Android cannot confirm a commit. It sends each attempted commit once.
Stop finishes capture and sends what it can. Review and manually copy any text
left over in **My Audio to Text → Live → Review retained text** before the
next session. Cancel and keyboard replacement discard pending text. Android
can tear down the keyboard, microphone service or process, including when
foreground capture requirements are no longer met. The queue lives only for
the current app and IME session.
Android shows microphone use while recording. Enable **Show recording
notifications** in app Settings if you want the notification's Cancel action in
the notification shade.

## Graphs, selection and displays

- **Graph Library** creates and duplicates named graphs. The Graph Editor saves
  changes automatically. Tap an output, then a compatible input to wire them.
  Scroll from empty canvas and drag a node by its heading. Use **Select
  multiple** to gather nodes for **Create Subgraph** without a hardware
  keyboard. Library import/export uses Android's document picker and includes
  referenced Subgraph definitions in portable bundles.
- Use **Live** for general graphs, Display, Graph Actions, audio playback and
  WAV export. Focused Input Text Output graphs start from the keyboard. The
  player and **Save WAV** accept complete clips. Speaker Output requests
  Android audio focus. Android may reject focus when the app is in the
  background without a foreground service.
- Connect **Selected Text → Display** to try the test field in Live. For an
  external editor, connect **Selected Text → Floating Display**, assign the
  graph to the keyboard, and start it in an ordinary editable field. Selecting
  a different span publishes the new text. Clearing the selection publishes
  empty text. The keyboard can only read selection exposed by the active
  editor's InputConnection. Other apps' read-only content and their inactive
  fields are outside its reach.
- Floating Displays are movable and independent per connected Node. Empty
  updates hide the corresponding panel. Panels clear when the session ends.
  Cross-app panels require the optional **Allow floating overlays** setting.
  Grant the Android overlay permission, then start the graph in an external
  field to see provisional updates there. The in-app panels and text
  insertion are available without that permission.

## Node and model support

Android exposes the common graph catalog, including Playback Audio through Live.

| Nodes | Android runtime and coverage |
| --- | --- |
| Text, Number, Button, Hold, TextFormatter, TextAccumulator, TextWindow, TextSlidingWindow, KeyedTextCoalesce, KeyedTextPair, KeyedPairedTextAccumulator, Display and Subgraph composition | Shared graph runtime and contracts. Android uses the common model-free path. |
| MicrophoneAudio, FocusedInputTextOutputNode, Selected Text, Floating Display | Android AudioRecord, IME and Android window adapters. |
| AudioOutput, SpeakerOutput | Shared playback and streaming logic with Android audio focus and Storage Access Framework export. |
| Moonshine Small Streaming Japanese, Moonshine Medium Streaming English | Native Moonshine Voice 0.1.6. Both use the existing immutable pins and license notices. Japanese was exercised with real weights and a synthetic WAV on the emulator. The English weights were not exercised on Android. |
| IfCondition, Supertonic 3, Kokoro | Shared CPU/WASM Workers. IfCondition ran with real weights and was verified offline. The tested WebView exposes secure module Workers, WASM and Cache Storage. Supertonic 3 and Kokoro inference were untested on Android. Model/voice memory varies by device. |
| PLaMo 3 Translate 2B | Shared single-thread CPU Worker. Requires WebAssembly JSPI and sufficient memory for the 1.81 GB model and runtime. The tested WebView lacked JSPI. Real inference was not run. |
| TranslateGemma, Qwen3-TTS, CosyVoice 3, LFM2.5, Qwen3.5 | Shared WebGPU Workers. The tested emulators did not expose a Worker WebGPU adapter. LFM2.5 and Qwen3.5 also require `shader-f16`. Start checks capabilities before downloading. Real GPU inference remains unverified on Android. |
| Playback Audio | Eligible app playback through Android MediaProjection. Start from the app’s Live view. |

**Settings → Check model capabilities** runs a probe inside an Android WebView
Worker. COOP and COEP response headers by themselves did not yield cross-origin
isolation on the emulator. Android therefore uses native Moonshine instead of
the threaded WASM package used by the extension and desktop. The same ASR Nodes,
PCM contract, final/provisional ports, utterance IDs and stop/cancel semantics
apply. The Android worker runtime reads only verified app-private files. Native
Moonshine preparation checks sizes and SHA-256 and atomically installs complete
files. Other models use the shared verified WebView cache. Android can reclaim
WebView storage, in which case Models can prepare the missing files again.

The APK permits only its bundled pages and a narrow native bridge. The model
transport permits only the pinned HTTPS files for the selected preparation, and
allows the reviewed asset-host CDN redirects. There is no remote processing
fallback. See the [pinned model asset policy](model-assets.md) and [Moonshine's
native source and notices](https://github.com/moonshine-ai/moonshine/tree/d8d8fa29d05ca67441a7719e70099f9f48917a93).

## Transcribe playback audio

1. Prepare the Japanese or English Moonshine model in **Models**. In Graph
   Editor connect **Playback Audio** `audio` to Moonshine `audio`. Connect
   Moonshine `final` → Text accumulator `append` → Display `input1`.
2. Select the graph in **Live** and press **Start**. Grant Android's audio
   permission if asked. Android also asks for screen-sharing or recording
   consent on each Start. The app uses that consent for audio and records no
   screen pixels. On versions that offer a choice, choose the entire screen
   to capture eligible audio across apps.
3. Switch to a video or music app and start playback. The foreground capture
   service keeps the graph running when Live is in the background. Return to
   Live to view text and press **Stop** to finish, or **Cancel** to discard
   pending work. You can also cancel from the recording notification if
   notifications are enabled. Android can also revoke capture during the session.

Android 13 and later are supported. Playback capture can receive eligible
media, game and unknown-usage audio from apps in the same user profile.
Voice communication and calls, protected media, capture opt-outs and other
system restrictions can produce silence. The Android audio permission applies
even to playback capture. Add a separate Microphone audio Node to explicitly
capture microphone input. Use the Android app's Live view to authorize playback
capture. Voice keyboard starts are for graphs that run without playback consent.
[Android playback capture and eligibility](https://developer.android.com/media/platform/av-capture).

## Validation

The test environment used Apple Silicon macOS 27.2.1, Zulu JDK 17.0.16, Android SDK
platform/API 35, Node.js 26.12.1, and an API 36 arm64 emulator with 4 KiB pages. The packaged app ran on Google
Android System WebView 133.0.6943.137. The development APK can be inspected with the following commands.
The compressed eSpeak NG corresponding source archive is also present at
`assets/web/tts-assets/phonemizer-source.tgz` in the APK.

```sh
apk=android/app/build/outputs/apk/debug/app-debug.apk
"$ANDROID_HOME/build-tools/35.0.0/apksigner" verify "$apk"
"$ANDROID_HOME/build-tools/35.0.0/zipalign" -c -P 16 4 "$apk"
"$ANDROID_HOME/build-tools/35.0.0/aapt" dump badging "$apk"
python3 tests/android/check-apk.py "$apk"
```

Run the emulator checks with a dedicated, unlocked portrait Google API 36
emulator using gesture navigation and the APK installed. The tests create
fixture graphs and temporarily change that emulator's keyboard and permissions.
The real speech option prepares the pinned Japanese weights if needed. The WASM
option prepares the smaller pinned IfCondition model, verifies inference offline
and deletes its cache. Omit both flags for the model-free checks.

```sh
ANDROID_SERIAL=emulator-5554 ANDROID_MOONSHINE_REAL=1 ANDROID_WASM_REAL=1 \
  node --test tests/android/emulator.test.mjs
```

To check Playback Audio on the emulator, use the SDK and JDK from the APK
build. The test installs a small fixture app in the emulator, plays a known
48 kHz stereo signal while My Audio to Text is in the background, and checks
mono 16 kHz PCM, denial, Stop, and projection revocation. It uses fixture ASR
so this check needs no model download.

```sh
ANDROID_SERIAL=emulator-5554 ANDROID_PLAYBACK=1 \
  node --test --test-name-pattern='eligible stereo playback' tests/android/emulator.test.mjs
```

The emulator checks exercised Subgraph extraction and bundle round-trip,
persistent editing, Button, Hold, Live and selection, and verified independent
in-app panels and optional overlay windows. A separate ADB and WebView check
exported the default graph through the system document picker and imported it
back into the library. The real-model check received live
PCM from Android AudioRecord and supplied a recorded synthetic Japanese WAV at
the same graph boundary. The emulator refused microphone startup after
permission denial. After granting permission and disabling network access, the model produced two
successive commits in the Android Settings search field during capture.
Cancellation released the foreground recording service and rejected stale PCM.
See the [synthetic speech fixture provenance](../tests/fixtures/moonshine-japanese.md).

Run the shared regression commands from the repository root.

```sh
npm test
npm run build:desktop
npm run test:desktop -- --test-name-pattern='packaged desktop|packaged model preparation|packaged Models'
npm run build:extension
npm run test:extension -- tests/extension/graph-selection.spec.js tests/extension/subgraphs.spec.js
npm run test:browser -- tests/browser/graph-selection.spec.js tests/browser/subgraphs.spec.js --project=chromium
```

The results were 951 Node tests, 17 desktop tests, three targeted extension
tests, and 33 Chromium tests passed. The extension library was also exercised
with the selection and subgraph suites in a 30-test run. An additional Chromium Live UI check timed out waiting for its Graph
navigation link on both this build and the starting revision. The opt-in
desktop real-model parity suite, physical devices, `x86_64`, and Android
versions other than API 36 were untested.
