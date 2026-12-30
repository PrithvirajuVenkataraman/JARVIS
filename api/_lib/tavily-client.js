/**
 * @file api/_lib/tavily-client.js
 * @description Fast REST client for Tavily Search API (https://api.tavily.com/search).
 * Provides 1,000 free recurring monthly search credits with no credit card required
 * when search_depth='basic' (1 credit per search).
 *
 * Security invariants:
 *   - Requires process.env.TAVILY_API_KEY (never exposed to browser code).
 *   - Upstream origin is strictly pinned with redirect: 'error' and public DNS lookup.
 *   - API key is sent in the Authorization Bearer header only (never in query strings/logs).
 *   - Streamed response bodies are capped at 2 MB and bounded by caller deadlines.
 */

import { isPublicWebUrl, resolvePublicFetch } from './public-web-url.js';
import { researchTimeoutSignal } from '../../app/search/research-contract.mjs';

const TAVILY_SEARCH_URL = 'https://api.tavily.com/search';
const MAX_RESPONSE_BYTES = 2_000_000;
const RATE_LIMIT_COOLDOWN_MS = 60 * 1000;
const AUTH_ERROR_COOLDOWN_MS = 5 * 60 * 1000;

let cooldownUntil = 0;

export function getTavilyApiKey(override) {
    return String(override ?? process.env.TAVILY_API_KEY ?? '').trim();
}

export function isTavilyEnabled() {
    return process.env.TAVILY_DISABLED !== 'true' && Boolean(getTavilyApiKey());
}

export function isTavilyCoolingDown() {
    return Date.now() < cooldownUntil;
}

export function clearTavilyState() {
    cooldownUntil = 0;
}

function getDomain(url) {
    try { return new URL(url).hostname.replace(/^www\./i, '').toLowerCase(); } catch { return ''; }
}

function mapDateFilterToTimeRange(dateFilter) {
    const df = String(dateFilter || '').toLowerCase();
    if (df === 'd' || df === 'day' || df === '24h') return 'day';
    if (df === 'w' || df === 'week') return 'week';
    if (df === 'm' || df === 'month') return 'month';
    if (df === 'y' || df === 'year') return 'year';
    return '';
}

