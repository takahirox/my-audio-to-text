import { latestView } from './execution-view.js';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { _electron, expect } from '@playwright/test';
import { edge, GRAPH_VERSION, graphNode } from '../../extension/graph.js';
import { defaultDesktopGraph } from '../../desktop/graph.js';
import { streamingTtsWorkerFixture, textProcessingWorkerFixture } from '../fixtures/inference-workers.js';
import { moonshineWorkerFixture } from '../fixtures/moonshine-worker.js';
import { observeSpeaker } from '../fixtures/speaker-observer.js';
import { connectMcp, runCli } from '../graph-tool-client.js';
import { prepareInferenceFixtures } from './graph-inference-fixture.js';

const executable = process.platform === 'darwin'
  ? 'dist/desktop/My Audio to Text.app/Contents/MacOS/my-audio-to-text'
  : 'dist/desktop/my-audio-to-text';
const binary = resolve(process.env.DESKTOP_TEST_BINARY || executable);
const spec = (type, id, settings = {}, x = 20, y = 20) => {
  const node = graphNode(type, id, x, y);
  Object.assign(node.settings, settings);
  return node;
};
const graph = (nodes, edges) => ({ version: GRAPH_VERSION, nodes, edges });
function modelGraph(type, settings = {}) {
  const speech = type.startsWith('SpeechToText'), text = type.startsWith('TextProcessing');
  const streaming = type.endsWith('Streaming'), clip = ['Kokoro', 'Supertonic3'].includes(type);
  const source = speech ? spec('MicrophoneAudio', 'source') : spec('Text', 'source', { value: 'Test input' });
  const sink = spec(streaming ? 'SpeakerOutput' : clip ? 'AudioOutput' : 'Display', 'output', speech ? { inputCount: 2 } : {});
  const output = speech ? 'final' : text ? 'result' : streaming ? 'stream' : clip ? 'audio' : type === 'IfCondition' ? 'yes' : 'text';
  return graph([source, spec(type, 'model', settings), sink], [
    edge('source', speech ? 'audio' : 'value', 'model', speech ? 'audio' : text ? 'input1' : 'text'),
    edge('model', output, 'output', streaming || clip ? 'audio' : 'input1'),
    ...(speech ? [edge('model', 'provisional', 'output', 'input2')] : []),
  ]);
}

const get = page => latestView(page);
const phase = async (page, expected) => {
  await expect.poll(async () => (await get(page)).session.phase).toBe(expected);
};
const addLive = async (page, name, graph) => {
  const entry = await page.evaluate(({ name, graph }) => window.desktop.add(name, graph), { name, graph });
  await page.getByRole('button', { name: 'Run graphs', exact: true }).click();
  await page.locator('#live-graph').selectOption(entry.id);
  return entry;
};

