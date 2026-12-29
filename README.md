# JARVIS

**ChatGPT generates. JARVIS checks. — for students and researchers first.**

Chatbots often sound confident about current facts, dates, places, or what is in a paper, and you still have to double-check them. JARVIS searches live or reads your document, verifies names, dates and figures against the sources, and only tells you what it can prove, with the evidence attached. Free, no account wall, by voice or text.

Do not use JARVIS instead of ChatGPT. Use JARVIS to check ChatGPT: paste a claim or an AI answer, or attach a paper, and get a claim-by-claim evidence ledger — supported, unsupported or conflicting, exact page/source evidence, and a corrected version. If it cannot prove something, it says so instead of inventing it.

Try the audit demos on the first screen: paste a claim or AI answer for an evidence ledger, attach a paper and ask who did what (attributed vs unattributed work, with page evidence), or ask for the latest AI models in a cited table. Export the audit as Markdown/PDF from the answer menu to hand in or send a supervisor.

### Priorities

1. Document answer quality with citations and page-level evidence.
2. Export/share a cited answer a student can hand in or send a supervisor.
3. Current-affairs accuracy and freshness.
4. Voice as the easy way to ask, not the headline.

Everyday local/voice users are phase two, once trust is proven and free quotas can handle scale. Professionals come later; they need privacy and support promises free resources cannot honestly make yet. General chatbot features come after the priorities above.

### Honest limits

News freshness can still vary, extractive fallback snippets can be messy, and named-business details such as hours may vary between runs. "Only what it can prove" is the standard the verifier is built to keep; the demos above are how regressions are spotted.

## Documentation

| Topic | Guides |
| --- | --- |
| Getting started | [FAQ](docs/faq.md) · [GitHub and Vercel setup](docs/github-and-vercel.md) · [Models](MODELS.md) |
| Architecture | [System design](SYSTEM_DESIGN.md) · [Enterprise RAG](ENTERPRISE_RAG_AND_SYSTEM_ARCHITECTURE.md) · [Source audit](docs/source-code-audit.md) |
| Search and evidence | [Live web search](Live%20web%20search.md) · [Live web search audit](docs/live-web-search-audit.md) · [Evidence and research](docs/evidence-research.md) · [Search resilience](docs/search-resilience.md) |
| Conversation | [Voice and dictation](docs/voice-dictation.md) · [Memory](docs/memory.md) · [Response quality](docs/response-quality.md) |
| Tools and providers | [MCP catalog](MCP.md) · [Provider inventory](docs/integrations/provider-inventory.md) · [Operations](docs/integrations/operations.md) |
| Integration design | [Requirements](docs/integrations/requirements.md) · [Architecture audit](docs/integrations/architecture-audit.md) |
| Reliability | [Accuracy evaluation](docs/accuracy-reliability-evaluation.md) · [Attribution evaluation](docs/work-attribution-evaluation.md) · [Inference stability](docs/inference-stabilization.md) · [Compliance](docs/compliance.md) |

## Generation budgets and provider quotas

All Groq chat completions and Gemini generation requests use the same server budget manager, including routing, research, vision and extraction. The semantic router supplies complexity and visible response requirements. Completion capacity includes reasoning; it is bounded by input/history, model context, configured account quota, concurrent reservations and the remaining request deadline. Provider preference and Groq credential rotation remain unchanged.

Configure `JARVIS_TOKEN_BUDGET_CONFIG` with your account's TPM, TPD, RPM and RPD limits; `.env.example` shows the schema. Provider/model entries accept `limits`, `quotaGroup`, `projectGroup`, `tpmAccounting`/`tpdAccounting` (`input` or `total`), `dayResetTimezone`, and architectural `capabilities` overrides (`contextWindow`, `maxCompletionTokens`, `tokensPerSecond`). Model entries override provider entries. Use the same `quotaGroup` for models that share quota. Platform credentials share a project group by default; separate BYOK credentials are isolated. Groq TPM reserves input plus completion; Gemini TPM reserves input. Daily accounting defaults conservatively to total tokens and is configurable.

Groq response headers refine TPM and daily request availability. Actual usage replaces reservations when reported (including subtracting Groq `prompt_tokens_details.cached_tokens` via `cachedInputTokens` / `quotaInputTokens` in `api/_lib/provider-transport.js` so KV prefix hits do not over-consume TPM/TPD budgets); unknown usage retains the estimate. Local token estimates include instructions, history, tools and media. Image/PDF estimates are approximate; configure `mediaEstimates.imageTokens` and `mediaEstimates.documentTokens` when needed. Text and media calibration are isolated. Throughput estimates are configurable planning heuristics, not measured latency guarantees. Output cutoffs are reported explicitly; incomplete structured extraction is rejected.

