import { GraphLibraryState } from '../desktop/library-state.js';
import { desktopNodeTypes, planGraph } from '../desktop/graph.js';
import { DesktopSession } from '../desktop/session.js';
import { createGraphRuntime } from '../desktop/graph-runtime.js';
import { desktopModels, desktopAssetCache } from '../desktop/models.js';
import { PLAYBACK_AUDIO } from '../extension/graph.js';
import { exportDraft } from '../extension/graph-library.js';
import { graphModelRequirements } from '../extension/graph-model-preparation.js';
import { audioToWav } from '../web/synthesized-audio.js';
import { capabilities, checkCapabilities } from './capabilities.js';
import { androidMicrophone, decodePcm16 } from './microphone.js';
import { native, onNative } from './native.js';
import { isNativeModel, nativeCache, nativeWorker } from './moonshine.js';

export const models = desktopModels.map(model => isNativeModel(model.key)
  ? { ...model, requirements: 'Native Android CPU. Allow at least 2 GB free RAM and enough storage for the model.' }
  : model);

const nativeSpeechType = type => ({
  ...desktopNodeTypes[type],
  ai: { ...desktopNodeTypes[type].ai, runtime: 'Native Android CPU' },
  help: desktopNodeTypes[type].help.replace('CPU WASM', 'native Android CPU'),
});
export const nodeTypes = {
  ...desktopNodeTypes,
  SpeechToTextMoonshineSmallJa: nativeSpeechType('SpeechToTextMoonshineSmallJa'),
  SpeechToTextMoonshineMediumEn: nativeSpeechType('SpeechToTextMoonshineMediumEn'),
  FocusedInputTextOutputNode: { ...desktopNodeTypes.FocusedInputTextOutputNode,
    label: 'Focused input text output',
    help: 'Commit each connected nonempty TEXT delivery to the current editable field using the Android voice keyboard. Start the graph from the keyboard.',
  },
  [PLAYBACK_AUDIO]: { ...desktopNodeTypes[PLAYBACK_AUDIO],
    help: 'Captures eligible playback from other Android apps. Start from Live and grant Android capture consent.' },
  SelectedText: { ...desktopNodeTypes.SelectedText,
    help: 'Observe text selected in the Live test field or the current editable field when the voice keyboard is active.',
  },
};

const storageKey = 'android-graph-library-v1';
const library = new GraphLibraryState(() => JSON.parse(localStorage.getItem(storageKey)),
  value => localStorage.setItem(storageKey, JSON.stringify(value)), {});
const selectionListeners = new Set();
const listeners = new Map(), modelViews = new Map(), items = new Map(), audio = new Map(), status = new Map();
let modelOperation, preparation, captureMode, clipSequence = 0;

function publish(event, value) { listeners.get(event)?.(value); }
function subscribe(event) { return callback => listeners.set(event, callback); }
function currentView() {
  return {
    library: library.value,
    session: { ...session.state, modelKeys: session.current?.plan.modelKeys || [] },
    models: Object.fromEntries(modelViews), modelOperation, preparation,
    items: [...items.values()], nodeStatus: [...status.values()],
  };
}
function refresh() { publish('update', currentView()); }

function showStatus(node, message, severity, needsActivation) {
  const update = { node, message, severity, needsActivation };
  status.set(node, update);
  publish('nodeStatus', update);
}

const runtime = createGraphRuntime({
  insert: (id, text) => session.insert(id, text),
  failure: (id, message) => { void session.cancel(message, id); },
  captureState: (...args) => session.captureState(...args),
  display: (...args) => session.display(...args),
  floatingDisplay: (...args) => session.floatingDisplay(...args),
  microphone: id => native('micStart', id),
  playbackStart: id => native('playbackStart', id),
  playbackStop: id => native('playbackStop', id),
  onPlaybackAudio(callback) {
    return onNative('playbackPcm', ([id, bytes]) => callback(id, decodePcm16(bytes)));
  },
  speaker: id => native('audioFocus', id),
  observeSelection: id => session.observeSelection(id),
  onSelection(callback) {
    selectionListeners.add(callback);
    return () => selectionListeners.delete(callback);
  },
  status(id, ...args) { if (id === session.current?.id) showStatus(...args); },
  actions(id, actions) { if (id === session.current?.id) session.update({ actions }); },
  audio(id, node, item) {
    if (id !== session.current?.id) return;
    const clip = ++clipSequence;
    const record = { clip, node, audio: item };
    audio.set(clip, record);
    publish('audio', record);
  },
  preparation(id, key, title, view) {
    if (id !== session.current?.id) return;
    preparation = { key, title, ...view };
    modelViews.set(key, view);
    publish('preparation', preparation);
  },
  modelProgress: updateModel,
}, {
  createMicrophone: androidMicrophone,
  createCache(manifest) {
    if (manifest.id === 'moonshine/small-streaming-ja') return nativeCache('moonshine-small-ja');
    if (manifest.id === 'moonshine/medium-streaming-en') return nativeCache('moonshine-medium-en');
    return desktopAssetCache(manifest);
  },
  moonshineJapaneseWorkerFactory: () => nativeWorker(session.current.id, 'moonshine-small-ja'),
  moonshineWorkerFactory: () => nativeWorker(session.current.id, 'moonshine-medium-en'),
  checkCapabilities: graph => checkCapabilities(graphModelRequirements(graph)
    .map(({ key }) => key).filter(key => !isNativeModel(key))),
});

