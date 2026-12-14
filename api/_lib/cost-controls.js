function readBool(name, fallback = false) {
    const raw = String(process.env[name] || '').trim().toLowerCase();
    if (!raw) return fallback;
    return ['1', 'true', 'yes', 'on'].includes(raw);
}

function clampInt(value, fallback, min, max) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, Math.round(number)));
}

export function getCostControls() {
    return {
        qualityCriticEnabled: readBool('JARVIS_QUALITY_CRITIC_ENABLED', false),
        streamQualityReviewEnabled: readBool('JARVIS_STREAM_QUALITY_REVIEW', false),
        defaultMaxTokens: clampInt(process.env.JARVIS_DEFAULT_MAX_TOKENS, 65536, 256, 65536),
        fastMaxTokens: clampInt(process.env.JARVIS_FAST_MAX_TOKENS, 65536, 256, 65536),
        streamMaxTokens: clampInt(process.env.JARVIS_STREAM_MAX_TOKENS, 65536, 256, 65536)
    };
}

export function applyCostCapToLengthPolicy(lengthPolicy = {}, options = {}) {
    const controls = getCostControls();
    const intent = String(options.intent || '');
    const complexity = lengthPolicy.budgetProfile?.complexity;
    const isFast = complexity ? complexity === 'instant' : ['fast_simple', 'fast_explainer', 'casual_chat', 'chat_title'].includes(intent);
    const cap = isFast ? controls.fastMaxTokens : (options.stream ? controls.streamMaxTokens : controls.defaultMaxTokens);
    const maxTokens = clampInt(lengthPolicy?.maxTokens, cap, 256, 65536);
    return {
        ...lengthPolicy,
        maxTokens: Math.min(maxTokens, cap)
    };
}
