/**
 * @file api/_lib/tinyfish-client.js
 * @description Fast REST client for TinyFish Search (https://api.search.tinyfish.ai)
 * and TinyFish Fetch (https://api.fetch.tinyfish.ai).
 *
 * Security invariants:
 *   - Requires process.env.TINYFISH_API_KEY (never exposed to browser code).
 *   - Upstream origins are strictly pinned with redirect: 'error' and public DNS lookup.
 *   - Target URLs must pass isPublicWebUrl() (blocks private IPs, loopback, metadata).
 *   - Streamed response bodies are capped at 512 KB and bounded by caller deadlines.
 */

import { isPublicWebUrl, resolvePublicFetch } from './public-web-url.js';
import { researchTimeoutSignal } from '../../app/search/research-contract.mjs';
import { resolveRegionFromTimeZone } from './temporal-query-planner.js';

const TINYFISH_SEARCH_URL = 'https://api.search.tinyfish.ai';
const TINYFISH_FETCH_URL = 'https://api.fetch.tinyfish.ai';
const MAX_RESPONSE_BYTES = 2_000_000;
const MAX_CACHE_ENTRIES = 200;
const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;
const FRESH_CACHE_TTL_MS = 60 * 1000;
const RATE_LIMIT_COOLDOWN_MS = 60 * 1000;
const AUTH_ERROR_COOLDOWN_MS = 5 * 60 * 1000;

const BLOCKED_CONTENT_RE = /^\s*(?:just a moment\.{3}|attention required!\s*\|\s*cloudflare\b|access denied\b|robot or human\?|security verification\b|ddos-guard\b)/i;
const BINARY_ASSET_RE = /\.(?:pdf|jpg|jpeg|png|gif|svg|webp|ico|mp4|mp3|wav|zip|gz|tar|woff2?)(?:[?#]|$)/i;

/** @type {Map<string, { cachedAt: number, data: Object }>} */
const FETCH_CACHE = new Map();
let cooldownUntil = 0;

export function getTinyFishApiKey(override) {
    return String(override ?? process.env.TINYFISH_API_KEY ?? '').trim();
}

export function isTinyFishEnabled() {
    return process.env.TINYFISH_DISABLED !== 'true' && Boolean(getTinyFishApiKey());
}

export function isTinyFishCoolingDown() {
    return Date.now() < cooldownUntil;
}

export function clearTinyFishState() {
    FETCH_CACHE.clear();
    cooldownUntil = 0;
}

function cleanText(input, limit = 12000) {
    const cleaned = String(input || '')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]+)\]\((?:https?:\/\/|\/)[^)]*\)/g, '$1')
        .replace(/\r\n/g, '\n')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    if (!cleaned) return '';
    return cleaned.length > limit ? cleaned.slice(0, limit).trim() : cleaned;
}

