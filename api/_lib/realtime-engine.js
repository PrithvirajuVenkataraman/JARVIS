// Tier-1 real-time engine registry.
//
// Meaning (domain, subject, place, time) is selected only by the
// semantic router. This module is data + deterministic policy after
// that decision: which free providers to try first, how fresh evidence
// must be, what an answer must contain, and how evidence is ranked.
// It never classifies user wording and never caches answer-affecting
// data; every provider/search call remains live per turn.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function domain(config) {
    return Object.freeze({
        requiresPlace: true,
        requiresEntity: false,
        ...config,
        providers: Object.freeze((config.providers || []).map(p => Object.freeze(p))),
        answerFields: Object.freeze(config.answerFields || ['directAnswer', 'place', 'asOf', 'source']),
        querySuffixes: Object.freeze(config.querySuffixes || [])
    });
}

export const REALTIME_DOMAINS = Object.freeze({
    weather: domain({
        label: 'weather', freshnessMs: 3 * HOUR, maxEvidenceAgeMs: DAY,
        providers: [
            { id: 'open_meteo_weather', kind: 'structured_api', authority: 0.9, requiresCoords: true },
            { id: 'google_news_rss', kind: 'feed', authority: 0.55 },
            { id: 'web_search', kind: 'search', authority: 0.45 }
        ],
        answerFields: ['condition', 'temperature', 'place', 'asOf', 'source']
    }),
    air_quality: domain({
        label: 'air quality', freshnessMs: 3 * HOUR, maxEvidenceAgeMs: DAY,
        providers: [
            { id: 'open_meteo_air_quality', kind: 'structured_api', authority: 0.9, requiresCoords: true },
            { id: 'web_search', kind: 'search', authority: 0.45 }
        ],
        answerFields: ['aqi', 'band', 'pollutants', 'place', 'asOf', 'source']
    }),
    earthquake: domain({
        label: 'earthquake', freshnessMs: 6 * HOUR, maxEvidenceAgeMs: 4 * DAY,
        providers: [
            { id: 'usgs_earthquakes', kind: 'structured_api', authority: 1, requiresCoords: true },
            { id: 'nasa_eonet', kind: 'structured_api', authority: 0.85 },
            { id: 'web_search', kind: 'search', authority: 0.4 }
        ],
        answerFields: ['occurred', 'magnitude', 'place', 'distance', 'time', 'source']
    }),
    hazard: domain({
        label: 'local hazard', freshnessMs: 6 * HOUR, maxEvidenceAgeMs: 4 * DAY,
        providers: [
            { id: 'nasa_eonet', kind: 'structured_api', authority: 0.85 },
            { id: 'reliefweb', kind: 'feed', authority: 0.8 },
            { id: 'google_news_rss', kind: 'feed', authority: 0.6 },
            { id: 'gdelt', kind: 'feed', authority: 0.55 },
            { id: 'web_search', kind: 'search', authority: 0.45 }
        ],
        querySuffixes: ['latest update', 'official advisory'],
        answerFields: ['status', 'affectedArea', 'place', 'asOf', 'source']
    }),
    traffic: domain({
        label: 'traffic', freshnessMs: 2 * HOUR, maxEvidenceAgeMs: DAY,
        providers: [
            { id: 'google_news_rss', kind: 'feed', authority: 0.6 },
            { id: 'bing_news_rss', kind: 'feed', authority: 0.55 },
            { id: 'web_search', kind: 'search', authority: 0.5 }
        ],
        querySuffixes: ['latest update', 'road closure diversion'],
        answerFields: ['status', 'routeOrArea', 'place', 'asOf', 'source']
    }),
    outage: domain({
        label: 'outage', freshnessMs: 6 * HOUR, maxEvidenceAgeMs: 2 * DAY,
        providers: [
            { id: 'google_news_rss', kind: 'feed', authority: 0.6 },
            { id: 'bing_news_rss', kind: 'feed', authority: 0.55 },
            { id: 'web_search', kind: 'search', authority: 0.5 }
        ],
        querySuffixes: ['latest update', 'official status restoration'],
        answerFields: ['status', 'affectedArea', 'place', 'asOf', 'source']
    }),
    local_news: domain({
        label: 'local news', freshnessMs: DAY, maxEvidenceAgeMs: 4 * DAY,
        providers: [
            { id: 'google_news_rss', kind: 'feed', authority: 0.65 },
            { id: 'bing_news_rss', kind: 'feed', authority: 0.6 },
            { id: 'gdelt', kind: 'feed', authority: 0.55 },
            { id: 'web_search', kind: 'search', authority: 0.5 }
        ],
        querySuffixes: ['latest update'],
        answerFields: ['headline', 'whatHappened', 'place', 'time', 'source']
    }),
    events: domain({
        label: 'local events', freshnessMs: 7 * DAY, maxEvidenceAgeMs: 45 * DAY, scheduled: true,
        providers: [
            { id: 'google_news_rss', kind: 'feed', authority: 0.55 },
            { id: 'web_search', kind: 'search', authority: 0.55 }
        ],
        querySuffixes: ['tickets venue date'],
        answerFields: ['event', 'venue', 'place', 'dateTime', 'source']
    }),
    prices: domain({
        label: 'local price', freshnessMs: DAY, maxEvidenceAgeMs: 7 * DAY,
        providers: [
            { id: 'web_search', kind: 'search', authority: 0.55 },
            { id: 'google_news_rss', kind: 'feed', authority: 0.5 }
        ],
        querySuffixes: ['official price today'],
        answerFields: ['price', 'unit', 'place', 'asOf', 'source']
    }),
    opening_hours: domain({
        label: 'opening hours', freshnessMs: 7 * DAY, maxEvidenceAgeMs: 45 * DAY, requiresPlace: false, requiresEntity: true,
        providers: [
            { id: 'openstreetmap', kind: 'structured_api', authority: 0.7 },
            { id: 'web_search', kind: 'search', authority: 0.55 }
        ],
        querySuffixes: ['official opening hours open now'],
        answerFields: ['openNow', 'hours', 'entity', 'asOf', 'source']
    }),
    sports: domain({
        label: 'sports', freshnessMs: 3 * HOUR, maxEvidenceAgeMs: 4 * DAY, requiresPlace: false, requiresEntity: true,
        providers: [
            { id: 'thesportsdb', kind: 'structured_api', authority: 0.65 },
            { id: 'google_news_rss', kind: 'feed', authority: 0.6 },
            { id: 'web_search', kind: 'search', authority: 0.5 }
        ],
        querySuffixes: ['live score result'],
        answerFields: ['scoreOrResult', 'teams', 'competition', 'asOf', 'source']
    }),
    finance: domain({
        label: 'finance', freshnessMs: HOUR, maxEvidenceAgeMs: 4 * DAY, requiresPlace: false, requiresEntity: true,
        providers: [
            { id: 'exchange_rate', kind: 'structured_api', authority: 0.85 },
            { id: 'yahoo_finance', kind: 'structured_api', authority: 0.75 },
            { id: 'coingecko', kind: 'structured_api', authority: 0.7 },
            { id: 'web_search', kind: 'search', authority: 0.45 }
        ],
        querySuffixes: ['live price today'],
        answerFields: ['price', 'change', 'entity', 'asOf', 'source']
    }),
    transport: domain({
        label: 'transport', freshnessMs: 3 * HOUR, maxEvidenceAgeMs: 4 * DAY,
        providers: [
            { id: 'openstreetmap_osrm', kind: 'structured_api', authority: 0.7 },
            { id: 'google_news_rss', kind: 'feed', authority: 0.55 },
            { id: 'web_search', kind: 'search', authority: 0.5 }
        ],
        querySuffixes: ['latest update schedule status'],
        answerFields: ['status', 'route', 'place', 'asOf', 'source']
    }),
    other: domain({
        label: 'local current fact', freshnessMs: DAY, maxEvidenceAgeMs: 4 * DAY,
        providers: [
            { id: 'google_news_rss', kind: 'feed', authority: 0.55 },
            { id: 'gdelt', kind: 'feed', authority: 0.5 },
            { id: 'web_search', kind: 'search', authority: 0.5 }
        ],
        querySuffixes: ['latest update'],
        answerFields: ['directAnswer', 'place', 'asOf', 'source']
    })
});

