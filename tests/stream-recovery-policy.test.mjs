import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldRecoverEmptyStream, streamRecoveryTimeout } from '../app/response-completion.js';

test('recover an empty stream once for network or transient transport errors', () => {
    for (const error of [{code:'incomplete_response'}, {code:'empty_response'}, {code:'stream_error'},
        {name:'TypeError'}, {status:502}, {status:504}, {code:'service_unavailable', status:503}, {code:'timeout'}]) {
        assert.equal(shouldRecoverEmptyStream(error), true, JSON.stringify(error));
    }
});

test('do not retry user cancellation, server policy, provider quota or credential errors', () => {
    for (const error of [{code:'rate_limited'}, {code:'quota_exhausted'}, {status:429}, {status:401},
        {code:'missing_credentials'}, {code:'dlp_violation'},
        {code:'safety'}, {code:'request_too_large'}, {name:'AbortError'}]) {
        assert.equal(shouldRecoverEmptyStream(error), false, JSON.stringify(error));
    }
    assert.equal(shouldRecoverEmptyStream({code:'stream_error'}, AbortSignal.abort()), false);
});

test('recovery is bounded by the original turn budget and has time for generation', () => {
    assert.equal(streamRecoveryTimeout({webMode:'off'}), 30000);
    assert.equal(streamRecoveryTimeout({webMode:'force'}), 55000);
    assert.equal(streamRecoveryTimeout({webMode:'off', forceReasoning:true}), 55000);
    assert.equal(streamRecoveryTimeout({webMode:'auto'}, 90000), 25000);
    assert.equal(streamRecoveryTimeout({webMode:'auto'}, 112000), 0);
    assert.equal(streamRecoveryTimeout({webMode:'off'}, 1000, 8000), 7000);
});

import { isRetryableTerminalPayload, isUsableRecoveryPayload } from '../app/response-completion.js';

test('service_error stream failures are recoverable, quota and policy are not', () => {
    assert.equal(shouldRecoverEmptyStream({ code: 'service_error' }), true);
    assert.equal(shouldRecoverEmptyStream({ code: 'provider_error' }), true);
    assert.equal(shouldRecoverEmptyStream({ code: 'rate_limited', status: 429 }), false);
});

test('only structured retryable transient payloads earn one automatic recovery', () => {
    assert.equal(isRetryableTerminalPayload({ answerStatus: 'unavailable', retryable: true,
        response: 'I found 3 sources, but the answer service is temporarily unavailable. Please retry in a moment.',
        sources: [{ id: 1 }] }), true);
    assert.equal(isRetryableTerminalPayload({ answerStatus: 'unavailable', provenance: 'synthesis_fallback', retryable: true,
        response: 'Please try again in a moment.' }), true);
    assert.equal(isRetryableTerminalPayload({ intent: 'service_error', code: 'service_error', retryable: true,
        answerStatus: 'unavailable',
        response: 'The AI service hit a recoverable server error. Please try again in a moment.' }), true);
    // Honest evidence / wording alone never earns a second generation.
    for (const payload of [
        { answerStatus: 'unavailable', provenance: 'synthesis_fallback', response: 'Please try again in a moment.' },
        { answerStatus: 'unavailable', provenance: 'no_sources', response: 'No qualifying sources answered this.' },
        { answerStatus: 'unavailable', response: 'I could not verify this from the available evidence.' },
        { intent: 'service_error', code: 'service_error', response: 'Please try again in a moment.' },
        { completionStatus: 'unavailable', response: 'The AI service is temporarily unavailable. Please retry shortly.' },
        { answerStatus: 'unavailable', retryable: true, provenance: 'no_sources', response: 'No sources.' },
        { answerStatus: 'complete', retryable: true, response: 'Done.' }
    ]) assert.equal(isRetryableTerminalPayload(payload), false, JSON.stringify(payload));
});

test('quota, policy, clarification, location and web-off payloads stay terminal', () => {
    for (const payload of [
        { answerStatus: 'unavailable', code: 'quota_exhausted', response: 'Please try again after it resets.' },
        { answerStatus: 'unavailable', code: 'rate_limited', response: 'Please try again shortly.' },
        { answerStatus: 'unavailable', retryable: false, provider: 'evidence_policy', provenance: 'no_sources',
            response: 'Enable Web search or attach a reliable source.' },
        { answerStatus: 'clarification', clarification: { id: 'c1' }, response: 'Which one?' },
        { answerStatus: 'unavailable', needsLocation: true, response: 'Where are you?' },
        { answerStatus: 'partial', response: 'A sourced partial answer. [1]', sources: [{ id: 1 }] },
        { answerStatus: 'complete', response: 'A complete sourced answer. [1]', sources: [{ id: 1 }] },
        { guardrailBlocked: true, response: 'Blocked.' }
    ]) assert.equal(isRetryableTerminalPayload(payload), false, JSON.stringify(payload));
    assert.equal(isRetryableTerminalPayload({ answerStatus: 'unavailable', retryable: true }, AbortSignal.abort()), false);
});

test('a second please-retry payload is never a usable recovery', () => {
    assert.equal(isUsableRecoveryPayload({ answerStatus: 'unavailable', retryable: true,
        response: 'Please try again in a moment.' }), false);
    assert.equal(isUsableRecoveryPayload({ intent: 'service_error',
        response: 'The AI service hit a recoverable server error. Please try again in a moment.' }), false);
    assert.equal(isUsableRecoveryPayload({ code: 'quota_exhausted', response: 'Please try again after it resets.' }), false);
    assert.equal(isUsableRecoveryPayload({ answerStatus: 'partial', response: 'Recovered sourced answer. [1]',
        sources: [{ id: 1 }] }), true);
    assert.equal(isUsableRecoveryPayload({ answerStatus: 'partial', response: 'Recovered sourced answer. [1]' },
        { requireComplete: true }), false);
    // Statusless recovery is rejected; explicit status is required.
    assert.equal(isUsableRecoveryPayload({ response: 'Recovered complete answer.' }, { requireComplete: true }), false);
    assert.equal(isUsableRecoveryPayload({ response: 'Recovered complete answer.' }), false);
    assert.equal(isUsableRecoveryPayload({ response: 'Recovered complete answer.', completionStatus: 'complete' },
        { requireComplete: true }), true);
    assert.equal(isUsableRecoveryPayload({ response: 'Recovered answer.', answerStatus: 'complete' },
        { requireComplete: true }), true);
    assert.equal(isUsableRecoveryPayload({ response: '   ' }), false);
});
