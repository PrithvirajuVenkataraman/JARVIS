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

import { Agent } from 'undici';
import { createPublicLookup, isPublicWebUrl } from './public-web-url.js';
import { researchTimeoutSignal } from '../../app/search/research-contract.mjs';

const JINA_READER_BASE_URL = 'https://r.jina.ai/';
const MAX_RESPONSE_BYTES = 512_000;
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
    if (!isJinaReaderEnabled() || isJinaReaderCoolingDown() || options.signal?.aborted) return null;

    const targetUrl = String(options.url || '').trim();
    if (!isPublicWebUrl(targetUrl) || BINARY_ASSET_RE.test(targetUrl)) return null;

    const query = String(options.query || '').trim();
    const skipCache = options.skipCache === true;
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
    const fetchFn = options.fetchFn || globalThis.fetch;
    const dispatcher = fetchFn === globalThis.fetch
        ? new Agent({ connect: { lookup: createPublicLookup() }, headersTimeout: timeoutMs, bodyTimeout: timeoutMs })
        : null;

    const apiKey = getJinaApiKey(options.apiKey);
    const headers = {
        Accept: 'application/json',
        'X-Return-Format': 'markdown',
        'X-Timeout': String(Math.max(1, Math.floor(timeoutMs / 1000))),
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
    };

    const readerUrl = `${JINA_READER_BASE_URL}${targetUrl}`;
    let reader;

    try {
        const response = await fetchFn(readerUrl, {
            method: 'GET',
            headers,
            signal: scope.signal,
            redirect: 'error',
            ...(dispatcher ? { dispatcher } : {})
        });

        if (response.status === 429) {
            cooldownUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
            await response.body?.cancel().catch(() => {});
            return null;
        }
        if (response.status === 401 || response.status === 403) {
            // Avoid disabling anonymous traffic for 5m if a specific target page triggered 403,
            // only cool down on auth failures when an explicit API key was rejected.
            if (apiKey) cooldownUntil = Date.now() + AUTH_ERROR_COOLDOWN_MS;
            await response.body?.cancel().catch(() => {});
            return null;
        }
        if (!response.ok) {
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

        if (scope.signal.aborted) return null;
        const parsed = parseJinaReaderResponse(raw, targetUrl, contentType);
        if (!parsed) return null;

        const cleaned = cleanExtractedText(parsed.text, textLimit);
        if (cleaned.length < 100 || BLOCKED_CONTENT_RE.test(parsed.title || '') || BLOCKED_CONTENT_RE.test(cleaned.slice(0, 200))) {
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
    } catch {
        return null;
    } finally {
        reader?.cancel().catch(() => {});
        scope.dispose();
        if (dispatcher) await dispatcher.destroy().catch(() => {});
    }
}

export const __test = {
    JINA_READER_BASE_URL,
    MAX_RESPONSE_BYTES,
    cleanExtractedText,
    parseJinaReaderResponse
};
