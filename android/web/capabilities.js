let result;

export function capabilities() {
  return result ??= new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./capability-worker.js', import.meta.url), { type: 'module' });
    const finish = (callback, value) => {
      clearTimeout(timer);
      worker.terminate();
      callback(value);
    };
    const timer = setTimeout(() => finish(reject, Error('Android WebView capability check timed out.')), 10000);
    worker.onmessage = ({ data }) => data.error ? finish(reject, Error(data.error)) : finish(resolve, data);
    worker.onerror = () => finish(reject, Error('Android System WebView could not start a module Worker. Update WebView and retry.'));
  }).catch(error => { result = null; throw error; });
}

const GPU_MODELS = new Set(['translategemma', 'qwen3-tts', 'cosyvoice3', 'meeting-summary-lfm2', 'meeting-summary-qwen35']);

export async function checkCapabilities(keys) {
  if (!keys.length) return;
  const features = await capabilities();
  if (!features.secure || !features.cache || !features.wasm) {
    throw Error('Models require a secure Android WebView Worker with WASM and Cache Storage. Update Android System WebView and retry.');
  }
  if (keys.includes('plamo-3-translate-2b') && !features.jspi) {
    throw Error('PLaMo requires WebAssembly JSPI in the Android WebView Worker. Update WebView or choose another model.');
  }
  if (!features.webgpu && keys.some(key => GPU_MODELS.has(key))) {
    throw Error('This Android WebView has no WebGPU adapter in its Worker. Choose a CPU model or another device.');
  }
  if (!features.f16 && keys.some(key => key.startsWith('meeting-summary-'))) {
    throw Error('LFM2.5 and Qwen3.5 require Worker WebGPU with shader-f16 on this device.');
  }
}
