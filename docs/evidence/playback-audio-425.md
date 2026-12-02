# Playback Audio validation for Issue #425

The host checks below cover the implementation and review of PR #426 at
`2b97a111c26b`. The comparison revision was `main` at `b09b065655ae`.
Run commands from the repository root unless specified otherwise. Use a
separately built package for each revision.

## Shared runtime and Chrome

```sh
npm ci
npm run prepare:graph-assets
npm test
npm run build:extension
npm run test:extension -- tests/extension/shared-tab-capture.spec.js \
  tests/extension/extension.spec.js tests/extension/graph.spec.js \
  tests/extension/targets.spec.js tests/extension/subgraphs.spec.js \
  --grep 'share native tab capture|native tab capture requires|simultaneous native tab captures|fresh install and Reset|wide editor has a palette|microphone has an explicit Start|toolbar parent windows resolve' \
  --output=test-results/playback-final
git diff --check
```

All 956 Node tests passed with the prepared runtimes. They cover legacy graph
and Subgraph migration, canonical serialization, host source planning, and PCM
delivery. The extension build verified 225 files and excluded model weights.
All seven focused Chrome checks passed. They covered the toolbar grant,
simultaneous captures of different tabs, and two Live graphs sharing one native
tab stream and one audible playback branch through Stop, close, and rejoin.
Graph editor and Subgraph checks passed, along with microphone Start, denial,
normalized capture, and cleanup.

The broader Chrome run had 12 passes and the same 23 failing test titles
on the branch and on `main`. Run on both revisions to reproduce.

```sh
npm run test:extension -- tests/extension/graph.spec.js tests/extension/targets.spec.js \
  tests/extension/graph-concurrent.spec.js --workers=1
```

| Spec under `tests/extension` | Failures reproduced on `main` |
| --- | --- |
| `graph-concurrent.spec.js` | Concurrent tab and microphone capture through branch end, Stop, Cancel, and repeat |
| `graph.spec.js` | The Supertonic3 and Kokoro visual final-text/audio fixture paths |
| `targets.spec.js` | Verbatim TEXT in `#focused`, `#search`, `#chosen`, and `#editable`. Toolbar auto-readiness for one TEXT sink. Dynamic comment activation with missing focus. Prior editor focus after window blur. Unsupported targets `#password`, `#card`, `#iban`, `#readonly`, `#security`, `iframe`, and `#shadow-field`. Disabled, hidden, and canceled edit cases for `#focused` and `#chosen`. Cross-tab grants and retargeting after Stop. Connection loss and toolbar retry. Completed translation delivery to TEXT and Live. Concurrent native tab and microphone capture through tab navigation. |

Review repeated the following selections. Headed native tab sharing and both
graph editor checks passed. In the target tests, the microphone check passed and
the mixed-source case timed out waiting for **Start** on both revisions.

```sh
TAB_CAPTURE_HEADED=1 npm run test:extension -- tests/extension/shared-tab-capture.spec.js
npm run test:extension -- tests/extension/graph.spec.js -g 'fresh install and Reset|wide editor'
npm run test:extension -- tests/extension/targets.spec.js -g 'native tab capture and permitted microphone|microphone has an explicit'
# On main
npm run test:extension -- tests/extension/targets.spec.js -g 'native tab capture and permitted microphone'
```

The standalone Chromium palette check also passed. It used a local static
server rooted at `web/`, with `ASR_BASE_URL` set to its loopback URL.

```sh
npm run test:browser -- tests/browser/graph-quick-add.spec.js --project=chromium \
  --grep 'eight flat sorted categories'
```

## macOS desktop

