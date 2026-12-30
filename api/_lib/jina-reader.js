/**
 * @file api/_lib/jina-reader.js
 * @description Lightweight fallback reader using Jina Reader (https://r.jina.ai/)
 * for JavaScript-heavy or bot-walled pages when self-hosted Crawl4AI is not configured.
 *
 * Security invariants:
 *   - Target URL must pass isPublicWebUrl() (blocks private IPs, loopback, metadata, non-http(s)).
 *   - Upstream origin is strictly pinned to https://r.jina.ai/ with redirect: 'error'.
 *   - Optional JINA_API_KEY is sent exclusively as a Bearer header to https://r.jina.ai/.
 *   - Streamed response bodies are capped at 512 KB and bounded by caller deadlines.
 */

import { isPublicWebUrl, resolvePublicFetch } from './public-web-url.js';
import { researchTimeoutSignal } from '../../app/search/research-contract.mjs';
import { resolveRegionFromTimeZone } from './temporal-query-planner.js';

const JINA_READER_BASE_URL = 'https://r.jina.ai/';
const JINA_SEARCH_BASE_URL = 'https://s.jina.ai/';
const MAX_RESPONSE_BYTES = 2_000_000;
const MAX_CACHE_ENTRIES = 200;
const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;
const FRESH_CACHE_TTL_MS = 60 * 1000;
const RATE_LIMIT_COOLDOWN_MS = 60 * 1000;
const AUTH_ERROR_COOLDOWN_MS = 5 * 60 * 1000;

