import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, protocol, screen, session, systemPreferences, Tray } from 'electron';
import { mkdirSync, readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { desktopTools } from './graph-tools.js';
import { serveGraphs } from './graph-socket.js';
import { DesktopLibrary } from './library.js';
import { exportDraft } from '../extension/graph-library.js';
import { audioToWav } from '../web/synthesized-audio.js';
import { desktopModels } from './models.js';
import { fetchPinnedModelAsset } from './model-transport.js';
import { DesktopExecutions } from './executions.js';
import { GraphShortcuts } from './shortcuts.js';
import { PlaybackCapture } from './playback-capture.js';
import { FocusedTarget } from './focused-target.js';

const root = resolve(import.meta.dirname, '..');
const origin = 'local-voice://desktop';
const appURL = page => `${origin}/desktop/${page}.html`;
const icon = join(root, 'extension/icons/icon-32.png');
const csp = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; media-src blob:; base-uri 'none'; frame-ancestors 'none'";
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.txt': 'text/plain', '.jinja': 'text/plain', '.gz': 'application/gzip' };
const modelSources = JSON.parse(readFileSync(join(import.meta.dirname, 'model-sources.json'), 'utf8'));
const sourcesFor = keys => new Map(keys.flatMap(key => Object.entries(modelSources[key])));
const modelActivity = () => modelOperation && { key: modelOperation.key, action: modelOperation.action };
const defaultModel = 'moonshine-small-ja';
const mac = process.platform === 'darwin';

app.setName('My Audio to Text');
if (!mac) app.commandLine.appendSwitch('ozone-platform', 'x11');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
protocol.registerSchemesAsPrivileged([{ scheme: 'local-voice', privileges: {
  standard: true, secure: true, supportFetchAPI: true, allowServiceWorkers: true, corsEnabled: true,
} }]);

let library, executions, shortcuts, target, tray, management, indicator, primary;
let quitting = false, shutDown = false;
let modelOperation, runtimeSequence = 0, audioSequence = 0;
let trayMenu, graphServer;
const runtimes = new Map(), modelViews = new Map(), floatingDisplays = new Map();
const indicatorWidth = 390;
const deleting = new Set();
const active = id => executions.active.get(id);
const controllerFor = id => active(id)?.controller;

function isFrom(event, window, page) {
  return window && !window.isDestroyed() && event.sender === window.webContents
    && event.senderFrame === window.webContents.mainFrame && event.senderFrame.url === appURL(page);
}

function send(window, channel, ...values) {
  if (window && !window.isDestroyed()) window.webContents.send(channel, ...values);
}

function view() {
  return { library: library.value, executions: executions.views(), shortcutErrors: Object.fromEntries(shortcuts.errors),
    models: Object.fromEntries(modelViews), modelOperation: modelActivity(), platform: process.platform };
}

function statusText({ phase, microphone, waitingForInput, retainedText, error }) {
  if (waitingForInput) return 'Waiting for an input field';
  if (retainedText) return 'Text retained for review';
  return ({ preparing: 'Preparing…', running: microphone ? 'Recording' : 'Running',
    stopping: 'Finishing…', canceling: 'Canceling…' })[phase] || (error ? 'Error' : 'Ready');
}

function publish() {
  if (quitting) return;
  send(management, 'management:update', view());
  if (!tray) return;
  updateTray();
  showIndicator();
}

function showIndicator() {
  const rows = [];
  for (const { graphId, name, controller: { state } } of executions.graphs.values()) {
    const { id, phase, error, microphone, waitingForInput, outputWarning } = state;
    if (phase === 'idle' && !error) continue;
    rows.push({ graphId, name, id, phase, error, microphone, waitingForInput, outputWarning });
  }
  send(indicator, 'indicator:update', rows);
  if (!rows.length) return indicator.hide();
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const width = indicatorWidth;
  const height = Math.min(Math.floor(workArea.height / 2), rows.reduce((sum, row) =>
    sum + (row.error || row.outputWarning || row.waitingForInput ? 112 : 50), 8));
  const bounds = { width, height, x: workArea.x + workArea.width - width - 16, y: workArea.y + workArea.height - height - 16 };
  const previous = indicator.getBounds();
  if (Object.keys(bounds).some(key => bounds[key] !== previous[key])) indicator.setBounds(bounds);
  if (!indicator.isVisible()) indicator.showInactive();
}

function showFloatingDisplay(update) {
  const { sessionId, nodeId, text } = update;
  let displays = floatingDisplays.get(sessionId);
  let display = displays?.get(nodeId);
  if (!display) {
    if (!text) return;
    if (!displays) floatingDisplays.set(sessionId, displays = new Map());
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const width = 300, height = 104, gap = 12;
    // Leave the right edge free as the indicator grows with new executions.
    const reserved = workArea.width >= indicatorWidth + width + 4 * gap ? indicatorWidth + 2 * gap : 0;
    const columns = Math.max(1, Math.floor((workArea.width - reserved - 2 * gap) / (width + gap)));
    const occupied = new Set([...floatingDisplays.values()].flatMap(map => [...map.values()].map(item => item.slot)));
    let slot = 0;
    while (occupied.has(slot)) slot++;
    const x = workArea.x + workArea.width - reserved - (slot % columns + 1) * (width + gap);
    const y = workArea.y + Math.max(gap, workArea.height - (reserved ? gap : 140) - height - Math.floor(slot / columns) * (height + gap));
    const window = makeWindow('floating-display', {
      ...(mac && { type: 'panel' }), frame: false, focusable: false, alwaysOnTop: true,
      skipTaskbar: true, resizable: false, backgroundColor: '#171a22', x, y, width, height,
    });
    display = { window, slot, ready: false, update };
    displays.set(nodeId, display);
    window.once('closed', () => displays.delete(nodeId));
    void window.loadURL(appURL('floating-display')).then(() => {
      display.ready = true;
      renderFloatingDisplay(display);
    }).catch(error => {
      if (!window.isDestroyed()) {
        console.error('Could not load Floating Display:', error.message);
        window.destroy();
      }
    });
    return;
  }
  if (display.update.text === text) return;
  display.update = update;
  renderFloatingDisplay(display);
}

function renderFloatingDisplay({ window, ready, update }) {
  if (!ready || window.isDestroyed()) return;
  send(window, 'floating-display:update', update);
  if (!update.text) window.hide();
  else if (!window.isVisible()) window.showInactive();
}

function closeFloatingDisplays(sessionId) {
  const displays = floatingDisplays.get(sessionId);
  if (!displays) return;
  floatingDisplays.delete(sessionId);
  for (const { window } of displays.values()) window.destroy();
}

function updateTray() {
  const entries = library.value.graphs.filter(entry => entry.kind !== 'subgraph');
  const rows = [];
  for (const { id, name } of entries) {
    const controller = executions.graphs.get(id)?.controller;
    const session = controller?.current;
    const state = controller?.state || { phase: 'idle' };
    const key = shortcuts.bindings.get(id)?.key;
    const action = state.phase === 'preparing' ? 'Cancel preparation' : session ? 'Stop' : 'Start';
    rows.push({
      label: [action + ' · ' + name, statusText(state), key].filter(Boolean).join(' · '),
      enabled: !['stopping', 'canceling'].includes(state.phase),
      click: () => {
        // Let the menu close and the external target regain focus first.
        setTimeout(() => {
          if (quitting || deleting.has(id) || !library.value.graphs.some(entry => entry.id === id)) return;
          if (executions.graphs.get(id)?.controller.current === session) void executions.toggle(id);
        }, 90);
      },
    });
    if (['running', 'stopping'].includes(state.phase)) {
      rows.push({ label: 'Cancel · ' + name, click: () => { void controller.cancel('', session.id); } });
    }
  }
  tray.setToolTip(`My Audio to Text · ${executions.active.size} active`);
  trayMenu = Menu.buildFromTemplate([
    ...rows,
    { type: 'separator' },
    { label: 'Live outputs and actions', submenu: entries.map(({ id, name }) => ({
      label: name, click: () => showManagement('live', id),
    })) },
    { label: 'Graph Library', click: () => showManagement('library') },
    { label: 'Models', click: () => showManagement('models') },
    { label: 'Settings', click: () => showManagement('settings') },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]);
  if (!mac) tray.setContextMenu(trayMenu);
}

function showManagement(page, id) {
  send(management, 'management:navigate', page, id);
  management.show();
  if (mac) app.focus({ steal: true });
  management.focus();
}

function updateSession(record) {
  const { graphId, id, controller, preparation } = record;
  const { phase } = controller.state;
  if (phase === 'canceling' || phase === 'idle') void record.playback?.stop(id);
  if (['stopping', 'canceling', 'idle'].includes(phase)) closeFloatingDisplays(id);
  if (phase === 'idle' && record.runtime) releaseRuntime(record);
  if (phase === 'canceling' && ['Checking', 'Downloading'].includes(preparation?.state)
      && ![...executions.active.values()].some(peer => peer !== record && peer.preparation?.key === preparation.key)) {
    modelViews.set(preparation.key, { ...modelViews.get(preparation.key), state: 'Canceled', error: 'Model preparation canceled. Retry to finish downloading.' });
  }
  if (!quitting && record.context !== controller.current?.id) {
    record.context = controller.current?.id;
    void shortcuts.refresh(graphId).catch(() => {});
  }
  publish();
}

function makeWindow(page, options) {
  const window = new BrowserWindow({ show: false, ...options,
    webPreferences: { preload: join(import.meta.dirname, `${page}-preload.cjs`),
      sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  return window;
}

async function installProtocol() {
  await protocol.handle('local-voice', async request => {
    const url = new URL(request.url);
    if (url.host === 'desktop' && url.pathname.startsWith('/model-asset')) {
      const preparation = url.pathname === '/model-asset' ? modelOperation?.download
        : active(url.pathname.slice('/model-asset/'.length))?.download;
      if (!preparation) return new Response(null, { status: 404 });
      return fetchPinnedModelAsset(request, preparation.sources, preparation.controller.signal);
    }
    const path = resolve(root, '.' + decodeURIComponent(url.pathname));
    const contentType = mime[extname(path)];
    if (url.host !== 'desktop' || request.method !== 'GET' || !path.startsWith(root + sep) || !contentType
        || !/^\/(desktop|extension|web)\//.test(url.pathname)) return new Response(null, { status: 404 });
    try {
      // Open JTalk accepts a URL for the voice bytes read from verified storage.
      const policy = url.pathname === '/web/kokoro-worker.js'
        ? csp.replace("connect-src 'self'", "connect-src 'self' blob:") : csp;
      return new Response(await readFile(path), { headers: {
        'Content-Type': contentType,
        'Content-Security-Policy': policy,
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'X-Content-Type-Options': 'nosniff',
      } });
    } catch { return new Response(null, { status: 404 }); }
  });
  const profile = session.defaultSession;
  profile.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, done) => {
    // Downloads cross only the model transport route from the hidden runtime.
    const external = /^(?:https?|wss?):/.test(details.url);
    const model = details.url.startsWith(`${origin}/model-asset`);
    const slot = runtimes.get(details.webContentsId);
    const allowed = slot && (details.url.startsWith(`${origin}/model-asset?`) ? slot === primary
      : slot.id && details.url.startsWith(`${origin}/model-asset/${slot.id}?`));
    done({ cancel: external || (model && !allowed) });
  });
  const canCapture = (contents, permission, mediaTypes) => {
    const controller = controllerFor(runtimes.get(contents?.id)?.id);
    return permission === 'media' && mediaTypes?.length === 1 && mediaTypes[0] === 'audio'
      && controller?.current?.plan.microphone && controller.state.phase === 'preparing';
  };
  profile.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(Boolean(details.isMainFrame && details.requestingUrl === appURL('runtime')
      && canCapture(contents, permission, details.mediaTypes)));
  });
  profile.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => Boolean(
    requestingOrigin.replace(/\/$/, '') === origin && canCapture(contents, permission, [details.mediaType])));
  profile.on('will-download', event => event.preventDefault());
}