`JARVIS_QUOTA_COORDINATION=redis` enables atomic reservations across Vercel instances using an existing Redis REST store. Without it, coordination and diagnostics counters cover only a warm instance. Shared-store failure blocks new generation rather than silently bypassing quota checks. No infrastructure is provisioned automatically. Diagnostics and `LLM_BUDGET` logs expose counters and failure categories, never prompts, responses or credentials.

The existing 52-second request deadline remains within this repository's 60-second function configuration. Fallbacks are sequential and attempt-bounded; an oversized Groq reservation gets at most one measured quota correction, and rate/authentication failures are not retried in a loop. `npm run test:budget` runs deterministic budget, concurrency, usage, truncation and failure regressions without provider credentials.

A browser assistant for chat, writing, source-backed research, documents, image understanding, and saved conversations. The interface uses vanilla JavaScript, a Vite production build, and Node/Vercel API routes.

## Development

Requires Node 22.23.4 (the same version used in CI).

```sh
npm ci
npm run dev
```

Copy `.env.example` to `.env.local` and configure the providers you use. API keys stay on the server. Local development serves the UI and API on port 3000.

```sh
npm run build
npm run preview
```

The production frontend is emitted to `dist/`. Vercel builds this directory while retaining the existing `/api/*` functions and rewrites.

See [GitHub upload and Vercel Hobby deployment](docs/github-and-vercel.md) for the exact files to commit, exclusions, and project settings, and [FAQ section in Settings](docs/faq.md) for the Settings → About → FAQ reference. Commit `package-lock.json`; keep credentials and generated artifacts out of the repository.

## Quality checks

```sh
node tools/fetch-image-test-samples.mjs
node tools/fetch-recall-test-model.mjs
npm run check
npm run build
npm run test:browser
```

`check` runs syntax checks, ESLint for the extracted modules, incremental JavaScript type checks, and the deterministic behavior suites. Browser tests use a local fixture backend without real provider credentials or paid API calls. Install the browser engines once with `PLAYWRIGHT_BROWSERS_PATH=0 npx playwright install chromium firefox webkit` (PowerShell: set `$env:PLAYWRIGHT_BROWSERS_PATH='0'` first).

The browser suite covers Chromium, Firefox, and WebKit at 320, 390, 768, 1024, and 1440px, including offline shell reloads, failed worker upgrades, local RAW conversion, and real semantic recall using verified model weights. The fixture commands download only public test assets. Subsequent runs reuse the files under `scratch/`. Screenshots, traces, reports, and loading baseline measurements are also saved under `scratch/`. GitHub Quality uses browser builds with Web Audio support and requires every browser test to run.

`npm run test:core` runs the clipboard, permissions, location, retrieval, credential scanning, cancellation, preference, and arithmetic regressions independently. Use `npm run test:browser -- --grep "local model runs"` to check just real local inference and verified cache reuse after provisioning the model assets.

`npm run test:math` runs the bundled KaTeX regressions. `npm run test:math:browser -- --screenshots` also runs the focused Chrome layout check. Set `CHROME_PATH` when Chrome is not installed in a detected default location. See the [response quality guide](docs/response-quality.md) for local feedback, evaluation, adaptive routing and dataset controls.

Release checks require a passing `check`, production build, browser suite, and reviewed screenshots. Core Web Vitals targets are LCP <=2.5s, INP <=200ms, and CLS <=0.1; production performance has not been certified against those targets.

## Architecture

