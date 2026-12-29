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