Use the [Apple Silicon build setup](../desktop.md#apple-silicon-macos).

```sh
npm run build:desktop
mkdir -p dist/verify-macos
tar -xzf dist/my-audio-to-text-macos-arm64.tar.gz -C dist/verify-macos
bundle="$PWD/dist/verify-macos/My Audio to Text.app"
codesign --verify --deep --strict "$bundle"
codesign --verify --strict "$bundle/Contents/MacOS/playback-audio"
DESKTOP_TEST_SHORTCUT='Control+Alt+Super+F10' \
  DESKTOP_TEST_BINARY="$bundle/Contents/MacOS/my-audio-to-text" \
  npm run test:desktop -- --test-name-pattern='macOS package launches|packaged desktop extracts|packaged desktop exports|packaged desktop delivers'
```

The extracted, ad-hoc-signed arm64 app passed all 11 reported tests with the
shortcut override. The native fixture check returned the expected Screen
Recording permission error. Successful ScreenCaptureKit PCM capture was
blocked by unavailable permission. The opt-in native editor and real-model
tests were outside the focused selection.

```sh
node --input-type=module <<'JS'
import { PlaybackCapture } from './desktop/playback-capture.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
let signal = 0;
const helper = './dist/verify-macos/My Audio to Text.app/Contents/MacOS/playback-audio';
const source = new PlaybackCapture(helper, (id, data) => {
  signal += data.filter(x => Math.abs(x) > 0.002).length;
  source.acknowledge(id);
}, (_, error) => assert.fail(error));
try {
  await source.start('fixture');
  await promisify(execFile)('/usr/bin/afplay', ['tests/desktop/fixtures/konnichiwa.wav']);
  await new Promise(resolve => setTimeout(resolve, 500));
  assert(signal > 1000, 'Expected audible fixture PCM');
} catch (error) {
  console.log(error.message);
  if (!/Screen.*Recording|permission|capture did not start/i.test(error.message)) throw error;
  process.exitCode = 2;
} finally {
  await source.stop();
}
JS
```

Review used the default shortcut. Live Cancel passed. The Subgraph case
passed on its own after an Electron launch timeout in the combined run.
The package launch and shortcut case failed on its startup assertion on
both revisions.

```sh
npm run test:desktop -- --test-name-pattern='packaged desktop extracts a Subgraph|macOS package launches|macOS Live Cancel clears'
npm run test:desktop -- --test-name-pattern='packaged desktop extracts a Subgraph'
# On main
npm run test:desktop -- --test-name-pattern='packaged desktop extracts a Subgraph|macOS package launches'
```

## Linux X11 desktop

Use the [Debian arm64 Docker X11 environment](../desktop.md#automated-checks),
with PulseAudio, Xvfb, Openbox, and trayer. Inside that environment, run the
packaged tests.

```sh
npm ci
npm ci --prefix desktop
npm exec --prefix desktop -- install-electron
npm run build:desktop
mkdir -p dist/verify
tar -xzf dist/my-audio-to-text-linux-arm64.tar.gz -C dist/verify
export DESKTOP_TEST_BINARY="$PWD/dist/verify/my-audio-to-text/my-audio-to-text"
npm run test:desktop -- --test-name-pattern='packaged X11 Playback Audio|packaged desktop extracts|packaged app uses the real tray'
npm run test:desktop -- --test-name-pattern='packaged X11 Playback Audio'
```

The three packaged tests passed during implementation. The review reran the
Playback Audio case with a known speech fixture routed to a separate default
sink. It passed and checked the mono 16 kHz monitor stream, transcript delivery
through fixture ASR, and cleanup after Stop and monitor removal. A helper check
with `PULSE_SERVER=unix:/nonexistent-output-server` returned the expected
connection error. The wider desktop suite and real ASR were outside this
selection.

A separate helper check captured 80,800 samples, including 27,120 with
amplitude above 0.002, through PipeWire 0.3.65. To reproduce, use
`pipewire`, `pipewire-pulse`, and `wireplumber` in a disposable D-Bus
session. After `pactl info` reports the PipeWire server, run:

```sh
pactl load-module module-null-sink sink_name=fixture rate=48000 channels=2
# Wait for pactl get-default-sink to report fixture.
cc -O2 -Wall -Wextra -Werror desktop/linux-playback.c -o /tmp/playback-audio \
  $(pkg-config --cflags --libs libpulse)
node --input-type=module <<'JS'
import { PlaybackCapture } from './desktop/playback-capture.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
let samples = 0, nonzero = 0;
const capture = new PlaybackCapture('/tmp/playback-audio', (id, data) => {
  samples += data.length;
  nonzero += data.filter(x => Math.abs(x) > 0.002).length;
  capture.acknowledge(id);
}, (_, error) => assert.fail(error));
await capture.start('pipewire-test');
try {
  await promisify(execFile)('paplay', ['--device=fixture', 'tests/desktop/fixtures/konnichiwa.wav']);
  await new Promise(resolve => setTimeout(resolve, 500));
  assert(samples >= 16000 && nonzero > 1000);
} finally {
  await capture.stop();
}
JS
```

## Android

Use JDK 17 and SDK platform and build-tools 35 as in the
[APK build guide](../android.md#build-and-install). Install the APK on a
dedicated arm64 API 36 Google emulator. Set `ANDROID_SERIAL` to its ADB serial
and leave `ANDROID_MOONSHINE_REAL` and `ANDROID_WASM_REAL` unset.

```sh
./android/gradlew -p android :app:assembleDebug :app:lintDebug
./android/gradlew -p android :app:testDebugUnitTest
apk=android/app/build/outputs/apk/debug/app-debug.apk
"$ANDROID_HOME/build-tools/35.0.0/apksigner" verify "$apk"
"$ANDROID_HOME/build-tools/35.0.0/zipalign" -c -P 16 4 "$apk"
python3 tests/android/check-apk.py "$apk"
"$ANDROID_HOME/platform-tools/adb" -s "$ANDROID_SERIAL" install -r "$apk"
ANDROID_PLAYBACK=1 node --test tests/android/emulator.test.mjs
ANDROID_PLAYBACK=1 node --test --test-name-pattern='eligible stereo playback' tests/android/emulator.test.mjs
```

Assemble, lint, signature, alignment, and APK inventory checks passed.
Gradle reported `NO-SOURCE` for JVM unit tests. The emulator playback case
passed both in the broader run and in isolation. It captured a 48 kHz stereo
fixture as mono 16 kHz PCM while the app was in the background and checked
consent denial, Stop, and projection revocation.

Two broader emulator cases failed on the PR and on `main`. Install the
`main` APK and use this selection to reproduce:

```sh
node --test --test-name-pattern='installed APK edits|voice keyboard observes' tests/android/emulator.test.mjs
```

- **Installed APK edits and persists a portable Subgraph, runs Live and reports model capabilities** did not observe the expected independent Android panel.
- **Voice keyboard observes the current editor selection and owns separate optional overlay windows** timed out waiting for the IME to appear in Android Settings.

The opt-in Japanese Moonshine and IfCondition emulator inference cases were
skipped. Physical Android devices and other emulator API levels were outside
this run. Calls, protected content, and apps that opt out remain subject to
[Android playback capture restrictions](../android.md#transcribe-playback-audio).

No post-merge verification is required.
