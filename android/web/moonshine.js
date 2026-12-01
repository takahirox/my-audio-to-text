import { native, onNative } from './native.js';

const workers = new Map();
const modelOperations = new Map();
export const isNativeModel = key => ['moonshine-small-ja', 'moonshine-medium-en'].includes(key);

onNative('moonshine', ([id, data]) => workers.get(id)?.onmessage?.({ data }));
onNative('modelProgress', ([id, view]) => modelOperations.get(id)?.(view));

export function nativeWorker(session, model) {
  const id = crypto.randomUUID();
  const worker = {
    postMessage(message) {
      if (message.type === 'audio') {
        const bytes = new Uint8Array(message.audio.buffer, message.audio.byteOffset, message.audio.byteLength);
        message = { ...message, audio: btoa(String.fromCharCode(...bytes)) };
      }
      void native('moonshine', session, id, model, message).catch(error => {
        if (workers.has(id)) worker.onmessage?.({ data: { type: 'error', message: error.message } });
      });
    },
    terminate() {
      workers.delete(id);
      void native('closeMoonshine', id);
    },
  };
  workers.set(id, worker);
  return worker;
}

export function nativeCache(key) {
  async function run(action, { signal, onChange = () => {} } = {}) {
    signal?.throwIfAborted();
    const id = crypto.randomUUID();
    const abort = () => { void native('cancelMoonshineModel', id); };
    signal?.addEventListener('abort', abort, { once: true });
    modelOperations.set(id, onChange);
    try { return await native('moonshineModel', action, key, id); }
    finally {
      modelOperations.delete(id);
      signal?.removeEventListener('abort', abort);
    }
  }
  return { inspect: options => run('inspect', options), prepare: options => run('prepare', options), remove: () => run('remove') };
}
