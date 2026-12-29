import test from 'node:test';
import assert from 'node:assert/strict';
import {
    resolveOpposingProvider,
    buildSecondOpinionPrompt,
    runSecondOpinionAudit
} from '../api/_lib/second-opinion.js';

test('resolveOpposingProvider picks competing provider when both keys exist', () => {
    assert.deepEqual(
        resolveOpposingProvider('gemini', { hasGroq: true, hasGemini: true }),
        { primaryProvider: 'gemini', auditorProvider: 'groq', sameProviderFallback: false }
    );
    assert.deepEqual(
        resolveOpposingProvider('openai/gpt-oss-120b', { hasGroq: true, hasGemini: true }),
        { primaryProvider: 'groq', auditorProvider: 'gemini', sameProviderFallback: false }
    );
    assert.deepEqual(
        resolveOpposingProvider('gemini', { hasGroq: false, hasGemini: true }),
        { primaryProvider: 'gemini', auditorProvider: 'gemini', sameProviderFallback: true }
    );
    assert.deepEqual(
        resolveOpposingProvider('groq', { hasGroq: false, hasGemini: false }),
        { primaryProvider: 'groq', auditorProvider: '', sameProviderFallback: false }
    );
});

test('runSecondOpinionAudit routes to competing provider, strips em dashes, and parses verdict', async () => {
    const calls = [];
    const fakeFetch = async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(init.body) });
        if (String(url).includes('api.groq.com')) {
            return Response.json({
                choices: [{
                    message: {
                        content: '**Verdict:** Minor differences\n**Agreements:**\n- Formula is right — good setup.\n**Differences or issues:**\n- Missing negative root.'
                    }
                }]
            });
        }
        throw new Error(`Unexpected call: ${url}`);
    };

    const res = await runSecondOpinionAudit({
        question: 'Solve x^2 = 9',
        answer: 'x = 3',
        primaryProvider: 'gemini',
        groqApiKeys: ['test-groq'],
        geminiApiKey: 'test-gemini',
        fetchImpl: fakeFetch
    });

    assert.equal(res.ok, true);
    assert.equal(res.primaryProvider, 'gemini');
    assert.equal(res.auditorProvider, 'groq');
    assert.equal(res.sameProviderFallback, false);
    assert.equal(res.verdict, 'minor_differences');
    assert.equal(res.response.includes('\u2014'), false);
    assert.match(res.response, /Independent second opinion by Groq/);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /api\.groq\.com/);
});

test('runSecondOpinionAudit falls back to alternate provider when opposing provider fails', async () => {
    const fakeFetch = async (url) => {
        if (String(url).includes('generativelanguage.googleapis.com')) {
            return Response.json({ error: { message: 'busy' } }, { status: 503 });
        }
        return Response.json({
            choices: [{
                message: { content: '**Verdict:** Agree\n**Agreements:**\n- Accurate.\n**Differences or issues:**\n- None found.' }
            }]
        });
    };

    const res = await runSecondOpinionAudit({
        question: 'Capital of France?',
        answer: 'Paris',
        primaryProvider: 'groq',
        groqApiKeys: ['test-groq'],
        geminiApiKey: 'test-gemini',
        fetchImpl: fakeFetch
    });

    assert.equal(res.ok, true);
    assert.equal(res.auditorProvider, 'groq');
    assert.equal(res.sameProviderFallback, true);
    assert.equal(res.verdict, 'agree');
    assert.match(res.response, /same provider fallback/);
});

test('buildSecondOpinionPrompt includes question, answer, and no-em-dash instruction', () => {
    const prompt = buildSecondOpinionPrompt({ question: '2+2?', answer: '5', primaryProvider: 'gemini' });
    assert.match(prompt, /2\+2\?/);
    assert.match(prompt, /Answer to audit:\n5\n/);
    assert.match(prompt, /Do NOT use em dashes/);
});

test('buildSecondOpinionPrompt demands evidence ledger and corrected version', () => {
    const prompt = buildSecondOpinionPrompt({ question: 'When?', answer: 'It launched in 1999.', primaryProvider: 'gemini', sources: [{ title: 'Record', description: 'It launched in 2001.', url: 'https://example.com/a' }] });
    assert.match(prompt, /Evidence ledger/);
    assert.match(prompt, /Supported\/Unsupported\/Conflicting/);
    assert.match(prompt, /Corrected version/);
    assert.match(prompt, /It launched in 2001/);
    const bare = buildSecondOpinionPrompt({ answer: 'It launched in 1999.' });
    assert.match(bare, /evidence: unavailable/);
});

test('buildSecondOpinionPrompt marks different values conflicting and corrects with replacement', () => {
    const prompt = buildSecondOpinionPrompt({ answer: 'It is 450 metres tall.', sources: [{ title: 'Record', description: 'It is 330 metres tall.', url: 'https://example.com/a' }] });
    assert.match(prompt, /different value, date, name or fact/);
    assert.match(prompt, /corrected value with its citation/);
    assert.match(prompt, /citation format \[n\] only/);
});
