# Inference stabilization and conversation clarification

## Audit

`907ce25` is the recoverable pre-budget baseline. It added a 4,096-token allowance to Groq requests and set separate Gemini thinking budgets in its JSON and streaming paths. The managed budget introduced in `3827edf` replaced those fixed allowances with estimates for output, reasoning, time, and quota. For normal chat, the model could still encounter both the chat length policy and the budget layer's completion ceiling. Either ceiling can end an answer mid-sentence or mid-table. The budget cannot establish whether a factual claim is accurate.

The other regressions had separate causes. The stream reader dropped malformed provider events and could report success if a later event said `stop`. The semantic router could produce a clarification decision but the answer path treated it as direct chat. Optional stream imagery could still issue web requests with Web search off. The SVG reset could color the dictation checkmark white even when the button was light. Earlier whitespace and animation fixes in `8e8ec8b` and `616b6a1` remain part of the release.

Production reports of Gemini 2.5 Flash dominating remain unverified. Automatic ordinary text takes eligible provider turns when both credentials are available. Explicit model selection, configured provider preference, vision capability, verified cooldowns and provider errors can change the outcome. The runtime reports which model actually responded. Factual research, short tasks and vision can have separate eligibility criteria.

## Implementation

- `JARVIS_ANSWER_INFERENCE_MODE=native` applies to ordinary conversational answer generation, including attachments carried through the chat route. It bypasses forecast completion and reasoning allowances, predictive token reservations, and learned routing preferences. Configured Gemini model preference is honored in this mode when Automatic is selected. Structured evidence extraction, routing, and other auxiliary calls retain their own budgets.
- The transport still protects context windows, enforces admission, keeps request deadlines and cancellation, and records provider usage. A provider-reported total-token ceiling can reduce a later request. A Groq token-cap rejection can trigger one correction using the reported capacity within the existing attempt limit. A stream with published text is never replaced automatically by a different provider.
- A malformed upstream SSE event now marks the answer as interrupted, even if a finish frame arrives later. Valid bytes still follow the canonical response path. The provider transport owns the total deadline, while the first-event and idle timers handle a stalled provider. The existing UI offers Regenerate and labels output caps, interruptions and timeouts.
- The existing router resolves obvious corrections, explicit assumptions, and vague references. The submitted text remains in the chat. For genuine uncertainty, candidates require matching conversation text or a bounded public lookup. Search ranking uses the existing evidence similarity and domain trust rules after a literal title match. For an unsupported candidate the app asks for one distinguishing detail.
- A clarification is stored with its assistant message in the current chat, including the original request, candidate IDs and a timestamp. A response records whether the clarification was resolved or abandoned. Choices work by tap, keyboard, or normal composer submission, including reviewed dictation. Pending attachments remain in memory for that chat. A file-dependent clarification after reload asks for a fresh attachment when the original bytes are unavailable.
- Candidate search receives only screened public labels when Web search permits it. The app uses text nodes for option labels and source details, screens model input and output, and keeps extracted web text in untrusted data fields. Clarification-specific feedback is recorded separately from answer quality. Selecting an option does not count as approval of an answer.
- `ANSWER_ROUTING` records the request ID, three-bucket semantic route (`NO_SEARCH`, `LIVE_ONLY`, `PARALLEL_HYBRID`) from `api/_lib/intent-separator.js` and `api/_lib/llm-router.js`, typo/split-compound recovery (`api/_lib/query-spelling.js`), visible CoT toggling (`includeThoughts: true` on Gemini / `reasoning_format: 'parsed'` on Groq, suppressed for trivial greetings and internal helpers), and provider KV usage (`cachedInputTokens` / `quotaInputTokens`).
- **Prompt & Provider KV Caching (`api/_lib/prompt-cache.js`, `api/_lib/provider-transport.js`, `api/_lib/token-budget.js`)**: `partitionPromptSections`, `bindServerConversation`, and `buildRouterSystemPrompt` place immutable core instructions ahead of dynamic user preferences, `currentUtcDate`, conversation history, and search evidence to maximize Groq automatic prefix caching and Gemini Implicit Context Caching. `normalizeUsage` parses both Groq `prompt_tokens_details.cached_tokens` and Gemini `usageMetadata.cachedContentTokenCount` so `tokenBudgetManager` debits only uncached `quotaInputTokens` (`inputTokens - cachedInputTokens`), `ANSWER_ROUTING` exposes `cacheHitRate` + `promptCache.fingerprint`, and `JARVIS_GEMINI_EXPLICIT_CACHE=true` enables opt-in `cachedContents` reuse with automatic inline retry on 400/404 expiration (classification prevents false `model_unavailable` cooldowns).
- Dictation uses the existing microphone track and an analyser with short-window RMS, a local noise gate, and attack/release smoothing. Neutral bars are symmetric around a stationary centerline. Quiet audio stays small, loud peaks are bounded, and silence settles to the baseline. Reduced motion and browsers without an available audio graph show the static line. The light confirmation button has a dark checkmark, and the recording controls remain keyboard accessible. A completed transcript stays editable before submission, with overlap-aware duplicate suppression across native Web Speech and Whisper fallback and compact `28px` auto-expanding sizing up to `240px` desktop / `180px` mobile.

