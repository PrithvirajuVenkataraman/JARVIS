# JARVIS — Model Hierarchy, Routing & Inference Engine Specification

This document details all AI models, inference providers, routing hierarchies, fallback cascades, and specialized task engines integrated into JARVIS.

---

## 1. Primary Model Routing & Provider Hierarchy

Automatic keeps Groq and Google eligible. Simple text can use Groq GPT-OSS 20B. Fast/instant and router turns start with Gemini 3.5 Flash-Lite. Standard Google turns start with Gemini 3.6 Flash. Deep Google turns start with Gemini 4 Hydrogen and can fall back to 3.8 Flash. Vision uses current multimodal Gemini models or Groq Qwen. Web research retrieves public passages before a structured answer is accepted.

## 2. Model inventory and comparison

| Model | API ID | Context or input limit | Max completion | JARVIS use |
| --- | --- | ---: | ---: | --- |
| Groq GPT-OSS 20B | `openai/gpt-oss-20b` | 131,072 | 65,536 | Fast text and routing |
| Groq GPT-OSS 120B | `openai/gpt-oss-120b` | 131,072 | 65,536 | Complex text, coding and first research synthesis attempt |
| Groq Qwen 3.8 27B | `qwen/qwen3.8-27b` | 131,072 | 16,384 | Vision and alternate reasoning |
| Gemini 3.5 Flash-Lite | `gemini-3.5-flash-lite` | 1,048,576 | 65,536 | Fast/instant Google turns, router, fast OCR and research planner/fallback |
| Gemini 3.6 Flash | `gemini-3.6-flash` | 1,048,576 | 65,536 | Primary standard Google chat, standard research synthesis and multimodal fallback |
| Gemini 3.8 Flash | `gemini-3.8-flash` | 1,048,576 | 65,536 | Coding, longer reasoning and vision fallback |
| Gemini 4 Hydrogen | `gemini-4-hydrogen` | 1,048,576 shared | 65,536 | Deep reasoning and complex vision |
| Gemma 4 31B | `gemma-4-31b-it` | 262,144 | 32,768 | Selectable Google text model |
| Gemma 4 26B A4B | `gemma-4-26b-a4b-it` | 262,144 | 32,768 | Selectable Google text model |

