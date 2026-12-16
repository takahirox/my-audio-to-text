import { NUMBER, TEXT } from './port-contracts.js';
import { finiteNumber } from './number-node.js';

export class FloatingDisplayNode {
  inputs = { text: TEXT, width: NUMBER, height: NUMBER };
  outputs = {};

  constructor(show) { this.show = show; }

  start(context) {
    this.signal = context.signal;
    this.pending = {};
    this.hasText = false;
  }

  receive(port, value, context) {
    if (!Object.hasOwn(this.inputs, port)) throw TypeError('Unknown Floating Display input.');
    this.receiveInputs({ [port]: value }, context);
  }

  receiveInputs(values, context) {
    if (context.signal !== this.signal || context.signal.aborted) return;
    const { text } = values;
    if ('text' in values && typeof text !== 'string') throw TypeError('Floating Display requires TEXT.');
    for (const port of ['width', 'height']) {
      if (port in values) this.pending[port] = Math.round(finiteNumber(values[port], 'Floating Display.' + port));
    }
    // Buffer dimensions before the first text. Only forward newly delivered
    // dimensions so subsequent text leaves manual resizing intact.
    if (text !== undefined) this.hasText = !!text;
    if (this.hasText) {
      this.show(text, this.pending);
      this.pending = {};
    } else if (text === '') this.show('');
  }
}
