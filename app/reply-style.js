// Keep the same deterministic rule for streamed deltas and completed replies.
// Source records and verification quotes are left intact by their callers.
export function normalizeReplyText(text) {
    return String(text ?? '').replace(/\u2014/g, '-');
}

export function normalizeReplyPayload(payload) {
    if (!payload || typeof payload !== 'object') return payload;
    const result = { ...payload };
    for (const key of ['response', 'text', 'answer', 'content', 'token']) {
        if (typeof result[key] === 'string') result[key] = normalizeReplyText(result[key]);
    }
    return result;
}