The limits are architectural ceilings. Remaining quota, input size, reasoning tokens and the 52-second JARVIS deadline can reduce visible output. Router and OCR transcription have separate task budgets. Gemini 4 Hydrogen also has a separate long-decode service. JARVIS uses synchronous generation. [Groq catalog](https://console.groq.com/docs/models) · [Google model catalog](https://aistudio.google.com/docs/models) · [Hosted Gemma API](https://gemma.ai/deployment/gemini-api/) · [Gemma API model metadata](https://discuss.ai.google.dev/t/serving-specs-and-reproducibility-for-gemma-4-26b-a4b-it-and-gemma-4-31b-it-on-google-ai-studio/202523)

Google lists free usage for these Google chat models. Project limits vary by model and account. The app uses its existing credentials, free retrieval providers and fallback budgets. Public benchmarks use different tasks and settings, so this comparison assigns roles by capabilities and quotas. Source validation applies independently of the generation provider. [Google pricing](https://aistudio.google.com/docs/pricing) · [Google quotas](https://aistudio.google.com/docs/rate-limits) · [Groq quotas](https://console.groq.com/docs/rate-limits)

Gemma options currently serve text chat. Web search uses Gemini or Groq models with the structured evidence contract. The response badge shows the model that produced the answer. Saved legacy Gemini selections map to their current equivalents in Settings. Provider APIs still accept explicitly supported legacy model IDs for compatibility. [Gemini 2.5 Flash migration](https://aistudio.google.com/docs/models/gemini-2.5-flash) · [Compatibility limits](app/model-capabilities.js)

Gemini Embedding 2 and Google Live, TTS and transcription have separate API roles. JARVIS currently uses the existing semantic recall, browser speech and Groq Whisper paths for those tasks.

For a custom model, set the known context and completion limits in `JARVIS_TOKEN_BUDGET_CONFIG`. Set `JARVIS_ANSWER_INFERENCE_MODE=managed` to use forecast answer budgets.

### 🎙️ Speech & Audio Models

| Model Name | Provider | Primary Use Case | Supported Languages |
| :--- | :--- | :--- | :--- |
| **`whisper-large-v3-turbo`** | Groq | **Enterprise Voice-to-Text (VTT / Dictation)**: Real-time spoken dictation, professional punctuation parsing, and technical acronym auto-capitalization. | English, Kannada, Tamil, Telugu, Hindi, Malayalam, Spanish, French, German, Japanese, etc. |
| **`whisper-large-v3`** | Groq | **High-Accuracy Audio Transcription**: Long audio file processing and noisy background audio. | 99+ spoken languages with automatic punctuation and language detection. |

---

### 🔍 Semantic Retrieval & Reranking Models (NVIDIA NIM)

| Model Name | Provider | Primary Use Case | Dimensionality / Metrics |
| :--- | :--- | :--- | :--- |
| **`nvidia/nv-embedqa-e5-v5`** | NVIDIA NIM | **Semantic Search & Memory Embeddings**: Contextual memory recall and attachment chunk ranking. | 1024-dim dense embeddings with cosine similarity. |
| **`nvidia/reranking-mistral-4b`** | NVIDIA NIM | **Neural Document Reranker**: Cross-encoder reranking for attachment chunks and retrieved documents. | High-precision passage relevance scoring. |

---

### In-Browser Offline & Quota Fallback Models (`@huggingface/transformers` + WASM)

| Model / Engine | Runtime | Purpose | Storage / Behavior |
| :--- | :--- | :--- | :--- |
| **`Xenova/all-MiniLM-L6-v2`** (`q8`) | Browser Web Worker (`app/recall-worker.js`) | **On-Device Semantic Memory**: Private semantic search over prior turns & attachments | Opt-in (~23 MB hashed download) |
| **`Xenova/vit-gpt2-image-captioning`** (`q8`) | Browser Web Worker (`app/vision-worker.js`) | **On-Device Vision Captioning Fallback**: Scene description when cloud vision quotas exhaust | On-demand via Settings (`#local-vision-enabled`) |
| **`Xenova/vit-base-patch16-224`** (`q8`) | Browser Web Worker (`app/vision-worker.js`) | **On-Device Image Classification**: Top-5 visual object classes when cloud vision fails | On-demand & cached locally in CacheStorage |
| **`tesseract.js@5`** (`eng` traineddata) | Browser Web Worker (`app/attachments.js`) | **On-Device OCR Fallback**: Extracts text from images & scanned PDFs without server keys | Loaded dynamically when cloud OCR fails |

---

## 3. Real-Time Web RAG, Chronological Ranking & Research Synthesis

1. **Research Synthesis Priority (`api/_lib/research-model.js`)**:
   - Automatic research synthesis starts with GPT-OSS 120B. Eligible Groq fallbacks include Qwen 3.8 27B and GPT-OSS 20B. The Google pool starts with Gemini 3.6 Flash for standard research synthesis (keeping 3.5 Flash-Lite for fast/instant planning) and falls back across 3.5 Flash-Lite and 3.8 Flash. Named Google choices put that provider first.
2. **Chronological Date Inference & Decay (`api/_lib/hybrid-reranker.js`, `api/_lib/research-evidence.js`, `api/search.js`)**:
   - Partial dates (`Month DD`) infer explicit years present in URLs/titles/snippets instead of defaulting to the current year, preventing 2014/legacy pages from masquerading as fresh updates.
   - Exponential recency decay (`exp(-ageDays / 45)`) and staleness penalties (`>365d` / `>540d`) ensure current reporting outranks stale archives.
3. **Three-Bucket Semantic Auto-Router (`api/_lib/intent-separator.js`, `api/chat-groq.js`)**:
   - Classifies each turn into `NO_SEARCH` (pure LLM knowledge, coding, math, creative), `LIVE_ONLY` (strictly volatile facts, live telemetry, prices, current officeholders, `/verify`), or `PARALLEL_HYBRID` (queries combining reasoning/comparison/strategy with evolving facts, executing an initial LLM knowledge pass in parallel with live retrieval before grounded synthesis).
   - Paired with [`api/_lib/query-spelling.js`](api/_lib/query-spelling.js) to conservatively repair misspelled or split compound technical/legal words (e.g., separated prefixes like `de limitation`) while preserving multi-word proper nouns, identifiers, and trailing geographic modifiers.
4. **Visible Chain-of-Thought & `Think` Allocation (`api/chat-groq.js`, `api/_lib/provider-transport.js`)**:
   - When `#composer-think-btn` (`Think`) is enabled, requests preserve `forceReasoning: true` / `tier: 'deep'` through the centralized LLM router (`api/_lib/llm-router.js`) and apply the chosen model’s supported reasoning controls.
   - Standard and deep reasoning turns stream genuine provider thinking summaries (`reasoning_format: 'parsed'` on supported Groq models; `thinkingConfig.includeThoughts: true` on Gemini) into the collapsible thinking UI, while trivial greetings and internal helper turns suppress thoughts so no synthetic thinking narrative is invented.

---

## 4. Multi-Key Concurrency & Circuit Breaker Architecture

- **Multi-Key Pool (`GROQ_API_KEYS`)**: Round-robin key rotation across up to 10+ API keys.
- **Failover Threshold**: 3,500ms timeout threshold before automatically cascading to the next provider.
- **Circuit Breaker**: In-memory state machine isolating rate-limited keys for 30 seconds to maintain 0ms latency for subsequent requests.

---

## 5. Prompt & Provider KV Caching Architecture

Provider-side KV (key-value) prefix caching reuses prefilled attention states across repeated system prompts, tool schemas, and multi-turn conversation histories to lower Time-to-First-Token (TTFT) and reduce input quota burn.

- **Cached Input Usage Parsing (`api/_lib/provider-transport.js`)**: `normalizeUsage` parses both Groq `usage.prompt_tokens_details.cached_tokens` and Gemini `usageMetadata.cachedContentTokenCount` into `cachedInputTokens` and computes net uncached `quotaInputTokens = Math.max(0, inputTokens - cachedInputTokens)`.
- **Net Quota Settlement (`api/_lib/token-budget.js`)**: `tokenBudgetManager` tracks `metrics.cachedInputTokens` and credits `usage.quotaInputTokens ?? usage.inputTokens` during settlement so provider KV prefix hits do not unnecessarily exhaust local TPM/TPD headroom.
- **Prefix Stabilization (`api/_lib/prompt-cache.js`, `api/_lib/answer-preferences.js`, `api/_lib/llm-router.js`, `api/chat-groq.js`)**: `partitionPromptSections`, `bindServerConversation`, and `buildRouterSystemPrompt` keep static identity, safety policies, epistemic rules, and router schemas strictly immutable at token 0 ahead of `userName`, preferences, `currentUtcDate`, history, and live web passages so Groq automatic prefix caching and Gemini Implicit Context Caching hit consistently across turns.
- **Opt-In Explicit Gemini Cache (`JARVIS_GEMINI_EXPLICIT_CACHE=true`)**: `getOrCreateGeminiCachedContent` caches reusable prefixes (`>= 2,048` tokens, bounded LRU `64` entries, `300s` TTL) via `v1beta/cachedContents`, passing `cachedContent` without duplicating `system_instruction`. If an upstream cache handle expires (`400`/`404`), `provider-failure.js` and `provider-transport.js` invalidate the handle and retry inline transparently without blacklisting the model.
- **Routing Telemetry (`api/_lib/request-lifecycle.js`)**: `ANSWER_ROUTING` records safe `cacheHitRate` and `promptCache` metadata (`fingerprint`, `estimatedTokens`, `cacheEligible`, `explicitCache`) without logging prompt text or credentials.
