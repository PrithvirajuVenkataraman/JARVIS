# Integration ecosystem architecture audit

Audit date: 2026-12-11. Baseline: `491248d707cdde95ea28d91c2e643acbb36a577d`.

This is a code inventory and implementation boundary assessment. A configured endpoint is not a verified operational integration. Current inventories are in `baseline-inventory.json` and `candidate-inventory.json`; the requested scope is preserved in `requirements.md`.

This audit is a historical pre-expansion baseline, not a description of the current deployment. For current counts and enabled capabilities see the [MCP catalog](../../MCP.md), [inventory](provider-inventory.md) and [operations](operations.md).

## Existing execution paths

| Area | Existing implementation | Extension boundary |
| --- | --- | --- |
| Remote MCP | `api/_lib/mcp-tools.js`: Context7 and DeepWiki, JSON-RPC JSON/SSE parsing, allowlisted HTTPS, tool discovery and calls | Extend this transport; do not introduce another MCP client or expose arbitrary remote URLs |
| Native server tools | Nine advertised definitions in `MCP_TOOL_DEFINITIONS`; seven are native wrappers and two wrap remote servers | Keep `executeMcpToolCall` as the server dispatch boundary |
| Browser tools | Six definitions in `app/tool-dispatcher.js`; overlap with three server definitions | Reuse `dispatchToolCall` and the existing `/api/search` JSON-RPC endpoint |
| Tool authorization | Seventeen names in `api/_lib/llm-router.js`, including document, vision, market and verification lanes | A routing name is not necessarily a directly callable MCP tool; validate additions at both authorization and dispatch boundaries |
| Public live data | Thirteen descriptors in `api/_lib/free-live/source-registry.js` and adapters in `providers.js` | Descriptors sometimes combine providers. Derive consolidated metadata without counting descriptor groups as independent providers |
| News feeds | Seven configurations in `api/_lib/latest/latest-sources.js` | Preserve existing feed ingestion and caching; deduplicate shared providers such as arXiv and Hacker News |
| Live research | `/api/search` and `api/_lib/research-engine.js` own planning, retrieval, synthesis, validation and streaming | New structured results must enter the existing evidence pipeline rather than bypass citation validation |
| Query routing | Browser frontend routing, server intent separator, optional LLM router and deterministic fallback | Extend existing candidate selection and normalization; do not add a competing top-level router |
| Semantic retrieval | Existing BM25, deterministic token matching, local vector/hash utilities and optional browser recall | Reuse lightweight retrieval. Do not load a model for every serverless invocation |
| Provider transport | `api/_lib/provider-transport.js`, `token-budget.js`, `quota-store.js`, `model-failure.js` | Preserve existing Groq/Gemini credentials, accounting, cooldowns and fallback behavior |
| Credential selection | Groq key parsing and round-robin helpers in `api/chat-groq.js`; model and account quota coordination in `token-budget.js`; research/router select their existing configured credentials | No new key rotation implementation and no changes that bypass account-wide quotas |
| Caching | `distributed-cache.js` has warm-instance L1 and optional existing Redis/KV REST L2; research retrieval and answer cache modules provide additional bounded caches | Reuse configured infrastructure; require no new Redis account or paid storage |
| Evidence | `research-evidence.js`, `public-web-url.js`, `prompt-guard.js`, `safety-guard.js`, `pii-redactor.js`, `snippet-sanitizer.js` | Treat tool output as untrusted evidence, preserve original source URLs and unknown dates |
| Visualization | `app/interactive-illustrations.js` supports allowlisted flow, orbit, wave, sort, bars, projectile and steps specifications | Extend the existing safe renderer for music demonstrations; never execute retrieved scripts |
| Voice | `converse-controller.js`, `converse-audio-session.js`, `converse-audio-pipeline.js` and existing speech input/TTS integration | Keep microphone ownership, interruption, cancellation and persistent audio context behavior intact |
| Attachments | Existing document ingestion, local image/OCR paths, document RAG and sandboxed code runner | New tools must not gain implicit access to files, credentials or unrelated chat history |
| Deployment | `vercel.json` limits API functions to 60 seconds; shared research deadline is 45 seconds with three concurrent reads | Stay within existing limits and deployment footprint; lazy-load integrations and keep request-wide deadlines |
| Browser network policy | `app/security-policy.js` and Vercel headers restrict browser connections and frames | Keep new provider traffic server-side; add only reviewed official video embed origins when multimedia is implemented |

## Inventory counts and interpretation

- Two configured remote MCP server endpoints. Live initialization, discovery and representative execution must be recorded separately before calling them verified.
- Nine advertised server tool definitions and six advertised browser tool definitions.
- Twelve distinct advertised tool names across those two lists. Alias handlers and the LLM router's seventeen authorization names are not additional independent integrations.
- Thirteen live-source descriptors and seven feed configurations. These are configuration counts, not verified independent API-provider counts.
- The requirements extraction produced 261 distinct requested candidate labels. This includes geographic scopes, provider aliases and generic dataset/library categories. It is not a count of operational integrations and must be canonicalized before final reporting.

## Gaps to close before expansion

