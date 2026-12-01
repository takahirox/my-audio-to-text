try {
  const adapter = await navigator.gpu?.requestAdapter();
  postMessage({
    secure: isSecureContext,
    isolated: crossOriginIsolated,
    cache: !!self.caches && !!(await caches.open('transformers-cache')),
    wasm: typeof WebAssembly === 'object',
    jspi: typeof WebAssembly.Suspending === 'function',
    webgpu: !!adapter,
    f16: !!adapter?.features.has('shader-f16'),
  });
} catch (error) {
  postMessage({ error: error.message });
}