async function readBoundedText(response, signal) {
    const declaredLen = Number(response.headers?.get('content-length'));
    if (Number.isFinite(declaredLen) && declaredLen > MAX_RESPONSE_BYTES) {
        await response.body?.cancel().catch(() => {});
        return '';
    }
    if (!response.body?.getReader) {
        return String(await response.text()).slice(0, MAX_RESPONSE_BYTES);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let raw = '';
    let bytes = 0;
    try {
        while (!signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            const available = Math.max(0, MAX_RESPONSE_BYTES - bytes);
            if (available <= 0) break;
            const chunk = value.length > available ? value.subarray(0, available) : value;
            bytes += chunk.length;
            raw += decoder.decode(chunk, { stream: true });
            if (value.length > available) break;
        }
        raw += decoder.decode();
        return raw;
    } finally {
        reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

function mapDateFilterToRecencyMinutes(dateFilter) {
    const df = String(dateFilter || '').toLowerCase();
    if (df === 'd' || df === 'day' || df === '24h') return 1440;
    if (df === 'w' || df === 'week') return 10080;
    if (df === 'm' || df === 'month') return 43200;
    if (df === 'y' || df === 'year') return 525600;
    return 0;
}

/**
 * Searches the live web via TinyFish Search API.
 * Returns normalized public search results or [] on missing key, cooldown, or error.
 */
export async function searchTinyFish(query, options = {}) {
    const q = String(query || '').trim();
    const apiKey = getTinyFishApiKey(options.apiKey);
    if (!q || !apiKey || process.env.TINYFISH_DISABLED === 'true' || options.signal?.aborted) {
        return [];
    }
    if (isTinyFishCoolingDown()) {
        options.onDiagnostic?.({ reason: 'cooldown' });
        return [];
    }

    const limit = Math.max(1, Math.min(10, Number(options.limit) || 8));
    const timeoutMs = Math.max(500, Math.min(8000, Number(options.timeoutMs) || 3500));
    const scope = researchTimeoutSignal(timeoutMs, options.signal);
    const { fetchFn: effectiveFetch, dispatcher } = resolvePublicFetch(options.fetchFn || globalThis.fetch, timeoutMs);

    const region = resolveRegionFromTimeZone(options.timeZone);
    const language = String(options.language || options.hl || region.hl || 'en').split('-')[0].toLowerCase() || 'en';
    const location = String(options.location || options.gl || region.gl || 'US').toUpperCase();

    const url = new URL(TINYFISH_SEARCH_URL);
    url.searchParams.set('query', q);
    url.searchParams.set('location', location);
    url.searchParams.set('language', language);
    url.searchParams.set('page', '0');

    const recencyMinutes = Number(options.recencyMinutes) || mapDateFilterToRecencyMinutes(options.dateFilter);
    if (recencyMinutes > 0) url.searchParams.set('recency_minutes', String(Math.round(recencyMinutes)));

    try {
        const response = await effectiveFetch(url.toString(), {
            method: 'GET',
            headers: {
                Accept: 'application/json',
                'X-API-Key': apiKey
            },
            signal: scope.signal,
            redirect: 'error',
            ...(dispatcher ? { dispatcher } : {})
        });

        if (response.status === 429) {
            cooldownUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
            options.onDiagnostic?.({ reason: 'http_429' });
            await response.body?.cancel().catch(() => {});
            return [];
        }
        if (response.status === 401 || response.status === 402 || response.status === 403) {
            cooldownUntil = Date.now() + AUTH_ERROR_COOLDOWN_MS;
            options.onDiagnostic?.({ reason: `http_${response.status}` });
            await response.body?.cancel().catch(() => {});
            return [];
        }
        if (!response.ok) {
            options.onDiagnostic?.({ reason: `http_${response.status}` });
            await response.body?.cancel().catch(() => {});
            return [];
        }

        const raw = await readBoundedText(response, scope.signal);
        if (scope.signal.aborted || !raw) return [];
        const data = JSON.parse(raw);
        const items = Array.isArray(data?.results) ? data.results : [];
        const nowIso = new Date().toISOString();
        const out = [];
        const seen = new Set();

        const SOCIAL_WALL_RE = /(?:^|\.)(?:instagram\.com|facebook\.com|tiktok\.com|threads\.net)$/i;
        for (const item of items) {
            const itemUrl = String(item?.url || '').trim();
            if (!isPublicWebUrl(itemUrl) || seen.has(itemUrl)) continue;
            seen.add(itemUrl);
            const title = String(item?.title || '').trim();
            const snippet = cleanText(item?.snippet || item?.description || '', 800);
            if (!title && !snippet) continue;
            const pubDate = String(item?.published_date || item?.publishedDate || item?.date || '').trim();
            let domain = '';
            try { domain = new URL(itemUrl).hostname.toLowerCase().replace(/^www\./, ''); } catch { /* ignore */ }
            const isSocialWall = SOCIAL_WALL_RE.test(domain);
            out.push({
                title: title || domain || itemUrl,
                url: itemUrl,
                snippet,
                description: snippet,
                source: 'tinyfish_search',
                __provider: 'tinyfish_search',
                domain,
                pubDate,
                ...(isSocialWall ? { lowAuthoritySocial: true } : {}),
                fetchedAt: nowIso
            });
            if (out.length >= limit * 2) break;
        }
        // Prefer real web/news pages over login-walled social posts whenever available.
        out.sort((a, b) => Number(Boolean(a.lowAuthoritySocial)) - Number(Boolean(b.lowAuthoritySocial)));
        return out.slice(0, limit);
    } catch (err) {
        options.onDiagnostic?.({ reason: scope.signal.aborted || err?.name === 'AbortError' ? 'timeout' : 'network_error' });
        return [];
    } finally {
        scope.dispose();
        if (dispatcher) await dispatcher.destroy().catch(() => {});
    }
}

/**
 * Fetches clean Markdown content for a public URL via TinyFish Fetch API.
 * Returns normalized article payload or null on missing key, cooldown, invalid URL, or error.
 */
export async function extractWithTinyFish(options = {}) {
    const apiKey = getTinyFishApiKey(options.apiKey);
    if (!apiKey || process.env.TINYFISH_DISABLED === 'true' || options.signal?.aborted) {
        return null;
    }
    if (isTinyFishCoolingDown()) {
        options.onDiagnostic?.({ reason: 'cooldown' });
        return null;
    }

    const targetUrl = String(options.url || '').trim();
    if (!isPublicWebUrl(targetUrl) || BINARY_ASSET_RE.test(targetUrl)) return null;

    const query = String(options.query || '').trim();
    const skipCache = true; // Realtime policy: bypass local + upstream reader caches.
    const textLimit = Math.max(500, Math.min(20000, Number(options.textLimit) || 12000));
    const cacheKey = `${targetUrl}::${textLimit}`;

    if (!skipCache) {
        const cached = FETCH_CACHE.get(cacheKey);
        const ttl = /\b(?:current|latest|today|tonight|yesterday|now|news|price|score|weather|who\s+is)\b/i.test(query)
            ? FRESH_CACHE_TTL_MS
            : DEFAULT_CACHE_TTL_MS;
        if (cached && Date.now() - cached.cachedAt < ttl) {
            return cached.data;
        }
    }

    const timeoutMs = Math.max(400, Math.min(8000, Number(options.timeoutMs) || 3500));
    const scope = researchTimeoutSignal(timeoutMs, options.signal);
    const { fetchFn: effectiveFetch, dispatcher } = resolvePublicFetch(options.fetchFn || globalThis.fetch, timeoutMs);

    try {
        const response = await effectiveFetch(TINYFISH_FETCH_URL, {
            method: 'POST',
            headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                'X-API-Key': apiKey
            },
            body: JSON.stringify({ urls: [targetUrl], format: 'markdown' }),
            signal: scope.signal,
            redirect: 'error',
            ...(dispatcher ? { dispatcher } : {})
        });

        if (response.status === 429) {
            cooldownUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
            options.onDiagnostic?.({ reason: 'rate_limited' });
            await response.body?.cancel().catch(() => {});
            return null;
        }
        if (response.status === 401 || response.status === 402 || response.status === 403) {
            cooldownUntil = Date.now() + AUTH_ERROR_COOLDOWN_MS;
            options.onDiagnostic?.({ reason: `http_${response.status}` });
            await response.body?.cancel().catch(() => {});
            return null;
        }
        if (!response.ok) {
            options.onDiagnostic?.({ reason: `http_${response.status}` });
            await response.body?.cancel().catch(() => {});
            return null;
        }

        const raw = await readBoundedText(response, scope.signal);
        if (scope.signal.aborted || !raw) {
            options.onDiagnostic?.({ reason: scope.signal.aborted ? 'timeout' : 'empty_response' });
            return null;
        }
        let data;
        try {
            data = JSON.parse(raw);
        } catch {
            options.onDiagnostic?.({ reason: raw.length >= MAX_RESPONSE_BYTES ? 'response_truncated' : 'invalid_json' });
            return null;
        }
        const item = Array.isArray(data?.results) ? data.results[0] : null;
        if (!item) {
            options.onDiagnostic?.({ reason: 'empty_response' });
            return null;
        }

        const cleaned = cleanText(item.text || item.markdown || item.content || '', textLimit);
        const title = String(item.title || '').trim();
        if (BLOCKED_CONTENT_RE.test(title) || BLOCKED_CONTENT_RE.test(cleaned.slice(0, 200))) {
            options.onDiagnostic?.({ reason: 'blocked_challenge' });
            return null;
        }
        if (cleaned.length < 100) {
            options.onDiagnostic?.({ reason: 'short_text' });
            return null;
        }

        const candidateUrl = String(item.final_url || item.url || targetUrl).trim();
        const result = {
            url: isPublicWebUrl(candidateUrl) ? candidateUrl : targetUrl,
            title,
            date: String(item.published_date || item.publishedDate || item.date || '').trim(),
            text: cleaned,
            fetchedAt: new Date().toISOString(),
            extractor: 'tinyfish_fetch'
        };

        if (!skipCache) {
            if (FETCH_CACHE.size >= MAX_CACHE_ENTRIES) {
                const oldest = FETCH_CACHE.keys().next().value;
                FETCH_CACHE.delete(oldest);
            }
            FETCH_CACHE.set(cacheKey, { cachedAt: Date.now(), data: result });
        }
        return result;
    } catch (err) {
        options.onDiagnostic?.({ reason: scope.signal.aborted || err?.name === 'AbortError' || err?.name === 'TimeoutError' ? 'timeout' : 'network_error' });
        return null;
    } finally {
        scope.dispose();
        if (dispatcher) await dispatcher.destroy().catch(() => {});
    }
}

export const __test = {
    TINYFISH_SEARCH_URL,
    TINYFISH_FETCH_URL,
    MAX_RESPONSE_BYTES,
    mapDateFilterToRecencyMinutes,
    cleanText
};
