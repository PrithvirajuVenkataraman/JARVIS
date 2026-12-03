import { createHash } from 'node:crypto';
import { estimateTextTokens } from '../../app/model-capabilities.js';

const EXPLICIT_CACHE_TTL_SECONDS = 300;
const EXPLICIT_CACHE_MIN_TOKENS = 2048;
const EXPLICIT_CACHE_MAX_ENTRIES = 64;
const explicitCacheStore = new Map();

/**
 * Normalizes prompt text line endings and trailing line whitespace so KV prefix
 * bytes stay identical across formatting call sites.
 */
export function normalizePromptPrefixText(text = '') {
    return String(text || '')
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map(line => line.replace(/[ \t]+$/g, ''))
        .join('\n')
        .trim();
}

/**
 * Joins prompt sections strictly in immutable-first order:
 * 1) staticCore -> 2) sessionDirectives -> 3) turnVolatile.
 * Maximizes provider KV prefix matching for both Groq and Gemini.
 */
export function partitionPromptSections({
    staticCore = [],
    sessionDirectives = [],
    turnVolatile = []
} = {}) {
    const toList = value => (Array.isArray(value) ? value : [value])
        .map(item => normalizePromptPrefixText(item))
        .filter(Boolean);
    return [...toList(staticCore), ...toList(sessionDirectives), ...toList(turnVolatile)].join('\n\n');
}

/**
 * Computes a deterministic, non-reversible prefix fingerprint and token estimate
 * for telemetry without ever exposing prompt content.
 */
export function computePrefixCacheFingerprint({ provider = '', model = '', systemText = '' } = {}) {
    const normalized = normalizePromptPrefixText(systemText);
    if (!normalized) return { fingerprint: '', estimatedTokens: 0, cacheEligible: false };
    const fingerprint = createHash('sha256')
        .update(`${String(provider || '')}:${String(model || '')}:${normalized}`)
        .digest('hex')
        .slice(0, 16);
    const estimatedTokens = estimateTextTokens(normalized);
    return {
        fingerprint,
        estimatedTokens,
        cacheEligible: estimatedTokens >= 1024
    };
}

export function isExplicitGeminiCacheEnabled() {
    return String(process.env.JARVIS_GEMINI_EXPLICIT_CACHE || '').trim().toLowerCase() === 'true';
}

function buildExplicitCacheLookupKey(apiKey = '', apiModel = '', systemText = '', prefixContents = []) {
    const keyHash = createHash('sha256').update(String(apiKey || '')).digest('hex').slice(0, 16);
    const payloadHash = createHash('sha256')
        .update(JSON.stringify({
            system: normalizePromptPrefixText(systemText),
            prefixContents
        }))
        .digest('hex');
    return `${keyHash}:${String(apiModel || '')}:${payloadHash}`;
}

function trimExplicitCacheStore() {
    while (explicitCacheStore.size >= EXPLICIT_CACHE_MAX_ENTRIES) {
        const oldestKey = explicitCacheStore.keys().next().value;
        if (oldestKey === undefined) break;
        explicitCacheStore.delete(oldestKey);
    }
}

export function invalidateGeminiCachedContent(apiKey = '', apiModel = '', systemInstructionText = '', prefixContents = []) {
    if (!apiKey || !apiModel || !systemInstructionText) return;
    const key = buildExplicitCacheLookupKey(apiKey, apiModel, systemInstructionText, prefixContents);
    explicitCacheStore.delete(key);
}

/**
 * Optionally creates or reuses a Gemini `cachedContents/{id}` resource when
 * `JARVIS_GEMINI_EXPLICIT_CACHE=true` and the static prefix exceeds the minimum
 * threshold. Fails open (returns null) on any error so inline generation continues.
 */
export async function getOrCreateGeminiCachedContent({
    apiKey = '',
    apiModel = '',
    systemInstructionText = '',
    prefixContents = [],
    ttlSeconds = EXPLICIT_CACHE_TTL_SECONDS,
    hasTools = false,
    signal,
    fetchFn = (...args) => globalThis.fetch(...args)
} = {}) {
    if (!isExplicitGeminiCacheEnabled() || !apiKey || !apiModel || hasTools) return null;
    const cleanSystem = normalizePromptPrefixText(systemInstructionText);
    const serializedPrefix = cleanSystem + (Array.isArray(prefixContents) && prefixContents.length ? JSON.stringify(prefixContents) : '');
    if (!cleanSystem || estimateTextTokens(serializedPrefix) < EXPLICIT_CACHE_MIN_TOKENS) return null;

    const lookupKey = buildExplicitCacheLookupKey(apiKey, apiModel, cleanSystem, prefixContents);
    const now = Date.now();
    const existing = explicitCacheStore.get(lookupKey);
    if (existing && existing.expiresAt > now + 30_000) {
        explicitCacheStore.delete(lookupKey);
        explicitCacheStore.set(lookupKey, existing);
        return existing.name;
    }

    const boundedTtl = Math.max(60, Math.min(3600, Number(ttlSeconds) || EXPLICIT_CACHE_TTL_SECONDS));
    const body = {
        model: `models/${String(apiModel).replace(/^models\//, '')}`,
        systemInstruction: { parts: [{ text: cleanSystem }] },
        ...(Array.isArray(prefixContents) && prefixContents.length > 0 ? { contents: prefixContents } : {}),
        ttl: `${boundedTtl}s`
    };
    try {
        const res = await fetchFn(
            `https://generativelanguage.googleapis.com/v1beta/cachedContents?key=${encodeURIComponent(apiKey)}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal,
                body: JSON.stringify(body)
            }
        );
        if (!res?.ok) return null;
        const data = await res.json().catch(() => null);
        const name = typeof data?.name === 'string' && data.name.startsWith('cachedContents/') ? data.name : '';
        if (!name) return null;
        trimExplicitCacheStore();
        explicitCacheStore.set(lookupKey, { name, expiresAt: now + boundedTtl * 1000 });
        return name;
    } catch {
        return null;
    }
}

export function resetGeminiExplicitCacheState() {
    explicitCacheStore.clear();
}
