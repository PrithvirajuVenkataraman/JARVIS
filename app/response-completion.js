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
    if (Object.hasOwn(COMPLETION_NOTICES, payload?.completionStatus)) return payload.completionStatus;
    if (payload?.guardrailBlocked) return 'safety';
    if (payload?.provenance === 'labeled_model_fallback') return 'partial';
    if (['partial', 'unavailable'].includes(payload?.answerStatus)) return payload.answerStatus;
    if (payload?.truncated) {
        const status = classifyCompletion({ finishReason: payload.finishReason });
        return status === 'complete' ? 'interrupted' : status;
    }
    return classifyCompletion({ finishReason: payload?.finishReason, requireTerminal: false });
}



// Retry only a failed transport that produced no answer. Explicit provider
// limits, policy errors and user cancellation must remain terminal.
export function shouldRecoverEmptyStream(error, signal) {
    if (signal?.aborted) return false;
    const code = String(error?.code || '').toLowerCase();
    const status = Number(error?.status) || 0;
    if (status >= 400 && status < 500) return false;
    if (['missing_credentials', 'quota_exhausted', 'rate_limited', 'context_exceeded',
        'service_unavailable', 'dlp_violation', 'safety', 'request_aborted', 'aborted',
        'cancelled', 'request_too_large'].includes(code)) return false;
    if (['incomplete_response', 'empty_response', 'stream_error', 'network_error',
        'invalid_response', 'timeout', 'request_timeout'].includes(code)) return true;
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
