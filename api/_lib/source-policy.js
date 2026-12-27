// Shared strict-source policy recognition (P1-03/P1-04).
// One definition used by the research path, the hybrid path and the
// evidence-policy router so source-only phrasing cannot slip into a
// laxer lane. Explicit source-only / verified-only requests stay
// fail-closed; forceLive alone is NOT strict (it forces a retrieval
// attempt, after which a clearly labelled fallback may still answer).
export function isStrictSourceOnlyRequest(query = '', options = {}) {
    if (options?.strictNoFallback === true || options?.sourceOnly === true
        || options?.verifiedOnly === true || options?.requireSources === true) return true;
    // Semantic-router signal, when the router supplies one. A router
    // decision is authoritative: wording never overrides it either way.
    if (options?.precomputedRoute?.source === 'llm_router') {
        return options.precomputedRoute.sourceOnly === true
            || ['source_only', 'verified_only'].includes(options.precomputedRoute.evidence?.sourcePolicy);
    }
    if (options?.precomputedRoute?.sourceOnly === true
        || options?.precomputedRoute?.strictNoFallback === true
        || options?.precomputedRoute?.verifiedOnly === true) return true;
    const text = String(query || '');
    return /\bsource[- ]only\b|\bverified[- ]only\b|\bonly\s+(?:verified|source[- ]backed|cited)\b|\b(?:verified|source[- ]backed)\s+(?:sources?|answers?|information)\s+only\b|\bdo\s+not\s+answer\s+(?:without|unless)\b[^.]*\b(?:sources?|verif\w*|evidence|citations?)\b|\bonly\s+answer\s+if\b[^.]*\b(?:verif\w*|sources?)\b|\bno\s+sources?,?\s+no\s+answer\b|\bif\s+you\s+can(?:not|'t)\s+verify\b[^.]*\b(?:do\s+not|don't|say\s+so)\b/i.test(text);
}
