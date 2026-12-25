# JARVIS source code audit

18 December 2026 · Application baseline `b8d0430500b3320f39ffb40750cb67f2bdd8115f`

The audit followed typed and spoken turns from the composer through chat, web search, integrations, evidence validation, and response rendering. It also reviewed how location and saved memory enter those requests. This report is the sole repository change from the audit.

## Findings

### 1. Prior messages reach the streamed search router before redaction

**High · Privacy.** The streamed search handler checks the current query and passes prior messages to the routing model. The router limits the history length, then serializes it into the provider prompt. The research engine redacts the conversation later. In a controlled test, an injected provider adapter received a synthetic email verbatim from prior history. The existing privacy scanner masked the same address when applied to that history. The test used no external provider. [Search routing](../api/search.js#L551) · [Router history handling](../api/_lib/llm-router.js#L176) · [Provider prompt](../api/_lib/llm-router.js#L608) · [Research redaction](../api/_lib/research-engine.js#L448)

Apply the existing privacy rules before the first outbound model call. Preserve speaker roles and conversational references in the sanitized history. Verify that synthetic sensitive values stay out of both routing and answer-generation payloads while follow-up questions still resolve correctly.

### 2. Incomplete dates and historical officeholder evidence can pass as verified

**High · Factual accuracy.** In controlled tests, the validator marked `September 24`, `2023`, and `24` as complete verified answers to a question that required a full date. It also accepted a fictional 1998 statement as evidence of a current governor. The date rule accepts individual date components. The officeholder rule checks the role and jurisdiction, while recency affects ranking. The renderer can then introduce the result with “As of today.” An earlier deployed search returned `September 24` as complete for the Bennu sample landing. NASA gives September 24, 2023. [Evidence ranking](../api/_lib/research-evidence.js#L269) · [Officeholder and date validation](../api/_lib/research-evidence.js#L587) · [Current fact rendering](../api/_lib/research-engine.js#L858) · [NASA release](https://www.nasa.gov/news-release/nasas-first-asteroid-sample-has-landed-now-secure-in-clean-room/)

Validate the date precision requested by the question. Require evidence that establishes present officeholding before marking it current. An authoritative current roster can provide that evidence even when the page has no publication timestamp. Surface incomplete dates and historical-only evidence as partial results.

### 3. Ordinary web fallback loses country and state preferences

**High · Routing accuracy.** A controlled research request for the latest inflation rate supplied an India and Tamil Nadu device region in preferences. Integration selection received that region, while all three ordinary web queries omitted geography. The integration selector reads region preferences and the general web query builder uses `userLocation`. This leaves fallback results free to drift toward another jurisdiction. The test recorded generated queries using mock providers. [Web query construction](../api/_lib/research-engine.js#L440) · [Integration inputs](../api/_lib/research-engine.js#L748) · [Geographic selection](../api/_lib/integration-selector.js#L81)

Resolve one geographic scope for the turn and apply it to connector selection, web queries, evidence validation, and cache keys. Explicit geography in the question should take priority. Verify that regional and global follow-ups retain the intended scope when the integration returns no result or times out.

### 4. The composer reports unavailable replies as completed answers

**High · Reliability and accessibility.** The legacy runtime displays a service-unavailable reply, but the composer defaults to “Response finished” and emits `answer-complete` if no terminal event updates its state. A controlled invocation of the accessibility controller produced the same announcement for an unavailable reply and a successful answer. Earlier deployed text tests also showed completion messaging on failed work-identification and career follow-up requests. [Fallback rendering](../app/legacy-runtime.js#L5497) · [Composer completion](../app/composer-controller.js#L19) · [Completion states](../app/response-completion.js)

Pass a consistent result status through streamed, ordinary, and fallback replies. Use it for the visible status, screen reader announcement, retry action, and telemetry. Cover useful partial answers, provider unavailability, rate limits, user cancellation, and successful completion.

### 5. Converse can submit the beginning of an utterance and drop the rest

**High · Voice turn-taking.** In an earlier deployed synthetic-microphone test, Balanced mode submitted only `Jarvis,` from “Jarvis, how are you doing today?” Patient mode captured the full phrase from the same audio. A local replay split the clip into two segments at the 500 ms setting and held it together at the 950 ms setting. The Converse controller closes the capture gate while waiting for transcription. A separate live interruption test successfully submitted a correction, so the observed loss concerns how the original turn is segmented. [Silence thresholds](../app/speech-input.js#L707) · [Converse capture gate](../app/converse-controller.js#L412) · [Continuation logic](../app/converse-controller.js#L497)

Retain continuation audio in a bounded buffer while transcription is pending and combine it before submitting a clearly unfinished turn. Test natural pauses, fillers, slow transcription, barge-in, mute, and background noise. Measure truncated turns alongside response delay so the fix preserves responsiveness.

### 6. Speech transcription failover misses network errors and timeouts

**Medium · Voice reliability.** With two mocked credentials, an HTTP 429 advanced to the second credential and returned a transcript. A thrown timeout or network error ended the request after the first attempt, even though the second mock could succeed. The retry loop evaluates HTTP responses and handles thrown errors outside the loop. Speech recognition also deliberately uses English in both the browser and server paths, including when the requested locale is Tamil or automatic. Tamil and Tanglish typed evaluation does not cover this voice limitation. [Transcription retry loop](../api/stt.js#L104) · [Error handling](../api/stt.js#L149) · [Browser locale](../app/speech-input.js#L254) · [English-only test](../tests/speech-and-vtt.test.mjs#L140)

Give speech transcription a shared deadline and attempt the next eligible credential after a transient failure when sufficient time remains. Preserve user cancellation. Evaluate Tamil and code-switched speech with representative audio before broadening the language setting.

### 7. Saved identity details are attached to unrelated model requests

**Medium · Personalization and privacy.** The memory selector appends saved identity, location, and occupation even with no query overlap. A synthetic arithmetic question selected those three categories, and normal chat includes the selected context in its model request. The current product stores memory in the browser, so personalization changes can build on the existing store. [Memory selection](../app/unified-memory.js#L614) · [Request preferences](../app/request-preferences.js#L29) · [Normal chat request](../app/legacy-runtime.js#L4980) · [Memory FAQ](faq.md#L19)

Apply global response preferences consistently and restrict personal facts to turns that benefit from them. Test that explicit corrections override older values, unrelated requests omit personal details, and users can see which saved facts influenced an answer where that information is useful.

## Improving the chat experience

Keep ordinary conversation on the direct chat path. For a narrow lookup, stop when evidence answers the specific question and use additional research only for unresolved requirements. The research contract allows up to 45 seconds, four model calls, three research rounds, six search queries, and ten page reads. These are ceilings. The current planner and synthesis instructions also encourage background coverage. Earlier deployed samples took roughly 1–3 seconds for straightforward chat and 14–27 seconds for several follow-ups and lookups. The timings describe individual samples and do not isolate the cost of any stage. [Research budgets](../app/search/research-contract.mjs#L1) · [Planner](../api/_lib/research-engine.js#L251) · [Synthesis](../api/_lib/research-engine.js#L437)

For work identification, score recognition and attribution independently. Earlier deployed attempts to identify *The Tyger* from two distinctive fragments returned a service error and a clarification. A controlled draft with two independently matched fragments passed the attribution validator. The exact live failure stage remains unverified. Record route decisions, evidence outcomes, and terminal status without storing prompt text. That would distinguish a provider failure, a validator rejection, and a genuinely ambiguous request before changing attribution thresholds. [Work attribution validation](../api/_lib/work-attribution.js#L130)

Address privacy first, followed by evidence validation, geographic fallback, and terminal response states. Then fix voice continuity and measure latency at first useful text and at completion. Track citation accuracy, clarification precision, fallback success, token consumption, and provider calls per turn by route and language. For voice, track transcription error and truncated turns separately.

## Validation and limits

| Check | Result |
| --- | --- |
| `npm run check` | Passed locally on the application baseline. |
| `npm run eval:accuracy` | 306 English, Tamil, and Tanglish queries, with 612 controlled rows across two provider adapters. These fixtures do not establish live Groq or Gemini model accuracy. |
| `npm run eval:integrations` | 69 registered providers, 56 enabled, and 13 disabled. The expected integration ranked first for 55 of 56 intent probes and in the top three for all 56. It ranked in the top three for 35 of 55 bare-name probes. Warm selector p95 was 0.92 ms across 552 samples. These are local routing measurements. |
| GitHub Quality on `b8d0430` | 462 browser tests passed, with zero skips or failures in [Quality run #178](https://github.com/PrithvirajuVenkataraman/JARVIS/actions/runs/50043056104). |

Controlled reproductions used fixtures and injected adapters. The deployed text and voice observations came from earlier synthetic smoke tests. This audit made no new live provider requests and did not measure the accuracy of every configured model, production latency distributions, or physical microphone behavior across devices.

## Batch 7 low-bug pass (25-31) and documented remainders

Fixed: constraint fit now outranks closer/cheaper in places ranking,
multi-word constraints require every token, cheaper ordering uses
price tiers with unknown prices disclosed instead of claimed
cheapest (25); a closed day no longer kills the previous day's
overnight opening-hours spill (26); self-location replies are never
blank or silent in Converse/streaming/non-streaming, places search
ends on client disconnect, and empty-result disclosures are kept
(27); empty/punctuation-only Enter no longer stops generation or
erases the draft (28); the TTS prefetch cache key includes voice
(29); superseded research cancels the consulted-logo expansion hold
(30). Hardening (31): provider/places/quota response bodies are
byte-bounded, public diagnostics/current-facts/rank errors no longer
echo raw provider messages, SSE writers drop coalescible progress
events past 1 MiB buffered (terminal/source events are never
dropped), MCP tools receive the request-lifecycle disconnect signal,
the in-memory quota store evicts idle LRU entries under fill instead
of refusing new buckets, and every Groq path (chat, router,
research, query rewrite, search) shares one BYOK-first,
platform-fallback key order including the SECONDARY/FALLBACK env
names.

Not fixed here, deliberately:

- **24 (Node/CI):** `package.json` engines require Node
  `>=26.15.1 <27.0.0`, but `.github/workflows/quality.yml` still
  pins `actions/setup-node@v4` with Node `22.23.4`. Workflow files
  are outside the connector's push permission, so this needs a
  maintainer edit: bump setup-node and set `node-version: 26.15.1`
  (or relax engines) so CI tests the runtime the package declares.
- **SSE backpressure** is bounded dropping of coalescible events,
  not true drain-based pausing of upstream generation; a stalled
  client can still hold a generation open until its deadline.
- **Redis quota store** cannot evict locally; keys expire after
  48 h and responses are now byte-bounded, but a distributed fill
  still depends on the store's own limits.
- **Provider bodies** are bounded on the central generation,
  places, and quota paths; provider-specific integration bodies
  outside those paths were not all re-audited in this pass.
- **BYOK fallback** intentionally keeps platform Groq keys as
  fallback after a BYOK failure on every path (existing product
  behaviour, now consistent); a BYOK failure can therefore still
  consume platform quota.