async function run(action, ...args) {
  if (quitting && !['cancel', 'modelCancel'].includes(action)) throw Error('Desktop is quitting.');
  const record = action.startsWith('model') ? null : active(args[0]);
  if (action === 'start') {
    // The preloaded renderer keeps the usual single shortcut path fast.
    const slot = primary.id ? createRuntime() : primary;
    slot.id = record.id;
    record.runtime = slot;
  }
  const slot = record === null ? primary : record?.runtime;
  if (!slot) return;
  if (action === 'cancel') record.download?.controller.abort();
  if (action === 'modelCancel') modelOperation?.download?.controller.abort();
  try { await slot.ready; }
  catch (error) {
    resetRuntime(slot, error.message);
    throw error;
  }
  if (slot.window.isDestroyed()) throw Error('The local graph runtime closed.');
  if (record && slot.id !== record.id) return;
  if (action === 'start') {
    if (record.controller.state.phase !== 'preparing') return;
    record.download = { controller: new AbortController(), sources: sourcesFor(record.controller.current.plan.modelKeys) };
  }
  const request = ++runtimeSequence;
  const timeout = ['start', 'modelPrepare'].includes(action) ? 3_600_000 : action === 'press' ? 300_000 : 180_000;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resetRuntime(slot, 'The local graph runtime did not respond.'), timeout);
    slot.pending.set(request, { id: record?.id, complete({ error, value }) {
      clearTimeout(timer);
      slot.pending.delete(request);
      if (error) reject(Error(error));
      else resolve(value);
    } });
    send(slot.window, 'runtime:command', { request, action, args });
  }).finally(() => {
    if (action === 'start') {
      record.download.controller.abort();
      record.download = null;
    }
  });
}

