import { GraphEditor } from '../extension/graph-editor.js';
import { GraphDraftSession, recoveryDrafts } from '../extension/graph-draft-session.js';
import { DisplayNode } from '../web/display-node.js';
import { audioToWav } from '../web/synthesized-audio.js';
import { graphModelRequirements } from '../extension/graph-model-preparation.js';
import { references, resolveSubgraphs } from '../extension/subgraphs.js';
import { desktopModels } from './models.js';
import { assertDesktopGraph, defaultDesktopGraph, desktopNodeTypes, planGraph } from './graph.js';

const android = window.AndroidHost && await import('../android/management-host.js');
const host = android?.host || window.desktop;
const nodeTypes = android?.nodeTypes || desktopNodeTypes;
const models = android?.models || desktopModels;
const element = id => document.getElementById(id);
const sections = [...document.querySelectorAll('main > section')];
const nav = [...document.querySelectorAll('nav [data-page]')];
const displays = new Map(), audioPlayers = new Map(), modelViews = new Map(), statusRows = new Map();
const liveModelKeys = new Map();
let desktopView, androidOperation, sessionId, licenseTicket = 0;
let current, currentPage, editor, draft, editorId, lastLibrary, lastDisplaySpecs, actionError = '';

function errorNotice() { element('errors').textContent = actionError || current?.session.error || ''; }
function run(action) {
  return async (...args) => {
    actionError = '';
    try { await action(...args); }
    catch (error) { actionError = error.message.replace(/^Error invoking remote method '[^']+': Error: /, ''); }
    errorNotice();
  };
}

function button(label, action) {
  const control = document.createElement('button');
  control.type = 'button';
  control.textContent = label;
  control.onclick = run(action);
  return control;
}

if (android) {
  nav.find(control => control.dataset.page === 'live').textContent = 'Live';
  element('live-title').textContent = 'Live';
}

function windowTitle() {
  if (android) return;
  const name = element('live-title').textContent;
  document.title = currentPage === 'live' ? name + ' · My Audio to Text' : 'My Audio to Text';
}

function navigate(page) {
  currentPage = page;
  windowTitle();
  for (const section of sections) section.hidden = section.id !== page;
  for (const control of nav) {
    if (control.dataset.page === (page === 'editor' ? 'library' : page)) control.setAttribute('aria-current', 'page');
    else control.removeAttribute('aria-current');
  }
  if (page === 'models') void inspectModel();
}

async function flush() {
  editor?.commitEdit();
  await draft?.flush();
}

function bindDraft(entry, graph) {
  draft?.close();
  draft = new GraphDraftSession({
    id: entry.id, graph, base: entry.revision, storage: localStorage, sessionId: crypto.randomUUID(),
    validate: graph => assertDesktopGraph(graph, current.library.graphs, entry.kind),
    persist: async (graph, revision) => ({ base: (await host.save(entry.id, revision, graph)).revision }),
    onSaved: graph => { editor.saved = structuredClone(graph); editor.updateSummary(); renderGraphModels(); },
    onState: (state, error) => editor.setSaveState(state, error),
  });
}

async function edit(entry) {
  if (editorId !== entry.id) {
    await flush();
    const graph = assertDesktopGraph(entry.graph, current.library.graphs, entry.kind);
    editor?.dispose();
    const mount = document.createElement('div');
    element('graph-editor').replaceChildren(mount);
    editor = new GraphEditor(mount, graph, {
      nodeTypes, touchSelection: !!android, makeDefault: defaultDesktopGraph,
      definitions: current.library.graphs, kind: entry.kind, graphId: entry.id, subgraphExecutionError: null,
      assertHostGraph: graph => assertDesktopGraph(graph, current.library.graphs, entry.kind),
      onDraft: graph => draft.changed(graph), onRetry: run(flush), onFlush: flush,
      exportFile: graph => host.exportGraph(graph, entry.id),
      onEditSubgraph: run(id => edit(current.library.graphs.find(candidate => candidate.id === id))),
      onCreateSubgraph: async (shared, revision) => {
        const library = await host.extract(entry.id, revision, shared);
        const saved = library.graphs.find(candidate => candidate.id === entry.id);
        bindDraft(saved, saved.graph);
        editor.saved = structuredClone(saved.graph);
        return library;
      },
    });
    bindDraft(entry, graph);
    const checkpoints = recoveryDrafts(localStorage, entry.id).filter(item => item.base === entry.revision);
    for (const checkpoint of checkpoints) draft.keys.add(checkpoint.key);
    const [recovery] = checkpoints;
    if (recovery && JSON.stringify(recovery.graph) !== JSON.stringify(graph)) {
      // Checkpoints can contain invalid settings. Restore the edit for repair
      // or Undo, and let Auto Save validate it before replacing the saved graph.
      editor.edit(() => { editor.draft = recovery.graph; });
      editor.draw();
    }
    editorId = entry.id;
  }
  element('editor-title').textContent = entry.name;
  navigate('editor');
  renderGraphModels();
  editor.scheduleWires();
}

function shortcutForm(entry, library) {
  const form = document.createElement('form');
  form.className = 'graph-shortcut';
  const input = document.createElement('input');
  input.setAttribute('aria-label', 'Global shortcut for ' + entry.name);
  input.maxLength = 64;
  input.spellcheck = false;
  input.placeholder = 'No shortcut';
  input.value = library.shortcuts[entry.id] || '';
  const save = document.createElement('button');
  save.type = 'submit';
  save.textContent = 'Save shortcut';
  form.onsubmit = run(async event => {
    event.preventDefault();
    await host.shortcut(entry.id, input.value);
  });
  const error = document.createElement('span');
  error.setAttribute('role', 'alert');
  error.dataset.graphId = entry.id;
  form.append(input, save);
  if (input.value) form.append(button('Remove shortcut', () => host.shortcut(entry.id, '')));
  form.append(error);
  return form;
}

function renderLibrary(library) {
  const signature = JSON.stringify(library.graphs.map(({ id, revision }) => [id, revision])) + library.selected
    + JSON.stringify(library.shortcuts);
  if (signature === lastLibrary) return;
  lastLibrary = signature;
  const graphs = element('graphs'), picker = element('live-graph'), previous = picker.value;
  const active = document.activeElement?.dataset;
  graphs.replaceChildren();
  picker.replaceChildren();
  liveModelKeys.clear();
  for (const entry of library.graphs) {
    const row = document.createElement('article');
    row.className = 'panel graph-entry';
    row.setAttribute('aria-label', entry.name);
    const name = document.createElement('strong');
    name.textContent = entry.kind === 'subgraph' ? `${entry.name} · Subgraph` : entry.name;
    const actions = document.createElement('div');
    actions.className = 'actions';
    if (android && entry.id === library.selected) {
      const selected = document.createElement('span');
      selected.textContent = 'Keyboard graph';
      selected.className = 'current-graph';
      actions.append(selected);
    } else if (android && entry.kind !== 'subgraph') {
      const select = button('Use for keyboard', () => host.select(entry.id));
      select.dataset.graphId = entry.id; select.dataset.action = 'select';
      actions.append(select);
    }
    const editButton = button('Edit', () => edit(current.library.graphs.find(candidate => candidate.id === entry.id)));
    editButton.dataset.graphId = entry.id; editButton.dataset.action = 'edit';
    actions.append(editButton, button('Duplicate', async () => {
      await flush();
      const saved = current.library.graphs.find(candidate => candidate.id === entry.id);
      await edit(await host.add(`${saved.name.slice(0, 115)} copy`, saved.graph, saved.kind === 'subgraph' ? saved.kind : undefined));
    }), button('Export JSON', async () => {
      await flush();
      await host.exportGraph(current.library.graphs.find(candidate => candidate.id === entry.id).graph, entry.id);
    }));
    row.append(name, actions);
    graphs.append(row);
    if (!android && entry.kind !== 'subgraph') {
      actions.append(button('Launch', () => {
        picker.value = entry.id;
        update(desktopView);
        navigate('live');
      }), button('Delete', async () => {
        if (!confirm('Delete ' + entry.name + ' and its shortcut?')) return;
        await flush();
        await host.remove(entry.id);
        if (editorId === entry.id) {
          draft.close();
          editor.dispose();
          editor = draft = editorId = undefined;
        }
      }));
      row.append(shortcutForm(entry, library));
    }
    try {
      if (entry.kind === 'subgraph') continue;
      const { modelKeys } = planGraph(entry.graph, android ? 'live' : 'desktop', library.graphs);
      picker.add(new Option(entry.name, entry.id));
      liveModelKeys.set(entry.id, modelKeys);
    } catch {
      // Keep an edited draft's current execution accessible until it ends.
      if (!android) picker.add(new Option(entry.name, entry.id));
    }
  }
  if (Array.from(picker.options).some(option => option.value === previous)) picker.value = previous;
  else if (!android) picker.value = library.selected;
  if (active?.graphId && currentPage === 'library') {
    const controls = [...graphs.querySelectorAll('button[data-graph-id]')];
    (controls.find(control => control.dataset.graphId === active.graphId && control.dataset.action === active.action)
      || controls.find(control => control.dataset.graphId === active.graphId))?.focus();
  }
}

const modelPicker = element('model-picker');
for (const model of models) modelPicker.add(new Option(model.title, model.key));
modelPicker.value = 'moonshine-small-ja';
const selectedModel = () => models.find(model => model.key === modelPicker.value);

function progressBar(id, view) {
  const progress = element(id);
  progress.hidden = view?.state !== 'Downloading';
  if (view?.totalBytes) {
    progress.max = view.totalBytes;
    progress.value = view.downloadedBytes || 0;
  }
}

function renderStart(value) {
  const keys = liveModelKeys.get(element('live-graph').value);
  const deleting = keys?.find(key => desktopView?.modelOperations[key]?.deleting);
  element('start-live').disabled = value.session.phase !== 'idle' || !keys || !!deleting;
  element('start-live').title = deleting ? 'Wait for file deletion to finish for ' + deleting : '';
}

function renderModel() {
  const model = modelViews.get(modelPicker.value), state = model?.state || 'Unchecked';
  const active = android && current?.session.phase !== 'idle';
  const operation = android ? androidOperation : desktopView.modelOperations[modelPicker.value];
  const busy = !!(operation?.action || operation?.deleting);
  const conflict = element('model-conflict');
  conflict.textContent = operation?.conflict ? 'Delete unavailable. ' + operation.conflict : '';
  conflict.hidden = !conflict.textContent;
  element('model-status').textContent = state === 'Checking' ? 'Checking cache…' : state;
  element('model-error').textContent = model?.error || '';
  const prepare = element('prepare');
  prepare.textContent = ['Error', 'Canceled'].includes(state) ? 'Retry' : 'Prepare';
  prepare.disabled = !!active || busy || state === 'Ready';
  prepare.onclick = () => modelAction(model?.retry || 'modelPrepare');
  element('cancel-download').hidden = (android && operation?.key !== modelPicker.value) || operation?.action !== 'modelPrepare';
  element('delete-model').disabled = !!active || busy || !!operation?.conflict || !model?.cachedBytes;
  progressBar('model-progress', model);
}

const modelAction = run(async (action, key = modelPicker.value) => {
  await host.model(action, key);
  // Progress and the final state arrive through the model update event.
});

function modelUpdate({ key, value, operation, operations, reset }) {
  if (!android) {
    desktopView.modelOperations = operations;
    if (reset) desktopView.models = {};
    desktopView.models[key] = value;
  }
  const finished = androidOperation && !operation;
  androidOperation = operation;
  if (reset) modelViews.clear();
  modelViews.set(key, value);
  renderModel();
  renderGraphModels();
  if (!android && value.state === 'Unchecked' && key === modelPicker.value && currentPage === 'models') void inspectModel();
  if (!android) renderStart(current);
  if (finished && currentPage === 'models' && key !== modelPicker.value) void modelAction('modelStatus');
}

async function inspectModel() {
  const model = selectedModel(), ticket = ++licenseTicket;
  element('model-title').textContent = model.title;
  element('model-size').textContent = model.size;
  element('model-requirements').textContent = model.requirements || '';
  const notice = element('model-license');
  notice.textContent = '';
  const verifying = androidOperation ? undefined : modelAction('modelStatus');
  const licenses = [model.url, ...(model.links || []).map(link => link.url).filter(url => url.endsWith('.txt'))];
  try {
    const contents = await Promise.all(licenses.map(async url => {
      const response = await fetch(url);
      if (!response.ok) throw Error('License notice unavailable.');
      return response.text();
    }));
    if (ticket === licenseTicket) notice.textContent = contents.join('\n\n');
  } catch (error) { if (ticket === licenseTicket) notice.textContent = error.message; }
  await verifying;
}

function renderGraphModels() {
  if (!current) return;
  let editorKeys = [];
  if (editor) try {
    editorKeys = graphModelRequirements(resolveSubgraphs(editor.saved, current.library.graphs)).map(({ key }) => key);
  } catch { /* Graph validation presents the structural error. */ }
  const liveKeys = current.session.phase === 'idle' ? liveModelKeys.get(element('live-graph').value) || [] : current.session.modelKeys;
  for (const [id, keys] of [
    ['editor-models', editorKeys],
    ['live-models', liveKeys],
  ]) {
    const container = element(id);
    const signature = JSON.stringify(keys.map(key => [key, modelViews.get(key)?.state]));
    if (signature === container.dataset.models) continue;
    container.dataset.models = signature;
    container.hidden = !keys.length;
    container.replaceChildren(...keys.map(key => {
      const label = models.find(model => model.key === key)?.title || key;
      const state = modelViews.get(key)?.state;
      return button(state ? `${label} · ${state}` : label, () => {
        modelPicker.value = key;
        navigate('models');
      });
    }));
  }
}

function renderPreparation(view) {
  const label = element('preparation');
  label.hidden = !view;
  label.textContent = view ? `${view.title} · ${view.state}` : '';
  progressBar('preparation-progress', view);
}

function renderActions({ id, phase, actions = [] }) {
  if (!android) actions = actions.filter(action => action.presentation !== 'floating');
  const container = element('live-action-buttons');
  element('live-actions').hidden = !actions.length;
  const existing = new Map([...container.children].map(control => [control.dataset.node, control]));
  for (const [index, action] of actions.entries()) {
    const control = existing.get(action.id) || button(action.label, () => {});
    existing.delete(action.id);
    control.dataset.node = action.id;
    control.textContent = action.label;
    control.disabled = phase !== 'running' || !!action.disabled;
    control.title = action.reason || action.id;
    control.onclick = run(() => host.press(id, action.id));
    if (container.children[index] !== control) container.insertBefore(control, container.children[index] || null);
  }
  for (const control of existing.values()) control.remove();
}

function renderSpeakerControl() {
  element('enable-speakers').hidden = !['running', 'stopping'].includes(current?.session.phase)
    || ![...statusRows.values()].some(row => row.dataset.needsActivation === 'true');
}

function showStatus({ node, message, severity, needsActivation }) {
  const list = element('node-status');
  let row = statusRows.get(node);
  if (!row) {
    row = document.createElement('li');
    statusRows.set(node, row);
    list.append(row);
  }
  row.textContent = `${node} · ${message}`;
  row.dataset.severity = severity || '';
  row.dataset.needsActivation = String(needsActivation);
  list.hidden = false;
  renderSpeakerControl();
}

function clearAudio() {
  for (const { url } of audioPlayers.values()) URL.revokeObjectURL(url);
  audioPlayers.clear();
  element('audio-outputs').replaceChildren();
}

function showAudio({ id, graphId, clip, node, audio }) {
  if (audioPlayers.has(clip) || (!android && !desktopView.executions.some(run => run.execution === id))) return;
  const url = URL.createObjectURL(audioToWav(audio));
  const card = document.createElement('article'), player = document.createElement('audio');
  card.className = 'panel actions';
  player.controls = true;
  player.src = url;
  player.setAttribute('aria-label', `Generated speech · ${node}`);
  card.append(player, button('Save WAV', () => android ? host.saveWav(clip) : host.saveWav(graphId, clip)));
  audioPlayers.set(clip, { url, id, card });
  card.hidden = !android && id !== sessionId;
  element('audio-outputs').append(card);
}

function renderDisplays(specs) {
  const signature = JSON.stringify(specs);
  if (lastDisplaySpecs === signature) return false;
  lastDisplaySpecs = signature;
  displays.clear();
  element('displays').replaceChildren();
  for (const { id, settings } of specs) {
    const card = document.createElement('article');
    card.className = 'panel';
    const title = document.createElement('h3');
    title.textContent = settings.title || `Display · ${id}`;
    const list = document.createElement('div');
    list.setAttribute('role', 'tablist'); list.setAttribute('aria-label', title.textContent);
    const panels = {}, tabs = {};
    function select(port) {
      for (const key of Object.keys(tabs)) {
        tabs[key].setAttribute('aria-selected', String(port === key));
        tabs[key].tabIndex = port === key ? 0 : -1;
        panels[key].hidden = port !== key;
      }
    }
    const display = new DisplayNode((fragment, port) => panels[port].replaceChildren(fragment), settings);
    for (const [index, port] of Object.keys(display.inputs).entries()) {
      const tab = button(settings.inputLabels?.[port] || `Input ${index + 1}`, () => select(port));
      tab.setAttribute('role', 'tab');
      tab.id = `live-${id}-${port}-tab`;
      tabs[port] = tab;
      const panel = document.createElement('div');
      panel.id = `live-${id}-${port}`;
      panel.setAttribute('role', 'tabpanel'); panel.setAttribute('aria-labelledby', tab.id); panel.tabIndex = 0;
      tab.setAttribute('aria-controls', panel.id);
      panels[port] = panel;
      list.append(tab);
    }
    list.onkeydown = event => {
      const keys = Object.keys(tabs), index = Object.values(tabs).indexOf(event.target);
      if (index < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = ({ Home: 0, End: keys.length - 1, ArrowLeft: (index + keys.length - 1) % keys.length,
        ArrowRight: (index + 1) % keys.length })[event.key];
      select(keys[next]); tabs[keys[next]].focus();
    };
    select(Object.keys(tabs)[0]);
    card.append(title, list, ...Object.values(panels));
    element('displays').append(card);
    displays.set(id, display);
  }
  return true;
}

function showItem({ node, port, item }) { displays.get(node)?.render(item, port); }
function update(value) {
  if (!android) {
    const picker = element('live-graph');
    const previous = desktopView;
    desktopView = value;
    renderLibrary(value.library);
    for (const error of element('graphs').querySelectorAll('.graph-shortcut [role="alert"]')) {
      error.textContent = value.shortcutErrors[error.dataset.graphId] || '';
    }
    const runs = value.executions;
    const live = runs.filter(run => run.session.phase !== 'idle');
    if (live.length === 1 && (!previous || !previous.executions.some(run => run.execution === live[0].execution))) {
      picker.value = live[0].graphId;
    }
    const selected = runs.find(run => run.graphId === picker.value);
    element('live-title').textContent = selected?.name || picker.selectedOptions[0]?.text || 'Run graphs';
    windowTitle();
    const list = element('live-sessions');
    const rows = runs.filter(run => run.session.phase !== 'idle' || run.session.error || run.session.retainedText);
    list.hidden = !rows.length;
    list.replaceChildren(...rows.map(({ graphId, name, session }) => {
      const state = session.retainedText ? 'retained text' : session.phase;
      const label = session.error ? state + ' · error' : state;
      const control = button(name + ' · ' + label, () => { picker.value = graphId; update(desktopView); });
      control.setAttribute('aria-pressed', String(graphId === picker.value));
      return control;
    }));
    const key = element('live-shortcut');
    key.textContent = value.library.shortcuts[picker.value] || '';
    key.hidden = !key.textContent;
    value = { ...value, session: { phase: 'idle' }, items: [], nodeStatus: [], ...selected };
    for (const [clip, player] of audioPlayers) {
      if (!runs.some(run => run.execution === player.id)) {
        URL.revokeObjectURL(player.url);
        player.card.remove();
        audioPlayers.delete(clip);
      } else player.card.hidden = player.id !== value.execution;
    }
  } else renderLibrary(value.library);
  current = value;
  if (editor) editor.definitions = value.library.graphs;
  androidOperation = value.modelOperation;
  modelViews.clear();
  for (const [key, model] of Object.entries(value.models)) modelViews.set(key, model);
  const next = android ? value.session.id : value.execution;
  if ((next || !android) && next !== sessionId) {
    sessionId = next;
    lastDisplaySpecs = undefined;
    if (!android) element('live-action-buttons').replaceChildren();
    statusRows.clear();
    element('node-status').replaceChildren();
    element('node-status').hidden = true;
    if (android) clearAudio();
  }
  value.nodeStatus.forEach(showStatus);
  renderSpeakerControl();
  renderActions(value.session);
  renderPreparation(value.session.phase === 'preparing' ? value.preparation : undefined);
  renderGraphModels();
  if (!android) {
    element('accessibility-help').textContent = value.platform === 'darwin'
      ? 'Enable My Audio to Text in System Settings → Privacy & Security → Device Control and Data Access (Accessibility). Dictation pastes at the current focus and skips text when a destination is unavailable.'
      : 'Enable assistive technology in your X11 desktop session and reopen the target application. Dictation holds text while it waits for a supported input field.';
  }
  const { phase, microphone } = value.session;
  const active = phase !== 'idle';
  renderStart(value);
  element('live-graph').disabled = !!android && active;
  element('stop-live').hidden = phase !== 'running';
  element('cancel-live').hidden = !active || phase === 'canceling';
  element('live-state').textContent = ({ preparing: 'Preparing…', running: microphone ? 'Recording' : 'Running',
    stopping: 'Finishing…', canceling: 'Canceling…' })[phase] || '';
  const { waitingForInput, outputWarning, selectionWarning, retainedText = '' } = value.session;
  const focusStatus = element('focused-output-status');
  focusStatus.textContent = [waitingForInput && 'Waiting for an input field.', outputWarning, selectionWarning].filter(Boolean).join(' ');
  focusStatus.hidden = !focusStatus.textContent;
  element('retained-output').hidden = !retainedText;
  if (!retainedText) element('retained-output').open = false;
  const recovery = element('retained-output-text');
  if (recovery.value !== retainedText) recovery.value = retainedText;
  const rebuilt = renderDisplays(value.session.displays || []);
  if (android && phase === 'preparing') for (const display of displays.values()) {
    for (const port of Object.keys(display.inputs)) display.render([], port);
  }
  // Desktop receives each change through onDisplay. Replaying snapshots over
  // mounted panels would discard text selections on unrelated session updates.
  if (android || rebuilt) value.items.forEach(showItem);
  renderModel();
  errorNotice();
}

for (const control of nav) control.onclick = () => { actionError = ''; navigate(control.dataset.page); errorNotice(); };
element('back').onclick = run(async () => { await flush(); navigate('library'); });
element('add-graph').onsubmit = run(async event => {
  event.preventDefault();
  await flush();
  const input = element('graph-name');
  await edit(await host.add(input.value));
  input.value = '';
});
element('import').onclick = () => element('import-file').click();
element('import-file').onchange = run(async ({ target }) => {
  try {
    const file = target.files[0];
    if (!file) return;
    await flush();
    await edit(await host.importGraph(file.name.replace(/\.json$/i, '').slice(0, 120) || 'Imported graph', JSON.parse(await file.text())));
  } finally { target.value = ''; }
});
element('cancel-download').onclick = () => modelAction('modelCancel');
element('delete-model').onclick = () => modelAction('modelDelete');
modelPicker.onchange = () => { renderModel(); void inspectModel(); };
element('live-graph').onchange = () => {
  if (!android) return update(desktopView);
  element('start-live').disabled = current.session.phase !== 'idle' || !element('live-graph').value;
  renderGraphModels();
};
element('start-live').onclick = run(async () => {
  if (android) {
    await flush();
    return host.startLive(element('live-graph').value);
  }
  const graphId = element('live-graph').value;
  if (editorId && (editorId === graphId || references(current.library, editorId).some(entry => entry.id === graphId))) {
    await flush();
  }
  await host.startLive(graphId);
});
element('stop-live').onclick = run(() => host.stop(current.session.id));
element('cancel-live').onclick = run(() => host.cancel(current.session.id));
element('enable-speakers').onclick = run(() => host.enableSpeakers(current.session.id));
host.onUpdate(update);
host.onNavigate((page, graphId) => {
  if (graphId && !android) {
    element('live-graph').value = graphId;
    update(desktopView);
  }
  actionError = '';
  navigate(page);
  errorNotice();
});
host.onDisplay(item => {
  if (android) return showItem(item);
  const owner = desktopView.executions.find(run => run.execution === item.id);
  if (!owner) return;
  owner.items = owner.items.filter(old => old.node !== item.node || old.port !== item.port);
  owner.items.push(item);
  if (sessionId === item.id) showItem(item);
});
host.onModel(modelUpdate);
host.onAudio(showAudio);
host.onNodeStatus(status => {
  if (android) return showStatus(status);
  const owner = desktopView.executions.find(run => run.execution === status.id);
  if (!owner) return;
  owner.nodeStatus = owner.nodeStatus.filter(old => old.node !== status.node);
  owner.nodeStatus.push(status);
  if (sessionId === status.id) showStatus(status);
});
host.onPreparation(info => {
  if (android) return renderPreparation(info);
  const owner = desktopView.executions.find(run => run.execution === info.id);
  if (!owner) return;
  owner.preparation = info;
  if (sessionId === info.id) renderPreparation(info);
});
update(await host.get());
(await host.audio()).forEach(showAudio);
navigate('library');