export const REALTIME_DOMAIN_IDS = Object.freeze(Object.keys(REALTIME_DOMAINS));
// Domains anchored to a named entity (team, asset, venue) rather than a
// place: a subject alone is a complete request, with no place and no
// user-area anchoring. Derived from the registry, never from wording.
export const ENTITY_ONLY_REALTIME_DOMAINS = Object.freeze(
    REALTIME_DOMAIN_IDS.filter(id => REALTIME_DOMAINS[id].requiresEntity && !REALTIME_DOMAINS[id].requiresPlace)
);
export function isEntityOnlyRealtimeDomain(domain) {
    return ENTITY_ONLY_REALTIME_DOMAINS.includes(domain);
}

// Router structured fields -> realtime domain. No wording inspection:
// localCurrentRequest.domain wins, then verticalHint, then integration
// categories the router emitted.
const VERTICAL_TO_DOMAIN = Object.freeze({
    weather: 'weather', finance: 'finance', sports: 'sports', disasters: 'hazard'
});
const CATEGORY_TO_DOMAIN = Object.freeze({
    weather: 'weather', earthquakes: 'earthquake', finance: 'finance',
    sports: 'sports', news: 'local_news'
});

export function realtimeDomainOf(route) {
    const local = route?.localCurrentRequest;
    if (local?.isLocalCurrentRequest === true && REALTIME_DOMAINS[local.domain]) return local.domain;
    if (VERTICAL_TO_DOMAIN[route?.verticalHint]) return VERTICAL_TO_DOMAIN[route.verticalHint];
    for (const category of route?.integration?.categories || []) {
        if (CATEGORY_TO_DOMAIN[category]) return CATEGORY_TO_DOMAIN[category];
    }
    return null;
}