const session = new DesktopSession({
  platform: 'android',
  target: {
    async request(action, id, text) {
      if (action === 'insert') {
        return { outcome: await native('insert', id, text) };
      } else if (action === 'observe-selection') {
        const selected = captureMode === 'keyboard' ? await native('selection', id) : liveSelection();
        session.selection(id, selected ?? '');
      }
    },
  },
  run: (action, ...args) => runtime[action](...args),
  onChange(state) {
    const plan = session.current?.plan;
    const status = [state.error, state.waitingForInput && 'Waiting for an input field.', state.outputWarning,
      state.retainedText && 'Text retained. Open My Audio to Text → Live to review and copy it.'].filter(Boolean).join(' ');
    void native('session', state.id || '', state.phase, status, !!plan?.focused, !!plan?.selectedText);
    if (state.phase === 'idle') captureMode = undefined;
    refresh();
  },
  onSelection(update) { selectionListeners.forEach(listener => listener(update)); },
  onDisplay(update) {
    items.set(JSON.stringify([update.node, update.port]), update);
    publish('display', update);
  },
  onFloatingDisplay({ sessionId, nodeId, text }) {
    void native('floating', sessionId, nodeId, text).catch(() => {});
  },
});

onNative('cancel', message => session.cancel(message));
onNative('focusedInput', id => session.focusAvailable(id));
onNative('selection', text => session.selection(session.current?.id, text));
onNative('keyboard', async action => {
  try {
    if (action === 'start') await start(library.value.selected, 'keyboard');
    if (action === 'stop') await session.stop();
    if (action === 'cancel') await session.cancel();
  } catch (error) { await native('keyboardError', error.message); }
});

async function start(id, mode) {
  if (modelOperation) throw Error('Finish or cancel model preparation before starting a graph.');
  if (session.current || captureMode) return;
  const plan = planGraph(library.lookup(id).graph, mode, library.value.graphs);
  captureMode = mode;
  items.clear();
  audio.clear();
  status.clear();
  preparation = undefined;
  try {
    await native('allowDownloads', plan.modelKeys);
    await session.start(plan);
  } catch (error) {
    captureMode = undefined;
    throw error;
  } finally {
    // Start may finish after Cancel. Session cleanup already revokes the permit.
    if (session.current?.plan === plan && session.state.phase === 'running') await native('clearDownloads');
  }
}

function updateModel(key, value, reset = false) {
  if (reset) modelViews.clear();
  modelViews.set(key, value);
  publish('model', { key, value, operation: modelOperation, reset });
}

async function model(action, key) {
  if (action === 'modelCancel') {
    if (modelOperation?.action === 'modelPrepare') {
      modelOperation.canceled = true;
      runtime.modelCancel();
    }
    return;
  }
  if (modelOperation || captureMode || session.current) return;
  if (!['modelStatus', 'modelPrepare', 'modelDelete'].includes(action) || !desktopModels.some(model => model.key === key)) {
    throw Error('Unknown model operation.');
  }
  const operation = { key, action, canceled: false };
  modelOperation = operation;
  updateModel(key, { ...modelViews.get(key), state: 'Checking', error: '' });
  let result;
  try {
    if (action === 'modelPrepare') {
      if (!isNativeModel(key)) await checkCapabilities([key]);
      if (!operation.canceled) await native('allowDownloads', [key]);
    }
    if (!operation.canceled) result = await runtime[action](key);
  } catch (error) { result = { state: 'Error', error: error.message }; }
  finally {
    if (action === 'modelPrepare') await native('clearDownloads');
    if (operation.canceled && result?.state !== 'Ready') {
      result = { ...result, state: 'Canceled', error: 'Model preparation canceled. Retry to finish.' };
    }
    modelOperation = undefined;
    updateModel(key, result, action === 'modelDelete');
  }
}

