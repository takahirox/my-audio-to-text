import { TEXT } from './port-contracts.js';

export class SelectedTextNode {
  inputs = {};
  outputs = { text: TEXT };
  controller = new AbortController();

  constructor(observe, onUnavailable = () => {}) {
    this.observe = observe;
    this.onUnavailable = onUnavailable;
  }

  async start(context) {
    const signal = AbortSignal.any([context.signal, this.controller.signal]);
    let latest;
    const publish = text => {
      if (signal.aborted || typeof text !== 'string' || text === latest) return;
      latest = text;
      context.emit('text', text);
    };
    const unavailable = error => {
      if (signal.aborted) return;
      // A detached source must release any selection already held downstream.
      if (latest !== undefined) publish('');
      this.stop();
      this.onUnavailable(error);
    };
    try {
      signal.throwIfAborted();
      await this.observe(publish, signal, unavailable);
    } catch (error) { unavailable(error); }
  }

  stop() { this.controller.abort(); }
  dispose() { this.stop(); }
}
