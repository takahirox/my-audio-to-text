import { translateGemmaLanguages, updateTranslateGemmaLanguages } from './translategemma-languages.js';
import { validateTranslateGemmaContext } from './translategemma-context.js';
import { finiteNumber } from './number-node.js';
import { TEXT, NUMBER } from './port-contracts.js';
import { updatePlamoLanguages, plamoLanguages, validatePlamoContext } from './plamo-policy.js';
export { TEXT } from './port-contracts.js';

// Private transport only: every node instance owns its Worker and pending RPCs.
class WorkerTranslationNode {
  inputs = { text: TEXT, id: NUMBER };
  outputs = { text: TEXT, source: TEXT, error: TEXT, id: NUMBER };
  constructor(url, { workerFactory = url => new Worker(url, { type: 'module' }), onEvent = () => {}, loadOptions = {}, requireSingleOutput = false, onTranslationError } = {}) {
    this.url = url; this.workerFactory = workerFactory; this.onEvent = onEvent;
    this.loadOptions = loadOptions; this.requireSingleOutput = requireSingleOutput;
    this.onTranslationError = onTranslationError;
    this.pending = new Map(); this.sequence = 0;
  }
  async start(context) {
    if (this.started || this.disposed) throw new Error('Translation nodes require a fresh instance.');
    this.started = true; this.context = context;
    context.signal.throwIfAborted();
    this.worker = this.workerFactory(this.url);
    this.worker.onmessage = ({ data }) => {
      if (this.disposed || context.signal.aborted) return;
      if (data.type === 'error' && data.fatal) {
        const error = this.failureError = Error(data.message);
        for (const pending of this.pending.values()) pending.reject(error);
        this.pending.clear(); context.fail(error); return;
      }
      if (data.type === 'progress') {
        try { this.onEvent(data); } catch { /* diagnostic observer only */ }
        return;
      }
      const pending = this.pending.get(data.id);
      if (!pending) return; // completed, unrelated or stale reply
      this.pending.delete(data.id);
      if (data.type === 'error') pending.reject(Object.assign(new Error(data.message), { recoverable: data.recoverable }));
      else if (data.type === pending.type) pending.resolve(data);
      else pending.reject(new Error(`Unexpected translation Worker reply: ${data.type}`));
    };
    const workerError = event => {
      const error = new Error(event.message || 'Translation Worker communication failed.');
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear(); this.failureError = error;
      if (!context.connectedInputs?.includes('id')) context.fail(error);
    };
    this.worker.onerror = workerError; this.worker.onmessageerror = workerError;
    this.abort = () => this.dispose();
    context.signal.addEventListener('abort', this.abort, { once: true });
    await this.request('load', 'ready', this.loadOptions);
    context.signal.throwIfAborted();
    try { this.onEvent({ type: 'ready' }); } catch { /* diagnostic observer only */ }
  }
  request(type, reply, payload = {}) {
    if (this.disposed || this.context?.signal.aborted) {
      return Promise.reject(new DOMException('Translation canceled.', 'AbortError'));
    }
    if (this.failureError) return Promise.reject(this.failureError);
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, type: reply });
      try { this.worker.postMessage({ type, id, ...payload }); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
  }
  receiveInputs(values, context) {
    for (const port of Object.keys(values)) if (!Object.hasOwn(this.inputs, port)) throw TypeError('Unknown translation input.');
    if (Object.hasOwn(values, 'id')) finiteNumber(values.id, 'id');
    if (Object.hasOwn(values, 'text') && typeof values.text !== 'string') throw new TypeError('Translation input must be a text string.');
    if (this.disposed || context.signal.aborted) return;
    if (Object.hasOwn(values, 'id')) this.latestId = values.id;
    else if (Object.hasOwn(values, 'text') && context.groupInputs?.includes('id')) this.latestId = undefined;
    if (!Object.hasOwn(values, 'text')) return;
    return this.translate(values.text, context, this.latestId);
  }
  receive(port, value, context) { return this.receiveInputs({ [port]: value }, context); }
  translationPayload() { return {}; }
  async translate(text, context, id) {
    // Snapshot once, including absence. Later ID events never relabel this job.
    const metadata = id !== undefined || context.connectedInputs?.includes('id');
    const identity = id === undefined ? {} : { id };
    try {
      const limitError = this.constructor.inputLimitError?.(text);
      if (limitError) throw new RangeError(limitError);
      if (!text.trim()) {
        if (metadata) context.emitOutputs({ ...identity, source: text, text: '', error: '' });
        return;
      }
      const result = await this.request('translate', 'result', { ...this.translationPayload(), text });
      context.signal.throwIfAborted();
      if (!Array.isArray(result.texts) || result.texts.some(value => typeof value !== 'string')) throw new TypeError('Invalid translation Worker output.');
      if ((metadata || this.requireSingleOutput) && (result.texts.length !== 1 || !result.texts[0].trim())) throw new Error('Translation model returned no single nonempty translation.');
      for (const value of result.texts) {
        if (metadata) context.emitOutputs({ ...identity, source: text, text: value, error: '' });
        else context.emit('text', value);
      }
    } catch (error) {
      if (!metadata) {
        if (this.onTranslationError && (error.recoverable || this.constructor.recoverRequestErrors)
          && !this.failureError && !this.disposed && !context.signal.aborted) return this.onTranslationError(error);
        throw error;
      }
      if (this.disposed || context.signal.aborted) return;
      context.emitOutputs({ ...identity, source: text, error: error.message });
      try { this.onEvent({ type: 'error', message: error.message }); } catch { /* diagnostic observer only */ }
    }
  }
  async stop() { if (!this.failureError) await this.request('drain', 'drained'); }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.context?.signal.removeEventListener('abort', this.abort);
    if (this.worker) {
      this.worker.onmessage = this.worker.onerror = this.worker.onmessageerror = null;
      this.worker.terminate(); this.worker = null;
    }
    const error = new DOMException('Translation canceled.', 'AbortError');
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear(); this.context = null;
  }
}

