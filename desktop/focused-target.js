import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const timeoutError = 'The accessibility service did not respond. Voice typing stopped.';

export class FocusedTarget {
  constructor(command, args, { onFailure, onShortcut, onLost, onSelection }) {
    Object.assign(this, { command, args, onFailure, onShortcut, onLost, onSelection });
    this.pending = new Map();
    this.sequence = 0;
  }

  connect() {
    if (this.worker) return this.worker;
    const process = spawn(this.command, this.args, { stdio: ['pipe', 'pipe', 'ignore'] });
    const worker = { process, tokens: new Set(), inserts: [] };
    this.worker = worker;
    const lines = createInterface({ input: process.stdout });
    lines.on('line', line => {
      if (this.worker !== worker) return;
      const message = JSON.parse(line);
      if (message.failed) this.onFailure(message.failed, message.error);
      if (message.shortcut) this.onShortcut(message.shortcut, message.context);
      if (message.selection) this.onSelection?.(message.selection, message.text, message.error, message.warning);
      const complete = this.pending.get(message.request);
      complete?.(message);
    });
    const lost = () => this.disconnect(worker, 'The desktop accessibility service stopped. Try starting voice typing again.');
    process.on('error', lost);
    process.on('exit', lost);
    process.stdin.on('error', lost);
    return worker;
  }

  request(action, token, text, retained) {
    if (['release', 'stop-selection'].includes(action) && (!this.worker || this.closing)) return Promise.resolve();
    if (this.closing) return Promise.reject(Error('Accessibility session closed.'));
    if (this.draining) return Promise.reject(Error(timeoutError));
    const worker = this.connect();
    if (action === 'authorize') worker.tokens.add(token);
    if (action === 'release') {
      worker.tokens.delete(token);
      for (const item of worker.inserts) {
        if (item.token === token) item.reject(Error('The voice typing session is no longer authorized.'));
      }
      worker.inserts = worker.inserts.filter(item => item.token !== token);
    }
    if (action === 'insert') {
      // A native response includes delayed clipboard restoration. Start the
      // timeout only on dispatch. Revocations must bypass the delivery queue.
      return new Promise((resolve, reject) => {
        worker.inserts.push({ token, text, retained, resolve, reject });
        void this.deliver(worker);
      });
    }
    return this.send(worker, action, token, text, retained);
  }

  async deliver(worker) {
    if (worker.busy) return;
    worker.busy = true;
    while (worker.inserts.length) {
      const { token, text, retained, resolve, reject } = worker.inserts.shift();
      try { resolve(await this.send(worker, 'insert', token, text, retained)); }
      catch (error) { reject(error); }
    }
    worker.busy = false;
  }

  send(worker, action, token, text, retained) {
    const request = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.disconnect(worker, timeoutError, process.platform === 'darwin'), 7000);
      this.pending.set(request, ({ error, waiting, outcome }) => {
        if (waiting) {
          timer.refresh();
          return;
        }
        clearTimeout(timer);
        this.pending.delete(request);
        if (error && action === 'authorize') worker.tokens.delete(token);
        if (error) reject(Error(error));
        else resolve(outcome && { outcome });
      });
      worker.process.stdin.write(JSON.stringify({ request, action, token, text, retained }) + '\n');
    });
  }

  disconnect(worker, error, graceful = false) {
    if (this.worker !== worker) return;
    this.worker = null;
    if (graceful) this.drain(worker);
    else if (!this.closing) worker.process.kill();
    for (const complete of this.pending.values()) complete({ error });
    for (const item of worker.inserts.splice(0)) item.reject(Error(error));
    for (const token of worker.tokens) this.onFailure(token, error);
    this.onLost(error);
  }

  close() {
    if (this.worker) this.disconnect(this.worker, 'Accessibility session closed.');
  }

  async closeGracefully() {
    this.closing = true;
    await (this.worker ? this.drain(this.worker) : this.draining);
  }

  drain(worker) {
    if (!this.draining) {
      // EOF revokes dispatch on the native reader thread. Wait for cleanup
      // before allowing a replacement helper to start a clipboard transaction.
      const child = worker.process;
      this.draining = new Promise(resolve => child.once('close', resolve))
        .finally(() => { this.draining = null; });
      child.stdin.end();
    }
    return this.draining;
  }
}
