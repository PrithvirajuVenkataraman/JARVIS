import test from 'node:test';
import assert from 'node:assert/strict';
import { buildModelReleaseTable, wantsModelReleaseTable, renderClaimLedger, auditClaimUnits } from '../api/_lib/evidence-presentation.js';
import { runVerifierDeciderLoop } from '../api/_lib/verifier-decider.js';
import { runSecondOpinionAudit } from '../api/_lib/second-opinion.js';

const scope = { now: Date.parse('2026-12-24T00:00:00Z'), yearScope: 2026, cutoff: Date.parse('2026-09-01'), freshIds: [3, 5, 8, 9, 10] };

test('model table applies only to explicit recent AI model table requests', () => {
    assert.equal(wantsModelReleaseTable('Latest AI models in 2026 as a table with citations'), true);
    assert.equal(wantsModelReleaseTable('Compare laptop prices in a table'), false);
    assert.equal(wantsModelReleaseTable('Explain how language models work in a table'), false);
});

test('extractive model table has semantic columns, complete focus, and event dates rather than publication dates', () => {
    const sources = [
        { id: 3, title: 'Release roundup', date: '2026-12-23', description: 'Acme released Zylith 3.1 on December 20, 2026 for coding tasks.' },
        { id: 5, title: 'Update', date: '2026-12-23', description: 'Harbor announced Aurora for multilingual reasoning.' },
        { id: 8, description: 'Oldco released Ancient on January 2, 2026 for coding.' },
        { id: 9, description: 'Futureco will release Zephyr in December 2026.' },
        { id: 12, description: 'Staleco released Stale on December 20, 2026.' }
    ];
    const out = buildModelReleaseTable('| Company | Model |\n|---|---|\n| Fake | Ghost [3] |', sources, scope);
    assert.equal(out.count, 2);
    assert.match(out.text, /^\| Company \| Model \| Focus \| Release \|/);
    assert.match(out.text, /\| Acme \| Zylith 3\.1 \| coding tasks \| December 20, 2026 \[3\] \|/);
    assert.match(out.text, /\| Harbor \| Aurora \| multilingual reasoning \| Announced; date not stated \[5\] \|/);
    assert.doesNotMatch(out.text, /Fake|Ghost|Ancient|Zephyr|Stale|December 23|2026-12-23/);
});
test('source table is extracted without inventing rows or confusing publication and event dates', () => {
    const source = { id: 3, text: '| Company | Model | Focus | Release date |\n|---|---|---|---|\n| Acme | Zylith | visual reasoning | Dec 20, 2026 |' };
    const out = buildModelReleaseTable('', [source], scope);
    assert.equal(out.count, 1);
    assert.match(out.text, /\| Acme \| Zylith \| visual reasoning \| Dec 20, 2026 \[3\] \|/);
    assert.equal(buildModelReleaseTable('', [{id:3, text:'A model is popular.'}], scope).count, 0);
});
test('conflicting release dates stay explicit and cited', () => {
    const out = buildModelReleaseTable('', [
        {id:3, title:'Acme released Zylith on December 20, 2026.'},
        {id:5, title:'Acme released Zylith on December 21, 2026.'}
    ], scope);
    assert.equal(out.count, 1);
    assert.match(out.text, /Conflicting dates \[3\] \[5\]/);
});

test('release table rejects generic count subjects, clause fragments, and retired notices while keeping real releases', () => {
    const out = buildModelReleaseTable('', [
        { id: 3, description: 'Three models released in 2026 have already been retired: Kimi K2.5.' },
        { id: 5, description: 'Several automakers unveiled in Europe a plan to delay launches.' },
        { id: 8, description: 'Two startups launched that could change oncology testing.' },
        { id: 9, description: 'Acme released On-Device Core 2 on December 18, 2026 for edge inference.' },
        { id: 10, description: 'Globex announced Horizon X5 for clinical diagnostics.' },
        { id: 3, description: 'Anthropic and OpenAI released 15 each in 2026.' },
        { id: 5, description: 'available OpenAI released GPT-5.6 Luna on December 19, 2026 for coding.' },
        { id: 8, description: 'It had the fewest launched models among the three companies in 2026.' },
        { id: 9, description: 'The number of released nearly doubled in 2026.' },
        { id: 10, description: 'DeepSeek announced peak/off-peak pricing (13 August) for API usage.' }
    ], scope);
    assert.equal(out.count, 3);
    assert.match(out.text, /\| Acme \| On-Device Core 2 \| edge inference \| December 18, 2026 \[9\] \|/);
    assert.match(out.text, /\| Globex \| Horizon X5 \| clinical diagnostics \| Announced; date not stated \[10\] \|/);
    assert.match(out.text, /\| OpenAI \| GPT-5\.6 Luna \| coding \| December 19, 2026 \[5\] \|/);
    assert.doesNotMatch(out.text, /Three models|already been retired|Kimi K2\.5|Several automakers|Two startups|15 each|available OpenAI|It had the fewest|The number of|nearly doubled|peak\/off-peak pricing/i);
});
test('verifier preserves the canonical decision rather than leaking its draft', async () => {
    const out = await runVerifierDeciderLoop({text:'Unformatted draft', decide:() => ({ok:true,text:'Canonical table'})});
    assert.equal(out.text, 'Canonical table');
});

