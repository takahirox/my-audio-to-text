import { displayInputs } from '../web/display-node.js';
import { snapshotItem } from '../web/paired-text.js';
import { executableGraph, PLAYBACK_AUDIO } from '../extension/graph.js';
import { buildGraph } from '../extension/graph-runtime.js';
import { graphActions, pressGraphButton } from '../extension/graph-actions.js';
import { prepareGraphModelAssets } from '../extension/graph-model-preparation.js';
import { FOCUSED_OUTPUT, MICROPHONE } from './graph.js';
import { desktopAssetCache, desktopModels } from './models.js';
import { createPlaybackNodes } from './playback-source.js';
import { FocusedApplicationTextOutputNode } from './focused-output.js';

export function createGraphRuntime(host, {
  createMicrophone, createCache = desktopAssetCache, checkCapabilities, assetsPreparedByHost = false,
  moonshineJapaneseWorkerFactory, moonshineWorkerFactory,
}) {
  const cachePromises = new Map();
  const executions = new Map();
  const downloads = new Map();

  function modelCache(key) {
    const model = desktopModels.find(model => model.key === key);
    if (!model) throw Error('Unknown desktop model.');
    if (!cachePromises.has(key)) cachePromises.set(key, model.manifest().then(createCache)
      .catch(error => { cachePromises.delete(key); throw error; }));
    return cachePromises.get(key);
  }

  // The runtime owns delivery and snapshots. The graph view renders the shared ITEM view.
  class DesktopDisplayNode {
    outputs = {};
    constructor(settings, show) { this.inputs = displayInputs(settings.inputCount); this.show = show; }
    start(context) { this.signal = context.signal; }
    receiveInputs(values, context) {
      if (context.signal !== this.signal || context.signal.aborted) return;
      for (const [port, item] of Object.entries(values)) {
        this.show(port, snapshotItem(item), context.provisionalInputs.includes(port));
      }
    }
  }

  async function start(id, graph) {
    if (executions.has(id)) throw Error('Duplicate execution.');
    const controller = new AbortController(), { signal } = controller;
    const owner = { id, controller };
    executions.set(id, owner);
    const captures = new Set();
    const onCaptureChange = (node, capturing) => {
      const wasCapturing = captures.size > 0;
      if (capturing) captures.add(node);
      else captures.delete(node);
      const isCapturing = captures.size > 0;
      if (executions.get(id) === owner && wasCapturing !== isCapturing) host.captureState(id, isCapturing);
    };
    const active = () => executions.get(id) === owner && !signal.aborted;
    const fail = message => { if (active()) host.failure(id, message); };
    const status = (node, message, severity, needsActivation) => {
      if (active()) host.status(id, node, message, severity, needsActivation);
    };
    const playbackNode = createPlaybackNodes(host, id);
    const onEvent = (event, node) => {
      if (event.message) status(node, event.message, event.severity || (event.type === 'error' ? 'error' : undefined));
    };
    try {
      const runtime = buildGraph(graph, {
        preload: true,
        moonshineJapaneseWorkerFactory, moonshineWorkerFactory,
        async observeSelection(publish, signal, unavailable) {
          let delivered = false;
          const unsubscribe = host.onSelection(update => {
            if (update.id !== id || !active() || signal.aborted) return;
            delivered = true;
            if (update.error) unavailable(Error(update.error));
            else publish(update.text);
          });
          signal.addEventListener('abort', unsubscribe, { once: true });
          const initial = await host.observeSelection(id);
          if (!delivered && active() && !signal.aborted) publish(initial);
        },
        onSelectionUnavailable: (node, message) => status(node, `Selected Text unavailable. ${message}`, 'warning'),
        formatterOptions: { separatePreviews: true },
        hostNodes: {
          [PLAYBACK_AUDIO]: ({ id: node }) => playbackNode(capturing => onCaptureChange(node, capturing)),
          [MICROPHONE]: ({ id: node }) => createMicrophone(id, fail, capturing => onCaptureChange(node, capturing)),
          [FOCUSED_OUTPUT]: () => new FocusedApplicationTextOutputNode(text => host.insert(id, text)),
          Display: ({ id: node, settings }) => new DesktopDisplayNode(settings, (port, item, provisional) => {
            if (active()) host.display(id, node, port, item, provisional);
          }),
        },
        onError(error, node) {
          if (runtime.audioSources.has(node) || graph.nodes.some(spec => spec.id === node && spec.type === FOCUSED_OUTPUT)) fail(error.message);
          else {
            status(node, error.message, 'error');
            if (runtime.speechNodes.has(node)) reconcileCapture(error.message);
            owner.publishActions?.();
          }
        },
        onSpeechEvent(event, node) {
          onEvent(event, node);
          if (event.branchUnavailable) reconcileCapture(event.message);
        },
        onTextProcessingEvent: onEvent,
        onIfConditionEvent: onEvent,
        onTtsState: (message, node, event) => onEvent({ ...event, message }, node),
        onTranslationState: (message, node, severity) => status(node, message, severity),
        onHoldState: (state, node) => status(node, state),
        onSpeakerState: (state, node) => status(node, state.message, state.severity, state.needsActivation),
        onFloatingDisplay: (nodeId, text, size) => { if (active()) host.floatingDisplay(id, nodeId, text, size); },
        onSynthesizedAudio: (audio, audioSignal, node) => { if (active() && !audioSignal.aborted) host.audio(id, node, audio); },
        onModelProgress: (node, index, total) => status(node, `Loading local model ${index} of ${total}…`),
      });
      function reconcileCapture(message) {
        const { audioSources, description, pipeline, speechNodes } = runtime;
        if (!active() || !['starting', 'running', 'stopping'].includes(pipeline.state)) return;
        const unavailable = new Set([...pipeline.entries.values()]
          .filter(entry => entry.failed || speechNodes.get(entry.id)?.unavailable).map(entry => entry.id));
        const remaining = executableGraph(description, { unavailable });
        if (!remaining.nodes.length) {
          fail(message);
          return;
        }
        const usable = new Set(remaining.nodes.map(node => node.id));
        const unused = [...audioSources].filter(([node]) => !usable.has(node));
        if (!unused.length) return;
        // Release sources without flushing into failed paths. Other branches keep their live state.
        void Promise.all(unused.map(([, source]) => source.dispose())).then(() => {
          if (active() && unused.length === audioSources.size) host.captureState(id, captures.size > 0, message);
        }, error => fail(error.message));
      }
      Object.assign(owner, runtime);
      const publishPreparation = throttledProgress((model, view) => host.preparation(id, model.key, model.title, view));
      await checkCapabilities?.(runtime.description, signal);
      if (!assetsPreparedByHost) await prepareGraphModelAssets(runtime.description, {
        signal, createCache: manifest => createCache(manifest, id), onChange: publishPreparation,
      });
      signal.throwIfAborted();
      await runtime.prepareModels();
      signal.throwIfAborted();
      if (runtime.description.nodes.some(node => node.type === MICROPHONE)) await host.microphone(id);
      signal.throwIfAborted();
      if (runtime.description.nodes.some(node => node.type === 'SpeakerOutput')) await host.speaker?.(id);
      signal.throwIfAborted();
      await runtime.pipeline.start();
      signal.throwIfAborted();
      if (runtime.pipeline.state !== 'running') throw Error('The graph could not start. Check the graph for node errors and retry.');
      owner.publishActions = () => { if (active()) host.actions(id, graphActions(owner.description, owner, true)); };
      owner.publishActions();
    } catch (error) {
      await close(owner);
      throw error;
    }
  }

  function close(owner) {
    owner.controller.abort();
    return owner.closing ??= dispose(owner);
  }

  async function dispose(owner) {
    try { await owner.pipeline?.dispose(); }
    finally { if (executions.get(owner.id) === owner) executions.delete(owner.id); }
  }

  function modelProgress({ state, error, downloadedBytes, totalBytes, cachedBytes }) {
    return { state, error, downloadedBytes, totalBytes, cachedBytes };
  }

  function throttledProgress(publish) {
    let previous, time = 0;
    return (model, view) => {
      const marker = `${model.key}:${view.state}`;
      if (view.state === 'Downloading' && marker === previous && performance.now() - time < 100) return;
      previous = marker;
      time = performance.now();
      publish(model, modelProgress(view));
    };
  }

  const commands = {
    start,
    async stop(id) {
      const owner = executions.get(id);
      if (!owner) return;
      try { await owner.pipeline.stop(); }
      finally { await close(owner); }
    },
    async cancel(id) {
      const owner = executions.get(id);
      if (!owner) return;
      owner.controller.abort();
      try { await owner.pipeline?.cancel(); }
      finally { await close(owner); }
    },
    enableSpeakers(id) {
      const owner = executions.get(id);
      if (!owner || owner.controller.signal.aborted) return;
      for (const spec of owner.description.nodes) {
        if (spec.type === 'SpeakerOutput') owner.pipeline.entries.get(spec.id).node.enable();
      }
    },
    press(id, node) {
      const owner = executions.get(id);
      if (!owner || owner.controller.signal.aborted || owner.pipeline.state !== 'running') return false;
      return pressGraphButton(owner, node, {
        running: true, owns: () => executions.get(id) === owner, onChange: owner.publishActions,
      });
    },
    async modelStatus(key) { return modelProgress(await (await modelCache(key)).inspect()); },
    async prepareFile(key, url, token) {
      const { manifest } = await modelCache(key);
      const file = manifest.files.find(file => file.url === url);
      if (!file) throw Error('Unknown model file.');
      const cache = createCache({ ...manifest, files: [file], bytes: file.bytes }, token);
      const progress = throttledProgress((_model, view) => host.modelProgress(token, view));
      let result = await cache.inspect();
      if (result.state === 'Not downloaded') {
        result = await cache.prepare({ onChange: view => progress({ key }, view) });
      }
      return modelProgress(result);
    },
    async modelPrepare(key) {
      if (downloads.has(key)) throw Error('This model is already being prepared.');
      const controller = new AbortController();
      downloads.set(key, controller);
      const status = view => controller.signal.aborted && view.state !== 'Ready'
        ? { ...modelProgress(view), state: 'Canceled', error: 'Model preparation canceled. Retry to finish downloading.' } : modelProgress(view);
      try {
        const cache = await modelCache(key);
        const progress = throttledProgress((_model, view) => host.modelProgress(key, view));
        const result = await cache.prepare({ signal: controller.signal, onChange: view => progress({ key }, status(view)) });
        return status(result);
      } finally { downloads.delete(key); }
    },
    modelCancel(key) {
      for (const [model, controller] of downloads) if (!key || key === model) controller.abort();
    },
    async modelDelete(key) {
      return modelProgress(await (await modelCache(key)).remove());
    },
  };

  return commands;
}
