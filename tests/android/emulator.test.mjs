import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { chromium, expect } from '@playwright/test';
import { edge, graphNode, GRAPH_VERSION } from '../../extension/graph.js';

const serial = process.env.ANDROID_SERIAL;
const adb = process.env.ANDROID_HOME ? `${process.env.ANDROID_HOME}/platform-tools/adb` : 'adb';
const app = 'com.takahirox.myaudiototext';
const keyboard = `${app}/.VoiceKeyboard`;
const real = process.env.ANDROID_MOONSHINE_REAL === '1';
const xmlPath = '/sdcard/Download/my-audio-to-text-test.xml';
const command = (...args) => execFileSync(adb, ['-s', serial, ...args], { encoding: 'utf8', timeout: 20000 }).trim();

const node = (type, id, x, y, settings = {}) => {
  const spec = graphNode(type, id, x, y);
  Object.assign(spec.settings, settings);
  return spec;
};
const graph = (nodes, edges) => ({ version: GRAPH_VERSION, nodes, edges });
const shell = (...args) => command('shell', ...args);
function xml() {
  shell('uiautomator', 'dump', xmlPath);
  return command('exec-out', 'cat', xmlPath);
}
function tapNative(tag) {
  const bounds = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(tag);
  assert.ok(bounds, 'Native control bounds');
  const [, x1, y1, x2, y2] = bounds.map(Number);
  shell('input', 'tap', String(Math.round((x1 + x2) / 2)), String(Math.round((y1 + y2) / 2)));
}
function nativeNode(pattern) { return xml().match(/<node\b[^>]+>/g)?.find(tag => pattern.test(tag)); }

async function launch(t) {
  assert.match(serial || '', /^emulator-\d+$/, 'Use a dedicated ADB emulator via ANDROID_SERIAL.');
  shell('am', 'force-stop', app);
  shell('am', 'start', '-W', '-n', `${app}/.MainActivity`);
  const pid = shell('pidof', app);
  const port = command('forward', 'tcp:0', `localabstract:webview_devtools_remote_${pid}`);
  t.after(() => { command('forward', '--remove', 'tcp:' + port); });
  const url = `http://127.0.0.1:${port}`;
  await expect.poll(async () => {
    try { return (await (await fetch(url + '/json/list')).json()).length; }
    catch { return 0; }
  }).toBe(1);
  const browser = await chromium.connectOverCDP(url, { noDefaults: true });
  t.after(() => browser.close());
  const page = browser.contexts()[0].pages()[0];
  await expect(page.getByRole('article', { name: 'Japanese voice typing' })).toBeVisible();
  return page;
}

const view = page => page.evaluate(async () => (await import('/android/management-host.js')).host.get());
const phase = (page, expected) => expect.poll(async () => (await view(page)).session.phase).toBe(expected);
const add = (page, name, value) => page.evaluate(async ({ name, value }) =>
  (await import('/android/management-host.js')).host.add(name, value), { name, value });

async function chooseLive(page, id) {
  await page.getByRole('button', { name: 'Live', exact: true }).click();
  await page.locator('#live-graph').selectOption(id);
}

