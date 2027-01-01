/**
 * Broad live eval sample (manual, NOT CI): one or two queries per
 * behaviour class against the deployed endpoint, reported by class.
 * Usage: npm run eval:matrix
 *        JARVIS_EVAL_URL=https://jarvisjr.vercel.app/api/chat-groq npm run eval:matrix
 */
const url = process.env.JARVIS_EVAL_URL || 'https://jarvisjr.vercel.app/api/chat-groq';
const cases = [
    { cls: 'places-in-area', query: 'theaters in Chidambaram',
        check: a => !/restaurant|park/i.test(a.response) && !/ownership|management entities/i.test(a.response)
            && (a.places?.length || 0) >= 1 && a.places.every(p => ['cinema', 'theatre'].includes(p.kind)) },
    { cls: 'places-nearby', query: 'cinemas near Chidambaram',
        check: a => (a.places?.length || 0) >= 1 && a.places.every(p => ['cinema', 'theatre'].includes(p.kind)) },
    { cls: 'entities-news', query: 'Director VP - ARR combo news',
        check: a => !/Combo.*HR|LinkedIn|Director-level individual at Combo/i.test(a.response) },
    { cls: 'live-search-summary', query: 'Who wrote the lyrics for Magale song?',
        check: a => /Karthik Netha/i.test(a.response) && !/did not confirm|Coverage was limited/i.test(a.response) },
    { cls: 'local-weather', query: 'weather in Bengaluru today',
        check: a => /Bengaluru/i.test(a.response) && a.response.length > 40 },
    { cls: 'local-aqi', query: 'AQI in Bengaluru today',
        check: a => /Bengaluru/i.test(a.response) && a.response.length > 40 },
    { cls: 'local-news', query: 'latest news in Bengaluru today',
        check: a => a.response.length > 80 && !/please retry|AI services? (?:is )?not available/i.test(a.response) },
    { cls: 'notes', query: 'theatres in Chidambaram',
        check: a => !/Note: Live sources did not confirm/i.test(a.response) && (a.places?.length || 0) >= 1 },
    { cls: 'places-variants', query: 'which cinemas are there in Chidambaram?',
        check: a => (a.places?.length || 0) >= 1 && !/Note: Live sources did not confirm/i.test(a.response) },
    { cls: 'places-variants', query: 'how many theatres does Chidambaram have?',
        check: a => (a.places?.length || 0) >= 1 && !/Note: Live sources did not confirm/i.test(a.response) }
];
const byClass = {};
for (const testCase of cases) {
    const started = Date.now();
    let answer = {};
    let ok = false;
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                message: testCase.query, timeZone: 'Asia/Kolkata',
                preferences: { webMode: 'on', isWebForced: true }
            }),
            signal: AbortSignal.timeout(90_000)
        });
        answer = await response.json().catch(() => ({}));
        answer.response = String(answer.response || answer.content || '');
        ok = Boolean(testCase.check(answer));
    } catch (error) {
        answer = { response: String(error?.message || error) };
    }
    byClass[testCase.cls] ||= { pass: 0, fail: 0 };
    byClass[testCase.cls][ok ? 'pass' : 'fail']++;
    console.log(ok ? 'PASS' : 'FAIL', testCase.cls, `${Date.now() - started}ms`,
        answer.response.slice(0, 220).replace(/\s+/g, ' '));
}
console.log('eval-matrix live classes', JSON.stringify(byClass, null, 2));
if (Object.values(byClass).some(row => row.fail)) process.exitCode = 1;