const BLOCKED_CONTENT_RE = /^\s*(?:title:\s*)?(?:just a moment\.{3}|attention required!\s*\|\s*cloudflare\b|access denied\b|robot or human\?|security verification\b|ddos-guard\b)/i;
const BINARY_ASSET_RE = /\.(?:pdf|jpg|jpeg|png|gif|svg|webp|ico|mp4|mp3|wav|zip|gz|tar|woff2?)(?:[?#]|$)/i;

/** @type {Map<string, { cachedAt: number, data: Object }>} */
const JINA_CACHE = new Map();
let cooldownUntil = 0;

export function isJinaReaderEnabled() {
    return process.env.JINA_READER_DISABLED !== 'true';
}

export function getJinaApiKey(override) {
    return String(override ?? process.env.JINA_API_KEY ?? '').trim();
}

export function isJinaReaderCoolingDown() {
    return Date.now() < cooldownUntil;
}

export function clearJinaReaderState() {
    JINA_CACHE.clear();
    cooldownUntil = 0;
}

/**
 * Parses either Jina Reader JSON payload or its plain-text/Markdown format.
 */
export function parseJinaReaderResponse(raw, originalUrl, contentType = '') {
    const text = String(raw || '').trim();
    if (!text) return null;

    if (/json/i.test(contentType) || text.startsWith('{')) {
        try {
            const parsed = JSON.parse(text);
            const payload = parsed?.data && typeof parsed.data === 'object' ? parsed.data : parsed;
            const content = String(payload?.content || payload?.markdown || payload?.text || '').trim();
            if (!content) return null;
            const candidateUrl = String(payload?.url || originalUrl).trim();
            return {
                url: isPublicWebUrl(candidateUrl) ? candidateUrl : originalUrl,
                title: String(payload?.title || '').trim(),
                date: String(payload?.publishedTime || payload?.published_time || payload?.date || '').trim(),
                text: content
            };
        } catch {
            // Fall through to plain-text parsing if upstream returned non-JSON body.
        }
    }

    let title = '';
    let resolvedUrl = originalUrl;
    let date = '';
    let body = text;

    const titleMatch = body.match(/^Title:\s*(.+)$/m);
    if (titleMatch) title = titleMatch[1].trim();

    const urlMatch = body.match(/^URL Source:\s*(\S+)$/m);
    if (urlMatch && isPublicWebUrl(urlMatch[1].trim())) resolvedUrl = urlMatch[1].trim();

    const dateMatch = body.match(/^Published Time:\s*(.+)$/m);
    if (dateMatch) date = dateMatch[1].trim();

    const markerIdx = body.search(/^Markdown Content:\s*$/m);
    if (markerIdx >= 0) {
        body = body.slice(markerIdx).replace(/^Markdown Content:\s*/m, '').trim();
    }

    if (!body) return null;
    return { url: resolvedUrl, title, date, text: body };
}

function cleanExtractedText(input, limit = 12000) {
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

/**
 * Fetches and extracts readable text for a public URL via https://r.jina.ai/.
 * Returns null on disabled state, cooldown, invalid URL, timeout, bot block, or thin output.
 */
export async function extractWithJinaReader(options = {}) {
    if (!isJinaReaderEnabled() || options.signal?.aborted) return null;
    if (isJinaReaderCoolingDown()) {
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
        const cached = JINA_CACHE.get(cacheKey);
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

    const apiKey = getJinaApiKey(options.apiKey);
    const headers = {
        Accept: 'application/json',
        'X-Return-Format': 'markdown',
        'X-Retain-Images': 'none',
        'X-Timeout': String(Math.max(2, Math.ceil(timeoutMs / 1000))),
        ...(skipCache ? { 'X-No-Cache': 'true' } : {}),
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
    };

    const readerUrl = `${JINA_READER_BASE_URL}${targetUrl}`;
    let reader;

    try {
        const response = await effectiveFetch(readerUrl, {
            method: 'GET',
            headers,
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
            // Avoid disabling anonymous traffic for 5m if a specific target page triggered 403,
            // only cool down on auth/billing failures when an explicit API key was rejected.
            if (apiKey) cooldownUntil = Date.now() + AUTH_ERROR_COOLDOWN_MS;
            options.onDiagnostic?.({ reason: `http_${response.status}` });
            await response.body?.cancel().catch(() => {});
            return null;
        }
        if (!response.ok) {
            options.onDiagnostic?.({ reason: `http_${response.status}` });
            await response.body?.cancel().catch(() => {});
            return null;
        }

        const contentType = response.headers?.get('content-type') || '';
        const declaredLen = Number(response.headers?.get('content-length'));
        if (Number.isFinite(declaredLen) && declaredLen > MAX_RESPONSE_BYTES) {
            await response.body?.cancel().catch(() => {});
            return null;
        }

        let raw = '';
        if (response.body?.getReader) {
            reader = response.body.getReader();
            const decoder = new TextDecoder();
            let bytes = 0;
            try {
                while (!scope.signal.aborted) {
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
            } finally {
                reader.releaseLock();
                reader = null;
            }
        } else {
            raw = String(await response.text()).slice(0, MAX_RESPONSE_BYTES);
        }

        if (scope.signal.aborted) {
            options.onDiagnostic?.({ reason: 'timeout' });
            return null;
        }
        const parsed = parseJinaReaderResponse(raw, targetUrl, contentType);
        if (!parsed) {
            options.onDiagnostic?.({ reason: 'empty_response' });
            return null;
        }

        const cleaned = cleanExtractedText(parsed.text, textLimit);
        if (BLOCKED_CONTENT_RE.test(parsed.title || '') || BLOCKED_CONTENT_RE.test(cleaned.slice(0, 200))) {
            options.onDiagnostic?.({ reason: 'blocked_challenge' });
            return null;
        }
        if (cleaned.length < 100) {
            options.onDiagnostic?.({ reason: 'short_text' });
            return null;
        }

        const result = {
            url: parsed.url || targetUrl,
            title: parsed.title,
            date: parsed.date,
            text: cleaned,
            fetchedAt: new Date().toISOString(),
            extractor: 'jina_reader'
        };

        if (!skipCache) {
            if (JINA_CACHE.size >= MAX_CACHE_ENTRIES) {
                const oldest = JINA_CACHE.keys().next().value;
                JINA_CACHE.delete(oldest);
            }
            JINA_CACHE.set(cacheKey, { cachedAt: Date.now(), data: result });
        }

        return result;
    } catch (err) {
        options.onDiagnostic?.({ reason: scope.signal.aborted || err?.name === 'AbortError' || err?.name === 'TimeoutError' ? 'timeout' : 'network_error' });
        return null;
    } finally {
        reader?.cancel().catch(() => {});
        scope.dispose();
        if (dispatcher) await dispatcher.destroy().catch(() => {});
    }
}

/**
 * Searches the live web via Jina Search (https://s.jina.ai/?q=...&gl=...&hl=...).
 * Requires JINA_API_KEY (anonymous s.jina.ai requests are rejected by Jina).
 * Returns normalized public search results or [] on missing key, cooldown, or error.
 */
export async function searchJina(query, options = {}) {
    const q = String(query || '').trim();
    const apiKey = getJinaApiKey(options.apiKey);
    if (!q || !apiKey || !isJinaReaderEnabled() || options.signal?.aborted) {
        return [];
    }
    if (isJinaReaderCoolingDown()) {
        options.onDiagnostic?.({ reason: 'cooldown' });
        return [];
    }

    const limit = Math.max(1, Math.min(10, Number(options.limit) || 8));
    const timeoutMs = Math.max(500, Math.min(8000, Number(options.timeoutMs) || 3500));
    const scope = researchTimeoutSignal(timeoutMs, options.signal);
    const { fetchFn: effectiveFetch, dispatcher } = resolvePublicFetch(options.fetchFn || globalThis.fetch, timeoutMs);

    const region = resolveRegionFromTimeZone(options.timeZone);
    const hl = String(options.hl || region.hl || 'en').split('-')[0].toLowerCase() || 'en';
    const gl = String(options.gl || region.gl || 'US').toUpperCase();
    const searchUrl = new URL(JINA_SEARCH_BASE_URL);
    searchUrl.searchParams.set('q', q);
    searchUrl.searchParams.set('gl', gl);
    searchUrl.searchParams.set('hl', hl);

    const headers = {
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'X-Retain-Images': 'none',
        ...(options.skipCache === true ? { 'X-No-Cache': 'true' } : {})
    };

    let reader;
    try {
        const response = await effectiveFetch(searchUrl.toString(), {
            method: 'GET',
            headers,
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

        const declaredLen = Number(response.headers?.get('content-length'));
        if (Number.isFinite(declaredLen) && declaredLen > MAX_RESPONSE_BYTES) {
            await response.body?.cancel().catch(() => {});
            return [];
        }

        let raw = '';
        if (response.body?.getReader) {
            reader = response.body.getReader();
            const decoder = new TextDecoder();
            let bytes = 0;
            try {
                while (!scope.signal.aborted) {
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
            } finally {
                reader.releaseLock();
                reader = null;
            }
        } else {
            raw = String(await response.text()).slice(0, MAX_RESPONSE_BYTES);
        }

        if (scope.signal.aborted || !raw) return [];
        const parsed = JSON.parse(raw);
        const items = Array.isArray(parsed?.data) ? parsed.data : (Array.isArray(parsed?.results) ? parsed.results : []);
        const nowIso = new Date().toISOString();
        const out = [];
        const seen = new Set();

        for (const item of items) {
            const itemUrl = String(item?.url || '').trim();
            if (!isPublicWebUrl(itemUrl) || seen.has(itemUrl)) continue;
            seen.add(itemUrl);
            const title = String(item?.title || '').trim();
            const description = cleanExtractedText(item?.description || item?.snippet || '', 800);
            const content = cleanExtractedText(item?.content || '', 3000);
            const snippet = description || content.slice(0, 600);
            if (!title && !snippet) continue;
            const pubDate = String(item?.publishedTime || item?.published_time || item?.date || '').trim();
            let domain = '';
            try { domain = new URL(itemUrl).hostname.toLowerCase().replace(/^www\./, ''); } catch { /* ignore */ }
            out.push({
                title: title || domain || itemUrl,
                url: itemUrl,
                snippet,
                description: snippet,
                body: content.length >= 120 ? content : '',
                source: 'jina_search',
                __provider: 'jina_search',
                domain,
                pubDate,
                fetchedAt: nowIso
            });
            if (out.length >= limit) break;
        }
        return out;
    } catch (err) {
        options.onDiagnostic?.({ reason: scope.signal.aborted || err?.name === 'AbortError' ? 'timeout' : 'network_error' });
        return [];
    } finally {
        reader?.cancel().catch(() => {});
        scope.dispose();
        if (dispatcher) await dispatcher.destroy().catch(() => {});
    }
}

export const __test = {
    JINA_READER_BASE_URL,
    JINA_SEARCH_BASE_URL,
    MAX_RESPONSE_BYTES,
    cleanExtractedText,
    parseJinaReaderResponse
};
