// Packaged Workers consume verified graph assets. The Playground prepares on Run.
export const packagedGraphHost = () => ['chrome-extension:', 'local-voice:'].includes(globalThis.location?.protocol)
  || globalThis.location?.origin === 'https://local-graph.invalid';
const assets = cache => import(packagedGraphHost()
  ? `../extension/${cache}-cache.js` : './playground-model-assets.js');
export async function moonshineJapaneseManifest(...args) { return (await assets('optional-asr')).moonshineJapaneseManifest(...args); }
export async function moonshineManifest(...args) { return (await assets('optional-asr')).moonshineManifest(...args); }
export async function optionalAsrFiles(...args) { return (await assets('optional-asr')).optionalAsrFiles(...args); }
export async function cacheOnlyTextSummaryRuntime(...args) { return (await assets('text-summary')).cacheOnlyTextSummaryRuntime(...args); }
export async function cacheOnlyIfConditionRuntime(...args) { return (await assets('if-condition')).cacheOnlyIfConditionRuntime(...args); }
export async function qwen3TtsAssets(...args) { return (await assets('qwen3-tts')).qwen3TtsAssets(...args); }
export async function cosyVoice3Assets(...args) { return (await assets('cosyvoice3')).cosyVoice3Assets(...args); }
