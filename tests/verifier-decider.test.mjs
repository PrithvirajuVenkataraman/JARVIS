import test from 'node:test';
import assert from 'node:assert/strict';
import { enforceHybridCitationPolicy } from '../api/_lib/factual-answer.js';
import { runVerifierDeciderLoop } from '../api/_lib/verifier-decider.js';

const sources = [{ id: 1, title: 'Acme report', snippet: 'Acme Corp raised 50 million in 2026.' }];
const decide = (text, opts) => enforceHybridCitationPolicy(text, opts);

test('decider drops unsupported claim, keeps verified, no blanket disclaimer', () => {
    const out = decide('Acme Corp raised 50 million [1]. Zylith Labs raised 99 million [1].', { message: 'Acme funding', sources });
    assert.match(out.text, /Acme Corp raised 50 million/);
    assert.doesNotMatch(out.text, /Zylith/);
    assert.doesNotMatch(out.text, /Not fully verified/);
    assert.match(out.text, /omitted/);
});

test('loop repairs unsupported draft via verifier', async () => {
    const out = await runVerifierDeciderLoop({
        text: 'Zylith Labs raised 99 million [1].', message: 'Acme funding', sources, decide,
        verifyAndRepair: async () => ({
            claims: [{ claim: 'Zylith Labs raised 99 million', status: 'unsupported', passage: '' }],
            correctedResponse: 'Acme Corp raised 50 million [1].'
        })
    });
    assert.equal(out.ok, true);
    assert.equal(out.repaired, true);
    assert.match(out.text, /50 million/);
});

test('loop re-searches then repairs with new sources', async () => {
    let calls = 0;
    const out = await runVerifierDeciderLoop({
        text: 'Beta LLC raised 20 million [1].', message: 'Beta funding', sources, decide,
        verifyAndRepair: async ({ sources: srcs }) => {
            calls += 1;
            return calls < 2 ? { claims: [], correctedResponse: '' }
                : { claims: [{ claim: 'Beta LLC raised 20 million', status: 'supported', passage: 'Beta LLC raised 20 million' }],
                    correctedResponse: `Beta LLC raised 20 million [${srcs.length}].` };
        },
        research: async () => [{ title: 'Beta report', snippet: 'Beta LLC raised 20 million in 2026.' }]
    });
    assert.equal(out.researched, true);
    assert.equal(out.ok, true);
});

test('verifier failure falls back to narrow decider note', async () => {
    const out = await runVerifierDeciderLoop({
        text: 'Zylith Labs raised 99 million [1].', message: 'Acme funding', sources, decide,
        verifyAndRepair: async () => { throw new Error('down'); }
    });
    assert.equal(out.ok, false);
    assert.match(out.text, /couldn't verify|qualifying sources themselves report/);
    assert.doesNotMatch(out.text, /Not fully verified/);
});