## Controlled comparison

The same six prompts and fragmented provider fixtures exercised casual chat, the Emden prompt, math, code, a multilingual response and a follow-up. The results below measure transport behavior and application decisions with predetermined provider outputs.

| Configuration | Completion | Provider calls observed | Cap sent | Exact visible text from delivered chunks |
| --- | --- | --- | --- | --- |
| A. Managed | 2 complete, 4 reported output limit | 3 Groq, 3 Gemini | 700 | 6/6 |
| B. Provider-native | 6 complete | 3 Groq, 3 Gemini | 65,536 | 6/6 |
| C. `907ce25` | 6 provider stops | 6 Groq | 4,796 | 6/6 |

All six fixture calls used the selected lane on their first attempt. Separate tests exercise a provider limit correction, depleted quota, fallback, interrupted SSE and cancellation. In the comparative local run, time to first delta ranged from 5.5–57.4 ms for A, 3.0–5.5 ms for B and 0.6–13.3 ms for C. Timing reflects local execution with fixture streams and variable warm-up. Provider token usage in the comparison was generated by the fixture. Live latency, completion rates, factual and mathematical accuracy, and actual model distribution require an authorized provider run.

The Emden text-integrity regression includes the Madras attack on 22 September 1914 and the Battle of Cocos against HMAS Sydney on 9 November 1914. Candidate names and dates in tests are fixtures. [Chennai Customs plaque](https://chennaicustoms.gov.in/wp-content/uploads/2021/08/1625806576.pdf) · [Royal Australian Navy battle history](https://www.navy.gov.au/about-navy/history/history-milestones/battle-between-hmas-sydney-sms-emden) · [Australian War Memorial](https://www.awm.gov.au/collection/RELAWM12275)

## Enable and roll back

The shipped default remains `managed`. Use `native` in an isolated Vercel Preview with existing free-tier credentials before changing production. Compare `ANSWER_ROUTING` and `LLM_BUDGET` records for provider choice, reasons for fallback, finish reason, latency and usage. Current logs exclude credentials, prompts and answer content. Clear the setting or use `managed` and redeploy to switch back. The application uses the existing Vercel routes and request limits. This release adds no paid service.

Run `npm run check`, `npm run build` and `npm run test:browser` from a locked install. Browser tests use synthetic provider responses and audio tracks. Windows WebKit without a Web Audio stream destination exercises the static fallback. Mobile viewport and touch emulation cover layout and interaction. Physical iOS and Android microphones and the current provider catalogs still need independent verification.

### Deployment verification

Commit `2be95d7` passed both connected Vercel deployment checks. The deployed frontend passed six clarification checks at 390px and 1280px across Chromium, Firefox, and WebKit. These checks load the real shell and assets. The browser intercepts answer and title requests so they consume no inference quota.

Repeat the deployed frontend checks in PowerShell after installing the Playwright engines.

```powershell
$env:PLAYWRIGHT_BROWSERS_PATH = '0'
$env:JARVIS_BROWSER_DEPLOYED_URL = 'https://jarvisjr.vercel.app/'
npx playwright test tests/browser/clarification.spec.js
Remove-Item Env:JARVIS_BROWSER_DEPLOYED_URL
```

The isolated verification branch also tightens candidate evidence. Titles must contain the candidate phrase and come from an eligible public URL. User-provided names rank ahead of search proposals. When a proposed name lacks support, the question asks for a distinguishing detail or presents only the supported options. The deployed frontend check exercises the previous production build. The new server-side matching behavior is covered by local regression tests.

The verification branch passed the production build and 580 deterministic tests. Two tests that require optional camera files were skipped. The browser checks passed both locally and on the deployment, six per environment, with no uncaught page errors.

The semantic evaluation passed four offline cases for provider fallback, invalid structured output, prompt injection and quota exhaustion. The sixteen cases requiring live providers were skipped because no provider credentials were configured in the workspace. Live A/B/C quality and production routing distribution still require comparable runs with verified free-tier credentials.

## Files

- Server routing and inference in `api/chat-groq.js`, `api/_lib/llm-router.js`, `api/_lib/conversational-resolution.js`, `api/_lib/factual-answer.js`, `api/_lib/research-engine.js`, `api/_lib/provider-transport.js` and `api/_lib/token-budget.js`.
- Browser state and presentation in `app/conversational-clarification.js`, `app/main.js`, `app/legacy-runtime.js`, `app/workspace-durability.js`, `app/quality-policy.js`, `app/dictation-waveform.js` and `app/core-ux.css`.
- Release configuration and regressions in `.env.example`, `package.json`, `tests/inference-clarification.test.mjs`, `tests/chat-stream-regressions.test.mjs`, `tests/browser/clarification.spec.js` and `tests/browser/vtt.spec.js`.