function mutate(operation) {
  return (...args) => {
    const result = operation.apply(library, args);
    refresh();
    return result;
  };
}

async function save(name, mime, blob) {
  if (blob.size > 32 * 1024 * 1024) throw Error('Export exceeds 32 MiB.');
  const url = await new Promise((resolve, reject) => {
    const file = new FileReader();
    file.onload = () => resolve(file.result);
    file.onerror = () => reject(file.error);
    file.readAsDataURL(blob);
  });
  return native('export', name, mime, url.slice(url.indexOf(',') + 1));
}

export const host = {
  get: currentView,
  add: mutate(library.add), select: mutate(library.select), save: mutate(library.save),
  extract: mutate(library.extract), importGraph: mutate(library.import),
  exportGraph: (graph, id) => {
    const entry = library.lookup(id);
    return save(entry.name + '.json', 'application/json',
      new Blob([exportDraft(entry, graph, library.value)], { type: 'application/json' }));
  },
  startLive: id => start(id, 'live'),
  stop: () => session.stop(), cancel: () => session.cancel(),
  model, press: runtime.press,
  enableSpeakers: async id => { await native('audioFocus', id); runtime.enableSpeakers(id); },
  audio: () => [...audio.values()],
  saveWav: clip => save('graph-audio.wav', 'audio/wav', audioToWav(audio.get(clip).audio)),
  onUpdate: subscribe('update'), onDisplay: subscribe('display'), onModel: subscribe('model'),
  onAudio: subscribe('audio'), onNodeStatus: subscribe('nodeStatus'), onPreparation: subscribe('preparation'),
  onNavigate: subscribe('navigate'),
};

const element = id => document.getElementById(id);
const style = document.createElement('link');
style.rel = 'stylesheet';
style.href = '../android/management.css';
document.head.append(style);

element('library-shortcut').parentElement.hidden = true;
element('shortcut-form').hidden = true;
element('accessibility-help').closest('details').hidden = true;
const settings = document.createElement('div');
settings.className = 'panel';
const help = document.createElement('p');
help.textContent = 'Enable and select the voice keyboard in Android, then use Start in an editable field. Choose its graph in Graph Library.';
const controls = document.createElement('div');
controls.className = 'actions';
for (const [label, action] of [
  ['Enable voice keyboard', 'keyboardSettings'], ['Choose keyboard', 'keyboardPicker'],
  ['Allow floating overlays', 'overlaySettings'], ['Show recording notifications', 'notificationPermission'],
]) {
  const control = document.createElement('button');
  control.textContent = label;
  control.onclick = async () => {
    try { await native(action); }
    catch (error) { element('errors').textContent = error.message; }
  };
  controls.append(control);
}
const capabilityView = document.createElement('p');
capabilityView.setAttribute('role', 'status');
const check = document.createElement('button');
check.textContent = 'Check model capabilities';
check.onclick = async () => {
  capabilityView.textContent = 'Checking Android WebView…';
  try {
    const { secure, isolated, cache, wasm, jspi, webgpu, f16 } = await capabilities();
    capabilityView.textContent = `Worker WASM ${wasm ? 'available' : 'unavailable'} · Secure context ${secure ? 'yes' : 'no'} · Cache Storage ${cache ? 'available' : 'unavailable'} · Cross-origin isolation ${isolated ? 'available' : 'unavailable'} · WASM JSPI ${jspi ? 'available' : 'unavailable'} · Worker WebGPU ${webgpu ? 'available' : 'unavailable'} · shader-f16 ${f16 ? 'available' : 'unavailable'}`;
  } catch (error) { capabilityView.textContent = error.message; }
};
controls.append(check);
settings.append(help, controls, capabilityView);
element('settings').append(settings);

const selectionField = document.createElement('textarea');
selectionField.id = 'android-selection';
selectionField.rows = 2;
const label = document.createElement('label');
label.htmlFor = selectionField.id;
label.textContent = 'Test field for Selected Text';
const selectionPanel = document.createElement('div');
selectionPanel.className = 'panel';
selectionPanel.append(label, selectionField);
element('live').append(selectionPanel);
function liveSelection() {
  return selectionField.value.slice(selectionField.selectionStart, selectionField.selectionEnd);
}
selectionField.addEventListener('select', () => {
  if (captureMode === 'live') session.selection(session.current?.id, liveSelection());
});

await native('ready');