test('ledger preserves every claim, checks exact source IDs and quotes, and does not invent corrections', () => {
    const answer = 'The tower is 450 metres tall. The building opened in 2001. Its owner is unknown.';
    const claims = auditClaimUnits(answer);
    assert.equal(claims.claims.length, 3);
    const sources = [{id:7, description:'The tower is 330 metres tall. The building opened in 2001.'}];
    const raw = JSON.stringify({claims:[
        {claimId:1,status:'conflicting',evidence:[{sourceId:7,quote:'The tower is 330 metres tall.'}]},
        {claimId:2,status:'supported',evidence:[{sourceId:7,quote:'The building opened in 2001.'}]},
        {claimId:3,status:'supported',evidence:[{sourceId:99,quote:'Its owner is unknown.'}]}
    ]});
    const out = renderClaimLedger(raw, answer, sources);
    assert.equal(out.verdict, 'disagree');
    assert.match(out.text, /\| Claim \| Verdict \| Evidence \|/);
    assert.match(out.text, /\| The tower is 450 metres tall\. \| Conflicting \| “The tower is 330 metres tall\.” \[7\]/);
    assert.match(out.text, /\| The building opened in 2001\. \| Supported \|/);
    assert.match(out.text, /\| Its owner is unknown\. \| Unsupported \|/);
    assert.doesNotMatch(out.text, /\[99\]/);
    assert.match(out.text, /\*\*Corrected version\*\*/);
    assert.match(out.text, /The evidence instead states: “The tower is 330 metres tall\.” \[7\]/);
});
test('audit model cannot fabricate or swap a quote, and omitted claims remain unsupported', async () => {
    const answer = 'The tower is 450 metres tall. The building opened in 2001. The project cost 90 million.';
    const sources = [{id:5,description:'The tower is 330 metres tall. The building opened in 2001.'}];
    const result = await runSecondOpinionAudit({
        answer, sources, evidenceLedger:true, groqApiKeys:['fixture'],
        fetchImpl: async () => Response.json({choices:[{message:{content:JSON.stringify({claims:[
            {claimId:1,status:'supported',evidence:[{sourceId:5,quote:'The tower is 330 metres tall.'}]},
            {claimId:2,status:'supported',evidence:[{sourceId:5,quote:'The building opened in 2001.'}]}
        ]})}}]})
    });
    assert.equal(result.ok, true);
    assert.match(result.response, /\| The tower is 450 metres tall\. \| Unsupported \|/);
    assert.match(result.response, /\| The building opened in 2001\. \| Supported \|/);
    assert.match(result.response, /\| The project cost 90 million\. \| Unsupported \|/);
});
test('unavailable audit provider returns explicit inconclusive ledger', async () => {
    const result = await runSecondOpinionAudit({answer:'A claim to check.',evidenceLedger:true});
    assert.equal(result.auditStatus,'unavailable');
    assert.match(result.response, /\*\*Verdict:\*\* Inconclusive/);
    assert.match(result.response, /\| A claim to check\. \| Unsupported \|/);
});