function createRuntime() {
  const window = makeWindow('runtime', {});
  const slot = { window, pending: new Map(), contents: window.webContents.id };
  runtimes.set(slot.contents, slot);
  slot.ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('Could not load the local graph runtime. Reopen the desktop app.')), 10000);
    const ready = event => {
      if (!isFrom(event, window, 'runtime')) return;
      ipcMain.removeListener('runtime:ready', ready);
      clearTimeout(timeout);
      resolve();
    };
    ipcMain.on('runtime:ready', ready);
    window.on('closed', () => {
      clearTimeout(timeout);
      ipcMain.removeListener('runtime:ready', ready);
      reject(Error('The local graph runtime closed.'));
    });
    window.loadURL(appURL('runtime')).catch(reject);
  });
  void slot.ready.catch(() => {});
  window.webContents.on('render-process-gone', () => resetRuntime(slot, 'The local graph runtime closed unexpectedly.'));
  return slot;
}

function releaseRuntime(record) {
  const slot = record.runtime;
  record.runtime = null;
  slot.id = null;
  for (const command of slot.pending.values()) {
    if (command.id === record.id) command.complete({ error: 'The graph execution ended.' });
  }
  if (slot !== primary) {
    runtimes.delete(slot.contents);
    if (!slot.window.isDestroyed()) slot.window.destroy();
  }
}

