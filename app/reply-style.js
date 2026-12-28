// Keep the same deterministic rule for streamed deltas and completed replies.
// Source records and verification quotes are left intact by their callers.
export function normalizeReplyText(text) {
    return String(text ?? '')
        .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
        .replace(/\u2014|&(?:mdash|#0*8212|#x0*2014);/gi, '-');
}

export function normalizeReplyPayload(payload) {
    if (!payload || typeof payload !== 'object') return payload;
    const result = { ...payload };
    for (const key of ['response', 'text', 'answer', 'content', 'token']) {
        if (typeof result[key] === 'string') result[key] = normalizeReplyText(result[key]);
    }
    return result;
}

// A clarification must ask for a missing detail, rather than repeat the request.
export function isUsefulClarification(question, original) {
    const text = String(question || '').trim();
    const normalize = value => (String(value || '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || []).join(' ');
    const proposed = normalize(text);
    const request = normalize(original);
    if (!text.endsWith('?') || text.length > 300 || !proposed || proposed === request) return false;
    if (/^(?:question|intent|payload json|system)\s*:/iu.test(text)) return false;
    if (request && proposed.startsWith(`${request} `)) return false;
    return !/^(?:i (?:do not|don t|cannot|can t) understand|i (?:am|m) not sure what you mean|(?:could|can) you (?:please )?(?:clarify|elaborate|rephrase)(?: (?:your|the|that|this) (?:question|request|message))?$|please (?:clarify|rephrase)$)/u.test(proposed);
}
