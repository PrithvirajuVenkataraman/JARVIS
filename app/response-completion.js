const LIMIT = ['length', 'max_tokens', 'max_output_tokens', 'max_completion_tokens'];
const SAFETY = ['safety', 'content_filter', 'recitation', 'blocklist', 'prohibited_content', 'spii', 'image_safety',
    'image_prohibited_content', 'image_recitation', 'model_armor'];

export function classifyCompletion({ finishReason = '', failure = '', terminal = false, requireTerminal = true } = {}) {
    const reason = String(finishReason).toLowerCase();
    if (SAFETY.includes(reason) || failure === 'safety') return 'safety';
    if (LIMIT.includes(reason)) return 'output_limit';
    if (failure === 'cancelled' || failure === 'aborted') return 'cancelled';
    if (failure === 'timeout' || failure === 'deadline_exceeded') return 'timeout';
    if (['service_unavailable', 'missing_credentials', 'quota_exhausted', 'context_exceeded', 'unavailable'].includes(failure)) return 'unavailable';
    if (failure === 'rate_limited') return 'rate_limited';
    if (failure) return 'interrupted';
    if (reason === 'stop' || (!reason && (terminal || !requireTerminal))) return 'complete';
    return 'interrupted';
}

export const COMPLETION_NOTICES = Object.freeze({
    output_limit: 'This answer reached its output limit. Ask to continue in a new reply or use Regenerate.',
    interrupted: 'The connection ended before the answer was complete. Use Regenerate to retry.',
    timeout: 'The request timed out before the answer was complete. Use Regenerate to retry.',
    unavailable: 'An answer was unavailable. Use Regenerate to retry.',
    rate_limited: 'The service is at its request limit. Try again shortly.',
    partial: 'Some requested details could not be verified.',
    safety: 'The provider stopped this response for safety.',
    cancelled: 'You stopped this response.'
});

export function publicCompletion(payload) {
    if (payload?.guardrailBlocked || payload?.completionStatus === 'safety') return 'safety';
    // A structured dead end outranks a generic transport completion:
    // auto-escalation can finish the stream ('complete') while the
    // answer itself is unavailable, and that must never render or
    // record as a complete answer.
    if (payload?.provenance === 'labeled_model_fallback') return 'partial';
    if (payload?.answerStatus === 'unavailable' || payload?.completionStatus === 'unavailable') return 'unavailable';
    if (payload?.answerStatus === 'partial') return 'partial';
    if (Object.hasOwn(COMPLETION_NOTICES, payload?.completionStatus)) return payload.completionStatus;
    if (payload?.truncated) {
        const status = classifyCompletion({ finishReason: payload.finishReason });
        return status === 'complete' ? 'interrupted' : status;
    }
    return classifyCompletion({ finishReason: payload?.finishReason, requireTerminal: false });
}



// Retry only an eligible transport error. Explicit provider
// limits, policy errors and user cancellation must remain terminal.
export function shouldRecoverEmptyStream(error, signal) {
    if (signal?.aborted) return false;
    const code = String(error?.code || '').toLowerCase();
    const status = Number(error?.status) || 0;
    if (status >= 400 && status < 500) return false;
    if (['missing_credentials', 'quota_exhausted', 'rate_limited', 'context_exceeded',
        'dlp_violation', 'safety', 'request_aborted', 'aborted',
        'cancelled', 'request_too_large'].includes(code)) return false;
    if (['incomplete_response', 'empty_response', 'stream_error', 'network_error',
        'invalid_response', 'service_unavailable', 'service_error', 'provider_error',
        'timeout', 'request_timeout'].includes(code)) return true;
    if ([500, 502, 503, 504].includes(status)) return true;
    return ['TypeError', 'NetworkError', 'TimeoutError'].includes(error?.name);
}

export function streamRecoveryTimeout(payload, elapsedMs = 0, totalMs = 115000) {
    const complex = payload?.webMode !== 'off' || payload?.forceReasoning ||
        payload?.tier === 'deep' || Boolean(payload?.grounding || payload?.images?.length);
    const remaining = Math.max(0, totalMs - Math.max(0, elapsedMs));
    const timeout = Math.min(complex ? 55000 : 30000, remaining);
    return timeout >= 5000 ? timeout : 0;
}

const TERMINAL_NO_RETRY_CODES = ['missing_credentials', 'quota_exhausted', 'rate_limited',
    'context_exceeded', 'dlp_violation', 'safety', 'request_aborted', 'aborted',
    'cancelled', 'request_too_large', 'invalid_clarification'];

// A completed HTTP/SSE payload can still be a dead end: live search
// returns answerStatus 'unavailable' (or a success:true service_error)
// with "please retry" text instead of throwing. That structured state
// — not the wording — is what earns one automatic recovery attempt
// before the user is ever asked to retry. Quota, policy, credential,
// clarification and location-gate payloads stay terminal and honest.
export function isRetryableTerminalPayload(payload, signal) {
    if (!payload || typeof payload !== 'object' || signal?.aborted) return false;
    if (payload.guardrailBlocked || payload.clarification || payload.needsLocation
        || payload.needsDeviceLocation) return false;
    const code = String(payload.code || payload.error?.code || payload.failureCode || '').toLowerCase();
    const intent = String(payload.intent || '').toLowerCase();
    if (TERMINAL_NO_RETRY_CODES.includes(code) || TERMINAL_NO_RETRY_CODES.includes(intent)) return false;
    // Single owner, structured signal only: the server marks a
    // transient dead end retryable:true. Honest evidence outcomes
    // (no qualifying sources, insufficient coverage) and wording like
    // "please retry" never earn an automatic second generation.
    if (payload.retryable !== true) return false;
    const deliberateProvenance = ['evidence_policy', 'labeled_model_fallback', 'model_knowledge_fallback', 'clarification', 'no_sources']
        .includes(String(payload.provenance || '').toLowerCase())
        || String(payload.provider || '').toLowerCase() === 'evidence_policy';
    if (deliberateProvenance) return false;
    const answerStatus = String(payload.answerStatus || '').toLowerCase();
    const completion = String(payload.completionStatus || '').toLowerCase();
    return answerStatus === 'unavailable'
        || ['unavailable', 'interrupted', 'timeout'].includes(completion)
        || ['service_error', 'service_unavailable', 'provider_error', 'timeout', 'research_unavailable'].includes(code);
}

// A recovery response only counts if it is a real answer. A second
// "please retry" / unavailable payload must never replace the first
// terminal answer (or a preserved partial) as if it had succeeded.
export function isUsableRecoveryPayload(payload, { requireComplete = false } = {}) {
    if (!payload || typeof payload !== 'object') return false;
    const text = String(payload.response || payload.content || payload.text || '').trim();
    if (!text) return false;
    if (isRetryableTerminalPayload(payload)) return false;
    const code = String(payload.code || payload.error?.code || '').toLowerCase();
    if (TERMINAL_NO_RETRY_CODES.includes(code)) return false;
    const answerStatus = String(payload.answerStatus || '').toLowerCase();
    if (answerStatus === 'unavailable') return false;
    // Statusless recovery is rejected: a bare text payload (deploy
    // skew, truncated proxy JSON) is not proof of a finished answer.
    const explicitStatus = ['complete', 'partial'].includes(answerStatus)
        ? answerStatus
        : ['complete', 'partial'].includes(String(payload.completionStatus || '').toLowerCase())
            ? String(payload.completionStatus).toLowerCase() : '';
    if (!explicitStatus) return false;
    if (requireComplete) return explicitStatus === 'complete' && answerStatus !== 'partial';
    return true;
}