test('multi-entity release queries fan out per company and preserve grounded cited drafts', async () => {
    const { buildComparisonSearchQueries, extractMultiEntityListEntities } = await import('../api/_lib/research-retrieval.js');
    const { enforceHybridCitationPolicy } = await import('../api/_lib/factual-answer.js');
    const queries = buildComparisonSearchQueries('What are the latest AI models released by OpenAI, Google and Anthropic in 2026? Give a table with sources.');
    assert.equal(queries.length, 3);
    assert.match(queries[0], /^OpenAI /);
    assert.match(queries[1], /^Google /);
    assert.match(queries[2], /^Anthropic /);
    assert.ok(queries.every(q => !/table with sources/i.test(q)));

    // Minimal router-down fallback handles 3+ comma-separated lists across domains, conjunctions, and casing.
    assert.deepEqual(extractMultiEntityListEntities('What are the latest EVs released by Tesla, BYD and Rivian in 2026? Give a table with sources.'), ['Tesla', 'BYD', 'Rivian']);
    assert.deepEqual(extractMultiEntityListEntities('Latest flagship phones from Apple, Samsung or Google in 2026'), ['Apple', 'Samsung', 'Google']);
    assert.deepEqual(extractMultiEntityListEntities('Latest announcements by NASA, ISRO & SpaceX in 2026'), ['NASA', 'ISRO', 'SpaceX']);
    assert.deepEqual(extractMultiEntityListEntities('latest bikes by yamaha, honda and suzuki in 2026'), ['yamaha', 'honda', 'suzuki']);
    const sonyQueries = buildComparisonSearchQueries('What did Sony, Nintendo, and Microsoft announce in 2026? Give a bullet list with citations.');
    assert.deepEqual(sonyQueries, ['Sony announce in 2026', 'Nintendo announce in 2026', 'Microsoft announce in 2026']);

    // Router-first contract: structured router entities drive relevance for bare 2-item pairs,
    // unseen verbs, lowercase queries, non-English phrasing, AND single compound brand names.
    const { matchesProtectedEntities } = await import('../api/_lib/research-evidence.js');
    const { buildRouterSystemPrompt } = await import('../api/_lib/llm-router.js');
    assert.match(buildRouterSystemPrompt(), /Multi-entity fan-out/);
    assert.equal(matchesProtectedEntities(
        'what did openai and anthropic tease in 2026?',
        'OpenAI teased a new reasoning model for developers.',
        'openai.com',
        { entities: [{ name: 'OpenAI', type: 'company' }, { name: 'Anthropic', type: 'company' }] }
    ), true);
    assert.equal(matchesProtectedEntities(
        'what did openai and anthropic tease in 2026?',
        'Anthropic previewed updated safety evaluations.',
        'anthropic.com',
        { entities: [{ name: 'OpenAI', type: 'company' }, { name: 'Anthropic', type: 'company' }] }
    ), true);
    assert.equal(matchesProtectedEntities(
        'what did openai and anthropic tease in 2026?',
        'Weather forecast for London tomorrow.',
        'bbc.com',
        { entities: [{ name: 'OpenAI', type: 'company' }, { name: 'Anthropic', type: 'company' }] }
    ), false);
    assert.equal(matchesProtectedEntities(
        'Johnson and Johnson earnings',
        'Johnson reported unrelated actor news.',
        'example.com',
        { entities: [{ name: 'Johnson and Johnson', type: 'company' }] }
    ), false);
    assert.equal(matchesProtectedEntities(
        'Johnson and Johnson earnings',
        'Johnson and Johnson reported Q4 earnings.',
        'jnj.com',
        { entities: [{ name: 'Johnson and Johnson', type: 'company' }] }
    ), true);

    // Router-down fallback leaves 2-item names and idioms untouched (zero brittle verb/idiom lists).
    for (const pairOrIdiom of [
        'What is Johnson and Johnson stock price today?',
        'Explain Research and Development tax credit in the US',
        'What is the story of Tom and Jerry?',
        'Salt and Pepper health benefits',
        'Supply and Demand curve explanation',
        'Procter and Gamble quarterly earnings'
    ]) {
        assert.deepEqual(extractMultiEntityListEntities(pairOrIdiom), [], `Fallback should not split: ${pairOrIdiom}`);
    }

    const draft = '| Company | Summary |\n|---|---|\n| OpenAI & Anthropic | New models launched with stronger coding [1] |';
    const res = enforceHybridCitationPolicy(draft, {
        message: 'What are the latest AI models released by OpenAI, Google and Anthropic in 2026? Give a table with sources.',
        sources: [{ id: 1, title: 'Anthropic and OpenAI Launch New AI Models With Stronger Coding', date: '2026-12-20', url: 'https://example.com/a' }],
        now: Date.parse('2026-12-30T00:00:00Z')
    });
    assert.equal(res.ok, true);
    assert.match(res.text, /New models launched with stronger coding \[1\]/);
    assert.doesNotMatch(res.text, /I could not verify a model release/);

    // Explicit refusals that cite a source without tabular content must still be rejected as ungrounded.
    const refusalRes = enforceHybridCitationPolicy('Based on the provided sources [1], there is no information about releases.', {
        message: 'What are the latest AI models released by OpenAI, Google and Anthropic in 2026? Give a table with sources.',
        sources: [{ id: 1, title: 'Unrelated post', date: '2026-12-20', url: 'https://example.com/b' }],
        now: Date.parse('2026-12-30T00:00:00Z')
    });
    assert.equal(refusalRes.ok, false);
});

test('model table keeps newest per company only', () => {
    const out = buildModelReleaseTable('', [
        { id: 3, description: 'Acme released NewOne on December 20, 2026 for coding.' },
        { id: 5, description: 'Acme released OldOne on September 20, 2026 for coding.' },
        { id: 8, description: 'Acme announced UndatedOne for coding.' },
        { id: 9, description: 'Globex released Solo on October 20, 2026 for vision.' }
    ], scope);
    assert.equal(out.count, 2);
    assert.match(out.text, /NewOne/);
    assert.doesNotMatch(out.text, /OldOne|UndatedOne/);
});
