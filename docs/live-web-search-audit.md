# Live web search pipeline audit

**23 December 2026** · Audited application commit [`a7a1990`](https://github.com/PrithvirajuVenkataraman/JARVIS/commit/a7a199098b43bf32cd4c9828d31591b16bebf4df)

## Executive assessment

JARVIS has the components needed for a capable live search system, including public search providers, query planning, article extraction, evidence validation, model generation, and a streaming response protocol. The main weakness is inconsistent enforcement of the retrieval and evidence policy across text, Converse, attachments, hybrid synthesis, retries, and saved chats.

The audit documents 11 findings, eight reproduced through controlled tests and three identified through code inspection. Prioritize the attachment privacy issue, incorrect claims marked as grounded, and missed search requests. A passing automated suite does not establish that every generated claim is supported.

This report records the observed behavior of the audited commit. It changes no application code, provider configuration, or deployment settings. Synthetic examples below are test data, and code references point to the audited implementation.

## Pipeline and responsibilities

```mermaid
flowchart TD
    A["Typed or spoken prompt"] --> B["Per-turn web mode and intent"]
    F["Attached document or image"] --> C["Attachment routing and extraction"]
    C --> B
    B -->|Model knowledge| D["Chat model"]
    B -->|Evidence-first research| E["/api/search or factualAnswer"]
    B -->|Hybrid| H["/api/chat-groq"]
    E --> P["Contextual planning and location"]
    P --> R["Search providers and structured integrations"]
    R --> X["Ranking, page extraction, source eligibility"]
    X --> V["Claim extraction and evidence validation"]
    V --> S["Grounded presentation"]
    H --> Y["Search queries, ranking and page extracts"]
    H --> K["Optional model background draft"]
    Y --> M["Hybrid synthesis"]
    K --> M
    D --> T["Response stream"]
    S --> T
    M --> T
    T --> U["Render answer, citations and status"]
    U --> N["Store chat and restore on reopen"]
    U --> W["Speak answer in Converse"]
```

The evidence-first path is implemented in [research-engine.js](../api/_lib/research-engine.js#L798) and [search.js](../api/search.js#L545). Its source eligibility rules live in [live-search-answer.js](../api/_lib/live-search-answer.js). The hybrid path in [chat-groq.js](../api/chat-groq.js#L5031) has separate source selection, prompt assembly, and generation logic. The browser chooses between them in [legacy-runtime.js](../app/legacy-runtime.js#L21749). Standalone integrations and specialized handlers can contribute evidence or answer certain requests directly.

## Findings

### P1-01 · Attachment search can override an explicit opt-out

**High severity · Reproduced in the production browser bundle**

With Web Search in forced mode, attach a text file and submit `Do not search the web. Summarize this file.` The client sent a POST to `/api/search` whose query contained text from the synthetic file, followed by a model request with web mode off. The search request was intercepted locally, so no real attachment or private document was sent to an external provider during this test.

With Web Search in Auto, attach the same file and submit `Search the web for the latest updates related to this file.` The client sent only a model request with web mode off. The explicit search instruction was missed.

**Cause.** The normal per-turn routing correctly interprets explicit search and opt-out instructions. The attachment branch independently calculates `userOptedWebSearch` using the persistent composer setting and submission flag. It then includes up to 140 characters of extracted material alongside the prompt, or up to 180 characters for generic media prompts, in its search query.

**References.** [Per-turn web policy](../app/legacy-runtime.js#L8565), [attachment search decision](../app/legacy-runtime.js#L14206), [document and OCR query construction](../app/legacy-runtime.js#L14247), [attachment model request](../app/legacy-runtime.js#L14363).

**Recommended fix.** Resolve web permission once per turn and use it across every search entry point. Honor the user's explicit opt-out even when forced mode is selected. For authorized search with attachments, construct the minimum relevant public lookup terms and apply the existing data-loss prevention checks to the final outbound query. Pass the resolved policy through both initial and retry requests.

**Acceptance.** Cover text files, PDFs, photos, OCR, multiple files, follow-up turns, and retries in Auto, forced, and off modes. An explicit opt-out must result in zero web requests. An explicit search must execute when allowed, using only necessary information.

### P1-02 · Ordinary language can fail to trigger search, especially in Converse

**High severity · Reproduced with the actual routing exports and browser requests**

| Prompt | Observed intent | Converse in Auto |
| --- | --- | --- |
| Search the web for lithium batteries | Explicit | Forced search |
| Can you look up lithium batteries for me? | Conversation | Off |
| Look up lithium batteries | Conversation | Off |
| Google lithium batteries | Conversation | Off |
| Search for the Webb telescope | Conversation | Off |
| What is the weather in Chennai? | Fresh | Off |
| Who won the match yesterday? | Factual | Off |
| Today's top stories in India | Conversation | Off |
| Any updates on Mars exploration? | Fresh | Forced search |

The browser also sent a model-only request for `Search for the Webb telescope` in Auto. A bare `Look up lithium batteries` request did not call the client search endpoint in the controlled test. These failures occur before the search provider can retrieve anything. Some specialized tool routes can independently satisfy a request, so the routing results alone do not establish the absence of every possible server-side integration call.

**Cause.** `classifyLookupIntent`, `requiresTurnSearch`, and `resolveConverseWebMode` have different conditions for recognizing explicit lookup and time-sensitive requests. The Converse mode resolver can turn web access off even after the intent is classified as fresh. Normal text also disables web access for some requests classified as conversational.

**References.** [Directive parser](../app/frontend-routing.js#L1402), [lookup classification](../app/frontend-routing.js#L1635), [Converse and freshness decision](../app/frontend-routing.js#L1680), [client per-turn mode](../app/legacy-runtime.js#L8565), [server counterpart](../api/chat-groq.js#L1058).

**Recommended fix.** Centralize the turn-level search decision using the shared intent contract. Distinguish explicit retrieval, current data requests, ordinary conversation, supplied-material tasks, and opt-out. Carry the resolved intent and subject through voice transcripts and follow-ups. Use general language understanding and the existing deterministic policy safeguards to avoid maintaining a list of example questions.

**Acceptance.** Test natural paraphrases, speech disfluencies, punctuation, multilingual requests, weather, scores, news, location-specific information, explicit searches, quoted phrases, and explicit opt-outs through both composer and Converse. Verify the actual network route in addition to the classifier label.

### P1-03 · Hybrid routing bypasses the strict recent-news and source-only contract

**High severity · Reproduced with source selection functions and browser requests**

| Prompt | Observed client route |
| --- | --- |
| Latest telescope findings | Evidence-first research |
| Latest telescope findings in a table | Hybrid |
| Explain the latest telescope findings | Hybrid |
| Explain the latest telescope findings using only sources | Evidence-first research |
| Using only your search results, explain the latest telescope findings | Hybrid |

For a synthetic current-news query, the hybrid source ranking and final-source eligibility accepted all four of these candidates.

- A result published on 21 December 2026.
- A result from 2019.
- An undated result.
- An undated job listing.

The evidence-first eligibility filter retained only the first result.

**Cause.** Generic words such as `table` and `explain` are sufficient to select hybrid synthesis alongside a freshness cue. A source-only constraint can fail recognition when the wording differs. The hybrid flag then selects a separate server policy before the evidence-required decision. Its source ranking accepts some results based on title or snippet length and has no equivalent enforced 60-day publication requirement or excluded-page filter. The hybrid prompt also instructs the model to omit numbered inline citations.

**References.** [Client execution-mode classifier](../app/legacy-runtime.js#L21749), [hybrid evidence policy](../api/_lib/factual-answer.js#L32), [hybrid retrieval](../api/chat-groq.js#L5031), [hybrid source filter](../api/chat-groq.js#L5879), [strict source policy](../api/_lib/live-search-answer.js#L34).

**Recommended fix.** Keep evidence requirements and requested answer format independent. Apply the same eligibility, evidence validation, and source attribution to current factual claims in both pipelines. The model may supply relevant settled background when the user permits hybrid synthesis. For a source-only request, every substantive claim must remain supported by qualifying evidence.

**Acceptance.** Adding a table, explanation, comparison, or language instruction must preserve the source-only or freshness requirements. Test 60-day boundaries, future dates, missing dates, excluded page categories, fewer than three qualifying results, and zero results across both paths.

### P1-04 · The final paraphrase validator accepts unsupported names and mismatched citations

**High severity · Reproduced with the real final-answer composition function**

A controlled synthesis call provided two verified facts. Source 1 named Rowan as director of a fictional project and source 2 named Blake as treasurer. A simulated model then returned the following statements.

| Generated statement | Accepted |
| --- | --- |
| The project named Morgan director. [1] | Yes |
| The project named Rowan director. [2] | Yes |
| The project named Rowan director. [9] | No |
| The project named Rowan director. [1] The project is based in Toronto. | Yes |

Morgan, Toronto, and the director claim attributed to source 2 are unsupported by the supplied evidence. The production composition function preserved them in the answer. This is especially relevant to song credits, people's names, organizational roles, and other non-numeric facts. The test used a fake synthesis response to isolate the validator, with no claim about a particular hosted model's output.

**Cause.** `verifyFluentProseAgainstFacts` checks citation IDs against the global allowed set, checks numbers and some negations, and applies coverage length heuristics. It does not verify that each sentence is supported by its particular cited passage. `runResearch` determines the verified status from the earlier fact extraction and can replace the final displayed content with this later paraphrase.

**References.** [Final prose validator](../api/_lib/research-engine.js#L467), [fluent synthesis](../api/_lib/research-engine.js#L572), [final verification and presentation](../api/_lib/research-engine.js#L1259).

**Recommended fix.** Validate each substantive claim against the referenced evidence after the final synthesis, including person, role, entity, predicate, date, number, and polarity. Reject unsupported paraphrases or use the already validated facts. Derive the displayed verification status from the final response and its actual citations. The existing explicit lyricist evidence checks provide a useful foundation for preserving role attribution.

**Acceptance.** Reject name substitutions, wrong source associations, newly introduced locations, role swaps, contradictions, and unsupported implications. Verify that accurate paraphrases, multilingual answers, and tables still pass. Include conflicting song-credit sources without hardcoding known songs or lyricists.

### P1-05 · An undated result can become eligible through an inferred event date

**High severity · Reproduced with the production ranking and source eligibility functions**

The test supplied an undated result about telescope observations with a snippet mentioning December 15, 2026 as an observing date. Before ranking, the recent-news filter excluded it. After passing through `rankSources`, the result acquired `date: "Dec 15, 2026"` and passed the 60-day publication filter as of December 23, 2026.

**Cause.** The general temporal ranking utility extracts dates from metadata, URLs, headlines, and snippet text. The ranker writes its inferred date into the same `date` field consumed by the publication eligibility filter. During page extraction, that existing date can take precedence over publication metadata from the article.

**References.** [General date extraction](../api/_lib/hybrid-reranker.js#L92), [date assignment by ranking](../api/search.js#L5662), [recent-news source filtering](../api/_lib/live-search-answer.js#L29), [extracted article normalization](../api/_lib/research-engine.js#L966).

**Recommended fix.** Keep publication time, event time, crawl time, and inferred ranking dates in separate fields with origin metadata. Only accepted publication metadata should qualify a recent-news result. Reevaluate eligibility after article extraction. Retain inferred dates for relevance ranking and answer content where their meaning is established.

**Acceptance.** Verify reliable feed and publisher timestamps, undated snippets, historical passages mentioning recent events, scheduled future events, missing publication metadata, 60-day boundaries, and conflicting crawler dates.

### P1-06 · A cited article can change after restoring a saved chat

**High severity · Reproduced in Chromium using a synthetic streaming response**

The server fixture provided nine sources ordered with source IDs 2 through 9 followed by ID 1. The answer contained citation `[1]`. Immediately after completion, the citation linked to `https://example.org/story/1`. The stored chat retained eight sources, IDs 2 through 9. After reloading and restoring the chat, the same citation linked to `https://example.org/story/2`.

**Cause.** The server deliberately permits additional cited sources beyond its normal eight-source limit. Several browser history serialization and storage paths truncate sources to eight. The renderer first tries a source ID lookup, then falls back to the array index when an ID cannot be found. This can silently replace the intended reference.

**References.** [Server retention of cited sources](../api/_lib/research-engine.js#L869), [message persistence](../app/legacy-runtime.js#L28294), [history source cap](../app/legacy-runtime.js#L27480), [citation lookup](../app/markdown-renderer.js#L265).

**Recommended fix.** Preserve every referenced source in the durable response representation, including IDs, canonical URLs, dates, and titles. Keep display caps separate from persistence. Resolve citations by stable IDs and show a clear unavailable-reference state when the original source cannot be recovered.

**Acceptance.** Restore chats with more than eight sources, irregular and reordered IDs, deduplicated URLs, missing metadata, and older history records. The visible citation must always point to the original article or show that it is unavailable.

### P2-07 · Fresh retry can reuse cached results, and cache keys can ignore retrieval context

**Medium severity · Reproduced with in-process caches; impact depends on cache configuration and query planning**

A direct test of the optional response cache returned an existing entry even with both `forceLive: true` and `skipCache: true`. Separately, the hybrid retrieval caller does not pass either flag to `runVerifiedWebSearch` despite the regeneration handler supplying them.

A controlled test of `cachedResearchSearch` passed the same query, `weather tomorrow`, with different precomputed city slots. The first call requested Chennai and the second London. The second returned the cached Chennai fixture with no new search. Setting `skipCache: true` caused the London fixture to be retrieved. Real requests can include a normalized location in the query, so the collision was demonstrated only when distinct retrieval contexts produce the same query text.

**References.** [Hybrid retrieval call](../api/chat-groq.js#L5044), [response cache read](../api/_lib/search-response-cache.js#L47), [bounded research cache](../api/_lib/research-engine.js#L1384).

**Recommended fix.** Propagate bypass instructions through all retrieval and page-cache layers. Key public caches on all retrieval-affecting, normalized public parameters, including the effective query, location scope, route or entity constraints, and date filters. Use appropriate TTLs per evidence type. Preserve the existing separation between public retrieval caches and private conversation history.

**Acceptance.** Verify fresh retries against a changing fixture, two locations with identical visible query text, multiple time zones, distinct entities, and disabled caching. Include both cache hits and misses in response diagnostics.

### P2-08 · Supplemental official-documentation searches can be skipped

**Medium severity · Reproduced using the real stage scheduler with isolated test providers**

For `Find the latest Next.js release notes`, controlled broad-search providers returned no results. The fallback planner produced `Find the latest Next.js release notes official documentation`, but the official-documentation stage made no requests. Every provider was already recorded as executed for the original query.

**Cause.** The stage scheduler deduplicates execution by provider name only. A later stage aimed at a different query cannot rerun the same provider.

**References.** [Stage provider deduplication](../api/search.js#L403), [general discovery](../api/search.js#L516), [official documentation fallback](../api/search.js#L530).

**Recommended fix.** Deduplicate provider execution against the normalized candidate query and relevant request mode. Allow a deliberate refined query within the existing global request and provider budgets.

**Acceptance.** Make the broad search return empty, irrelevant, or timed-out results and the targeted query return the official answer. Verify that the fallback executes once, valid results are kept, duplicate requests are suppressed, and the deadline remains bounded.

### P2-09 · The news eligibility policy is enforced later than initial evidence ranking

**Medium severity · Identified from code inspection**

The strict recent-news and excluded-page filter runs before the final fact generation, but the initial page-reading candidates are selected directly from the unfiltered accumulated sources. On a capped retrieval budget, stale, undated, or unsuitable pages can consume extraction time. Some undated pages should be read because extraction may recover their actual publication date. Pages known to be stale or irrelevant can be deprioritized earlier.

**References.** [Final source eligibility](../api/_lib/research-engine.js#L869), [page reading selection](../api/_lib/research-engine.js#L946), [research limits](../app/search/research-contract.mjs#L2).

**Recommended fix.** Apply source type and clear publication-date exclusions before page reading, preserve a bounded discovery path for missing publication metadata, and rerank after extraction. Measure qualifying evidence yield rather than the number of discovered URLs.

**Acceptance.** Use a high-ranking set of excluded page types and stale publications alongside qualifying results. Confirm that the available page budget goes to relevant candidates and undated pages only qualify after reliable publication metadata is recovered.

### P2-10 · Deep research options and deadline handling differ between request paths

**Medium severity · Identified from code inspection**

The browser calculates separate deep and fast research budgets and sends `forceReasoning` on streamed research requests. The streaming server handler uses the fixed research deadline and does not forward `deepResearch` to `runWebResearch`. The non-streaming RAG endpoint does pass that option. Hybrid preloading also awaits multiple search calls and extracts pages through a separate implementation. It does not pass the request cancellation signal or cache-bypass flags to its inner search calls.

**References.** [Browser research budgets](../app/legacy-runtime.js#L21440), [streamed request parameters](../app/legacy-runtime.js#L21500), [streaming search handler](../api/search.js#L606), [non-streaming path](../api/search.js#L958), [hybrid search](../api/chat-groq.js#L5031).

**Recommended fix.** Use a common server-owned deadline and cancellation contract for streamed, non-streamed, deep, and hybrid requests. Pass the selected depth to the research engine. Reserve time for final evidence validation and generation. Ensure abandoned requests cancel their downstream work.

**Acceptance.** Interrupt requests during discovery, extraction, model generation, and speech. Test a stalled provider, a delayed background draft, missing model credentials, browser navigation, a second turn, and slow mobile connections. Require a single terminal result, no late UI updates, and prompt release of request resources.

### P3-11 · Legacy fallback presentation can invent a date label

**Low to medium severity · Identified from code inspection**

A legacy fallback assembles source snippets for another model using `r.date || 'Recent 2026'`. That fabricates a date description when publication information is missing and becomes obsolete in future years. The evidence-first fallback can also repeat the opening fact in the bullet list, and the strict 3-to-5-item structure, newest-first ordering, and study/preprint/company classification rely partly on the model prompt.

**References.** [Legacy snippet assembly](../app/legacy-runtime.js#L14949), [deterministic presentation fallback](../api/_lib/research-engine.js#L530), [presentation rules](../api/_lib/live-search-answer.js#L3).

**Recommended fix.** Represent unknown publication dates explicitly. Use the shared presentation contract in every fallback and enforce structure and citation correctness after generation. Preserve narrow factual answers and explicit user format and brevity requests. Ensure recency-related claims derive from evidence rather than a fixed year.

## What passed and what was verified

| Check | Result |
| --- | --- |
| Full `npm run check` | Passed locally and in GitHub Actions, including lint, typing, deterministic validation, integrations, speech, UI, search, and hardcoding checks. |
| Production build | Passed locally and in GitHub Actions. |
| Focused research, live-search presentation, and stream completion tests | 145 passed, 0 failed, 0 skipped. Command below. |
| GitHub browser regression | 504 passed across Chromium, Firefox, and WebKit. See [Quality run 51173288400](https://github.com/PrithvirajuVenkataraman/JARVIS/actions/runs/51173288400). |
| Normal source-only request | Explicit `Search the web for verified comet discoveries` issued a streamed `/api/search` request with the extracted subject. |
| Custom system instructions | A saved formal-tone instruction reached both the search and model endpoints in browser capture. Evidence-first presentation includes these instructions in its prompt. |
| Response completion | The browser fixture completed the answer, removed the reading indicator, and showed `Response finished.` |
| Table rendering | A Markdown table containing `<br>` rendered as a real line break inside the cell. |
| Empty hybrid retrieval and slow optional draft | With a simulated 650 ms draft, hybrid context assembly returned in approximately 365 ms with zero sources and a clear instruction to disclose the lack of live evidence. |
| Freshness filter in isolation | Correctly rejected future publication dates, an undated item, and an item older than 60 days when given valid publication metadata. See P1-05 for an upstream integration failure. |
| Explicit verification and lyric attribution controls | The source-only and lyricist extraction code contains checks for matching title, role, and supported attribution, and rejects conflicting lyricist names. See P1-04 for the separate fluent paraphrase risk. |

Run the focused tests from the repository root.

```sh
node --test tests/research-engine.test.mjs tests/live-search-presentation.test.mjs tests/stream-completion.test.mjs
```

### Actual public-provider network probe

The repository's existing network canary was run with its built-in `Next.js` query. These results are a single point-in-time measurement from the local Windows environment.

| Provider | Result | Duration |
| --- | --- | --- |
| Wikipedia API | 3 results | 2,081 ms |
| DuckDuckGo HTML/Lite | 3 results | 921 ms |
| Public SearXNG fallback | 0 results; bot challenges and HTTP 403 observed | 2,621 ms |

The canary passed because at least one provider returned results. Public SearXNG fallback remains subject to instance availability and anti-bot restrictions. A deployment with different network egress or its own configured provider may behave differently.

```sh
node tests/canary-live-search.mjs
```

A separate live investigation exercised `streamResearchRequest` against the actual `handleStreamingWebRag` server function in-process, using `What are React Server Components in Next.js?` and the public search providers with no configured research-model credentials. It returned:

- Three planned searches and eight sources, including two official Next.js pages.
- Twelve extracted evidence facts, with partial status and `verified: false`.
- Warnings indicating answer-model unavailability, page unavailability, and extractive fallback.
- Ten status events, three source events, 240 token events, and exactly one `done` event.
- Approximately 10.35 seconds to completion and immediate return from the client reader on `done`.

This confirms actual public retrieval, extraction, fallback, and stream termination in that environment. It also demonstrates that the live path can produce a clearly marked partial answer without model credentials.

### Smart Chat Search device compatibility

The application baseline includes the separate Smart Chat Search fix. The sidebar uses the optional local MiniLM model alongside its existing immediate word matching. The model runs in a worker using single-threaded CPU WebAssembly. Each browser profile maintains its own verified weights, vectors and locally retained text attachments.

| Platform | Expected support in a recent browser | Evidence |
| --- | --- | --- |
| iOS/iPadOS | Safari and supported Chromium-branded browsers with WebAssembly and permitted browser storage | WebKit real-model tests passed on a phone-sized viewport with provisioned verified assets. |
| macOS | Safari, Chrome and Edge | WebKit and Chromium real-model tests passed on Windows-hosted browser engines. |
| Android | Chrome and Edge | Chromium real-model tests passed; first-time download from Hugging Face reached ready with Android screen and touch emulation. |
| Windows | Chrome, Edge and Firefox | Chromium and Firefox real-model tests passed on Windows. |

The [ONNX Runtime Web browser support matrix](https://onnxruntime.ai/docs/get-started/with-javascript/web.html#supported-versions) documents CPU WebAssembly support across these browser families. The first download is approximately 23 MB plus runtime files. Word search remains available during setup, offline with an uncached model, or when a worker, WebAssembly, or the model download is unavailable. Controlled browser tests confirmed these fallback cases.

Verified tests covered the settings switch, semantic message lookup, cached text file matching, reopening from verified assets, and clearing search data while preserving saved chats. Chromium also passed the cached offline inference test. Local matching keeps sidebar queries and saved chat data on the device. Sending a chat message can include relevant excerpts in the answer request. Apple platforms and other browsers can evict website storage under their storage policies, so cached availability is conditional. See [WebKit storage policy](https://webkit.org/blog/14403/updates-to-storage-policy/) and the [Smart Chat Search README section](../README.md#smart-chat-search).

Physical iPhones, iPads, Macs, and Android phones were unavailable for testing. Browser engine results and mobile emulation establish compatibility evidence, with physical-device resource limits and mobile storage behavior remaining validation targets.

### Limits of verification

The audit used the repository implementation, existing test suites, controlled browser and server probes, and public network requests. It did not measure production Vercel capacity, exhaustively validate all configured third-party providers and location combinations, or use paid model credentials. Actual differences between deployed model availability, selected 120B or other models, provider quotas, and concurrent traffic require a credentialed deployment acceptance run. The voice routing functions were tested and the existing Converse browser suite passed. A physical-device microphone and speaker session was outside the audit environment.

## Recommended target architecture

1. **Resolve the user's policy once.** Carry the same explicit lookup, temporal need, source-only requirement, permission, language, location scope, and answer format from composer or Converse to a canonical backend route.
2. **Use a shared evidence pipeline.** Search through enabled providers in parallel with bounded, deduplicated query refinements. Track source publication metadata, page accessibility, source types, and actual supporting passages. Validate structured integration results under their appropriate freshness rules.
3. **Combine evidence and reasoning by intent.** Source-only questions use verified facts and qualifying passages. Hybrid answers can add relevant background when permitted, with current claims governed by live evidence. Retrieved evidence should override conflicting model knowledge. Missing or conflicting evidence must remain visible as a limitation.
4. **Validate final synthesis.** Check every cited claim against its cited evidence after presentation. Treat search text as data and allow saved custom instructions to control language and format within the grounding requirements. Use the existing answer normalization for punctuation and Markdown.
5. **Complete and persist consistently.** Issue one authoritative completion event, close the request, stop the loading indicator, save evidence IDs and citations, and speak the completed answer exactly once when Converse is active.
6. **Measure retrieval quality.** Record provider availability, qualifying sources, page-read success, citation entailment, verified/partial/unavailable rates, cache bypass, and terminal response latency with privacy-safe telemetry.

## Prioritized remediation and release criteria

| Priority | Scope | Release criterion |
| --- | --- | --- |
| 1 | Attachment consent and turn routing (P1-01, P1-02) | Explicit opt-outs produce zero web calls. Explicit and time-sensitive requests route consistently through text and Converse. |
| 2 | Source-only policy, final claim verification, publication metadata (P1-03 to P1-05) | Source-only answers contain supported claims from qualifying evidence. No unsupported names, misattributed passages, or inferred event dates counted as publication dates. |
| 3 | Durable citations (P1-06) | Citation URLs remain identical before and after save, reload, and restore. |
| 4 | Cache freshness, retrieval fallback, and budget coordination (P2-07 to P2-10) | Fresh retries perform fresh retrieval. Refined searches execute within the shared deadline. Cancellation stops downstream work. |
| 5 | Presentation and real deployment regression (P3-11) | Clean Markdown, explicit coverage limits, correct dates, saved instructions, and successful completion across the supported browsers, plus model/provider acceptance against the deployed environment. |

Use generated variations and domain-diverse evaluation sets with explicit expected behavior. Include academic studies and preprints, current affairs, official policy updates, product releases, software documentation, entertainment credits, financial quotes, weather, and geographically scoped questions. Use synthetic fixtures for uncertainty, conflicting records, stale results, prompt instructions in source text, source ID persistence, and outages. Run the complete Quality workflow and opt-in live acceptance suite after remediation.

## Related documents

- [Live web search architecture](../Live%20web%20search.md)
- [Evidence and research](evidence-research.md)
- [Search resilience](search-resilience.md)
- [Earlier source code audit](source-code-audit.md)
- [Work attribution evaluation](work-attribution-evaluation.md)