- `index.html`: application markup. `app/main.js`: frontend entrypoint and module lifecycle.
- `app/legacy-runtime.js`: remaining classic application compatibility code. New work belongs in the extracted modules; this file is not a claim that the entire application has been rewritten.
- `app/api-client.js`: JSON requests, merged headers, cancellation, timeout, and response validation.
- `app/request-payload.js`: UTF-8 request-size budgeting and bounded image resizing before upload; oversized messages stop without fallback retries.
- `app/markup-security.js`: locally bundled DOMPurify, math-compatible sanitization, and delegated content actions.
- `app/markdown-renderer.js`, `app/math-renderer.js`, `app/stream-renderer.js`: Markdown, KaTeX, bounded expression caching, and stable DOM updates during streaming.
- `app/composer-controller.js`, `app/dialog-controller.js`: accessible request announcements, composition handling, focus containment, and restoration.
- `app/workspace-durability.js`, `app/persistence-controller.js`: IndexedDB sessions, durable deletion tombstones, coalesced writes, and a 15-session localStorage hot cache.
- `app/capabilities.js`: diagnostics-driven feature visibility. Unavailable features are hidden from normal flows.
- `app/features/`: settings (including Compliance, BYOK, Workspace Backup, and FAQ sub-view) and camera code loaded on demand. Attachments, document parsers, and image generation are also loaded on demand.
- `app/tool-dispatcher.js` and `app/agent-orchestrator.js` connect the agentic tool loop to `/api/search` over JSON-RPC 2.0. The [MCP catalog](MCP.md) lists each tool, remote server and public API with a one-line description.
- `api/_lib/mcp-tools.js`: Streamable HTTP remote MCP client (Context7 library docs, DeepWiki public repo architecture), place-aware dynamic timezone clock (`datetime_context`), and zero-key structured knowledge/science tools (Dictionary/Wiktionary, Frankfurter/OpenER FX, npm/PyPI registry metadata, CrossRef/PubMed/Wikipedia).
- `app/code-runner.js`: isolated, explicitly requested JavaScript execution; code cannot access application storage.
- `app/performance-metrics.js`: bounded local performance measurements without prompt, response, or credential collection.
- `api/chat-groq.js`, `api/vision.js`, `api/search.js`: chat, image understanding, and research endpoints.
- `api/_lib/request-lifecycle.js`: request-wide 52-second deadline, upstream cancellation, separate router attempts and bounded generation attempts (two initially; existing multimodal/research lanes explicitly reserve additional attempts).
- `api/_lib/token-budget.js`, `api/_lib/quota-store.js`: dynamic completion/reasoning budgets, atomic quota reservations and usage reconciliation (crediting net uncached `quotaInputTokens` on KV prefix hits).
- `api/_lib/provider-transport.js`, `api/_lib/provider-failure.js`, `api/_lib/intent-separator.js`, `api/_lib/query-spelling.js`: provider parameter adapters, usage/header parsing (including Groq `prompt_tokens_details.cached_tokens` -> `cachedInputTokens`), three-bucket semantic auto-routing, conservative split-word/spelling query normalization, bounded quota correction, failure categories and truncation detection.
- `app/model-capabilities.js`: shared architectural model capacities; account quotas stay server-side.
- `api/diagnostics.js`: provider configuration and capability availability. It exposes no private keys or provider credentials.
- `vite.config.js`, `sw.js`: hashed production assets and an offline manifest generated from the build. Optional feature chunks are cached after use.
- `tools/local-dev-server.mjs`: Vite development middleware and local API adapter; `--preview` serves `dist/`.

Generated answer replay is disabled. Public retrieval caches and deterministic local replies remain available. No shared answer cache may replay content across preferences, contexts, or images.

## Features and availability

Factual chat and Web search share a passage-supported answer pipeline: source-dependent claims are checked before publication, empty retrieval cannot fall back to invented facts, and partial answers retain missing details. General model knowledge and attachments are labelled separately from external verification. Conversation recall helps resolve references; it does not certify earlier answers. See [the evidence contract](docs/evidence-research.md).

The interface uses stationary controls and immediate rendering, without decorative animation or simulated typing. Interactive illustrations start paused.

Chat, writing, translation, document/image questions, and research depend on configured providers and their quotas. There is no promise of unlimited inference. Deterministic context routing and local persistence do not require paid infrastructure.