export function planRealtimeRequest(route, { placeLabel = '', hasCoords = false } = {}) {
    const domainId = realtimeDomainOf(route);
    if (!domainId) return null;
    const config = REALTIME_DOMAINS[domainId];
    const request = route?.localCurrentRequest || {};
    const place = String(placeLabel || request.place || route?.slots?.location || '').trim();
    const providers = config.providers
        .filter(provider => !provider.requiresCoords || hasCoords)
        .map(provider => ({ ...provider }));
    return {
        domain: domainId,
        label: config.label,
        subject: String(request.subject || '').trim(),
        placeLabel: place,
        userArea: request.userArea === true,
        timeScope: request.timeScope || (config.scheduled ? 'scheduled' : 'current'),
        freshnessMs: config.freshnessMs,
        maxEvidenceAgeMs: config.maxEvidenceAgeMs,
        requiresPlace: config.requiresPlace,
        requiresEntity: config.requiresEntity,
        answerFields: [...config.answerFields],
        querySuffixes: [...config.querySuffixes],
        providers,
        // Structured/feed providers first; web search only fills gaps.
        providerOrder: providers.map(provider => provider.id),
        searchIsGapFill: providers.some(provider => provider.kind !== 'search')
    };
}

function sourceTimeMs(source) {
    // Inferred/event/modified dates never qualify as publication time.
    if (source?.dateOrigin && source.dateOrigin !== 'published') {
        const explicit = source?.publishedAt || source?.published || '';
        const parsedExplicit = Date.parse(String(explicit));
        return Number.isFinite(parsedExplicit) ? parsedExplicit : null;
    }
    const raw = source?.publishedAt || source?.published || source?.date || source?.freshness || '';
    const parsed = Date.parse(String(raw));
    return Number.isFinite(parsed) ? parsed : null;
}

