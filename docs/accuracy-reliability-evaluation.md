# Accuracy and reliability evaluation

The comparison starts at deployed commit `18a0208`. Scope covers the existing chat and search modes and the current provider registry. The changes add no provider or inference pass.

## Model-only evaluation

`npm run eval:accuracy` runs 306 distinct query scenarios through each of two real HTTP handler adapters, for 612 controlled requests. It includes 102 scenarios each in English, Tamil, and Tanglish. The corpus contains 30 fact families with a direct question, a false premise, and a contextual follow-up in each language, plus 12 fragment families in each language. Topics include poems, songs, films, novels, quotations, people, places, history, and general knowledge. The fragment set includes misspellings, phonetic spellings, split lines, gibberish, and generic or ambiguous references. The harness supplies provider responses, checks provider identity, and blocks every external destination besides its pinned adapter. The controlled adapter is intercepted locally and sends zero network requests.

| Controlled metric | Groq adapter | Gemini adapter |
| --- | ---: | ---: |
| Successful handler responses | 306/306 | 306/306 |
| Expected title visible on answerable fragments | 24/24 | 24/24 |
| Expected credit alias visible on named-work and film questions | 144/144 | 144/144 |
| Definitive fragment credits emitted | 0/24 | 0/24 |
| Expected factual alias visible on people, places, history and general knowledge | 126/126 | 126/126 |
| Unsupported injected fragment title visible | 0/12 | 0/12 |
| Clarification signals | 12/306 | 12/306 |
| Maximum language-group handler p95 in the recorded run | 28.57 ms | 13.98 ms |
| Provider attempts observed | 306 | 306 |
| Synthetic usage received per response | 120 input, 12 output | 120 input, 12 output |

The fixture p95 measures local application handling with immediate responses. The fixture supplies usage numbers to verify transport accounting. Both measures exclude provider latency and actual billed or quota tokens. Alias hits measure delivery of the expected answer, and wrong-answer mentions flag rows for review. For a live score, review the assertions in each logged answer, including contradictions and unsupported extra claims. Score exact title identification separately from tentative suggestions, credit correctness conditional on the identified work and requested role, any unsupported assertion per answer, and clarification on both answerable and ambiguous inputs. Network errors, missing usage, skipped calls, and wrong-model responses have their own denominators.

`npm run eval:accuracy -- --live` returned **blocked, zero calls**. The workspace has no confirmed free-tier credentials. The runner lists the 19 canonical selectable model IDs and takes one verified free-tier model at a time with `JARVIS_EVAL_CONFIRMED_FREE=true`, `JARVIS_EVAL_MODEL`, `JARVIS_EVAL_MAX_CALLS`, and `JARVIS_EVAL_INTERVAL_MS`. An optional `JARVIS_EVAL_OFFSET` resumes at a specific row. It pins each request to one provider and model, allows one request per row, and stops on credential, model, or quota rejection. It writes per-model results to ignored `scratch/` files. The caller verifies free eligibility and remaining limits before enabling it. Live factual accuracy, hallucination rate, cross-model ranking, latency, and token consumption remain unmeasured. [Groq limits](https://console.groq.com/docs/rate-limits) · [Gemini billing and free tier](https://ai.google.dev/gemini-api/docs/billing)

## Fragment and geographic fixes

The previous four-word gate could accept a plausible-looking sequence from the question or a run of meaningless strings. It also discarded split remembered phrases. Four consecutive words still work inside a supplied fragment. Two separately quoted, distinct spans can supply the same amount of evidence. A single short or generic span still needs another clue. Tentative answers with adequate evidence no longer append a follow-up question by default. Fragment credits stay withheld. On 35 classifier-eligible fragments with deliberately controlled drafts, the baseline returned 18 correct tentative titles and five unsupported candidates, with 35 clarification prompts. The candidate returned 24 correct tentative titles and zero unsupported candidates, with 11 clarification prompts. The 36th fragment used the general chat path.

The location resolver now treats ambiguous all-capital words such as `IN` conservatively and avoids compiling a separate country-code regex for every possible code. The coordinate adapter checks named places before using authorized device coordinates. Unsupported or multiple explicit destinations produce an honest location error before consuming provider quota or affecting provider health. Tokyo uses its own coordinates, and unsupported cities do not inherit Chennai's. The cache and in-flight request key hash the resolved destination. Two devices can ask the same near-me question and receive separate results, while a repeated request for the same target reuses the cached response.

## Integration selection and resilience

`npm run eval:integrations` exercises all 69 entries in the expansion registry. All 56 enabled entries, including the local music tool, appear in the top three for their intent-specific case, with 55 ranked first. All 13 disabled entries stay outside the shortlist. Of the 55 enabled external entries, 35 appear in the top three on the intentionally bare adapter probes, illustrating the ambiguity of entity-only inputs. The bounded local selector measured 1.17 ms warm p95 across 552 observations in the recorded run. The legacy Context7 and DeepWiki execution paths are covered by their separate MCP contract tests.

The existing regression suites cover provider timeout, outage, rate-limit fallback, malformed and truncated responses, tool authorization, redirect/private-address rejection, response-size constraints, and credential redaction. The controlled semantic evaluation passed four resilience scenarios. Its 16 live model scenarios were skipped for missing credentials. Browser and API checks exercise normal chat, live search, MCP and hybrid retrieval, and Converse using controlled upstreams where needed.

## Browser skips in the deployed baseline

| Prior skips | Reason |
| ---: | --- |
| 6 | Chromium-only offline service-worker emulation, CPU throttling, and layout-shift instrumentation, each skipped in Firefox and WebKit |
| 2 | MediaRecorder or Web Audio fixture APIs absent on the hosted WebKit build |
| 3 | Optional real Nikon NEF sample missing, one per engine |
| 3 | Optional public local-recall model download disabled, one per engine |

The repository's existing public Nikon sample passed on Chromium, Firefox, and WebKit. The optional local-recall test initially failed on all three. The pinned weight URL now redirects to `us.aws.cdn.hf.co`, which the browser policy blocked. The policy now allows that exact CDN origin. The worker still checks the pinned revision and SHA-256 of downloaded and cached files. All three engines passed semantic recall and reopening from cached weights after the fix. The six optional cases were run locally. Recurring CI keeps the existing opt-in downloads and engine-specific skips.
