import { spawn } from 'node:child_process';

const PCM_BYTES = 4; // little-endian Float32, mono at 16 kHz

export class PlaybackCapture {
  constructor(executable, onAudio, onFailure) {
    this.executable = executable;
    this.onAudio = onAudio;
    this.onFailure = onFailure;
  }

  start(id) {
    if (this.owner) throw Error('Playback capture is already active.');
    const child = spawn(this.executable, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    const owner = { id, child, ready: false, remainder: Buffer.alloc(0), diagnostic: '' };
    this.owner = owner;
    const ended = new Promise(resolve => child.once('close', resolve));
    owner.ended = ended;
    return new Promise((resolve, reject) => {
      owner.reject = reject;
      const failed = message => {
        if (this.owner !== owner || owner.stopping) return;
        const error = 'Playback Audio unavailable. ' + message;
        void this.stop(id, error);
        if (owner.ready) this.onFailure(id, error);
      };
      owner.startTimer = setTimeout(() => failed('Capture did not start. Check system playback permissions and try again.'), 30000);
      child.stdin.on('error', () => {}); // The helper can exit before Stop closes its input.
      child.on('error', error => failed(error.code === 'ENOENT' ? 'The packaged playback capture helper is missing.' : error.message));
      void ended.then(() => failed(owner.diagnostic.trim() || 'The system stopped playback capture.'));
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', text => {
        owner.diagnostic = (owner.diagnostic + text).slice(-700);
        if (this.owner !== owner || owner.stopping || owner.ready || !owner.diagnostic.includes('READY\n')) return;
        owner.diagnostic = owner.diagnostic.split('READY\n').at(-1);
        owner.ready = true;
        clearTimeout(owner.startTimer);
        resolve();
      });
      child.stdout.on('data', chunk => {
        if (this.owner !== owner || owner.stopping) return;
        const bytes = Buffer.concat([owner.remainder, chunk]);
        const size = bytes.length - bytes.length % PCM_BYTES;
        owner.remainder = bytes.subarray(size);
        if (!size || !owner.ready) return;
        const samples = new Float32Array(size / PCM_BYTES);
        for (let i = 0; i < samples.length; i++) samples[i] = bytes.readFloatLE(i * PCM_BYTES);
        child.stdout.pause();
        owner.ackTimer = setTimeout(() => failed('The graph fell behind playback capture.'), 3000);
        this.onAudio(id, samples);
      });
    });
  }

  acknowledge(id) {
    const owner = this.owner;
    if (!owner || owner.id !== id || owner.stopping) return;
    clearTimeout(owner.ackTimer);
    owner.child.stdout.resume();
  }

  stop(id = this.owner?.id, message = 'Playback capture start canceled.') {
    const owner = this.owner;
    if (!owner || owner.id !== id) return;
    if (owner.stopping) return owner.stopping;
    clearTimeout(owner.startTimer);
    clearTimeout(owner.ackTimer);
    if (!owner.ready) owner.reject(Error(message));
    owner.child.stdin.end(); // Also releases helpers when the Electron process exits.
    owner.child.stdout.destroy();
    const kill = setTimeout(() => owner.child.kill('SIGKILL'), 1000);
    return owner.stopping = owner.ended.finally(() => {
      clearTimeout(kill);
      this.owner = null;
    });
  }
}
