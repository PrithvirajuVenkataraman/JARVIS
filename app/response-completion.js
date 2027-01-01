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
    if (payload.retryable === false) return false;
    if (payload.retryable === true) return true;
    if (['service_error', 'service_unavailable', 'provider_error', 'timeout'].includes(code)
        || ['service_error', 'service_unavailable'].includes(intent)) return true;
    const answerStatus = String(payload.answerStatus || '').toLowerCase();
    const provenance = String(payload.provenance || '').toLowerCase();
    if (answerStatus === 'unavailable') {
        // Web-off / evidence-policy and labelled model-knowledge answers
        // are deliberate outcomes, not transient failures.
        if (['evidence_policy', 'labeled_model_fallback', 'model_knowledge_fallback',
            'clarification'].includes(provenance)) return false;
        if (String(payload.provider || '').toLowerCase() === 'evidence_policy') return false;
        return true;
    }
    const completion = String(payload.completionStatus || '').toLowerCase();
    const text = String(payload.response || payload.content || payload.text || '').trim();
    if (!['unavailable', 'interrupted', 'timeout'].includes(completion)) return false;
    // Deploy-skew guard: older servers sent the dead end as text with
    // only a completion status. Structured fields above remain primary.
    return !text || /\bplease (?:try again|retry)\b/i.test(text);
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
    const completion = publicCompletion(payload);
    if (requireComplete) return completion === 'complete' && answerStatus !== 'partial';
    return ['complete', 'partial'].includes(completion) || ['complete', 'partial'].includes(answerStatus);
}
