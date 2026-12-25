/**
 * One Groq credential order for every path (chat, router, research,
 * query rewrite, search): a user-supplied BYOK key first, then the
 * platform keys as fallback, deduplicated. Previously only the chat
 * path fell back to platform keys after a BYOK failure (and it
 * missed the SECONDARY/FALLBACK env names STT/TTS already read), so
 * the same BYOK key behaved differently per subsystem.
 */
export function groqApiKeys(customKey = '') {
    const custom = String(customKey || '').trim();
    const platform = [
        process.env.GROQ_API_KEYS,
        process.env.GROQ_API_KEY,
        process.env.GROQ_KEY,
        process.env.GROQ_API_KEY_SECONDARY,
        process.env.GROQ_API_KEY_FALLBACK
    ].flatMap(value => String(value || '').split(/[\s,;]+/))
        .map(key => key.trim())
        .filter(Boolean);
    return [...new Set([custom, ...platform].filter(Boolean))];
}

export function firstGroqApiKey(customKey = '') {
    return groqApiKeys(customKey)[0] || '';
}
