# Browser-local translation nodes (#65)

The extension has one **Translation** Node with the **TranslateGemma 4B**
subtitle and stable type `TranslateGemma4B`. Optional `source_lang: TEXT` and
`target_lang: TEXT` inputs select languages per request. Connect ordinary
`Text.value` outputs; there are no language Settings. Unconnected defaults are
**ja → en**. Explicit blank/unsupported codes are errors, not automatic detection.

The [pinned chat template](https://huggingface.co/onnx-community/translategemma-text-4b-it-ONNX/blob/f7874a1ac60758872a4f78aac0df95b17b776994/chat_template.jinja)
requires both language codes, with no source detection or useful unspecified
default. We therefore retain the original JA→EN defaults and send both codes
explicitly on every request. `web/translategemma-languages.js` contains its exact
581-code vocabulary and language names. Codes are case sensitive; underscores
normalize to hyphens just as in the upstream template (`en_GB` → `en-GB`). Examples:
`ja`, `en`, `fr`, `de`, `es`, `ko`, `zh-Hant`. Arbitrary codes, `auto`, whitespace
and incorrect case are rejected. The template vocabulary is broader than the
[55 languages in Google's model card](https://huggingface.co/google/translategemma-4b-it):
recognition by the template does not establish quality for every language pair.
Japanese, English, French and German provide representative test pairs.

Each accepted committed or provisional text owns an immutable snapshot of its
languages, context and ID. Language/context-only updates never infer; later
updates affect future jobs. Grouped delivery applies metadata first; omitted
connected metadata restores its defaults instead of borrowing a previous group.
The FIFO, separate preview family, replacement/clearing, ID matching, Stop drain
and Cancel behavior remain unchanged.

The independent Playground uses this same production Node and loaded Worker
across Runs, including language changes. Cancel/page exit releases the Worker.
Blank Playground language fields represent unconnected ports; an explicit blank
TEXT graph value is invalid. Optional context uses the same reference-only prompt.

PLaMo has its own `Plamo3Translate2B` type, runtime, language policy, assets and
license. Its **Translation** Node accepts 53 languages. Unconnected/auto target
uses the official GGUF Japanese/English switch; other input languages need an
explicit target. A concrete source requires a concrete target. Optional
`context: TEXT` uses its native PFML3 reference section, with no context Settings.
Context-only updates never translate; text/provisional jobs snapshot context,
languages and ID together. Empty context omits the section. Its independent
validation rejects reserved tokens and enforces a runtime-counted 1,792-token
prompt budget with 256 output tokens reserved. See
[its guide](plamo-translation.md). Independent graph Node instances
still own separate Workers and runtime state.

| Node | Immutable checkpoint | Execution | Weight assets |
| --- | --- | --- | --- |
| TranslateGemma 4B | `onnx-community/translategemma-text-4b-it-ONNX` at `f7874a1ac60758872a4f78aac0df95b17b776994` | Transformers.js text-generation/Gemma3ForCausalLM, `q4`, WebGPU | `onnx/model_q4.onnx` (456,583 bytes), `onnx/model_q4.onnx_data` (2,097,115,648 bytes), `onnx/model_q4.onnx_data_1` (993,976,320 bytes) |

TranslateGemma requires config/generation config, tokenizer config, tokenizer
JSON and `chat_template.jinja`, plus both external-data shards declared in
`config.json`. The complete download is **3.112 GB** plus the shared runtime.
Memory requirements exceed file size because sessions, tensors, GPU buffers and KV caches also occupy memory.

Runtime and tokenizer implementation are bundled in **Transformers.js
4.0.0-next.3** (bundled `@huggingface/tokenizers` 0.1.1 and
`@huggingface/jinja` 0.5.5, verified in the standalone bundle and reference
lockfile); **ONNX Runtime Web 1.25.0-dev.20260212-1a71a5f46e** is its exact
runtime dependency. `scripts/prepare-translation-assets.py` pins npm archive
SHA-256 hashes and stages the standalone bundled JS and matching asyncify MJS/WASM.
The selected ONNX Runtime build requires the **asyncify** loader for WebGPU;
its legacy JSEP loader lacks `webgpuInit` and must not be substituted.
There are no floating CDN runtime imports. This version follows the compatible
[browser proof of concept](https://github.com/webml-community/TranslateGemma-WebGPU/blob/main/src/ai/Translator.ts)
and its lockfile. The original `google/translategemma-4b-it` safetensors are not
browser ONNX assets; the chosen conversion removes the image tower. Only text is
accepted. The model-specific content object and pinned tokenizer chat template
supply explicit `source_lang_code` / `target_lang_code` values from each request.
`TranslateGemmaTranslationNode` loads the pinned model once per session. Switching
languages never reloads the model or changes the cache identity.

## Attribution and distribution

[Google TranslateGemma](https://huggingface.co/google/translategemma-4b-it)
is subject to the [Gemma Terms of Use](https://ai.google.dev/gemma/terms) and
[Prohibited Use Policy](https://ai.google.dev/gemma/prohibited_use_policy).
The [ONNX conversion](https://huggingface.co/onnx-community/translategemma-text-4b-it-ONNX)
has no license/model card of its own at the pinned revision; conversion does not
remove the upstream terms. Credit Google and ONNX Community. Google’s original
repository is gated; the selected public ONNX asset URLs currently allow anonymous
download. Availability is not a substitute for the upstream terms. This project
does not mirror Gemma weights, collect tokens, or accept account agreements.
If redistributing weights, follow the upstream notice, agreement and use
restriction requirements. Runtime licenses: Transformers.js **Apache-2.0**,
ONNX Runtime **MIT**; bundled upstream dependency notices continue to apply.

## Setup and capabilities

Run `npm ci`, `npm run prepare:assets` (speech), then
`npm run prepare:translation-assets`, then `npm run serve`.
Speech asset preparation recreates `web/vendor/`, so translation preparation must
follow it. Pages follows the same order. Translation weights are downloaded from
immutable Hugging Face `/resolve/<revision>/` URLs **only after Run**, with visible
progress. Requests contain model asset paths; input text remains in the dedicated
Worker and is never put in URLs, network bodies or a remote inference request.

TranslateGemma needs HTTPS/localhost, Worker WebGPU, a usable adapter and several GB of available
CPU/GPU memory. A browser exposing `navigator.gpu` does not establish device
compatibility: driver, limits, memory and runtime errors can still prevent loading.
There is no CPU fallback for TranslateGemma. Missing GPU/adapter errors occur
before its runtime or weight downloads. Model-load errors include guidance for
network, offline cache and device memory failures.

Browser Cache API caches downloaded model assets on a best-effort basis.
Quota failures or eviction require re-download. Each graph session owns a fresh
Worker; the Playground reuses its Worker across Runs until Cancel or page exit.
Cached bytes may be reused across sessions, but model instances are initialized again. Cancel
terminates the Worker immediately, interrupting loading or GPU/WASM inference,
rejecting pending requests and discarding late results. No shared manager or
worker pool is involved. Closing/hiding via page teardown releases the graph.
Full offline use also requires local page/runtime assets; this page installs no
offline service worker and makes no unconditional offline guarantee.

TranslateGemma accepts a whole TEXT value per request in the desktop app,
Chrome extension and Playground. The graph author chooses how much to send.
For optional chunking, route committed text through
[TextWindow](windowed-translation.md) and connect `Number.value` to
`TextWindow.maxChars`. Character counts do not predict exact token counts.

The Worker renders the complete prompt, including language instructions,
turn markers, optional context and source. It tokenizes once with truncation
disabled and sends those same tokens to the model. The usable window is the
smaller of the loaded model's `max_position_embeddings` and the tokenizer's
`model_max_length`. Actual WebGPU memory can limit inference further.

Generation is deterministic (`do_sample: false`). The remaining window is
available for output, up to four times the prompt token count. This guard
allows expansion across languages while bounding runaway generation on small
requests. A prompt that leaves no room for output or a generation that stops
without a model end token reports an error. The Worker never splits the source
or publishes a translation cut off by the budget.

Empty input emits zero outputs from the Playground translation node. Nonempty
input normally emits one completed string. Playground requests run serially
through the Pipeline and Worker queue. The desktop app and extension wrap the
same node with a session-owned committed FIFO and verified cache-only loading.
See [the extension guide](chrome-extension.md). The adapter emits each Worker
result in order before completing receive.
Stop drains all receives and worker work before downstream sinks stop. Dispose
is immediate cancellation. Nodes/graphs are single-use, matching the runtime.

## Validation

`npm test` covers adapter ports/messages/order, multiple/zero outputs, load and
inference errors, drain, cancellation and Worker release. `npm run test:browser`
executes the production pages, nodes and worker protocol with only the model
runtime module replaced by deterministic fixtures, including repository-prefix
navigation. Those tests are **not real inference**.

Opt-in real inference (no mocks):

```sh
TRANSLATION_SMOKE=gemma npm run test:browser -- tests/browser/translation-smoke.spec.js --project=chromium --workers=1
```

These download the specified model sizes. The Gemma smoke requires a working
WebGPU device; use `TRANSLATION_HEADED=1` if the local headless browser has no
hardware adapter, or `TRANSLATION_CHANNEL=chrome` to use installed Chrome
with its hardware WebGPU backend. No browser flags are required by the product.
Results record browser/capability, fixture, output and load/run latencies.
These smokes verify execution on a suitable WebGPU device. Deterministic tests
do not establish translation quality.

## TranslateGemma in the extension (#124)

Add `TranslateGemma4B` and connect `Text.value → text`, or
`SpeechToTextMoonshineSmallJa.final → text` for the default JA→EN direction.
For EN→JA, use English ASR and two Text constants (`en` → `source_lang`,
`ja` → `target_lang`). All language ports accept any TEXT producer.

Old directional TranslateGemma Node types are unsupported and fail normal graph
validation. Recreate those graphs using `TranslateGemma4B` and connect language
ports for the desired direction. There is no old-graph migration.

For bilingual history, connect `source`, `text`, `error` directly to three
`TextFormatter` inputs and set a template such as
`English: {1}\nJapanese: {2}{3}`. Each completed result is grouped; failures
emit source/error only and clear stale translation in the formatter. Successful
`text` can fan out to plain Live, a focused field or Japanese TTS without a
model-specific sink. Pending work and Cancel produce no text. Stop drains the
committed FIFO; repeated input remains separate. Each active processor owns its
Worker and GPU session; independent branches retain separate state and memory.

Auto Save graph persists first, then prepares only referenced optional model weights,
including parked Nodes. Every Gemma Node/language shares the same eight-file manifest,
**3,111,911,678 bytes** including `chat_template.jinja`, and one cache identity.
[`extension/translategemma-assets.json`](../extension/translategemma-assets.json)
contains immutable URLs, whole-file SHA-256 and 1 MiB chunk hashes.
`scripts/review-translategemma-assets.py` compares the committed manifest to
upstream metadata, LFS hashes (or Git blob hashes for small files), and every
downloaded byte; it never changes the manifest or downloads during build.
Weights remain optional and outside the extension bundle.

Allow **7 GB free storage** for weights and browser write overhead, plus several
GB free RAM/GPU memory per active Node. These are planning estimates, not an
availability guarantee. Models supports progress, Cancel, retry, deletion,
persistence requests and integrity checks. Failed downloads never undo Auto Save.
Quota errors or eviction require recovery and a fresh session. Runtime verifies
the cache, disables remote model loading, and serves optional missing files from
a local missing-model path. There are no weight downloads during recording.
All executable JS/MJS/WASM is packaged under the existing MV3 CSP, including the
matching asyncify WebGPU loader. Worker GPU/adapter errors are explicit; runtime
and memory failures have recovery guidance. There is no CPU/cloud fallback.

Read [Gemma Terms of Use](https://ai.google.dev/gemma/terms),
[Prohibited Use Policy](https://ai.google.dev/gemma/prohibited_use_policy) and the
[packaged notice](../web/licenses/gemma-notices.txt) before Auto Save/preparation or
use. Gemma use constitutes agreement under the upstream terms; the application
does not accept gated-repository terms on the user's behalf, collect tokens, or
bypass access controls. If public asset access changes, preparation fails rather
than circumventing it. The public text-only ONNX conversion does not remove
Google's terms, policy or redistribution obligations. No weights are mirrored or
redistributed by setup/build. Redistributing weights/derivatives requires the
full agreement, notice, enforceable restrictions and applicable modification
notices specified upstream.

Real packaged MV3 verification (no model/inference mocks):

```sh
npm run setup:extension
TRANSLATEGEMMA_SMOKE=1 npm run test:extension -- tests/extension/translategemma-smoke.spec.js
```

This prepares 3.112 GB from the pinned public URLs through Auto Save, reuses the cache
on a subsequent edit, and runs semantic conversational/meeting fixtures online and
offline on fresh Workers, plus Japanese → English. Set `EXTENSION_HEADED=1`
if the local headless browser lacks hardware WebGPU. The optional
`TRANSLATEGEMMA_ASSET_DIR=.cache/translategemma` uses already reviewed real bytes
from a loopback asset mirror with unchanged hashes (no model/runtime replacement);
run `python3 scripts/review-translategemma-assets.py` first. Public URL CORS/COEP
is checked separately in that mode. Tests record hardware limitations honestly;
no skipped device check counts as inference success. These fixtures are meaning checks,
not comparative quality evidence. No post-merge-only check is introduced by #124.

## Optional TranslateGemma context (#173)

The extension TranslateGemma Node accepts optional `context: TEXT` from any
TEXT producer, for example `Text.value → TranslateGemma4B.context`. There is
no prompt setting, new Node or model instance.
Current graphs use version 15: adding an optional input needs no migration, and
Auto Save/reload preserves an explicitly connected context edge.

With no context value, or with explicit `""`, inference uses the unchanged
structured translation item and official TranslateGemma chat template.
Sending `""` clears a previously supplied
context. Whitespace is a nonempty context. Context-only updates never translate
or replace a preview. Each accepted text/provisional request retains the latest
context at receipt, including while loading or queued; subsequent context updates
apply to later requests. A grouped emission applies context before the current
target, regardless of port order. Committed input takes priority over a grouped
provisional value as before. Stop drains committed snapshots and clears context;
Cancel/dispose discard it. A fresh session starts without context. Context is
runtime state, not added to graph settings or persisted by the translator (a
Text source's explicitly saved literal still persists normally).

Nonempty context uses a fixed **experimental** adaptation of the pinned official
text-translation template (#190) in the same text-generation runtime. The official
structured API accepts exactly one translation item and has no native context
field. The adaptation preserves its language names/codes, translator instructions,
target-only output request, final plain-text translation target (trimmed as in
the official template), and exact turn boundaries. It inserts only a reference
section between the translator introduction and the final translation request.
This section labels context as untrusted data for disambiguation and forbids
translating, summarizing, continuing, or including it in the response. External
context and target escape every `<` as literal `\u003c`, preventing tokenizer
controls, extra turns, or a forged reference-section closing tag. No JSON field
decoding is requested. The prompt has one BOS, one user turn and an open model
turn, disables added special tokens and truncation, and returns generated text
only. Instructions do not guarantee model compliance or better translation.

The same token budget applies with and without context. The Worker checks it
when the source and context are both known. It never drops the context to make
a prompt fit. Budget errors use the committed or provisional error family and
diagnostics, leaving later requests free to run. FIFO, latest-only previews,
stale suppression and one owned Worker remain unchanged.

The opt-in real-model probes compare official/context/reset prompts for person
references and domain terminology in both directions, check context-marker echo,
and save outputs/latencies. The aligned prompt does not reliably resolve the
female person reference that the earlier prompt resolved; the probes accept a
translation preserving the original ambiguous referent, while still checking
domain meaning and absence of background details. Raw positive and negative
results are in the [#190 evidence](evidence/translation-190.md).
Run after preparing the pinned runtime:

```sh
npm run prepare:translation-assets
TRANSLATEGEMMA_CONTEXT_SMOKE=1 TRANSLATION_CHANNEL=chromium npx playwright test tests/browser/translategemma-context-smoke.spec.js --project=chromium --workers=1
```

This attempts the public pinned 3.112 GB model download and requires Worker
WebGPU and several GB of free RAM/GPU memory. To reuse the model asset cache
across fresh Workers/directions or repeated probes, optionally set
`TRANSLATEGEMMA_PROFILE_DIR="$PWD/.cache/translategemma-context-profile"`.
This is a test-only browser profile, not translator context persistence.
For reproducible local asset transport, `python3 scripts/review-translategemma-assets.py`
downloads and verifies the pinned model into `.cache/translategemma`. Set
`TRANSLATEGEMMA_ASSET_DIR="$PWD/.cache/translategemma"` to use those exact bytes
through a test-only loopback server, with SHA-256 checks before use.

The separate prompt probe checks the pinned official template and exact token
IDs in both directions, including control-string injection. With real inference
enabled it captures the actual model input tensors and compares no context,
the frozen pre-#190 JSON prompt, and the aligned prompt for short fragments with
long synthetic rolling ASR history, plus the person/domain probes and resets:

```sh
TRANSLATEGEMMA_TOKENIZER_SMOKE=1 TRANSLATEGEMMA_ASSET_DIR="$PWD/.cache/translategemma" TRANSLATION_CHANNEL=chromium npx playwright test tests/browser/translategemma-prompt-smoke.spec.js --project=chromium --workers=1
TRANSLATEGEMMA_PROMPT_SMOKE=1 TRANSLATEGEMMA_ASSET_DIR="$PWD/.cache/translategemma" TRANSLATION_CHANNEL=chromium npx playwright test tests/browser/translategemma-prompt-smoke.spec.js --project=chromium --workers=1
```

The tokenizer-only command needs no WebGPU or weights (the asset directory needs
the five small metadata/tokenizer/template files). Evidence includes prompts,
input/output token IDs, raw outputs, character/script counts, settings and
latencies. Script counts are not automatic language identification. These probes
have not reproduced the reported English output in English → Japanese; a
Japanese → English history-translation failure occurred with the old prompt.
The existing packaged MV3 real
smoke also includes these comparisons. Deterministic tests verify contracts and
prompt construction, not translation quality. Record performed checks and any
real-inference blockers with validation results. No post-merge-only check
is required by #173.

## Windowed source text and optional previews

[TextWindow](windowed-translation.md) batches committed source text before translation.
Connect its text output to a translator, then translator.text directly to
Display.input1 or through TextAccumulator.append for history.
All three extension translators accept optional provisional TEXT from any
compatible producer, independently of the committed text source and edge order. Their committed source/text/error and preview provisionalSource/provisionalText/provisionalError TEXT outputs form separate atomic families sharing one owned Worker. Direct text is safe for committed history or TTS even when provisional is connected. Route provisionalText to a separate replacement display; empty clears on final acceptance, Stop and Cancel. Standalone web translator Nodes retain their behavior. Unsupported old graphs fail visibly; Reset or Import a current graph and wait for Auto Save.

Connect complete TEXT snapshots directly to `Display.input1`. For continuous source/translation history, use [portable keyed pairs](display-items.md). Unsupported saved Nodes/ports require Reset or Import and automatic persistence of a repaired graph copy.

For continuous bilingual ASR rows while translation is pending, use the
[portable keyed pair history](display-items.md).
The committed and provisional TEXT families remain independent.
