export const config = { maxDuration: 60 };

import { applyApiSecurity } from './security.js';
import { runFreeLiveSearch } from './free-live/providers.js';

export const LIVE_DISABLED_RESPONSE = Object.freeze({
    success: false,
    disabled: true,
    resolved: false,
    error: Object.freeze({
        code: 'feature_disabled',
        message: 'Live search is temporarily disabled.'
    }),
    answer: '',
    sources: []
});

export const CACHE_EMPTY_RESPONSE = Object.freeze({
    success: true,
    disabled: false,
    resolved: false,
    answer: '',
    sources: [],
    error: Object.freeze({
        code: 'no_live_match',
        message: 'No live freshness articles matched this request.'
    })
});

// Deprecated cached endpoint, now live/no-cache: calling this
// endpoint is itself the explicit live decision, so it runs the
// general free-live race directly (provider selection only, no
// keyword category classification) and never reads stored items.
export default async function handler(req, res) {
    const guard = applyApiSecurity(req, res, {
        methods: ['POST'],
        routeKey: 'current-facts',
        maxBodyBytes: 32 * 1024,
        rateLimit: { max: 60, windowMs: 60 * 1000 }
    });
    if (guard.handled) return;

    try {
        const query = normalizeQuery(req.body?.query || req.body?.q || req.body?.message || '');
        if (!query) {
            return res.status(400).json({
                success: false,
                resolved: false,
                error: { code: 'invalid_request', message: 'Query is required.' },
                sources: []
            });
        }

        const search = await runFreeLiveSearch(query, { category: 'general_live_web' }, { limit: 8, timeoutMs: 2500 })
            .catch(() => ({ results: [] }));
        const sources = (Array.isArray(search?.results) ? search.results : [])
            .map(normalizeSource).filter(source => source.url && source.title).slice(0, 8);
        if (!sources.length) {
            return res.status(200).json({
                ...CACHE_EMPTY_RESPONSE,
                query,
                cached: false
            });
        }

        return res.status(200).json({
            success: true,
            disabled: false,
            resolved: true,
            query,
            cached: false,
            answer: buildLiveAnswer(query, sources),
            sources
        });
    } catch (err) {
        return res.status(500).json({
            success: false,
            resolved: false,
            error: { code: 'internal_error', message: 'Internal server error.' },
            sources: []
        });
    }
}

function buildLiveAnswer(query, sources) {
    const top = sources[0];
    return `I found live freshness articles for "${query}". Most relevant: ${top.title}${top.source ? ` (${top.source})` : ''}.`;
}

function normalizeSource(item) {
    return {
        title: String(item?.title || '').trim(),
        url: String(item?.url || '').trim(),
        source: String(item?.source || item?.publisher || item?.domain || '').trim(),
        summary: String(item?.summary || item?.description || item?.snippet || '').trim(),
        publishedAt: String(item?.publishedAt || item?.publishedDate || item?.date || '').trim()
    };
}

function normalizeQuery(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 300);
}

export const __test = {
    liveDisabledResponse: LIVE_DISABLED_RESPONSE,
    cacheEmptyResponse: CACHE_EMPTY_RESPONSE,
    normalizeSource
};
