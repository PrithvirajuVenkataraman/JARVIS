# Offline work identification and attribution

The investigation covered normal model-only chat in English, Tamil, and Tanglish. The same fragment can resemble several works. Recognizing words, a theme, or a chorus gives the model a lead. Identifying an exact edition, title, author, speaker, performer, or lyricist requires a separate judgment.

## Findings

- The general answer prompt treated work recognition and credit as one free-form answer. A model could recognize a line and then supply a title or name from a different work. The existing text parser and stream accepted that draft without checking whether the title or credit was supported.
- Context selection and spelling recovery could carry a previous assistant guess or a corrected phrase into the answer prompt. A guess from an earlier assistant turn is weak evidence for attribution. Misspelled words can still be useful clues when their original form is retained.
- Groq's silent entity enrichment and a shared person profile shortcut could fetch online evidence even when the request selected Web Search off. Gemini's separate grounding path already checked the web mode. This difference made the two normal paths unsuitable for a clean offline comparison before the change.

## Response behavior

Normal chat uses a shared structured prompt for eligible identification and credit questions. It passes the question and relevant user clues as supplied. A fragment-based candidate needs four consecutive words from one fragment or two distinct quoted spans with at least two words each. Both routes require at least three meaningful distinct words. The response presents the title as a possible match. If the clue is weak, the candidate is malformed, or the generation stops early, JARVIS asks for clarification. A title supplied explicitly can receive a credit from model knowledge if the response uses the requested role. JARVIS presents the credit as recollection and marks it unverified. See the [expanded evaluation](accuracy-reliability-evaluation.md) for the comparison.

The server validates the draft before publishing it. Each completed draft uses one existing answer call with a completion ceiling of 640 tokens. The existing provider fallback handles failures. An eligible question with Web Search off takes this path before normal chat enrichment. Forced web search, Converse, attachments, explicit reasoning, and unrelated chat retain their existing response paths.

## Controlled comparison

Run `npm run test:response-quality` to repeat the HTTP handler checks. Eleven inputs run in both streaming and JSON modes through each provider's existing adapter. The tests include a Tamil verse, a misspelled fragment in Tanglish, an English play, ambiguous lines, an incorrect credit role, a misleading previous assistant answer, a shorter title embedded in another title, and malformed or cut-off output.

| Provider adapter | Model selected in fixtures | Request variants | Outbound calls per successful variant |
| --- | --- | ---: | ---: |
| Groq | `openai/gpt-oss-120b` | 22 | 1 |
| Gemini | `gemini-2.5-flash` | 22 | 1 |

The test intercepts all outbound requests. It checks that each adapter reaches the selected provider without MCP, search, or tool calls, applies the same attribution rules, and publishes only the validated response. A separate case exercises fallback after a provider rejects authentication. These checks use controlled provider responses. Live recognition rates, comparative accuracy, and latency remain unmeasured because the workspace has no configured provider keys with verified free quota.