function resetRuntime(slot, error) {
  if (!runtimes.delete(slot.contents)) return;
  const record = active(slot.id);
  if (record) {
    record.download?.controller.abort();
    record.runtime = null;
  }
  if (slot === primary) {
    modelOperation?.download?.controller.abort();
    if (!quitting) primary = createRuntime();
  }
  if (!slot.window.isDestroyed()) slot.window.destroy();
  for (const command of slot.pending.values()) command.complete({ error });
  if (record) void record.controller.cancel(error, record.id);
}

function bindIPC() {
  const handle = (page, window, channel, handler) => ipcMain.handle(channel, (event, ...args) => {
    if (!isFrom(event, window(), page)) throw Error('Untrusted desktop request.');
    return handler(...args);
  });
  const listen = (page, window, channel, handler) => ipcMain.on(channel, (event, ...args) => {
    if (isFrom(event, window(), page)) handler(...args);
  });
  const ui = (name, handler) => handle('management', () => management, `management:${name}`, handler);
  const source = event => {
    const slot = runtimes.get(event.sender.id);
    if (isFrom(event, slot?.window, 'runtime')) return slot;
  };
  const runtimeRequest = (name, handler) => ipcMain.handle('runtime:' + name, (event, id, ...args) => {
    if (typeof id !== 'string' || source(event)?.id !== id || !active(id)) throw Error('Untrusted or expired execution.');
    return handler(id, ...args);
  });
  const fromRuntime = (name, handler) => ipcMain.on('runtime:' + name, (event, id, ...args) => {
    if (typeof id === 'string' && source(event)?.id === id && active(id)) handler(id, ...args);
  });
  const fromIndicator = (name, handler) => listen('indicator', () => indicator, `indicator:${name}`, handler);

  ui('get', view);
  ui('add', (name, graph, kind) => {
    if (kind !== undefined && kind !== 'subgraph') throw Error('Unknown graph kind.');
    const entry = library.add(name, graph, kind); publish(); return entry;
  });
  ui('import', (name, value) => { const entry = library.import(name, value); publish(); return entry; });
  ui('extract', (id, revision, shared) => { const result = library.extract(id, revision, shared); publish(); return result; });
  ui('save', (id, revision, graph) => { const entry = library.save(id, revision, graph); publish(); return entry; });
  ui('export', async (graph, id) => {
    const entry = id === undefined ? { id: 'graph', name: 'Graph', description: '' } : library.lookup(id);
    const json = exportDraft(entry, graph, library.value);
    const result = await dialog.showSaveDialog(management, {
      title: 'Export graph JSON', defaultPath: 'processing-graph.json',
      filters: [{ name: 'Graph JSON', extensions: ['json'] }],
    });
    if (!result.canceled && result.filePath) {
      await writeFile(result.filePath, json, { mode: 0o600 });
    }
  });
  ui('select', id => { library.select(id); publish(); });
  ui('shortcut', async (id, value) => {
    try { await shortcuts.change(id, value); }
    finally { publish(); }
  });
  ui('remove', async id => {
    if (executions.graphs.get(id)?.controller.current) throw Error('Stop this graph before deleting it.');
    if (deleting.has(id)) return;
    deleting.add(id);
    try {
      await shortcuts.change(id, '', 'delete');
      executions.graphs.delete(id);
    } finally {
      deleting.delete(id);
      publish();
    }
  });
  ui('live', id => { if (typeof id === 'string' && !deleting.has(id)) void executions.start(id); });
  ui('stop', id => { void controllerFor(id)?.stop(); });
  ui('cancel', id => { void controllerFor(id)?.cancel('', id); });
  ui('press', (id, node) => {
    const controller = controllerFor(id);
    if (controller?.state.phase === 'running'
        && controller.current.plan.actions.some(action => action.id === node)) return run('press', id, node);
  });
  ui('enable-speakers', id => {
    if (['running', 'stopping'].includes(controllerFor(id)?.state.phase)) return run('enableSpeakers', id);
  });
  ui('audio', () => [...executions.graphs.values()].flatMap(record => [...record.audio.values()]));
  ui('save-wav', async (graphId, clip) => {
    const audio = executions.graphs.get(graphId)?.audio.get(clip)?.audio;
    if (!audio) return;
    const result = await dialog.showSaveDialog(management, {
      title: 'Save WAV', defaultPath: 'speech.wav', filters: [{ name: 'WAV audio', extensions: ['wav'] }],
    });
    if (!result.canceled && result.filePath) await writeFile(result.filePath, new Uint8Array(await audioToWav(audio).arrayBuffer()), { mode: 0o600 });
  });
  const updateModel = (key, value, reset = false) => {
    if (reset) modelViews.clear();
    modelViews.set(key, value);
    send(management, 'management:model', { key, value, operation: modelActivity(), reset });
  };
  ui('model', async (action, key = defaultModel) => {
    if (!['modelStatus', 'modelPrepare', 'modelCancel', 'modelDelete'].includes(action)
        || !desktopModels.some(model => model.key === key)) throw Error('Unknown model action or model.');
    if (action === 'modelCancel') {
      if (modelOperation?.key === key && modelOperation.action === 'modelPrepare') return run(action);
      return;
    }
    if (modelOperation) {
      if (action === 'modelStatus') return modelViews.get(key);
      throw Error('Wait for the current model operation to finish.');
    }
    if (action === 'modelDelete' && executions.active.size) throw Error('Stop the active sessions before deleting cached models.');
    modelOperation = { key, action };
    if (action === 'modelPrepare') modelOperation.download = { controller: new AbortController(), sources: sourcesFor([key]) };
    updateModel(key, { state: action === 'modelDelete' ? 'Deleting' : 'Checking' });
    let value;
    try { value = await run(action, key); }
    catch (error) { value = { state: 'Error', error: error.message, retry: action }; }
    finally {
      modelOperation.download?.controller.abort();
      modelOperation = null;
    }
    if (action === 'modelStatus' && value.state === 'Error') value.retry = action;
    // Voice variants can share the removed files.
    updateModel(key, value, action === 'modelDelete' && value.state !== 'Error');
    return value;
  });
  runtimeRequest('microphone', async id => {
    const controller = controllerFor(id);
    const authorized = () => controller.current?.id === id && controller.current.plan.microphone && controller.state.phase === 'preparing';
    if (!authorized()) throw Error('The graph is no longer authorized to request microphone access.');
    if (mac) {
      const status = systemPreferences.getMediaAccessStatus('microphone');
      const allowed = status === 'granted' || (status === 'not-determined' && await systemPreferences.askForMediaAccess('microphone'));
      if (!allowed) throw Error('Allow microphone access in System Settings → Privacy & Security → Microphone, then start again.');
    }
    if (!authorized()) throw Error('Microphone start was canceled.');
  });
  runtimeRequest('playback-start', id => {
    const record = active(id);
    if (!record.controller.current.plan.playback || record.controller.state.phase !== 'preparing') {
      throw Error('The graph is no longer authorized to start playback capture.');
    }
    record.playback ??= new PlaybackCapture(join(dirname(process.execPath), 'playback-audio'),
      (id, pcm) => send(record.runtime?.window, 'runtime:playback-audio', id, pcm),
      (id, message) => { void record.controller.cancel(message, id); });
    return record.playback.start(id);
  });
  runtimeRequest('playback-stop', id => active(id).playback?.stop(id));
  fromRuntime('playback-ack', id => active(id).playback?.acknowledge(id));
  runtimeRequest('insert', (id, text) => controllerFor(id).insert(id, text));
  runtimeRequest('observe-selection', id => controllerFor(id).observeSelection(id));
  ipcMain.on('runtime:response', (event, result) => source(event)?.pending.get(result.request)?.complete(result));
  fromRuntime('failure', (id, message) => { void controllerFor(id).cancel(String(message).slice(0, 700), id); });
  fromRuntime('capture-state', (id, capturing, message) => {
    if (typeof capturing === 'boolean') controllerFor(id).captureState(id, capturing, typeof message === 'string' ? message.slice(0, 700) : undefined);
  });
  fromRuntime('display', (id, ...args) => controllerFor(id).display(id, ...args));
  fromRuntime('floating-display', (id, ...args) => controllerFor(id).floatingDisplay(id, ...args));
  fromRuntime('actions', (id, actions) => {
    const controller = controllerFor(id);
    if (controller.current.admitted) controller.update({ actions });
  });
  fromRuntime('status', (id, node, message, severity, needsActivation) => {
    const record = active(id);
    if (!record.controller.current.admitted) return;
    const status = { id, node, message: String(message).slice(0, 700), severity, needsActivation: needsActivation === true };
    record.status.set(node, status);
    send(management, 'management:node-status', status);
  });
  fromRuntime('preparation', (id, key, title, value) => {
    const record = active(id);
    if (!record.controller.current.admitted || record.controller.state.phase !== 'preparing') return;
    record.preparation = { ...value, id, key, title };
    send(management, 'management:preparation', record.preparation);
    updateModel(key, value);
  });
  fromRuntime('audio', (id, node, audio) => {
    const record = active(id);
    if (!record.controller.current.admitted
        || !record.controller.current.plan.graph.nodes.some(spec => spec.id === node && spec.type === 'AudioOutput')) return;
    const item = { id, graphId: record.graphId, clip: ++audioSequence, node, audio };
    record.audio.set(item.clip, item);
    send(management, 'management:audio', item);
  });
  ipcMain.on('runtime:model-progress', (event, key, progress) => {
    if (source(event) === primary && modelOperation?.key === key && modelOperation.action === 'modelPrepare') updateModel(key, progress);
  });
  fromIndicator('stop', id => { void controllerFor(id)?.toggle(); });
  fromIndicator('dismiss', graphId => {
    const controller = executions.graphs.get(graphId)?.controller;
    if (controller && !controller.current) controller.update({ error: '' });
  });
}