Automatic text chat prefers Gemini with Groq fallback, while automatic live web research synthesis prioritizes Groq `openai/gpt-oss-120b` → `qwen/qwen3.8-27b` → `openai/gpt-oss-20b` with Gemini failover. Three-bucket semantic routing (`NO_SEARCH`, `LIVE_ONLY`, `PARALLEL_HYBRID` in `api/_lib/intent-separator.js` + `api/_lib/llm-router.js`) automatically runs parallel LLM drafting alongside live retrieval when queries blend reasoning with evolving facts, while `api/_lib/query-spelling.js` repairs misspelled or split words without clobbering proper nouns or geographic modifiers. Provider KV prefix caching (`api/_lib/prompt-cache.js`) partitions immutable instructions ahead of dynamic user/turn data, accounts both Groq `prompt_tokens_details.cached_tokens` and Gemini `usageMetadata.cachedContentTokenCount` via `cachedInputTokens` / `quotaInputTokens`, and supports opt-in explicit Gemini `cachedContents` reuse (`JARVIS_GEMINI_EXPLICIT_CACHE=true`). Explicit supported model selections are respected. Older `GEMINI_MODEL` settings do not displace Hydrogen in Automatic text chat. Provider labels report the model that actually answered, including fallback responses. Google Search grounding requires the explicit `SEARCH_GEMINI_GROUNDING_FREE_ALLOWANCE=true` opt-in; public retrieval remains separate. A model upgrade does not by itself verify every factual claim.


The idle workspace has a centered JARVIS title, a visible sidebar button at the top left, and a composer. The sidebar provides New chat, Search, Memory, Custom instructions, Settings, and saved conversations. Select `+` for composer tools, including image/document attachments and supported camera/OCR actions.

Interface text uses locally bundled Inter Variable with system fallbacks. Equations and code retain their own fonts. Font assets and their license are included in the production build; no external font service is required.

Generated conversational replies can use brief, context-aware humour and reasoned opinions. The same voice policy applies to fast and normal replies; it uses recent dialogue for references, respects formal/no-jokes custom instructions, and stays serious for sensitive or high-stakes topics. It adds no separate personality-classification request or fixed joke bank. Source excerpts and OCR retain their factual wording.


Document parsing is bundled locally and loaded when needed. A dismissible first-visit permission introduction has one Enable permissions action; the browser controls the individual microphone, camera, and location approval prompts. Features remain usable independently when only some permissions are granted.

Voice typing and free-for-life Converse Mode both request English (`en-US`). Clicking the primary composer action button (`#send-message-btn`) while `#text-input` is empty starts Converse Mode using browser `SpeechRecognition` (falling back to `/api/stt` Groq Whisper) and streaming neural/`window.speechSynthesis` speech with echo guard and barge-in interruption, with no upper Converse window: the composer itself transforms — the rightmost button becomes a blinking, rotating arc reactor for the whole session and the adjacent mic becomes Mute/Unmute (glowing red while muted; in normal mode it stays voice-to-text dictation). Spoken words are held internally, never shown in chat, and accumulate across pauses (balanced segment pause 1.8s, no transcribing label); tapping the reactor while listening sends the held transcript and starts the reply, tapping it while thinking/speaking stops the reply, and long-pressing it exits Converse. Nothing floats over the chat. Neural TTS audio has punctuation pauses compressed to at most one second, and whole sentences are spoken without stopping at semicolons or colons. Outside Converse, typing into `#text-input` or adding an attachment automatically morphs the Converse button into the Send (`↑`) button, while `#voice-to-text-btn` handles manual dictation with overlap-aware transcript merging (`mergeTranscriptSegment` in `app/speech-input.js` and `app/dictation-session.js`), 25-word post-stop duplicate cleanup, and a compact auto-expanding composer (`28px` idle min-height up to `240px` desktop / `180px` mobile). Stop releases the microphone; cancel, a new capture, or an edit ignores obsolete transcription results. Audio requests use the same 4 MB JSON budget as other uploads. Browser simulations test control flow, not accent accuracy or real iPhone/Android microphone behaviour.

Short, named-person lookups can add a sourced photograph after the answer finishes. Wikipedia resolves the subject, Wikidata verifies that it is a person, and Wikimedia Commons supplies photographs, capture dates, and attribution. The newest dated photograph among the retrieved candidates is preferred; this does not guarantee the newest photograph on the web. Undated fallbacks say “Reference portrait.” Photo loading never holds the answer open, and Stop, New chat, or a subsequent turn cancels unfinished photo work. Explicit requests for a latest or real photograph use retrieval rather than image generation. No paid image-search API is added.

Short role-qualified profiles, such as `Actor <name>`, return a linked Wikipedia introduction after identity resolution. The app does not append model-generated business, award, or charity claims to these excerpts. Unavailable sources produce a clear verification failure. This does not independently verify every source statement or change longer, attachment-based, or creative questions.

Vision honors `GEMINI_VISION_MODEL` and `GROQ_VISION_MODEL`. With both providers configured, a Gemini compatibility failure leaves the second attempt available for Groq. Quota failures are reported as quota failures, and OCR reports the provider that actually succeeded. Unsupported camera bytes must be converted by the browser before reaching the vision API; changing a MIME label alone does not convert an image.