async function readBoundedText(response, signal) {
    const declaredLen = Number(response.headers?.get('content-length'));
    if (Number.isFinite(declaredLen) && declaredLen > MAX_RESPONSE_BYTES) {
        await response.body?.cancel().catch(() => {});
        return { text: '', truncated: true };
    }
    if (!response.body?.getReader) {
        const full = String(await response.text());
        return { text: full.slice(0, MAX_RESPONSE_BYTES), truncated: full.length > MAX_RESPONSE_BYTES };
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let raw = '';
    let bytes = 0;
    let truncated = false;
    try {
        while (!signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            const available = Math.max(0, MAX_RESPONSE_BYTES - bytes);
            if (available <= 0) { truncated = true; break; }
            const chunk = value.length > available ? value.subarray(0, available) : value;
            bytes += chunk.length;
            raw += decoder.decode(chunk, { stream: true });
            if (value.length > available) { truncated = true; break; }
        }
        raw += decoder.decode();
        return { text: raw, truncated };
    } finally {
        reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

export function normalizeTavilyResults(data, query = '', limit = 8) {
    const items = Array.isArray(data?.results) ? data.results : [];
    const out = [];
    for (const item of items) {
        if (out.length >= limit) break;
        const url = String(item?.url || '').trim();
        if (!isPublicWebUrl(url)) continue;
        const domain = getDomain(url);
        const content = String(item?.content || '').replace(/\s+/g, ' ').trim();
        const rawContent = String(item?.raw_content || '').replace(/\s+/g, ' ').trim();
        const description = (content || rawContent || String(item?.title || '')).slice(0, 520);
        const pubDate = String(item?.published_date || item?.publishedDate || '').trim();
        const parsedMs = pubDate ? Date.parse(pubDate) : NaN;
        const dateStr = Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString() : '';
        out.push({
            title: String(item?.title || domain || 'Tavily result').replace(/\s+/g, ' ').trim(),
            description,
            snippet: description,
            text: (rawContent || content).slice(0, 4000),
            url,
            domain,
            source: domain || 'Tavily',
            sourceType: 'tavily_web',
            sourceLabel: domain ? `${domain} via Tavily` : 'Tavily',
            date: dateStr,
            publishedDate: dateStr,
            ...(Number.isFinite(parsedMs) ? { publishedMs: parsedMs, dateOrigin: 'published' } : {}),
            freshness: dateStr ? 'dated' : 'unknown',
            position: out.length + 1,
            qualitySignals: ['tavily_search'],
            query
        });
    }
    return out;
}

export async function searchTavily(query, options = {}) {
    const cleanQuery = String(query || '').trim();
    const apiKey = getTavilyApiKey(options.apiKey);
    if (!cleanQuery || !apiKey || process.env.TAVILY_DISABLED === 'true' || options.signal?.aborted) {
        return [];
    }
    if (isTavilyCoolingDown()) {
        options.onDiagnostic?.({ provider: 'tavily', reason: 'cooldown' });
        return [];
    }

    const limit = Math.max(1, Math.min(10, Number(options.limit) || 8));
    const timeoutMs = Math.max(500, Math.min(6000, Number(options.timeoutMs) || 3500));
    const scope = researchTimeoutSignal(timeoutMs, options.signal);
    const { fetchFn: effectiveFetch, dispatcher } = resolvePublicFetch(options.fetchFn || globalThis.fetch, timeoutMs);

    const payload = {
        query: cleanQuery,
        search_depth: 'basic',
        max_results: limit,
        include_answer: false,
        include_raw_content: false
    };
    const timeRange = mapDateFilterToTimeRange(options.dateFilter);
    if (timeRange) payload.time_range = timeRange;

    try {
        const response = await effectiveFetch(TAVILY_SEARCH_URL, {
            method: 'POST',
            headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`
            },
            body: JSON.stringify(payload),
            signal: scope.signal,
            redirect: 'error',
            ...(dispatcher ? { dispatcher } : {})
        });

        if (response.status === 429) {
            cooldownUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
            options.onDiagnostic?.({ provider: 'tavily', reason: 'rate_limited' });
            await response.body?.cancel().catch(() => {});
            return [];
        }
        if (response.status === 401 || response.status === 402 || response.status === 403 || response.status === 432) {
            cooldownUntil = Date.now() + AUTH_ERROR_COOLDOWN_MS;
            options.onDiagnostic?.({ provider: 'tavily', reason: `http_${response.status}` });
            await response.body?.cancel().catch(() => {});
            return [];
        }
        if (!response.ok) {
            options.onDiagnostic?.({ provider: 'tavily', reason: `http_${response.status}` });
            await response.body?.cancel().catch(() => {});
            return [];
        }

        const { text: raw, truncated } = await readBoundedText(response, scope.signal);
        if (scope.signal.aborted || !raw) {
            options.onDiagnostic?.({ provider: 'tavily', reason: scope.signal.aborted ? 'timeout' : 'empty_response' });
            return [];
        }
        if (truncated) {
            options.onDiagnostic?.({ provider: 'tavily', reason: 'response_truncated' });
            return [];
        }
        let data;
        try {
            data = JSON.parse(raw);
        } catch {
            options.onDiagnostic?.({ provider: 'tavily', reason: 'invalid_json' });
            return [];
        }
        return normalizeTavilyResults(data, cleanQuery, limit);
    } catch (err) {
        options.onDiagnostic?.({ provider: 'tavily', reason: scope.signal.aborted || err?.name === 'AbortError' || err?.name === 'TimeoutError' ? 'timeout' : 'network_error' });
        return [];
    } finally {
        scope.dispose();
        if (dispatcher) await dispatcher.destroy().catch(() => {});
    }
}

export const __test = {
    TAVILY_SEARCH_URL,
    MAX_RESPONSE_BYTES,
    mapDateFilterToTimeRange
};
