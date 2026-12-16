import { packagedGraphHost } from './optional-model-assets.js';
import { translateGemmaLanguages } from './translategemma-languages.js';
import { TRANSLATE_GEMMA } from './translation-models.js';
import { serveTranslationWorker, translationRuntime, modelLoadError, TranslationLimitError } from './translation-worker.js';
import { translateGemmaContextPrompt } from './translategemma-context.js';
import { watchGpuDevice } from './gpu-lifecycle.js';

serveTranslationWorker(async (progress, { cacheOnly = false } = {}) => {
  // Extension Workers must never use the Playground's network model loader.
  if (packagedGraphHost() && !cacheOnly) throw new Error('Prepare TranslateGemma weights with Save graph or Models before starting.');
  // Check in the processing Worker: window support alone is insufficient.
  if (!self.navigator.gpu) throw new Error('TranslateGemma requires WebGPU in a secure browser Worker. Use a supported browser/device on HTTPS or localhost.');
  if (!await self.navigator.gpu.requestAdapter()) throw new Error('No WebGPU adapter is available for TranslateGemma on this device.');
  let translate;
  try {
    const { pipeline, env } = await translationRuntime();
    if (cacheOnly) {
      if (!packagedGraphHost()) throw new Error('Verified graph cache requires a packaged graph Worker.');
      const { cacheOnlyTranslateGemmaRuntime } = await import('../extension/translategemma-cache.js');
      await cacheOnlyTranslateGemmaRuntime(env);
    }
    translate = await pipeline('text-generation', TRANSLATE_GEMMA.id, {
      ...TRANSLATE_GEMMA, progress_callback: progress,
    });
    watchGpuDevice(env.backends.onnx.webgpu, error => self.postMessage({ type: 'error', fatal: true, message: error.message }));
  } catch (error) { throw modelLoadError(new Error(`TranslateGemma 4B needs several GB of free RAM/GPU memory and a compatible WebGPU adapter. ${error.message || error}`)); }
  const { tokenizer, model } = translate;
  const capacity = Math.min(model.config.max_position_embeddings, tokenizer.model_max_length ?? Infinity);
  const eos = [model.generation_config?.eos_token_id ?? model.config.eos_token_id].flat();
  if (!Number.isSafeInteger(capacity) || capacity < 1 || !eos.length || !eos.every(Number.isSafeInteger)) {
    throw Error('TranslateGemma could not verify the model token budget or end tokens.');
  }
  return async (text, { context = '', ...languages } = {}) => {
    const { source_lang: source_lang_code, target_lang: target_lang_code } = translateGemmaLanguages(languages);
    const prompt = context === ''
      ? tokenizer.apply_chat_template([{ role: 'user', content: [{
        type: 'text', source_lang_code, target_lang_code, text,
      }] }], { tokenize: false, add_generation_prompt: true })
      : translateGemmaContextPrompt(text, context, languages);

    // The chat pipeline re-tokenizes with truncation and drops the stop token.
    // Count and generate from the very same tensors for both prompt formats.
    const inputs = tokenizer(prompt, { add_special_tokens: false, truncation: false });
    const promptTokens = inputs.input_ids.dims.at(-1);
    // At least one translated token and an end token must fit.
    if (capacity - promptTokens < 2) {
      throw new TranslationLimitError(`TranslateGemma prompt uses ${promptTokens} of ${capacity} tokens, leaving insufficient room for translation. Shorten the text or context.`);
    }
    // Allow substantial expansion across languages while bounding runaway
    // generation even for a small request on a long-context model.
    const max_new_tokens = Math.min(capacity - promptTokens, 4 * promptTokens);
    let result;
    try {
      result = await model.generate({ ...inputs, max_new_tokens, do_sample: false, forced_eos_token_id: null });
    } catch (error) { throw new Error(`TranslateGemma inference failed: ${error.message || error}. Check WebGPU device availability and free RAM/GPU memory; retry with a fresh run.`); }
    return result.tolist().map(row => {
      const tokens = row.slice(promptTokens);
      if (!eos.includes(Number(tokens.at(-1)))) {
        throw new TranslationLimitError(`TranslateGemma stopped without an end token (output budget ${max_new_tokens} tokens). Incomplete translation discarded. Shorten the text or context.`);
      }
      return tokenizer.decode(tokens, { skip_special_tokens: true }).trim();
    });
  };
});