Long clipboard text (8,000 characters or 80 lines) becomes a UTF-8 attachment. Short formulas stay inline, and indentation/LaTeX are preserved. Attachments can be previewed or moved back into the composer. Text retrieval runs in a worker; selected passages explicitly disclose partial coverage instead of claiming an entire large document was read.

Image attachments are checked by their file signatures and prepared locally before upload. A converted preview uses its actual format, filename extension, and encoded size; the original source file is retained. Camera RAW (including NEF, DNG, CR2/CR3, ARW), HEIC/AVIF, TIFF, PSD/PSB, JPEG XL, JPEG 2000, and other supported raster formats use a locally bundled ImageMagick/LibRaw WASM decoder when native decoding is insufficient. The decoder loads lazily in a worker and converts the first frame to an oriented, metadata-stripped JPEG for the vision model. Input limits: 50 MB, 64 megapixels, one decoder at a time, and 45 seconds. Newer camera variants, damaged, encrypted, or unknown formats can still fail; this is broad format support, not a guarantee for every file. No RAW source is uploaded to Vercel. An expired preview falls back to a file badge rather than a broken image.

### Smart Chat Search

Enable this separately in each browser profile on each device. Open the sidebar and type a query. Word matches appear immediately. When the model is ready, related messages and saved text file excerpts from visible chats can appear as well. Matching runs locally. Sidebar searches do not send your query or chat history to the model host. Sending a chat message can include relevant earlier turns and attachment excerpts from that chat in the answer request.

Use a recent browser over HTTPS on iOS, macOS, Android or Windows. The first setup requires a connection for the pinned `Xenova/all-MiniLM-L6-v2` model (about 23 MB plus runtime files). The browser verifies the files and runs single-threaded WebAssembly in a worker. English works best. Word search remains available during setup or if the browser lacks support or sufficient memory. Blocked or evicted browser storage can require a new download or prevent saving files.

Each lookup checks up to 4,096 chunks of messages and selected file text, with a one-minute limit. Results can be partial on large histories or slow devices. Turning the switch off stops the model. **Clear search data** also removes cached model files, vectors and locally retained text attachment copies. Saved chats remain. Attach the files again to restore those copies.

Custom Instructions apply when Done is selected. Other dismissal paths warn about unsaved edits. Saved instructions are reply preferences, while current explicit requests, security controls, and evidence requirements retain precedence.

Follow-ups retain the original question and carry reference IDs alongside the relevant dialogue. Clear references continue automatically; unresolved ties ask one short clarification before research. Context retrieval honors the caller's window and budget, and repeated finalization updates an existing turn instead of duplicating it. Optional embeddings assist retrieval; they do not establish that a reference is unambiguous.

Image output is decoded before saving. If browser storage fails, the image remains usable in the current session and JARVIS asks you to download it to keep it. A queue being enabled does not prove a worker is available. Image editing that preserves the original pixels is not currently supported.

Type `/` to filter available commands. Arrow keys choose a result; Enter inserts its editable prompt starter without sending. Web search has one per-chat on/off setting, an inline composer control, and a blue animated outline while enabled. Reduced-motion preferences use a static outline. Other core menus and settings use neutral colors. Browser zoom gestures remain available.

Vision distinguishes missing deployment credentials from provider authentication, quota, timeout, and temporary failures. When both providers are configured, generation reserves an attempt for each provider within the two-attempt request budget. Explicit vision model environment settings are honored; model names are not silently mapped to older models. Hosted provider credentials and model access still need to be valid.

“Where am I?” uses the device position and one reverse-geocoding lookup, returning a place name and coordinates. It does not fetch weather, air quality, or an IP-based estimate. Precise positioning can be unavailable even after browser permission is granted.

The answer UI streams genuine upstream model reasoning summaries (`includeThoughts` on Gemini and `reasoning_format: 'parsed'` on Groq) into a collapsible thinking disclosure for non-trivial reasoning turns, while suppressing thoughts on greetings/simple turns and prohibiting fabricated thinking narratives. Optional verification metadata covers supported arithmetic equalities only; it does not certify an entire proof. Failed checks preserve the original claim rather than silently changing its numbers.

Saved chats support search, rename, pin, deletion, and backup/restore. Deletions are retained as durable tombstones. Storage failures produce a visible notification; a browser refusing persistence cannot be treated as a successful save.