export class TranslateGemmaTranslationNode extends WorkerTranslationNode {
  static supportsContext = true;
  static contextPolicy = validateTranslateGemmaContext;
  static validateContextUpdate = validateTranslateGemmaContext;
  static supportsLanguages = true;
  static languagePolicy = translateGemmaLanguages;
  static updateLanguages = updateTranslateGemmaLanguages;
  inputs = { text: TEXT, id: NUMBER, context: TEXT, source_lang: TEXT, target_lang: TEXT };
  languages = Object.freeze({});
  translationContext = '';
  constructor(options) {
    super(new URL('./translategemma-worker.js', import.meta.url), options);
    this.getTranslationContext = options?.getTranslationContext;
    this.getTranslationLanguages = options?.getTranslationLanguages;
  }
  receiveInputs(values, context) {
    this.languages = updateTranslateGemmaLanguages(this.languages, values, context.groupInputs);
    if (Object.hasOwn(values, 'context')) {
      validateTranslateGemmaContext(values.context);
      this.translationContext = values.context;
    } else if (context.groupInputs?.includes('context')) this.translationContext = '';
    return super.receiveInputs(Object.fromEntries(Object.entries(values).filter(([port]) =>
      !['context', 'source_lang', 'target_lang'].includes(port))), context);
  }
  translationPayload() {
    const languages = translateGemmaLanguages(this.getTranslationLanguages?.() ?? this.languages);
    const context = this.getTranslationContext?.() ?? this.translationContext;
    return { ...languages, ...(context ? { context } : {}) };
  }
}

export class Plamo3Translate2BTranslationNode extends WorkerTranslationNode {
  static inputLimitError(text, provisional = false) {
    if (text.length > 1000) return provisional
      ? 'Provisional translation accepts at most 1,000 characters.'
      : 'PLaMo 3 Translate 2B accepts at most 1,000 characters per utterance.';
  }
  static recoverRequestErrors = true;
  static supportsContext = true;
  static contextPolicy = validatePlamoContext;
  static supportsLanguages = true;
  static languagePolicy = plamoLanguages;
  static updateLanguages = updatePlamoLanguages;
  inputs = { text: TEXT, id: NUMBER, context: TEXT, source_lang: TEXT, target_lang: TEXT };
  languages = Object.freeze({});
  translationContext = '';
  constructor(options) {
    super(new URL('./plamo-worker.js', import.meta.url), options);
    this.getTranslationLanguages = options?.getTranslationLanguages;
    this.getTranslationContext = options?.getTranslationContext;
  }
  receiveInputs(values, context) {
    this.languages = updatePlamoLanguages(this.languages, values, context.groupInputs);
    if (Object.hasOwn(values, 'context')) this.translationContext = values.context;
    else if (context.groupInputs?.includes('context')) this.translationContext = '';
    const textValues = Object.fromEntries(Object.entries(values).filter(([port]) => !['context', 'source_lang', 'target_lang'].includes(port)));
    return super.receiveInputs(textValues, context);
  }
  translationPayload() {
    const languages = plamoLanguages(this.getTranslationLanguages?.() ?? this.languages);
    const context = this.getTranslationContext?.() ?? this.translationContext;
    validatePlamoContext(context);
    return { ...languages, ...(context ? { context } : {}) };
  }
}

export class TextInputNode {
  inputs = {};
  outputs = { text: TEXT };
  constructor(text) { this.text = text; }
  start(context) { context.emit('text', this.text); }
}
export class TextOutputNode {
  inputs = { text: TEXT };
  outputs = {};
  constructor(onText) { this.onText = onText; }
  receive(port, text, context) { return this.onText(text, context.signal); }
}
