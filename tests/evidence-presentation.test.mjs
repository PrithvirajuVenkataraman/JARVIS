import test from 'node:test';
import assert from 'node:assert/strict';
import { buildModelReleaseTable, wantsModelReleaseTable, renderClaimLedger, auditClaimUnits, requestedModelCompanies, modelReleaseSearchQueries, balanceModelReleaseSources } from '../api/_lib/evidence-presentation.js';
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
    const { buildComparisonSearchQueries } = await import('../api/_lib/research-retrieval.js');
    const { enforceHybridCitationPolicy } = await import('../api/_lib/factual-answer.js');
    const queries = buildComparisonSearchQueries('What are the latest AI models released by OpenAI, Google and Anthropic in 2026? Give a table with sources.');
    assert.equal(queries.length, 3);
    assert.match(queries[0], /^OpenAI /);
    assert.match(queries[1], /^Google /);
    assert.match(queries[2], /^Anthropic /);
    assert.ok(queries.every(q => !/table with sources/i.test(q)));

    const draft = '| Company | Summary |\n|---|---|\n| OpenAI & Anthropic | New models launched with stronger coding [1] |';
    const res = enforceHybridCitationPolicy(draft, {
        message: 'What are the latest AI models released by OpenAI, Google and Anthropic in 2026? Give a table with sources.',
        sources: [{ id: 1, title: 'Anthropic and OpenAI Launch New AI Models With Stronger Coding', date: '2026-12-20', url: 'https://example.com/a' }],
        now: Date.parse('2026-12-30T00:00:00Z')
    });
    assert.equal(res.ok, false);
    assert.match(res.text, /\| OpenAI \| No verified model found \|/);
    assert.match(res.text, /\| Google \| No verified model found \|/);
    assert.match(res.text, /\| Anthropic \| No verified model found \|/);
    assert.doesNotMatch(res.text, /New models launched with stronger coding/);
});

const explicitPrompt = 'What are the latest AI models released by OpenAI, Google and Anthropic in 2026? Give a table with sources!';
test('explicit company scope drives official searches, not just a combined search', () => {
    assert.deepEqual(requestedModelCompanies(explicitPrompt), ['OpenAI','Google','Anthropic']);
    assert.deepEqual(modelReleaseSearchQueries(explicitPrompt), [
        'OpenAI AI model releases announcements 2026 site:openai.com',
        'Google AI model releases announcements 2026 site:blog.google',
        'Anthropic AI model releases announcements 2026 site:anthropic.com'
    ]);
});
test('production regression: reject aggregates, other companies, sentences and misleading undated historical mentions', () => {
    const sources = [
        {id:1, url:'https://example.com/roundup', description:'Google released most models of the three companies. Anthropic and OpenAI released 15 each. Three models released in 2026 have already been retired: Kimi K2.5. Sharma alleged that Anthropic released Claude Opus 4 despite concerns among employees.'},
        {id:2, url:'https://openai.com/index/gpt-test/', date:'2026-12-20', description:'OpenAI released GPT-Example on December 20, 2026 for coding tasks.'},
        {id:3, url:'https://blog.google/technology/ai/test/', date:'2026-12-21', description:'Google released Gemini Example on December 21, 2026 for multimodal reasoning.'},
        {id:4, url:'https://example.com/meta', description:'Meta released Llama Example on December 29, 2026 for reasoning.'}
    ];
    const out = buildModelReleaseTable('', sources, {companies:requestedModelCompanies(explicitPrompt), yearScope:2026, now:Date.parse('2026-12-30')});
    assert.equal(out.count,2);
    assert.deepEqual(out.missingCompanies,['Anthropic']);
    assert.match(out.text,/\| OpenAI \| GPT-Example \| coding tasks \| December 20, 2026 \[2\]/);
    assert.match(out.text,/\| Google \| Gemini Example \| multimodal reasoning \| December 21, 2026 \[3\]/);
    assert.match(out.text,/\| Anthropic \| No verified model found \|/);
    assert.doesNotMatch(out.text,/most models|15 each|Kimi|Sharma|Claude Opus 4|Llama/);
});
test('ranked source budget reserves evidence for every requested company and prefers real official domains', () => {
    const sources = [
        {id:1,url:'https://example.com/openai',title:'OpenAI news'},
        {id:2,url:'https://example.com/openai2',title:'OpenAI news 2'},
        {id:3,url:'https://openai.com.tr/roundup',title:'OpenAI news 3'},
        {id:4,url:'https://openai.com/index/model',title:'Introducing GPT-Example'},
        {id:5,url:'https://blog.google/technology/ai/model',title:'Gemini Example'},
        {id:6,url:'https://www.anthropic.com/news/model',title:'Claude Example'},
        {id:7,url:'https://arxiv.org/abs/x',title:'Unrelated paper'}
    ];
    assert.deepEqual(balanceModelReleaseSources(explicitPrompt,sources,3).map(s=>s.id),[4,5,6]);
});
test('official announcement titles can establish a named model without pretending publication date is an exact release date', () => {
    const source={id:3,url:'https://openai.com/index/model',date:'2026-12-20',title:'Introducing GPT-Example'};
    const out=buildModelReleaseTable('',[source],{companies:['OpenAI'],yearScope:2026,now:Date.parse('2026-12-30')});
    assert.match(out.text,/\| OpenAI \| GPT-Example \| Not stated \| Announced; date not stated \[3\]/);
    assert.doesNotMatch(out.text,/2026-12-20/);
});