1. Provider metadata is split across server tool schemas, live-source descriptors and feed configuration. There is no complete shared record of access terms, license restrictions, geographic coverage, verification evidence and health.
2. Remote MCP currently tries a tool call before initialization, initializes on selected HTTP failures, and does not maintain a negotiated protocol/session lifecycle. It needs bounded initialization and discovery, protocol headers, initialized notification handling and session invalidation/reuse where supported.
3. The remote MCP timeout helper clears its timer when fetch returns headers. Body reading occurs afterwards. Large or stalled response bodies need a byte limit and deadline covering the entire read.
4. Fetch redirects are not explicitly prohibited in the current remote MCP helper. The expanded allowlist must apply to every destination, reject private/loopback/link-local addresses and deny unsafe redirects. Operator-supplied host additions are not provider verification.
5. MCP parsing accepts JSON/SSE payloads without a complete remote result contract. Validate tool names, arguments, response shape, bounded textual content and source URLs before constructing observations.
6. Tool results are currently concatenated into an observation block. New integrations must preserve untrusted-data boundaries, redact outbound secrets, avoid sending conversation history and prevent remote descriptions from changing tool permissions.
7. Existing parallel execution is bounded to four planned requests but lacks provider-specific policy metadata. New execution must share the existing request signal, deadline, cache and circuit-breaker behavior and honor provider concurrency limits.
8. The browser CSP permits only existing map embeds. Video support needs validated identifiers and reviewed official embed origins, with user-controlled playback.
9. There is no repository inventory for the requested music, music-theory and regional data capabilities. Candidate discovery must not be mistaken for an implemented adapter.

## Integration design boundaries

The consolidated catalog will describe existing paths and verified additions. It will not replace `executeMcpToolCall`, `/api/search`, the live research orchestrator or the existing model router. Selection will shortlist a small number of verified, enabled, relevant tools using existing local text retrieval; network execution remains lazy.

Explicit geographic references take priority over conversation context, selected preferences and authorized device location. Tamil or Tanglish text alone must not imply an Indian geographic restriction. Comparison queries may select several regions. Missing or denied device location must remain an explicit absence rather than an invented location.

Each new provider requires an official documentation/access source, license and attribution assessment, an authenticated or keyless access classification, an actual representative result, schema/timeout/fallback tests and a validation timestamp. Providers that require paid service, billing activation, unsupported hosting, restricted scraping or unverified access remain disabled and are reported with reasons.

No device-level daily token quota is part of this work. No new inference provider, paid embedding/vector service, hosted MCP fleet or mandatory end-user account is required.

## Initial provider research findings

These findings concern access/documentation, not operational validation:

| Candidate | Finding | Official source |
| --- | --- | --- |
| Context7 | Existing endpoint. Anonymous access has low limits; free-account and paid-plan limits differ. Preserve the existing path and honor rate-limit headers. | https://context7.com/docs/api-guide |
| DeepWiki | Existing public-repository MCP supports unauthenticated access and recommends Streamable HTTP `/mcp`. | https://docs.devin.ai/work-with-devin/deepwiki-mcp |
| Crossref | Existing native adapter. Public metadata access requires no signup; public query concurrency is one. Abstracts may have separate copyright restrictions. | https://www.crossref.org/documentation/retrieve-metadata/rest-api/access-and-authentication |
| MoSPI | An official eSankhyiki MCP implementation and documented remote endpoint exist. Initialization, discovery and representative execution remain to be tested. | https://github.com/nso-india/esankhyiki-mcp |
| IMD | Official API reference exists; the access portal includes account registration. Verify endpoint access and reuse conditions before enabling. | https://api.imd.gov.in/public/api_reference.html |
| MusicBrainz | Public API documentation specifies one request per second and distinguishes non-commercial free access from commercial plans. Do not assume unrestricted commercial API service from the data license. | https://musicbrainz.org/doc/MusicBrainz_API/FAQ |
| CompMusic Dunya | API access requires a user token. Do not introduce mandatory end-user registration or assume public audio redistribution rights. | https://dunya.compmusic.upf.edu/developers/ |
| OpenAlex | Current docs describe limited anonymous access and a free daily allowance for free accounts; paid usage is separate. Any integration must enforce free-only access without enabling billing. | https://help.openalex.org/access/pricing/ |
| Asta/Paper Finder | Official scientific-corpus MCP documents a tool-key request and license agreement. Keep disabled until access and license are verified. | https://allenai.org/asta/resources/mcp |
| Twelveswaras | Publisher describes non-commercial, no-signup access and a CC-BY commons; reference facts are not yet musician-reviewed. Keep analysis/reference status and license constraints explicit. | https://twelveswaras.com/about/ |

## Validation plan

Record baseline checks before runtime changes. Test catalog deduplication, activation gates, explicit/multiple geographic references, Tamil/Tanglish normalization, bounded shortlisting, provider concurrency, response size/deadlines, private-network and redirect rejection, malicious descriptions/results, denied location and absence of private conversation forwarding. Use mocked failure cases plus separate opt-in live verification; never label mocked endpoint results as operational validation.

Then run relevant existing MCP, routing, research, security and browser suites, the complete repository checks and production build. Preserve normal chat, manual Web controls, existing credential selection, voice interruption, TTS, attachments, visualizations, backup behavior and the source-card number removal. Publish only phases with applicable validations completed, and report remaining disabled candidates and incomplete capabilities explicitly.