app.on('window-all-closed', () => {});
app.on('before-quit', async event => {
  if (shutDown || !executions) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  graphServer?.close();
  tray?.destroy();
  indicator?.hide();
  let deadline;
  const runtimeCleanup = Promise.race([
    Promise.allSettled([executions.quit(), run('modelCancel')]),
    new Promise(resolve => { deadline = setTimeout(resolve, 3000); }),
  ]).finally(() => clearTimeout(deadline));
  await Promise.all([runtimeCleanup, mac && target.closeGracefully()]);
  if (!mac) target.close();
  shutDown = true;
  app.quit();
});

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (management && !quitting) showManagement('library'); });
  app.whenReady().then(async () => {
    if (!mac && (process.platform !== 'linux' || !process.env.DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland')) {
      throw Error('My Audio to Text Desktop requires macOS or a Linux X11 session.');
    }
    const path = app.getPath('userData');
    mkdirSync(path, { recursive: true, mode: 0o700 });
    library = new DesktopLibrary(join(path, 'desktop-library.json'), mac ? 'Control+Alt+Super+D' : undefined);
    await installProtocol();
    const helper = mac ? [join(dirname(process.execPath), 'focused-text'), []]
      : ['/usr/bin/python3', ['-u', join(import.meta.dirname, 'x11-accessibility.py')]];
    target = new FocusedTarget(...helper, {
      onFailure: (id, error) => { void controllerFor(id)?.cancel(error, id); },
      onSelection: (id, text, error) => controllerFor(id)?.selection(id, text, error),
      onShortcut: (key, context) => { if (!quitting) shortcuts.release(key, context); },
      onLost: error => {
        for (const { id, controller } of executions.active.values()) controller.selection(id, undefined, error);
        shortcuts.lost();
        publish();
      },
    });
    shortcuts = new GraphShortcuts(library, target, id => { if (!deleting.has(id)) void executions.toggle(id); });
    executions = new DesktopExecutions(library, {
      platform: process.platform, target, run, focusPollMs: mac ? 0 : 350,
      checkModels(keys) {
        if (modelOperation?.action === 'modelDelete' && keys.length) throw Error('Wait for model deletion to finish, then start again.');
      },
      onChange: updateSession, onFloatingDisplay: showFloatingDisplay,
      onSelection: update => send(active(update.id)?.runtime?.window, 'runtime:selection', update),
      onDisplay: item => send(management, 'management:display', item),
    });
    target.connect();
    bindIPC();
    primary = createRuntime();
    indicator = makeWindow('indicator', {
      ...(mac && { type: 'panel' }), frame: false, focusable: false, alwaysOnTop: true, skipTaskbar: true, resizable: false,
    });
    await indicator.loadURL(appURL('indicator'));
    management = makeWindow('management', { width: 1100, height: 760, minWidth: 650, minHeight: 470, icon });
    management.on('close', event => { if (!quitting) { event.preventDefault(); management.hide(); } });
    await management.loadURL(appURL('management'));
    tray = new Tray(icon);
    if (mac) {
      tray.on('mouse-down', () => {
        if (!quitting) tray.popUpContextMenu(trayMenu);
      });
    }
    await shortcuts.restore();
    publish();
    management.show();
    if (process.env.MAT_GRAPH_SOCKET) {
      const failed = error => console.error('Graph tools unavailable:', error.message);
      try {
        const call = desktopTools(library, publish);
        graphServer = serveGraphs(process.env.MAT_GRAPH_SOCKET, (name, args) => {
          if (quitting) throw Error('Desktop app is quitting.');
          return call(name, args);
        });
        graphServer.on('error', failed);
      } catch (error) { failed(error); }
    }
  }).catch(error => {
    console.error(error.message);
    if (Notification.isSupported()) new Notification({ title: 'My Audio to Text', body: error.message }).show();
    app.quit();
  });
}
