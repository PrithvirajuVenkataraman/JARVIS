/**
 * Live real-time eval smoke (manual, NOT CI): runs eval cases against
 * the deployed JARVIS chat endpoint and reports correct place/time,
 * snippet-dump rate and latency. Usage:
 *   JARVIS_EVAL_LIMIT=14 npm run eval:realtime
 *   JARVIS_EVAL_URL=https://jarvisjr.vercel.app/api/chat-groq npm run eval:realtime
 */
import { readFileSync } from 'node:fs';
import { isSnippetDump, planRealtimeRequest, realtimeEvalMetrics } from '../api/_lib/realtime-engine.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/realtime-eval.json', import.meta.url), 'utf8'));
const limit = Math.max(1, Math.min(100, Number(process.env.JARVIS_EVAL_LIMIT) || 14));
// One case per domain first, then fill, so a smoke covers every domain.
const byDomain = new Map();
for (const testCase of fixture.cases) {
    if (!byDomain.has(testCase.domain)) byDomain.set(testCase.domain, []);
    byDomain.get(testCase.domain).push(testCase);
}
const cases = [];
for (let round = 0; cases.length < limit; round++) {
    for (const list of byDomain.values()) {
        if (list[round] && cases.length < limit) cases.push(list[round]);
    }
}
const url = process.env.JARVIS_EVAL_URL || 'https://jarvisjr.vercel.app/api/chat-groq';
const results = [];
for (const testCase of cases) {
    const started = Date.now();
    let answer = '';
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                message: testCase.query,
                timeZone: 'Asia/Kolkata',
                preferences: { webMode: 'on', isWebForced: true }
            }),
            signal: AbortSignal.timeout(90_000)
        });
        const data = await response.json().catch(() => ({}));
        answer = String(data.response || data.content || '');
    } catch (error) {
        answer = '';
        console.warn(testCase.id, error?.message || error);
    }
    const plan = planRealtimeRequest({
        source: 'llm_router',
        localCurrentRequest: {
            isLocalCurrentRequest: true, confidence: 1, domain: testCase.domain,
            subject: testCase.query, place: testCase.place, userArea: false, timeScope: testCase.timeScope
        }
    }, { placeLabel: testCase.place, hasCoords: true });
    const result = {
        id: testCase.id,
        domain: testCase.domain,
        placeOk: answer.toLowerCase().includes(testCase.place.toLowerCase()),
        timeOk: /\b(today|now|right now|latest|2026|dec|jan)\b/i.test(answer),
        snippetDump: isSnippetDump(answer, plan),
        latencyMs: Date.now() - started
    };
    results.push(result);
    console.log(result.id, result.domain, `place=${result.placeOk}`, `time=${result.timeOk}`,
        `dump=${result.snippetDump}`, `${result.latencyMs}ms`, answer.slice(0, 120).replace(/\s+/g, ' '));
}
console.log(JSON.stringify(realtimeEvalMetrics(cases, results), null, 2));