Refreshing or reopening starts on a fresh chat rather than automatically displaying the previous answer. Previous conversations remain in the sidebar and can be opened explicitly. Unsent composer drafts and their empty-session mode are preserved.

## Configuration

Set server variables in Vercel or `.env.local`:

- Chat: `GROQ_API_KEY` / `GROQ_KEY`, `GROQ_API_KEYS`, `GEMINI_API_KEY` / `GOOGLE_API_KEY`.
- Models: `GROQ_MODEL`, `GEMINI_MODEL`, `GROQ_VISION_MODEL`, `GEMINI_VISION_MODEL`.
- Retrieval: `LIVE_RETRIEVAL_ENABLED`, `JARVIS_PUBLIC_FACT_SEARCH`, `SEARXNG_URL`, `CRAWL4AI_URL` / `CRAWL4AI_ENDPOINT`, `CRAWL4AI_TOKEN`; optional provider keys as documented in `.env.example`.
- Limits: `JARVIS_QUALITY_CRITIC_ENABLED`, `JARVIS_STREAM_QUALITY_REVIEW`, token limits, `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX`, `CORS_ALLOWED_ORIGINS`.
- Saved BYOK: `JARVIS_BYOK_PRIVATE_KEY` and `JARVIS_BYOK_PUBLIC_KEY`, a matching RSA keypair of at least 2048 bits. Both are required before the saved-key UI is offered.
- Public access: no token needed or asked for. Optional `JARVIS_ADMIN_TOKEN` (full diagnostics) and `JARVIS_MCP_TOKEN` (MCP clients) gate developer surfaces only.

### Public access

JARVIS is for everyone: chat, search, speech, vision, attachments, facts, markets, verify, feedback, quality and favicons are public and need no token. The app never prompts for or stores one. `JARVIS_ACCESS_TOKEN` is deprecated and ignored everywhere — do not set it; a stale value left in Vercel cannot lock public users out and may be deleted.

Because the deployment quota is shared, abuse control is per-IP rate limiting (with friendly retry-after messages), CORS, payload caps and SSRF defences. Rate limits are best-effort per serverless instance: buckets live in instance memory, so a deployment scaled to N instances admits up to N times a route limit in aggregate and cold starts reset buckets. Within an instance, IPv6 clients are bucketed by /64 and anonymous MCP `web_search`/`web_fetch` calls get a stricter limit (10/minute) than the app's own search route. A hard global limit would need platform WAF rules or a paid/shared store (see `docs/github-and-vercel.md`). Heavy users can add their own provider keys in Settings → Personal API Keys (BYOK) so their usage draws on their own free-tier quota.

Two developer/admin surfaces may be gated, only when the owner configures a token for them: full diagnostics (`JARVIS_ADMIN_TOKEN`, presented as `x-jarvis-admin-token` or `Authorization: Bearer`; everyone else gets health plus a public capability subset) and MCP (`initialize`/`ping`/`tools/list`/`tools/call`) on `POST /api/mcp` (also accepted on legacy `POST /api/search`) (`JARVIS_MCP_TOKEN`, presented as `x-jarvis-mcp-token` or Bearer; unset means MCP stays open and rate-limited). Neither token ever gates the app or public search.

Diagnostics adds `capabilities.chat`, `.search`, `.vision`, `.images`, and `.byok`, each containing `available` and `reasonCode`. Existing API routes and diagnostics fields remain compatible. Unreadable sealed credentials return `byok_reconfiguration_required` rather than silently using platform credentials.

## Privacy and credentials

Saved BYOK credentials use client-side RSA-OAEP/AES-GCM sealing. Plaintext fallback storage is prohibited. Keep the server keypair stable across instances and deployments; a lost keypair requires users to save their provider key again. Existing encrypted values are retained when reconfiguration is necessary.

Encrypted values can still be read and replayed by scripts with access to the origin. A masked, write-only settings field is a UX property, not protection against a compromised origin or browser extension.

Chat history, drafts, memory, and preferences remain on the device when persistence is enabled. Local performance diagnostics contain only timings and stage names. Optional external telemetry integrations require separate configuration.

The supported baseline is the current and previous major Chrome, Edge, Firefox, and Safari versions, including low-end hardware. Optional local inference is a progressive enhancement, not a guarantee for every device. No paid hosting, telemetry, browser grid, or model service was introduced by this modernization.