function termsOf(value) {
    return [...new Set(String(value || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(term => term.length >= 3))];
}

const WORLDWIDE_RE = /\b(?:worldwide|globally|global|across the world|around the world)\b/i;

// Freshness/trust/place/subject ranking with corroboration. Evidence
// that is stale for the domain, worldwide filler, or about another
// place (when a place is required and named) is rejected, not dumped.
export function rankRealtimeEvidence(sources = [], plan, { nowMs = Date.now() } = {}) {
    if (!plan) return [...sources];
    const placeTerms = termsOf(plan.placeLabel);
    const subjectTerms = termsOf(plan.subject);
    const domainCounts = new Map();
    for (const source of sources) {
        const key = String(source?.domain || source?.publisher || '').toLowerCase();
        if (key) domainCounts.set(key, (domainCounts.get(key) || 0) + 1);
    }
    const scored = [];
    for (const source of sources) {
        const text = `${source?.title || ''} ${source?.snippet || ''} ${source?.extract || ''}`.toLowerCase();
        const publishedMs = sourceTimeMs(source);
        const ageMs = publishedMs === null ? null : nowMs - publishedMs;
        // Future-dated evidence is not fresh evidence (small clock skew aside).
        if (ageMs !== null && ageMs < -15 * 60_000) continue;
        if (ageMs !== null && ageMs > plan.maxEvidenceAgeMs && plan.timeScope !== 'scheduled') continue;
        // Undated search/feed copy cannot prove a current fact: it is
        // exactly how stale snippet dumps entered verified answers.
        // Structured official providers answer live and may carry no
        // publication stamp, so only they may pass undated.
        if (publishedMs === null && plan.timeScope !== 'scheduled') {
            const provider = plan.providers.find(p => p.id === source?.source);
            const structured = provider?.kind === 'structured_api'
                || source?.qualitySignals?.includes('official_api');
            if (!structured) continue;
        }
        const placeHit = placeTerms.some(term => text.includes(term));
        if (plan.requiresPlace && placeTerms.length && !placeHit) continue;
        if (WORLDWIDE_RE.test(text) && !placeHit) continue;
        const subjectHits = subjectTerms.filter(term => text.includes(term)).length;
        const provider = plan.providers.find(p => p.id === source?.source);
        const authority = provider?.authority
            ?? (source?.trusted ? 0.8 : source?.qualitySignals?.includes('official_api') ? 0.9 : 0.45);
        const freshness = ageMs === null ? 0.35
            : ageMs <= plan.freshnessMs ? 1
            : Math.max(0, 1 - (ageMs - plan.freshnessMs) / Math.max(1, plan.maxEvidenceAgeMs - plan.freshnessMs));
        const corroboration = Math.min(1, ((domainCounts.get(String(source?.domain || source?.publisher || '').toLowerCase()) || 1) - 1) * 0.25
            + (source?.qualitySignals?.length ? 0.25 : 0));
        const score = authority * 3 + freshness * 3 + (placeHit ? 2 : 0)
            + Math.min(1.5, subjectHits * 0.5) + corroboration;
        scored.push({ source, score, freshness, authority, placeHit, ageMs });
    }
    return scored.sort((a, b) => b.score - a.score).map(entry => ({
        ...entry.source,
        realtimeScore: Number(entry.score.toFixed(3)),
        realtimeFreshness: Number(entry.freshness.toFixed(3))
    }));
}

const SNIPPET_DUMP_RE = /(?:^|\n)\s*[-•]\s.{180,}|#{2,}\s|check the timestamp|we show all|chosen radius/i;

// Eval metric: an answer is a snippet dump when it is long, list-like
// page copy rather than a direct place/time answer with a source.
export function isSnippetDump(answer, plan = null) {
    const text = String(answer || '');
    if (!text.trim()) return true;
    if (SNIPPET_DUMP_RE.test(text)) return true;
    const bullets = (text.match(/(?:^|\n)\s*[-•]\s/g) || []).length;
    if (text.length > 1400 && bullets >= 3) return true;
    if (plan?.requiresPlace && plan.placeLabel
        && !termsOf(plan.placeLabel).some(term => text.toLowerCase().includes(term))) return true;
    return false;
}

export function realtimeEvalMetrics(cases = [], results = []) {
    const total = cases.length || 1;
    const byId = new Map(results.map(result => [result.id, result]));
    let correctPlaceTime = 0;
    let snippetDumps = 0;
    let latencyTotal = 0;
    let latencyCount = 0;
    for (const testCase of cases) {
        const result = byId.get(testCase.id);
        if (!result) continue;
        if (result.placeOk && result.timeOk) correctPlaceTime++;
        if (result.snippetDump) snippetDumps++;
        if (Number.isFinite(result.latencyMs)) { latencyTotal += result.latencyMs; latencyCount++; }
    }
    return {
        total: cases.length,
        correctPlaceTimeRate: Number((correctPlaceTime / total).toFixed(3)),
        snippetDumpRate: Number((snippetDumps / total).toFixed(3)),
        meanLatencyMs: latencyCount ? Math.round(latencyTotal / latencyCount) : null
    };
}
