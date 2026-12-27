/**
 * @file api/_lib/instant-fact-layer.js
 * @description Wikipedia REST helpers for MCP tool lookups. The dead
 * resolveInstantFact keyword layer was removed in Batch 4+5; live
 * facts go through the semantic router + research engine.
 */

const WIKIPEDIA_SUMMARY_URL = 'https://en.wikipedia.org/api/rest_v1/page/summary';
const WIKIPEDIA_SEARCH_API = 'https://en.wikipedia.org/w/api.php';

const FETCH_TIMEOUT_MS = 2500;

async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, { ...options, signal: controller.signal });
        return response;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Fetches Wikipedia Summary for a given page title.
 * @param {string} pageTitle 
 * @returns {Promise<{ title: string, extract: string, description: string, url: string } | null>}
 */
export async function fetchWikipediaSummary(pageTitle) {
    if (!pageTitle) return null;
    const encoded = encodeURIComponent(String(pageTitle).replace(/\s+/g, '_'));
    try {
        const response = await fetchWithTimeout(`${WIKIPEDIA_SUMMARY_URL}/${encoded}`, {
            headers: { 'Accept': 'application/json', 'User-Agent': 'UnifyAssistant/1.0 (knowledge-grounding)' }
        });
        if (!response.ok) return null;
        const data = await response.json();
        if (!data?.extract) return null;
        return {
            title: String(data.title || pageTitle).trim(),
            extract: String(data.extract || '').trim(),
            description: String(data.description || '').trim(),
            url: data.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encoded}`
        };
    } catch (_) {
        return null;
    }
}

/**
 * Searches Wikipedia for relevant article titles.
 * @param {string} query 
 * @returns {Promise<Array<{ title: string, snippet: string }>>}
 */
export async function searchWikipediaArticles(query) {
    if (!query) return [];
    const url = new URL(WIKIPEDIA_SEARCH_API);
    url.searchParams.set('action', 'query');
    url.searchParams.set('list', 'search');
    url.searchParams.set('srsearch', query);
    url.searchParams.set('format', 'json');
    url.searchParams.set('utf8', '1');
    url.searchParams.set('srlimit', '3');
    try {
        const response = await fetchWithTimeout(url.toString(), {
            headers: { 'Accept': 'application/json', 'User-Agent': 'UnifyAssistant/1.0 (knowledge-grounding)' }
        });
        if (!response.ok) return [];
        const data = await response.json();
        const results = Array.isArray(data?.query?.search) ? data.query.search : [];
        return results.map(item => ({
            title: String(item.title || '').trim(),
            snippet: String(item.snippet || '').replace(/<[^>]*>/g, '').trim()
        }));
    } catch (_) {
        return [];
    }
}