async function launch(t, existingProfile, socket = '') {
  const dir = await mkdtemp(join(tmpdir(), 'desktop-graph-parity-'));
  const app = await _electron.launch({
    env: { ...process.env, MAT_GRAPH_SOCKET: socket },
    executablePath: binary, args: ['--user-data-dir=' + (existingProfile || dir)], chromiumSandbox: true, timeout: 30000,
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const url = 'local-voice://desktop/desktop/';
  const pages = () => app.windows();
  const management = () => pages().find(page => page.url() === url + 'management.html');
  const runtime = () => pages().find(page => page.url() === url + 'runtime.html');
  await expect.poll(() => Boolean(management() && runtime())).toBe(true);
  const page = management();
  await expect(page.getByRole('heading', { name: 'Saved graphs' })).toBeVisible();
  return { app, page, runtime: runtime(), dir };
}

test('packaged desktop publishes CLI and MCP saves to the same Graph Library', { timeout: 45000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mat-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socket = join(dir, 'app.sock');
  const { page } = await launch(t, undefined, socket);
  const example = 'docs/examples/japanese-dictation.json';
  const proposal = JSON.parse(await readFile(example));
  const before = (await get(page)).library;
  await expect.poll(async () => (await runCli(socket, 'live', 'list')).graphs.length).toBe(before.graphs.length);
  const saved = await runCli(socket, 'live', 'create', 'Dictation via CLI', example);
  await expect(page.getByRole('article', { name: saved.name })).toBeVisible();
  const client = await connectMcp(t, socket);
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  assert.deepEqual((await call('get_graph', { id: saved.id })).graph, proposal);
  proposal.nodes.find(node => node.type === 'Button').settings.label = 'Correct';
  const updated = await call('update_graph', { id: saved.id, revision: saved.revision, graph: proposal });
  const created = await call('create_graph', { name: 'Dictation via MCP', graph: proposal });
  await expect(page.getByRole('article', { name: created.name })).toBeVisible();
  const { library, session } = await get(page);
  assert.equal(session.phase, 'idle');
  assert.equal(library.selected, before.selected);
  assert.deepEqual(library.shortcuts, before.shortcuts);
  assert.notEqual(updated.revision, saved.revision);
  for (const entry of [updated, created]) {
    assert.deepEqual(library.graphs.find(item => item.id === entry.id), { ...entry, graph: proposal });
  }
});

test('packaged desktop extracts a Subgraph and runs Button, Hold and structured keyed history', { timeout: 45000 }, async t => {
  const { page } = await launch(t);
  const source = graph([
    spec('Text', 'left', { value: 'Before' }, 20, 20),
    spec('Text', 'right', { value: '<b>After</b>' }, 20, 170),
    spec('Number', 'key', { value: 42 }, 20, 320),
    spec('Button', 'action', { label: 'Show held text' }, 20, 450),
    spec('Hold', 'hold', {}, 270, 220),
    spec('KeyedTextPair', 'pair', {}, 540, 25),
    spec('KeyedPairedTextAccumulator', 'history', {}, 800, 25),
    spec('Display', 'view', {}, 1070, 25),
  ], [
    edge('left', 'value', 'pair', 'input1'), edge('key', 'value', 'pair', 'id1'),
    edge('key', 'value', 'pair', 'id2'), edge('right', 'value', 'hold', 'input'),
    edge('action', 'trigger', 'hold', 'trigger'), edge('hold', 'value', 'pair', 'input2'),
    edge('pair', 'pair', 'history', 'pair'), edge('history', 'pairs', 'view', 'input1'),
  ]);
  const entry = await page.evaluate(value => window.desktop.add('Action history', value), source);
  await page.getByRole('article', { name: entry.name, exact: true }).getByRole('button', { name: 'Edit' }).click();
  await page.locator('[data-node="pair"] .graph-heading').click();
  await page.locator('[data-node="history"] .graph-heading').click({ modifiers: ['Shift'] });
  await page.getByRole('button', { name: 'Create Subgraph', exact: true }).click();
  await page.getByRole('dialog', { name: 'Create Subgraph' }).getByRole('button', { name: 'Create Subgraph', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Create Subgraph' })).toBeHidden();
  const definitions = (await get(page)).library.graphs;
  const parent = definitions.find(candidate => candidate.id === entry.id);
  assert.equal(parent.graph.nodes.filter(node => node.type === 'Subgraph').length, 1);
  assert.equal(definitions.filter(candidate => candidate.kind === 'subgraph').length, 1);

  await page.getByRole('button', { name: 'Back to graphs' }).click();
  await page.getByRole('button', { name: 'Run graphs', exact: true }).click();
  await page.locator('#live-graph').selectOption(entry.id);
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await phase(page, 'running');
  const panel = page.getByRole('tabpanel');
  await expect(panel).toContainText('Before');
  await expect(panel).not.toContainText('After');
  await page.getByRole('button', { name: 'Show held text' }).click();
  await expect(panel).toContainText('<b>After</b>');
  assert.deepEqual((await get(page)).items[0].item, [{ id: 42, first: 'Before', second: '<b>After</b>' }]);
  const old = (await get(page)).session.id;
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await phase(page, 'idle');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await phase(page, 'running');
  await page.evaluate(id => window.desktop.press(id, 'action'), old);
  await expect(panel).not.toContainText('After');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await phase(page, 'idle');
});

test('packaged X11 Playback Audio transcribes a PulseAudio monitor fixture and releases it', {
  skip: process.platform !== 'linux', timeout: 45000,
}, async t => {
  const { app, page, runtime } = await launch(t);
  const tap = (...args) => execFileSync('pactl', args, { encoding: 'utf8' }).trim();
  const previous = tap('get-default-sink');
  const sink = 'playback_fixture';
  const module = tap('load-module', 'module-null-sink', 'sink_name=' + sink, 'rate=48000', 'channels=2');
  tap('set-default-sink', sink);
  let removed = false;
  t.after(() => {
    tap('set-default-sink', previous);
    if (!removed) tap('unload-module', module);
  });
  const source = graph([
    spec('PlaybackAudio', 'playback'), spec('SpeechToTextMoonshineMediumEn', 'speech'),
    spec('TextAccumulator', 'history'), spec('Display', 'output'),
  ], [
    edge('playback', 'audio', 'speech', 'audio'), edge('speech', 'final', 'history', 'append'),
    edge('history', 'text', 'output', 'input1'),
  ]);
  await prepareInferenceFixtures(app, runtime, [{
    graph: source, key: 'moonshine-medium-en', manifest: 'moonshine-medium-en',
    worker: 'moonshine-medium', script: moonshineWorkerFixture({ final: 'Fixture from the output monitor' }),
  }]);
  await addLive(page, 'Playback fixture', source);
  const start = () => page.getByRole('button', { name: 'Start', exact: true }).click();
  const sources = () => tap('list', 'short', 'source-outputs');
  const idleSources = sources();
  await start();
  await phase(page, 'running');
  const monitorIndex = tap('list', 'short', 'sources').split('\n')
    .find(line => line.split('\t')[1] === sink + '.monitor').split('\t')[0];
  assert.ok(sources().split('\n').some(line => {
    const [, source, , , format] = line.split('\t');
    return source === monitorIndex && format === 'float32le 1ch 16000Hz';
  }));
  await promisify(execFile)('paplay', ['--device=' + sink, 'tests/desktop/fixtures/konnichiwa.wav']);
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await phase(page, 'idle');
  await expect(page.getByRole('tabpanel')).toHaveText('Fixture from the output monitor');
  await expect.poll(sources).toBe(idleSources);

  await start();
  await phase(page, 'running');
  tap('unload-module', module);
  removed = true;
  await phase(page, 'idle');
  await expect.poll(async () => (await get(page)).session.error).toMatch(/playback|output monitor/i);
  await expect.poll(sources).toBe(idleSources);
});

test('packaged desktop exports a Subgraph draft after Auto Save rejects it', { timeout: 30000 }, async t => {
  const { app, page, dir } = await launch(t);
  const definition = {
    ...graph([spec('Hold', 'hold')], []),
    interface: {
      inputs: [{ id: 'in1', name: 'Text', node: 'hold', port: 'input' }],
      outputs: [{ id: 'out1', name: 'Held text', node: 'hold', port: 'value' }],
    },
  };
  const entry = await page.evaluate(graph => window.desktop.add('Hold text', graph, 'subgraph'), definition);
  await page.getByRole('article', { name: entry.name, exact: true }).getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('textbox', { name: 'inputs in1 name' }).fill('');
  await expect(page.locator('#graph-state')).toHaveText('Save failed');

  const path = join(dir, 'draft.json');
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, path);
  await page.getByLabel('Graph actions', { exact: true }).click();
  await page.getByRole('button', { name: 'Export graph JSON', exact: true }).click();
  const expected = structuredClone(entry.graph);
  expected.interface.inputs[0].name = '';
  await expect.poll(() => readFile(path, 'utf8').then(JSON.parse).catch(() => null)).toEqual(expected);
  assert.deepEqual((await get(page)).library.graphs.find(candidate => candidate.id === entry.id), entry);
});

test('packaged desktop constructs each AI Node and loads each production Worker to its cache or capability boundary', {
  timeout: 45000,
}, async t => {
  const { runtime } = await launch(t);
  const models = [
    ['SpeechToTextMoonshineSmallJa', 'moonshine-small-ja-worker', 'moonshine-small-ja'],
    ['SpeechToTextMoonshineMediumEn', 'moonshine-medium-worker', 'moonshine-medium-en'],
    ['TranslateGemma4B', 'translategemma-worker', 'translategemma', { cacheOnly: true }],
    ['Plamo3Translate2B', 'plamo-worker', 'plamo-3-translate-2b', { cacheOnly: true }],
    ['TextProcessingLfm2', 'text-summary-worker', 'meeting-summary-lfm2', { processor: 'TextProcessingLfm2' }],
    ['TextProcessingQwen35', 'text-summary-worker', 'meeting-summary-qwen35', { processor: 'TextProcessingQwen35' }],
    ['IfCondition', 'if-condition-worker', 'if-condition', { condition: 'Is this a question?' }],
    ['Supertonic3', 'supertonic3-worker', 'supertonic3:F1', { cacheOnly: true, language: 'en', voice: 'F1' }],
    ['Kokoro', 'kokoro-worker', 'kokoro:af_heart', { cacheOnly: true, voice: 'af_heart' }],
    ['Qwen3TtsStreaming', 'qwen3-tts-worker', 'qwen3-tts'],
    ['CosyVoice3Streaming', 'cosyvoice3-worker', 'cosyvoice3'],
  ].map(([type, worker, key, settings]) => ({ worker, key, settings, graph: modelGraph(type, type === 'Kokoro' ? { voice: 'af_heart' } : {}) }));
  const results = await runtime.evaluate(async models => {
    const { buildGraph } = await import('/extension/graph-runtime.js');
    const { graphModelRequirements } = await import('/extension/graph-model-preparation.js');
    const allowlist = await (await fetch('/desktop/model-sources.json')).json();
    return Promise.all(models.map(async model => {
      const { pipeline, description } = buildGraph(model.graph, {});
      const entry = pipeline.entries.get('model');
      const requirements = graphModelRequirements(description);
      const manifests = await Promise.all(requirements.map(item => item.manifest()));
      const pinned = manifests.every((manifest, index) => manifest.files.every(file =>
        allowlist[requirements[index].key].some(pin =>
          pin.sourceURL === file.sourceURL && pin.url === file.url && pin.bytes === file.bytes)));
      const result = await new Promise((resolve, reject) => {
        const worker = new Worker('/web/' + model.worker + '.js', { type: 'module' });
        const timer = setTimeout(() => finish(reject, Error('Worker did not reach its load boundary')), 15000);
        function finish(callback, value) { clearTimeout(timer); worker.terminate(); callback(value); }
        worker.onerror = event => finish(reject, Error(event.message || 'Worker failed to load'));
        worker.onmessage = ({ data }) => { if (data.type === 'error' || data.type === 'ready') finish(resolve, data); };
        worker.postMessage({ type: 'load', id: 1, ...model.settings });
      });
      await pipeline.dispose();
      return { key: requirements.at(-1).key, pinned, outputs: Object.keys(entry.outputs), result };
    }));
  }, models);
  for (const [index, actual] of results.entries()) {
    const { key } = models[index];
    assert.equal(actual.key, key);
    assert.ok(actual.pinned && actual.outputs.length, key);
    assert.equal(actual.result.type, 'error', key);
    assert.match(actual.result.message, /(?:missing|evicted|WebGPU|WebAssembly JSPI|not (?:downloaded|prepared))/i, key);
    assert.doesNotMatch(actual.result.message, /can't find|failed to fetch|Worker script|requires an extension/i, key);
  }
});

test('packaged desktop delivers deterministic inference through Live Display, Audio player and Speaker', { timeout: 60000 }, async t => {
  const { app, page, runtime } = await launch(t);
  const replyTo = (request, result) => `self.onmessage = ({ data: { type, id, text } }) => {
    if (type === 'load') postMessage({ type: 'ready', id });
    if (type === '${request}') postMessage({ type: 'result', id, ${result} });
    if (type === 'drain') postMessage({ type: 'drained', id });
  };`;
  const models = [
    ['SpeechToTextMoonshineMediumEn', 'moonshine-medium-en', 'moonshine-medium', moonshineWorkerFixture()],
    ['TranslateGemma4B', 'translategemma', 'translategemma', replyTo('translate', 'texts: [text + " translated by Gemma"]'), 'Test input translated by Gemma'],
    ['Plamo3Translate2B', 'plamo-3-translate-2b', 'plamo', replyTo('translate', 'texts: [text + " translated by PLaMo"]'), 'Test input translated by PLaMo', 'plamo'],
    ['TextProcessingQwen35', 'meeting-summary-qwen35', 'text-summary', textProcessingWorkerFixture, 'Ready summary'],
    ['Supertonic3', 'supertonic3:F1', 'supertonic3', replyTo('generate',
      'audio: { samples: new Float32Array(4410).fill(.25), sampleRate: 44100, channels: 1 }'), null, 'supertonic3'],
    ['Qwen3TtsStreaming', 'qwen3-tts', 'qwen3-tts', streamingTtsWorkerFixture],
    ['CosyVoice3Streaming', 'cosyvoice3', 'cosyvoice3', streamingTtsWorkerFixture],
  ].map(([type, key, worker, script, expected, manifest = key]) => ({ type, key, worker, script, expected, manifest, graph: modelGraph(type) }));
  await prepareInferenceFixtures(app, runtime, models);
  await runtime.evaluate(observeSpeaker);

  const start = page.getByRole('button', { name: 'Start', exact: true });
  const stop = page.getByRole('button', { name: 'Stop', exact: true });
  const item = port => expect.poll(async () => (await get(page)).items.find(item => item.node === 'output' && item.port === port)?.item);
  for (const { type, graph, expected } of models) await t.test(type, async () => {
    await addLive(page, type, graph);
    await runtime.evaluate(() => { window.speakerEvents.length = 0; });
    try {
      await start.click();
      await phase(page, 'running');
      if (type === 'SpeechToTextMoonshineMediumEn') {
        await item('input2').toBe('pending fixture');
      } else if (type === 'Supertonic3') {
        const player = page.getByLabel('Generated speech · output');
        await expect(player).toBeVisible();
        await expect.poll(() => player.evaluate(audio => audio.duration)).toBeCloseTo(.1, 3);
        const [{ node, audio }] = await page.evaluate(() => window.desktop.audio());
        assert.equal(node, 'output');
        assert.equal(audio.sampleRate, 44100);
        assert.equal(audio.channels, 1);
        assert.deepEqual(audio.samples, new Float32Array(4410).fill(.25));
      } else if (type.endsWith('Streaming')) {
        const scheduled = () => runtime.evaluate(() => window.speakerEvents.filter(event => event.type === 'start'));
        await expect.poll(async () => (await scheduled()).length).toBe(3);
        assert.ok((await scheduled()).every(event => Math.abs(event.duration - .1) < .001));
      } else {
        await item('input1').toBe(expected);
        await expect(page.getByRole('tabpanel')).toContainText(expected);
      }
      assert.deepEqual((await get(page)).nodeStatus.filter(status => status.severity === 'error'), []);
      await stop.click();
      await phase(page, 'idle');
      if (type === 'SpeechToTextMoonshineMediumEn') {
        await item('input1').toBe('confirmed fixture');
        await item('input2').toBe('');
      }
      const view = await get(page);
      assert.equal(view.session.error, '');
    } finally {
      if ((await get(page)).session.phase !== 'idle') await page.evaluate(async () => window.desktop.cancel((await window.desktop.get()).executions.at(-1).session.id));
    }
  });
});

const mediumAsr = {
  key: 'moonshine-medium-en', worker: 'moonshine-medium', manifest: 'moonshine-medium-en',
  script: moonshineWorkerFixture(), graph: modelGraph('SpeechToTextMoonshineMediumEn'),
};
const japaneseAsr = {
  key: 'moonshine-small-ja', worker: 'moonshine-small-ja', manifest: 'moonshine-small-ja',
  script: moonshineWorkerFixture(), graph: modelGraph('SpeechToTextMoonshineSmallJa'),
};

async function useSyntheticMicrophones(runtime) {
  await runtime.evaluate(async () => {
    const { Microphone } = await import('/web/audio.js');
    // Use the real capture lifecycle with synthetic media tracks.
    delete Microphone.prototype.start;
    window.captureTracks = [];
    Microphone.prototype.getMedia = function () {
      const { stream } = this.context.createMediaStreamDestination();
      window.captureTracks.push(...stream.getAudioTracks());
      return stream;
    };
  });
  return () => runtime.evaluate(() => window.captureTracks.map(track => track.readyState));
}

async function shortcutInference(app, page, runtime, models) {
  await prepareInferenceFixtures(app, runtime, models);
  const tracks = await useSyntheticMicrophones(runtime);
  await runtime.evaluate(() => {
    const NativeWorker = window.Worker;
    window.moonshineWorkers = {};
    window.Worker = class extends NativeWorker {
      constructor(url, options) {
        super(url, options);
        const worker = url.pathname.match(/\/(moonshine-[\w-]+)-worker\.js$/)?.[1];
        if (worker) window.moonshineWorkers[worker] = this;
      }
    };
  });
  await app.evaluate(({ app }) => {
    const { createRequire } = process.getBuiltinModule('node:module');
    const { FocusedTarget } = createRequire(`${app.getAppPath()}/package.json`)('./desktop/focused-target.js');
    const request = FocusedTarget.prototype.request;
    globalThis.testInsertions = [];
    FocusedTarget.prototype.request = function (action, token, text) {
      if (action === 'shortcut-context') globalThis.releaseTestShortcut = shortcut => this.onShortcut(shortcut, text);
      if (action === 'insert') globalThis.testInsertions.push(text);
      if (['authorize', 'insert', 'release'].includes(action)) return Promise.resolve();
      return request.call(this, action, token, text);
    };
  });
  const shortcut = 'Control+Alt+Shift+F8';
  return {
    start: () => app.evaluate((_electron, shortcut) => globalThis.releaseTestShortcut(shortcut), shortcut),
    fail: worker => runtime.evaluate(key => window.moonshineWorkers[key].postMessage({ type: 'fixture-error' }), worker),
    tracks,
    indicator: app.windows().find(page => page.url().endsWith('/indicator.html')),
  };
}

test('packaged desktop shows recording with one live microphone during Start and Stop', { timeout: 30000 }, async t => {
  const { app, page, runtime } = await launch(t);
  await prepareInferenceFixtures(app, runtime, [mediumAsr]);
  const tracks = await useSyntheticMicrophones(runtime);
  await addLive(page, 'Two microphones', graph([
    ...mediumAsr.graph.nodes, spec('MicrophoneAudio', 'second-source'),
    spec('SpeechToTextMoonshineMediumEn', 'second-model'), spec('Display', 'second-output'),
  ], [
    ...mediumAsr.graph.edges, edge('second-source', 'audio', 'second-model', 'audio'),
    edge('second-model', 'final', 'second-output', 'input1'),
  ]));
  await runtime.evaluate(async () => {
    const { Microphone } = await import('/web/audio.js');
    const { getMedia, stop } = Microphone.prototype;
    Microphone.prototype.getMedia = async function () {
      if (window.captureTracks.length === 1) await new Promise(resolve => { window.resumeCaptureStart = resolve; });
      return getMedia.call(this);
    };
    Microphone.prototype.stop = async function (flush = true) {
      if (flush && window.captureTracks.filter(track => track.readyState === 'ended').length === 1) {
        await new Promise(resolve => { window.resumeCaptureStop = resolve; });
      }
      return stop.call(this, flush);
    };
  });
  const indicator = app.windows().find(page => page.url().endsWith('/indicator.html')).locator('body');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await runtime.waitForFunction(() => Boolean(window.resumeCaptureStart));
  await phase(page, 'preparing');
  assert.deepEqual(await tracks(), ['live']);
  const duringStart = await indicator.getAttribute('data-recording');

  await runtime.evaluate(() => window.resumeCaptureStart());
  await phase(page, 'running');
  assert.deepEqual(await tracks(), ['live', 'live']);
  await expect(indicator).toHaveAttribute('data-recording', 'true');

  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await runtime.waitForFunction(() => Boolean(window.resumeCaptureStop));
  await phase(page, 'stopping');
  assert.deepEqual((await tracks()).sort(), ['ended', 'live']);
  const duringStop = await indicator.getAttribute('data-recording');

  await runtime.evaluate(() => window.resumeCaptureStop());
  await phase(page, 'idle');
  assert.deepEqual(await tracks(), ['ended', 'ended']);
  assert.equal((await get(page)).session.error, '');
  await expect(indicator).toHaveAttribute('data-recording', 'false');
  assert.deepEqual({ duringStart, duringStop }, { duringStart: 'true', duringStop: 'true' });
});

test('packaged desktop dictation shows separate displays, then clears them and releases capture on a fatal ASR error', {
  timeout: 30000,
}, async t => {
  const { app, page, runtime } = await launch(t);
  const shortcut = await shortcutInference(app, page, runtime, [japaneseAsr]);
  const dictation = defaultDesktopGraph();
  dictation.nodes.push(spec('FloatingDisplay', 'confirmed'));
  dictation.edges.push(edge('speech', 'final', 'confirmed', 'text'));
  await page.evaluate(async graph => {
    const entry = await window.desktop.add('Dictation displays', graph);
    await window.desktop.shortcut(entry.id, 'Control+Alt+Shift+F8');
  }, dictation);
  await shortcut.start();
  await phase(page, 'running');
  await expect(shortcut.indicator.locator('#state')).toHaveText('Recording');
  assert.deepEqual(await shortcut.tracks(), ['live']);
  const emit = (type, id, text) => runtime.evaluate(({ key, message }) => window.moonshineWorkers[key].postMessage(message),
    { key: japaneseAsr.worker, message: { type, id, text } });
  const displays = () => app.windows().filter(window => window.url().endsWith('/floating-display.html'));
  await emit('fixture-final', 0, 'Confirmed phrase');
  await expect.poll(() => app.evaluate(() => globalThis.testInsertions)).toEqual(['Confirmed phrase']);
  await emit('fixture-partial', 1, 'New hypothesis');
  await expect.poll(async () => (await Promise.all(displays().map(window => window.locator('#text').textContent()))).sort())
    .toEqual(['Confirmed phrase', 'New hypothesis']);

  await shortcut.fail(japaneseAsr.worker);
  await expect(shortcut.indicator.locator('#state')).toContainText('Controlled worker failure');
  await phase(page, 'idle');
  await expect(shortcut.indicator.locator('body')).toHaveAttribute('data-recording', 'false');
  assert.deepEqual(await shortcut.tracks(), ['ended']);
  await expect.poll(() => displays().length).toBe(0);
  assert.deepEqual(await app.evaluate(() => globalThis.testInsertions), ['Confirmed phrase']);
});

test('packaged desktop releases capture after the last ASR route fails and keeps an independent focused action running', {
  timeout: 30000,
}, async t => {
  const { app, page, runtime } = await launch(t);
  const shortcut = await shortcutInference(app, page, runtime, [mediumAsr, japaneseAsr]);
  const mixed = graph([...mediumAsr.graph.nodes,
    spec('Text', 'phrase', { value: 'Independent text' }), spec('Button', 'action', { label: 'Insert text' }),
    spec('Hold', 'hold'), spec('FocusedInputTextOutputNode', 'focused'),
    spec('SpeechToTextMoonshineSmallJa', 'japanese'), spec('Display', 'japanese-output'),
  ], [...mediumAsr.graph.edges,
    edge('phrase', 'value', 'hold', 'input'), edge('action', 'trigger', 'hold', 'trigger'),
    edge('hold', 'value', 'focused', 'text'),
    edge('source', 'audio', 'japanese', 'audio'), edge('japanese', 'final', 'japanese-output', 'input1'),
  ]);
  await page.evaluate(async mixed => {
    const entry = await window.desktop.add('Mixed dictation and action', mixed);
    await window.desktop.shortcut(entry.id, 'Control+Alt+Shift+F8');
  }, mixed);
  await page.getByRole('button', { name: 'Run graphs', exact: true }).click();
  await shortcut.start();
  await phase(page, 'running');
  const action = page.getByRole('button', { name: 'Insert text' });
  await expect(action).toBeEnabled();

  await shortcut.fail(mediumAsr.worker);
  await expect(page.locator('#node-status [data-severity="error"]')).toHaveText(/model · .*Controlled worker failure/);
  await expect(shortcut.indicator.locator('#state')).toHaveText('Recording');
  assert.deepEqual(await shortcut.tracks(), ['live']);
  await runtime.evaluate(key => window.moonshineWorkers[key].postMessage({ type: 'fixture-final', id: 0, text: 'Remaining route' }), japaneseAsr.worker);
  await expect.poll(async () => (await get(page)).items.find(item => item.node === 'japanese-output')?.item).toBe('Remaining route');

  await shortcut.fail(japaneseAsr.worker);
  await expect(shortcut.indicator.locator('#state')).toContainText('Controlled worker failure');
  await expect(shortcut.indicator.locator('body')).toHaveAttribute('data-recording', 'false');
  await expect(page.locator('#live-state')).toHaveText('Running');
  assert.deepEqual(await shortcut.tracks(), ['ended']);
  assert.equal((await get(page)).session.phase, 'running');
  await action.click();
  await expect.poll(() => app.evaluate(() => globalThis.testInsertions)).toEqual(['Independent text']);
  await expect(page.locator('#live-models')).toContainText('Moonshine Medium');
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await phase(page, 'idle');
  assert.equal((await get(page)).session.error, '');
});

test('packaged Live shows models for the executable graph and retains them across a save during recording', {
  timeout: 30000,
}, async t => {
  const { app, page, runtime } = await launch(t);
  await prepareInferenceFixtures(app, runtime, [mediumAsr]);
  await useSyntheticMicrophones(runtime);
  const entry = await addLive(page, 'Editable Live graph', mediumAsr.graph);
  const badges = page.locator('#live-models button');
  await expect(badges).toHaveText([/Moonshine Medium/]);
  const start = page.getByRole('button', { name: 'Start', exact: true });
  const stop = page.getByRole('button', { name: 'Stop', exact: true });
  await start.click();
  await phase(page, 'running');

  const replacement = graph([
    spec('Text', 'source', { value: 'Saved text' }), spec('Display', 'output'), spec('SpeechToTextMoonshineSmallJa', 'parked'),
  ], [
    edge('source', 'value', 'output', 'input1'),
  ]);
  await page.evaluate(({ entry, replacement }) => window.desktop.save(entry.id, entry.revision, replacement), { entry, replacement });
  await expect(badges).toHaveText([/Moonshine Medium.*Ready/]);
  await expect(page.locator('#live-state')).toHaveText('Recording');
  await stop.click();
  await phase(page, 'idle');
  await expect(page.locator('#live-models')).toBeHidden();

  await start.click();
  await phase(page, 'running');
  await expect(page.getByRole('tabpanel')).toContainText('Saved text');
  await expect(page.locator('#live-models')).toBeHidden();
  await stop.click();
  await phase(page, 'idle');
});

test('packaged model preparation rejects foreign requests, cancels, retries and detects corrupt pinned bytes', {
  timeout: 45000,
}, async t => {
  const { app, page, runtime } = await launch(t);
  const active = 'if-condition', other = 'moonshine-small-ja';
  const [source, otherSource] = await runtime.evaluate(async ({ active, other }) => {
    const allowlist = await (await fetch('/desktop/model-sources.json')).json();
    return [allowlist[active][0].sourceURL, allowlist[other][0].sourceURL];
  }, { active, other });
  await app.evaluate((_electron, pinned) => {
    globalThis.desktopTestFetches = [];
    globalThis.fetch = async (url, { signal }) => {
      globalThis.desktopTestFetches.push(String(url));
      if (String(url) !== pinned) throw Error('Unexpected URL');
      return new Response(new ReadableStream({
        start(controller) {
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
          if (globalThis.desktopTestCorrupt) {
            controller.enqueue(new TextEncoder().encode('corrupt fixture bytes'));
            controller.close();
          }
        },
      }));
    };
  }, source);
  const transfer = page.context().waitForEvent('request', req => req.url().includes('/model-asset/'));
  const preparing = page.evaluate(key => window.desktop.model('modelPrepare', key), active);
  await expect.poll(() => app.evaluate(() => globalThis.desktopTestFetches.length)).toBe(1);
  const request = await transfer;
  const route = new URL(request.url()).pathname;
  const tryAsset = (page, source) => page.evaluate(async ({ route, source }) => {
    const url = route + '?source=' + encodeURIComponent(source);
    return fetch(url, { signal: AbortSignal.timeout(2000) }).then(response => response.status).catch(error => error.name);
  }, { route, source });
  const owner = request.frame().page();
  assert.notEqual(owner, runtime);
  assert.equal(await tryAsset(owner, otherSource), 404);
  assert.equal(await tryAsset(owner, source + '?modified=true'), 404);
  assert.equal(await tryAsset(runtime, source), 'TypeError');
  assert.equal(await tryAsset(page, source), 'TypeError');
  assert.equal(await app.evaluate(() => globalThis.desktopTestFetches.length), 1);
  await page.evaluate(key => window.desktop.model('modelCancel', key), active);
  assert.equal((await preparing).state, 'Canceled');
  await app.evaluate(() => { globalThis.desktopTestCorrupt = true; });
  const corrupt = await page.evaluate(key => window.desktop.model('modelPrepare', key), active);
  assert.equal(corrupt.state, 'Error');
  assert.match(corrupt.error, /Incomplete asset|Incorrect size|Corrupt asset/);
  assert.equal((await page.evaluate(key => window.desktop.model('modelStatus', key), active)).state, 'Not downloaded');
  assert.equal((await page.evaluate(key => window.desktop.model('modelStatus', key), other)).state, 'Not downloaded');
});

test('packaged Kokoro Worker initializes Open JTalk from its prepared Japanese voice', { timeout: 45000 }, async t => {
  const { app, page, runtime } = await launch(t);
  const voice = await page.evaluate(() => window.desktop.model('modelPrepare', 'kokoro-japanese'));
  assert.equal(voice.state, 'Ready', voice.error);
  await app.evaluate(() => {
    globalThis.fetch = () => { throw Error('Voice preparation is already complete'); };
  });

  const workerReady = runtime.waitForEvent('worker', { timeout: 5000 });
  await runtime.evaluate(() => { window.kokoroWorker = new Worker('/web/kokoro-worker.js', { type: 'module' }); });
  const worker = await workerReady;
  const phonemes = await worker.evaluate(async () => {
    const { createJapanesePhonemizer } = await import('/web/kokoro-japanese.js');
    const phonemize = await createJapanesePhonemizer();
    return phonemize('こんにちは。');
  });
  assert.match(phonemes, /^k.+[.!?]$/);
  await runtime.evaluate(() => window.kokoroWorker.terminate());
});

async function holdCache(runtime, key) {
  await runtime.evaluate(async key => {
    const { desktopModels } = await import('/desktop/models.js');
    const { files } = await desktopModels.find(model => model.key === key).manifest();
    const name = 'model-assets:' + files[0].url;
    await new Promise(resolve => navigator.locks.request(name, () => new Promise(release => {
      window.releaseInspection = release;
      resolve();
    })));
  }, key);
}

test('Models can retry cache inspection and preparation after its cache renderer crashes', { timeout: 60000 }, async t => {
  const { app, page, runtime } = await launch(t);
  // Hold the model request open so the real download stays in progress without using the network.
  await app.evaluate(() => {
    globalThis.fetch = async (_url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  await holdCache(runtime, japaneseAsr.key);
  const primary = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().find(win => win.webContents.getURL().endsWith('/runtime.html')).id);
  const crashRuntime = () => app.evaluate(({ BrowserWindow }, primary) => {
    const cache = BrowserWindow.getAllWindows().find(win => win.id !== primary && win.webContents.getURL().endsWith('/runtime.html'));
    cache.webContents.forcefullyCrashRenderer();
  }, primary);
  const status = page.locator('#model-status');
  const prepare = page.locator('#prepare');
  await page.getByRole('button', { name: 'Models' }).click();
  await expect.poll(() => runtime.evaluate(async () => (await navigator.locks.query()).pending
    .some(lock => lock.name.startsWith('model-assets:')))).toBe(true);
  await expect(status).toHaveText('Checking cache…');
  await expect(prepare).toBeDisabled();
  await crashRuntime();
  await expect(status).toHaveText('Error');
  await expect(page.locator('#model-error')).toContainText('runtime closed unexpectedly');
  await expect(prepare).toHaveText('Retry');
  await runtime.evaluate(() => window.releaseInspection());
  await prepare.click();
  await expect(status).toHaveText('Not downloaded');
  await expect(page.locator('#model-error')).toBeEmpty();
  await expect(page.locator('#errors')).toBeEmpty();
  await expect(prepare).toHaveText('Prepare');
  await prepare.click();
  await expect(status).toHaveText('Downloading');
  await crashRuntime();
  await expect(status).toHaveText('Error');
  await expect(page.locator('#model-error')).toContainText('runtime closed unexpectedly');
  await expect(prepare).toHaveText('Retry');
  await expect(prepare).toBeEnabled();
  await prepare.click();
  await expect(status).toHaveText('Downloading');
  await page.locator('#cancel-download').click();
  await expect(status).toHaveText('Canceled');
});

test('packaged Models inspect the selected cache after switching during a check', { timeout: 30000 }, async t => {
  const { app, page, runtime } = await launch(t);
  const key = 'kokoro:af_heart';
  await prepareInferenceFixtures(app, runtime, [{
    key, worker: 'kokoro', script: '', manifest: 'kokoro',
    graph: modelGraph('Kokoro', { voice: 'af_heart' }),
  }]);
  await holdCache(runtime, 'moonshine-small-ja');
  const status = page.locator('#model-status');
  await page.getByRole('button', { name: 'Models', exact: true }).click();
  await expect(status).toHaveText('Checking cache…');
  await page.getByLabel('Model', { exact: true }).selectOption(key);
  await expect(status).toHaveText('Ready');
  await runtime.evaluate(() => window.releaseInspection());
  await expect.poll(async () => (await get(page)).models['moonshine-small-ja'].state).toBe('Not downloaded');
  await expect(status).toHaveText('Ready');
  await expect(page.locator('#delete-model')).toBeEnabled();
});

test('packaged desktop runs prepared CPU and WebGPU models offline and saves real speech as WAV', {
  skip: process.env.DESKTOP_REAL_GRAPH_MODELS !== '1', timeout: 600000,
}, async t => {
  const { app, page, runtime, dir } = await launch(t, process.env.DESKTOP_GRAPH_TEST_PROFILE);
  const status = (action, key) => page.evaluate(({ action, key }) => window.desktop.model(action, key), { action, key });
  const capability = await runtime.evaluate(async () => {
    const adapter = await navigator.gpu?.requestAdapter();
    return { isolated: crossOriginIsolated, f16: adapter?.features.has('shader-f16') };
  });
  assert.deepEqual(capability, { isolated: true, f16: true });
  for (const key of ['if-condition', 'meeting-summary-lfm2', 'kokoro:af_heart']) {
    const view = await status('modelPrepare', key);
    assert.equal(view.state, 'Ready', JSON.stringify({ key, view }));
  }
  await app.evaluate(({ BrowserWindow }) => {
    globalThis.desktopTestOfflineAttempts = 0;
    globalThis.fetch = () => { ++globalThis.desktopTestOfflineAttempts; throw Error('Network disabled by offline smoke'); };
    BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('/runtime.html')).webContents.setAudioMuted(true);
  });

  const classify = graph([
    spec('Text', 'question', { value: 'What time does the meeting begin?' }),
    spec('IfCondition', 'classifier'), spec('Display', 'decision', { inputCount: 2 }),
  ], [
    edge('question', 'value', 'classifier', 'text'), edge('classifier', 'yes', 'decision', 'input1'),
    edge('classifier', 'no', 'decision', 'input2'),
  ]);
  const summarize = graph([
    spec('Text', 'notes', { value: 'The project meeting is on Monday. Review last week’s budget.' }),
    spec('TextProcessingLfm2', 'summary', { prompt: 'Summarize Input 1 in one sentence in English.' }),
    spec('Display', 'result'),
  ], [edge('notes', 'value', 'summary', 'input1'), edge('summary', 'result', 'result', 'input1')]);
  const speech = graph([
    spec('Text', 'phrase', { value: 'Hello from the desktop application.' }),
    spec('Kokoro', 'synthesis', { voice: 'af_heart' }), spec('AudioOutput', 'player'), spec('SpeakerOutput', 'speaker'),
  ], [
    edge('phrase', 'value', 'synthesis', 'text'), edge('synthesis', 'audio', 'player', 'audio'),
    edge('synthesis', 'audio', 'speaker', 'audio'),
  ]);

  const combined = graph([...classify.nodes, ...summarize.nodes], [...classify.edges, ...summarize.edges]);
  await addLive(page, 'Offline CPU classification and WebGPU summarization', combined);
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  const item = node => expect.poll(async () => (await get(page)).items.find(item => item.node === node)?.item, { timeout: 120000 });
  await item('decision').toBe('What time does the meeting begin?');
  await item('result').toMatch(/\S/);
  await assert.rejects(status('modelDelete', 'if-condition'), /before deleting files/);
  await assert.rejects(status('modelDelete', 'meeting-summary-lfm2'), /before deleting files/);
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await phase(page, 'idle');
  await runtime.evaluate(() => {
    const resume = AudioContext.prototype.resume;
    const createSource = AudioContext.prototype.createBufferSource;
    let started = false, outputAvailable = false;
    AudioContext.prototype.resume = function () {
      if (started) outputAvailable = true;
      started = true;
      return resume.call(this);
    };
    AudioContext.prototype.createBufferSource = function () {
      if (!outputAvailable) throw Error('Test device refused the first playback source');
      return createSource.call(this);
    };
  });
  await addLive(page, 'Offline Kokoro playback and WAV', speech);
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  const player = page.getByLabel('Generated speech · player');
  await expect(player).toBeVisible({ timeout: 120000 });
  await expect.poll(() => player.evaluate(element => element.readyState)).toBeGreaterThan(0);
  const speaker = page.getByRole('button', { name: 'Enable speaker' });
  await expect(speaker).toBeVisible();
  await speaker.click();
  await expect(speaker).toBeHidden();
  const file = join(dir, 'speech.wav');
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
  }, file);
  await page.getByRole('button', { name: 'Save WAV' }).click();
  await expect.poll(async () => (await readFile(file).catch(() => Buffer.alloc(0))).length).toBeGreaterThan(44);
  const wav = await readFile(file);
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF');
  assert.equal(wav.readUInt32LE(24), 24000);
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await phase(page, 'idle');
  assert.equal((await get(page)).session.error, '');
  assert.equal(await app.evaluate(() => globalThis.desktopTestOfflineAttempts), 0);
  assert.equal((await status('modelStatus', 'meeting-summary-lfm2')).state, 'Ready');
  assert.equal((await status('modelDelete', 'if-condition')).state, 'Not downloaded');
  assert.equal((await status('modelStatus', 'kokoro:af_heart')).state, 'Ready');
});

async function formatterGraphs(t) {
  const { page } = await launch(t);
  const entries = [];
  for (const name of ['Alpha', 'Beta']) {
    const value = graph([
      spec('Text', 'literal', { value: name }), spec('TextFormatter', 'format', {}, 300),
      spec('Display', 'output', {}, 600),
    ], [edge('literal', 'value', 'format', 'input1'), edge('format', 'text', 'output', 'input1')]);
    entries.push(await page.evaluate(({ name, value }) => window.desktop.add(name, value), { name, value }));
  }
  const edit = async entry => {
    await page.getByRole('article', { name: entry.name }).getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('button', { name: 'Select format', exact: true }).click();
    return page.getByRole('textbox', { name: 'format template' });
  };
  return { page, alpha: entries[0], beta: entries[1], edit };
}

test('desktop Start ignores an invalid draft in a running peer', { timeout: 30000 }, async t => {
  const { page, alpha, beta, edit } = await formatterGraphs(t);
  await page.evaluate(id => window.desktop.startLive(id), alpha.id);
  await phase(page, 'running');
  await (await edit(alpha)).fill('{99}');
  await expect(page.locator('#graph-state')).toHaveText('Save failed');
  await page.getByRole('button', { name: 'Run graphs' }).click();
  await page.locator('#live-graph').selectOption(beta.id);
  await page.locator('#start-live').click();
  await expect(page.getByRole('tabpanel')).toHaveText('Beta');
  await expect(page.locator('#live-sessions button')).toHaveText(['Alpha · running', 'Beta · running']);
  await expect(page.locator('#graph-state')).toHaveText('Save failed');
});

test('desktop Start keeps the clicked graph while its draft saves and the picker changes', { timeout: 30000 }, async t => {
  const { page, alpha, beta, edit } = await formatterGraphs(t);
  const template = await edit(beta);
  // Switch before the save IPC can resolve, without relying on timer delays.
  await template.evaluate((control, { alpha, beta }) => {
    control.value = 'Updated {1}';
    control.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('nav [data-page="live"]').click();
    const picker = document.getElementById('live-graph');
    picker.value = beta;
    picker.dispatchEvent(new Event('change'));
    document.getElementById('start-live').click();
    picker.value = alpha;
    picker.dispatchEvent(new Event('change'));
  }, { alpha: alpha.id, beta: beta.id });
  await phase(page, 'running');
  assert.deepEqual((await get(page)).executions.map(run => run.graphId), [beta.id]);
  await expect(page.getByRole('tabpanel')).toHaveText('Updated Beta');
});

test('desktop Display keeps a text selection across peer Start and Stop', { timeout: 30000 }, async t => {
  const { page, alpha, beta } = await formatterGraphs(t);
  await page.getByRole('article', { name: alpha.name }).getByRole('button', { name: 'Launch' }).click();
  await page.locator('#start-live').click();
  await expect(page.locator('#live-state')).toHaveText('Running');
  const panel = page.getByRole('tabpanel');
  await expect(panel).toHaveText('Alpha');
  await panel.evaluate(element => getSelection().selectAllChildren(element));
  const selection = () => page.evaluate(() => getSelection().toString());
  assert.equal(await selection(), 'Alpha');
  await page.evaluate(id => window.desktop.startLive(id), beta.id);
  const peer = page.locator('#live-sessions button').filter({ hasText: 'Beta' });
  await expect(peer).toHaveText('Beta · running');
  assert.equal(await selection(), 'Alpha');
  const execution = (await get(page)).executions.find(run => run.graphId === beta.id);
  await page.evaluate(id => window.desktop.stop(id), execution.session.id);
  await expect(peer).toHaveCount(0);
  assert.equal(await selection(), 'Alpha');
});

test('packaged Live keeps same-ID Actions and displays separate and edits two native shortcuts', { timeout: 30000 }, async t => {
  const { app, page } = await launch(t);
  const entries = [];
  for (const name of ['Alpha', 'Beta']) {
    const value = graph([
      spec('Text', 'literal', { value: name }), spec('Button', 'action', { label: 'Show ' + name }),
      spec('Hold', 'held'), spec('Display', 'output'), spec('FloatingDisplay', 'preview'),
    ], [edge('literal', 'value', 'held', 'input'), edge('action', 'trigger', 'held', 'trigger'),
      edge('held', 'value', 'output', 'input1'), edge('held', 'value', 'preview', 'text')]);
    const entry = await page.evaluate(({ name, value }) => window.desktop.add(name, value), { name, value });
    entries.push(entry);
    const row = page.getByRole('article', { name, exact: true });
    const key = 'Control+Alt+Shift+' + (name === 'Alpha' ? 'F6' : 'F7');
    const save = async value => {
      await row.getByRole('textbox').fill(value);
      await row.getByRole('button', { name: 'Save shortcut' }).click();
    };
    await save(key);
    await expect(row.getByRole('button', { name: 'Remove shortcut' })).toBeVisible();
    if (name === 'Beta') {
      await save('Control+Alt+Shift+F6');
      await expect(row.getByRole('alert')).toContainText('Already assigned');
      assert.equal((await get(page)).library.shortcuts[entry.id], key);
    }
  }
  await expect(page.locator('nav button, h2').filter({ hasText: /^Live$/ })).toHaveCount(0);
  await expect(page.locator('nav [data-page="live"]')).toHaveText('Run graphs');
  await page.getByRole('article', { name: 'Alpha' }).getByRole('button', { name: 'Launch' }).click();
  await expect(page.getByRole('heading', { name: 'Alpha' })).toBeVisible();
  assert.equal((await get(page)).executions.length, 0);
  for (const entry of entries) {
    await page.locator('#live-graph').selectOption(entry.id);
    await expect(page.locator('#live-title')).toHaveText(entry.name);
    await expect(page).toHaveTitle(entry.name + ' · My Audio to Text');
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(page.locator('#live-state')).toHaveText('Running');
    await expect(page.getByRole('tabpanel')).toBeEmpty();
    await page.getByRole('button', { name: 'Show ' + entry.name }).click();
    await expect(page.getByRole('tabpanel')).toHaveText(entry.name);
  }
  const floating = () => app.windows().filter(win => win.url().endsWith('/floating-display.html'));
  await expect.poll(() => floating().length).toBe(2);
  await expect(page.locator('#live-sessions button')).toHaveCount(2);
  const indicator = app.windows().find(win => win.url().endsWith('/indicator.html'));
  await expect(indicator.locator('.activity')).toHaveCount(2);
  await page.locator('#live-sessions').getByText(/Alpha/).click();
  await expect(page.getByRole('tabpanel')).toHaveText('Alpha');
  await page.locator('#cancel-live').click();
  await expect.poll(() => floating().length).toBe(1);
  await expect(floating()[0].locator('#text')).toHaveText('Beta');
  await expect(floating()[0]).toHaveTitle('Beta · Floating Display');
  await page.locator('#live-sessions').getByText(/Beta/).click();
  await expect(page.getByRole('tabpanel')).toHaveText('Beta');
  await page.locator('#stop-live').click();
  await expect.poll(() => floating().length).toBe(0);
  await page.getByRole('button', { name: 'Graph Library' }).click();
  await page.getByRole('article', { name: 'Alpha' }).getByRole('button', { name: 'Remove shortcut' }).click();
  await expect.poll(async () => (await get(page)).library.shortcuts[entries[0].id]).toBeUndefined();
  assert.equal((await get(page)).library.shortcuts[entries[1].id], 'Control+Alt+Shift+F7');
});

test('movable desktop indicator gates Selected Text through execution-owned floating Buttons', { timeout: 30000 }, async t => {
  const { app, page } = await launch(t);
  await app.evaluate(({ app }) => {
    const { createRequire } = process.getBuiltinModule('node:module');
    const { FocusedTarget } = createRequire(app.getAppPath() + '/package.json')('./desktop/focused-target.js');
    const request = FocusedTarget.prototype.request;
    FocusedTarget.prototype.request = function (action, id, value) {
      if (action === 'observe-selection') globalThis.selectText = text => this.onSelection(id, text);
      if (['observe-selection', 'stop-selection'].includes(action)) return Promise.resolve();
      return request.call(this, action, id, value);
    };
  });
  const value = graph([spec('SelectedText', 'selection')], []);
  for (const id of ['first', 'second', 'ordinary']) {
    value.nodes.push(spec('Button', id, { label: id, presentation: id === 'ordinary' ? 'graph-actions' : 'floating' }),
      spec('Hold', id + '-hold'), spec('Display', id + '-display'));
    value.edges.push(edge('selection', 'text', id + '-hold', 'input'), edge(id, 'trigger', id + '-hold', 'trigger'),
      edge(id + '-hold', 'value', id + '-display', 'input1'));
  }
  page.setDefaultTimeout(4000);
  await addLive(page, 'On demand', value);
  const indicator = app.windows().find(win => win.url().endsWith('/indicator.html'));
  indicator.setDefaultTimeout(4000);
  const start = page.getByRole('button', { name: 'Start', exact: true });
  await start.click();
  await phase(page, 'running');
  await expect(page.locator('#live-action-buttons button')).toHaveText(['ordinary']);
  await expect(indicator.locator('.action')).toHaveText(['first', 'second']);
  await expect(indicator.locator('#handle')).toBeVisible();
  const panel = await app.browserWindow(indicator);
  assert.equal(await panel.evaluate(win => win.isAlwaysOnTop() && !win.isFocused()), true);
  const position = await panel.evaluate(win => {
    const [x, y] = win.getPosition();
    win.setPosition(x - 40, y - 40);
    return win.getPosition();
  });
  await app.evaluate(() => { selectText('old'); selectText('latest'); });
  assert.deepEqual((await get(page)).items, []);
  await indicator.locator('.action').first().evaluate(button => { window.stale = button.onclick; });
  await indicator.getByRole('button', { name: 'second' }).click();
  await expect.poll(async () => (await get(page)).items.map(({ node, item }) => [node, item])).toEqual([['second-display', 'latest']]);
  assert.deepEqual(await panel.evaluate(win => win.getPosition()), position);
  assert.equal(await panel.evaluate(win => win.isFocused()), false);
  await page.locator('#stop-live').click();
  await phase(page, 'idle');
  await expect(indicator.locator('.action')).toHaveCount(0);
  await start.click();
  await phase(page, 'running');
  await app.evaluate(() => selectText('fresh'));
  await indicator.evaluate(() => window.stale());
  assert.deepEqual((await get(page)).items, []);
  await indicator.getByRole('button', { name: 'first', exact: true }).click();
  await expect.poll(async () => (await get(page)).items.map(({ node, item }) => [node, item])).toEqual([['first-display', 'fresh']]);
  await page.locator('#cancel-live').click();
  await expect(indicator.locator('.action')).toHaveCount(0);
});

test('Selected Text translation survives shortcut dictation and updates after its Stop drain', { timeout: 45000 }, async t => {
  const { app, page, runtime } = await launch(t);
  const translation = graph([
    spec('SelectedText', 'selection'), spec('Text', 'from', { value: 'en' }), spec('Text', 'to', { value: 'ja' }),
    spec('TranslateGemma4B', 'translate'), spec('FloatingDisplay', 'floating-display'),
  ], [edge('selection', 'text', 'translate', 'text'), edge('from', 'value', 'translate', 'source_lang'),
    edge('to', 'value', 'translate', 'target_lang'), edge('translate', 'text', 'floating-display', 'text')]);
  const gemma = { key: 'translategemma', manifest: 'translategemma', worker: 'translategemma', graph: translation,
    script: `self.onmessage = ({data: {type, id, text}}) => {
      if (type === 'load') postMessage({type: 'ready', id});
      if (type === 'translate') postMessage({type: 'result', id, texts: ['Translated ' + text]});
      if (type === 'drain') postMessage({type: 'drained', id});
    };` };
  await prepareInferenceFixtures(app, runtime, [gemma, japaneseAsr]);
  await app.evaluate(({ app }) => {
    const { createRequire, syncBuiltinESMExports } = process.getBuiltinModule('node:module');
    const { FocusedTarget } = createRequire(app.getAppPath() + '/package.json')('./desktop/focused-target.js');
    const original = FocusedTarget.prototype.request;
    globalThis.keys = new Map();
    globalThis.insertions = [];
    FocusedTarget.prototype.request = function (action, id, value) {
      if (action === 'shortcut-context') keys.set(id, key => this.onShortcut(key, value));
      if (action === 'observe-selection') globalThis.selectText = text => this.onSelection(id, text);
      if (action === 'insert') insertions.push(value);
      if (['observe-selection', 'stop-selection', 'authorize', 'release', 'insert'].includes(action)) return Promise.resolve();
      return original.call(this, action, id, value);
    };
    // The second renderer starts with synthetic microphone input, before
    // any device can be opened. Both renderers use the packaged Pipeline.
    const fs = process.getBuiltinModule('node:fs/promises');
    const read = fs.readFile;
    fs.readFile = async (path, ...args) => {
      const bytes = await read(path, ...args);
      if (path !== app.getAppPath() + '/desktop/runtime.js') return bytes;
      return Buffer.from(bytes + `
        Microphone.prototype.start = function () {
          this.onCaptureChange(true);
          this.onAudio(new Float32Array(1600).fill(.25));
        };`);
    };
    syncBuiltinESMExports();
  });
  const first = await page.evaluate(graph => window.desktop.add('Translate', graph), translation);
  const second = await page.evaluate(graph => window.desktop.add('Dictate', graph), defaultDesktopGraph());
  const keys = ['Control+Alt+Shift+F6', 'Control+Alt+Shift+F7'];
  for (const [index, entry] of [first, second].entries()) {
    await page.evaluate(([id, key]) => window.desktop.shortcut(id, key), [entry.id, keys[index]]);
  }
  const press = index => app.evaluate((_, [id, key]) => globalThis.keys.get(id)(key), [[first, second][index].id, keys[index]]);
  const states = () => get(page).then(view => view.executions.map(run => run.session.phase));
  const windows = () => app.windows().filter(win => win.url().endsWith('/floating-display.html'));
  await press(0);
  await expect.poll(states).toEqual(['running']);
  await app.evaluate(() => globalThis.selectText('one'));
  await expect.poll(() => windows().length).toBe(1);
  const display = windows()[0].locator('#text');
  await expect(display).toHaveText('Translated one');
  await press(1);
  await expect.poll(states).toEqual(['running', 'running']);
  await expect.poll(() => windows().length).toBe(2);
  await press(1);
  await expect.poll(states).toEqual(['running', 'idle']);
  assert.deepEqual(await app.evaluate(() => globalThis.insertions), ['confirmed fixture']);
  await expect.poll(() => windows().length).toBe(1);
  await expect(display).toHaveText('Translated one');
  await app.evaluate(() => globalThis.selectText('two'));
  await expect(display).toHaveText('Translated two');
  await press(0);
  await expect.poll(states).toEqual(['idle', 'idle']);
  await expect.poll(() => windows().length).toBe(0);
});

test('overlapping model downloads enforce renderer ownership and cancel independently', { timeout: 30000 }, async t => {
  const { app, page, runtime } = await launch(t);
  await app.evaluate(() => {
    globalThis.downloads = new Map();
    globalThis.fetch = (url, { signal }) => new Promise((_, reject) => {
      downloads.set(String(url), signal);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const entries = await page.evaluate(async graphs => {
    const entries = [];
    for (const [index, graph] of graphs.entries()) {
      const entry = await window.desktop.add('Preparing ' + index, graph);
      await window.desktop.startLive(entry.id);
      entries.push(entry.id);
    }
    return entries;
  }, [mediumAsr.graph, japaneseAsr.graph]);
  const sessions = async () => (await get(page)).executions;
  const count = () => app.evaluate(() => [...globalThis.downloads.values()].filter(signal => !signal.aborted).length);
  await expect.poll(count).toBe(2);
  const [a, b] = await sessions();
  assert.deepEqual([a.graphId, b.graphId], entries);
  assert.deepEqual([a.session.phase, b.session.phase], ['preparing', 'preparing']);
  await assert.rejects(runtime.evaluate(id => window.runtimeHost.microphone(id), b.execution), /Untrusted or expired/);
  await runtime.evaluate(id => window.runtimeHost.failure(id, 'wrong owner'), b.execution);
  await assert.rejects(page.evaluate(() => window.desktop.model('modelDelete', 'moonshine-small-ja')), /before deleting files/);
  await page.evaluate(id => window.desktop.cancel(id), a.execution);
  await expect.poll(count).toBe(1);
  await expect.poll(async () => (await sessions()).map(run => run.session.phase)).toEqual(['idle', 'preparing']);
  await page.evaluate(id => window.desktop.cancel(id), b.execution);
  await expect.poll(count).toBe(0);
  await expect.poll(async () => (await sessions()).map(run => run.session.phase)).toEqual(['idle', 'idle']);
});

test('Live retains each graph’s generated audio when another graph reuses the same output ID', { timeout: 30000 }, async t => {
  const { app, page, runtime } = await launch(t);
  const model = { key: 'supertonic3:F1', manifest: 'supertonic3', worker: 'supertonic3', graph: modelGraph('Supertonic3'),
    script: `self.onmessage = ({data: {type, id}}) => {
      if (type === 'load') postMessage({type: 'ready', id});
      if (type === 'generate') postMessage({type: 'result', id,
        audio: {samples: new Float32Array(4410).fill(.25), sampleRate: 44100, channels: 1}});
      if (type === 'drain') postMessage({type: 'drained', id});
    };` };
  await prepareInferenceFixtures(app, runtime, [model]);
  const first = await addLive(page, 'First clip', model.graph);
  const player = page.locator('#audio-outputs audio:visible');
  await page.locator('#start-live').click();
  await expect(player).toHaveCount(1);
  const url = await player.getAttribute('src');
  const second = await addLive(page, 'Second clip', model.graph);
  await expect(player).toHaveCount(0);
  await page.locator('#start-live').click();
  await expect(player).toHaveCount(1);
  assert.notEqual(await player.getAttribute('src'), url);
  const owners = await page.evaluate(async () => (await window.desktop.audio()).map(({ graphId, node }) => [graphId, node]));
  assert.deepEqual(owners, [[first.id, 'output'], [second.id, 'output']]);
  await page.locator('#stop-live').click();
  await expect(page.locator('#start-live')).toBeEnabled();
  await page.locator('#live-graph').selectOption(first.id);
  await expect(player).toHaveAttribute('src', url);
  await expect(page.locator('#live-state')).toHaveText('Running');
});

const summary = { key: 'meeting-summary-qwen35', manifest: 'meeting-summary-qwen35',
  worker: 'text-summary', script: textProcessingWorkerFixture, graph: modelGraph('TextProcessingQwen35') };
const translation = { key: 'translategemma', manifest: 'translategemma', worker: 'translategemma',
  graph: modelGraph('TranslateGemma4B'), script: `self.onmessage = ({data: {type, id, text}}) => {
    if (type === 'load') postMessage({type: 'ready', id});
    if (type === 'translate') postMessage({type: 'result', id, texts: [text + ' translated']});
    if (type === 'drain') postMessage({type: 'drained', id});
  };` };

const voice = { key: 'kokoro:af_heart', worker: 'kokoro', manifest: 'kokoro',
    graph: modelGraph('Kokoro', { voice: 'af_heart' }), script: `self.onmessage = ({data: {type, id}}) => {
      if (type === 'load') postMessage({type: 'ready', id});
      if (type === 'generate') postMessage({type: 'result', id,
        audio: {samples: new Float32Array(4410).fill(.25), sampleRate: 44100, channels: 1}});
      if (type === 'drain') postMessage({type: 'drained', id});
    };` };

async function controlledDownloads(t, missing = [translation, mediumAsr], ready = [summary]) {
  const { app, page, runtime } = await launch(t);
  const body = await prepareInferenceFixtures(app, runtime, [...ready, ...missing]);
  const model = (action, key) => page.evaluate(([action, key]) => window.desktop.model(action, key), [action, key]);
  for (const { key } of missing) assert.equal((await model('modelDelete', key)).state, 'Not downloaded');
  await app.evaluate((_electron, body) => {
    globalThis.transfers = [];
    globalThis.fetch = async (url, { signal }) => {
      const transfer = { url: String(url), signal };
      transfers.push(transfer);
      if (!globalThis.released) await new Promise((resolve, reject) => {
        transfer.release = resolve;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      return new Response(globalThis.corrupt ? 'bad' : body);
    };
  }, body);
  const release = (corrupt = false) => app.evaluate((_electron, corrupt) => {
    globalThis.corrupt = corrupt;
    globalThis.released = true;
    for (const transfer of transfers) transfer.release?.();
  }, corrupt);
  const transfers = () => app.evaluate(() => transfers.map(({ url, signal }) => ({ url, aborted: signal.aborted })));
  const run = async id => (await get(page)).executions.find(entry => entry.graphId === id);
  const select = async key => {
    await page.getByRole('button', { name: 'Models', exact: true }).click();
    await page.locator('#model-picker').selectOption(key);
  };
  return { app, page, runtime, model, transfers, release, run, select };
}

const f1 = { key: 'supertonic3:F1', manifest: 'supertonic3', worker: 'supertonic3',
  graph: modelGraph('Supertonic3', { voice: 'F1' }), script: voice.script };

test('Models refreshes cached Supertonic F1 after M1 finishes without reselection', { timeout: 30000 }, async t => {
  const { page, select, transfers, release } = await controlledDownloads(t, [], [f1]);
  await select('supertonic3:M1');
  await page.locator('#prepare').click();
  await expect.poll(transfers).toHaveLength(1);
  await page.locator('#model-picker').selectOption(f1.key);
  await expect(page.locator('#model-conflict')).toContainText('supertonic3:M1');
  await expect(page.locator('#prepare')).toBeEnabled();
  await expect(page.locator('#delete-model')).toBeDisabled();
  await release();
  await expect.poll(async () => (await get(page)).models['supertonic3:M1'].state).toBe('Ready');
  await expect(page.locator('#model-status')).toHaveText('Ready');
  await expect(page.locator('#model-picker')).toHaveValue(f1.key);
  await expect(page.locator('#delete-model')).toBeEnabled();
  assert.equal((await transfers()).length, 1);
});

test('cached Supertonic F1 produces audio while only M1 is downloading', { timeout: 30000 }, async t => {
  const { page, select, transfers, release, model } = await controlledDownloads(t, [], [f1]);
  await addLive(page, 'Ready voice', f1.graph);
  await select('supertonic3:M1');
  await page.locator('#prepare').click();
  await expect.poll(transfers).toHaveLength(1);
  assert.match((await transfers())[0].url, /\/voice_styles\/M1\.json$/);
  await page.getByRole('button', { name: 'Run graphs' }).click();
  await page.locator('#start-live').click();
  await expect(page.locator('#audio-outputs audio:visible')).toHaveCount(1);
  await page.locator('#stop-live').click();
  await phase(page, 'idle');
  assert.equal((await get(page)).models['supertonic3:M1'].state, 'Downloading');
  await assert.rejects(model('modelDelete', f1.key), /Wait for the operation/);
  await release();
  await expect.poll(async () => (await get(page)).models['supertonic3:M1'].state).toBe('Ready');
  assert.equal((await transfers()).length, 1);
});

for (const outcome of ['Error', 'Canceled']) {
  test(`Models can delete verified files after the first file is missing (${outcome})`, { timeout: 30000 }, async t => {
    const { page, runtime, select, transfers, release } = await controlledDownloads(t, [], [translation]);
    const evict = index => runtime.evaluate(async index => {
      const { translateGemmaManifest } = await import('/extension/translategemma-cache.js');
      const { MODEL_CACHE_NAME } = await import('/extension/model-asset-cache.js');
      const { files } = await translateGemmaManifest();
      const cache = await caches.open(MODEL_CACHE_NAME);
      await cache.delete(files[index].url);
      return files.slice(index + 1).reduce((bytes, file) => bytes + file.bytes, 0);
    }, index);
    const remaining = await evict(0);
    const cached = async () => (await get(page)).models[translation.key].cachedBytes;
    await select(translation.key);
    await expect.poll(cached).toBe(remaining);
    await page.locator('#prepare').click();
    await expect.poll(transfers).toHaveLength(1);
    if (outcome === 'Canceled') await page.locator('#cancel-download').click();
    else await release(true);
    await expect(page.locator('#model-status')).toHaveText(outcome);
    await expect(page.locator('#prepare')).toHaveText('Retry');
    await expect.poll(cached).toBe(remaining);
    await expect(page.locator('#delete-model')).toBeEnabled();
    await page.locator('#model-picker').selectOption(mediumAsr.key);
    const afterEviction = await evict(1);
    await page.locator('#model-picker').selectOption(translation.key);
    await expect.poll(cached).toBe(afterEviction);
    await page.locator('#delete-model').click();
    await expect.poll(cached).toBe(0);
    await expect(page.locator('#model-status')).toHaveText('Not downloaded');
    await expect(page.locator('#delete-model')).toBeDisabled();
    assert.equal((await transfers()).length, 1);
  });
}

test('ready graph processes during Models and graph downloads, with independent controls and shared retry', {
  timeout: 45000,
}, async t => {
  const { page, model, run, select, transfers, release } = await controlledDownloads(t);
  const ready = await addLive(page, 'Ready graph', summary.graph);
  const waiting = await addLive(page, 'Waiting graph', translation.graph);
  const startReady = async () => {
    await page.getByRole('button', { name: 'Run graphs' }).click();
    await page.locator('#live-graph').selectOption(ready.id);
    await page.locator('#start-live').click();
    await expect(page.locator('#live-state')).toHaveText('Running');
    await expect(page.getByRole('tabpanel')).toHaveText('Ready summary');
  };
  await select(translation.key);
  await page.locator('#prepare').click();
  await expect(page.locator('#model-status')).toHaveText('Downloading');
  await expect.poll(transfers).toHaveLength(1);
  await assert.rejects(model('modelDelete', translation.key), /Wait for the operation/);
  await startReady();
  await page.locator('#stop-live').click();
  await expect.poll(async () => (await run(ready.id)).session.phase).toBe('idle');
  await page.locator('#live-graph').selectOption(waiting.id);
  await page.locator('#start-live').click();
  await expect(page.locator('#preparation')).toContainText('Downloading');
  await select(translation.key);
  await page.locator('#cancel-download').click();
  await expect(page.locator('#cancel-download')).toBeHidden();
  await expect(page.locator('#model-status')).toHaveText('Downloading');
  assert.deepEqual((await transfers()).map(item => item.aborted), [false]);
  await startReady();

  // A second manual request can start and be canceled while both graphs are active.
  await select(mediumAsr.key);
  await page.locator('#prepare').click();
  await expect.poll(transfers).toHaveLength(2);
  await page.locator('#model-picker').selectOption(translation.key);
  await page.locator('#prepare').click();
  await expect(page.locator('#cancel-download')).toBeVisible();
  await page.locator('#model-picker').selectOption(mediumAsr.key);
  await page.locator('#cancel-download').click();
  await expect(page.locator('#model-status')).toHaveText('Canceled');
  await expect.poll(async () => (await transfers()).map(item => item.aborted)).toEqual([false, true]);
  await page.locator('#model-picker').selectOption(translation.key);
  await release(true);
  await expect(page.locator('#model-status')).toHaveText('Error');
  await expect.poll(async () => (await run(waiting.id)).session.error).toMatch(/Incomplete asset/);
  await expect(page.locator('#prepare')).toHaveText('Retry');
  await release();
  await page.locator('#prepare').click();
  await expect(page.locator('#model-status')).toHaveText('Ready');
  assert.equal((await run(ready.id)).session.phase, 'running');
  await page.getByRole('button', { name: 'Run graphs' }).click();
  await page.locator('#live-graph').selectOption(waiting.id);
  await page.locator('#start-live').click();
  await expect(page.getByRole('tabpanel')).toHaveText('Test input translated');
});

test('graph-initiated download serves two graphs after a third cancels while a ready graph runs and stops', {
  timeout: 45000,
}, async t => {
  const { page, transfers, run, release, model } = await controlledDownloads(t);
  const entries = [];
  for (const name of ['First', 'Second', 'Third']) {
    const entry = await addLive(page, name, translation.graph);
    entries.push(entry);
    await page.locator('#start-live').click();
    await expect(page.locator('#preparation')).toContainText('Downloading');
    await expect(page.locator('#preparation-progress')).toBeVisible();
  }
  await page.evaluate(id => window.desktop.cancel(id), (await run(entries[0].id)).execution);
  await addLive(page, 'Independent processing', summary.graph);
  await page.locator('#start-live').click();
  await expect(page.getByRole('tabpanel')).toHaveText('Ready summary');
  await page.locator('#stop-live').click();
  await phase(page, 'idle');
  assert.deepEqual((await transfers()).map(item => item.aborted), [false]);
  await release();
  for (const { id } of entries.slice(1)) {
    await expect.poll(async () => (await run(id)).items[0]?.item).toBe('Test input translated');
  }
  const urls = (await transfers()).map(item => item.url);
  assert.equal(new Set(urls).size, urls.length);
  assert.equal((await model('modelStatus', translation.key)).state, 'Ready');
  await page.evaluate(id => window.desktop.stop(id), (await run(entries[1].id)).execution);
  await expect.poll(async () => (await run(entries[1].id)).session.phase).toBe('idle');
  assert.equal((await run(entries[2].id)).session.phase, 'running');
});

test('file reservations protect shared voices, allow unrelated deletion and exclude only conflicting starts', {
  timeout: 30000,
}, async t => {
  const { page, app, runtime } = await launch(t);
  await prepareInferenceFixtures(app, runtime, [voice, summary, translation]);
  const speech = await addLive(page, 'Voice graph', voice.graph);
  const blocked = await addLive(page, 'Conflicting graph', translation.graph);
  const other = await addLive(page, 'Independent graph', summary.graph);
  await page.locator('#live-graph').selectOption(speech.id);
  await page.locator('#start-live').click();
  await expect(page.locator('#live-state')).toHaveText('Running');
  await page.getByRole('button', { name: 'Models', exact: true }).click();
  await page.locator('#model-picker').selectOption('kokoro:jf_alpha');
  await expect(page.locator('#model-conflict')).toContainText('Voice graph');
  await expect(page.locator('#delete-model')).toBeDisabled();
  await assert.rejects(page.evaluate(() => window.desktop.model('modelDelete', 'kokoro:jf_alpha')), /Voice graph/);
  await page.locator('#model-picker').selectOption(translation.key);
  await expect(page.locator('#delete-model')).toBeEnabled();
  await holdCache(runtime, translation.key);
  await page.locator('#delete-model').click();
  await expect(page.locator('#model-status')).toHaveText('Deleting');
  await page.getByRole('button', { name: 'Run graphs' }).click();
  await page.locator('#live-graph').selectOption(blocked.id);
  await expect(page.locator('#start-live')).toBeDisabled();
  await page.evaluate(id => window.desktop.startLive(id), blocked.id);
  await expect(page.locator('#errors')).toContainText('Wait for deletion');
  await page.locator('#live-graph').selectOption(other.id);
  await page.locator('#start-live').click();
  await expect(page.getByRole('tabpanel')).toHaveText('Ready summary');
  await runtime.evaluate(() => window.releaseInspection());
  await expect.poll(async () => (await get(page)).models[translation.key].state).toBe('Not downloaded');
  assert.equal((await page.evaluate(key => window.desktop.model('modelStatus', key), voice.key)).state, 'Ready');
  assert.equal((await get(page)).executions.filter(run => run.session.phase === 'running').length, 2);
});

test('a Models status timeout behind a cache lock leaves the primary graph operational', { timeout: 30000 }, async t => {
  const { app, page, runtime } = await launch(t);
  await addLive(page, 'Independent actions', graph([
    spec('Text', 'literal', { value: 'Still running' }), spec('Button', 'action', { label: 'Check output' }),
    spec('Hold', 'held'), spec('Display', 'output'),
  ], [edge('literal', 'value', 'held', 'input'), edge('action', 'trigger', 'held', 'trigger'),
    edge('held', 'value', 'output', 'input1')]));
  await page.locator('#start-live').click();
  await phase(page, 'running');
  await holdCache(runtime, japaneseAsr.key);
  await app.evaluate(() => {
    const schedule = globalThis.setTimeout;
    globalThis.setTimeout = (callback, delay, ...args) => {
      if (delay === 180000) {
        globalThis.expireInspection = callback;
        globalThis.setTimeout = schedule;
      }
      return schedule(callback, delay, ...args);
    };
  });
  await page.getByRole('button', { name: 'Models', exact: true }).click();
  await expect.poll(() => runtime.evaluate(async () => (await navigator.locks.query()).pending
    .some(lock => lock.name.startsWith('model-assets:')))).toBe(true);
  await app.evaluate(() => globalThis.expireInspection());
  await expect(page.locator('#model-error')).toContainText('timed out');
  await runtime.evaluate(() => window.releaseInspection());
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.locator('#model-status')).toHaveText('Not downloaded');
  await page.getByRole('button', { name: 'Run graphs' }).click();
  await page.getByRole('button', { name: 'Check output' }).click();
  await expect(page.getByRole('tabpanel')).toHaveText('Still running');
});

test('Models lets a second voice join a shared download before the first voice cancels', { timeout: 30000 }, async t => {
  const { page, select, transfers, release, model } = await controlledDownloads(t, [voice]);
  const picker = page.locator('#model-picker');
  await select(voice.key);
  await page.locator('#prepare').click();
  await expect.poll(transfers).toHaveLength(1);
  await picker.selectOption('kokoro:jf_alpha');
  await page.locator('#prepare').click();
  await expect(page.locator('#model-status')).toHaveText('Downloading');
  await picker.selectOption(voice.key);
  await page.locator('#cancel-download').click();
  await expect(page.locator('#model-status')).toHaveText('Canceled');
  await assert.rejects(model('modelDelete', voice.key), /kokoro:jf_alpha/);
  assert.deepEqual((await transfers()).map(item => item.aborted), [false]);
  await release();
  await picker.selectOption('kokoro:jf_alpha');
  await expect(page.locator('#model-status')).toHaveText('Ready');
  await expect.poll(async () => (await get(page)).models[voice.key].cachedBytes).toBeGreaterThan(0);
  const urls = (await transfers()).map(item => item.url);
  assert.equal(new Set(urls).size, urls.length);
  assert.ok(urls.some(url => url.endsWith('/jf_alpha.bin')));
  assert.ok(!urls.some(url => url.endsWith('/af_heart.bin')));
});