test('installed APK edits and persists a portable Subgraph, runs Live and reports model capabilities', {
  skip: !serial, timeout: 60000,
}, async t => {
  const page = await launch(t);
  assert.ok((await view(page)).library.graphs.some(entry => entry.name === 'Japanese voice typing'));
  const entry = await add(page, 'Portable formatter', graph([
    node('Text', 'source', 20, 50, { value: 'Android' }),
    node('Button', 'button', 20, 250, { label: 'Run formatter' }),
    node('Hold', 'hold', 310, 50),
    node('TextFormatter', 'format', 610, 60, { template: 'Hello {1}' }),
    node('TextFormatter', 'suffix', 890, 80, { template: '{1}!' }),
    node('Display', 'display', 1180, 50),
  ], [edge('source', 'value', 'hold', 'input'), edge('button', 'trigger', 'hold', 'trigger'),
    edge('hold', 'value', 'format', 'input1'), edge('format', 'text', 'suffix', 'input1'),
    edge('suffix', 'text', 'display', 'input1')]));
  await page.getByRole('article', { name: entry.name }).last().getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('button', { name: 'Select multiple' }).click();
  await page.getByRole('button', { name: 'Select format', exact: true }).click();
  await page.getByRole('button', { name: 'Select suffix', exact: true }).click();
  await page.getByRole('button', { name: 'Create Subgraph', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Create Subgraph' });
  await dialog.getByRole('button', { name: 'Create Subgraph', exact: true }).click();
  await expect(dialog).toBeHidden();
  const imported = await page.evaluate(async id => {
    const { host } = await import('/android/management-host.js');
    const { exportEntry } = await import('/extension/graph-library.js');
    const library = host.get().library;
    const parent = library.graphs.find(entry => entry.id === id);
    return host.importGraph('Imported formatter', JSON.parse(exportEntry(parent, library)));
  }, entry.id);
  assert.notEqual(imported.id, entry.id);
  assert.ok(imported.graph.nodes.some(node => node.type === 'Subgraph'));

  await page.reload();
  await chooseLive(page, imported.id);
  await page.locator('#start-live').click();
  await phase(page, 'running');
  await expect(page.getByRole('tabpanel')).toBeEmpty();
  await page.getByRole('button', { name: 'Run formatter' }).click();
  await expect(page.getByRole('tabpanel')).toContainText('Hello Android!');
  await page.locator('#stop-live').click();
  await phase(page, 'idle');

  const selected = await add(page, 'Selection and independent displays', graph([
    node('SelectedText', 'selection', 20, 30),
    node('Text', 'source', 20, 230, { value: 'Independent Android panel' }),
    node('FloatingDisplay', 'first', 450, 30),
    node('FloatingDisplay', 'second', 450, 230),
    node('Display', 'display', 750, 20),
  ], [edge('selection', 'text', 'display', 'input1'), edge('selection', 'text', 'first', 'text'),
    edge('source', 'value', 'second', 'text')]));
  await chooseLive(page, selected.id);
  await page.locator('#start-live').click();
  await phase(page, 'running');
  await page.locator('#android-selection').fill('Select Android text');
  await page.locator('#android-selection').evaluate(field => field.setSelectionRange(7, 14));
  await expect(page.getByRole('tabpanel')).toContainText('Android');
  assert.match(xml(), /text="Independent Android panel"/);
  assert.match(xml(), /text="Android"/);
  await page.locator('#android-selection').evaluate(field => field.setSelectionRange(7, 7));
  await expect(page.getByRole('tabpanel')).toBeEmpty();
  const cleared = xml();
  assert.doesNotMatch(cleared, /text="Android"/);
  assert.match(cleared, /text="Independent Android panel"/);
  await page.locator('#cancel-live').click();
  await phase(page, 'idle');
  assert.doesNotMatch(xml(), /text="Independent Android panel"/);

  const features = await page.evaluate(async () => (await import('/android/capabilities.js')).capabilities());
  assert.ok(features.secure && features.cache && features.wasm);
  console.log('WebView Worker capabilities', features);
  if (!features.webgpu) {
    const gpu = await add(page, 'GPU boundary', graph([
      node('Text', 'source', 20, 20, { value: 'Local test' }),
      node('TextProcessingLfm2', 'model', 310, 20), node('Display', 'display', 620, 20),
    ], [edge('source', 'value', 'model', 'input1'), edge('model', 'result', 'display', 'input1')]));
    await chooseLive(page, gpu.id);
    await page.locator('#start-live').click();
    await expect(page.locator('#errors')).toContainText('no WebGPU adapter');
  }
  assert.equal(await page.evaluate(async () => (await fetch('/model-asset?source='
    + encodeURIComponent('https://example.com/different-model'))).status), 404);
});

async function openSettingsEditor() {
  shell('am', 'start', '-W', '-a', 'android.settings.SETTINGS');
  const searchBar = nativeNode(/resource-id="com\.android\.settings:id\/search_bar_title"/);
  if (searchBar) tapNative(searchBar);
  await expect.poll(() => !!nativeNode(/class="android\.widget\.EditText"/)).toBe(true);
  tapNative(nativeNode(/class="android\.widget\.EditText"/));
  await expect.poll(() => /mIsInputViewShown=true/.test(shell('dumpsys', 'input_method'))).toBe(true);
}

function keyboardButton(x) {
  // Default portrait Google APIs/Play Store emulator with gesture navigation.
  const height = Number(shell('wm', 'size').match(/\d+x(\d+)/g).at(-1).split('x')[1]);
  const density = Number(shell('wm', 'density').match(/\d+/g).at(-1)) / 160;
  shell('input', 'tap', String(Math.round(x * density)), String(height - Math.round(62 * density)));
}

test('voice keyboard observes the current editor selection and owns separate optional overlay windows', {
  skip: !serial, timeout: 60000,
}, async t => {
  const page = await launch(t);
  const selected = await add(page, 'Keyboard selection and overlays', graph([
    node('SelectedText', 'selection', 20, 30),
    node('Text', 'source', 20, 230, { value: 'Independent overlay' }),
    node('FloatingDisplay', 'first', 450, 30),
    node('FloatingDisplay', 'second', 450, 230),
    node('Display', 'display', 750, 20),
  ], [edge('selection', 'text', 'display', 'input1'), edge('selection', 'text', 'first', 'text'),
    edge('source', 'value', 'second', 'text')]));
  await page.evaluate(async id => (await import('/android/management-host.js')).host.select(id), selected.id);
  const oldKeyboard = shell('settings', 'get', 'secure', 'default_input_method');
  shell('ime', 'enable', keyboard);
  shell('ime', 'set', keyboard);
  t.after(() => { if (oldKeyboard !== 'null') shell('ime', 'set', oldKeyboard); });
  const overlayCount = () => (shell('dumpsys', 'window', 'windows').match(
    /Window #\d+ Window\{[^\n]*My Audio to Text floating display/g) || []).length;
  shell('appops', 'set', app, 'SYSTEM_ALERT_WINDOW', 'deny');
  t.after(() => shell('appops', 'set', app, 'SYSTEM_ALERT_WINDOW', 'default'));
  await openSettingsEditor();
  shell('input', 'keycombination', '113', '29');
  shell('input', 'text', 'SelectionFixture');
  shell('input', 'keycombination', '113', '29');
  keyboardButton(50);
  await phase(page, 'running');
  await expect.poll(async () => (await view(page)).items[0]?.item).toBe('SelectionFixture');
  assert.equal(overlayCount(), 0);
  keyboardButton(130);
  await phase(page, 'idle');

  shell('appops', 'set', app, 'SYSTEM_ALERT_WINDOW', 'allow');
  keyboardButton(50);
  await phase(page, 'running');
  await expect.poll(overlayCount).toBe(2);
  shell('input', 'keyevent', 'KEYCODE_MOVE_END');
  await expect.poll(async () => (await view(page)).items[0]?.item).toBe('');
  await expect.poll(overlayCount).toBe(1);
  keyboardButton(130);
  await phase(page, 'idle');
  await expect.poll(overlayCount).toBe(0);
});

test('voice keyboard flushes buffered generic TEXT on an editor connection without another graph delivery', {
  skip: !serial, timeout: 120000,
}, async t => {
  const page = await launch(t);
  const nodes = [node('Text', 'initial', 0, 0, { value: 'A' }),
    node('TextFormatter', 'format', 600, 150, { template: '{1}{2}{3}{4}{5}', inputCount: 5 }),
    node('FocusedInputTextOutputNode', 'focused', 700, 0), node('Display', 'display', 700, 300)];
  const edges = [edge('initial', 'value', 'format', 'input1'), edge('format', 'text', 'focused', 'text'), edge('format', 'text', 'display', 'input1')];
  for (const [index, value] of ['B', 'C', 'D', 'E'].entries()) {
    const y = 150 + index * 150;
    nodes.push(node('Text', `source-${value}`, 0, y, { value }), node('Button', `button-${value}`, 200, y), node('Hold', `hold-${value}`, 430, y));
    edges.push(edge(`source-${value}`, 'value', `hold-${value}`, 'input'), edge(`button-${value}`, 'trigger', `hold-${value}`, 'trigger'),
      edge(`hold-${value}`, 'value', 'format', `input${index + 2}`));
  }
  const entry = await add(page, 'Keyboard buffer fixture', graph(nodes, edges));
  await page.evaluate(async id => (await import('/android/management-host.js')).host.select(id), entry.id);
  const oldKeyboard = shell('settings', 'get', 'secure', 'default_input_method');
  shell('ime', 'enable', keyboard);
  shell('ime', 'set', keyboard);
  t.after(() => { if (oldKeyboard !== 'null') shell('ime', 'set', oldKeyboard); });

  const press = value => page.evaluate(async value => {
    const { host } = await import('/android/management-host.js');
    await host.press(host.get().session.id, `button-${value}`);
  }, value);
  const editorText = () => nativeNode(/class="android\.widget\.EditText"/)?.match(/\btext="([^"]*)"/)?.[1] || '';
  await openSettingsEditor();
  shell('input', 'keycombination', '113', '29');
  shell('input', 'keyevent', 'KEYCODE_DEL');
  keyboardButton(50);
  await phase(page, 'running');
  await expect.poll(editorText).toBe('A');

  shell('input', 'keyevent', 'KEYCODE_HOME');
  await expect.poll(() => /mInputShown=false/.test(shell('dumpsys', 'input_method'))).toBe(true);
  await press('B'); await press('C');
  await expect.poll(async () => (await view(page)).session.waitingForInput).toBe(true);
  await expect.poll(async () => (await view(page)).items.some(item => item.item === 'ABC')).toBe(true);
  await openSettingsEditor();
  await expect.poll(editorText).toMatch(/ABABC/);
  await expect.poll(async () => (await view(page)).session.waitingForInput).toBe(false);
  await press('D');
  await expect.poll(editorText).toMatch(/ABABCABCD/);

  shell('input', 'keyevent', 'KEYCODE_HOME');
  await expect.poll(() => /mInputShown=false/.test(shell('dumpsys', 'input_method'))).toBe(true);
  await press('E');
  await expect.poll(async () => (await view(page)).session.waitingForInput).toBe(true);
  await page.evaluate(async () => (await import('/android/management-host.js')).host.stop());
  await phase(page, 'idle');
  assert.equal((await view(page)).session.retainedText, 'ABCDE');
  await openSettingsEditor();
  assert.doesNotMatch(editorText(), /E/);

  keyboardButton(50);
  await phase(page, 'running');
  shell('input', 'keyevent', 'KEYCODE_HOME');
  await expect.poll(() => /mInputShown=false/.test(shell('dumpsys', 'input_method'))).toBe(true);
  await press('B');
  await expect.poll(async () => (await view(page)).session.waitingForInput).toBe(true);
  await page.evaluate(async () => (await import('/android/management-host.js')).host.cancel());
  await phase(page, 'idle');
  assert.equal((await view(page)).session.retainedText, '');
  await openSettingsEditor();
  assert.doesNotMatch(editorText(), /AB$/);
});

test('native microphone foreground service and Japanese inference commit twice to an external IME field while offline', {
  skip: !serial || !real, timeout: 240000,
}, async t => {
  shell('pm', 'revoke', app, 'android.permission.RECORD_AUDIO');
  shell('pm', 'clear-permission-flags', app, 'android.permission.RECORD_AUDIO', 'user-set', 'user-fixed');
  const page = await launch(t);
  const defaultGraph = (await view(page)).library.graphs.find(entry => entry.name === 'Japanese voice typing');
  await page.evaluate(async id => (await import('/android/management-host.js')).host.select(id), defaultGraph.id);
  await page.getByRole('button', { name: 'Models', exact: true }).click();
  await page.locator('#model-picker').selectOption('moonshine-small-ja');
  await expect.poll(async () => await page.locator('#model-status').textContent()).toMatch(/^(Ready|Not downloaded)$/);
  if (await page.locator('#model-status').textContent() !== 'Ready') {
    await page.locator('#prepare').click();
    await expect(page.locator('#model-status')).toHaveText('Ready', { timeout: 180000 });
  }

  const oldKeyboard = shell('settings', 'get', 'secure', 'default_input_method');
  shell('ime', 'enable', keyboard);
  shell('ime', 'set', keyboard);
  t.after(() => { if (oldKeyboard !== 'null') shell('ime', 'set', oldKeyboard); });
  await openSettingsEditor();
  keyboardButton(50);
  const deny = /resource-id="[^"]*permission_deny_button"/;
  await expect.poll(() => Boolean(nativeNode(deny)), { timeout: 15000 }).toBe(true);
  tapNative(nativeNode(deny));
  await expect.poll(async () => (await view(page)).session.error).toContain('Microphone access was denied');
  assert.doesNotMatch(shell('dumpsys', 'activity', 'services', app), /isForeground=true/);
  shell('pm', 'grant', app, 'android.permission.RECORD_AUDIO');
  shell('svc', 'wifi', 'disable');
  shell('svc', 'data', 'disable');
  t.after(() => { shell('svc', 'wifi', 'enable'); shell('svc', 'data', 'enable'); });
  await openSettingsEditor();
  shell('input', 'keycombination', '113', '29');
  shell('input', 'keyevent', 'KEYCODE_DEL');
  await page.evaluate(() => {
    const dispatch = window.androidEvent;
    window.nativePcmFrames = 0;
    window.androidEvent = (type, json) => {
      if (type === 'pcm') window.nativePcmFrames++;
      dispatch(type, json);
    };
  });
  keyboardButton(50);
  await expect.poll(async () => (await view(page)).session.phase, { timeout: 20000 }).toBe('running');
  assert.match(shell('dumpsys', 'activity', 'services', app), /isForeground=true/);
  await expect.poll(() => page.evaluate(() => window.nativePcmFrames)).toBeGreaterThan(0);

  const wav = await readFile('tests/fixtures/moonshine-japanese.wav');
  const data = wav.indexOf('data');
  const pcm = wav.subarray(data + 8, data + 8 + wav.readUInt32LE(data + 4));
  const frames = [];
  for (let i = 0; i < pcm.length; i += 3200) frames.push(pcm.subarray(i, i + 3200).toString('base64'));
  const { id } = (await view(page)).session;
  for (let count = 1; count <= 2; count++) {
    await page.evaluate(({ id, frames }) => {
      for (const frame of frames) window.androidEvent('pcm', JSON.stringify([[id, frame]]));
    }, { id, frames });
    await expect.poll(() => (nativeNode(/class="android\.widget\.EditText"/)?.match(/東京で会議/g) || []).length,
      { timeout: 15000 }).toBe(count);
  }
  assert.equal((await view(page)).session.phase, 'running');
  keyboardButton(130);
  await phase(page, 'idle');
  await expect.poll(() => shell('dumpsys', 'activity', 'services', app)).not.toContain('isForeground=true');
  const finalText = nativeNode(/class="android\.widget\.EditText"/);
  await page.evaluate(({ id, frames }) => {
    for (const frame of frames) window.androidEvent('pcm', JSON.stringify([[id, frame]]));
  }, { id, frames });
  await pause(300);
  assert.equal(nativeNode(/class="android\.widget\.EditText"/), finalText);
});

test('shared IfCondition CPU Worker verifies, runs and deletes its pinned Android cache', {
  skip: !serial || process.env.ANDROID_WASM_REAL !== '1', timeout: 90000,
}, async t => {
  const page = await launch(t);
  await page.getByRole('button', { name: 'Models', exact: true }).click();
  await page.locator('#model-picker').selectOption('if-condition');
  await expect(page.locator('#model-status')).toHaveText(/^(Ready|Not downloaded)$/);
  if (await page.locator('#model-status').textContent() !== 'Ready') {
    await page.evaluate(async () => {
      const { host } = await import('/android/management-host.js');
      const attempt = host.model('modelPrepare', 'if-condition');
      await host.model('modelCancel', 'if-condition');
      await attempt;
    });
    await expect(page.locator('#model-status')).toHaveText('Canceled');
    await page.locator('#prepare').click();
    await expect(page.locator('#model-status')).toHaveText('Ready', { timeout: 45000 });
  }
  shell('svc', 'wifi', 'disable');
  shell('svc', 'data', 'disable');
  t.after(() => { shell('svc', 'wifi', 'enable'); shell('svc', 'data', 'enable'); });
  const text = 'What time does the meeting begin?';
  const entry = await add(page, 'Local CPU condition', graph([
    node('Text', 'source', 20, 20, { value: text }),
    node('IfCondition', 'condition', 280, 20),
    node('Display', 'yes', 560, 20), node('Display', 'no', 560, 220),
  ], [edge('source', 'value', 'condition', 'text'), edge('condition', 'yes', 'yes', 'input1'),
    edge('condition', 'no', 'no', 'input1')]));
  await chooseLive(page, entry.id);
  await page.locator('#start-live').click();
  await phase(page, 'running');
  await expect(page.locator('#displays')).toContainText(text, { timeout: 15000 });
  assert.equal((await view(page)).items.filter(item => item.item === text).length, 1);
  await page.locator('#stop-live').click();
  await phase(page, 'idle');
  await page.getByRole('button', { name: 'Models', exact: true }).click();
  await expect(page.locator('#delete-model')).toBeEnabled();
  await page.locator('#delete-model').click();
  await expect(page.locator('#model-status')).toHaveText('Not downloaded');
});

test('Android authorizes, captures eligible stereo playback in the background, stops and handles revocation', {
  skip: !serial || process.env.ANDROID_PLAYBACK !== '1', timeout: 120000,
}, async t => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'android-playback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sdk = process.env.ANDROID_HOME;
  const androidJar = join(sdk, 'platforms/android-35/android.jar');
  const build = (tool, ...args) => execFileSync(join(sdk, 'build-tools/35.0.0', tool), args);
  const manifest = join(dir, 'AndroidManifest.xml');
  const apk = join(dir, 'fixture.apk');
  await writeFile(manifest, `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="fixture.playback">
    <uses-sdk android:minSdkVersion="34" android:targetSdkVersion="35"/>
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE"/>
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION"/>
    <application android:label="Stereo playback fixture" android:allowAudioPlaybackCapture="true">
      <activity android:name=".PlaybackFixture" android:exported="true"/>
      <service android:name=".PlaybackFixture$ReplacementProjection" android:exported="false" android:foregroundServiceType="mediaProjection"/>
    </application>
  </manifest>`);
  execFileSync('javac', ['--release', '17', '-cp', androidJar, '-d', dir, 'tests/android/playback-fixture/PlaybackFixture.java']);
  build('d8', '--lib', androidJar, '--min-api', '34', '--output', dir,
    join(dir, 'fixture/playback/PlaybackFixture.class'), join(dir, 'fixture/playback/PlaybackFixture$ReplacementProjection.class'));
  build('aapt2', 'link', '-I', androidJar, '--manifest', manifest, '-o', apk);
  execFileSync('zip', ['-q', apk, 'classes.dex'], { cwd: dir });
  build('apksigner', 'sign', '--ks', join(process.env.HOME, '.android/debug.keystore'),
    '--ks-pass', 'pass:android', apk);
  command('install', '-r', apk);
  t.after(() => command('uninstall', 'fixture.playback'));

  const page = await launch(t);
  shell('pm', 'grant', app, 'android.permission.RECORD_AUDIO');
  const entry = await add(page, 'Stereo playback test', graph([
    node('PlaybackAudio', 'source', 20, 50), node('SpeechToTextMoonshineSmallJa', 'asr', 300, 50),
    node('TextAccumulator', 'history', 620, 50), node('Display', 'display', 900, 50),
  ], [edge('source', 'audio', 'asr', 'audio'), edge('asr', 'final', 'history', 'append'),
    edge('history', 'text', 'display', 'input1')]));
  // Keep the device capture real and substitute ASR at the model bridge.
  await page.evaluate(() => {
    const original = window.AndroidHost;
    const emit = (name, values) => window.androidEvent(name, JSON.stringify([values]));
    window.testCapture = { frames: 0, mono: false, stereoSignal: false, microphone: false };
    const dispatch = window.androidEvent;
    window.androidEvent = (name, values) => {
      if (name === 'pcm') window.testCapture.microphone = true;
      if (name === 'playbackPcm') {
        const [[, pcm]] = JSON.parse(values);
        window.testCapture.frames++;
        window.testCapture.mono ||= atob(pcm).length === 3200;
      }
      dispatch(name, values);
    };
    Object.defineProperty(window, 'AndroidHost', { configurable: true, value: {
      request(payload) {
        const [request, action, args] = JSON.parse(payload);
        if (action === 'moonshineModel') {
          emit('reply', [request, { state: 'Ready' }, null]);
          return;
        }
        if (action !== 'moonshine') return original.request(payload);
        emit('reply', [request, null, null]);
        const [, worker, , message] = args;
        const { type, session, sequence } = message;
        if (type === 'load') emit('moonshine', [worker, { type: 'ready' }]);
        if (type === 'audio') {
          const pcm = new Float32Array(Uint8Array.from(atob(message.audio), c => c.charCodeAt(0)).buffer);
          const power = hz => {
            let sine = 0, cosine = 0;
            for (let i = 0; i < pcm.length; i++) {
              const phase = 2 * Math.PI * hz * i / 16000;
              sine += pcm[i] * Math.sin(phase);
              cosine += pcm[i] * Math.cos(phase);
            }
            return Math.hypot(sine, cosine) / pcm.length;
          };
          window.testCapture.stereoSignal ||= power(440) > .025 && power(880) > .025;
          emit('moonshine', [worker, { type: 'consumed', session, sequence }]);
        }
        if (type === 'stop') {
          if (window.testCapture.stereoSignal) emit('moonshine', [worker, { type: 'final', session, id: 0, text: 'Stereo fixture heard' }]);
          emit('moonshine', [worker, { type: 'stopped', session }]);
        }
      },
    } });
  });
  await chooseLive(page, entry.id);
  const start = () => page.locator('#start-live').click();
  const projectionButton = async pattern => {
    await expect.poll(() => Boolean(nativeNode(pattern)), { timeout: 15000 }).toBe(true);
    tapNative(nativeNode(pattern));
  };
  const share = /resource-id="android:id\/button1"|text="(?:Start now|Start recording|Share screen)"/i;
  const activeProjection = () => shell('dumpsys', 'media_projection').includes(app);
  await start();
  await projectionButton(/resource-id="android:id\/button2"|text="Cancel"/);
  await expect.poll(async () => (await view(page)).session.error).toContain('denied or canceled');
  assert.equal(activeProjection(), false);
  await start();
  await projectionButton(share);
  await phase(page, 'running');
  assert.match(shell('dumpsys', 'activity', 'services', app), /PlaybackRecordingService/);
  assert.equal(activeProjection(), true);
  shell('am', 'start', '-W', '-n', 'fixture.playback/.PlaybackFixture');
  await expect.poll(() => page.evaluate(() => window.testCapture.stereoSignal), { timeout: 12000 }).toBe(true);
  assert.deepEqual(await page.evaluate(() => ({ ...window.testCapture, frames: window.testCapture.frames > 0 })),
    { frames: true, mono: true, stereoSignal: true, microphone: false });
  shell('am', 'start', '-W', '-n', `${app}/.MainActivity`);
  await page.locator('#stop-live').click();
  await phase(page, 'idle');
  await expect(page.getByRole('tabpanel')).toContainText('Stereo fixture heard');
  assert.equal(activeProjection(), false);

  await start();
  await projectionButton(share);
  await phase(page, 'running');
  shell('am', 'start', '-W', '-n', 'fixture.playback/.PlaybackFixture', '--ez', 'replaceProjection', 'true', '--activity-clear-top');
  await projectionButton(share);
  await phase(page, 'idle');
  await expect.poll(async () => (await view(page)).session.error).toMatch(/revoked playback capture|stopped capturing playback audio/);
  await expect.poll(activeProjection).toBe(false);
});
