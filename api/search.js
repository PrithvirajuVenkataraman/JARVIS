import { withRequestLifecycle, fetchWithLifecycle as fetch, currentRequestSignal } from './_lib/request-lifecycle.js';
import { firstGroqApiKey } from './_lib/groq-keys.js';
export const config = { maxDuration: 60 };

import { createHash } from 'node:crypto';
import { applyApiSecurity, getGateStatus, isMcpRequestBody, MCP_ANON_WEB_TOOL_RATE_MAX, unsealSecret } from './_lib/security.js';
import { classifyFreeLiveIntent, routeMessage } from './_lib/latest/router.js';
import { routeWithLlm, isLlmRouterEnabled } from './_lib/llm-router.js';
import { searchItems } from './_lib/latest/latest-cache.js';
import { ingestLatestSources } from './_lib/latest/latest-ingest.js';
import { runFreeLiveSearch, searchDuckDuckGoHtml, searchSearXNGRacer, searchYahooFinanceQuotes, searchExchangeRate, fetchWikipediaInfobox, decodeGoogleNewsUrl, searchYahooNewsRss, searchBingNewsRss, searchWorldWireRss, searchTechSources, searchVehicleSources, searchGeopoliticsAndAffairs, searchHistoryAndReference, searchTransportAndItineraries, searchWeather, searchCrypto, searchDisasters, searchSports, searchTourismFoodPlaces } from './_lib/free-live/providers.js';
import { extractWithCrawl4Ai } from './_lib/crawl4ai-client.js';
import { extractWithJinaReader, getJinaApiKey, isJinaReaderEnabled, searchJina } from './_lib/jina-reader.js';
import { extractWithTinyFish, getTinyFishApiKey, isTinyFishEnabled, searchTinyFish } from './_lib/tinyfish-client.js';
import { getTavilyApiKey, isTavilyEnabled, searchTavily } from './_lib/tavily-client.js';
import { isBlueskyConfigured, searchBlueskyPosts } from './_lib/bluesky-client.js';
import { searchStructuredVerticals } from './_lib/structured-verticals.js';
import { rankTextsByEmbedding, chunkTextForEmbedding, hasNvidiaEmbeddingKey, rerankTexts, getNvidiaRerankModel } from './_lib/embeddings.js';
import { cleanQueryTarget, extractQueryTargetMetadata } from './_lib/query-target-cleanup.js';
import { normalizeQueryCompoundSplits, expandCompoundSplitVariants } from './_lib/query-spelling.js';
import { buildCacheKey, getCachedRAGEntry, setCachedRAGEntry } from './_lib/distributed-cache.js';
import { hybridRerank, parseDocumentDate, parseDocumentDateWithOrigin, publishedDocumentTime, annotateDateOrigin, computeTemporalScore, extractQueryDateIntent, formatDocumentDate } from './_lib/hybrid-reranker.js';
import { buildParentChildChunks } from './_lib/parent-child-chunker.js';
import { computeRagTriadEvaluation } from './_lib/rag-triad-evaluator.js';
import { cleanSnippetText, decodeHtmlEntities } from './_lib/snippet-sanitizer.js';
import { planTemporalSearchQueries, classifyTemporalScope, resolveRegionFromTimeZone, temporalPlanFromRoute } from './_lib/temporal-query-planner.js';
import { classifyDomainTrustTier, normaliseDomain } from './_lib/domain-trust-registry.js';
import { annotateCorroboration, shouldCorroborate, corroborationScoreDelta } from './_lib/multi-source-corroboration.js';
import { validateAndSanitizeTemporalClaims, stripInlineCitationMarkers } from './_lib/entity-verifier.js';
import { isObservabilityEnabled, createSearchTelemetryTracker, queryFingerprint } from './_lib/search-telemetry.js';
import { getSearchResponseCache, setSearchResponseCache, buildSearchCacheKey } from './_lib/search-response-cache.js';
import { evaluateDeepCorroboration, isEarlyExitEnabled } from '../app/search/corroboration.mjs';
import { getCircuitBreakerDebugState } from '../app/search/circuitBreaker.mjs';
import { scanDlp } from '../app/dlp-engine.js';
import { inspectInputSafety, filterSearchResultsSafety, isBlockedSafetyDomain } from './_lib/safety-guard.js';
import { normalizeUserLocation, applyLocationToSearchQuery } from './_lib/user-location.js';
import { normalizeReplyPayload } from '../app/reply-style.js';
import { classifySearchIntent, expandQueryDeterministically, rewriteSearchPrompt } from './_lib/query-rewriter.js';
import { crawlArticleResilient, extractArticleFromHtml, isDomainTemporarilyBlocked, recordDomainFailure } from './_lib/article-extractor.js';
import { runResearch, cachedResearchSearch, RESEARCH_PROVIDER_MS, RESEARCH_GENERAL_STAGE_SHARE } from './_lib/research-engine.js';
import { sanitizeModelHistory } from './_lib/model-context.js';
import { matchesProtectedEntities, assessSourceRelevance } from './_lib/research-evidence.js';
import { RESEARCH_LIMITS, researchTimeoutSignal } from '../app/search/research-contract.mjs';
import { isPublicWebUrl } from './_lib/public-web-url.js';
import { resolveEntityVisuals, EVENT_QUERY_RE, CREATIVE_WORK_INTENT_RE, CREATIVE_ADAPTATION_SOURCE_RE } from './_lib/visual-answer-engine.js';
import { verifyWikidataTypeAlignment } from './_lib/media-verifier.js';
import { getModelKnowledgeCutoff } from '../app/model-capabilities.js';
import { resolvePersonPhoto } from './_lib/person-photos.js';
import { MCP_TOOL_DEFINITIONS, executeMcpToolCall, retrieveIntegrationEvidence } from './_lib/mcp-tools.js';
import { handleMcpMessage, isMcpProtocolMethod } from './_lib/mcp-server.js';
import { mcpInputError } from '../app/integrations/tool-definitions.js';
import { isConceptualSoftwareQuery, buildOfficialDocumentationQuery, isGoogleNewsWrapper, preserveDiscoveryMetadata, buildPublisherRecoveryQuery, isMatchingPublisherArticle, isUnrelatedSoftwareIncident, buildComparisonSearchQueries, extractMultiEntityListEntities, matchesComparisonAttribute } from './_lib/research-retrieval.js';
export { MCP_TOOL_DEFINITIONS, classifySearchIntent, expandQueryDeterministically, rewriteSearchPrompt, crawlArticleResilient, extractArticleFromHtml, isDomainTemporarilyBlocked, recordDomainFailure, decodeGoogleNewsUrl, searchYahooNewsRss, searchBingNewsRss, searchWorldWireRss, resolveEntityVisuals };

const SERPER_SEARCH_URL = 'https://google.serper.dev/search';
const WIKIPEDIA_SEARCH_URL = 'https://en.wikipedia.org/w/api.php';
const WIKIPEDIA_SUMMARY_URL = 'https://en.wikipedia.org/api/rest_v1/page/summary';
const WIKIDATA_SEARCH_URL = 'https://www.wikidata.org/w/api.php';
const WIKIDATA_SPARQL_URL = 'https://query.wikidata.org/sparql';
const REDDIT_SEARCH_URL = 'https://www.reddit.com/search.json';
const GDELT_DOC_URL = 'https://api.gdeltproject.org/api/v2/doc/doc';
const EXA_SEARCH_URL = 'https://api.exa.ai/search';
const GEMINI_GENERATE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const SEARCH_TIMEOUT_MS = 4_000;
// Per-provider ceiling aligned with RESEARCH_PROVIDER_MS: the old 3.5s cap
// (further cut to a 2.275s general stage) killed providers that were still
// returning results (Bing News RSS ~2.6s, Wikipedia ~3.6s).
const PUBLIC_SOURCE_TIMEOUT_MS = RESEARCH_PROVIDER_MS;
const GEMINI_SEARCH_TIMEOUT_MS = 2_500;

// Budget math (A5): one research query gets up to RESEARCH_PROVIDER_MS, the
// general stage may use ~80% of it, leaving the remainder for supplementary
// stages. All of it stays inside the 45s research total / 52s lifecycle /
// 60s Vercel ceiling because the engine deadline-bounds retrieval.
export const LIVE_SEARCH_BUDGET = Object.freeze({
    providerMs: RESEARCH_PROVIDER_MS,
    generalStageShare: RESEARCH_GENERAL_STAGE_SHARE,
    structuredStageShare: 0.88,
    researchTotalMs: RESEARCH_LIMITS.TOTAL_MS,
    lifecycleMs: 52_000,
    platformMs: 60_000
});
export function generalStageBudgetMs(timeoutMs, structured = false) {
    const total = Number(timeoutMs) || RESEARCH_PROVIDER_MS;
    const share = structured ? LIVE_SEARCH_BUDGET.structuredStageShare : LIVE_SEARCH_BUDGET.generalStageShare;
    return Math.max(100, Math.floor(total * share));
}

// WEB_SEARCH_ENABLED / LIVE_RETRIEVAL_ENABLED gate this route (A9): unset
// means enabled; an explicit false/0/off/no disables with a clean error.
export function isLiveSearchEnabled(env = process.env) {
    const disabled = value => ['false', '0', 'off', 'no'].includes(String(value ?? '').trim().toLowerCase());
    return !disabled(env?.WEB_SEARCH_ENABLED) && !disabled(env?.LIVE_RETRIEVAL_ENABLED);
}
const MAX_QUERY_LENGTH = 500;
const LATEST_REFRESH_INTERVAL_MS = 10 * 60 * 1000;
let lastLatestRefreshAt = 0;

const WIKIDATA_ENTITY_CACHE = new Map();

const LOOKUP_ONLY_SOURCE_TYPES = new Set([
    'reference_lookup',
    'archive_lookup',
    'community_discussion'
]);

export const LIVE_SEARCH_DISABLED_RESPONSE = Object.freeze({
    success: false,
    disabled: true,
    error: Object.freeze({
        code: 'feature_disabled',
        message: 'Live search is unavailable.'
    }),
    results: []
});

// Global wire services — file from every country, no national editorial bias.
// National publications (BBC, NYT, WashPost, TheHindu, etc.) are intentionally
// excluded: they carry regional editorial perspectives and should surface through
// Gemini/DDG/SearXNG when relevant, but never get a blanket structural bonus.
const TRUSTED_SOURCE_HOSTS = Object.freeze([
    // Global news networks and wire services (worldwide bureaus)
    'apnews.com',
    'reuters.com',
    'afp.com',
    'bbc.com',
    'bbc.co.uk',
    // Intergovernmental & international bodies (no national ownership)
    'un.org',
    'who.int',
    'wto.org',
    'imf.org',
    'worldbank.org',
    'oecd.org',
    'iaea.org',
    'icrc.org',               // International Committee of the Red Cross
    'icc-cpi.int',            // International Criminal Court
    'icj-cij.org',            // International Court of Justice
    'africanunion.org',
    'asean.org',
    'unep.org',               // UN Environment Programme
    'unfccc.int',             // UN Climate Change
    'iea.org',                // International Energy Agency
    'ipcc.ch',                // Intergovernmental Panel on Climate Change
    'bis.org',                // Bank for International Settlements
    'ilo.org',                // International Labour Organization
    'unicef.org',
    'unhcr.org',
    'wfp.org',                // World Food Programme
    'fao.org',                // Food and Agriculture Organization
    // Technical standards bodies (globally authoritative, no national bias)
    'w3.org',
    'ietf.org',
    'ieee.org',
    'iso.org',
    // US federal agencies that are globally referenced (science/health data)
    'nih.gov',
    'cdc.gov',
    'noaa.gov',
    'nasa.gov',
    'sec.gov',
    // Reference (structurally global)
    'wikipedia.org',
    'wikidata.org',
    'britannica.com',
    // Web archives (neutral preservation)
    'archive.today',
    'archive.ph',
    'archive.is'
]);

// International treaty organization domains (.int is strictly reserved by IANA/UN for treaty bodies)
const OFFICIAL_INTERNATIONAL_ORG_PATTERNS = Object.freeze([
    /\.int$/i
]);

// Government domain patterns — matches ANY country's official government site worldwide.
// Covers:
// - Standard ccTLD government prefixes/suffixes: .gov, .gov.xx, .gouv.xx, .go.xx, .gob.xx, .govt.xx, .gv.at
// - Sovereign sub-networks: .nic.in (India National Informatics Centre / courts / ministries), .fgov.be (Belgium)
// - National federal domain names: canada.ca / gc.ca, admin.ch, bund.de / bundesregierung.de,
//   overheid.nl / rijksoverheid.nl, regeringen.se / regeringen.dk, regjeringen.no, valtioneuvosto.fi,
//   parliament.uk, governo.it, governo.pt, lamoncloa.gob.es, europa.eu, un.org
const OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS = Object.freeze([
    /\.gov$/i,
    /\.gov\.[a-z]{2,3}$/i,
    /\.gouv(?:\.[a-z]{2,3})?$/i,
    /\.go\.[a-z]{2,3}$/i,
    /^gov\.[a-z]{2,3}$/i,
    /\.gob(?:\.[a-z]{2,3})?$/i,      // Spanish-speaking Americas & Spain: gob.mx, gob.ar, gob.es, gob.cl, gob.pe
    /\.govt\.[a-z]{2,3}$/i,           // New Zealand and commonwealth: govt.nz
    /\.gv\.[a-z]{2,3}$/i,             // Austria: gv.at
    /(?:^|\.)nic\.in$/i,              // India National Informatics Centre (Supreme Court, ministries, states)
    /(?:^|\.)service-public\.fr$/i,   // France Public Services Portal
    /\.fgov\.be$/i,                   // Belgium Federal Public Services
    /(?:^|\.)canada\.ca$/i,           // Canadian Federal Portal
    /(?:^|\.)gc\.ca$/i,               // Government of Canada
    /(?:^|\.)admin\.ch$/i,            // Swiss Federal Administration
    /(?:^|\.)bund\.de$/i,             // German Federal Portal
    /(?:^|\.)bundesregierung\.de$/i,  // German Federal Cabinet
    /(?:^|\.)overheid\.nl$/i,         // Netherlands Central Government
    /(?:^|\.)rijksoverheid\.nl$/i,    // Netherlands National Ministries
    /(?:^|\.)regeringen\.(?:se|dk)$/i,// Sweden & Denmark Governments
    /(?:^|\.)regjeringen\.no$/i,      // Norway Government
    /(?:^|\.)valtioneuvosto\.fi$/i,   // Finland Government
    /(?:^|\.)parliament\.uk$/i,       // UK Parliament
    /(?:^|\.)governo\.(?:it|pt)$/i,   // Italy & Portugal Central Governments
    /(?:^|\.)lamoncloa\.gob\.es$/i,   // Spain Prime Minister / Cabinet
    /(?:^|\.)europa\.eu$/i,           // European Union Official Portal
    /(?:^|\.)un\.org$/i               // United Nations
]);

// Academic domain patterns — universities and research institutions worldwide.
// .edu (US & international), .ac.xx (UK, Japan, South Africa, India, NZ, Israel, etc.),
// .uni-*.de, .tu-*.de, .univ-*.fr, ETH Zurich, EPFL Lausanne.
const OFFICIAL_ACADEMIC_DOMAIN_PATTERNS = Object.freeze([
    /\.edu$/i,
    /\.edu\.[a-z]{2,3}$/i,
    /\.ac\.[a-z]{2,3}$/i,
    /(?:^|\.)uni-[a-z0-9-]+\.[a-z]{2,3}$/i,
    /(?:^|\.)tu-[a-z0-9-]+\.[a-z]{2,3}$/i,
    /(?:^|\.)univ-[a-z0-9-]+\.[a-z]{2,3}$/i,
    /(?:^|\.)(?:ethz\.ch|epfl\.ch)$/i
]);

// Topic-aware authority registry. Maps classifier topic categories to
// structural domain signals that are GLOBALLY authoritative for that field.
// Covers all 26 knowledge verticals across science, governance, culture,
// commerce, technology, and everyday consumer life.
const TOPIC_AUTHORITY_REGISTRY = Object.freeze({
    // World politics, diplomacy, international law & sovereignty
    conflicts_geopolitics: {
        bonus: 15,
        hosts: ['un.org', 'icrc.org', 'icc-cpi.int', 'icj-cij.org', 'crisisgroup.org', 'osce.org', 'africanunion.org', 'asean.org', 'nato.int'],
        patterns: [OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS, OFFICIAL_INTERNATIONAL_ORG_PATTERNS]
    },
    government: {
        bonus: 15,
        hosts: ['un.org', 'oecd.org', 'worldbank.org'],
        patterns: [OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS]
    },
    // Law, Human Rights & Constitutional Justice
    law_human_rights: {
        bonus: 15,
        hosts: ['ohchr.org', 'icc-cpi.int', 'icj-cij.org', 'echr.coe.int', 'curia.europa.eu', 'un.org', 'amnesty.org', 'hrw.org'],
        patterns: [OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS, OFFICIAL_INTERNATIONAL_ORG_PATTERNS]
    },
    // Health, Clinical Medicine & Epidemiology
    health_medicine: {
        bonus: 15,
        hosts: ['who.int', 'nih.gov', 'cdc.gov', 'unicef.org', 'ilo.org', 'fao.org', 'ema.europa.eu'],
        patterns: [OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS, OFFICIAL_ACADEMIC_DOMAIN_PATTERNS, OFFICIAL_INTERNATIONAL_ORG_PATTERNS]
    },
    // Economics, Macro Policy, International Trade & Multilateral Finance
    economics_finance: {
        bonus: 15,
        hosts: ['imf.org', 'worldbank.org', 'wto.org', 'oecd.org', 'bis.org', 'ilo.org', 'unctad.org', 'ecb.europa.eu'],
        patterns: [OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS, OFFICIAL_INTERNATIONAL_ORG_PATTERNS]
    },
    // Retail Markets, Public Company Filings, Equities & Trading
    finance_markets: {
        bonus: 15,
        hosts: ['sec.gov', 'bloomberg.com', 'finance.yahoo.com', 'investopedia.com', 'morningstar.com', 'tradingview.com', 'ft.com'],
        patterns: [OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS]
    },
    // Environment, Climate, Energy Transition & Conservation
    environment_climate: {
        bonus: 15,
        hosts: ['unfccc.int', 'unep.org', 'ipcc.ch', 'iea.org', 'fao.org', 'worldbank.org', 'irena.org', 'iucn.org'],
        patterns: [OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS, OFFICIAL_INTERNATIONAL_ORG_PATTERNS]
    },
    // Agriculture, Food Security & Nutrition
    agriculture_food: {
        bonus: 15,
        hosts: ['fao.org', 'wfp.org', 'cgiar.org', 'ifad.org', 'efsa.europa.eu'],
        patterns: [OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS, OFFICIAL_INTERNATIONAL_ORG_PATTERNS]
    },
    // Space, Astrophysics, Physics & Fundamental Research
    space_science: {
        bonus: 15,
        hosts: ['nasa.gov', 'esa.int', 'esa.europa.eu', 'isro.gov.in', 'jaxa.jp', 'cnes.fr', 'cern.ch', 'home.cern'],
        patterns: [OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS, OFFICIAL_ACADEMIC_DOMAIN_PATTERNS, OFFICIAL_INTERNATIONAL_ORG_PATTERNS]
    },
    // Academic Preprints, Peer-Reviewed Papers & Biomedical Databases
    academic_preprints_research: {
        bonus: 16,
        hosts: ['arxiv.org', 'ncbi.nlm.nih.gov', 'biorxiv.org', 'medrxiv.org', 'semanticscholar.org', 'crossref.org'],
        patterns: [OFFICIAL_ACADEMIC_DOMAIN_PATTERNS]
    },
    // Transportation, Aviation & Maritime Safety
    transport_aviation_maritime: {
        bonus: 15,
        hosts: ['icao.int', 'imo.org', 'easa.europa.eu', 'ntsb.gov'],
        patterns: [OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS, OFFICIAL_INTERNATIONAL_ORG_PATTERNS]
    },
    // Automotive, Electric Vehicles, Crash Ratings & Vehicle Specs
    automotive_mobility: {
        bonus: 14,
        hosts: ['euroncap.com', 'iihs.org', 'edmunds.com', 'caranddriver.com', 'motortrend.com', 'kbb.com'],
        patterns: [OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS]
    },
    // Consumer Electronics, Benchmarks, Hardware Reviews & Teardowns
    consumer_tech_hardware: {
        bonus: 14,
        hosts: ['gsmarena.com', 'rtings.com', 'notebookcheck.net', 'ifixit.com', 'anandtech.com', 'tomshardware.com'],
        patterns: []
    },
    // Labor, Employment, Worker Rights & Social Protection
    labor_employment: {
        bonus: 15,
        hosts: ['ilo.org', 'oecd.org'],
        patterns: [OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS, OFFICIAL_INTERNATIONAL_ORG_PATTERNS]
    },
    // Intellectual Property, Patents, Trademarks & Copyright
    ip_patents: {
        bonus: 15,
        hosts: ['wipo.int', 'epo.org', 'uspto.gov'],
        patterns: [OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS, OFFICIAL_INTERNATIONAL_ORG_PATTERNS]
    },
    // Education, Culture, Heritage, History & Archives
    education_culture: {
        bonus: 15,
        hosts: ['unesco.org', 'archive.org', 'loc.gov', 'bl.uk'],
        patterns: [OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS, OFFICIAL_ACADEMIC_DOMAIN_PATTERNS]
    },
    // Travel, Tourism, Visa Requirements & Entry Rules
    travel_tourism_visas: {
        bonus: 15,
        hosts: ['iatatravelcentre.com', 'wikivoyage.org', 'lonelyplanet.com', 'tripadvisor.com'],
        patterns: [OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS]
    },
    // Reference, Dictionaries, Language & Philosophy
    reference_philosophy_language: {
        bonus: 15,
        hosts: ['plato.stanford.edu', 'merriam-webster.com', 'dictionary.cambridge.org', 'oxfordlearnersdictionaries.com', 'britannica.com', 'wikipedia.org'],
        patterns: [OFFICIAL_ACADEMIC_DOMAIN_PATTERNS]
    },
    // Meteorology, Climatological Data & Weather Forecasters
    meteorology_atmosphere: {
        bonus: 15,
        hosts: ['wmo.int', 'ecmwf.int', 'weather.gov', 'metoffice.gov.uk'],
        patterns: [OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS, OFFICIAL_INTERNATIONAL_ORG_PATTERNS]
    },
    // Disasters, humanitarian crises & emergency relief
    disasters: {
        bonus: 15,
        hosts: ['un.org', 'icrc.org', 'unhcr.org', 'wfp.org', 'reliefweb.int', 'unocha.org'],
        patterns: [OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS, OFFICIAL_INTERNATIONAL_ORG_PATTERNS]
    },
    // Technology, standards, internet governance
    technology: {
        bonus: 15,
        hosts: ['w3.org', 'ietf.org', 'ieee.org', 'iso.org', 'itu.int', 'acm.org'],
        patterns: [OFFICIAL_ACADEMIC_DOMAIN_PATTERNS, OFFICIAL_INTERNATIONAL_ORG_PATTERNS]
    },
    technical_documentation: {
        bonus: 15,
        hosts: ['w3.org', 'ietf.org', 'ieee.org', 'iso.org'],
        patterns: [OFFICIAL_ACADEMIC_DOMAIN_PATTERNS]
    },
    // Entertainment, Cinema, Television, Music Charts & Gaming
    entertainment_gaming: {
        bonus: 14,
        hosts: ['imdb.com', 'rottentomatoes.com', 'metacritic.com', 'ign.com', 'steampowered.com', 'variety.com', 'hollywoodreporter.com', 'billboard.com'],
        patterns: []
    },
    // Sports — global governing bodies & Olympic movement
    sports: {
        bonus: 10,
        hosts: ['olympics.com', 'fifa.com', 'ioc.org', 'worldathletics.org', 'fivb.com', 'uefa.com'],
        patterns: []
    },
    // Crypto & Digital Assets — official regulators and financial standard-setters
    crypto: {
        bonus: 12,
        hosts: ['bis.org', 'fsb.org', 'iosco.org'],
        patterns: [OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS]
    },
    // News / general current events — global reporting networks with multi-region bureaus
    news: {
        bonus: 10,
        hosts: ['apnews.com', 'reuters.com', 'afp.com', 'bbc.com', 'bbc.co.uk', 'un.org'],
        patterns: []
    }
});

// MCP_TOOL_DEFINITIONS is imported from ./_lib/mcp-tools.js and re-exported below.

export function getGroqApiKey() {
    return firstGroqApiKey();
}

export async function planDynamicSearchQueries(rawQuery, options = {}) {
    const route = options.route || options.precomputedRoute;
    if (route?.source === 'llm_router') {
        // Router queries verbatim: no temporal/deterministic/Gemini
        // replanning under a router decision.
        const verbatim = (Array.isArray(route.searchQueries) ? route.searchQueries : [])
            .map(q => normalizeSearchQuery(q)).filter(Boolean);
        return verbatim.length ? verbatim.slice(0, 4)
            : [normalizeSearchQuery(route.standaloneQuery || rawQuery)].filter(Boolean);
    }
    const cleanQ = normalizeSearchQuery(rawQuery);
    if (!cleanQ) return [];

    const temporalPlan = planTemporalSearchQueries(cleanQ);
    const deterministic = buildDeterministicSearchQueries(cleanQ);

    const prompt = `You are an expert search engine query planner. Decompose the following user question into 1 to 4 focused web search queries to locate official first-party policies, documentation, and current factual records.\n\nUser Question:\n"${cleanQ}"\n\nReturn pure JSON with format: {"queries": ["query 1", "query 2"]}`;

    try {
        const parsed = await callGeminiJson(prompt, { maxOutputTokens: 300 });
        if (parsed && Array.isArray(parsed.queries) && parsed.queries.length > 0) {
            const planned = parsed.queries
                .map(q => normalizeSearchQuery(q))
                .filter(Boolean);
            if (planned.length > 0) {
                const merged = temporalPlan.isTimeSensitive && temporalPlan.queries.length > 0
                    ? [temporalPlan.queries[0], ...planned, ...temporalPlan.queries.slice(1)]
                    : planned;
                return Array.from(new Set(merged)).slice(0, 4);
            }
        }
    } catch (_) {}

    return deterministic;
}

function routerRoleIntent(route) {
    if (route?.source !== 'llm_router') return undefined;
    const office = route.slots?.office || {};
    if (!office.role || hasNamedPersonRoute(route)) return null;
    return { role: String(office.role).toLowerCase(), roleText: office.role, jurisdiction: office.jurisdiction || '', property: 'P39' };
}

function hasNamedPersonRoute(route) {
    if (!route || typeof route !== 'object') return false;
    if (route.answerScope === 'person_bio') return true;
    return Array.isArray(route.entities) && route.entities.some(e => e?.type === 'person' && String(e.name || '').trim());
}

export async function searchResearchSources(query, options = {}) {
    const timeoutMs = Number(options.timeoutMs) || RESEARCH_PROVIDER_MS;
    const scope = researchTimeoutSignal(timeoutMs, options.signal);
    const startedAt = Date.now();
    const results = [];
    const limit = Math.min(8, options.limit || 8);
    const topicOptions = { topicQuery: options.originalQuery || query, entities: options.entities || options.precomputedRoute?.entities };
    // A location-dependent turn grounded to a place must not admit
    // sources through the ungrounded original ("earthquake near me"):
    // that OR bypassed the place scope and let worldwide/relational
    // pages in. Other turns keep the original-query rescue.
    const groundedLocal = options.precomputedRoute?.locationDependent === true
        && options.originalQuery && options.originalQuery !== query;
    const relevant = () => dedupeSearchResults(results).filter(s => (assessSourceRelevance(query, s, topicOptions).relevant || (!groundedLocal && options.originalQuery && assessSourceRelevance(options.originalQuery, s, topicOptions).relevant)) && !isUnrelatedSoftwareIncident(options.originalQuery || query, s) && matchesComparisonAttribute(options.originalQuery || query, s));
    // Dedup by provider + normalized query (A2): the same provider must run
    // again for a refined query (official-docs / comparison subjects), while
    // an identical provider+query pair still runs only once.
    const executedProviders = new Set();
    const normalizeStageQuery = value => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ').replace(/[?!.]+$/u, '');
    const stage = async (entries, candidateQuery, budgetMs, stageName) => {
        if (scope.signal.aborted || budgetMs < 50) return;
        const dedupedEntries = entries.filter(([provider]) => {
            const key = `${provider}\u0000${normalizeStageQuery(candidateQuery)}`;
            if (executedProviders.has(key)) return false;
            executedProviders.add(key);
            return true;
        });
        if (!dedupedEntries.length) return;
        const stageScope = researchTimeoutSignal(budgetMs, scope.signal);
        let stop;
        const cancelled = new Promise(resolve => {
            stop = resolve;
            stageScope.signal.addEventListener('abort', stop, { once: true });
            if (stageScope.signal.aborted) resolve();
        });
        try {
            const jobs = dedupedEntries.map(async ([provider, search, overrides = {}]) => {
                const began = Date.now();
                let specificReason = '';
                try {
                    const items = await search(candidateQuery, {
                        limit, timeoutMs: budgetMs, signal: stageScope.signal,
                        precomputedRoute: options.precomputedRoute || null,
                        userLocation: options.userLocation || null,
                        originalQuery: options.originalQuery || query,
                        ...(options.timeZone ? { timeZone: options.timeZone } : {}),
                        onDiagnostic: diagnostic => {
                            specificReason = String(diagnostic.reason || 'provider_error');
                            if (!stageScope.signal.aborted) options.onDiagnostic?.({ stage: stageName, provider, reason: specificReason, ...(diagnostic.model ? { model: String(diagnostic.model) } : {}), durationMs: Date.now() - began });
                        },
                        ...overrides
                    });
                    if (stageScope.signal.aborted) return;
                    const discovered = Array.isArray(items) ? items.map(item => preserveDiscoveryMetadata(item, query)) : [];
                    results.push(...discovered);
                    // Keep bot_blocked / format_disabled / http_* instead of
                    // masking them as a generic no_results (B3).
                    options.onDiagnostic?.({ stage: stageName, provider, reason: discovered.length ? 'ok' : (specificReason || 'no_results'), resultCount: discovered.length, durationMs: Date.now() - began });
                } catch (error) {
                    if (stageScope.signal.aborted) return;
                    const errStatus = Number(error?.upstreamStatus || error?.httpStatus) || Number(/\b(4\d\d|5\d\d)\b/.exec(String(error?.message || ''))?.[1]) || 0;
                    options.onDiagnostic?.({ stage: stageName, provider, reason: errStatus ? `http_${errStatus}` : (error?.code ? String(error.code) : 'provider_error'), resultCount: 0, durationMs: Date.now() - began });
                }
            });
            await Promise.race([Promise.allSettled(jobs), cancelled]);
            if (stageScope.signal.aborted && !options.signal?.aborted) options.onDiagnostic?.({ stage: stageName, provider: stageName, reason: 'timeout', durationMs: budgetMs });
        } finally { stageScope.signal.removeEventListener('abort', stop); stageScope.abort(); stageScope.dispose(); }
    };
    try {
        // Broad web indexes lead. News indexes cannot substitute a flood of headlines
        // for answer-bearing general results, especially on conceptual software questions.
        const generalProviders = [];
        const groundingBudget = options.groundingBudget && typeof options.groundingBudget === 'object' ? options.groundingBudget : null;
        if (!options.disableGrounding && process.env.SEARCH_GEMINI_GROUNDING_FREE_ALLOWANCE === 'true' && hasGeminiKey(options.customGeminiKey)
            && (!groundingBudget || Number(groundingBudget.remaining) > 0)) {
            if (groundingBudget) groundingBudget.remaining = Math.max(0, Number(groundingBudget.remaining) - 1);
            generalProviders.push(['gemini_grounding', async (q, cfg) => {
                // One grounded attempt per research query (groundingBudget
                // caps queries per run); model/tool-variant retries inside
                // searchGeminiGrounding would multiply billed calls.
                const res = await searchGeminiGrounding(q, { ...cfg, customGeminiKey: options.customGeminiKey, maxAttempts: 1 });
                return res?.results || [];
            }]);
        }
        if (!options.disablePaidSearch && getSerperApiKey()) {
            generalProviders.push(['serper', searchSerper]);
        }
        if (!options.disablePaidSearch && shouldIncludeExaProvider()) {
            generalProviders.push(['exa', searchExa]);
        }
        if (!options.disablePaidSearch && isTavilyEnabled() && getTavilyApiKey()) {
            generalProviders.push(['tavily', searchTavily]);
        }
        if (!options.disablePaidSearch && isJinaReaderEnabled() && getJinaApiKey()) {
            generalProviders.push(['jina_search', searchJina]);
        }
        if (!options.disablePaidSearch && isTinyFishEnabled() && getTinyFishApiKey()) {
            generalProviders.push(['tinyfish_search', searchTinyFish]);
        }
        generalProviders.push(['structured_verticals', (q, cfg) => searchStructuredVerticals(q, { ...cfg, route: options.precomputedRoute || null })]);
        // Officeholder provider from route office slots only.
        if (routerRoleIntent(options.precomputedRoute)) {
            generalProviders.push(['government_role', searchGovernmentRole]);
        }
        const entityList = Array.isArray(options.entities) && options.entities.length
            ? options.entities
            : (Array.isArray(options.precomputedRoute?.entities) ? options.precomputedRoute.entities : []);
        const primaryEntity = entityList.find(e => e?.name && e.type === 'person') || entityList[0];
        const isLongQuestion = query.split(/\s+/).length > 5 || /^(?:who|what|when|where|why|how|which)\b/i.test(query);
        const wikiQuery = (primaryEntity?.name && isLongQuestion)
            ? [primaryEntity.name, primaryEntity.roleOrContext].filter(Boolean).join(' ').trim()
            : query;
        // Bing News RSS and SearXNG (self-hosted or public pool) run in the
        // general stage, not only as a late supplement (A6). Public SearXNG
        // may still refuse JSON from datacenter egress; diagnostics say so.
        generalProviders.push(['duckduckgo', searchDuckDuckGoHtml], ['searxng', searchSearXNGRacer], ['bing_news', searchBingNewsRss], ['wikipedia', (_, cfg) => searchWikipedia(wikiQuery, { ...cfg, limit: 3 })]);
        const wikidataQuery = String(primaryEntity?.name || query)
            .replace(/^(?:who|what)\s+(?:is|are|was|were)\s+/i, '')
            .replace(/\s+(?:and\s+)?(?:what\s+is\s+)?(?:his|her|their|its)?\s*(?:latest|recent|current|today'?s?)?\s*(?:news|updates?|biography|bio|profile|career|personal\s+life|works?|overview|facts?|controversies|net\s+worth|age|height|wife|husband|family|20\d{2}).*$/i, '')
            .replace(/[?!.,]+$/u, '')
            .trim();
        if (wikidataQuery && (primaryEntity?.name || !/\b(?:latest|today|breaking|headlines?|news\s+today)\b/i.test(options.originalQuery || query))) {
            generalProviders.push(['wikidata', (_, cfg) => searchWikidata(wikidataQuery, { ...cfg, limit: 2 })]);
        }
        const comparisonCandidates = buildComparisonSearchQueries(query); for (const [index, candidate] of comparisonCandidates.entries()) {
            generalProviders.push([`wikipedia_subject_${index + 1}`, (_, config) => searchWikipedia(candidate.replace(/\s+overview\s+features\s+specs$/i, ''), { ...config, limit: 1 })], [`searxng_subject_${index + 1}`, (_, config) => searchSearXNGRacer(candidate, config)]);
            if (comparisonCandidates.length >= 2 && /\b(?:latest|recent|new|20\d{2}|releases?|released|launch(?:ed|es)?)\b/i.test(options.originalQuery || query)) {
                generalProviders.push([`google_news_subject_${index + 1}`, (_, config) => searchGoogleNewsRss(candidate, { ...config, decodeUrls: true, limit: 4 })]);
            }
        }
        const hint = options.precomputedRoute?.verticalHint || '';
        const hintMap = {
            technology: 'technology',
            vehicles: 'vehicles',
            history: 'history',
            weather: 'weather',
            finance: 'finance',
            sports: 'sports',
            disasters: 'disasters',
            places: 'tourism_food_places'
        };
        const routerRoute = ['llm_router', 'local_current_resume', 'local_event_resume'].includes(options.precomputedRoute?.source) ? options.precomputedRoute : null;
        // Vertical category is route-only provider selection: hint,
        // structured verticals, required tools and slots from the
        // router decision. No inferCategory/keyword fallback — a
        // router-down search simply runs the general providers.
        const verticalCategory = routerRoute
            ? ((hint && hint !== 'general' && hintMap[hint]) ? hintMap[hint]
                : (routerRoute.structuredVerticals || []).includes('weather') || routerRoute.requiredTools?.includes('weather') ? 'weather'
                : (routerRoute.structuredVerticals || []).includes('finance') || routerRoute.requiredTools?.includes('markets') ? 'finance'
                : (routerRoute.structuredVerticals || []).includes('sports') ? 'sports'
                : (routerRoute.structuredVerticals || []).includes('disasters') ? 'disasters'
                : (routerRoute.structuredVerticals || []).includes('places') ? 'tourism_food_places'
                : routerRoute.requiredTools?.includes('context7_docs') ? 'technology'
                : 'general_live_web')
            : 'general_live_web';
        const slotOptions = options.precomputedRoute?.slots ? { slots: options.precomputedRoute.slots } : {};
        const unwrapVertical = r => Array.isArray(r) ? r : (Array.isArray(r?.results) ? r.results : []); if (verticalCategory === 'technology') generalProviders.push(['tech_vertical', async (q, cfg) => unwrapVertical(await searchTechSources(q, cfg))]);
        else if (verticalCategory === 'vehicles') generalProviders.push(['vehicles_vertical', async (q, cfg) => unwrapVertical(await searchVehicleSources(q, { ...cfg, ...slotOptions }))]);
        else if (verticalCategory === 'conflicts_geopolitics') generalProviders.push(['affairs_vertical', async (q, cfg) => unwrapVertical(await searchGeopoliticsAndAffairs(q, cfg))]);
        else if (verticalCategory === 'history') generalProviders.push(['history_vertical', async (q, cfg) => unwrapVertical(await searchHistoryAndReference(q, cfg))]);
        else if (verticalCategory === 'transportation_itineraries') generalProviders.push(['itinerary_vertical', async (q, cfg) => unwrapVertical(await searchTransportAndItineraries(q, cfg))]);
        else if (verticalCategory === 'weather') generalProviders.push(['weather_vertical', async (q, cfg) => (await searchWeather(q, { ...cfg, ...slotOptions }))?.results || []]);
        else if (verticalCategory === 'crypto' || verticalCategory === 'finance') { if (verticalCategory === 'crypto') generalProviders.push(['crypto_vertical', async (q, cfg) => unwrapVertical(await searchCrypto(q, { ...cfg, ...slotOptions }))]);
            generalProviders.push(['fx_vertical', async (q, cfg) => unwrapVertical(await searchExchangeRate(q, cfg))]);
            generalProviders.push(['finance_vertical', async (q, cfg) => unwrapVertical(await searchYahooFinanceQuotes(q, cfg))]);
        } else if (verticalCategory === 'sports') generalProviders.push(['sports_vertical', async (q, cfg) => unwrapVertical(await searchSports(q, { ...cfg, ...slotOptions }))]);
        else if (verticalCategory === 'disasters') generalProviders.push(['disasters_vertical', async (q, cfg) => unwrapVertical(await searchDisasters(q, cfg))]);
        else if (verticalCategory === 'tourism_food_places') generalProviders.push(['places_vertical', async (q, cfg) => unwrapVertical(await searchTourismFoodPlaces(q, cfg))]);
        // No named-asset keyword list: a price query probes the crypto
        // catalog dynamically and only an exact asset match contributes.
        if (!['crypto', 'weather', 'sports', 'disasters'].includes(verticalCategory)
            && routerRoute
            && (routerRoute.requiredTools?.includes('markets') || routerRoute.slots?.assetOrTicker)) {
            generalProviders.push(['crypto_probe', async (q, cfg) => unwrapVertical(await searchCrypto(q, { ...cfg, ...slotOptions, requireExactAsset: true }))]);
        }
        // Docs refinement: route field when routed; keyword arg-parser is router-down fallback only.
        const docsQuery = routerRoute ? Boolean(routerRoute.requiredTools?.includes('context7_docs')) : isTechnicalDocumentationQuery(options.originalQuery || query);
        const queryLooksCurrentNews = /\b(?:latest|today|tonight|yesterday|breaking|headlines?|news|updates?|current|recent)\b/i.test(options.originalQuery || query);
        const isCurrentOrExecutiveQuery = !docsQuery && (
            Boolean(routerRoute && ['current', 'recent'].includes(routerRoute.temporal?.freshness || routerRoute.freshness))
            || (!routerRoute && queryLooksCurrentNews)
        );
        if (isCurrentOrExecutiveQuery && !['weather', 'sports', 'disasters', 'history'].includes(verticalCategory)) {
            const isRoundupQuery = /\b(?:latest|today|breaking|top)\b[\s\w]{0,20}\b(?:news|headlines?|updates?)\b/i.test(options.originalQuery || query);
            generalProviders.push(['google_news', searchGoogleNewsRss, { decodeUrls: true, limit: isRoundupQuery ? Math.max(limit, 12) : limit }]);
            if (isBlueskyConfigured()) {
                generalProviders.push(['bluesky', searchBlueskyPosts]);
            }
        }
        const isStructuredVertical = ['weather', 'crypto', 'finance', 'disasters'].includes(verticalCategory);
        await stage(generalProviders, query, generalStageBudgetMs(timeoutMs, isStructuredVertical), 'general_search');
        const direct = relevant().filter(item => !isGoogleNewsWrapper(item.url) && !/wikipedia\.org|wikidata\.org/i.test(item.url));
        const docs = routerRoute ? Boolean(routerRoute.requiredTools?.includes('context7_docs')) : isTechnicalDocumentationQuery(options.originalQuery || query);
        const hasPrimary = direct.some(item => isDirectPrimarySource(options.originalQuery || query, item.domain || getDomainFromUrl(item.url), item.title));
        const remaining = timeoutMs - (Date.now() - startedAt);
        const hasStructuredPublicApi = relevant().some(item => item.qualitySignals?.includes('free_public_api') || ['free_weather', 'free_crypto_price', 'free_fx', 'financial_market', 'free_disaster_event'].includes(item.sourceType));
        if (!hasStructuredPublicApi && (direct.length < 2 || (comparisonCandidates.length >= 2 && direct.length < 4) || (docs && !hasPrimary))) {
            if (comparisonCandidates.length >= 2 && !docs) {
                for (const [index, candidate] of comparisonCandidates.slice(0, 4).entries()) {
                    const leftMs = timeoutMs - (Date.now() - startedAt);
                    if (leftMs < 250 || scope.signal.aborted) break;
                    await stage([
                        [`duckduckgo_subject_${index + 1}`, (_, config) => searchDuckDuckGoHtml(candidate, config)],
                        [`google_news_subject_${index + 1}`, (_, config) => searchGoogleNewsRss(candidate, { ...config, decodeUrls: true, limit: 4 })]
                    ], candidate, Math.min(leftMs, Math.floor(remaining * 0.45)), `comparison_subject_${index + 1}`);
                }
            }
            if (docs) {
                await stage([['duckduckgo', searchDuckDuckGoHtml], ['searxng', searchSearXNGRacer]], buildOfficialDocumentationQuery(query), Math.max(0, timeoutMs - (Date.now() - startedAt)), 'official_documentation');
            } else {
                await stage([
                    ['google_news', searchGoogleNewsRss, { decodeUrls: true }],
                    ['bing_news', searchBingNewsRss], ['gdelt', searchGdeltNews], ['searxng', searchSearXNGRacer]
                ], query, Math.max(0, timeoutMs - (Date.now() - startedAt)), 'supplementary_news');
            }
        }
        const ranked = rankSources(options.originalQuery || query, relevant(), { route: routerRoute });
        if (docs) ranked.sort((a, b) => Number(b.authorityTier === 0) - Number(a.authorityTier === 0));
        return ranked.slice(0, limit);
    } finally { scope.abort(); scope.dispose(); }
}

export async function runWebResearch(query, options = {}) {
    // Bound Gemini grounding attempts across the whole research run (B1):
    // at most two grounded searches, however many queries the engine plans.
    const groundingBudget = options.groundingBudget || { remaining: 2 };
    return runResearch(query, { maxModelCalls: 4, productionMode: true, fluentSynthesis: true, ...options, groundingBudget }, {
        search: (candidate, config) => cachedResearchSearch(candidate, { ...config, retrievalOnly: true }, searchResearchSources),
        integrations: retrieveIntegrationEvidence,
        extract: crawlArticleBody
    });
}

export async function handleStreamingWebRag(req, res, { rawQuery, limit = 8, customGeminiKey = '', customGroqKey = '' }) {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
    });
    res.flushHeaders?.();
    const controller = new AbortController();
    const streamStartedAt = Date.now();
    const requestBudgetMs = Math.min(RESEARCH_LIMITS.TOTAL_MS, Math.max(1000, Number(req.body?.timeoutMs) || RESEARCH_LIMITS.TOTAL_MS));
    let clientDisconnected = false;
    let terminalSent = false;
    let lastSources = [];
    let partialText = '';
    const streamGuardTimer = setTimeout(() => {
        if (!controller.signal.aborted) controller.abort(new DOMException('Streaming research hard deadline reached', 'TimeoutError'));
        // Do not wait for an uncooperative scraper or provider to settle.
        finishIncomplete();
        if (!clientDisconnected && !res.destroyed && !res.writableEnded) res.end();
    }, requestBudgetMs);
    const abort = () => { clientDisconnected = true; controller.abort(); };
    const close = () => { if (!res.writableEnded) abort(); };
    req.on?.('aborted', abort);
    res.on?.('close', close);
    const compactStreamSources = list => Array.isArray(list) ? list.map(item => {
        if (!item || typeof item !== 'object') return item;
        const { fullArticleText: _fat, extract: _ext, fullArticleContent: _fac, ...rest } = item;
        return rest;
    }) : list;
    const send = (event, data) => {
        if (clientDisconnected || res.destroyed || res.writableEnded || terminalSent || (controller.signal.aborted && event !== 'done')) return;
        if (event === 'sources' && Array.isArray(data?.sources)) lastSources = data.sources;
        if (event === 'token') partialText += String(data?.token || '');
        // Backpressure: drop coalescible progress events when the
        // client is >1 MiB behind; terminal events never drop.
        if ((Number(res.writableLength) || 0) > 1024 * 1024
            && ['token', 'delta', 'status', 'ping', 'thinking'].includes(event)) return;
        let payload = data;
        if (data && typeof data === 'object' && (event === 'sources' || event === 'done')) {
            payload = {
                ...data,
                ...(Array.isArray(data.sources) ? { sources: compactStreamSources(data.sources) } : {}),
                ...(Array.isArray(data.results) ? { results: compactStreamSources(data.results) } : {})
            };
        }
        res.write('event: ' + event + '\ndata: ' + JSON.stringify(normalizeReplyPayload(payload)) + '\n\n');
        if (event === 'done') terminalSent = true;
        if (typeof res.flush === 'function') res.flush();
    };
    const finishIncomplete = () => {
        if (!terminalSent && !clientDisconnected && !res.destroyed && !res.writableEnded) {
            send('done', { success: Boolean(partialText.trim()),
                content: partialText.trim() || 'The research request ended before enough evidence could be verified. Please try again.',
                sources: lastSources, results: lastSources, answerStatus: partialText.trim() ? 'partial' : 'unavailable',
                verified: false, provenance: lastSources.length ? 'synthesis_fallback' : 'no_sources',
                fallback: true, error: { code: controller.signal.aborted ? 'timeout' : 'research_unavailable' } });
        }
    };
    const heartbeat = setInterval(() => {
        if (!controller.signal.aborted && !res.writableEnded && (Number(res.writableLength) || 0) <= 1024 * 1024) res.write(': heartbeat\n\n');
    }, 10000);

    let resolvedVisuals = null;
    let entityEmitted = false;

    // A client-supplied precomputedRoute is forged input, never trusted:
    // only the server-side semantic router below may produce one.
    let precomputedRoute = null;
    const contextTurns = sanitizeModelHistory(req.body?.context);
    if (!precomputedRoute && isLlmRouterEnabled() && (hasGeminiKey() || Boolean(getGroqApiKey()) || customGeminiKey || customGroqKey)) {
        const routed = await routeWithLlm(rawQuery, {
            context: contextTurns,
            webMode: 'force',
            isWebForced: true,
            activeModel: req.body?.selectedModel || '',
            modelKnowledgeCutoff: getModelKnowledgeCutoff(req.body?.selectedModel || ''),
            customGeminiKey,
            customGroqKey,
            signal: controller.signal,
            timeoutMs: Math.min(2500, Math.max(100, Math.floor(requestBudgetMs * 0.15))),
            cacheScope: req.headers?.['x-session-id'] || ''
        }).catch(() => null);
        if (routed?.source === 'llm_router') precomputedRoute = routed;
    }
    // Entity visuals resolve from the router standalone query (the
    // follow-up/officeholder/career rewrite gate is gone).
    void resolveEntityVisuals(precomputedRoute?.standaloneQuery || rawQuery, { signal: controller.signal })
        .then(visuals => {
            if (visuals?.entity && !controller.signal.aborted) resolvedVisuals = visuals;
            return visuals;
        })
        .catch(() => null);
    try {
        await runWebResearch(precomputedRoute?.standaloneQuery || rawQuery, {
            limit, customGeminiKey, customGroqKey,
            context: contextTurns,
            precomputedRoute,
            timeZone: req.body?.timeZone,
            userLocation: normalizeUserLocation(req.body?.userLocation || req.body?.location),
            skipCache: req.body?.skipCache === true,
            forceLive: req.body?.forceLive === true,
            deepResearch: req.body?.deepResearch === true,
            forceReasoning: req.body?.forceReasoning === true || req.body?.preferences?.forceReasoning === true,
            skipAutoDeepCrawl: req.body?.skipAutoDeepCrawl === true || req.body?.deepResearch !== true,
            selectedModel: req.body?.selectedModel,
            preferences: req.body?.preferences,
            timeoutMs: Math.max(1, requestBudgetMs - (Date.now() - streamStartedAt) - 100),
            signal: controller.signal,
            onEvent: async (event, data) => {
                if (event === 'entity') {
                    const nextEntity = data?.entity || resolvedVisuals?.entity || null;
                    const nextWorks = (Array.isArray(data?.notableWorks) && data.notableWorks.length)
                        ? data.notableWorks
                        : (resolvedVisuals?.notableWorks || []);
                    if (nextEntity) {
                        resolvedVisuals = { entity: nextEntity, notableWorks: nextWorks };
                        data.entity = nextEntity;
                        data.notableWorks = nextWorks;
                        entityEmitted = true;
                    }
                }
                if (event === 'token' && !entityEmitted && resolvedVisuals?.entity) {
                    send('entity', {
                        entity: resolvedVisuals.entity,
                        notableWorks: resolvedVisuals.notableWorks || []
                    });
                    entityEmitted = true;
                }
                if (event === 'done') {
                    const visuals = resolvedVisuals;
                    const expectedType = data?.research?.plan?.entities?.[0]?.type || '';
                    const visualTypes = visuals?.entity?.mediaVerification?.wikidataTypes?.length
                        ? visuals.entity.mediaVerification.wikidataTypes
                        : (visuals?.entity?.type ? [visuals.entity.type] : []);
                    const alignment = expectedType && visualTypes.length
                        ? verifyWikidataTypeAlignment({ expectedType, actualTypes: visualTypes })
                        : { aligned: true };
                    if (!data.entity && visuals?.entity && alignment.aligned) {
                        data.entity = visuals.entity;
                        data.notableWorks = visuals.notableWorks || [];
                    }
                }
                send(event, data);
            }
        });
    } catch {
        // Finalize below, even when the server's own deadline caused abort.
    } finally {
        finishIncomplete();
        clearTimeout(streamGuardTimer);
        clearInterval(heartbeat);
        req.removeListener?.('aborted', abort);
        res.removeListener?.('close', close);
        if (!res.writableEnded) res.end();
    }
}

function applySearchDlpGuard(res, queryText) {
    if (process.env.DLP_ENABLED === 'false') {
        return { blocked: false, text: String(queryText || '').trim() };
    }
    const raw = String(queryText || '').trim();
    if (!raw) return { blocked: false, text: raw };

    const scanStart = Date.now();
    const result = scanDlp(raw);
    const durationMs = Date.now() - scanStart;

    console.log(JSON.stringify({
        tag: 'DLP',
        direction: 'in',
        channel: 'search',
        action: result.decision,
        ruleCount: result.findings.length,
        categories: result.findings.map(f => f.category),
        durationMs
    }));

    if (result.decision === 'BLOCK') {
        const topCategory = result.findings[0]?.category || 'credential';
        res.status(400).json({
            success: false,
            code: 'dlp_violation',
            category: topCategory,
            error: {
                code: 'dlp_violation',
                category: topCategory,
                message: 'Search query blocked due to detected credentials.'
            },
            results: []
        });
        return { blocked: true, text: raw };
    }

    return { blocked: false, text: result.sanitizedText };
}

export default withRequestLifecycle(handler);
async function handler(req, res) {
    // Realtime policy: every search/fetch is processed live; no cached reuse.
    if (req.body && typeof req.body === 'object') { req.body.skipCache = true; req.body.forceLive = true; }
    if (typeof res.json === 'function') {
        const sendJson = res.json.bind(res);
        res.json = payload => sendJson(
            req.body?.task === 'web_fetch' || req.body?.action === 'web_fetch'
                ? payload : normalizeReplyPayload(payload)
        );
    }
    // Anonymous MCP web_search/web_fetch (and the equivalent public
    // task=web_fetch shape, which would otherwise bypass the MCP limit)
    // stay open to everyone when JARVIS_MCP_TOKEN is unset, but at a
    // stricter per-IP limit in their own bucket: they are a
    // general-purpose search/fetch proxy for arbitrary clients, not just
    // this app's UI. Authenticated MCP keeps the normal route limit.
    const mcpToolName = String(req.body?.params?.name || req.body?.name || '').trim();
    const isAnonWebTool = !getGateStatus(req, 'mcp').authenticated && (
        (isMcpRequestBody(req.body) && (mcpToolName === 'web_search' || mcpToolName === 'web_fetch'))
        || req.body?.task === 'web_fetch' || req.body?.action === 'web_fetch'
    );
    const guard = applyApiSecurity(req, res, {
        methods: ['POST'],
        routeKey: isAnonWebTool ? `search:anon-web-tool:${mcpToolName || 'web_fetch'}` : 'search',
        maxBodyBytes: 10 * 1024 * 1024,
        rateLimit: { max: isAnonWebTool ? MCP_ANON_WEB_TOOL_RATE_MAX : 60, windowMs: 60 * 1000 },
        // Public search needs no token. MCP protocol requests multiplexed
        // onto this route are gated only when JARVIS_MCP_TOKEN is set.
        gate: isMcpRequestBody(req.body) ? 'mcp' : 'public'
    });
    if (guard.handled) return;

    const isToolsList = req.body?.method === 'tools/list' || req.body?.action === 'mcp_list_tools' || req.body?.type === 'tools/list';
    const isMcpProtocolOnly = isMcpProtocolMethod(req.body?.method)
        && req.body?.method !== 'tools/list' && req.body?.method !== 'tools/call';
    if (!isToolsList && !isMcpProtocolOnly && !isLiveSearchEnabled()) {
        if (req.body?.stream === true) {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-transform',
                Connection: 'keep-alive',
                'X-Accel-Buffering': 'no'
            });
            res.write(`event: done\ndata: ${JSON.stringify({ ...LIVE_SEARCH_DISABLED_RESPONSE, content: 'Live search is disabled by server configuration.', sources: [], answerStatus: 'unavailable', verified: false, provenance: 'no_sources', fallback: true })}\n\n`);
            return res.end();
        }
        const disabledPayload = { ...LIVE_SEARCH_DISABLED_RESPONSE, sources: [] };
        return res.status(200).json(req.body?.jsonrpc === '2.0' && Object.prototype.hasOwnProperty.call(req.body, 'id')
            ? { jsonrpc: '2.0', id: req.body.id, result: { content: [{ type: 'text', text: JSON.stringify(disabledPayload) }], isError: true } }
            : disabledPayload);
    }

    if (req.body?.action === 'person_photo') {
        const query = String(req.body?.query || '').trim();
        if (!query || query.length > 180) return res.status(400).json({ success: false, error: { code: 'invalid_query', message: 'A short person lookup is required.' } });
        const safety = inspectInputSafety(query, { channel: 'search' });
        if (!safety.safe) return res.status(200).json({ success: true, entity: null });
        const dlp = applySearchDlpGuard(res, query);
        if (dlp.blocked) return;
        const rawResolved = String(req.body?.resolvedName || '').trim().slice(0, 120);
        const rawContext = String(req.body?.contextHint || '').trim().slice(0, 80);
        const safeResolved = rawResolved && inspectInputSafety(rawResolved, { channel: 'search' }).safe ? scanDlp(rawResolved, { maskPii: false, redactCredentials: true }).sanitizedText : '';
        const safeContext = rawContext && inspectInputSafety(rawContext, { channel: 'search' }).safe ? scanDlp(rawContext, { maskPii: false, redactCredentials: true }).sanitizedText : '';
        const result = await resolvePersonPhoto(dlp.text, { reference: req.body?.reference, resolvedName: safeResolved, contextHint: safeContext });
        return res.status(200).json({ success: true, entity: result?.entity || null, notableWorks: [] });
    }

    const rawGemini = String(
        req?.headers?.['x-gemini-api-key'] ||
        req?.headers?.['x-goog-api-key'] ||
        req?.headers?.['x-byok-gemini'] ||
        req?.body?.customKeys?.geminiKey ||
        req?.body?.customKeys?.gemini ||
        ''
    ).trim();
    const customGemini = unsealSecret(rawGemini);

    const rawGroq = String(
        req?.headers?.['x-groq-api-key'] ||
        req?.headers?.['x-byok-groq'] ||
        req?.body?.customKeys?.groqKey ||
        req?.body?.customKeys?.groq ||
        ''
    ).trim();
    const customGroq = unsealSecret(rawGroq);

    const isJsonRpc = req.body?.jsonrpc === '2.0' && Object.prototype.hasOwnProperty.call(req.body, 'id');
    const mcpReply = (payload, status = 200) => res.status(status).json(
        isJsonRpc ? { jsonrpc: '2.0', id: req.body.id, result: payload } : payload
    );

    // MCP protocol handshake/liveness/discovery (initialize, ping,
    // notifications/*, prompts/list, resources/list) and JSON-RPC
    // method-not-found for unknown MCP methods. The dedicated
    // /api/mcp endpoint is the fast path; this keeps the legacy
    // multiplex spec-compliant too.
    if (isMcpProtocolOnly || (req.body?.jsonrpc === '2.0' && typeof req.body?.method === 'string' && req.body.method.includes('/')
        && req.body.method !== 'tools/list' && req.body.method !== 'tools/call')) {
        const { status, payload } = await handleMcpMessage(req.body, {
            tools: MCP_TOOL_DEFINITIONS,
            callTool: async () => ({ isError: true, content: [{ type: 'text', text: 'Use tools/call.' }] })
        });
        if (payload === null) return res.status(status).end();
        return res.status(status).json(payload);
    }

    // MCP: tools/list discovery endpoint
    if (req.body?.method === 'tools/list' || req.body?.action === 'mcp_list_tools' || req.body?.type === 'tools/list') {
        return mcpReply({ tools: MCP_TOOL_DEFINITIONS });
    }

    // MCP: tools/call execution endpoint
    if (req.body?.method === 'tools/call' || req.body?.action === 'mcp_call_tool' || req.body?.type === 'tools/call') {
        const toolName = String(req.body?.params?.name || req.body?.name || '').trim();
        const args = Object.hasOwn(req.body.params || {}, 'arguments')
            ? req.body.params.arguments : req.body.args ?? req.body.arguments ?? {};
        const webMode = String(req.body.webMode || req.body.preferences?.webMode || '').trim().toLowerCase();
        if (toolName === 'web_search' || toolName === 'web_fetch') {
            // Keep the legacy q and query aliases for the two web tools.
            const field = toolName === 'web_search' ? 'query' : 'url';
            const alias = toolName === 'web_search' ? args?.q : args?.query;
            const error = mcpInputError(toolName, alias && !args[field] ? { ...args, [field]: alias } : args, webMode);
            if (error) return mcpReply({ isError: true, content: [{ type: 'text', text: error }] });
        }

        if (toolName === 'web_search') {
            // Same 500-char cap as the main search path: MCP/streaming
            // queries were unbounded into safety/DLP scans and providers.
            const q = normalizeSearchQuery(args.query || args.q || '');
            const safety = inspectInputSafety(q, { channel: 'search' });
            if (!safety.safe) {
                return mcpReply({
                    content: [{ type: 'text', text: safety.refusalMessage }],
                    guardrailBlocked: true,
                    guardrailCategory: safety.category,
                    isError: true
                });
            }
            const dlpCheck = applySearchDlpGuard(res, q);
            if (dlpCheck.blocked) return;
            const lim = clampInt(args.limit, 8, 1, 20);
            try {
                // Retrieval-only: MCP web_search returns result rows,
                // so skip Gemini planning/grounding/enhancement and
                // deep-crawling every result page (the ~8s stack).
                const search = await runVerifiedWebSearch(dlpCheck.text, { limit: lim, retrievalOnly: true, skipAutoDeepCrawl: true, signal: currentRequestSignal() });
                const safeResults = filterSearchResultsSafety(search?.results || []);
                return mcpReply({
                    content: [{ type: 'text', text: JSON.stringify(safeResults, null, 2) }],
                    isError: false
                });
            } catch (err) {
                return mcpReply({
                    content: [{ type: 'text', text: 'Web search failed. Please try again.' }],
                    isError: true
                });
            }
        }
        if (toolName === 'web_fetch') {
            const fetchUrl = String(args.url || args.query || '').trim();
            if (isBlockedSafetyDomain(fetchUrl)) {
                return mcpReply({
                    content: [{ type: 'text', text: 'I cannot fetch content from explicit adult, gore, or hate domains.' }],
                    guardrailBlocked: true,
                    isError: true
                });
            }
            const extracted = await crawlArticleBody(fetchUrl, { timeoutMs: 8000, signal: currentRequestSignal() }).catch(() => null);
            const textContent = extracted?.bodyText || '';
            return mcpReply({
                content: [{ type: 'text', text: textContent }],
                isError: !textContent
            });
        }
        const queryLikeText = normalizeSearchQuery(args?.query || args?.question || args?.place || args?.location || args?.word || '');
        // Preserve non-object args so downstream validation rejects them.
        const cappedArgs = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : args;
        if (cappedArgs && typeof cappedArgs === 'object') {
            for (const field of ['query', 'question', 'place', 'location', 'word', 'q']) {
                if (typeof cappedArgs[field] === 'string') cappedArgs[field] = normalizeSearchQuery(cappedArgs[field]);
            }
        }
        if (queryLikeText) {
            const safety = inspectInputSafety(queryLikeText, { channel: 'search' });
            if (!safety.safe) {
                return mcpReply({
                    content: [{ type: 'text', text: safety.refusalMessage }],
                    guardrailBlocked: true,
                    guardrailCategory: safety.category,
                    isError: true
                });
            }
        }
        const delegated = await executeMcpToolCall(toolName, cappedArgs, { signal: currentRequestSignal(), webMode });
        if (delegated.isError && String(delegated.content?.[0]?.text || '').startsWith('Unknown MCP tool:')) {
            return mcpReply({
                content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
                isError: true
            }, 400);
        }
        return mcpReply(delegated);
    }

    // ChatGPT-Style Streaming RAG endpoint
    if (req.body?.stream === true) {
        const rawQ = normalizeSearchQuery(req.body?.query || req.body?.q || req.body?.url || '');
        if (!rawQ) return res.status(400).json({ success: false, error: { code: 'invalid_request', message: 'Query is required.' }, results: [] });
        const streamSafety = inspectInputSafety(rawQ, { channel: 'search' });
        if (!streamSafety.safe) {
            res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache, no-transform');
            res.setHeader('Connection', 'keep-alive');
            const refusal = streamSafety.refusalMessage;
            res.write(`event: token\ndata: ${JSON.stringify({ token: refusal })}\n\n`);
            res.write(`event: done\ndata: ${JSON.stringify({ content: refusal, response: refusal, sources: [], answerStatus: 'complete', verified: false, guardrailBlocked: true, guardrailCategory: streamSafety.category })}\n\n`);
            return res.end();
        }
        const dlpCheck = applySearchDlpGuard(res, rawQ);
        if (dlpCheck.blocked) return;
        const limit = clampInt(req.body?.limit || req.body?.maxResults, 8, 1, 20);
        // Route the raw query; location grounding happens downstream in
        // research (userLocation is forwarded there), not before routing.
        return handleStreamingWebRag(req, res, { rawQuery: dlpCheck.text, limit, customGeminiKey: customGemini, customGroqKey: customGroq });
    }

    if (req.body?.task === 'web_fetch' || req.body?.action === 'web_fetch') {
        const fetchUrl = String(req.body?.url || req.body?.query || '').trim();
        if (!fetchUrl) {
            return res.status(400).json({ success: false, error: 'url is required for web_fetch.' });
        }
        if (isBlockedSafetyDomain(fetchUrl)) {
            return res.status(200).json({
                success: false,
                guardrailBlocked: true,
                error: { code: 'safety_blocked', message: 'I cannot fetch content from explicit adult, gore, or hate domains.' },
                content: '',
                markdown: ''
            });
        }
        const extracted = await crawlArticleBody(fetchUrl, { timeoutMs: 8000, signal: currentRequestSignal() }).catch(() => null);
        if (!extracted?.bodyText) return res.status(502).json({ success: false, error: { code: 'extraction_unavailable', message: 'The page could not be read.' }, content: '', markdown: '' });
        return res.status(200).json({
            success: true,
            tool: 'web_fetch',
            url: fetchUrl,
            markdown: extracted.bodyText,
            content: extracted.bodyText
        });
    }

    if (req.body?.action === 'list_gemini_models') {
        const apiKey = getGeminiApiKey();
        if (!apiKey) return res.status(200).json({ success: false, error: 'No GEMINI_API_KEY configured' });
        try {
            const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models', { headers: { 'x-goog-api-key': apiKey } });
            const data = await r.json();
            const models = Array.isArray(data.models) ? data.models.map(m => m.name.replace(/^models\//, '')) : [];
            return res.status(200).json({ success: true, models, rawError: data.error || undefined });
        } catch (e) {
            return res.status(200).json({ success: false, error: String(e?.message || e) });
        }
    }

    const rawInputQuery = normalizeSearchQuery(req.body?.query || req.body?.q || req.body?.url || '');
    const searchSafety = inspectInputSafety(rawInputQuery, { channel: 'search' });
    if (!searchSafety.safe) {
        return res.status(200).json({
            success: true,
            guardrailBlocked: true,
            guardrailCategory: searchSafety.category,
            guardrailReason: searchSafety.reason,
            answer: searchSafety.refusalMessage,
            content: searchSafety.refusalMessage,
            results: [],
            sources: [],
            answerStatus: 'complete',
            verified: false
        });
    }
    const dlpCheck = applySearchDlpGuard(res, rawInputQuery);
    if (dlpCheck.blocked) return;
    const searchUserLocation = normalizeUserLocation(req.body?.userLocation || req.body?.location);
    const originalQuery = dlpCheck.text;
    const groundedInputQuery = applyLocationToSearchQuery(originalQuery, searchUserLocation).query || originalQuery;
    const contextTurns = sanitizeModelHistory(Array.isArray(req.body?.context) ? req.body.context : req.body?.turns);
    const incomingThreadState = req.body?.threadState || req.body?.ledger || null;
    const requestedMode = normalizeSearchMode(req.body?.mode || req.body?.searchMode || '');
    // Router decision first, before any query rewriting: explicit
    // rag/search modes are the user's live directive (webMode force),
    // auto/classify let the router decide. Under a router decision
    // the standalone query is used verbatim and the rewriter is a
    // no-op; legacy reformulation is router-down fallback only.
    const classification = await classifyRetrievalDecision(originalQuery, {
        context: contextTurns,
        countTowardGenerationBudget: true,
        customGeminiKey: customGemini,
        customGroqKey: customGroq,
        webMode: requestedMode === 'auto' || requestedMode === 'classify' ? 'auto' : 'force',
        isWebForced: requestedMode !== 'auto' && requestedMode !== 'classify',
        activeModel: req.body?.selectedModel || '',
        cacheScope: req.headers?.['x-session-id'] || ''
    }).catch(() => null);
    const llmRoute = classification?.llmRoute?.source === 'llm_router' ? classification.llmRoute : null;
    let resolvedQuery = groundedInputQuery;
    let rewrite;
    let query;
    if (llmRoute) {
        resolvedQuery = llmRoute.standaloneQuery || originalQuery;
        rewrite = { query: resolvedQuery, source: 'llm_router', searchQueries: llmRoute.searchQueries || [] };
        query = llmRoute.locationDependent
            ? (applyLocationToSearchQuery(resolvedQuery, searchUserLocation, { locationDependent: true }).query || resolvedQuery)
            : resolvedQuery;
    } else {
        const shouldRewriteRagFollowUp = contextTurns.length > 0 && needsContextualReformulation(groundedInputQuery, contextTurns);
        if (contextTurns.length > 0 && shouldRewriteRagFollowUp) {
            resolvedQuery = await reformulateQueryWithGroq(groundedInputQuery, contextTurns, { timeoutMs: 2000, threadState: incomingThreadState });
        }
        rewrite = (requestedMode === 'rag' && !shouldRewriteRagFollowUp)
            ? { query: groundedInputQuery, source: 'router_down_fallback' }
            : { ...buildSearchQueryRewrite(resolvedQuery, contextTurns, incomingThreadState), source: 'router_down_fallback' };
        query = applyLocationToSearchQuery(rewrite.query || resolvedQuery, searchUserLocation).query || rewrite.query || resolvedQuery;
    }
    if (!query) {
        return res.status(400).json({
            success: false,
            error: { code: 'invalid_request', message: 'Query is required.' },
            results: []
        });
    }

    try {

        const limit = clampInt(req.body?.limit || req.body?.maxResults, 8, 1, 20);
        const mode = requestedMode;
        if (mode === 'rag') {
            const visualController = new AbortController();
            let visuals = null;
            void resolveEntityVisuals(query, { signal: visualController.signal }).then(value => { visuals = value; }).catch(() => {});
            const search = await runWebResearch(query, {
                    answer: req.body?.answer !== false,
                    context: contextTurns,
                    precomputedRoute: llmRoute,
                    timeZone: req.body?.timeZone,
                    userLocation: searchUserLocation,
                    skipCache: req.body?.skipCache === true,
                    forceLive: req.body?.forceLive === true,
                    selectedModel: req.body?.selectedModel,
                    preferences: req.body?.preferences,
                    timeoutMs: Math.min(Number(req.body?.timeoutMs) || RESEARCH_LIMITS.TOTAL_MS, RESEARCH_LIMITS.TOTAL_MS),
                    customGeminiKey: customGemini,
                    customGroqKey: customGroq,
                    deepResearch: req.body?.deepResearch === true,
                    forceReasoning: req.body?.forceReasoning === true || req.body?.preferences?.forceReasoning === true,
                    skipAutoDeepCrawl: req.body?.skipAutoDeepCrawl === true || req.body?.deepResearch !== true
                });
            visualController.abort();
            const expectedRagType = search.research?.plan?.entities?.[0]?.type || '';
            const ragVisualTypes = visuals?.entity?.mediaVerification?.wikidataTypes?.length
                ? visuals.entity.mediaVerification.wikidataTypes
                : (visuals?.entity?.type ? [visuals.entity.type] : []);
            const ragAligned = expectedRagType && ragVisualTypes.length
                ? verifyWikidataTypeAlignment({ expectedType: expectedRagType, actualTypes: ragVisualTypes }).aligned
                : true;
            return res.status(200).json({
                ...search,
                entity: search.entity || (ragAligned ? (visuals?.entity || null) : null),
                notableWorks: (Array.isArray(search.notableWorks) && search.notableWorks.length) ? search.notableWorks : (ragAligned ? (visuals?.notableWorks || []) : []),
                query,
                originalQuery: originalQuery === query ? undefined : originalQuery,
                searchRewrite: rewrite,
                route: { route: 'live_required', category: 'web_rag', reasons: ['evidence_driven_research'] },
                searchRequired: true, searchSkipped: false, category: 'web_rag', provider: 'web_rag',
                answer: req.body?.answer !== false ? search.content : undefined,
                answerStatus: search.answerStatus,
                verified: search.verified === true && search.answerStatus === 'complete',
                answerProvider: search.verified === true ? 'web_rag_grounded' : search.answerStatus === 'partial' ? 'web_rag_partial' : 'web_rag_unverified',
                evidenceUsed: search.results.filter(s => search.facts?.some(fact => fact.sourceId === s.id)).map(s => ({ index: s.id, title: s.title, url: s.url })),
                embeddingEnhanced: false,
                rerankEnhanced: false,
                sourceCount: search.results.length,
                warnings: search.research?.warnings || [],
                timing: { totalMs: search.research?.elapsedMs || 0 }
            });
        }
        const route = await resolveRetrievalRoute(originalQuery || query,
            llmRoute ? {} : classifyFreeLiveIntent(originalQuery || query), {
            forceDecision: classification,
            precomputedRoute: llmRoute
        });
        if (mode === 'classify') {
            return res.status(200).json({
                success: true,
                query,
                originalQuery: originalQuery === query ? undefined : originalQuery,
                searchRewrite: rewrite,
                decision: classification?.decision,
                confidence: classification?.confidence,
                reason: classification?.reason,
                temporal: classification?.temporal,
                route,
                searchRequired: classification?.decision === 'needs_live_search',
                searchSkipped: classification?.decision === 'stable_answer',
                results: [],
                provider: 'classifier'
            });
        }
        if (mode === 'auto' && route.route === 'llm') {
            return res.status(200).json({
                success: true,
                query,
                originalQuery: originalQuery === query ? undefined : originalQuery,
                searchRewrite: rewrite,
                route,
                searchRequired: false,
                searchSkipped: true,
                ...buildSearchSkippedSummary(query, route)
            });
        }
        if (route.route === 'live_required') {
            const routerHint = llmRoute;
            if (route.category === 'government' || route.category === 'news' || route.category === 'web_search' || route.category === 'technical_documentation') {
                const searchTarget = rewrite.dateContext ? `${query} ${rewrite.dateContext}` : query;
                const search = await runVerifiedWebSearch(searchTarget, { limit, precomputedRoute: routerHint });
                return res.status(200).json({
                    success: true,
                    query,
                    originalQuery: originalQuery === query ? undefined : originalQuery,
                    searchRewrite: rewrite,
                    route,
                    searchRequired: true,
                    searchSkipped: false,
                    ...search,
                    category: search.category || route.category,
                    answerProvider: search.answerProvider || (search.answer ? 'public_source_result' : undefined),
                    answer: search.answer
                });
            }
            const search = await runFreeLiveSearch(query, route, { limit, precomputedRoute: routerHint });
            const unsupported = Boolean(search.unsupported);
            return res.status(200).json({
                success: !unsupported,
                disabled: false,
                query,
                originalQuery: originalQuery === query ? undefined : originalQuery,
                searchRewrite: rewrite,
                route,
                searchRequired: true,
                searchSkipped: false,
                error: unsupported
                    ? {
                        code: search.category === 'unsupported_free_live' ? 'unsupported_free_live' : 'clarification_required',
                        message: search.warnings?.[0] || 'No durable permanent-free live source is configured for this request.'
                    }
                    : undefined,
                ...buildSearchSummary(search.results || [], {
                    query,
                    provider: search.provider || 'free_public_sources',
                    publicSourceCount: search.publicSourceCount || 0,
                    geminiEnhanced: false,
                    warnings: search.warnings || []
                }),
                answerProvider: search.answerProvider || (search.provider === 'thesportsdb' ? 'sports_reference_source' : search.provider === 'wikimedia+openstreetmap' ? 'public_place_source' : search.provider ? `${String(search.provider).replace(/-/g, '_')}_source` : undefined),
                answer: search.answer || (search.results?.[0] ? `${search.results[0].title}: ${search.results[0].description}` : undefined),
                category: search.category || route.category
            });
        }
        if (route.route === 'cached_latest') {
            // Realtime policy: latest/news always runs live verified search.
            const search = await runVerifiedWebSearch(query, { limit, precomputedRoute: llmRoute });
            return res.status(200).json({
                success: true,
                query,
                originalQuery: originalQuery === query ? undefined : originalQuery,
                searchRewrite: rewrite,
                route,
                searchRequired: true,
                searchSkipped: false,
                ...search
            });
        }
        const search = await runVerifiedWebSearch(query, { limit, precomputedRoute: llmRoute });
        return res.status(200).json({
            success: true,
            engineVersion: '2026.09.30-v2',
            query,
            originalQuery: originalQuery === query ? undefined : originalQuery,
            searchRewrite: rewrite,
            route,
            searchRequired: mode === 'auto',
            searchSkipped: false,
            ...search
        });
    } catch (error) {
        const status = Number(error?.httpStatus) || 502;
        return res.status(status).json({
            success: false,
            error: {
                code: String(error?.code || 'search_failed'),
                message: String(error?.publicMessage || error?.message || 'Live search failed.'),
                upstreamStatus: Number(error?.upstreamStatus) || undefined,
                retryable: error?.retryable !== false,
                keyFingerprint: getSerperKeyFingerprint()
            },
            results: []
        });
    }
}

function normalizeSearchMode(value) {
    const mode = String(value || '').trim().toLowerCase();
    if (mode === 'rag' || mode === 'web_rag') return 'rag';
    if (mode === 'auto' || mode === 'classify') return mode;
    return 'explicit';
}

function buildSearchSkippedSummary(query, route) {
    return {
        results: [],
        answer: undefined,
        answerProvider: undefined,
        distinctDomains: [],
        trustedCount: 0,
        sourceCount: 0,
        answerEvidenceCount: 0,
        distinctDomainCount: 0,
        provider: 'classifier',
        publicSourceCount: 0,
        geminiEnhanced: false,
        warnings: ['Live search skipped because the classifier routed this as stable model knowledge.'],
        refreshed: false,
        category: route?.category || 'stable_knowledge'
    };
}

// Router-down fallback only: keyword retrieval classification.
export function classifyDeterministicRetrievalIntent(query = '') {
    const text = String(query || '').toLowerCase().trim();
    if (!text) {
        return {
            decision: 'stable_answer',
            confidence: 1.0,
            reason: 'Empty query.',
            temporal: false
        };
    }

    // 1. Definite stable patterns (definitions, concepts, cultural meanings, math, science, code, history)
    const isExplicitDefinitionOrConcept = /^(?:what is|what are|define|meaning of|what does .+ mean|explain|tell me about the concept of)\s+/i.test(text);
    const isForeignCulturalOrConcept = /\b(culture|cultural concept|concept of|meaning in|etymology|cultural meaning|philosophy|tradition)\b/i.test(text);
    const isScienceOrMathOrCode = /\b(theorem|gravity|calculus|recursion|algorithm|sorting algorithm|regex|regular expression|quicksort|physics|chemistry|biology|astronomy|constitution of)\b/i.test(text);
    const isTimelessGeographyOrFact = /^(?:what is the capital of|where is|who wrote|who painted|who composed|when was .+ (?:born|founded|built|written))\b/i.test(text);
    const isTextTransformation = /^(?:translate|write|rewrite|summarize|paraphrase|proofread|format)\b/i.test(text);

    // If query has clear stable signals and NO temporal/live triggers
    const hasLiveOrChangingSignal = /\b(current|latest|today|now|recently|this week|present|incumbent|price|stock|crypto|bitcoin|weather|temperature|score|standings|who won the latest|who won the last|breaking news|release date|version)\b/i.test(text);

    if ((isExplicitDefinitionOrConcept || isForeignCulturalOrConcept || isScienceOrMathOrCode || isTimelessGeographyOrFact || isTextTransformation) && !hasLiveOrChangingSignal) {
        return {
            decision: 'stable_answer',
            confidence: 0.96,
            reason: 'Stable educational, conceptual, definitional, or timeless knowledge.',
            temporal: false
        };
    }

    // 2. Definite live/changing patterns (current leadership, prices, weather, live sports, tournament winners)
    const isHistorical = /\b(was|were|former|previous|past|first|ex-|history|historical|ancient|mythological)\b/i.test(text) || /\b(?:in|during)\s+(?:19|20)\d{2}\b/i.test(text);
    const isLeadershipOrOffice = !isHistorical && (
        isLeadershipOrRoleTerm(text) && (
            /\b(?:who\s+(?:is|are)|what\s+is|tell\s+me|who's|current|latest|present|incumbent)\b/i.test(text)
            || /\b(?:of|for|in)\b/i.test(text)
            || Boolean(parseUniversalEntityQuery(text))
        )
    );

    const isLiveMarketOrWeather = /\b(weather|temperature|forecast|exchange rate|conversion rate|live score|match score|game score|standings)\b/i.test(text)
        || /\b(?:price of\s+[a-z0-9-]+|(?:bitcoin|btc|crypto|eth|ethereum|stock|share|gold|oil|crude|commodity)\s+price|crypto price|stock price)\b/i.test(text);

    const isRecentTournamentOrEvent = /\b(?:who won (?:the )?(?:latest|last|recent|\d{4})?|winner of (?:the )?(?:latest|last|recent|\d{4})?|(?:championship|tournament|cup|league|series)\s+winner|election results?|breaking news|live news)\b/i.test(text);

    const isRecommendationsOrPlaces = /\b(places to visit|attractions in|things to do in|recommendations|reviews of|best restaurants in|hotels in)\b/i.test(text);

    const isExplicitTemporalChanging = /\b(current|latest|today|now|recently|this week|present date|as of now|right now)\b/i.test(text);

    if (isLeadershipOrOffice || isLiveMarketOrWeather || isRecentTournamentOrEvent || isRecommendationsOrPlaces || isExplicitTemporalChanging) {
        return {
            decision: 'needs_live_search',
            confidence: 0.96,
            reason: 'Factual question whose correct answer depends on the present date or changing status.',
            temporal: true
        };
    }

    return null;
}

export async function classifyRetrievalDecision(query, options = {}) {
    const raw = String(query || '').trim();
    if (!raw) {
        return {
            decision: 'stable_answer',
            confidence: 1.0,
            reason: 'Empty query.',
            temporal: false
        };
    }

    if (options.precomputedRoute?.source === 'llm_router') {
        const needsLive = Boolean(options.precomputedRoute.retrievalRequired || ['live_web', 'hybrid_live_llm'].includes(options.precomputedRoute.strategy));
        return {
            decision: needsLive ? 'needs_live_search' : 'stable_answer',
            confidence: 0.95,
            reason: options.precomputedRoute.intent || 'centralized_llm_router',
            temporal: options.precomputedRoute.freshness !== 'none',
            source: 'llm_router',
            route: options.precomputedRoute,
            llmRoute: options.precomputedRoute
        };
    }

    const normalized = normalizeSearchQuery(raw);
    const hasKeys = hasGeminiKey() || Boolean(getGroqApiKey()) || Boolean(options.customGeminiKey) || Boolean(options.customGroqKey);
    if (isLlmRouterEnabled(options) && options.forceDeterministic !== true && (hasKeys || typeof options.adapter === 'function')) {
        const llmRoute = await routeWithLlm(raw, options).catch(() => null);
        if (llmRoute?.source === 'llm_router') {
            const needsLive = Boolean(llmRoute.retrievalRequired || ['live_web', 'hybrid_live_llm'].includes(llmRoute.strategy));
            return {
                decision: needsLive ? 'needs_live_search' : 'stable_answer',
                confidence: 0.95,
                reason: llmRoute.intent || 'centralized_llm_router',
                temporal: llmRoute.freshness !== 'none',
                source: 'llm_router',
                route: llmRoute,
                llmRoute
            };
        }
        const deterministicAfterRouter = classifyDeterministicRetrievalIntent(normalized);
        return (deterministicAfterRouter ? { ...deterministicAfterRouter, source: 'router_down_fallback' } : null) || {
            source: 'router_down_fallback',
            decision: isCurrentTopicSearchQuery(normalized) || isDatedChangingFactSearchQuery(normalized) ? 'needs_live_search' : 'stable_answer',
            confidence: 0.85,
            reason: llmRoute?.fallbackReason || 'minimal_router_fallback',
            temporal: isCurrentTopicSearchQuery(normalized) || isDatedChangingFactSearchQuery(normalized),
            llmRoute
        };
    }

    // Offline / no-key / explicitly forced deterministic fallback
    const deterministic = classifyDeterministicRetrievalIntent(normalized);
    if (deterministic && options.forceModel !== true) {
        return { ...deterministic, source: 'router_down_fallback' };
    }

    return (deterministic ? { ...deterministic, source: 'router_down_fallback' } : null) || {
        source: 'router_down_fallback',
        decision: isCurrentTopicSearchQuery(normalized) || isDatedChangingFactSearchQuery(normalized) ? 'needs_live_search' : 'stable_answer',
        confidence: 0.85,
        reason: 'Evaluated via offline deterministic fallback.',
        temporal: isCurrentTopicSearchQuery(normalized) || isDatedChangingFactSearchQuery(normalized)
    };
}

export async function resolveRetrievalRoute(message, fallbackRoute = {}, options = {}) {
    const route = normalizeRetrievalRoute(fallbackRoute);
    // Router decision first: when a semantic-router decision (or a
    // classification carrying one) exists, it alone decides live vs
    // direct. The free-live category is only provider selection
    // after live has been decided — it can never force live over a
    // router direct_chat, however the query is worded.
    const classification = options.forceDecision || await classifyRetrievalDecision(message, options);
    const llmRoute = options.precomputedRoute?.source === 'llm_router' ? options.precomputedRoute
        : classification?.llmRoute?.source === 'llm_router' ? classification.llmRoute : null;

    if (llmRoute) {
        const needsLive = Boolean(llmRoute.retrievalRequired || ['live_web', 'hybrid_live_llm'].includes(llmRoute.strategy));
        if (!needsLive) {
            return {
                route: 'llm',
                category: 'stable_knowledge',
                confidence: classification?.confidence || 0.95,
                reasons: [llmRoute.intent || 'centralized_llm_router'],
                temporal: Boolean(temporalPlanFromRoute(llmRoute)?.isTimeSensitive),
                decision: 'stable_answer',
                source: 'llm_router'
            };
        }
        const hintCategory = {
            weather: 'weather', finance: 'finance', sports: 'sports', disasters: 'disasters',
            vehicles: 'vehicles', places: 'tourism_food_places', technology: 'technology', history: 'history'
        }[llmRoute.verticalHint];
        const category = hintCategory
            || (llmRoute.requiredTools?.includes('weather') ? 'weather'
            : llmRoute.requiredTools?.includes('markets') ? 'finance'
            : llmRoute.requiredTools?.includes('context7_docs') ? 'technical_documentation'
            : (llmRoute.structuredVerticals || []).includes('weather') ? 'weather'
            : (llmRoute.structuredVerticals || []).includes('finance') ? 'finance'
            : (llmRoute.structuredVerticals || []).includes('sports') ? 'sports'
            : (llmRoute.structuredVerticals || []).includes('disasters') ? 'disasters'
            : (llmRoute.structuredVerticals || []).includes('places') ? 'tourism_food_places'
            : isSpecializedRetrievalRoute(route) ? route.category : 'web_search');
        return {
            route: 'live_required',
            category,
            confidence: classification?.confidence || 0.95,
            reasons: [llmRoute.intent || 'centralized_llm_router'],
            temporal: Boolean(temporalPlanFromRoute(llmRoute)?.isTimeSensitive),
            decision: 'needs_live_search',
            source: 'llm_router'
        };
    }

    // Router-down fallback only: legacy free-live classification may
    // select a specialized live provider.
    if (isSpecializedRetrievalRoute(route) && route.route === 'live_required') {
        return {
            route: 'live_required',
            category: route.category,
            confidence: route.confidence || 0.95,
            reasons: route.reasons || ['specialized_live_source_required'],
            temporal: true,
            decision: 'needs_live_search',
            source: 'router_down_fallback'
        };
    }

    if (route.route === 'cached_latest' || route.category === 'latest') {
        return {
            route: 'live_required',
            category: 'latest',
            confidence: 0.95,
            reasons: ['latest_live_lookup'],
            temporal: true,
            decision: 'needs_live_search',
            source: 'router_down_fallback'
        };
    }

    if (classification.decision === 'needs_live_search') {
        const category = isSpecializedRetrievalRoute(route) ? route.category : (route.category === 'stable_knowledge' ? 'web_search' : route.category);
        const reasons = [...(route.reasons || [])];
        if (classification.reason && !reasons.includes(classification.reason)) {
            reasons.push(classification.reason);
        }
        if (isDatedChangingFactSearchQuery(message) && !reasons.includes('dated_changing_fact_requires_public_source')) {
            reasons.push('dated_changing_fact_requires_public_source');
        }
        if (!reasons.length) {
            reasons.push('time_sensitive_query_requires_live_web_search');
        }
        return {
            route: 'live_required',
            category,
            confidence: classification.confidence,
            reasons,
            temporal: classification.temporal,
            decision: classification.decision,
            source: 'router_down_fallback'
        };
    }

    const reasons = [...(route.reasons || [])];
    if (classification.reason && !reasons.includes(classification.reason)) {
        reasons.push(classification.reason);
    }
    return {
        route: 'llm',
        category: 'stable_knowledge',
        confidence: classification.confidence,
        reasons,
        temporal: classification.temporal,
        decision: classification.decision,
        source: 'router_down_fallback'
    };
}

export const classifyRetrievalIntentWithGemini = classifyRetrievalDecision;

function normalizeRetrievalRoute(route = {}) {
    return {
        route: String(route.route || 'llm'),
        category: String(route.category || 'stable_knowledge'),
        confidence: Number(route.confidence) || 0.42,
        reasons: Array.isArray(route.reasons) ? route.reasons.map(String) : []
    };
}

function isSpecializedRetrievalRoute(route = {}) {
    return ['weather', 'crypto', 'sports', 'disasters', 'government', 'news', 'tourism_food_places', 'cached_latest', 'latest'].includes(String(route.category || route.route || ''));
}

export async function runCachedLatestSearch(query, options = {}) {
    const limit = clampInt(options.limit, 8, 1, 20);
    let results = searchItems(query, { limit });
    let refreshed = false;
    if (!results.length) {
        refreshed = await refreshLatestCacheIfStale(options);
        results = searchItems(query, { limit });
    }
    const normalized = results.map(normalizeLatestCacheResult);
    return {
        ...buildSearchSummary(normalized, {
            query,
            provider: 'live_latest',
            publicSourceCount: results.length,
            geminiEnhanced: false,
            warnings: results.length ? [] : ['No live freshness articles matched this request.'],
            refreshed
        }),
        answerProvider: results[0] ? 'live_latest_source' : undefined,
        answer: results[0] ? `${results[0].title}. ${results[0].summary || ''}`.trim() : undefined
    };
}

export function hasSerperKey() {
    return Boolean(getSerperApiKey());
}

export function hasLiveSearchProvider() {
    return true;
}

export function isPoliticalOrLeadershipQuery(query) {
    const raw = String(query || '').toLowerCase();
    return /\b(cm|chief minister|prime minister|pm|president|governor|mayor|leader|minister|election|elections|mla|mp|cabinet|tenure|political party|candidate|assembly|parliament)\b/i.test(raw);
}

export function isTechnicalDocumentationQuery(query) {
    const raw = String(query || '').toLowerCase();
    return isConceptualSoftwareQuery(query) || /\b(?:release\s+notes|changelog|what(?:'s|\s+is)\s+new|version\s+changes?|api\s+docs?|documentation|official\s+docs?|whatsnew|what\s+changed\s+in|(?:latest|previous|current|newest|stable)\s+(?:release|version)|(?:release|version)\s+of\s+[a-z0-9_.-]+|breaking\s+changes?|migration\s+guide|deprecat(?:ed|ions?))\b/i.test(raw);
}

export async function searchPublicSources(query, options = {}) {
    if (options.signal?.aborted) return [];
    const normalizedQuery = normalizeSearchQuery(query);
    if (!normalizedQuery) return [];
    const limit = clampInt(options.limit, 8, 1, 20);
    const routerRoute = ['llm_router', 'local_current_resume', 'local_event_resume'].includes(options.precomputedRoute?.source) ? options.precomputedRoute : null;
    const roleIntent = routerRoute ? routerRoleIntent(routerRoute)
        : (hasNamedPersonRoute(options.precomputedRoute) ? null : parseGovernmentRoleQuery(normalizedQuery));
    const isLeadership = Boolean(roleIntent && isLeadershipOrRoleTerm(roleIntent.role));
    const isPolitical = routerRoute
        ? Boolean(routerRoute.slots?.office?.role)
        : isPoliticalOrLeadershipQuery(normalizedQuery);
    const isTechDocs = routerRoute
        ? Boolean(routerRoute.requiredTools?.includes('context7_docs'))
        : isTechnicalDocumentationQuery(normalizedQuery);
    // buildDeterministicSearchQueries is router-down fallback only;
    // under a route the planned queries are the router's verbatim.
    const deterministicQueries = (options.disableRewriter || routerRoute) ? [] : buildDeterministicSearchQueries(normalizedQuery);
    const plannedQueries = routerRoute
        ? (Array.isArray(routerRoute.searchQueries) && routerRoute.searchQueries.length
            ? routerRoute.searchQueries : (Array.isArray(options.plannedQueries) ? options.plannedQueries : []))
        : (Array.isArray(options.plannedQueries) && options.plannedQueries.length ? options.plannedQueries : []);
    
    // Technical documentation, leadership, or long conversational queries (> 6 words)
    // prioritize concise deterministic queries so search engines never receive conversational fluff.
    // Short direct queries (<= 6 words, e.g. "France facts") keep the exact user query first.
    const isLongConversational = normalizedQuery.split(/\s+/).filter(Boolean).length > 6;
    const prioritizeRewritten = isTechDocs || isLeadership || (deterministicQueries.length > 0 && isLongConversational);

    const querySet = prioritizeRewritten
        ? Array.from(new Set([
            ...deterministicQueries,
            ...plannedQueries.map(item => normalizeSearchQuery(item)).filter(Boolean),
            normalizedQuery
        ])).slice(0, 7)
        : Array.from(new Set([
            normalizedQuery,
            ...deterministicQueries,
            ...plannedQueries.map(item => normalizeSearchQuery(item)).filter(Boolean)
        ])).slice(0, 7);

    const compEntities = extractComparisonEntities(normalizedQuery);
    const routerHasMultiQueries = routerRoute?.source === 'llm_router' && Array.isArray(routerRoute.searchQueries) && routerRoute.searchQueries.length >= 2;
    const multiEntityQueries = routerHasMultiQueries ? [] : buildComparisonSearchQueries(normalizedQuery);
    const mergedQuerySet = multiEntityQueries.length >= 2
        ? Array.from(new Set([...multiEntityQueries, ...querySet])).slice(0, 8)
        : querySet;
    const targetSliceCount = Math.min(mergedQuerySet.length, Math.max(4, compEntities.length, multiEntityQueries.length, plannedQueries.length));
    const targetQueries = mergedQuerySet.slice(0, targetSliceCount);

    // GDELT is a news index — use the user's original query first so article titles
    // can be matched against original terms (e.g. "government", "news") rather than
    // condensed deterministic queries like "Subject Republic news" which may not appear
    // in the article title and would break isAnswerEvidenceResult's relevance check.
    const gdeltQueries = Array.from(new Set([
        normalizedQuery,
        ...targetQueries
    ])).slice(0, 2);

    const boundedTimeoutMs = Math.min(Number(options.timeoutMs) || 4000, RESEARCH_PROVIDER_MS);
    const tracker = options.tracker || (isObservabilityEnabled(options) ? createSearchTelemetryTracker(normalizedQuery, options) : null);
    const startTime = performance.now();

    let liveNews = [];
    let liveYahooNews = [];
    let liveWireNews = [];
    let wiki = [];
    let wikidata = [];
    let liveWeb = [];
    let ddgWeb = [];
    let searxngWeb = [];
    let governmentRoleResults = [];
    let gdelt = [];
    let geminiGroundingResults = [];
    let bingNews = [];
    let keyedWeb = [];

    // Technical documentation & software release queries must NEVER query Google News RSS
    const newsQueries = Array.from(new Set(
        multiEntityQueries.length >= 2 ? [...multiEntityQueries, normalizedQuery] : [normalizedQuery, ...targetQueries]
    )).slice(0, multiEntityQueries.length >= 2 ? Math.min(4, multiEntityQueries.length) : 2);

    const isNewsRoundupQuery = /\b(?:news|headlines?|updates?|breaking|latest|today|recent)\b/i.test(normalizedQuery)
        && !/\b(?:stable|lts|version|release|changelog)\b/i.test(normalizedQuery);
    const rssGoogleLimit = isNewsRoundupQuery ? Math.max(limit, 16) : Math.min(limit, 4);
    const rssOtherLimit = isNewsRoundupQuery ? Math.max(limit, 10) : 4;
    const rssBingLimit = isNewsRoundupQuery ? Math.max(limit, 10) : Math.min(limit, 6);
    if (tracker) tracker.startProvider('google_news_rss');
    const taskNews = isTechDocs
        ? Promise.resolve().then(() => { if (tracker) tracker.finishProvider('google_news_rss', { resultCount: 0, status: 204 }); })
        : Promise.allSettled(newsQueries.map(candidate => searchGoogleNewsRss(candidate, { limit: rssGoogleLimit, timeoutMs: Math.min(boundedTimeoutMs, 3000), signal: options.signal, timeZone: options.timeZone })))
            .then(s => {
                liveNews = s.flatMap(r => r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : []);
                liveNews.forEach(item => { item.__provider = 'google_news_rss'; });
                if (tracker) tracker.finishProvider('google_news_rss', { resultCount: liveNews.length, status: liveNews.length ? 200 : 204 });
            }).catch(err => {
                if (tracker) tracker.finishProvider('google_news_rss', { resultCount: 0, status: 500, error: err?.message });
            });

    if (tracker) tracker.startProvider('yahoo_news_rss');
    const taskYahooNews = isTechDocs
        ? Promise.resolve().then(() => { if (tracker) tracker.finishProvider('yahoo_news_rss', { resultCount: 0, status: 204 }); })
        : Promise.allSettled(newsQueries.slice(0, 1).map(candidate => searchYahooNewsRss(candidate, { limit: rssOtherLimit, timeoutMs: Math.min(boundedTimeoutMs, 3000), signal: options.signal })))
            .then(s => {
                liveYahooNews = s.flatMap(r => r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : []);
                liveYahooNews.forEach(item => { item.__provider = 'yahoo_news_rss'; });
                if (tracker) tracker.finishProvider('yahoo_news_rss', { resultCount: liveYahooNews.length, status: liveYahooNews.length ? 200 : 204 });
            }).catch(err => {
                if (tracker) tracker.finishProvider('yahoo_news_rss', { resultCount: 0, status: 500, error: err?.message });
            });

    if (tracker) tracker.startProvider('world_wire_rss');
    const taskWorldWire = isTechDocs
        ? Promise.resolve().then(() => { if (tracker) tracker.finishProvider('world_wire_rss', { resultCount: 0, status: 204 }); })
        : Promise.allSettled(newsQueries.slice(0, 1).map(candidate => searchWorldWireRss(candidate, { limit: 4, timeoutMs: Math.min(boundedTimeoutMs, 3000), signal: options.signal })))
            .then(s => {
                liveWireNews = s.flatMap(r => r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : []);
                liveWireNews.forEach(item => { item.__provider = 'world_wire_rss'; });
                if (tracker) tracker.finishProvider('world_wire_rss', { resultCount: liveWireNews.length, status: liveWireNews.length ? 200 : 204 });
            }).catch(err => {
                if (tracker) tracker.finishProvider('world_wire_rss', { resultCount: 0, status: 500, error: err?.message });
            });
    
    const webSearchTimeoutMs = boundedTimeoutMs;
    const webParallelCount = Math.min(targetQueries.length, Math.max(3, compEntities.length, multiEntityQueries.length, plannedQueries.length));
    const targetDateMetadata = extractQueryTargetMetadata(normalizedQuery);
    const dateContextText = `${targetDateMetadata?.dateContext || ''} ${options.dateContext || ''} ${normalizedQuery}`.toLowerCase();
    let effectiveDateFilter = options.dateFilter || null;
    const routeTemporal = temporalPlanFromRoute(routerRoute);
    if (routeTemporal) {
        effectiveDateFilter = routeTemporal.filter
            ? (routeTemporal.filter.ddg === 'd' ? 'day' : routeTemporal.filter.ddg === 'w' ? 'week' : routeTemporal.filter.ddg === 'm' ? 'month' : 'year')
            : null;
    } else if (!effectiveDateFilter) {
        if (/\b(?:today|tonight|right\s+now|currently|now|past\s+24\s+hours?)\b/i.test(dateContextText)) {
            effectiveDateFilter = 'day';
        } else if (/\b(?:this\s+week|past\s+week|last\s+week|past\s+7\s+days|few\s+days\s+ago|yesterday)\b/i.test(dateContextText)) {
            effectiveDateFilter = 'week';
        } else if (/\b(?:this\s+month|past\s+month|past\s+30\s+days)\b/i.test(dateContextText)) {
            effectiveDateFilter = 'month';
        } else {
            const temporalScope = classifyTemporalScope(normalizedQuery);
            if (temporalScope.isTimeSensitive && temporalScope.filter) {
                effectiveDateFilter = temporalScope.filter.ddg === 'd' ? 'day' : (temporalScope.filter.ddg === 'w' ? 'week' : (temporalScope.filter.ddg === 'm' ? 'month' : 'year'));
            }
        }
    }
    const webQueries = Array.from(new Set(
        multiEntityQueries.length >= 2 ? [...multiEntityQueries, normalizedQuery] : [normalizedQuery, ...targetQueries]
    )).slice(0, webParallelCount);

    if (tracker) tracker.startProvider('duckduckgo');
    const ddgTasks = webQueries.slice(0, multiEntityQueries.length >= 2 ? Math.min(4, multiEntityQueries.length) : 2).map(candidate =>
        searchDuckDuckGoHtml(candidate, { limit, timeoutMs: webSearchTimeoutMs, signal: options.signal, dateFilter: effectiveDateFilter, precomputedRoute: routerRoute, onDiagnostic: options.onDiagnostic })
            .then(res => {
                if (Array.isArray(res) && res.length) {
                    res.forEach(item => { item.__provider = 'duckduckgo'; });
                    ddgWeb.push(...res);
                    if (earlyExitActive) checkEarlyExit();
                }
            })
            .catch(() => {})
    );
    const taskDdg = Promise.all(ddgTasks).then(() => {
        if (tracker) tracker.finishProvider('duckduckgo', { resultCount: ddgWeb.length, status: ddgWeb.length ? 200 : 204 });
    }).catch(err => {
        if (tracker) tracker.finishProvider('duckduckgo', { resultCount: 0, status: 500, error: err?.message });
    });

    // SearXNG: zero-config metasearch (aggregates Google, Bing, Brave, DuckDuckGo, 70+ engines).
    // Uses SEARXNG_URL env if configured (own/hosted instance); otherwise races 4 public fallback instances.
    // No API key required. Works on Vercel free tier out of the box.
    if (tracker) tracker.startProvider('searxng');
    const hasSelfHostedSearx = Boolean(String(process.env.SEARXNG_URL || process.env.SEARX_URL || '').trim());
    const searxTimeoutMs = hasSelfHostedSearx ? webSearchTimeoutMs : Math.min(webSearchTimeoutMs, 2600);
    const searxngTasks = webQueries.map(candidate =>
        searchSearXNGRacer(candidate, { limit: 6, timeoutMs: searxTimeoutMs, signal: options.signal, dateFilter: effectiveDateFilter, precomputedRoute: routerRoute, onDiagnostic: options.onDiagnostic })
            .then(res => {
                if (Array.isArray(res) && res.length) {
                    res.forEach(item => { item.__provider = 'searxng'; });
                    searxngWeb.push(...res);
                    if (earlyExitActive) checkEarlyExit();
                }
            })
            .catch(() => {})
    );
    const taskSearXNG = Promise.all(searxngTasks).then(() => {
        if (tracker) tracker.finishProvider('searxng', { resultCount: searxngWeb.length, status: searxngWeb.length ? 200 : 204 });
    }).catch(err => {
        if (tracker) tracker.finishProvider('searxng', { resultCount: 0, status: 500, error: err?.message });
    });

    if (tracker) tracker.startProvider('wikipedia');
    const taskWiki = Promise.allSettled(targetQueries.slice(0, 2).map(candidate => searchWikipedia(candidate, { limit: 2, timeoutMs: boundedTimeoutMs, signal: options.signal })))
        .then(s => {
            wiki = s.flatMap(r => r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : []).slice(0, 3);
            wiki.forEach(item => { item.__provider = 'wikipedia'; });
            if (tracker) tracker.finishProvider('wikipedia', { resultCount: wiki.length, status: wiki.length ? 200 : 204 });
        }).catch(err => {
            if (tracker) tracker.finishProvider('wikipedia', { resultCount: 0, status: 500, error: err?.message });
        });

    if (tracker) tracker.startProvider('wikidata');
    const taskWikidata = Promise.allSettled([searchWikidata(targetQueries[0] || normalizedQuery, { limit: 2, timeoutMs: Math.min(boundedTimeoutMs, 3000), signal: options.signal })])
        .then(s => {
            wikidata = s.flatMap(r => r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : []).slice(0, 2);
            wikidata.forEach(item => { item.__provider = 'wikidata'; });
            if (tracker) tracker.finishProvider('wikidata', { resultCount: wikidata.length, status: wikidata.length ? 200 : 204 });
        }).catch(err => {
            if (tracker) tracker.finishProvider('wikidata', { resultCount: 0, status: 500, error: err?.message });
        });

    if (tracker) tracker.startProvider('yahoo_finance');
    const taskYahoo = Promise.allSettled([searchYahooFinanceQuotes(normalizedQuery, { limit: 2, timeoutMs: 1800 })])
        .then(s => {
            liveWeb = s.flatMap(r => r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : [])
                .filter(item => !isPolitical || (!String(item?.url || '').includes('wikipedia.org') && !String(item?.url || '').includes('wikidata.org')));
            liveWeb.forEach(item => { item.__provider = 'yahoo_finance'; });
            if (tracker) tracker.finishProvider('yahoo_finance', { resultCount: liveWeb.length, status: liveWeb.length ? 200 : 204 });
        }).catch(err => {
            if (tracker) tracker.finishProvider('yahoo_finance', { resultCount: 0, status: 500, error: err?.message });
        });

    if (tracker) tracker.startProvider('government_role');
    const taskGov = (options.skipStructuredRoles === true || !isLeadership)
        ? Promise.resolve().then(() => { if (tracker) tracker.finishProvider('government_role', { resultCount: 0, status: 204 }); })
        : Promise.allSettled([searchGovernmentRole(normalizedQuery, { limit: Math.min(3, limit), timeoutMs: Math.min(boundedTimeoutMs, 1500), signal: options.signal })])
            .then(s => {
                governmentRoleResults = (Array.isArray(s) ? s : []).flatMap(r => r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : []);
                governmentRoleResults.forEach(item => { item.__provider = 'government_role'; });
                if (tracker) tracker.finishProvider('government_role', { resultCount: governmentRoleResults.length, status: governmentRoleResults.length ? 200 : 204 });
            }).catch(err => {
                if (tracker) tracker.finishProvider('government_role', { resultCount: 0, status: 500, error: err?.message });
            });

    if (tracker) tracker.startProvider('gdelt');
    const taskGdelt = (options.skipGdelt === true || isTechDocs)
        ? Promise.resolve().then(() => { if (tracker) tracker.finishProvider('gdelt', { resultCount: 0, status: 204 }); })
        : Promise.allSettled(gdeltQueries.map(candidate => searchGdeltNews(candidate, { limit, timeoutMs: Math.min(boundedTimeoutMs, 4000), signal: options.signal, onDiagnostic: options.onDiagnostic })))
            .then(s => {
                gdelt = (Array.isArray(s) ? s : []).flatMap(r => r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : []);
                gdelt.forEach(item => { item.__provider = 'gdelt'; });
                if (tracker) tracker.finishProvider('gdelt', { resultCount: gdelt.length, status: gdelt.length ? 200 : 204 });
            }).catch(err => {
                if (tracker) tracker.finishProvider('gdelt', { resultCount: 0, status: 500, error: err?.message });
            });

    // Gemini Grounding: primary live web provider — runs in the fast window alongside DDG/SearXNG.
    // Results rank first when available because Gemini grounds against live Google Search,
    // fully bypassing cloud-IP scraping blocks.
    const geminiTimeoutMs = boundedTimeoutMs;
    const hasSeedGrounding = Array.isArray(options.seedResults) && options.seedResults.length > 0;
    if (hasSeedGrounding) {
        geminiGroundingResults = options.seedResults;
        geminiGroundingResults.forEach(item => { item.__provider = 'gemini_grounding'; });
    }
    if (tracker) tracker.startProvider('gemini_grounding');
    const effectiveGeminiKey = options.customGeminiKey || '';
    const taskGemini = (options.retrievalOnly !== true && hasGeminiKey(effectiveGeminiKey) && !hasSeedGrounding)
        ? Promise.allSettled([searchGeminiGrounding(targetQueries[0] || normalizedQuery, { limit, timeoutMs: geminiTimeoutMs, customGeminiKey: effectiveGeminiKey }).then(r => r.results || [])])
            .then(s => {
                geminiGroundingResults = (Array.isArray(s) ? s : []).flatMap(r => r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : []);
                geminiGroundingResults.forEach(item => { item.__provider = 'gemini_grounding'; });
                if (tracker) tracker.finishProvider('gemini_grounding', { resultCount: geminiGroundingResults.length, status: geminiGroundingResults.length ? 200 : 204 });
            }).catch(err => {
                if (tracker) tracker.finishProvider('gemini_grounding', { resultCount: 0, status: 500, error: err?.message });
            })
        : Promise.resolve().then(() => {
            if (tracker) tracker.finishProvider('gemini_grounding', { resultCount: geminiGroundingResults.length, status: geminiGroundingResults.length ? 200 : 204 });
        });

    if (tracker) tracker.startProvider('bing_news');
    const taskBingNews = isTechDocs
        ? Promise.resolve().then(() => { if (tracker) tracker.finishProvider('bing_news', { resultCount: 0, status: 204 }); })
        : Promise.allSettled(newsQueries.slice(0, 1).map(candidate => searchBingNewsRss(candidate, { limit: rssBingLimit, timeoutMs: boundedTimeoutMs, signal: options.signal, timeZone: options.timeZone })))
            .then(s => {
                bingNews = s.flatMap(r => r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : []);
                bingNews.forEach(item => { item.__provider = 'bing_news'; });
                if (tracker) tracker.finishProvider('bing_news', { resultCount: bingNews.length, status: bingNews.length ? 200 : 204 });
            }).catch(err => {
                if (tracker) tracker.finishProvider('bing_news', { resultCount: 0, status: 500, error: err?.message });
            });

    // Keyed providers (when configured) also serve the hybrid/MCP public
    // path, bounded by the same stage budget (A6).
    const keyedProviders = [];
    if (!options.disablePaidSearch && getSerperApiKey()) keyedProviders.push(['serper', searchSerper]);
    if (!options.disablePaidSearch && shouldIncludeExaProvider()) keyedProviders.push(['exa', searchExa]);
    if (!options.disablePaidSearch && isTavilyEnabled() && getTavilyApiKey()) keyedProviders.push(['tavily', searchTavily]);
    if (!options.disablePaidSearch && isJinaReaderEnabled() && getJinaApiKey()) keyedProviders.push(['jina_search', searchJina]);
    if (!options.disablePaidSearch && isTinyFishEnabled() && getTinyFishApiKey()) keyedProviders.push(['tinyfish_search', searchTinyFish]);
    if (!isTechDocs && isBlueskyConfigured()) keyedProviders.push(['bluesky', searchBlueskyPosts]);
    if (tracker) tracker.startProvider('keyed_search');
    const taskKeyed = keyedProviders.length
        ? Promise.allSettled(keyedProviders.map(([provider, search]) =>
            search(targetQueries[0] || normalizedQuery, { limit, timeoutMs: boundedTimeoutMs, signal: options.signal, timeZone: options.timeZone, dateFilter: effectiveDateFilter, onDiagnostic: options.onDiagnostic })
                .then(items => (Array.isArray(items) ? items : []).map(item => ({ ...item, __provider: provider })))
        )).then(s => {
            s.forEach((r, idx) => {
                if (r.status === 'rejected') {
                    const provider = keyedProviders[idx]?.[0] || 'keyed_search';
                    const err = r.reason;
                    const errStatus = Number(err?.upstreamStatus || err?.httpStatus) || Number(/\b(4\d\d|5\d\d)\b/.exec(String(err?.message || ''))?.[1]) || 0;
                    options.onDiagnostic?.({ stage: 'keyed_search', provider, reason: errStatus ? `http_${errStatus}` : (err?.code ? String(err.code) : 'provider_error'), resultCount: 0 });
                }
            });
            keyedWeb = s.flatMap(r => r.status === 'fulfilled' ? r.value : []);
            if (tracker) tracker.finishProvider('keyed_search', { resultCount: keyedWeb.length, status: keyedWeb.length ? 200 : 204 });
        }).catch(err => {
            if (tracker) tracker.finishProvider('keyed_search', { resultCount: 0, status: 500, error: err?.message });
        })
        : Promise.resolve().then(() => { if (tracker) tracker.finishProvider('keyed_search', { resultCount: 0, status: 204 }); });

    // Gemini is now a fast-path provider: runs in parallel with News/DDG/SearXNG/Wikipedia/Wikidata/Yahoo.
    const fastTasks = [taskNews, taskYahooNews, taskWorldWire, taskBingNews, taskKeyed, taskDdg, taskSearXNG, taskWiki, taskWikidata, taskYahoo, taskGov, taskGemini];
    const allTasks = [...fastTasks, taskGdelt];

    const raceStartMs = Date.now();
    let exitReason = 'all_settled';
    let timeToExitMs = 0;
    let earlyExitCorroboration = null;
    let earlyExitTriggered = false;

    const earlyExitActive = isEarlyExitEnabled(options);

    const getFastCount = () => (liveNews.length + liveYahooNews.length + liveWireNews.length + bingNews.length + keyedWeb.length + ddgWeb.length + searxngWeb.length + wiki.length + wikidata.length + liveWeb.length + governmentRoleResults.length + geminiGroundingResults.length);
    const getGeneralWebCount = () => (ddgWeb.length + searxngWeb.length + keyedWeb.length + geminiGroundingResults.length);

    // Create an early-exit resolver promise
    let triggerEarlyExitResolve;
    const earlyExitPromise = new Promise(resolve => {
        triggerEarlyExitResolve = resolve;
    });

    let newsSettled = isTechDocs;
    Promise.allSettled([taskNews, taskYahooNews, taskWorldWire, taskBingNews]).then(() => {
        newsSettled = true;
        checkEarlyExit();
    }).catch(() => {});

    const checkEarlyExit = () => {
        if (!earlyExitActive || earlyExitTriggered) return;
        const currentPool = [
            ...geminiGroundingResults,
            ...keyedWeb,
            ...governmentRoleResults,
            ...wikidata,
            ...wiki,
            ...searxngWeb,
            ...ddgWeb,
            ...liveWeb,
            ...liveNews,
            ...bingNews,
            ...liveYahooNews,
            ...liveWireNews
        ].filter(Boolean);

        const evalResult = evaluateDeepCorroboration(currentPool);
        const hasSubstantiveSnippets = currentPool.some(item => item.snippet && item.snippet !== item.title && item.snippet.length >= 70);
        const genCount = getGeneralWebCount();
        const hasGeneralWeb = (isLeadership && (governmentRoleResults.length > 0 || wikidata.length > 0)) || genCount >= 1;
        const hasNews = (liveNews.length + bingNews.length + liveYahooNews.length + liveWireNews.length) > 0;
        const newsReady = isTechDocs || hasNews || newsSettled;

        if (evalResult.satisfied && hasGeneralWeb && hasSubstantiveSnippets && newsReady) {
            earlyExitTriggered = true;
            earlyExitCorroboration = evalResult;
            exitReason = 'early_exit';
            timeToExitMs = Date.now() - raceStartMs;
            console.log(`[SearchEarlyExit] exitReason="early_exit" timeToExitMs=${timeToExitMs} sources=${evalResult.verifiedCount} domains=${evalResult.domainCount} (ddg=${ddgWeb.length}, searx=${searxngWeb.length}, news=${liveNews.length + liveYahooNews.length + liveWireNews.length}, wiki=${wiki.length})`);
            triggerEarlyExitResolve(evalResult);
        }
    };

    // Attach listener to each fast task so we trigger the cutoff immediately when condition is met
    if (earlyExitActive) {
        checkEarlyExit();
        fastTasks.forEach(task => {
            if (task && typeof task.then === 'function') {
                task.then(checkEarlyExit).catch(() => {});
            }
        });
    }

    // Wait for fast tasks to complete (or early exit or time out after 2800ms)
    const fastPromise = Promise.all(fastTasks).then(() => {
        if (!earlyExitTriggered) {
            exitReason = 'all_settled';
            timeToExitMs = Date.now() - raceStartMs;
        }
    });

    const deadlineMs = Math.min(boundedTimeoutMs, 4800);
    const deadlinePromise = new Promise(res => setTimeout(res, deadlineMs)).then(() => {
        if (!earlyExitTriggered && exitReason !== 'all_settled') {
            exitReason = 'deadline';
            timeToExitMs = Date.now() - raceStartMs;
            console.log(`[SearchEarlyExit] exitReason="deadline" timeToExitMs=${timeToExitMs} sources=${getFastCount()}`);
        }
    });

    await Promise.race([
        fastPromise,
        earlyExitPromise,
        deadlinePromise
    ]);

    // If early exit was NOT triggered, and fast tasks returned insufficient sources, wait for trailing tasks (GDELT)
    if (!earlyExitTriggered && (getFastCount() < 2 || (!isLeadership && getGeneralWebCount() === 0))) {
        const remainingMs = Math.max(50, boundedTimeoutMs - deadlineMs);
        await Promise.race([
            Promise.all(allTasks),
            new Promise(res => setTimeout(res, remainingMs))
        ]);
    }

    if (!timeToExitMs) {
        timeToExitMs = Date.now() - raceStartMs;
    }

    const combined = [
        // Gemini Grounding first: cloud-IP-safe, grounded against live Google Search.
        ...geminiGroundingResults,
        ...keyedWeb,
        ...governmentRoleResults,
        ...wikidata,
        ...wiki,
        ...searxngWeb,
        ...ddgWeb,
        ...liveWeb,
        ...(isLeadership ? liveNews.slice(0, 3) : liveNews),
        ...bingNews,
        ...liveYahooNews,
        ...liveWireNews,
        ...gdelt
    ].filter(Boolean);

    const rankedCandidates = rankSources(normalizedQuery, combined, {
        chronological: options.chronological,
        forceChronological: options.forceChronological,
        forceLive: options.forceLive,
        liveMode: options.liveMode,
        route: routerRoute
    });
    const seenUrls = new Set();
    const deduped = [];
    for (const item of rankedCandidates) {
        if (!item.url || seenUrls.has(item.url)) continue;
        seenUrls.add(item.url);
        deduped.push({
            ...item,
            query: normalizedQuery
        });
        if (deduped.length >= Math.max(limit, 8)) break;
    }

    if (deduped.length < 2 && !options.signal?.aborted) {
        try {
            const fallbackRes = await runFreeLiveSearch(normalizedQuery, {}, { limit: Math.max(limit, 4), timeoutMs: 2500, precomputedRoute: routerRoute });
            if (Array.isArray(fallbackRes?.results)) {
                for (const item of fallbackRes.results) {
                    if (item.url && !seenUrls.has(item.url)) {
                        seenUrls.add(item.url);
                        deduped.push({
                            ...item,
                            query: normalizedQuery
                        });
                    }
                }
            }
        } catch (_) {}
    }

    const hasIncompleteOrTeaserSnippet = deduped.slice(0, 5).some(item => {
        if (item.fullArticleText && item.fullArticleText.length >= 200) return false;
        const snip = String(item.snippet || '').trim();
        if (!snip || snip === item.title || snip.length < 120) return true;
        if (/(?::\s*$|\.\.\.\s*$|\b(?:these individuals are|who are they|the three are|they are:|include:|namely:|such as:|here they are)\s*:?\s*$)/i.test(snip)) return true;
        return false;
    });

    // Entity-void detection: if the combined top-5 snippets contain no proper-noun phrases
    // (e.g. "King Charles", "Emperor Naruhito"), treat the entire batch as teaser-level and
    // trigger deep crawl with a wider candidate pool to find sources that actually name entities.
    const combinedTop5Text = deduped.slice(0, 5)
        .map(item => `${item.title || ''} ${item.snippet || ''} ${item.fullArticleText || ''}`)
        .join(' ');
    const hasNamedEntitiesInTop5 = /[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})+/.test(combinedTop5Text);
    const isEntityVoidBatch = !hasNamedEntitiesInTop5 && /\b(?:who|which|name|person|people|individual|they|their|three|two|four|five|six|seven|eight|nine|ten|\d+)\b/i.test(normalizedQuery);

    const elapsedPublicMs = performance.now() - startTime;
    const remainingCrawlBudget = Math.max(0, boundedTimeoutMs - elapsedPublicMs - 150);
    const callerSkippedAutoCrawl = options.skipAutoDeepCrawl === true && options.allowDeepCrawl === false;
    if (!callerSkippedAutoCrawl && (options.skipAutoDeepCrawl !== true || hasIncompleteOrTeaserSnippet || isEntityVoidBatch || options.allowDeepCrawl === true) && remainingCrawlBudget >= 400) {
        // Use a larger candidate pool when snippets are teaser-only or entity-void so articles ranked
        // further down the list also get deep-crawled. Pass the query so the relevance gate in
        // article-extractor.js can evaluate paragraphs against the actual search intent.
        const crawlLimit = isEntityVoidBatch ? 8 : (hasIncompleteOrTeaserSnippet ? 6 : 5);
        await enrichSearchResultsWithDeepCrawl(deduped, crawlLimit, {
            timeoutMs: Math.min(2000, remainingCrawlBudget),
            query: normalizedQuery
        }).catch(() => {});
    }

    if (tracker) {
        tracker.markUsedInAnswer(deduped);
        tracker.logReport();
        deduped.__telemetry = tracker.getReport();
    }

    const finalEval = earlyExitCorroboration || evaluateDeepCorroboration(deduped);
    deduped.__earlyExit = {
        exitReason,
        timeToExitMs,
        sourceCount: finalEval.verifiedCount,
        domainCount: finalEval.domainCount
    };

    return deduped;
}

export async function searchWikipedia(query, options = {}) {
    const limit = clampInt(options.limit, 4, 1, 10);
    const timeoutMs = Math.min(Number(options.timeoutMs) || PUBLIC_SOURCE_TIMEOUT_MS, PUBLIC_SOURCE_TIMEOUT_MS);
    const signal = options.signal;
    const url = new URL(WIKIPEDIA_SEARCH_URL);
    url.searchParams.set('action', 'query');
    url.searchParams.set('list', 'search');
    url.searchParams.set('srsearch', query);
    url.searchParams.set('srlimit', String(limit));
    url.searchParams.set('format', 'json');
    const response = await fetchWithTimeout(url.toString(), {
        headers: {
            Accept: 'application/json',
            'User-Agent': 'UnifyAssistant/2.0 (https://github.com/unify; contact@unify.ai)'
        },
        signal
    }, timeoutMs);
    if (!response.ok) return [];
    const data = await response.json();
    const hits = Array.isArray(data?.query?.search) ? data.query.search : [];
    const summaries = await Promise.all(
        hits.slice(0, limit).map(async (hit) => {
            const title = String(hit?.title || '').trim();
            if (!title) return null;
            const [summary, infobox] = await Promise.all([
                fetchWikipediaSummary(title, { timeoutMs, signal }).catch(() => null),
                fetchWikipediaInfobox(title, { timeoutMs, signal }).catch(() => null)
            ]);
            return normalizeWikipediaItem(summary || hit, query, infobox);
        })
    );
    const isEventQuery = EVENT_QUERY_RE.test(query) && !CREATIVE_WORK_INTENT_RE.test(query);
    const nonDisambig = summaries.filter(item => item && item.title && item.url && !/\bmay refer to:/i.test(item.description || ''));
    const valid = isEventQuery
        ? nonDisambig.filter(item => !CREATIVE_ADAPTATION_SOURCE_RE.test(`${item.title || ''} ${item.description || ''} ${String(item.snippet || '').slice(0, 260)}`))
        : nonDisambig;
    return valid.length ? valid : (nonDisambig.length ? nonDisambig : summaries.filter(item => item && item.title && item.url));
}

export async function searchGoogleNewsRss(query, options = {}) {
    const limit = clampInt(options.limit, 8, 1, 20);
    const rawQ = String(query || '').trim();
    if (!rawQ) return [];
    const encoded = encodeURIComponent(rawQ);

    const region = resolveRegionFromTimeZone(options.timeZone); const url = `https://news.google.com/rss/search?q=${encoded}&hl=${encodeURIComponent(options.timeZone ? region.hl : 'en')}&gl=${encodeURIComponent(region.gl)}&ceid=${encodeURIComponent(region.ceid)}`;

    const response = await fetchWithTimeout(url, {
        signal: options.signal,
        headers: {
            'Accept': 'application/rss+xml, application/xml, text/xml, */*',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
        }
    }, Math.min(Number(options.timeoutMs) || PUBLIC_SOURCE_TIMEOUT_MS, PUBLIC_SOURCE_TIMEOUT_MS)).catch(() => null);

    if (!response || !response.ok) return [];
    const xml = await response.text().catch(() => '');
    if (!xml || !xml.includes('<item>')) return [];

    const items = parseGoogleNewsRssXml(xml, rawQ, limit);

    // Concurrently decode top Google News JS-redirect URLs into direct publisher links
    if (options.decodeUrls !== false && items.length > 0) {
        const decodeCount = limit > 8 ? 10 : 5;
        await Promise.allSettled(items.slice(0, decodeCount).map(async (item) => {
            if (item.url && item.url.includes('news.google.com')) {
                const resolved = await decodeGoogleNewsUrl(item.url, { timeoutMs: 1400, signal: options.signal });
                if (resolved && resolved.startsWith('http') && !resolved.includes('news.google.com')) {
                    item.url = resolved;
                    const host = getDomainFromUrl(resolved);
                    if (host) item.domain = host;
                }
            }
        }));
    }

    return items;
}

function cleanXmlEntities(str) {
    return String(str || '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&#160;/g, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/g, "'")
        .replace(/&apos;/gi, "'")
        .replace(/&mdash;/gi, '—')
        .replace(/&ndash;/gi, '–')
        .replace(/&#8217;/g, "'")
        .replace(/&#8216;/g, "'")
        .replace(/&#8220;/g, '"')
        .replace(/&#8221;/g, '"')
        .replace(/&#8211;/g, '-')
        .replace(/&#8212;/g, '—')
        .replace(/&hellip;/gi, '...')
        .replace(/\s+/g, ' ')
        .trim();
}

function parseGoogleNewsRssXml(xml, query, limit = 8) {
    const items = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
    let match;

    while ((match = itemRegex.exec(xml)) !== null && items.length < limit) {
        const itemBlock = match[1];
        const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(itemBlock);
        const linkMatch = /<link>([\s\S]*?)<\/link>/i.exec(itemBlock);
        const pubDateMatch = /<pubDate>([\s\S]*?)<\/pubDate>/i.exec(itemBlock);
        const descMatch = /<description>([\s\S]*?)<\/description>/i.exec(itemBlock);
        const sourceMatch = /<source\s+url="([^"]*)"[^>]*>([\s\S]*?)<\/source>/i.exec(itemBlock);

        let rawTitle = cleanSnippetText(titleMatch?.[1] || '');
        let link = decodeHtmlEntities(linkMatch?.[1] || '').trim();
        const pubDate = cleanSnippetText(pubDateMatch?.[1] || '');
        let desc = cleanSnippetText(descMatch?.[1] || '');
        const sourceUrl = decodeHtmlEntities(sourceMatch?.[1] || '').trim();
        const sourceName = cleanSnippetText(sourceMatch?.[2] || '');

        let publisher = sourceName;
        if (rawTitle.includes(' - ')) {
            const parts = rawTitle.split(' - ');
            if (!publisher && parts.length > 1) {
                publisher = parts[parts.length - 1].trim();
            }
        }

        if (rawTitle && link) {
            const sourceDomain = sourceUrl ? getDomainFromUrl(sourceUrl) : '';
            const linkDomain = getDomainFromUrl(link);
            const domain = (sourceDomain && !sourceDomain.includes('google.com'))
                ? sourceDomain
                : (linkDomain || 'news.google.com');

            items.push({
                title: rawTitle,
                description: desc || rawTitle,
                snippet: desc || rawTitle,
                url: link,
                domain: domain,
                publisherDomain: sourceDomain && !sourceDomain.includes('google.com') ? sourceDomain : '',
                publisherUrl: sourceUrl,
                discoveryUrl: link,
                originalUrl: link,
                publisher: publisher || domain,
                source: publisher ? `${publisher} (Google News)` : 'Google News',
                sourceType: 'trusted_news',
                sourceLabel: publisher ? `Google News / ${publisher}` : 'Google News',
                date: pubDate,
                timestamp: pubDate ? (new Date(pubDate).getTime() || Date.now()) : Date.now(),
                confidence: 0.94
            });
        }
    }

    return items.sort((a, b) => b.timestamp - a.timestamp);
}

export async function recoverPublisherArticleUrl(source, options = {}) {
    const query = buildPublisherRecoveryQuery(source);
    if (!query || options.signal?.aborted) return '';
    const scope = researchTimeoutSignal(Number(options.timeoutMs) || 1400, options.signal);
    const candidates = [];
    let stop;
    const cancelled = new Promise(resolve => {
        stop = resolve;
        scope.signal.addEventListener('abort', stop, { once: true });
        if (scope.signal.aborted) resolve();
    });
    try {
        await Promise.race([
            Promise.allSettled([searchDuckDuckGoHtml, searchSearXNGRacer].map(async search => {
                const results = await search(query, { limit: 4, timeoutMs: Number(options.timeoutMs) || 1400, signal: scope.signal });
                if (!scope.signal.aborted) candidates.push(...(Array.isArray(results) ? results : []));
            })),
            cancelled
        ]);
        return candidates.find(candidate => isMatchingPublisherArticle(candidate, source))?.url || '';
    } finally { scope.signal.removeEventListener('abort', stop); scope.abort(); scope.dispose(); }
}

export async function crawlArticleBody(url, options = {}) {
    if (!isPublicWebUrl(url) || options.signal?.aborted) return null;
    const start = Date.now();
    const crawl4AiEnabled = hasCrawl4AiConfig();
    // Crawl4AI no longer disables the other extractors: its failure/empty
    // result falls through to TinyFish, then Jina (A7).
    const tinyFishEnabled = isTinyFishEnabled();
    const jinaEnabled = isJinaReaderEnabled();
    const hasRemoteFallback = crawl4AiEnabled || tinyFishEnabled || jinaEnabled;
    const defaultPageTimeout = crawl4AiEnabled
        ? Math.max(RESEARCH_LIMITS.PAGE_MS, (tinyFishEnabled || jinaEnabled) ? 10000 : 8000)
        : (tinyFishEnabled && jinaEnabled
            ? Math.max(RESEARCH_LIMITS.PAGE_MS, 7500)
            : (hasRemoteFallback ? Math.max(RESEARCH_LIMITS.PAGE_MS, 5500) : RESEARCH_LIMITS.PAGE_MS));
    const timeoutMs = Math.min(Number(options.timeoutMs) || defaultPageTimeout, 10000);
    const scope = researchTimeoutSignal(timeoutMs, options.signal);
    const source = preserveDiscoveryMetadata({ ...options.source, url });
    const remaining = () => Math.max(0, timeoutMs - (Date.now() - start));
    const metadata = () => ({
        ...(source.publisher ? { publisher: source.publisher } : {}),
        ...(source.publisherDomain ? { publisherDomain: source.publisherDomain } : {}),
        ...(source.discoveryUrl ? { discoveryUrl: source.discoveryUrl, originalUrl: source.originalUrl || source.discoveryUrl } : {})
    });
    try {
        if (isGoogleNewsWrapper(url)) {
            const decoded = await decodeGoogleNewsUrl(url, { signal: scope.signal, timeoutMs: Math.min(1800, Math.max(400, timeoutMs * 0.45)) });
            if (decoded && !isGoogleNewsWrapper(decoded) && isPublicWebUrl(decoded)) url = decoded;
            else {
                url = await recoverPublisherArticleUrl(source, { signal: scope.signal, timeoutMs: Math.min(1600, Math.max(1, remaining() - 800)) });
                if (!url) {
                    options.onDiagnostic?.({ stage: 'page_reading', provider: 'publisher_recovery', reason: 'publisher_url_unresolved', durationMs: Date.now() - start });
                    return null;
                }
            }
        }
        if (scope.signal.aborted || remaining() < 100) return null;
        const htmlTimeout = crawl4AiEnabled
            ? Math.min(1200, remaining())
            : (tinyFishEnabled && jinaEnabled
                ? Math.min(1200, remaining())
                : (hasRemoteFallback ? Math.min(2000, remaining()) : remaining()));
        const html = await crawlArticleResilient(url, options.query || '', { ...options, signal: scope.signal, timeoutMs: htmlTimeout });
        if (html) return { ...html, ...metadata() };
        if (scope.signal.aborted || remaining() < 500 || !hasRemoteFallback) {
            options.onDiagnostic?.({ stage: 'page_reading', provider: 'html', reason: scope.signal.aborted ? 'timeout' : 'page_extraction_failed', durationMs: Date.now() - start });
            return null;
        }
        if (crawl4AiEnabled) {
            const hasExtractorFallback = tinyFishEnabled || jinaEnabled;
            // Reserve time for the fallback extractors instead of letting
            // Crawl4AI consume the whole page budget.
            const crawl4AiTimeout = hasExtractorFallback
                ? Math.min(6000, Math.max(1000, remaining() - 2500))
                : Math.min(7500, remaining());
            const rendered = await extractWithCrawl4Ai({ url, query: options.query || '', textLimit: 12000, timeoutMs: crawl4AiTimeout, skipCache: options.skipCache === true, signal: scope.signal }).catch(() => null);
            const bodyText = String(rendered?.text || rendered?.markdown || '').trim();
            if (!scope.signal.aborted && bodyText.length >= 100 && assessSourceRelevance(options.query || '', { title: rendered?.title, text: bodyText }).relevant) {
                return { bodyText, url: rendered.url || url, title: rendered.title, pubDate: rendered.date || '', dateOrigin: 'inferred', fetchedAt: rendered.fetchedAt, extractor: 'crawl4ai', links: [], ...metadata() };
            }
            options.onDiagnostic?.({ stage: 'page_reading', provider: 'crawl4ai', reason: scope.signal.aborted ? 'timeout' : 'page_extraction_failed', durationMs: Date.now() - start });
            if (scope.signal.aborted || remaining() < 500 || !hasExtractorFallback) return null;
            // Fall through to TinyFish / Jina below.
        }
        if (tinyFishEnabled) {
            let tfDiagSent = false;
            const tfTimeout = jinaEnabled ? Math.min(2600, Math.max(800, remaining() - 2800)) : Math.min(3800, remaining());
            const tf = await extractWithTinyFish({ url, query: options.query || '', textLimit: 12000, timeoutMs: tfTimeout, skipCache: options.skipCache === true, signal: scope.signal, onDiagnostic: diag => { tfDiagSent = true; options.onDiagnostic?.({ stage: 'page_reading', provider: 'tinyfish_fetch', reason: diag?.reason || 'provider_error', durationMs: Date.now() - start }); } }).catch(() => null);
            const tfText = String(tf?.text || '').trim();
            if (!scope.signal.aborted && tfText.length >= 100 && assessSourceRelevance(options.query || '', { title: tf?.title, text: tfText }).relevant) {
                return { bodyText: tfText, url: isPublicWebUrl(tf?.url) ? tf.url : url, title: tf?.title || '', pubDate: tf?.date || '', dateOrigin: 'inferred', fetchedAt: tf?.fetchedAt, extractor: 'tinyfish_fetch', links: [], ...metadata() };
            }
            if (!tfDiagSent) {
                options.onDiagnostic?.({ stage: 'page_reading', provider: 'tinyfish_fetch', reason: scope.signal.aborted ? 'timeout' : 'irrelevant_or_short', durationMs: Date.now() - start });
            }
            if (!jinaEnabled || scope.signal.aborted || remaining() < 500) {
                return null;
            }
        }
        let jinaDiagSent = false;
        const jina = await extractWithJinaReader({ url, query: options.query || '', textLimit: 12000, timeoutMs: Math.min(4500, remaining()), skipCache: options.skipCache === true, signal: scope.signal, onDiagnostic: diag => { jinaDiagSent = true; options.onDiagnostic?.({ stage: 'page_reading', provider: 'jina_reader', reason: diag?.reason || 'provider_error', durationMs: Date.now() - start }); } }).catch(() => null);
        const bodyText = String(jina?.text || '').trim();
        if (scope.signal.aborted || bodyText.length < 100 || !assessSourceRelevance(options.query || '', { title: jina?.title, text: bodyText }).relevant) {
            if (!jinaDiagSent) {
                options.onDiagnostic?.({ stage: 'page_reading', provider: 'jina_reader', reason: scope.signal.aborted ? 'timeout' : 'irrelevant_or_short', durationMs: Date.now() - start });
            }
            return null;
        }
        return { bodyText, url: isPublicWebUrl(jina?.url) ? jina.url : url, title: jina?.title || '', pubDate: jina?.date || '', dateOrigin: 'inferred', fetchedAt: jina?.fetchedAt, extractor: 'jina_reader', links: [], ...metadata() };
    } finally { scope.abort(); scope.dispose(); }
}

export function extractCleanArticleText(html, url = '', query = '') {
    return extractArticleFromHtml(html, url, query);
}

export async function enrichSearchResultsWithDeepCrawl(results, limit = 3, options = {}) {
    if (!Array.isArray(results) || !results.length) return results;
    const crawlTimeout = Math.min(Number(options?.timeoutMs) || 2000, 2500);

    // Decode any remaining Google News wrapper URLs so direct publisher URLs can be crawled
    await Promise.allSettled(results.slice(0, limit + 4).map(async (item) => {
        const u = String(item?.url || '');
        if (u.includes('news.google.com')) {
            const decoded = await decodeGoogleNewsUrl(u, { timeoutMs: Math.min(crawlTimeout, 1500) });
            if (decoded && decoded.startsWith('http') && !decoded.includes('news.google.com')) {
                item.url = decoded;
                const host = getDomainFromUrl(decoded);
                if (host) item.domain = host;
            }
        }
    }));
    
    // Prioritize direct, crawlable article URLs (avoiding redirect wrappers and encyclopedia lookups)
    const directCandidates = results.filter(item => {
        const u = String(item?.url || '');
        return u.startsWith('http') &&
            !u.includes('news.google.com') &&
            !u.includes('vertexaisearch.cloud.google.com') &&
            !u.includes('wikipedia.org') &&
            !u.includes('wikidata.org') &&
            !u.includes('.example');
    });

    const candidates = directCandidates.length > 0
        ? directCandidates.slice(0, limit)
        : results.slice(0, limit);

    const crawlPromises = candidates.map(item => {
        const u = String(item?.url || '');
        if (!u || !u.startsWith('http') || u.includes('wikipedia.org') || u.includes('wikidata.org') || u.includes('.example')) return Promise.resolve(null);
        return crawlArticleBody(item.url, { timeoutMs: crawlTimeout, query: item?.query || options?.query || '', source: item }).catch(() => null);
    });

    const settled = await Promise.allSettled(crawlPromises);
    settled.forEach((res, i) => {
        const item = candidates[i];
        if (!item) return;
        if (res.status === 'fulfilled' && res.value?.bodyText && res.value.bodyText.length >= 80) {
            const cleanBody = res.value.bodyText.trim();
            const hasSentences = cleanBody.split(/[.!?]\s+/).length >= 2;
            const isBoilerplate = /\b(?:contact us|advertise with us|call us|jobs at|subscribe (?:now|today|to our|for free)|telegram channel|\+\d{2,4}\s*\(\d+\))\b/i.test(cleanBody.slice(0, 200));
            if (!isBoilerplate && hasSentences) {
                item.fullArticleText = cleanBody;
                item.extract = cleanBody;
                item.snippet = cleanBody.slice(0, 1200);
                item.description = cleanBody.slice(0, 1200);
                if (res.value.pubDate && !item.date) {
                    item.date = res.value.pubDate;
                }
                item.deepCrawled = true;
                item.pageFetched = true;
                item.extractionStatus = 'extracted';
                item.fetchedAt = res.value.fetchedAt || new Date().toISOString();
                item.accessible = true;
                item.isScraped = true;


            }
        } else if (res.status === 'fulfilled' && res.value?.bodyText) {
            item.fullArticleText = res.value.bodyText;
            item.extract = res.value.bodyText;
            if (!item.snippet || item.snippet === item.title || item.snippet.length < 60) {
                item.snippet = res.value.bodyText.slice(0, 1000);
                item.description = res.value.bodyText.slice(0, 1000);
            }
            if (res.value.pubDate && !item.date) {
                item.date = res.value.pubDate;
            }
            item.deepCrawled = true;
            item.accessible = true;
        } else if (res.status === 'rejected' || (res.status === 'fulfilled' && !res.value)) {
            item.accessible = false;
        }
    });

    return results;
}

export async function searchGdeltNews(query, options = {}) {
    const limit = clampInt(options.limit, 8, 1, 20);
    const url = new URL(GDELT_DOC_URL);
    url.searchParams.set('query', query);
    url.searchParams.set('mode', 'ArtList');
    url.searchParams.set('format', 'json');
    url.searchParams.set('maxrecords', String(Math.min(limit, 20)));
    url.searchParams.set('sort', 'HybridRel');

    const response = await fetchWithTimeout(url.toString(), {
        headers: { Accept: 'application/json' }, signal: options.signal
    }, Math.min(Number(options.timeoutMs) || PUBLIC_SOURCE_TIMEOUT_MS, PUBLIC_SOURCE_TIMEOUT_MS));
    if (!response.ok) { options.onDiagnostic?.({ provider: 'gdelt', reason: `http_${response.status}` }); return []; }
    const data = await response.json();
    const articles = Array.isArray(data?.articles) ? data.articles : [];
    return articles
        .map((item, index) => normalizeGdeltItem(item, query, index))
        .filter(item => item.title && item.url);
}

export async function searchWikidata(query, options = {}) {
    const limit = clampInt(options.limit, 3, 1, 10);
    const url = new URL(WIKIDATA_SEARCH_URL);
    url.searchParams.set('action', 'wbsearchentities');
    url.searchParams.set('search', query);
    url.searchParams.set('language', 'en');
    url.searchParams.set('uselang', 'en');
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('format', 'json');

    const response = await fetchWithTimeout(url.toString(), {
        headers: {
            Accept: 'application/json',
            'User-Agent': 'UnifyAssistant/2.0 (https://github.com/unify; contact@unify.ai)'
        },
        signal: options.signal
    }, Math.min(Number(options.timeoutMs) || PUBLIC_SOURCE_TIMEOUT_MS, PUBLIC_SOURCE_TIMEOUT_MS));
    if (!response.ok) return [];
    const data = await response.json();
    const hits = Array.isArray(data?.search) ? data.search : [];
    return hits
        .map((item, index) => normalizeWikidataItem(item, query, index))
        .filter(item => item.title && item.url);
}

export async function searchGovernmentRole(query, options = {}) {
    const intent = parseGovernmentRoleQuery(query);
    if (!intent) return [];
    const limit = clampInt(options.limit, 3, 1, 6);
    const timeoutMs = Math.min(Number(options.timeoutMs) || 1500, 1500);
    const signal = options.signal;
    if (signal?.aborted) return [];

    const roleTitle = formatRoleDisplayTitle(intent.role);
    const directTitle = `${roleTitle} of ${intent.jurisdiction}`;
    const wikiQuery = `List of ${intent.role}s of ${intent.jurisdiction}`;

    // Fast-path: query direct canonical role page on Wikipedia first (<= 1500ms)
    const directWiki = await searchWikipedia(directTitle, { limit: 1, timeoutMs, signal }).catch(() => []);
    if (signal?.aborted) return [];
    if (directWiki.length && directWiki[0].infobox && (directWiki[0].infobox.incumbent || directWiki[0].infobox.government_head)) {
        return directWiki;
    }

    const jurisdiction = await resolveWikidataEntity(intent.jurisdiction, { timeoutMs, signal }).catch(() => null);
    if (signal?.aborted) return [];
    if (jurisdiction?.id) {
        const sparql = buildGovernmentRoleSparql(intent, jurisdiction.id, limit);
        try {
            const response = await fetchWithTimeout(`${WIKIDATA_SPARQL_URL}?query=${encodeURIComponent(sparql)}&format=json`, {
                headers: {
                    Accept: 'application/sparql-results+json, application/json',
                    'User-Agent': 'UnifyAssistant/2.0 (https://github.com/unify; contact@unify.ai)'
                },
                signal
            }, timeoutMs);
            if (response.ok) {
                const data = await response.json();
                const bindings = normalizeGovernmentRoleBindings(data, intent, jurisdiction, query).slice(0, limit);
                if (bindings.length) return bindings;
            }
        } catch (_) {}
    }

    if (signal?.aborted) return [];
    const wikiResults = await searchWikipedia(wikiQuery, { limit: 2, timeoutMs, signal }).catch(() => []);
    return directWiki.length ? [...directWiki, ...wikiResults] : wikiResults;
}

export async function resolveWikidataEntity(label, options = {}) {
    const query = normalizeSearchQuery(label);
    if (!query) return null;
    const cacheKey = query.toLowerCase();
    if (WIKIDATA_ENTITY_CACHE.has(cacheKey)) {
        return undefined; // Realtime policy: entity data refetched live.
    }
    const timeoutMs = Math.min(Number(options.timeoutMs) || 1500, 1500);
    const signal = options.signal;
    const url = new URL(WIKIDATA_SEARCH_URL);
    url.searchParams.set('action', 'wbsearchentities');
    url.searchParams.set('search', query);
    url.searchParams.set('language', 'en');
    url.searchParams.set('uselang', 'en');
    url.searchParams.set('limit', '5');
    url.searchParams.set('format', 'json');
    const response = await fetchWithTimeout(url.toString(), {
        headers: {
            Accept: 'application/json',
            'User-Agent': 'UnifyAssistant/2.0 (https://github.com/unify; contact@unify.ai)'
        },
        signal
    }, timeoutMs);
    if (!response.ok) return null;
    const data = await response.json();
    const hits = Array.isArray(data?.search) ? data.search : [];
    const ranked = hits
        .map((item, index) => ({
            id: String(item?.id || '').trim(),
            label: String(item?.label || '').trim(),
            description: String(item?.description || '').trim(),
            conceptUri: String(item?.concepturi || '').trim(),
            score: scoreWikidataEntityCandidate(query, item, index)
        }))
        .filter(item => /^Q\d+$/.test(item.id) && item.label)
        .sort((a, b) => b.score - a.score);
    const result = ranked[0] || null;
    if (result) {
        if (WIKIDATA_ENTITY_CACHE.size > 500) {
            const first = WIKIDATA_ENTITY_CACHE.keys().next().value;
            WIKIDATA_ENTITY_CACHE.delete(first);
        }
        // Realtime policy: entity result is not stored for reuse.
    }
    return result;
}

export async function searchReddit(query, options = {}) {
    const limit = clampInt(options.limit, 3, 1, 10);
    const url = new URL(REDDIT_SEARCH_URL);
    url.searchParams.set('q', query);
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('sort', 'relevance');
    url.searchParams.set('t', 'year');

    const response = await fetchWithTimeout(url.toString(), {
        headers: {
            Accept: 'application/json',
            'User-Agent': 'JARVISAssistant/1.0 public-source-search'
        }
    }, PUBLIC_SOURCE_TIMEOUT_MS);
    if (!response.ok) return [];
    const data = await response.json();
    const posts = Array.isArray(data?.data?.children) ? data.data.children : [];
    return posts
        .map((entry, index) => normalizeRedditItem(entry?.data || entry, query, index))
        .filter(item => item.title && item.url);
}

export async function searchSerper(query, options = {}) {
    const apiKey = getSerperApiKey();
    if (!apiKey) return [];

    const normalizedQuery = normalizeSearchQuery(query);
    if (!normalizedQuery) return [];

    const limit = clampInt(options.limit, 8, 1, 20);
    let response;
    try {
        response = await fetchWithTimeout(SERPER_SEARCH_URL, {
            method: 'POST',
            signal: options.signal,
            headers: {
                'Content-Type': 'application/json',
                'X-API-KEY': apiKey
            },
            body: JSON.stringify({
                q: normalizedQuery,
                num: Math.min(20, Math.max(10, limit))
            })
        }, Math.min(Number(options.timeoutMs) || SEARCH_TIMEOUT_MS, RESEARCH_PROVIDER_MS));
    } catch (error) {
        if (error?.name === 'AbortError') {
            throw createSearchError({
                code: 'search_timeout',
                httpStatus: 504,
                publicMessage: 'Live search timed out while contacting Serper.',
                retryable: true
            });
        }
        throw createSearchError({
            code: 'search_network_error',
            httpStatus: 502,
            publicMessage: 'Live search could not reach Serper from the server.',
            retryable: true
        });
    }

    if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw createSerperStatusError(response.status, detail);
    }

    const data = await response.json();
    return normalizeSerperResults(data, normalizedQuery).slice(0, limit);
}

export async function searchExa(query, options = {}) {
    // Credential/host pairing is strict: the Exa key goes only to
    // api.exa.ai, the gateway token only to the configured gateway URL.
    // A gateway token without a gateway URL disables the provider with
    // a diagnostic and no request (never a fallback to api.exa.ai).
    const config = resolveExaSearchConfig();
    if (!config.enabled) {
        if (config.diagnostic) {
            options.onDiagnostic?.({ provider: 'exa', reason: config.diagnostic });
        }
        return [];
    }

    const normalizedQuery = normalizeSearchQuery(query);
    if (!normalizedQuery) return [];

    const limit = clampInt(options.limit, 8, 1, 20);
    const plannedQueries = Array.isArray(options.plannedQueries)
        ? options.plannedQueries.map(item => normalizeSearchQuery(item)).filter(Boolean)
        : [];
    const querySet = Array.from(new Set([normalizedQuery, ...plannedQueries])).slice(0, 4);

    const exaEndpoint = config.endpoint;
    const headers = config.mode === 'gateway'
        ? {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${getAiGatewayToken()}`
        }
        : {
            'Content-Type': 'application/json',
            'x-api-key': getExaApiKey()
        };

    const searchPayload = {
        type: 'auto',
        numResults: Math.min(limit, 10),
        contents: {
            text: { maxCharacters: 3000 },
            summary: true,
            highlights: { numSentences: 3, highlightsPerUrl: 3 }
        }
    };
    if (Array.isArray(options.includeDomains) && options.includeDomains.length) {
        searchPayload.includeDomains = options.includeDomains;
    }
    if (Array.isArray(options.excludeDomains) && options.excludeDomains.length) {
        searchPayload.excludeDomains = options.excludeDomains;
    }
    if (options.startPublishedDate) {
        searchPayload.startPublishedDate = options.startPublishedDate;
    }
    if (options.endPublishedDate) {
        searchPayload.endPublishedDate = options.endPublishedDate;
    }

    const settled = await Promise.allSettled(querySet.map(async (candidate, queryIndex) => {
        const response = await fetchWithTimeout(exaEndpoint, {
            method: 'POST',
            signal: options.signal,
            headers,
            body: JSON.stringify({
                ...searchPayload,
                query: candidate
            })
        }, Math.min(Number(options.timeoutMs) || SEARCH_TIMEOUT_MS, RESEARCH_PROVIDER_MS));
        if (!response.ok) {
            const detail = await response.text().catch(() => '');
            throw createSearchError({
                code: `exa_status_${response.status}`,
                httpStatus: response.status,
                publicMessage: `Exa search failed${detail ? `: ${sanitizeUpstreamDetail(detail)}` : '.'}`,
                retryable: response.status >= 500 || response.status === 429
            });
        }
        const data = await response.json();
        return normalizeExaResults(data, normalizedQuery, queryIndex);
    }));

    return dedupeSearchResults(settled.flatMap(result => result.status === 'fulfilled' ? result.value : []))
        .slice(0, limit);
}

export async function runVerifiedWebSearch(query, options = {}) {
    if (options.signal?.aborted) {
        return buildSearchSummary([], {
            query: normalizeSearchQuery(query),
            provider: 'public_sources',
            publicSourceCount: 0,
            warnings: ['Search cancelled.']
        });
    }
    const cacheKey = buildSearchCacheKey(query, { ...options, mode: options.retrievalOnly === true ? 'verified-retrieval' : 'verified' });
    const cached = getSearchResponseCache(cacheKey, query, options);
    if (cached) {
        return {
            ...cached.data,
            cached: true,
            cacheHit: true,
            cacheAgeMs: cached.ageMs
        };
    }

    const limit = clampInt(options.limit, 8, 1, 20);
    const routerRoute = ['llm_router', 'local_current_resume', 'local_event_resume'].includes(options.precomputedRoute?.source) ? options.precomputedRoute : null;
    const distilled = routerRoute ? '' : distillSearchQuery(query);
    const normalizedQuery = normalizeSearchQuery(routerRoute?.standaloneQuery || distilled || query);
    const deterministicQueries = routerRoute ? [] : buildDeterministicSearchQueries(normalizedQuery);
    
    let geminiGroundingAnswer = null;
    let geminiPlanningWarning = '';
    const planningQueries = [];
    let initialGroundedResults = [];

    const routerQueries = options.precomputedRoute?.source === 'llm_router' && Array.isArray(options.precomputedRoute.searchQueries)
        ? options.precomputedRoute.searchQueries.filter(Boolean)
        : [];
    if (routerQueries.length > 0) {
        planningQueries.push(...routerQueries);
    }

    if (options.retrievalOnly !== true && hasGeminiKey()) {
        const [planRes, groundRes] = await Promise.allSettled([
            routerRoute
                ? Promise.resolve({ queries: routerQueries, warning: '' })
                : buildGeminiSearchPlan(normalizedQuery).catch(error => ({
                    queries: [],
                    warning: `gemini_query_planning_failed:${String(error?.code || error?.message || 'unknown')}`
                })),
            searchGeminiGrounding(normalizedQuery, { limit }).catch(() => null)
        ]);
        if (planRes.status === 'fulfilled' && planRes.value) {
            if (Array.isArray(planRes.value.queries)) planningQueries.push(...planRes.value.queries);
            if (planRes.value.warning) geminiPlanningWarning = planRes.value.warning;
        }
        if (groundRes.status === 'fulfilled' && groundRes.value) {
            if (groundRes.value.answer) {
                geminiGroundingAnswer = groundRes.value.answer;
            }
            if (Array.isArray(groundRes.value.results) && groundRes.value.results.length > 0) {
                initialGroundedResults = groundRes.value.results;
            }
            if (groundRes.value.error) {
                geminiPlanningWarning = [geminiPlanningWarning, `grounding_error:${groundRes.value.error}`].filter(Boolean).join('; ');
            }
        }
    }

    const searchQueries = routerRoute
        ? Array.from(new Set(routerQueries.length ? routerQueries : [normalizedQuery]))
        : Array.from(new Set([normalizedQuery, ...deterministicQueries, ...planningQueries]));

    // Search using clean APIs & scraperless engines (Gemini Grounding, Google News RSS, Wikipedia, Wikidata, GDELT)
    // allowDeepCrawl=true enables crawlArticleBody to fetch full article text from returned URLs (built-in free scraper)
    const publicSources = await searchPublicSources(normalizedQuery, {
        limit,
        plannedQueries: searchQueries,
        precomputedRoute: routerRoute,
        seedResults: initialGroundedResults,
        retrievalOnly: options.retrievalOnly === true,
        signal: options.signal,
        timeZone: options.timeZone,
        skipCache: options.skipCache === true || options.forceLive === true,
        skipAutoDeepCrawl: options.skipAutoDeepCrawl === true,
        allowDeepCrawl: options.skipAutoDeepCrawl !== true
    }).catch(() => []);

    const allCandidateSources = [
        ...initialGroundedResults,
        ...publicSources
    ];

    const publicResults = rankSources(normalizedQuery, dedupeSearchResults(allCandidateSources)
        .filter(item => isValidCitationSource(item, normalizedQuery, { route: routerRoute })), { route: routerRoute }).slice(0, limit);

    let warnings = buildSearchWarnings(publicResults, geminiPlanningWarning ? [geminiPlanningWarning] : []);
    
    let enhancedResults = publicResults;
    let geminiEnhanced = false;
    if (options.retrievalOnly !== true && hasGeminiKey()) {
        const enhanced = await enhanceResultsWithGemini(normalizedQuery, publicResults, { limit }).catch(error => ({
            results: publicResults,
            enhanced: false,
            warning: `gemini_enhancement_failed:${error?.upstreamStatus ? `http_${error.upstreamStatus}_` : ''}${String(error?.code || error?.message || 'unknown')}`
        }));
        enhancedResults = rankSources(normalizedQuery, dedupeSearchResults(enhanced.results || publicResults)
            .filter(item => isValidCitationSource(item, normalizedQuery, { route: routerRoute })), { route: routerRoute }).slice(0, limit);
        geminiEnhanced = Boolean(enhanced.enhanced);
        warnings = buildSearchWarnings(enhancedResults, [
            ...warnings,
            enhanced.warning || ''
        ].filter(Boolean));
    }

    const hasGrounding = enhancedResults.some(r => r.qualitySignals?.includes('google_search_grounding'));
    const hasSearx = enhancedResults.some(r => r.qualitySignals?.includes('searxng_json'));
    const provider = hasGrounding ? 'google_grounded_sources' : (hasSearx ? 'searxng_meta_sources' : 'public_sources');

    const summary = buildSearchSummary(enhancedResults, {
        query: normalizedQuery,
        provider,
        publicSourceCount: enhancedResults.length,
        geminiEnhanced: geminiEnhanced || Boolean(geminiGroundingAnswer),
        answer: geminiGroundingAnswer || undefined,
        answerProvider: geminiGroundingAnswer ? 'google_search_grounding' : undefined,
        warnings,
        telemetry: publicSources?.__telemetry || undefined
    });
    setSearchResponseCache(cacheKey, summary, options, query);
    return summary;
}

export async function runEvidenceFirstWebRag(query, options = {}) {
    const totalStart = performance.now();
    const FAST_PATH_BUDGET_MS = 3_500;
    const timing = {
        intentMs: 0,
        planningMs: 0,
        exaMs: 0,
        serperMs: 0,
        publicSourcesMs: 0,
        structuredLookupMs: 0,
        embeddingMs: 0,
        rerankMs: 0,
        crawlMs: 0,
        llmMs: 0,
        totalMs: 0,
        // Backward-compatibility aliases
        intentDetectionMs: 0,
        queryGenerationMs: 0,
        embeddingsMs: 0,
        rerankingMs: 0,
        deepCrawlMs: 0,
        finalLlmMs: 0,
        totalLatencyMs: 0
    };

    // Stage 0: Fast Deterministic Intent (< 1ms)
    const intentStart = performance.now();
    const distilledQuery = distillSearchQuery(query);
    const normalizedQuery = normalizeSearchQuery(distilledQuery || query);
    const limit = clampInt(options.limit, 8, 1, 20);
    if (!normalizedQuery) {
        return buildUnverifiedRagSummary(normalizedQuery, [], ['Empty query.']);
    }

    const routerRoute = ['llm_router', 'local_current_resume', 'local_event_resume'].includes(options.precomputedRoute?.source) ? options.precomputedRoute : null;
    const roleIntent = routerRoute ? routerRoleIntent(routerRoute)
        : (hasNamedPersonRoute(options.precomputedRoute) ? null : parseGovernmentRoleQuery(normalizedQuery));
    const isFastFactual = routerRoute
        ? Boolean(roleIntent || ['current', 'recent'].includes(routerRoute.temporal?.freshness || routerRoute.freshness))
        : Boolean(roleIntent || isCurrentTopicSearchQuery(normalizedQuery) || isDatedChangingFactSearchQuery(normalizedQuery));
    timing.intentMs = Number((performance.now() - intentStart).toFixed(1));
    timing.intentDetectionMs = timing.intentMs;

    // Cache Check: Sub-25ms L1/L2 Distributed Edge Cache
    const cacheKey = buildCacheKey('web_rag', normalizedQuery, { limit, hasNvidia: Boolean(process.env.NVIDIA_API_KEY) });
    const shouldSkipCache = options.skipCache === true || options.forceLive === true || options.chronological === true;
    if (!shouldSkipCache) {
        const cached = await getCachedRAGEntry(cacheKey).catch(() => null);
        if (cached && cached.data && Array.isArray(cached.data.results) && cached.data.results.some(r => r.fullArticleText && r.fullArticleText.length > 100)) {
            timing.totalMs = Number((performance.now() - totalStart).toFixed(1));
            timing.totalLatencyMs = timing.totalMs;
            return {
                ...cached.data,
                cached: true,
                cacheTier: cached.tier,
                cacheStale: cached.stale,
                cacheAgeMs: cached.ageMs,
                timing: {
                    ...cached.data.timing,
                    cacheLookupMs: timing.totalMs,
                    totalMs: timing.totalMs,
                    totalLatencyMs: timing.totalMs
                }
            };
        }
    }

    // Stage 1: Deterministic Query Generation (skip Gemini on fast path)
    const queryGenStart = performance.now();
    let plannedQueries = routerRoute
        ? (Array.isArray(routerRoute.searchQueries) && routerRoute.searchQueries.length
            ? routerRoute.searchQueries : [routerRoute.standaloneQuery || normalizedQuery])
        : (Array.isArray(options.plannedQueries) && options.plannedQueries.length > 0)
        ? options.plannedQueries
        : buildDeterministicSearchQueries(normalizedQuery);
    let planningWarning = '';
    if (!routerRoute && !isFastFactual && !plannedQueries.length && options.forceGeminiPlanning === true) {
        const planning = await buildGeminiSearchPlan(normalizedQuery).catch(error => ({
            queries: [],
            warning: `gemini_query_planning_failed:${String(error?.code || error?.message || 'unknown')}`
        }));
        plannedQueries = planning.queries || plannedQueries;
        planningWarning = planning.warning || '';
    }
    const phases = buildWebRagQueryPhases(normalizedQuery, plannedQueries, routerRoute);
    timing.planningMs = Number((performance.now() - queryGenStart).toFixed(1));
    timing.queryGenerationMs = timing.planningMs;

    const warnings = planningWarning ? [planningWarning] : [];
    const seen = new Set();
    let allResults = [];
    let finalGate = null;
    let finalAnswer = null;
    let finalPhase = 0;
    let embeddingUsed = false;
    let embeddingModel = '';
    let rerankUsed = false;
    let rerankModel = '';

    // Stage 2: Tiered Parallel Scraper Round (Fast Path)
    // Tier 1 scrapers: Google News RSS, Wikipedia, DuckDuckGo, Wikidata generic
    // Structured Wikidata SPARQL runs concurrently but independently
    // GDELT, Reddit, deep crawl, embeddings, reranking = fallback only
    const phase1Queries = phases[0] || [normalizedQuery];
    const searchStart = performance.now();
    const maxTotalTimeout = options.answer === false
        ? Math.min(Number(options.timeoutMs) || 4500, 4800)
        : Math.min(Number(options.timeoutMs) || 5500, 6000);
    const serverTimeoutMs = options.answer === false
        ? Math.max(500, maxTotalTimeout - 200)
        : maxTotalTimeout;

    const skipAutoDeepCrawl = options.skipAutoDeepCrawl !== undefined
        ? options.skipAutoDeepCrawl === true
        : (options.allowDeepCrawl === true ? false : (options.answer === false));
    const allowDeepCrawl = options.allowDeepCrawl !== undefined
        ? options.allowDeepCrawl === true
        : (options.answer !== false);

    const isLiveRag = Boolean(options.chronological || options.forceLive || options.liveMode || options.answer === false);
    const publicSearchPromise = searchPublicSources(normalizedQuery, {
        limit,
        plannedQueries: phase1Queries,
        precomputedRoute: routerRoute,
        skipStructuredRoles: true,
        skipAutoDeepCrawl,
        allowDeepCrawl,
        answer: options.answer,
        timeoutMs: serverTimeoutMs,
        dateContext: options.dateContext,
        dateFilter: options.dateFilter,
        chronological: isLiveRag,
        forceLive: options.forceLive,
        liveMode: options.liveMode,
        tracker: options.tracker,
        observability: options.observability,
        customGeminiKey: options.customGeminiKey,
        customGroqKey: options.customGroqKey
    }).then(r => {
        timing.publicSourcesMs = Number((performance.now() - searchStart).toFixed(1));
        return r;
    }).catch(error => {
        warnings.push(`rag_phase_1_failed:${String(error?.code || error?.message || 'unknown')}`);
        return [];
    });

    let rolePromise = null;
    let roleAbortController = null;
    if (roleIntent) {
        roleAbortController = new AbortController();
        const roleTimeout = Math.min(serverTimeoutMs, 1200);
        rolePromise = searchGovernmentRole(normalizedQuery, {
            limit: Math.min(3, limit),
            timeoutMs: roleTimeout,
            signal: roleAbortController.signal
        }).then(r => {
            timing.structuredLookupMs = Number((performance.now() - searchStart).toFixed(1));
            return r;
        }).catch(() => []);
    }

    // Await public sources
    const publicResults = (await publicSearchPromise) || [];

    let structRoleResults = [];
    if (rolePromise) {
        const elapsed = performance.now() - totalStart;
        const remainingBudget = Math.max(0, maxTotalTimeout - elapsed - 60);
        const verifiedPublicCount = publicResults.filter(item => isValidCitationSource(item, normalizedQuery, { route: routerRoute })).length;
        if (verifiedPublicCount >= 2) {
            // Once public search produces >= 2 verified sources, give role lookup only a small grace window within remaining budget
            const graceWindow = Math.min(150, remainingBudget);
            if (graceWindow > 0) {
                const roleRace = await Promise.race([
                    rolePromise,
                    new Promise(resolve => setTimeout(() => resolve('GRACE_EXPIRED'), graceWindow))
                ]);
                if (roleRace === 'GRACE_EXPIRED') {
                    try { roleAbortController.abort(); } catch (_) {}
                    structRoleResults = [];
                } else if (Array.isArray(roleRace)) {
                    structRoleResults = roleRace;
                }
            } else {
                try { roleAbortController.abort(); } catch (_) {}
                structRoleResults = [];
            }
        } else {
            // Slower public search (<2 verified sources): give role lookup the remaining server budget
            if (remainingBudget > 0) {
                const roleRace = await Promise.race([
                    rolePromise,
                    new Promise(resolve => setTimeout(() => resolve('BUDGET_EXPIRED'), remainingBudget))
                ]);
                if (roleRace === 'BUDGET_EXPIRED') {
                    try { roleAbortController.abort(); } catch (_) {}
                    structRoleResults = [];
                } else if (Array.isArray(roleRace)) {
                    structRoleResults = roleRace;
                }
            } else {
                try { roleAbortController.abort(); } catch (_) {}
                structRoleResults = [];
            }
        }
    }

    // Structured claims go first for priority
    for (const item of [...structRoleResults, ...publicResults]) {
        const key = normalizeResultKey(item);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        allResults.push(item);
    }

    // In-Process Hybrid Reranking (BM25 + Semantic Embeddings + Reciprocal Rank Fusion)
    allResults = await hybridRerank(normalizedQuery, dedupeSearchResults(allResults)
        .filter(item => isValidCitationSource(item, normalizedQuery, { route: routerRoute })), {
            skipEmbedding: options.skipEmbedding === true || options.answer === false,
            chronological: isLiveRag,
            forceLive: options.forceLive,
            liveMode: options.liveMode
        }).catch(() => rankSources(normalizedQuery, dedupeSearchResults(allResults).filter(item => isValidCitationSource(item, normalizedQuery, { route: routerRoute })), {
            chronological: isLiveRag,
            forceLive: options.forceLive,
            route: routerRoute
        }));
    allResults = allResults.slice(0, Math.max(limit, 8));

    // Fast return if caller only requests verified sources without backend LLM synthesis
    if (options.answer === false) {
        timing.totalMs = Number((performance.now() - totalStart).toFixed(1));
        timing.totalLatencyMs = timing.totalMs;
        // Stable-promote items with deep-crawled full article text so LLM gets substantive content.
        // Items with fullArticleText go first; within each tier, preserve existing rank order.
        const withContent = allResults.filter(item => item.fullArticleText && item.fullArticleText.length >= 80);
        const withoutContent = allResults.filter(item => !item.fullArticleText || item.fullArticleText.length < 80);
        const reordered = [...withContent, ...withoutContent];
        const results = reordered.slice(0, limit);
        return {
            provider: 'web_rag',
            results,
            sourceCount: results.length,
            distinctDomains: Array.from(new Set(results.map(item => item.domain).filter(Boolean))),
            distinctDomainCount: new Set(results.map(item => item.domain).filter(Boolean)).size,
            trustedCount: results.filter(item => item.trusted || item.sourceType === 'official_source').length,
            publicSourceCount: results.length,
            timing,
            warnings
        };
    }

    if (process.env.NVIDIA_API_KEY && allResults.length > 0 && options.skipEmbedding !== true) {
        const embStart = performance.now();
        const embeddingRank = await rankRagResultsWithEmbeddings(normalizedQuery, allResults).catch(() => ({ available: false, ranked: allResults, model: '' }));
        if (embeddingRank.available) {
            embeddingUsed = true;
            embeddingModel = embeddingRank.model || embeddingModel;
            allResults = embeddingRank.ranked.slice(0, Math.max(limit, 8));
        }
        timing.embeddingMs = Number((performance.now() - embStart).toFixed(1));
        timing.embeddingsMs = timing.embeddingMs;

        const rerankStart = performance.now();
        const rerankResult = await rerankRagResults(normalizedQuery, allResults).catch(() => ({ available: false, ranked: allResults, model: '' }));
        if (rerankResult.available) {
            rerankUsed = true;
            rerankModel = rerankResult.model || rerankModel;
            allResults = rerankResult.ranked.slice(0, Math.max(limit, 8));
            const queryDateIntent = extractQueryDateIntent(normalizedQuery);
            if (options.forceChronological === true || queryDateIntent.type !== 'neutral' || /\b(?:today|tonight|yesterday|yesterday's|today's|latest|current|recently|recent|breaking|newest|what('?s|\s+is)\s+new|updates?|hours?\s+ago|days?\s+ago|past\s+24\s+hours?|past\s+48\s+hours?|this\s+week|past\s+week|last\s+week|this\s+month|past\s+month|news|rate\s+cut|inflation|stocks?|markets?|ceasefire|war|election)\b/i.test(normalizedQuery)) {
                const now = Date.now();
                const NINETY_DAYS_MS = 90 * 24 * 3600 * 1000;
                allResults.sort((a, b) => {
                    const scoreA = Number(a.score ?? a.rrfScore ?? 0);
                    const scoreB = Number(b.score ?? b.rrfScore ?? 0);
                    const timeA = publishedDocumentTime(a) || 0;
                    const timeB = publishedDocumentTime(b) || 0;
                    if (timeA && timeB) {
                        if (Math.abs(scoreA - scoreB) >= 10 || (scoreA > 0 && scoreB > 0 && (scoreA >= scoreB * 1.3 || scoreB >= scoreA * 1.3))) {
                            return scoreB - scoreA;
                        }
                        if (timeA !== timeB) return timeB - timeA;
                        return scoreB - scoreA;
                    }
                    if (timeA && !timeB) {
                        if (scoreB >= scoreA + 10 || (scoreB > 0 && scoreA > 0 && scoreB >= scoreA * 1.3)) return scoreB - scoreA;
                        return (now - timeA) < NINETY_DAYS_MS ? -1 : 1;
                    }
                    if (!timeA && timeB) {
                        if (scoreA >= scoreB + 10 || (scoreA > 0 && scoreB > 0 && scoreA >= scoreB * 1.3)) return scoreB - scoreA;
                        return (now - timeB) < NINETY_DAYS_MS ? 1 : -1;
                    }
                    return scoreB - scoreA;
                });
            }
        }
        timing.rerankMs = Number((performance.now() - rerankStart).toFixed(1));
        timing.rerankingMs = timing.rerankMs;
    }

    // Stage 3: Early Exit — Deterministic Structured Claim / Leadership Extraction (<1ms)
    const directAnswer = extractDeterministicLiveFactAnswer(normalizedQuery, allResults);
    if (directAnswer?.verified && directAnswer.answer) {
        finalAnswer = directAnswer;
        finalGate = { pass: true, confidence: directAnswer.confidence, evidence: allResults };
    } else {
        finalGate = evaluateWebRagEvidence(normalizedQuery, allResults);
    }
    finalPhase = 1;

    // Stage 4: Fast LLM synthesis if deterministic didn't match but evidence passed gate
    if (!finalAnswer?.verified && finalGate.pass) {
        const llmStart = performance.now();
        finalAnswer = await buildGroundedRagAnswer(query, allResults, finalGate, {
            skipDeepCrawl: true,
            isWebForced: Boolean(options?.isWebForced || options?.webMode === 'force')
        })
            .catch(error => {
                warnings.push(`rag_answer_failed:${String(error?.code || error?.message || 'unknown')}`);
                return null;
            });
        timing.llmMs = Number((performance.now() - llmStart).toFixed(1));
        timing.finalLlmMs = timing.llmMs;
    }

    // Stage 5: Fallback — ONLY if Phase 1 failed to verify
    // Activates: GDELT, deep crawl, embeddings/reranking, secondary search, LLM
    const elapsed = performance.now() - totalStart;
    if (!finalAnswer?.verified && elapsed < FAST_PATH_BUDGET_MS) {
        finalPhase = 2;
        const fallbackQueries = (phases[1] && phases[1].length) ? phases[1] : [normalizedQuery];

        // Deep crawl top 2 results for more evidence (skip for simple leadership queries to maintain sub-second speed)
        if (!roleIntent || !isLeadershipOrRoleTerm(roleIntent.role)) {
            const crawlStart = performance.now();
            await enrichSearchResultsWithDeepCrawl(allResults, 2).catch(() => {});
            timing.crawlMs = Number((performance.now() - crawlStart).toFixed(1));
            timing.deepCrawlMs = timing.crawlMs;
        }

        // Parent-child chunk expansion on crawled / full articles
        const expandedChunks = [];
        for (const doc of allResults) {
            if (doc.fullArticleText && doc.fullArticleText.length > 400) {
                const parents = buildParentChildChunks(doc.fullArticleText, { url: doc.url, title: doc.title });
                parents.forEach(p => expandedChunks.push({
                    ...doc,
                    text: p.parentText,
                    description: p.parentText.slice(0, 300),
                    expandedFromParent: true
                }));
            }
        }
        if (expandedChunks.length) {
            allResults = [...expandedChunks.slice(0, 4), ...allResults];
        }

        if (fallbackQueries.length) {
            const extraPublic = await searchPublicSources(normalizedQuery, {
                limit,
                plannedQueries: fallbackQueries,
                precomputedRoute: routerRoute,
                skipStructuredRoles: false,
                skipAutoDeepCrawl: true,
                skipGdelt: false
            }).catch(() => []);
            for (const item of extraPublic) {
                const key = normalizeResultKey(item);
                if (!key || seen.has(key)) continue;
                seen.add(key);
                allResults.push(item);
            }
            allResults = rankSources(normalizedQuery, dedupeSearchResults(allResults)
                .filter(item => isValidCitationSource(item, normalizedQuery, { route: routerRoute })), {
                    chronological: isLiveRag,
                    forceLive: options.forceLive,
                    route: routerRoute
                })
                .slice(0, Math.max(limit, 8));
        }

        // Embeddings & reranking ONLY on fallback
        if (process.env.NVIDIA_API_KEY && allResults.length > 0) {
            const embStart = performance.now();
            const embeddingRank = await rankRagResultsWithEmbeddings(normalizedQuery, allResults).catch(() => ({ available: false, ranked: allResults, model: '' }));
            if (embeddingRank.available) {
                embeddingUsed = true;
                embeddingModel = embeddingRank.model || embeddingModel;
                allResults = embeddingRank.ranked.slice(0, Math.max(limit, 8));
            }
            timing.embeddingMs = Number((performance.now() - embStart).toFixed(1));
            timing.embeddingsMs = timing.embeddingMs;

            const rerankStart = performance.now();
            const rerankResult = await rerankRagResults(normalizedQuery, allResults).catch(() => ({ available: false, ranked: allResults, model: '' }));
            if (rerankResult.available) {
                rerankUsed = true;
                rerankModel = rerankResult.model || rerankModel;
                allResults = rerankResult.ranked.slice(0, Math.max(limit, 8));
                const queryDateIntent = extractQueryDateIntent(normalizedQuery);
                if (queryDateIntent.type !== 'neutral' || /\b(?:today|tonight|yesterday|yesterday's|today's|latest|current|recently|recent|breaking|newest|what('?s|\s+is)\s+new|updates?|hours?\s+ago|days?\s+ago|past\s+24\s+hours?|past\s+48\s+hours?|this\s+week|past\s+week|last\s+week|this\s+month|past\s+month|news)\b/i.test(normalizedQuery)) {
                    allResults.sort((a, b) => {
                        const timeA = publishedDocumentTime(a) || 0;
                        const timeB = publishedDocumentTime(b) || 0;
                        if (timeA && timeB) return timeB - timeA;
                        if (timeA && !timeB) return -1;
                        if (!timeA && timeB) return 1;
                        return 0;
                    });
                }
            }
            timing.rerankMs = Number((performance.now() - rerankStart).toFixed(1));
            timing.rerankingMs = timing.rerankMs;
        }

        finalGate = evaluateWebRagEvidence(normalizedQuery, allResults);
        const fallbackDirectAnswer = extractDeterministicLiveFactAnswer(normalizedQuery, allResults);
        if (fallbackDirectAnswer?.verified && fallbackDirectAnswer.answer) {
            finalAnswer = fallbackDirectAnswer;
        } else if (finalGate.pass) {
            const llmStart = performance.now();
            finalAnswer = await buildGroundedRagAnswer(query, allResults, finalGate, {
                allowDeepCrawl: false,
                isWebForced: Boolean(options?.isWebForced || options?.webMode === 'force')
            })
                .catch(error => {
                    warnings.push(`rag_fallback_answer_failed:${String(error?.code || error?.message || 'unknown')}`);
                    return null;
                });
            const extraLlm = Number((performance.now() - llmStart).toFixed(1));
            timing.llmMs = Number((timing.llmMs + extraLlm).toFixed(1));
            timing.finalLlmMs = timing.llmMs;
        }
    }

    timing.totalMs = Number((performance.now() - totalStart).toFixed(1));
    timing.totalLatencyMs = timing.totalMs;

    console.log(`[Search Latency Breakdown] query="${queryFingerprint(normalizedQuery)}" total=${timing.totalMs}ms | intent=${timing.intentMs}ms planning=${timing.planningMs}ms public=${timing.publicSourcesMs}ms structured=${timing.structuredLookupMs}ms embedding=${timing.embeddingMs}ms rerank=${timing.rerankMs}ms crawl=${timing.crawlMs}ms llm=${timing.llmMs}ms phase=${finalPhase}`);
    if (roleIntent && isLeadershipOrRoleTerm(roleIntent.role)) {
        console.log(`[Leadership RAG FastPath] query="${queryFingerprint(normalizedQuery)}" role="${roleIntent.role}" verified=${Boolean(finalAnswer?.verified)} total=${timing.totalMs}ms`);
    }

    const results = allResults.slice(0, limit);
    const gate = finalGate || evaluateWebRagEvidence(normalizedQuery, results);
    const triadScores = computeRagTriadEvaluation(normalizedQuery, finalAnswer?.answer || '', results);

    if (!finalAnswer?.verified || !finalAnswer.answer) {
        const unverifiedText = 'I could not verify this from retrieved sources.';
        const latencyBreakdown = {
            classifierMs: timing.intentMs,
            queryRewriteMs: timing.planningMs,
            structuredLookupMs: timing.structuredLookupMs,
            searchProvidersMs: timing.publicSourcesMs,
            crawlingMs: timing.crawlMs,
            rankingMs: timing.rerankMs,
            llmMs: timing.llmMs,
            totalLatencyMs: timing.totalMs
        };

        const unverifiedPayload = {
            provider: 'web_rag',
            answerProvider: 'web_rag_unverified',
            answer: gate.conflict
                ? 'Retrieved sources conflict, so I cannot verify this confidently.'
                : unverifiedText,
            verified: false,
            confidence: gate.confidence,
            evidenceUsed: [],
            results,
            sourceCount: results.length,
            answerEvidenceCount: gate.evidence.length,
            distinctDomains: Array.from(new Set(results.map(item => item.domain).filter(Boolean))),
            distinctDomainCount: new Set(results.map(item => item.domain).filter(Boolean)).size,
            trustedCount: results.filter(item => item.trusted || item.sourceType === 'official_source').length,
            publicSourceCount: results.length,
            geminiEnhanced: false,
            embeddingEnhanced: embeddingUsed,
            embeddingModel: embeddingModel || undefined,
            rerankEnhanced: rerankUsed,
            rerankModel: rerankModel || undefined,
            ragPhaseCount: finalPhase,
            triadScores,
            timing,
            latencyBreakdown,
            telemetry: publicResults?.__telemetry || undefined,
            warnings: Array.from(new Set([...warnings, gate.reason].filter(Boolean)))
        };
        return unverifiedPayload;
    }

    const evidencePool = gate.evidence.length ? gate.evidence : results;
    const evidence = selectEvidenceByIndexes(evidencePool, finalAnswer.evidenceIndexes).slice(0, 6);
    const latencyBreakdown = {
        classifierMs: timing.intentMs,
        queryRewriteMs: timing.planningMs,
        structuredLookupMs: timing.structuredLookupMs,
        searchProvidersMs: timing.publicSourcesMs,
        crawlingMs: timing.crawlMs,
        rankingMs: timing.rerankMs,
        llmMs: timing.llmMs,
        totalLatencyMs: timing.totalMs
    };

    const verifiedPayload = {
        provider: 'web_rag',
        answerProvider: 'web_rag_grounded',
        answer: finalAnswer.answer,
        verified: true,
        confidence: Math.max(gate.confidence, Number(finalAnswer.confidence) || 0),
        evidenceUsed: evidence.map(item => ({
            title: item.title,
            url: item.url,
            domain: item.domain,
            date: item.date || '',
            sourceType: item.sourceType || ''
        })),
        results,
        sourceCount: results.length,
        answerEvidenceCount: evidence.length || gate.evidence.length,
        distinctDomains: Array.from(new Set(results.map(item => item.domain).filter(Boolean))),
        distinctDomainCount: new Set(results.map(item => item.domain).filter(Boolean)).size,
        trustedCount: results.filter(item => item.trusted || item.sourceType === 'official_source').length,
        publicSourceCount: results.length,
        geminiEnhanced: Boolean(finalAnswer.modelAssisted),
        embeddingEnhanced: embeddingUsed,
        embeddingModel: embeddingModel || undefined,
        rerankEnhanced: rerankUsed,
        rerankModel: rerankModel || undefined,
        ragPhaseCount: finalPhase,
        triadScores,
        timing,
        latencyBreakdown,
        telemetry: publicResults?.__telemetry || undefined,
        warnings: Array.from(new Set(warnings.filter(Boolean)))
    };

    // Store in distributed edge cache
    setCachedRAGEntry(cacheKey, verifiedPayload, isFastFactual ? 60 * 60 * 1000 : 15 * 60 * 1000).catch(() => {});

    return verifiedPayload;
}

function buildUnverifiedRagSummary(query, results = [], warnings = []) {
    return {
        provider: 'web_rag',
        answerProvider: 'web_rag_unverified',
        answer: 'I could not verify this from retrieved sources.',
        verified: false,
        confidence: 0,
        evidenceUsed: [],
        results,
        sourceCount: results.length,
        answerEvidenceCount: 0,
        distinctDomains: [],
        distinctDomainCount: 0,
        trustedCount: 0,
        publicSourceCount: results.length,
        geminiEnhanced: false,
        ragPhaseCount: 0,
        warnings
    };
}



export function extractSearchTopic(text) {
    return String(text || '')
        .replace(/^\s*(latest|current|today'?s|recent|breaking)\s+/i, '')
        .replace(/\b(news|headlines|updates?)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export function getDomainFromUrl(url) {
    try {
        return new URL(String(url || '')).hostname.toLowerCase().replace(/^www\./, '');
    } catch (_) {
        return '';
    }
}

export function isTrustedLiveSource(urlOrDomain) {
    const domain = String(urlOrDomain || '').includes('://')
        ? getDomainFromUrl(urlOrDomain)
        : String(urlOrDomain || '').toLowerCase().replace(/^www\./, '');
    if (!domain) return false;
    // Named international orgs and wire services
    if (TRUSTED_SOURCE_HOSTS.some(host => domain === host || domain.endsWith(`.${host}`))) return true;
    // Any international treaty organization (.int TLD)
    if (isInternationalOrgDomain(domain)) return true;
    // Any country's government domain (gov.br, gouv.fr, go.jp, gob.mx, gc.ca, etc.)
    if (isGovernmentDomain(domain)) return true;
    // Any academic institution worldwide (.edu, .ac.uk, .ac.jp, .edu.br, etc.)
    if (isAcademicDomain(domain)) return true;
    return false;
}


async function fetchWikipediaSummary(title, options = {}) {
    const timeoutMs = Math.min(Number(options.timeoutMs) || PUBLIC_SOURCE_TIMEOUT_MS, PUBLIC_SOURCE_TIMEOUT_MS);
    const url = `${WIKIPEDIA_SUMMARY_URL}/${encodeURIComponent(String(title || '').replace(/\s+/g, '_'))}`;
    const response = await fetchWithTimeout(url, {
        headers: { Accept: 'application/json' },
        signal: options.signal
    }, timeoutMs);
    if (!response.ok) return null;
    return response.json();
}

function normalizeWikipediaItem(item, query, infobox = null) {
    const title = String(item?.title || '').trim();
    const pageUrl = String(item?.content_urls?.desktop?.page || '').trim() ||
        (title ? `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/\s+/g, '_'))}` : '');
    let description = stripHtml(String(item?.extract || item?.snippet || item?.description || '')).trim();
    if (infobox && infobox.summary) {
        description = `${description} | Infobox: ${infobox.summary}`;
    }
    const domain = getDomainFromUrl(pageUrl);
    return {
        title,
        description,
        url: pageUrl,
        domain,
        source: 'Wikipedia',
        sourceType: 'encyclopedia',
        sourceLabel: 'Wikipedia',
        date: '',
        freshness: 'reference',
        position: Number(item?.index || 1),
        trusted: true,
        qualitySignals: ['public_reference', 'trusted_source', infobox?.summary ? 'infobox_extracted' : ''].filter(Boolean),
        infobox: infobox?.fields || null,
        query
    };
}

function normalizeGdeltItem(item, query, index) {
    const url = String(item?.url || '').trim();
    const domain = getDomainFromUrl(url);
    const date = normalizeGdeltDate(item?.seendate);
    const title = String(item?.title || '').trim();
    return {
        title,
        description: buildGdeltDescription(item, domain, date),
        url,
        domain,
        source: String(item?.domain || domain || 'GDELT').trim(),
        sourceType: isTrustedLiveSource(domain) ? 'trusted_news' : 'public_news',
        sourceLabel: `${domain || 'GDELT'} via GDELT`,
        date,
        freshness: date ? 'recent_or_indexed' : 'unknown',
        position: index + 1,
        trusted: isTrustedLiveSource(domain),
        qualitySignals: [
            'public_news_index',
            isTrustedLiveSource(domain) ? 'trusted_domain' : ''
        ].filter(Boolean),
        query
    };
}

function normalizeWikidataItem(item, query, index) {
    const id = String(item?.id || '').trim();
    const title = String(item?.label || item?.title || id).trim();
    const description = String(item?.description || item?.match?.text || '').replace(/\s+/g, ' ').trim();
    const url = id ? `https://www.wikidata.org/wiki/${encodeURIComponent(id)}` : String(item?.concepturi || '').trim();
    const domain = getDomainFromUrl(url);
    return {
        title,
        description: description || 'Structured public entity data from Wikidata.',
        url,
        domain,
        source: 'Wikidata',
        sourceType: 'structured_reference',
        sourceLabel: 'Wikidata',
        date: '',
        freshness: 'reference',
        position: index + 1,
        trusted: true,
        qualitySignals: ['public_reference', 'structured_entity_data', 'trusted_source'],
        evidenceLevel: 'reference_summary',
        query
    };
}

export function parseGovernmentRoleQuery(query) {
    const raw = normalizeSearchQuery(query);
    if (!raw) return null;
    if (/^\s*(?:how|where|when|why|did|do|does|can|could|would|should)\b/i.test(raw)) return null;
    const dateIntent = parseStructuredDateWindow(raw);

    let predicate = '';
    let subject = '';
    let roleText = '';

    // 1. "[Who/What is/was the] [Predicate] of/for/in [Subject]?"
    // Exclude plural conceptual questions ("What are React Server Components in Next.js?").
    const hasSingularWhoWhatLead = /^(?:who\s+(?:is|was)|what\s+is)\b/i.test(raw) && !isTechnicalDocumentationQuery(raw);
    const ofMatch = raw.match(/^(?:(?:who|what)\s+(?:is|was|are|were)\s+)?(?:the\s+)?(?:current\s+|latest\s+)?(.+?)\s+(?:of|for|in|during)\s+(.+?)[?.!]*$/i);
    if (ofMatch && ofMatch[1] && ofMatch[2]) {
        const candidatePred = cleanPredicateText(ofMatch[1]);
        const candidateSubj = cleanSubjectText(ofMatch[2]);
        const isQuantifierPhrase = /^(?:one|two|three|four|five|six|seven|eight|nine|ten|\d+|many|several|few|all|some)\s+(?:people|persons|things|reasons|ways|places|items|countries|cities|states|rules)\b/i.test(candidatePred);
        const hasVerbInSubject = /\b(?:can|could|would|should|may|might|must|shall|travel|travels|traveled|traveling|walk|fly|drive|swim|sing|eat|sleep|live|die|cost|costs|happen|happens|work|works)\b/i.test(candidateSubj);
        const isValidPredRole = isLeadershipOrRoleTerm(candidatePred) || hasSingularWhoWhatLead;

        if (!isQuantifierPhrase && !hasVerbInSubject && isValidPredRole) {
            if (!/\b(news|updates?|price|prices|reviews?|photos?|pictures?|images?|features?|specs?|specifications?|meaning|definition|weather|temperature|stock|shares?|lyrics|trailer)\b/i.test(candidatePred)) {
                if (!/\b(?:score|scored|scores|scoring|did|do|does|play|played|playing|happen|happened|win|won|winning|make|made|making|run|ran|build|built)\b/i.test(candidatePred) && candidatePred.split(/\s+/).length <= 5) {
                    predicate = candidatePred;
                    subject = candidateSubj;
                    roleText = ofMatch[1].trim();
                }
            }
        }
    }

    // 2. "[Subject] [Predicate]" e.g. "Tamil Nadu CM", "Apollo 11 commander", "France president"
    if (!predicate || !subject) {
        const withoutLead = raw.replace(/^\s*(?:who|what)\s+(?:is|was|are|were)\s+(?:the\s+)?(?:current\s+|latest\s+)?/i, '').replace(/[?.!]+$/, '').trim();
        const words = withoutLead.split(/\s+/);
        if (words.length >= 2) {
            const lastTwo = words.slice(-2).join(' ');
            const isCompoundRole = /^(?:prime\s+minister|chief\s+minister|head\s+of\s+(?:state|government)|managing\s+director|secretary\s+general|civic\s+leader)$/i.test(lastTwo);
            if (words.length >= 3 && isCompoundRole) {
                predicate = cleanPredicateText(lastTwo);
                subject = cleanSubjectText(words.slice(0, -2).join(' '));
                roleText = lastTwo;
            } else {
                const lastOne = words[words.length - 1];
                if (isLeadershipOrRoleTerm(lastOne)) {
                    predicate = cleanPredicateText(lastOne);
                    subject = cleanSubjectText(words.slice(0, -1).join(' '));
                    roleText = lastOne;
                }
            }
        }
    }

    if (!predicate || !subject || predicate.length < 2 || subject.length < 2) return null;

    let normalizedRole = predicate.toLowerCase();
    let property = 'P39';
    if (normalizedRole === 'cm') {
        normalizedRole = 'chief minister';
    } else if (normalizedRole === 'pm') {
        normalizedRole = 'prime minister';
        property = 'P6';
    } else if (normalizedRole === 'prime minister' || normalizedRole === 'head of government' || normalizedRole === 'premier' || normalizedRole === 'chancellor') {
        property = 'P6';
    } else if (normalizedRole === 'president' || normalizedRole === 'head of state' || normalizedRole === 'monarch') {
        property = 'P35';
    } else if (normalizedRole === 'ceo') {
        property = 'P169';
    }

    return {
        role: normalizedRole,
        roleText,
        jurisdiction: subject,
        property,
        ...(dateIntent?.hasDate ? { dateIntent } : {})
    };
}

export function parseUniversalEntityQuery(query) {
    const res = parseGovernmentRoleQuery(query);
    if (!res) return null;
    return {
        ...res,
        subject: res.jurisdiction,
        intent: isLeadershipOrRoleTerm(res.role) ? 'current_role' : 'entity_lookup',
        temporal: res.dateIntent?.hasDate ? 'historical' : 'current'
    };
}

function cleanPredicateText(value) {
    return stripDatePhrasesFromText(value)
        .replace(/^\s*(?:who|what)\s+(?:is|was|are|were)\s+(?:the\s+)?/i, ' ')
        .replace(/^\s*(?:the|a|an)\s+/i, ' ')
        .replace(/\b(current|latest|present|incumbent|official)\b/gi, ' ')
        .replace(/['’]s\b/gi, ' ')
        .replace(/^[,:\s]+|[,:\s?!.]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function cleanSubjectText(value) {
    return stripDatePhrasesFromText(value)
        .replace(/^\s*(?:who|what)\s+(?:is|was|are|were)\s+(?:the\s+)?/i, ' ')
        .replace(/^\s*(?:the|a|an)\s+/i, ' ')
        .replace(/\b(current|latest|present|incumbent|official)\b/gi, ' ')
        .replace(/['’]s\b/gi, ' ')
        .replace(/^[,:\s]+|[,:\s?!.]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function buildGovernmentRoleSparql(intent, jurisdictionId, limit = 3) {
    const qid = String(jurisdictionId || '').trim();
    if (!/^Q\d+$/.test(qid)) return '';
    const roleFilter = escapeSparqlString(intent.role);
    const directProps = intent.property === 'P35'
        ? ['P35']
        : intent.property === 'P6'
            ? ['P6']
            : intent.property === 'P169'
                ? ['P169']
                : [];
    const directBranches = directProps.map(prop => `{
  wd:${qid} p:${prop} ?statement.
  ?statement ps:${prop} ?holder.
  OPTIONAL { ?statement pq:P580 ?start. }
  OPTIONAL { ?statement pq:P582 ?end. }
  FILTER NOT EXISTS { ?statement pq:P518 ?part. }
  FILTER NOT EXISTS { ?statement pq:P1001 ?area. FILTER(?area != wd:${qid}) }
  BIND("${escapeSparqlString(intent.role)}" AS ?officeLabel)
  BIND("p:${prop}" AS ?claimType)
}`);
    const directBranch = directBranches.join(' UNION ');
    const p39Branch = intent.organizationRole || directProps.length ? '' : `{
    ?holder p:P39 ?statement.
    ?statement ps:P39 ?office.
    OPTIONAL { ?statement pq:P580 ?start. }
    OPTIONAL { ?statement pq:P582 ?end. }
    ?office rdfs:label ?officeLabel.
    FILTER(LANG(?officeLabel) = "en")
    FILTER(CONTAINS(LCASE(STR(?officeLabel)), "${roleFilter}"))
    ?office wdt:P1001 wd:${qid}.
    BIND("p:P39" AS ?claimType)
  }`;
    const branches = [directBranch, p39Branch].filter(Boolean).join(' UNION ');
    return `
SELECT ?holder ?holderLabel ?office ?officeLabel ?start ?end ?article ?claimType WHERE {
  ${branches}
  ?statement wikibase:rank ?rank.
  FILTER(?rank != wikibase:DeprecatedRank)
  ${intent.dateIntent?.hasDate ? '' : 'FILTER(!BOUND(?end) || ?end >= NOW())\n  FILTER(!BOUND(?start) || ?start <= NOW())'}
  OPTIONAL {
    ?article schema:about ?holder;
      schema:isPartOf <https://en.wikipedia.org/>.
  }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
}
ORDER BY DESC(?start)
LIMIT ${clampInt(limit, 3, 1, 6)}`;
}

function normalizeGovernmentRoleBindings(data, intent, jurisdiction, query) {
    const bindings = Array.isArray(data?.results?.bindings) ? data.results.bindings : [];
    const normalized = bindings
        .map((binding, index) => normalizeGovernmentRoleBinding(binding, intent, jurisdiction, query, index))
        .filter(item => item.title && item.url);
    return filterGovernmentRoleResultsByDate(normalized, intent?.dateIntent);
}

function normalizeGovernmentRoleBinding(binding, intent, jurisdiction, query, index) {
    let holderName = bindingValue(binding?.holderLabel);
    const holderUri = bindingValue(binding?.holder);
    const holderId = extractWikidataId(holderUri);
    const officeLabel = bindingValue(binding?.officeLabel) || intent.role;
    const article = bindingValue(binding?.article);
    if (!holderName || /^Q\d+$/i.test(holderName)) {
        if (article) {
            try {
                holderName = decodeURIComponent(article.replace(/^.*\/wiki\//, '').replace(/_/g, ' '));
            } catch (_) {}
        }
    }
    const startDate = normalizeWikidataDate(bindingValue(binding?.start));
    const endDate = normalizeWikidataDate(bindingValue(binding?.end));
    const url = holderId ? `https://www.wikidata.org/wiki/${holderId}` : holderUri;
    const description = [
        holderName && jurisdiction?.label ? `${holderName} serves as ${officeLabel} for ${jurisdiction.label}.` : '',
        article ? `Wikipedia: ${article}` : ''
    ].filter(Boolean).join(' ');
    return {
        title: holderName ? `${holderName} - ${officeLabel}` : officeLabel,
        description: description || `Structured Wikidata claim for current ${intent.role} of ${jurisdiction?.label || intent.jurisdiction}.`,
        url,
        domain: getDomainFromUrl(url),
        source: 'Wikidata',
        sourceType: 'structured_reference',
        sourceLabel: 'Wikidata structured role claim',
        date: startDate,
        freshness: endDate ? 'historical_structured_claim' : 'current_structured_claim',
        position: index + 1,
        trusted: true,
        qualitySignals: ['structured_entity_data', endDate ? 'dated_structured_claim' : 'current_office_claim', 'trusted_source'],
        evidenceLevel: 'structured_claim',
        role: intent.role,
        jurisdiction: jurisdiction?.label || intent.jurisdiction,
        holderName,
        wikidataId: holderId,
        wikipediaUrl: article || '',
        startDate,
        endDate,
        claimType: bindingValue(binding?.claimType),
        subjectEntityId: jurisdiction?.id || '',
        ...(intent?.dateIntent ? { dateIntent: intent.dateIntent } : {}),
        query
    };
}

export function parseStructuredDateWindow(query) {
    const raw = String(query || '').replace(/\s+/g, ' ').trim();
    if (!raw) return { hasDate: false };
    const month = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
    const dayMonthYear = new RegExp(`\\b(?:on|as of|at|by)\\s+(\\d{1,2})(?:st|nd|rd|th)?\\s+${month}\\s*,?\\s*(\\d{4})\\b`, 'i');
    const monthDayYear = new RegExp(`\\b(?:on|as of|at|by)\\s+${month}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\s*,?\\s*(\\d{4})\\b`, 'i');
    const range = raw.match(/\b(?:between|from)\s+(\d{4})\s+(?:and|to|through|-)\s+(\d{4})\b/i);
    if (range) {
        const a = Number.parseInt(range[1], 10);
        const b = Number.parseInt(range[2], 10);
        if (isValidYear(a) && isValidYear(b)) {
            const startYear = Math.min(a, b);
            const endYear = Math.max(a, b);
            return {
                hasDate: true,
                kind: 'range',
                label: `${startYear}-${endYear}`,
                startDate: `${startYear}-01-01`,
                endDate: `${endYear}-12-31`,
                startYear,
                endYear
            };
        }
    }
    let exact = raw.match(dayMonthYear);
    if (exact) {
        const iso = buildIsoDate(Number.parseInt(exact[3], 10), monthIndex(exact[2]) + 1, Number.parseInt(exact[1], 10));
        if (iso) return { hasDate: true, kind: 'exact', label: formatDateLabel(iso), startDate: iso, endDate: iso };
    }
    exact = raw.match(monthDayYear);
    if (exact) {
        const iso = buildIsoDate(Number.parseInt(exact[3], 10), monthIndex(exact[1]) + 1, Number.parseInt(exact[2], 10));
        if (iso) return { hasDate: true, kind: 'exact', label: formatDateLabel(iso), startDate: iso, endDate: iso };
    }
    const asOfYear = raw.match(/\b(?:as of|by)\s+(\d{4})\b/i);
    if (asOfYear && isValidYear(Number.parseInt(asOfYear[1], 10))) {
        const year = Number.parseInt(asOfYear[1], 10);
        return { hasDate: true, kind: 'as_of_year', label: String(year), startDate: `${year}-12-31`, endDate: `${year}-12-31`, year };
    }
    const beforeYear = raw.match(/\bbefore\s+(\d{4})\b/i);
    if (beforeYear && isValidYear(Number.parseInt(beforeYear[1], 10))) {
        const year = Number.parseInt(beforeYear[1], 10);
        return { hasDate: true, kind: 'before', label: `before ${year}`, startDate: '0001-01-01', endDate: `${year - 1}-12-31`, year };
    }
    const afterYear = raw.match(/\bafter\s+(\d{4})\b/i);
    if (afterYear && isValidYear(Number.parseInt(afterYear[1], 10))) {
        const year = Number.parseInt(afterYear[1], 10);
        return { hasDate: true, kind: 'after', label: `after ${year}`, startDate: `${year + 1}-01-01`, endDate: '9999-12-31', year };
    }
    const yearMatch = raw.match(/\b(?:in|during|for)\s+(\d{4})\b/i);
    if (yearMatch && isValidYear(Number.parseInt(yearMatch[1], 10))) {
        const year = Number.parseInt(yearMatch[1], 10);
        return { hasDate: true, kind: 'year', label: String(year), startDate: `${year}-01-01`, endDate: `${year}-12-31`, year };
    }
    return { hasDate: false };
}

function stripDatePhrasesFromText(value) {
    const month = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
    return String(value || '')
        .replace(/\b(?:between|from)\s+\d{4}\s+(?:and|to|through|-)\s+\d{4}\b/gi, ' ')
        .replace(new RegExp(`\\b(?:on|as of|at|by)\\s+\\d{1,2}(?:st|nd|rd|th)?\\s+${month}\\s*,?\\s*\\d{4}\\b`, 'gi'), ' ')
        .replace(new RegExp(`\\b(?:on|as of|at|by)\\s+${month}\\s+\\d{1,2}(?:st|nd|rd|th)?\\s*,?\\s*\\d{4}\\b`, 'gi'), ' ')
        .replace(/\b(?:in|during|for|as of|by|before|after)\s+\d{4}\b/gi, ' ');
}

export function validateClaimTemporalStatus(item, referenceDate = new Date()) {
    const todayNum = compactDateNumber(referenceDate.toISOString().slice(0, 10));
    const startNum = compactDateNumber(item?.startDate);
    const endNum = compactDateNumber(item?.endDate);

    if (startNum && startNum > todayNum) return 'future';
    if (endNum && endNum < todayNum) return 'historical';
    if (startNum && (!endNum || endNum >= todayNum)) return 'current';
    if (!startNum && endNum) {
        return endNum >= todayNum ? 'current' : 'historical';
    }
    if (!startNum && !endNum) {
        if (item?.evidenceLevel === 'official_current_holder') return 'current';
        if (item?.freshness === 'current_structured_claim') return 'current';
        if (item?.freshness === 'historical_structured_claim') return 'historical';
    }
    return 'unknown';
}

export function isCurrentStateQuery(query) {
    const raw = normalizeSearchQuery(query);
    if (!raw) return false;
    const dateIntent = parseStructuredDateWindow(raw);
    if (dateIntent?.hasDate) return false;
    const isHistoricalTerm = /\b(was|were|former|previous|past|first|ex-|history|historical|earlier|ancient|mythological|mythology|myth|origin|invented|founded|created|discovered|painted|wrote|author|composer|during|died|buried)\b/i.test(raw);
    if (isHistoricalTerm) return false;
    return true;
}

function filterGovernmentRoleResultsByDate(results, dateIntent = null) {
    const list = Array.isArray(results) ? results : [];
    if (!dateIntent?.hasDate) {
        const current = list
            .filter(item => validateClaimTemporalStatus(item) === 'current')
            .sort(compareRoleClaimsForCurrent);
        const nonCurrent = list
            .filter(item => validateClaimTemporalStatus(item) !== 'current')
            .sort(compareRoleClaimsForCurrent);
        return [...current, ...nonCurrent].map((item, index) => ({ ...item, position: index + 1 }));
    }
    const filtered = list
        .filter(item => roleClaimOverlapsWindow(item, dateIntent))
        .sort(compareRoleClaimsForDateWindow);
    return filtered.map((item, index) => ({ ...item, position: index + 1, dateIntent }));
}

export function roleClaimOverlapsWindow(item, dateIntent) {
    if (!dateIntent?.hasDate) return true;
    const windowStart = compactDateNumber(dateIntent.startDate);
    const windowEnd = compactDateNumber(dateIntent.endDate);
    if (!windowStart || !windowEnd) return false;
    const claimStart = compactDateNumber(item?.startDate) || 1;
    const claimEnd = compactDateNumber(item?.endDate) || 99991231;
    return claimStart <= windowEnd && claimEnd >= windowStart;
}

function compareRoleClaimsForCurrent(a, b) {
    const aStatus = validateClaimTemporalStatus(a);
    const bStatus = validateClaimTemporalStatus(b);
    if (aStatus === 'current' && bStatus !== 'current') return -1;
    if (bStatus === 'current' && aStatus !== 'current') return 1;
    if (aStatus === 'historical' && bStatus !== 'historical') return 1;
    if (bStatus === 'historical' && aStatus !== 'historical') return -1;
    return (compactDateNumber(b?.startDate) || 0) - (compactDateNumber(a?.startDate) || 0);
}

function compareRoleClaimsForDateWindow(a, b) {
    return (compactDateNumber(a?.startDate) || 0) - (compactDateNumber(b?.startDate) || 0);
}

function compactDateNumber(value) {
    const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return 0;
    return Number(`${match[1]}${match[2]}${match[3]}`);
}

function isValidYear(year) {
    return Number.isInteger(year) && year >= 1 && year <= 9999;
}

function monthIndex(value) {
    const key = String(value || '').slice(0, 3).toLowerCase();
    return ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(key);
}

function buildIsoDate(year, month, day) {
    if (!isValidYear(year) || month < 1 || month > 12 || day < 1 || day > 31) return '';
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return '';
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function formatDateLabel(isoDate) {
    const [year, month, day] = String(isoDate || '').split('-');
    if (!year || !month || !day) return String(isoDate || '');
    const monthName = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(month) - 1] || month;
    return `${Number(day)} ${monthName} ${year}`;
}

function scoreWikidataEntityCandidate(query, item, index) {
    const q = String(query || '').toLowerCase();
    const label = String(item?.label || '').toLowerCase();
    const description = String(item?.description || '').toLowerCase();
    let score = Math.max(0, 20 - index);
    if (label === q) score += 30;
    if (label.includes(q) || q.includes(label)) score += 12;
    if (/\b(country|sovereign state|state|province|city|municipality|administrative territorial entity|federal state|company|corporation|enterprise|business|technology company|multinational|financial institution|organization|international organization)\b/.test(description)) {
        score += 15;
    }
    if (/\b(fruit|species|plant|taxon|organism|disambiguation|family name|given name|film|song|album|book|video game)\b/.test(description)) {
        score -= 25;
    }
    return score;
}

function bindingValue(binding) {
    return String(binding?.value || '').trim();
}

function extractWikidataId(value) {
    const match = String(value || '').match(/\bQ\d+\b/);
    return match ? match[0] : '';
}

function normalizeWikidataDate(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const match = raw.match(/^(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : raw;
}

function escapeRegex(value) {
    return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeSparqlString(value) {
    return String(value || '').toLowerCase().replace(/["\\]/g, '\\$&');
}

function normalizeRedditItem(item, query, index) {
    const permalink = String(item?.permalink || '').trim();
    const url = permalink
        ? `https://www.reddit.com${permalink}`
        : String(item?.url || '').trim();
    const domain = getDomainFromUrl(url);
    const createdUtc = Number(item?.created_utc);
    const date = Number.isFinite(createdUtc) && createdUtc > 0
        ? new Date(createdUtc * 1000).toISOString()
        : '';
    const subreddit = String(item?.subreddit_name_prefixed || item?.subreddit || '').trim();
    return {
        title: String(item?.title || '').replace(/\s+/g, ' ').trim(),
        description: [
            subreddit ? `Community discussion: ${subreddit}` : 'Community discussion on Reddit.',
            Number.isFinite(Number(item?.score)) ? `Score: ${Number(item.score)}` : '',
            Number.isFinite(Number(item?.num_comments)) ? `Comments: ${Number(item.num_comments)}` : ''
        ].filter(Boolean).join(' | '),
        url,
        domain,
        source: subreddit || 'Reddit',
        sourceType: 'community_discussion',
        sourceLabel: subreddit ? `${subreddit} on Reddit` : 'Reddit',
        date,
        freshness: date ? 'community_dated' : 'community',
        position: index + 1,
        trusted: false,
        qualitySignals: ['public_discussion', 'community_source'],
        query
    };
}

function normalizeSerperResults(data, query) {
    const organic = Array.isArray(data?.organic) ? data.organic : [];
    const news = Array.isArray(data?.news) ? data.news : [];
    return [...organic, ...news]
        .map((item, index) => normalizeSerperItem(item, query, index))
        .filter(item => item.title && item.url);
}

function normalizeSerperItem(item, query, index) {
    const url = String(item?.link || item?.url || '').trim();
    const domain = getDomainFromUrl(url);
    return {
        title: String(item?.title || '').trim(),
        description: String(item?.snippet || item?.description || '').trim(),
        url,
        domain,
        source: String(item?.source || domain || 'web').trim(),
        sourceType: isTrustedLiveSource(domain) ? 'trusted_web' : 'web',
        sourceLabel: String(item?.source || domain || 'web').trim(),
        date: String(item?.date || '').trim(),
        freshness: String(item?.date || '').trim() ? 'dated' : 'unknown',
        position: Number.isFinite(Number(item?.position)) ? Number(item.position) : index + 1,
        trusted: isTrustedLiveSource(domain),
        qualitySignals: [
            'serper',
            isTrustedLiveSource(domain) ? 'trusted_domain' : ''
        ].filter(Boolean),
        query
    };
}

function normalizeExaResults(data, query, queryIndex = 0) {
    const results = Array.isArray(data?.results) ? data.results : [];
    return results
        .map((item, index) => normalizeExaItem(item, query, (queryIndex * 20) + index))
        .filter(item => item.title && item.url);
}

function normalizeExaItem(item, query, index) {
    const url = String(item?.url || '').trim();
    const domain = getDomainFromUrl(url);
    const text = String(item?.text || item?.highlights?.join(' ') || '').replace(/\s+/g, ' ').trim();
    const summary = String(item?.summary || item?.content || item?.snippet || '').replace(/\s+/g, ' ').trim();
    const description = (summary || text || String(item?.title || '')).slice(0, 520);
    return {
        title: String(item?.title || domain || 'Exa result').replace(/\s+/g, ' ').trim(),
        description,
        text: text.slice(0, 4000),
        url,
        domain,
        source: domain || 'Exa',
        sourceType: isTrustedLiveSource(domain) ? 'exa_trusted_web' : 'exa_web',
        sourceLabel: domain ? `${domain} via Exa` : 'Exa',
        date: String(item?.publishedDate || item?.published_date || item?.date || '').trim(),
        dateOrigin: String(item?.publishedDate || item?.published_date || item?.date || '').trim() ? 'published' : undefined,
        freshness: String(item?.publishedDate || item?.published_date || item?.date || '').trim() ? 'dated' : 'unknown',
        position: index + 1,
        trusted: isTrustedLiveSource(domain),
        qualitySignals: [
            'exa_search',
            isTrustedLiveSource(domain) ? 'trusted_domain' : ''
        ].filter(Boolean),
        query
    };
}

function dedupeSearchResults(results) {
    const seen = new Set();
    const deduped = [];
    for (const item of Array.isArray(results) ? results : []) {
        const key = normalizeResultKey(item);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        deduped.push(item);
    }
    return deduped;
}

function buildSearchSummary(results, metadata = {}) {
    const query = String(metadata.query || '').trim();
    const summaryResults = filterSearchResultsForAnswerQuery(query, results);
    const distinctDomains = Array.from(new Set(summaryResults.map(item => item.domain).filter(Boolean)));
    const trustedCount = summaryResults.filter(item => item.trusted).length;
    const directAnswer = buildSourceDerivedAnswer(summaryResults, { ...metadata, query });
    return {
        results: summaryResults,
        sources: summaryResults,
        answer: directAnswer.answer || undefined,
        answerProvider: directAnswer.provider || undefined,
        distinctDomains,
        trustedCount,
        sourceCount: summaryResults.length,
        answerEvidenceCount: summaryResults.filter(isAnswerEvidenceResult).length,
        distinctDomainCount: distinctDomains.length,
        provider: metadata.provider || 'public_sources',
        publicSourceCount: Number(metadata.publicSourceCount) || 0,
        geminiEnhanced: Boolean(metadata.geminiEnhanced),
        warnings: Array.from(new Set((metadata.warnings || []).filter(Boolean))),
        refreshed: Boolean(metadata.refreshed),
        ...(metadata.telemetry ? { telemetry: metadata.telemetry } : {})
    };
}

export function isSpeculativeOrUnconfirmedClaim(text) {
    if (!text || typeof text !== 'string') return false;
    // 1. Explicit future predictions or forward-looking projections
    if (/\b(?:predicted|predicts|predicting|projected|projecting|forecasts?|forecasting|poised\s+to|slated\s+to|tipped\s+to|expected\s+to|likely\s+to|anticipate[ds]?|(?:upcoming|next|future)\s+(?:elections?|polls?|events?|releases?|announcements?|quarters?|years?|months?|weeks?))\b/i.test(text)) {
        return true;
    }
    // 2. Rumors, speculation, opinions, and poll forecasts
    if (/\b(?:rumou?r(?:ed|ing|s)?|speculat(?:e|ed|ing|ion|ive)|alleged(?:ly)?|purported(?:ly)?|unconfirmed|opinion\s+polls?|exit\s+polls?|straw\s+polls?|bold\s+claims?)\b/i.test(text)) {
        return true;
    }
    // 3. Conditional or hypothetical claims
    if (/\b(?:if\s+elected|if\s+appointed|if\s+approved|hopes\s+to\s+be|vows\s+to\s+be|aims\s+to\s+become|promises\s+to\s+be)\b/i.test(text)) {
        return true;
    }
    return false;
}

function filterSearchResultsForAnswerQuery(query, results) {
    const list = Array.isArray(results) ? results : [];
    const isExplicitSpeculativeQuery = /\b(?:rumou?rs?|speculation|polls?|predictions?|forecasts?|projected|potential|future|upcoming)\b/i.test(query);

    let candidates = list;
    if (!isExplicitSpeculativeQuery) {
        // Exclude unconfirmed rumors and speculative predictions from factual verification queries across all domains
        const nonSpeculative = list.filter(item => {
            const text = `${item?.title || ''} ${item?.description || ''}`;
            if (isSpeculativeOrUnconfirmedClaim(text)) {
                return false;
            }
            return true;
        });
        if (nonSpeculative.length) candidates = nonSpeculative;
    }

    const discovery = parseDiscoveryFactQuery(query);
    if (!discovery) return candidates;
    const filtered = candidates.filter(item => isDiscoveryAnswerSource(discovery, item));
    return filtered.length ? filtered : candidates.filter(item => isValidCitationSource(item, query));
}

function buildSourceDerivedAnswer(results, metadata = {}) {
    const list = Array.isArray(results) ? results : [];
    const query = String(metadata.query || list.find(item => item?.query)?.query || '').trim();
    const roleIntent = parseGovernmentRoleQuery(query);
    const structuredRole = list
        .filter(item => item?.evidenceLevel === 'structured_claim' && item?.holderName && item?.role && item?.jurisdiction && item?.url);
    if (structuredRole.length) {
        return buildStructuredRoleAnswer(structuredRole, roleIntent);
    }
    const officialRole = list
        .find(item => item?.evidenceLevel === 'official_current_holder' && item?.holderName && item?.role && item?.jurisdiction && item?.url);
    if (officialRole) {
        const holder = String(officialRole.holderName || '').trim();
        const role = String(officialRole.role || '').trim();
        const jurisdiction = String(officialRole.jurisdiction || '').trim();
        if (holder && role && jurisdiction) {
            const roleTitle = formatRoleDisplayTitle(role);
            return {
                answer: `${holder} is the current ${roleTitle} of ${jurisdiction}.`,
                provider: 'official_crawled_current_holder'
            };
        }
    }
    if (roleIntent && /^(?:cm|chief minister|prime minister|pm|president|governor|mayor|leader|head of state|head of government|ceo|captain|coach)$/i.test(roleIntent.role)) return {};

    const top = list.find(item => isAnswerEvidenceResult(item) && isAcceptableSourceDerivedAnswer(query, item));
    if (!top) return {};
    const sourceType = String(top.sourceType || '').trim();
    const title = String(top.title || '').replace(/\s+/g, ' ').trim();
    const description = String(top.description || '').replace(/\s+/g, ' ').trim();
    const sourceLabel = String(top.sourceLabel || top.source || top.domain || '').replace(/\s+/g, ' ').trim();
    if (!title && !description) return {};

    if (sourceType === 'free_weather') {
        return sourceAnswer(`${title}${description ? `: ${description}` : ''}`, 'open_meteo_source');
    }
    if (sourceType === 'free_crypto_price') {
        return sourceAnswer(`${title}${description ? `: ${description}` : ''}`, 'coingecko_source');
    }
    if (sourceType === 'free_disaster_event') {
        const date = String(top.date || '').trim();
        return sourceAnswer(`${title}${date ? ` (${date.slice(0, 10)})` : ''}${description ? `: ${description}` : ''}`, 'nasa_eonet_source');
    }
    if (sourceType === 'free_reference' || sourceType === 'free_place_data') {
        return sourceAnswer(`${title}${description ? `: ${description}` : ''}`, 'public_place_source');
    }
    if (sourceType === 'free_sports_reference') {
        return sourceAnswer(`${title}${description ? `: ${description}` : ''}`, 'sports_reference_source');
    }
    if (sourceType === 'cached_latest') {
        return sourceAnswer(`${title}${sourceLabel ? ` (${sourceLabel})` : ''}${description ? `: ${description}` : ''}`, 'latest_cache_source');
    }
    if (/^(official_source|trusted_news|public_news|encyclopedia|structured_reference)$/.test(sourceType)) {
        const isSpecificEntityQuestion = /\b(?:who\s+(?:won|is|was)|what\s+(?:is|was)|which\s+team|how\s+many|where\s+is)\b/i.test(query);
        if (!isSpecificEntityQuestion || /^(official_source|encyclopedia)$/.test(sourceType)) {
            const cleanTitle = cleanXmlEntities(title);
            const cleanDesc = cleanXmlEntities(description);
            // Source titles alone must never be returned as a valid answer.
            // Substantive content (description distinct from title and >= 25 chars) is strictly required.
            if (!cleanDesc || cleanDesc.toLowerCase() === cleanTitle.toLowerCase() || cleanDesc.length < 25) {
                return {};
            }
            return sourceAnswer(`${cleanTitle}: ${cleanDesc}`, 'public_source_result');
        }
    }
    return {};
}

function formatRoleDisplayTitle(role) {
    const r = String(role || '').trim();
    if (!r) return 'Leader';
    if (r.toUpperCase() === 'CEO') return 'CEO';
    if (r.toUpperCase() === 'CM') return 'Chief Minister';
    if (r.toUpperCase() === 'PM') return 'Prime Minister';
    return r.split(/\s+/).map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
}

function buildStructuredRoleAnswer(results, roleIntent = null) {
    const list = (Array.isArray(results) ? results : [])
        .filter(item => item?.holderName && item?.role && item?.jurisdiction && item?.url);
    if (!list.length) return {};
    const rawRole = String(list[0].role || roleIntent?.role || '').trim();
    const jurisdiction = String(list[0].jurisdiction || roleIntent?.jurisdiction || '').trim();
    if (!rawRole || !jurisdiction) return {};
    const roleTitle = formatRoleDisplayTitle(rawRole);
    const dateIntent = list[0].dateIntent || roleIntent?.dateIntent || null;
    if (dateIntent?.hasDate) {
        const matching = list.filter(item => roleClaimOverlapsWindow(item, dateIntent));
        const chosenList = matching.length ? matching : list;
        const prefix = buildDateSpecificAnswerPrefix(dateIntent);
        const holdersWithRanges = chosenList.slice(0, 4).map(item => {
            const holder = String(item.holderName || '').trim();
            const range = formatClaimDateRange(item);
            return { holder, range };
        }).filter(item => item.holder);
        if (!holdersWithRanges.length) return {};
        if (holdersWithRanges.length === 1) {
            const { holder } = holdersWithRanges[0];
            return {
                answer: `${prefix}, ${holder} served as ${roleTitle} of ${jurisdiction}.`,
                provider: 'wikidata_dated_structured_claim'
            };
        }
        const values = holdersWithRanges
            .map(item => item.range ? `${item.holder} (${item.range})` : item.holder)
            .join('; ');
        return {
            answer: `${prefix}, the ${roleTitle} of ${jurisdiction} included: ${values}.`,
            provider: 'wikidata_dated_structured_claim'
        };
    }
    const currentClaims = list.filter(item => validateClaimTemporalStatus(item) === 'current');
    const top = currentClaims.length ? currentClaims[0] : list[0];
    const holder = String(top.holderName || '').trim();
    if (!holder) return {};
    return {
        answer: `${holder} is the current ${roleTitle} of ${jurisdiction}.`,
        provider: 'wikidata_structured_claim'
    };
}

function buildDateSpecificAnswerPrefix(dateIntent) {
    if (dateIntent?.kind === 'exact') return `On ${dateIntent.label}`;
    if (dateIntent?.kind === 'range') return `Between ${dateIntent.label}`;
    if (dateIntent?.kind === 'before' || dateIntent?.kind === 'after') return `For ${dateIntent.label}`;
    return `In ${dateIntent?.label || 'that period'}`;
}

function formatClaimDateRange(item) {
    const start = String(item?.startDate || '').trim();
    const end = String(item?.endDate || '').trim();
    if (start && end) return `${start} to ${end}`;
    if (start) return `${start} onward`;
    if (end) return `until ${end}`;
    return '';
}

function sourceAnswer(text, provider) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return {};
    return {
        answer: clean.endsWith('.') ? clean : `${clean}.`,
        provider
    };
}

function parseDiscoveryFactQuery(query) {
    const lower = String(query || '').toLowerCase().replace(/[?.!]+$/g, '').replace(/\s+/g, ' ').trim();
    if (!lower) return null;
    const match =
        lower.match(/^(?:who\s+)?(?:discovered|invented|founded|created)\s+(.+)$/) ||
        lower.match(/^(?:who\s+was\s+)?(?:the\s+)?(?:discoverer|inventor|founder|creator)\s+of\s+(.+)$/) ||
        lower.match(/^(.+?)\s+(?:discoverer|inventor|founder|creator)$/);
    if (!match?.[1]) return null;
    const subject = match[1]
        .replace(/\b(?:the|a|an)\b/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!subject || subject.length > 90) return null;
    return { subject, relation: 'discovery' };
}

function isAcceptableSourceDerivedAnswer(query, item) {
    const discovery = parseDiscoveryFactQuery(query);
    if (!discovery) return true;
    return isDiscoveryAnswerSource(discovery, item);
}

function isDiscoveryAnswerSource(discovery, item) {
    const subject = String(discovery?.subject || '').toLowerCase();
    if (!subject) return false;
    const title = String(item?.title || '').toLowerCase();
    const description = String(item?.description || '').toLowerCase();
    const hay = `${title} ${description}`;
    const subjectTerms = tokenize(subject).filter(term => term.length > 2);
    if (!subjectTerms.length) return false;
    const subjectHit = subjectTerms.every(term => hay.includes(term));
    if (!subjectHit) return false;
    if (/\b(discover|discovered|discovery|invent|invented|invention|founder|founded|created|creator)\b/.test(hay)) return true;
    return title.includes(subject);
}

async function refreshLatestCacheIfStale(options = {}) {
    const now = Date.now();
    if (!options.forceRefresh && now - lastLatestRefreshAt < LATEST_REFRESH_INTERVAL_MS) return false;
    lastLatestRefreshAt = now;
    try {
        await ingestLatestSources({ timeoutMs: clampInt(options.timeoutMs, 2500, 1000, 5000) });
        return true;
    } catch (_) {
        return false;
    }
}

function normalizeLatestCacheResult(item) {
    const domain = getDomainFromUrl(item.url);
    return {
        title: item.title,
        description: item.summary,
        url: item.url,
        domain,
        source: item.source || domain || 'live latest',
        sourceType: 'live_latest',
        sourceLabel: item.source || domain || 'Live latest',
        date: item.publishedAt || '',
        freshness: item.publishedAt ? 'live_recent' : 'live',
        position: 0,
        trusted: true,
        qualitySignals: ['rss_atom_live', 'free_source'],
        query: ''
    };
}

function buildWebRagQueryPhases(query, plannedQueries = [], route = null) {
    if (route?.source === 'llm_router') {
        // Router queries verbatim in one phase; no deterministic
        // reformulation/official-source phases are invented.
        const verbatim = Array.from(new Set(
            (Array.isArray(route.searchQueries) && route.searchQueries.length ? route.searchQueries : plannedQueries)
                .map(normalizeSearchQuery).filter(Boolean)));
        return [verbatim.length ? verbatim.slice(0, 4) : [normalizeSearchQuery(route.standaloneQuery || query)]];
    }
    const normalized = normalizeSearchQuery(query);
    const roleIntent = parseGovernmentRoleQuery(normalized);
    const rewrite = buildSearchQueryRewrite(normalized);
    const subject = roleIntent?.jurisdiction || rewrite.subject || extractSearchSubject(normalized) || normalized;
    const aspect = roleIntent?.role || extractSearchIntentTerm(normalized);

    const deterministic = buildDeterministicSearchQueries(normalized);
    const allPlanned = Array.from(new Set([
        ...(Array.isArray(plannedQueries) ? plannedQueries : []),
        ...deterministic
    ].map(normalizeSearchQuery).filter(Boolean)));

    const targeted = allPlanned.length > 0 ? allPlanned.slice(0, 3) : [normalized];

    const fallbackReformulation = Array.from(new Set([
        ...allPlanned.slice(3, 6),
        `${subject} ${aspect}`.trim(),
        `${subject} official ${aspect}`.trim(),
        `${subject} ${aspect} verified`.trim(),
        `${subject} overview`.trim()
    ].map(normalizeSearchQuery).filter(Boolean))).slice(0, 4);

    const officialReference = Array.from(new Set([
        `${normalized} official source`,
        `${subject} official documentation`,
        `${subject} official`,
        `${normalized} Wikipedia Wikidata`,
        `${subject} current source`
    ].map(normalizeSearchQuery).filter(Boolean))).slice(0, 3);

    return [
        targeted.slice(0, 3),
        fallbackReformulation.slice(0, 3),
        officialReference.slice(0, 2)
    ].filter(phase => phase.length);
}

function evaluateWebRagEvidence(query, results = []) {
    const evidence = (Array.isArray(results) ? results : [])
        .filter(item => isValidCitationSource(item, query))
        .filter(item => isRelatedToQuery(query, item));
    const roleIntent = parseGovernmentRoleQuery(query);
    const isCurrent = isCurrentStateQuery(query);

    let explicitEvidence = evidence;
    if (roleIntent) {
        const targetSubject = (roleIntent.subject || roleIntent.jurisdiction || '').toLowerCase();
        const targetPredicate = (roleIntent.predicate || roleIntent.role || '').toLowerCase();
        const subjectTokens = tokenize(targetSubject).filter(t => t.length > 2);
        const predicateTokens = tokenize(targetPredicate).filter(t => t.length > 2);

        explicitEvidence = evidence.filter(item => {
            const text = `${item.title} ${item.description || ''} ${item.fullArticleText || ''}`.toLowerCase();
            const hasSubject = !targetSubject || text.includes(targetSubject) || subjectTokens.some(t => text.includes(t));
            if (!hasSubject) return false;

            if (item.evidenceLevel === 'structured_claim') return true;

            const hasPredicate = !targetPredicate || text.includes(targetPredicate) || predicateTokens.some(t => text.includes(t));
            if (hasPredicate) {
                if (isCurrent) {
                    return validateClaimTemporalStatus(item) !== 'historical';
                }
                return true;
            }
            return false;
        });
    }

    const effectiveEvidence = (roleIntent && explicitEvidence.length) ? explicitEvidence : evidence;
    const domains = Array.from(new Set(effectiveEvidence.map(item => {
        if (item.sourceLabel && item.sourceLabel.startsWith('Google News / ')) {
            return item.sourceLabel.replace('Google News / ', '').trim();
        }
        return item.domain;
    }).filter(Boolean)));
    const strong = effectiveEvidence.filter(isStrongRagEvidenceSource);
    const dated = effectiveEvidence.filter(item => String(item.date || item.startDate || item.endDate || '').trim());
    const conflict = hasObviousRagConflict(effectiveEvidence, query);
    const hasSingleAuthoritative = strong.length >= 1 && evidence.length >= 1;
    const hasConfidentSingleSource = evidence.length >= 1 && (
        hasSingleAuthoritative ||
        evidence[0].evidenceLevel === 'structured_claim' ||
        Boolean(evidence[0].trusted) ||
        Boolean(evidence[0].qualitySignals?.includes('google_search_grounding')) ||
        Boolean(evidence[0].qualitySignals?.includes('wikipedia_summary')) ||
        (evidence[0].description && evidence[0].description.length >= 60)
    );
    const confidence = Math.min(0.99, (hasConfidentSingleSource ? 0.82 : 0.6) + (domains.length >= 2 ? 0.15 : 0.05) + (dated.length ? 0.05 : 0));
    
    const pass = !conflict && (
        (explicitEvidence.length >= 1) ||
        hasConfidentSingleSource ||
        (evidence.length >= 2) ||
        (strong.length >= 1 && evidence.length >= 1)
    );

    return {
        pass,
        conflict,
        confidence: pass ? Math.max(0.86, confidence) : Math.min(0.6, confidence),
        evidence: effectiveEvidence,
        reason: conflict
            ? 'Retrieved sources conflict.'
            : pass
                ? ''
                : (roleIntent
                    ? `I couldn't verify the ${roleIntent.predicate || roleIntent.role || 'information'} from reliable live sources.`
                    : 'Insufficient authoritative retrieved evidence.')
    };
}

async function rankRagResultsWithEmbeddings(query, results = []) {
    if (!hasNvidiaEmbeddingKey() || !Array.isArray(results) || results.length < 1) {
        return { available: false, ranked: results, model: '' };
    }
    const chunkItems = [];
    for (const item of results.slice(0, 12)) {
        const sourceText = [
            item.title,
            item.description,
            item.extractedText,
            item.text
        ].filter(Boolean).join('. ');
        const chunks = chunkTextForEmbedding(sourceText, { maxChunks: 3, maxChars: 1200 });
        chunks.forEach((chunk, chunkIndex) => {
            chunkItems.push({
                title: item.title,
                description: item.description,
                url: item.url,
                domain: item.domain,
                sourceType: item.sourceType,
                sourceLabel: item.sourceLabel,
                date: item.date || '',
                trusted: item.trusted,
                evidenceLevel: item.evidenceLevel,
                qualitySignals: item.qualitySignals || [],
                text: chunk,
                chunkIndex
            });
        });
    }
    const rankedChunks = await rankTextsByEmbedding(query, chunkItems);
    if (!rankedChunks.available) return { available: false, ranked: results, model: rankedChunks.model || '' };
    const byUrl = new Map();
    for (const chunk of rankedChunks.ranked) {
        const key = String(chunk.url || '').trim();
        if (!key || byUrl.has(key)) continue;
        const source = results.find(item => item.url === key) || chunk;
        byUrl.set(key, {
            ...source,
            embeddingScore: chunk.embeddingScore,
            embeddingChunk: chunk.text
        });
    }
    const ranked = [
        ...byUrl.values(),
        ...results.filter(item => item?.url && !byUrl.has(item.url))
    ];
    return {
        available: true,
        ranked,
        model: rankedChunks.model
    };
}

async function rerankRagResults(query, results = []) {
    if (!Array.isArray(results) || results.length < 1) {
        return { available: false, ranked: results, model: getNvidiaRerankModel() };
    }
    const candidates = results.slice(0, 20).map(item => ({
        ...item,
        text: String(item.embeddingChunk || item.extractedText || item.description || item.title || '')
            .replace(/\s+/g, ' ')
            .trim()
    }));
    const reranked = await rerankTexts(query, candidates);
    if (!reranked.available) {
        return { available: false, ranked: results, model: reranked.model || getNvidiaRerankModel() };
    }
    const seen = new Set();
    const ranked = [];
    for (const item of reranked.ranked) {
        const key = String(item.url || item.title || '').trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        ranked.push(item);
    }
    for (const item of results) {
        const key = String(item.url || item.title || '').trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        ranked.push(item);
    }
    return {
        available: true,
        ranked,
        model: reranked.model
    };
}

function isStrongRagEvidenceSource(item) {
    const sourceType = String(item?.sourceType || '').trim();
    const domain = String(item?.domain || '').toLowerCase();
    if (item?.evidenceLevel === 'structured_claim') return true;
    if (sourceType === 'official_source' && item?.pageFetched) return true;
    if (item?.trusted && !/reddit|archive\.(today|ph|is)/i.test(domain)) return true;
    return isTrustedLiveSource(domain) || /wikipedia\.org$|wikidata\.org$/i.test(domain);
}

export function hasObviousRagConflict(evidence = [], query = '') {
    const list = Array.isArray(evidence) ? evidence : [];
    const claims = list.filter(item => item?.holderName && item?.role && item?.jurisdiction);
    if (claims.length < 2) return false;

    const isCurrent = isCurrentStateQuery(query);
    const byRoleJurisdiction = new Map();
    for (const claim of claims) {
        const key = `${String(claim.role || '').toLowerCase()}:::${String(claim.jurisdiction || '').toLowerCase()}`;
        if (!byRoleJurisdiction.has(key)) byRoleJurisdiction.set(key, []);
        byRoleJurisdiction.get(key).push(claim);
    }

    for (const [, group] of byRoleJurisdiction.entries()) {
        const distinctHolders = Array.from(new Set(group.map(item => String(item.holderName || '').toLowerCase().trim()))).filter(Boolean);
        if (distinctHolders.length <= 1) continue;

        if (isCurrent) {
            // Temporal succession resolution:
            const currentClaims = group.filter(item => validateClaimTemporalStatus(item) === 'current');
            const currentDistinctHolders = Array.from(new Set(currentClaims.map(item => String(item.holderName || '').toLowerCase().trim())));

            if (currentDistinctHolders.length === 1) {
                // Resolved via temporal succession: exactly 1 current holder, others are historical predecessors
                continue;
            }
            if (currentDistinctHolders.length > 1) {
                // Competing concurrent current claims: genuine conflict!
                return true;
            }
            const unknownClaims = group.filter(item => validateClaimTemporalStatus(item) === 'unknown');
            if (unknownClaims.length > 1) {
                return true;
            }
        } else {
            const dateIntent = parseStructuredDateWindow(query);
            if (dateIntent?.hasDate) {
                const matchingClaims = group.filter(item => roleClaimOverlapsWindow(item, dateIntent));
                const matchingHolders = Array.from(new Set(matchingClaims.map(item => String(item.holderName || '').toLowerCase().trim())));
                if (matchingHolders.length > 1) {
                    return true;
                }
            }
        }
    }

    return false;
}

function cleanExtractedPersonName(raw) {
    if (!raw) return null;
    let name = String(raw).trim()
        .replace(/^(?:and|or|the|a|an|who|which|is|was|are|were|also|now|current|former|hon'?ble|honorable|shri|smt|mr|ms|mrs|dr|prof|sir|lord|lady)\b\.?\s+/gi, '')
        .replace(/['’]s$/g, '')
        .replace(/[,:;.]$/, '')
        .trim();
    if (!name) return null;

    // If the leading word is a leadership/role title, strip it
    const initialWords = name.split(/\s+/);
    if (initialWords.length > 1 && isLeadershipOrRoleTerm(initialWords[0])) {
        name = initialWords.slice(1).join(' ').trim();
    }

    // Strip trailing institutional or corporate entities
    name = name.replace(/\s+(?:ministry|cabinet|government|administration|inc|corp|ltd|llc)$/gi, '').trim();

    if (!name || name.length < 2 || name.length > 50) return null;
    const words = name.split(/\s+/);
    if (words.length < 1 || words.length > 4) return null;
    if (/\b(?:inc|corp|ltd|limited|vacant|none|n\/a|tbd)\b/i.test(name)) return null;
    if (words.some(w => w.length < 2 || /^(?:and|or|the|is|who)$/i.test(w))) return null;
    return name;
}

function buildStrictRoleRegexPattern(role) {
    const r = String(role || '').toLowerCase().trim();
    if (!r) return '';
    const forms = new Set([r]);
    // Extract acronym for multi-word roles (e.g. "chief minister" -> "cm", "prime minister" -> "pm")
    const cleanTokens = r.replace(/[^a-z\s]/g, '').trim().split(/\s+/);
    if (cleanTokens.length >= 2) {
        forms.add(cleanTokens.map(w => w[0]).join(''));
    }
    // Reverse expansions for common leadership acronyms
    if (r === 'cm') forms.add('chief minister');
    if (r === 'pm') forms.add('prime minister');
    if (r === 'ceo') {
        forms.add('chief executive officer');
        forms.add('co-founder');
    }
    if (r === 'cfo') forms.add('chief financial officer');
    if (r === 'cto') forms.add('chief technology officer');
    if (r === 'coo') forms.add('chief operating officer');

    const patterns = Array.from(forms).map(f => escapeRegex(f).replace(/\s+/g, '\\s+'));
    return `(?:${patterns.join('|')})`;
}

export function extractVerifiedLeadershipClaim(query, evidence = []) {
    const parsed = parseUniversalEntityQuery(query);
    if (!parsed || !parsed.role || !parsed.subject) return null;
    const subject = parsed.subject.trim();
    const role = parsed.role.trim();
    const roleTitle = formatRoleDisplayTitle(parsed.roleText || role);
    const isCurrent = parsed.temporal === 'current' || isCurrentStateQuery(query);

    const subjectRegex = new RegExp(`\\b${escapeRegex(subject)}\\b`, 'i');
    const rolePattern = buildStrictRoleRegexPattern(role);
    const roleRegex = new RegExp(`\\b${rolePattern}\\b`, 'i');

    for (let i = 0; i < evidence.length; i++) {
        const item = evidence[i];
        const text = `${item.title || ''} . ${item.description || ''} . ${item.extractedText || ''} . ${item.text || ''}`;
        if (!subjectRegex.test(text) || !roleRegex.test(text)) continue;

        if (isCurrent && validateClaimTemporalStatus(item) === 'historical') continue;

        // Structured Infobox check (e.g. Wikipedia infobox incumbent, government head, elected after election)
        if (item.infobox && typeof item.infobox === 'object') {
            const roleRegexForInfobox = new RegExp(`\\b${rolePattern}\\b`, 'i');
            for (const [key, val] of Object.entries(item.infobox)) {
                if (!val || typeof val !== 'string') continue;
                const cleanKey = key.toLowerCase().replace(/_/g, ' ');
                const isMatchingField = roleRegexForInfobox.test(cleanKey)
                    || /\b(?:incumbent|leader|government_head|after_election)\b/i.test(key)
                    || isLeadershipOrRoleTerm(cleanKey);
                if (isMatchingField) {
                    const person = cleanExtractedPersonName(val);
                    if (person && !/^(vacant|none|n\/a|tbd)$/i.test(person)) {
                        return {
                            person,
                            subject,
                            role: roleTitle,
                            evidenceIndex: i,
                            evidenceItem: item,
                            confidence: 0.99
                        };
                    }
                }
            }
        }

        // Pattern 0: Bio sentence: "[Name] (born ...) is a ... who is the [Role] of [Subject]"
        const p0 = text.match(new RegExp(`^([A-Z][\\wÀ-ž]+(?:\\s+[A-Z][\\wÀ-ž]+){1,3})[^.]*?\\bwho\\s+is\\s+(?:the\\s+)?(?:current\\s+)?(?:${rolePattern})\\s+(?:at|of|for)\\s+([A-Za-z0-9\\s]+)`, 'i'));
        if (p0 && subjectRegex.test(p0[2])) {
            const person = cleanExtractedPersonName(p0[1]);
            if (person) {
                return {
                    person,
                    subject,
                    role: roleTitle,
                    evidenceIndex: i,
                    evidenceItem: item,
                    confidence: 0.96
                };
            }
        }

        // Pattern 1: "[Person] is the [current] [Role] at/of/for/in [Subject]"
        const p1 = text.match(new RegExp(`([A-Z][\\wÀ-ž]+(?:\\s+[A-Z][\\wÀ-ž]+){1,3})\\s+(?:is|serves\\s+as|acts\\s+as)\\s+(?:the\\s+)?(?:current\\s+|present\\s+|latest\\s+)?(?:${rolePattern})\\s+(?:at|of|for|in)\\s+([A-Za-z0-9\\s]+)`, 'i'));
        if (p1 && subjectRegex.test(p1[2])) {
            const person = cleanExtractedPersonName(p1[1]);
            if (person && !isCandidateOrOpponent(person, text)) {
                return {
                    person,
                    subject,
                    role: roleTitle,
                    evidenceIndex: i,
                    evidenceItem: item,
                    confidence: 0.96
                };
            }
        }

        // Pattern 2: "[NAME] - [ROLE] @ [ENTITY]"
        const p2 = text.match(new RegExp(`([A-Z][\\wÀ-ž]+(?:\\s+[A-Z][\\wÀ-ž]+){1,3})\\s*[-–—|]\\s*(?:${rolePattern})\\s*[@|at|,:]\\s*([A-Za-z0-9\\s]+)`, 'i'));
        if (p2 && subjectRegex.test(p2[2])) {
            const person = cleanExtractedPersonName(p2[1]);
            if (person) {
                return {
                    person,
                    subject,
                    role: roleTitle,
                    evidenceIndex: i,
                    evidenceItem: item,
                    confidence: 0.95
                };
            }
        }

        // Pattern 3: "[Person], [Subject] Inc: Profile and Biography" + "[Role]"
        const p3 = text.match(new RegExp(`([A-Z][\\wÀ-ž]+(?:\\s+[A-Z][\\wÀ-ž]+){1,3}),\\s*([A-Za-z0-9\\s]+?)(?:,\\s*Inc|\\s+Inc|\\s+LLC|\\s+Ltd)?\\s*[:–-].*?(?:is|as)\\s+(?:the\\s+)?(?:${rolePattern})`, 'i'));
        if (p3 && subjectRegex.test(p3[2])) {
            const person = cleanExtractedPersonName(p3[1]);
            if (person) {
                return {
                    person,
                    subject,
                    role: roleTitle,
                    evidenceIndex: i,
                    evidenceItem: item,
                    confidence: 0.94
                };
            }
        }

        // Pattern 4: "The [Subject], Inc management team includes [Person] ([Role])..."
        const p4 = text.match(new RegExp(`([A-Za-z0-9\\s]+?)\\s+management\\s+team\\s+includes\\s+([A-Z][\\wÀ-ž]+(?:\\s+[A-Z][\\wÀ-ž]+){1,3})\\s*\\((?:${rolePattern})\\)`, 'i'));
        if (p4 && subjectRegex.test(p4[1])) {
            const person = cleanExtractedPersonName(p4[2]);
            if (person) {
                return {
                    person,
                    subject,
                    role: roleTitle,
                    evidenceIndex: i,
                    evidenceItem: item,
                    confidence: 0.95
                };
            }
        }

        // Pattern 5: Wikipedia Infobox / Key people / Executive list: "Key people: Jane Doe (CEO), John Smith (President)..."
        const p5 = text.match(new RegExp(`([A-Z][\\wÀ-ž]+(?:\\s+[A-Z][\\wÀ-ž]+){1,3})\\s*\\((?:${rolePattern})\\)`, 'i'));
        if (p5) {
            const person = cleanExtractedPersonName(p5[1]);
            if (person) {
                return {
                    person,
                    subject,
                    role: roleTitle,
                    evidenceIndex: i,
                    evidenceItem: item,
                    confidence: 0.98
                };
            }
        }

        // Pattern 6: Structured role field: "CEO: Jane Doe" or "Chief Executive Officer: Jane Doe"
        const p6 = text.match(new RegExp(`\\b(?:${rolePattern})\\s*[:=]\\s*([A-Z][\\wÀ-ž]+(?:\\s+[A-Z][\\wÀ-ž]+){1,3})`, 'i'));
        if (p6) {
            const person = cleanExtractedPersonName(p6[1]);
            if (person) {
                return {
                    person,
                    subject,
                    role: roleTitle,
                    evidenceIndex: i,
                    evidenceItem: item,
                    confidence: 0.97
                };
            }
        }

        // Pattern 7: News headline pattern: "[Subject] [Role] [Person] [action/verb]..."
        // Must be an active officeholder predicate (sworn in, takes charge, visited, holds, speaks, etc.), NOT campaign/critic actions
        const p7 = text.match(new RegExp(`\\b${escapeRegex(subject)}\\s+(?:${rolePattern})\\s+([A-Z][\\wÀ-ž.]+(?:\\s+[A-Z][\\wÀ-ž.]+){0,2}?)(?=\\s+(?:is|gets|sworn|takes|visits|holds|speaks|arrives|unveils|says|ordered|elected|signs|tells|to|in|on|at|for|by|from)|$)`, 'i'));
        if (p7 && p7[1]) {
            const person = cleanExtractedPersonName(p7[1]);
            if (person && !isCandidateOrOpponent(person, text)) {
                return {
                    person,
                    subject,
                    role: roleTitle,
                    evidenceIndex: i,
                    evidenceItem: item,
                    confidence: 0.95
                };
            }
        }

        // Pattern 8: "[Role] [Person] ... [Subject]"
        const p8 = text.match(new RegExp(`\\b(?:${rolePattern})\\s+([A-Z][\\wÀ-ž.]+(?:\\s+[A-Z][\\wÀ-ž.]+){0,2}?)\\s+(?:of|in|for)\\s+${escapeRegex(subject)}`, 'i'));
        if (p8 && p8[1]) {
            const person = cleanExtractedPersonName(p8[1]);
            if (person && !isCandidateOrOpponent(person, text)) {
                return {
                    person,
                    subject,
                    role: roleTitle,
                    evidenceIndex: i,
                    evidenceItem: item,
                    confidence: 0.95
                };
            }
        }
    }

    return null;
}

function isCandidateOrOpponent(personName, text) {
    if (!personName || !text) return false;
    const p = String(personName).toLowerCase();
    const t = String(text).toLowerCase();
    if (!t.includes(p)) return false;
    return new RegExp(`\\b${escapeRegex(p)}[\\w\\s,.-]{0,60}\\b(?:candidate|campaigning|running for|contesting|launched (?:his|her|a)?\\s*party|formed (?:his|her|a)?\\s*party|actor|party chief|party president|slams|criticized|opposed|calls for|urges)\\b`, 'i').test(t) ||
        new RegExp(`\\b(?:candidate|actor|party chief|party president)\\s+${escapeRegex(p)}\\b`, 'i').test(t);
}

function extractDeterministicLiveFactAnswer(query, evidence = []) {
    if (!Array.isArray(evidence) || !evidence.length) return null;
    const isCurrent = isCurrentStateQuery(query);
    const isRoleQuery = isLeadershipOrRoleTerm(query) || Boolean(parseUniversalEntityQuery(query)?.role);

    const sorted = [...evidence].sort((a, b) => {
        if (isCurrent) {
            const aStatus = validateClaimTemporalStatus(a);
            const bStatus = validateClaimTemporalStatus(b);
            if (aStatus === 'current' && bStatus !== 'current') return -1;
            if (bStatus === 'current' && aStatus !== 'current') return 1;
            if (aStatus === 'historical' && bStatus !== 'historical') return 1;
            if (bStatus === 'historical' && aStatus !== 'historical') return -1;
        }
        return (b?.position || 0) - (a?.position || 0);
    });

    if (isRoleQuery) {
        const leadershipClaim = extractVerifiedLeadershipClaim(query, sorted);
        if (leadershipClaim) {
            const roleName = leadershipClaim.role.toUpperCase() === 'CEO' ? 'CEO' : leadershipClaim.role;
            const rawAns = `${leadershipClaim.person} is the current ${roleName} of ${leadershipClaim.subject}.`;
            const sanitizedClaim = validateAndSanitizeTemporalClaims(rawAns, query, sorted);
            return {
                verified: true,
                confidence: leadershipClaim.confidence,
                answer: sanitizedClaim.sanitizedAnswer || rawAns,
                evidenceIndexes: [leadershipClaim.evidenceIndex],
                modelAssisted: false,
                reason: `Direct verified relationship: ${leadershipClaim.person} -> ${roleName} of ${leadershipClaim.subject}`
            };
        }
    }

    for (let i = 0; i < sorted.length; i++) {
        const item = sorted[i];
        if (isCurrent && isRoleQuery && validateClaimTemporalStatus(item) === 'historical') {
            continue; // Do not let historical claim become direct answer for a current-state query
        }

        // Strictly allow early-exit ONLY for structured knowledge graph claims (e.g. Wikidata direct statements)
        if (item.evidenceLevel === 'structured_claim') {
            const derived = buildSourceDerivedAnswer([item], { query });
            const directAnswer = derived?.answer || (item.description && item.description !== item.title && item.description.length >= 25 ? item.description : null);
            if (!directAnswer) continue;
            return {
                verified: true,
                confidence: 0.95,
                answer: directAnswer,
                evidenceIndexes: [i],
                modelAssisted: false,
                reason: `Extracted from structured reference data: ${item.sourceLabel || item.domain}`
            };
        }
    }

    const isNewsQuery = /\b(latest news|news|headlines|updates?|recent developments?)\b/i.test(query);
    if (isNewsQuery) {
        // News queries must NEVER return concatenated headline titles. Only substantive reporting bodies qualify.
        const validNews = sorted.filter(item => {
            const hasSubstantiveBody = item.description && item.description !== item.title && item.description.length >= 40;
            return hasSubstantiveBody && (item.sourceType === 'trusted_news' || item.sourceType === 'public_news' || (item.sourceLabel && item.sourceLabel.includes('News')));
        });
        if (validNews.length >= 2) {
            const facts = validNews.slice(0, 3).map(n => n.description.trim()).filter(Boolean);
            if (facts.length) {
                return {
                    verified: true,
                    confidence: 0.9,
                    answer: facts.join(' '),
                    evidenceIndexes: [0, 1].slice(0, validNews.length),
                    modelAssisted: false,
                    reason: 'Synthesized from verified news reports.'
                };
            }
        }
    }

    // All unstructured articles and web snippets without structured facts require LLM synthesis in buildGroundedRagAnswer
    return null;
}

async function buildGroundedRagAnswer(query, results, gate, options = {}) {
    const evidence = (gate?.evidence || results || []).slice(0, 6);
    if (!evidence.length) return null;
    const isCurrent = isCurrentStateQuery(query);

    const currentEvidence = [];
    const historicalContext = [];
    for (const item of evidence) {
        const temporalStatus = validateClaimTemporalStatus(item);
        if (temporalStatus === 'historical') {
            historicalContext.push({ ...item, temporalStatus: 'historical' });
        } else {
            currentEvidence.push({ ...item, temporalStatus });
        }
    }

    const dateIntent = extractQueryDateIntent(query);
    const isChronological = Boolean(
        isCurrent ||
        (dateIntent && dateIntent.type !== 'neutral') ||
        /\b(?:today|tonight|yesterday|yesterday's|today's|latest|current|recently|recent|breaking|newest|what('?s|\s+is)\s+new|updates?|hours?\s+ago|days?\s+ago|past\s+24\s+hours?|past\s+48\s+hours?|this\s+week|past\s+week|last\s+week|this\s+month|past\s+month|news)\b/i.test(query)
    );

    let orderedEvidence = isCurrent && currentEvidence.length
        ? [...currentEvidence, ...historicalContext]
        : evidence;

    if (isChronological) {
        orderedEvidence = [...orderedEvidence].sort((a, b) => {
            const timeA = publishedDocumentTime(a) || 0;
            const timeB = publishedDocumentTime(b) || 0;
            if (timeA && timeB) return timeB - timeA;
            if (timeA && !timeB) return -1;
            if (!timeA && timeB) return 1;
            return 0;
        });
    }

    if (getGeminiApiKey() || getGroqApiKey()) {
        if (options?.allowDeepCrawl === true) {
            await enrichSearchResultsWithDeepCrawl(orderedEvidence, 2).catch(() => {});
        }
        const compact = orderedEvidence.map((item, index) => ({
            index,
            title: item.title,
            snippet: item.description,
            fullArticleContent: item.fullArticleText || item.description,
            url: item.url,
            domain: item.domain,
            sourceType: item.sourceType,
            sourceLabel: item.sourceLabel,
            date: item.date || '',
            startDate: item.startDate || '',
            endDate: item.endDate || '',
            temporalStatus: validateClaimTemporalStatus(item)
        }));
        const todayStr = new Date().toISOString().slice(0, 10);
        const currentYear = new Date().getFullYear();
        const isWebForced = Boolean(options?.isWebForced || options?.webMode === 'force');
        const deepSynthesisBlock = isWebForced ? `
DEEP-SYNTHESIS REASONING ENGINE PROTOCOL (MANUAL WEB SEARCH ACTIVATED):
1. DECONSTRUCT THE INPUT: Break the question down into its core parameters, underlying logic, and distinct sub-components. Address every required part.
2. PIVOT ON INCOMPLETE DATA: If initial evidence references a count, a category, an error code, a doctrine, or a structural concept without providing specific contents or names, treat those surface findings as clues and scour all available evidence to extract the missing data points.
3. DEDUCTIVE SYNTHESIS: Connect independent datasets logically. If Dataset A defines a structural rule or condition, and Dataset B contains the live variables or current entities that fit into that logic, synthesize them to deliver the final, specific solution.
4. EPISTEMIC COMPLETENESS: Never conclude that an answer is "unavailable" or "unverifiable" simply because a single summary source or initial data layer lacks the complete picture. Synthesize across distinct evidence layers to fully resolve the query.
` : '';
        const prompt = `Return strict JSON only.
Task: Answer the user's question directly and factually using ONLY the retrieved web evidence below.
Current Date: ${todayStr} (Year ${currentYear}).
${deepSynthesisBlock}
STRICT ANTI-HEDGING & DIRECT FACT GROUNDING RULES:
1. DIRECT ANSWER FIRST: The first sentence must directly and authoritatively state the specific verified answer, entity, quantity, status, date, or outcome requested.
2. EXACT ATTRIBUTE & ENTITY GROUNDING: Ground the answer strictly on the exact attribute, metric, role, or property requested (e.g. if the question asks for a specific role, version, date, metric, or policy, answer ONLY with evidence for that exact attribute; never substitute related or adjacent attributes).
3. FORBIDDEN META-COMMENTARY: DO NOT write meta-commentary about the search process or snippets (NEVER say "Based on the provided information...", "The verified web content states...", "According to Wikidata...", "is listed by Wikidata as..."). State facts directly.
4. FORBIDDEN FILLER: DO NOT output unsolicited background essays, generic definitions, or introductory filler explaining what the topic or concept means when a specific fact was asked.
5. TEMPORAL & SPECULATIVE INTEGRITY: For current/status queries, rely strictly on confirmed active facts. Distinguish confirmed facts from speculative projections, rumors, or unconfirmed claims. For historical queries with dates, respect the specified time window.
6. EVIDENCE GAPS & CONFLICTS: If the retrieved evidence does not contain the specific answer, is contradictory, or is insufficient, set "verified": false, "confidence": 0.0, "answer": "". When sources disagree, report the conflicting figures or claims objectively with their sources, or set "conflict": true.
7. CITATION GROUNDING: Return evidenceIndexes citing which evidence blocks directly support the answer.
8. CHRONOLOGICAL CITATION ORDER: Evidence sources are ordered chronologically by publication date (Evidence block [0] is the newest/most recent update). When answering current status, breaking news, or latest updates, prioritize the newest evidence blocks over older historical reports.
9. INDEPENDENT DATE & TEMPORAL VERIFICATION:
- Verify dates independently: When an answer states that someone took office, started a role, won an election, or began a term, verify the relevant date using a reliable source that explicitly supports that event for that person. Do not infer a start date from an article that merely describes someone as the current officeholder.
- Separate entity correctness from factual correctness: Validate names, roles, dates, durations, and other factual details independently. Never attribute a predecessor's start date or tenure to another person.
- Never invent missing dates: If the available evidence establishes the person's identity and current role but does not establish when they took office, omit the date. Never substitute a previous officeholder's start date or assume a term began in a particular year.
- Preserve temporal context: Distinguish between appointment, election, oath-taking, and the actual start of a term when those dates differ.
- Do not add unnecessary numbers: Answer directly. Do not add numbered citations, arbitrary numbering, tenure durations, statistics, or other numerical details unless they are necessary and supported.
10. COUNTED LIST FIDELITY & ZERO SUBSTITUTION:
- When a query asks for a specific count of individuals or entities (e.g. "Three persons...", "Five countries..."), extract the EXACT entities explicitly named in the evidence blocks to satisfy that count.
- NEVER substitute, replace, or drop an explicitly named individual (such as an Empress, spouse, consort, co-leader, or minister) in favor of an unmentioned external figure from memory.
- If the evidence does not provide the identities, set "verified": false, "confidence": 0.0, "answer": "". NEVER invent or assume different names based on external general knowledge.

User question: ${JSON.stringify(query)}
Evidence JSON:
${JSON.stringify(compact, null, 2)}
JSON shape: {"verified":true,"confidence":0.0,"answer":"...","evidenceIndexes":[0],"conflict":false,"reason":"..."}`;
        const json = await callGeminiJson(prompt, { maxOutputTokens: 1400, temperature: 0 });
        const verified = json?.verified === true && Number(json?.confidence) >= 0.86;
        const rawAnswer = sanitizeRagAnswerText(json?.answer || '');
        const temporalCheck = validateAndSanitizeTemporalClaims(rawAnswer, query, orderedEvidence);
        const answer = temporalCheck.sanitizedAnswer || rawAnswer;
        const evidenceIndexes = Array.isArray(json?.evidenceIndexes)
            ? json.evidenceIndexes.map(Number).filter(Number.isInteger)
            : [];
        if (verified && answer && evidenceIndexes.length) {
            return {
                verified: true,
                confidence: Math.min(0.99, Math.max(0.86, Number(json?.confidence) || 0.86)),
                answer,
                evidenceIndexes,
                modelAssisted: true,
                reason: String(json?.reason || '').trim()
            };
        }
    }
    return extractDeterministicLiveFactAnswer(query, orderedEvidence);
}

function sanitizeRagAnswerText(value) {
    const stripped = stripInlineCitationMarkers(String(value || ''));
    const clean = stripped.replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    if (/\b(check|consult|look up)\b.{0,40}\b(latest|official|source|news|website)\b/i.test(clean)) return '';
    if (/\b(i am not sure|not certain|cannot verify|can't verify|unable to verify)\b/i.test(clean)) return '';
    if (/^(?:based on the (?:provided|retrieved) (?:information|content|sources|evidence)|the verified web content states|according to the (?:provided|retrieved) (?:sources|content|information))\b/i.test(clean)) {
        if (/\b(?:does not|do not|cannot|fails to)\s+(?:explicitly\s+)?(?:name|state|mention|identify)\b/i.test(clean)) {
            return '';
        }
    }
    if (/\bhowever,?\s+(?:the\s+)?(?:content|evidence|sources|information)\s+(?:do(?:es)?\s+not|cannot|fails\s+to)\s+(?:explicitly\s+)?(?:name|state|mention|identify)\b/i.test(clean)) {
        return '';
    }
    return clean.endsWith('.') ? clean : `${clean}.`;
}

function selectEvidenceByIndexes(results, indexes = []) {
    const selected = [];
    const used = new Set();
    for (const index of indexes) {
        const item = results[index];
        if (!item?.url || used.has(item.url)) continue;
        used.add(item.url);
        selected.push(item);
    }
    if (selected.length) return selected;
    return (Array.isArray(results) ? results : []).filter(isStrongRagEvidenceSource).slice(0, 3);
}

async function buildGeminiSearchPlan(query) {
    if (!hasGeminiKey()) return { queries: [], enhanced: false };
    const prompt = `Return strict JSON only.
Task: Analyze this user search query and decompose it into 2 to 4 concise, focused public-source search queries.
Identify the core information need, key entities, and specific aspect or constraints (dates, metrics, versions).
Prefer official domains, primary documentation, and authoritative reference phrasing.
User query: ${JSON.stringify(query)}
JSON shape: {"informationNeed":"...","entities":["..."],"aspects":["..."],"queries":["..."]}`;
    const json = await callGeminiJson(prompt, { maxOutputTokens: 350, temperature: 0.1 });
    const queries = Array.isArray(json?.queries)
        ? json.queries.map(item => normalizeSearchQuery(item)).filter(Boolean).slice(0, 4)
        : [];
    return {
        queries,
        informationNeed: String(json?.informationNeed || '').trim(),
        entities: Array.isArray(json?.entities) ? json.entities.map(String).filter(Boolean) : [],
        aspects: Array.isArray(json?.aspects) ? json.aspects.map(String).filter(Boolean) : [],
        enhanced: queries.length > 0
    };
}

async function enhanceResultsWithGemini(query, results, options = {}) {
    if (!hasGeminiKey() || !Array.isArray(results) || !results.length) {
        return { results, enhanced: false };
    }
    const limit = clampInt(options.limit, 8, 1, 20);
    const compact = results.slice(0, 12).map((item, index) => ({
        index,
        title: item.title,
        description: item.description,
        domain: item.domain,
        sourceType: item.sourceType,
        sourceLabel: item.sourceLabel,
        date: item.date,
        url: item.url
    }));
    const prompt = `Return strict JSON only.
Task: rank and improve source snippets for a public-source search result list.
Rules:
- Use only the fields provided. Do not invent facts.
- Keep descriptions concise, source-grounded, and under 180 characters.
- Prefer official_source, trusted_news, and exact query relevance.
- Mark relevance as "relevant", "weak", or "irrelevant" based on the user query and source fields.
- Exclude irrelevant sources from the ranked list.
- Return indexes from the input list only.
User query: ${JSON.stringify(query)}
Results JSON: ${JSON.stringify(compact)}
JSON shape: {"ranked":[{"index":0,"relevance":"relevant","description":"...","reason":"..."}]}`;
    const json = await callGeminiJson(prompt, { maxOutputTokens: 900, temperature: 0.1, throwOnError: true });
    const ranked = Array.isArray(json?.ranked) ? json.ranked : [];
    if (!ranked.length) return { results, enhanced: false };
    const byIndex = new Map(results.map((item, index) => [index, item]));
    const used = new Set();
    const enhanced = [];
    for (const entry of ranked) {
        const index = Number(entry?.index);
        const item = byIndex.get(index);
        if (!item || used.has(index)) continue;
        if (String(entry?.relevance || '').toLowerCase() === 'irrelevant') continue;
        used.add(index);
        enhanced.push({
            ...item,
            description: String(entry?.description || item.description || '').replace(/\s+/g, ' ').trim().slice(0, 320),
            qualitySignals: Array.from(new Set([...(item.qualitySignals || []), 'gemini_ranked', String(entry?.relevance || '').toLowerCase() === 'weak' ? 'gemini_weak_relevance' : 'gemini_relevant'])),
            geminiReason: String(entry?.reason || '').slice(0, 160)
        });
    }
    return { results: enhanced.slice(0, limit), enhanced: true };
}

async function callGeminiJson(prompt, options = {}) {
    const apiKey = getGeminiApiKey();
    if (apiKey) {
        const configuredModel = String(process.env.GEMINI_SEARCH_MODEL || process.env.GEMINI_MODEL || '').trim();
        const candidateModels = Array.from(new Set([
            configuredModel,
            'gemini-4-hydrogen',
            'gemini-3.8-flash',
            'gemini-3.6-flash',
            'gemini-3.5-flash-lite'
        ])).filter(Boolean);

        let lastStatus = 0;
        for (const model of candidateModels) {
            try {
                const response = await fetchWithTimeout(`${GEMINI_GENERATE_URL}/${model}:generateContent`, {
                    jarvisBudget: { purpose: 'planner', complexity: 'instant', responseRequirements: { targetOutputTokens: options.maxOutputTokens || 1400, minOutputTokens: 32, reasoningEffort: 'none', reasoningFraction: 0 } },
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
                    body: JSON.stringify({
                        contents: [{ parts: [{ text: prompt }] }],
                        generationConfig: {
                            temperature: Number.isFinite(Number(options.temperature)) ? Number(options.temperature) : 0.1,
                            maxOutputTokens: clampInt(options.maxOutputTokens, 1400, 100, 2400)
                        }
                    })
                }, GEMINI_SEARCH_TIMEOUT_MS);
                if (response.ok) {
                    const data = await response.json();
                    const text = String(data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
                    const parsed = extractJsonObject(text);
                    if (parsed) return parsed;
                } else {
                    lastStatus = response.status;
                }
            } catch (err) {
                if (options.throwOnError && err?.code && err.code !== 'fetch_timeout') {
                    // Continue to next candidate model on network/model error
                }
            }
        }
        if (options.throwOnError && lastStatus) {
            throw createSearchError({
                code: `gemini_search_enhancer_failed_${lastStatus}`,
                httpStatus: 200,
                upstreamStatus: lastStatus,
                publicMessage: 'Gemini search enhancement failed.',
                retryable: true
            });
        }
    }

    const groqKey = getGroqApiKey();
    if (groqKey) {
        const groqModels = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'];
        for (const model of groqModels) {
            try {
                const response = await fetchWithTimeout('https://api.groq.com/openai/v1/chat/completions', {
                    jarvisBudget: { purpose: 'planner', complexity: 'instant', responseRequirements: { targetOutputTokens: options.maxOutputTokens || 1400, minOutputTokens: 32, reasoningEffort: 'none', reasoningFraction: 0 } },
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${groqKey}`
                    },
                    body: JSON.stringify({
                        model,
                        messages: [
                            { role: 'system', content: 'You are a strict JSON generator. Return valid JSON only with no markdown or preamble.' },
                            { role: 'user', content: prompt }
                        ],
                        temperature: 0.1,
                        max_tokens: clampInt(options.maxOutputTokens, 1400, 100, 2400),
                        response_format: { type: 'json_object' }
                    })
                }, 4500);
                if (response.ok) {
                    const data = await response.json();
                    const text = String(data?.choices?.[0]?.message?.content || '').trim();
                    const parsed = extractJsonObject(text);
                    if (parsed) return parsed;
                }
            } catch (_) {}
        }
    }
    return null;
}

function extractJsonObject(text) {
    const raw = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
    try {
        return JSON.parse(raw);
    } catch (_) {
        const start = raw.indexOf('{');
        const end = raw.lastIndexOf('}');
        if (start >= 0 && end > start) {
            try {
                return JSON.parse(raw.slice(start, end + 1));
            } catch (_) {}
        }
    }
    return null;
}

export function parseGeminiGroundingResponse(data, query = '', limit = 8) {
    const candidate = data?.candidates?.[0];
    if (!candidate) return { results: [], answer: null, webSearchQueries: [] };

    const groundingMetadata = candidate?.groundingMetadata;
    const chunks = Array.isArray(groundingMetadata?.groundingChunks) ? groundingMetadata.groundingChunks : [];
    const candidateText = String(candidate?.content?.parts?.[0]?.text || '').trim();
    const webSearchQueries = Array.isArray(groundingMetadata?.webSearchQueries) ? groundingMetadata.webSearchQueries : [];

    const results = [];
    for (let i = 0; i < chunks.length && results.length < limit; i++) {
        const chunk = chunks[i];
        const web = chunk?.web;
        const uri = String(web?.uri || '').trim();
        if (!uri || !uri.startsWith('http')) continue;
        const domain = getDomainFromUrl(uri);
        const title = cleanSnippetText(web?.title || domain || 'Google Search Result');

        let snippet = '';
        if (Array.isArray(groundingMetadata?.groundingSupports)) {
            const support = groundingMetadata.groundingSupports.find(s =>
                Array.isArray(s?.groundingChunkIndices) && s.groundingChunkIndices.includes(i)
            );
            if (support?.segment?.text) {
                snippet = cleanSnippetText(support.segment.text);
            }
        }
        if (!snippet && candidateText) {
            snippet = cleanSnippetText(candidateText.slice(0, 280));
        }

        const dateInfo = parseDocumentDateWithOrigin({ title, snippet, text: snippet, url: uri });
        const docDateMs = dateInfo.ms;
        const dateStr = formatDocumentDate(docDateMs);

        results.push({
            title,
            description: snippet || title,
            snippet: snippet || title,
            url: uri,
            domain,
            source: 'Google Search Grounding',
            sourceType: 'live_web',
            trusted: isTrustedLiveSource(domain),
            freshness: 'live_web_index',
            date: dateStr || undefined,
            dateOrigin: dateInfo.origin || undefined,
            dateMs: docDateMs || undefined,
            publishedDate: dateInfo.origin === 'published' ? (dateStr || undefined) : undefined,
            publishedMs: dateInfo.origin === 'published' ? (docDateMs || undefined) : undefined,
            qualitySignals: ['google_search_grounding', 'gemini_grounded'],
            evidenceLevel: 'grounded_web',
            query
        });
    }

    return {
        results,
        answer: candidateText || null,
        webSearchQueries
    };
}

const geminiGroundingModelCooldowns = new Map();
const GEMINI_GROUNDING_QUOTA_COOLDOWN_MS = 2 * 60 * 1000;

export async function searchGeminiGrounding(query, options = {}) {
    // Search grounding can be billed even when ordinary text generation has a free tier.
    if (process.env.SEARCH_GEMINI_GROUNDING_FREE_ALLOWANCE !== 'true') {
        options.onDiagnostic?.({ provider: 'gemini_grounding', reason: 'search_grounding_disabled' });
        return { results: [], answer: null, webSearchQueries: [], warning: 'search_grounding_disabled' };
    }
    const apiKey = getGeminiApiKey(options.customGeminiKey);
    if (!apiKey) return { results: [], answer: null, webSearchQueries: [] };

    const normalizedQuery = normalizeSearchQuery(query);
    if (!normalizedQuery) return { results: [], answer: null, webSearchQueries: [] };

    const limit = clampInt(options.limit, 8, 1, 20);
    const timeoutMs = options.timeoutMs || 8_000;
    const configuredModel = String(process.env.GEMINI_SEARCH_MODEL || process.env.GEMINI_MODEL || '').trim();
    const now = Date.now();
    const allCandidateModels = Array.from(new Set([
        // A configured legacy 2.5 model never pins ahead of 3.x;
        // Gemini 2.5 is the last fallback.
        configuredModel.startsWith('gemini-2.5') ? '' : configuredModel,
        'gemini-3.8-flash',
        'gemini-3.6-flash',
        'gemini-3.5-flash',
        'gemini-3.5-flash-lite',
        'gemini-4-hydrogen',
        'gemini-2.5-flash'
    ])).filter(Boolean);
    const candidateModels = allCandidateModels.filter(model => (geminiGroundingModelCooldowns.get(model) || 0) <= now);
    if (!candidateModels.length) {
        options.onDiagnostic?.({ provider: 'gemini_grounding', reason: 'quota_cooldown' });
        return { results: [], answer: null, webSearchQueries: [], warning: 'quota_exhausted_fallback' };
    }

    // Bounded attempts inside one overall deadline: previously every
    // model x tool-variant combination got a fresh timeout, so a failing
    // grounding call could make ~6-8 sequential billed attempts.
    const maxAttempts = clampInt(options.maxAttempts, 2, 1, 4);
    const deadline = Date.now() + timeoutMs;
    let attempts = 0;
    let lastGroundingError = null;
    for (const model of candidateModels) {
        for (const toolDef of [{ google_search: {} }, { googleSearch: {} }]) {
            if (attempts >= maxAttempts || deadline - Date.now() < 250 || options.signal?.aborted) break;
            attempts += 1;
            try {
                const url = `${GEMINI_GENERATE_URL}/${model}:generateContent`;
                const response = await fetchWithTimeout(url, {
                    jarvisBudget: { purpose: 'planner', complexity: 'instant', responseRequirements: { targetOutputTokens: options.maxOutputTokens || 1400, minOutputTokens: 32, reasoningEffort: 'none', reasoningFraction: 0 } },
                    signal: options.signal,
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
                    body: JSON.stringify({
                        contents: [{
                            parts: [{
                                text: `Answer with fresh, factual evidence using Google Search: ${normalizedQuery}`
                            }]
                        }],
                        tools: [toolDef]
                    })
                }, Math.max(250, deadline - Date.now()));

                if (!response.ok) {
                    const errBody = await response.text().catch(() => '');
                    const entry = `${model}[${Object.keys(toolDef)[0]}]:${response.status}_${errBody.slice(0, 80).replace(/\s+/g, ' ')}`;
                    lastGroundingError = lastGroundingError ? `${lastGroundingError} | ${entry}` : entry;
                    if (response.status === 429) {
                        geminiGroundingModelCooldowns.set(model, Date.now() + GEMINI_GROUNDING_QUOTA_COOLDOWN_MS);
                        options.onDiagnostic?.({ provider: 'gemini_grounding', model, reason: 'quota_exhausted' });
                    } else {
                        options.onDiagnostic?.({ provider: 'gemini_grounding', model, reason: `http_${response.status}` });
                    }
                    console.error(`[searchGeminiGrounding] API error ${response.status} for model "${model}":`, errBody.slice(0, 300));
                    if (response.status === 429) break;
                    continue;
                }

                const data = await response.json();
                const parsed = parseGeminiGroundingResponse(data, normalizedQuery, limit);
                if (parsed.results?.length > 0 || parsed.answer) {
                    geminiGroundingModelCooldowns.delete(model);
                    options.onDiagnostic?.({ provider: 'gemini_grounding', model, reason: 'ok' });
                    return parsed;
                }
            } catch (err) {
                const entry = `${model}[${Object.keys(toolDef)[0]}]:err_${String(err?.message || err).slice(0, 60)}`;
                lastGroundingError = lastGroundingError ? `${lastGroundingError} | ${entry}` : entry;
                options.onDiagnostic?.({ provider: 'gemini_grounding', model, reason: 'provider_error' });
                console.error('[searchGeminiGrounding] fetch error:', String(err?.message || err).slice(0, 200));
            }
        }
    }
    return { results: [], answer: null, webSearchQueries: [], error: lastGroundingError };
}

async function discoverOfficialSourceCandidates(query, options = {}) {
    const cleanQuery = normalizeSearchQuery(query);
    if (!cleanQuery) return [];
    const limit = clampInt(options.limit, 4, 1, 8);
    const candidates = [];
    const add = item => {
        const url = normalizeCandidateUrl(item?.url);
        if (!url || !isOfficialGovernmentUrl(url)) return;
        const domain = getDomainFromUrl(url);
        if (!domain || candidates.some(existing => getDomainFromUrl(existing.url) === domain && normalizeResultKey(existing) === normalizeResultKey({ url }))) {
            return;
        }
        candidates.push({
            label: String(item?.label || item?.sourceLabel || domain).replace(/\s+/g, ' ').trim(),
            url,
            pattern: item?.pattern || null,
            discoverySignal: item?.discoverySignal || 'official_candidate',
            officialConfidence: item?.officialConfidence || inferOfficialConfidence(url, item)
        });
    };

    const roleIntent = parseGovernmentRoleQuery(cleanQuery);
    if (roleIntent) {
        const wikidataOfficial = await discoverWikidataOfficialCandidates(roleIntent.jurisdiction)
            .catch(() => []);
        for (const item of wikidataOfficial) add(item);
    }

    for (const result of Array.isArray(options.seedResults) ? options.seedResults : []) {
        const url = String(result?.url || '').trim();
        if (!url || !isOfficialGovernmentUrl(url)) continue;
        add({
            label: result.sourceLabel || result.source || result.domain || getDomainFromUrl(url),
            url,
            discoverySignal: 'official_result_url',
            officialConfidence: result.trusted ? 'high' : 'medium'
        });
    }

    return candidates.slice(0, limit);
}

async function discoverWikidataOfficialCandidates(jurisdictionLabel) {
    const entity = await resolveWikidataEntity(jurisdictionLabel);
    if (!entity?.id) return [];
    const urls = await fetchWikidataOfficialUrls(entity.id);
    return urls.map(url => ({
        label: `${entity.label} official`,
        url,
        discoverySignal: 'wikidata_official_website',
        officialConfidence: 'high'
    }));
}

async function fetchWikidataOfficialUrls(entityId) {
    const id = String(entityId || '').trim();
    if (!/^Q\d+$/.test(id)) return [];
    const url = new URL(WIKIDATA_SEARCH_URL);
    url.searchParams.set('action', 'wbgetentities');
    url.searchParams.set('ids', id);
    url.searchParams.set('props', 'claims');
    url.searchParams.set('format', 'json');
    const response = await fetchWithTimeout(url.toString(), {
        headers: {
            Accept: 'application/json',
            'User-Agent': 'UnifyAssistant/2.0 (https://github.com/unify; contact@unify.ai)'
        }
    }, PUBLIC_SOURCE_TIMEOUT_MS);
    if (!response.ok) return [];
    const data = await response.json();
    const claims = data?.entities?.[id]?.claims?.P856;
    if (!Array.isArray(claims)) return [];
    return Array.from(new Set(claims
        .map(claim => normalizeCandidateUrl(claim?.mainsnak?.datavalue?.value))
        .filter(urlValue => urlValue && isOfficialGovernmentUrl(urlValue))));
}

function normalizeCandidateUrl(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    try {
        const parsed = new URL(raw);
        if (!['http:', 'https:'].includes(parsed.protocol)) return '';
        parsed.hash = '';
        return parsed.toString();
    } catch (_) {
        return '';
    }
}

function isOfficialGovernmentUrl(url) {
    const domain = getDomainFromUrl(url);
    if (!domain) return false;
    if (isTrustedLiveSource(domain) || OFFICIAL_INTERNATIONAL_ORG_PATTERNS.some(p => p.test(domain))) {
        return true;
    }
    return OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS.some(pattern => pattern.test(domain));
}

function inferOfficialConfidence(url, item = {}) {
    const domain = getDomainFromUrl(url);
    if (!domain) return 'low';
    if (item?.discoverySignal === 'wikidata_official_website') return 'high';
    if (/(\.gov$|\.gov\.[a-z]{2}$|^gov\.|\.go\.[a-z]{2}$|gc\.ca$|europa\.eu$|un\.org$)/i.test(domain)) return 'medium';
    return 'low';
}

function extractOfficialCurrentRoleEvidence(text, query, sourceUrl = '') {
    const intent = parseGovernmentRoleQuery(query);
    if (!intent) return null;
    const role = intent.role;
    const jurisdiction = intent.jurisdiction;
    const clean = String(text || '')
        .replace(/\s+/g, ' ')
        .replace(/\s+([,.;:!?])/g, '$1')
        .trim();
    if (!clean) return null;
    const sentences = clean.match(/[^.!?]+[.!?]?/g) || [clean];
    const stalePattern = /\b(?:former|previous|ex-|served\s+until|was\s+the|had\s+been|from\s+\d{4}\s+(?:to|through|-)\s+\d{4}|history|list\s+of|election)\b/i;
    const holderPatterns = [
        new RegExp(`\\b(?:current\\s+|present\\s+|incumbent\\s+)?${escapeRegex(role)}\\s+(?:of|for|in)\\s+${escapeRegex(jurisdiction)}\\s+(?:is|:|-)\\s+([A-Z][A-Za-z.'’\\-]+(?:\\s+[A-Z][A-Za-z.'’\\-]+){0,5})`, 'i'),
        new RegExp(`\\b([A-Z][A-Za-z.'’\\-]+(?:\\s+[A-Z][A-Za-z.'’\\-]+){0,5})\\s+(?:is|serves\\s+as|has\\s+been\\s+appointed\\s+as)\\s+(?:the\\s+)?(?:current\\s+|present\\s+|incumbent\\s+)?${escapeRegex(role)}\\s+(?:of|for|in)\\s+${escapeRegex(jurisdiction)}`, 'i'),
        new RegExp(`\\b(?:hon'?ble\\s+|honorable\\s+)?(?:shri\\s+|smt\\.?\\s+|mr\\.?\\s+|ms\\.?\\s+|dr\\.?\\s+)?([A-Z][A-Za-z.'’\\-]+(?:\\s+[A-Z][A-Za-z.'’\\-]+){0,5})\\s*,?\\s+(?:${escapeRegex(role)})\\b`, 'i')
    ];
    for (const sentence of sentences.slice(0, 80)) {
        const candidate = sentence.trim();
        if (!candidate || stalePattern.test(candidate)) continue;
        if (!new RegExp(escapeRegex(role), 'i').test(candidate)) continue;
        if (!new RegExp(escapeRegex(jurisdiction), 'i').test(`${candidate} ${sourceUrl}`) && !/\bcurrent|present|incumbent|official\b/i.test(candidate)) continue;
        for (const pattern of holderPatterns) {
            const match = candidate.match(pattern);
            const holderName = cleanHolderName(match?.[1] || '');
            if (holderName) {
                return {
                    holderName,
                    role,
                    jurisdiction,
                    claim: candidate.slice(0, 320)
                };
            }
        }
    }
    return null;
}

function cleanHolderName(value, jurisdiction = '', role = '') {
    let text = String(value || '')
        .replace(/^.*?\b(?:by|with|for|as|named|called|known as|titled)\s+/i, '')
        .replace(/\b(?:the|current|present|incumbent|hon'?ble|honorable|shri|smt|mr|ms|mrs|dr|prof|sir|lord|lady)\b\.?/gi, ' ')
        .replace(/[,;:].*$/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!text || text.length < 2 || text.length > 60) return '';
    if (jurisdiction && text.toLowerCase().includes(jurisdiction.toLowerCase())) return '';
    if (role && text.toLowerCase().includes(role.toLowerCase())) return '';
    const nameTokens = text.split(/\s+/).filter(t => /^[A-Z][a-zA-Z.'-]*$/.test(t));
    if (nameTokens.length < 2 || nameTokens.length > 5) return '';
    if (jurisdiction && nameTokens.some(t => jurisdiction.toLowerCase().includes(t.toLowerCase()))) return '';
    if (role && nameTokens.some(t => role.toLowerCase().includes(t.toLowerCase()))) return '';
    return nameTokens.join(' ');
}

// Returns true if domain matches an international treaty organization pattern (.int TLD).
export function isInternationalOrgDomain(domain) {
    if (!domain) return false;
    const d = String(domain).toLowerCase().replace(/^www\./, '');
    return OFFICIAL_INTERNATIONAL_ORG_PATTERNS.some(pat => pat.test(d));
}

// Returns true if domain matches any country's official government pattern.
export function isGovernmentDomain(domain) {
    if (!domain) return false;
    const d = String(domain).toLowerCase().replace(/^www\./, '');
    return OFFICIAL_GOVERNMENT_DOMAIN_PATTERNS.some(pat => pat.test(d));
}

// Returns true if domain is an academic/research institution worldwide.
export function isAcademicDomain(domain) {
    if (!domain) return false;
    const d = String(domain).toLowerCase().replace(/^www\./, '');
    return OFFICIAL_ACADEMIC_DOMAIN_PATTERNS.some(pat => pat.test(d));
}

// Extracts core brand/entity/subject keywords from query to identify canonical primary sources
function extractQueryEntityStems(query) {
    if (!query) return [];
    const distilled = distillSearchQuery(query);
    const cleaned = cleanSubQueryClause(distilled);
    const words = String(cleaned)
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 3 && !/^(?:what|whats|how|when|where|who|why|which|can|could|would|should|does|did|will|are|was|were|been|being|have|has|had|the|for|from|with|about|into|onto|than|then|that|this|these|those|official|policy|guide|requirements|documentation|docs|manual|notes|version|review|reviews)$/.test(w));
    return words;
}

// Extracts clean domain stem (e.g., store.steampowered.com -> steampowered, docs.python.org -> python)
function extractDomainStem(domain) {
    if (!domain) return '';
    const d = String(domain).toLowerCase().replace(/^www\./, '').replace(/^(?:docs|store|support|help|api|developer|m|shop|app|mail|news|en|legal|account|billing|portal|partners?)\./, '');
    const parts = d.split('.');
    return parts[0] || '';
}

// Returns true if the search result domain is the direct primary/canonical home of the queried entity.
// Tier 0 authority: if user asks about "Steam refund", "Harvard admission", "Sony camera", or "Ryanair flights",
// steampowered.com, harvard.edu, sony.com, and ryanair.com receive top authority universally.
export function isDirectPrimarySource(query, domain, title = '', route = null) {
    if (!query || !domain) return false;
    if (!matchesProtectedEntities(query, title, domain, route ? { route } : undefined)) return false;
    const stems = extractQueryEntityStems(query);
    if (!stems.length) return false;
    const dStem = extractDomainStem(domain);
    if (!dStem || dStem.length < 3) return false;

    // Disqualify known third-party blog, guide, aggregator, forum, or fan domains from being mistaken as primary
    if (/(?:navigator|guide|insider|central|rumor|fan|club|blog|review|tips|daily|times|radar|geek|digest|arena|forum|portal|advisor|finder|hound|pulse|watch)/i.test(dStem)
        && !/^(?:steamcommunity)$/i.test(dStem)) {
        return false;
    }

    // Direct domain stem match against entity keywords
    let stemMatched = false;
    for (const stem of stems) {
        if (dStem === stem) { stemMatched = true; break; }
        if (dStem === `${stem}official` || dStem === `${stem}app` || dStem === `get${stem}`) { stemMatched = true; break; }
        if ((dStem.startsWith(stem) || stem.startsWith(dStem)) && Math.min(stem.length, dStem.length) >= 4) {
            stemMatched = true; break;
        }
    }

    // Compound stem match (e.g. "epic games" in query -> "epicgames.com", "stack overflow" -> "stackoverflow.com")
    if (!stemMatched) {
        for (let i = 0; i < stems.length - 1; i++) {
            if (`${stems[i]}${stems[i + 1]}` === dStem) { stemMatched = true; break; }
            if (i < stems.length - 2 && `${stems[i]}${stems[i + 1]}${stems[i + 2]}` === dStem) { stemMatched = true; break; }
        }
    }

    // Title matches official canonical presence
    if (!stemMatched) {
        const t = String(title || '').toLowerCase();
        if (/\b(?:official\s+(?:site|website|page|portal|home)|welcome\s+to\s+the\s+official)\b/i.test(t)) {
            for (const stem of stems) {
                if (t.includes(stem)) { stemMatched = true; break; }
            }
        }
    }

    if (!stemMatched) return false;

    // RELEVANCE INVARIANT: A domain can NEVER be a direct primary source if the snippet/title
    // has ZERO topical relevance to the substantive query keywords.
    const nonStemStems = stems.filter(s => s !== dStem && !dStem.includes(s));
    if (title && nonStemStems.length >= 2) {
        const tLower = `${domain} ${title}`.toLowerCase();
        const hasTopicalOverlap = nonStemStems.some(s => tLower.includes(s));
        if (!hasTopicalOverlap) {
            return false;
        }
    }

    return true;
}

// Identifies low-quality clickbait, content mills, and scraper blogs
export function isLowQualityOrScraperDomain(domain, _title = '') {
    if (!domain) return false;
    const d = String(domain).toLowerCase().replace(/^www\./, '');
    if (/(?:^|\.)(?:pinterest|quora|answers|ehow|wikihow|ezinearticles|hubpages)\.(?:com|[a-z]{2,3})$/i.test(d)) return true;
    if (/(?:^|\.)(?:softonic|cnet|download\.com|filehippo|tucows)\.(?:com|[a-z]{2,3})$/i.test(d)) return true;
    if (/(?:^|\.)(?:apkpure|apkmirror|uptodown)\.(?:com|[a-z]{2,3})$/i.test(d)) return true;
    return false;
}

// Infers the authoritative topic category from a free-text query.
// Uses keyword patterns covering all 26 fields of knowledge — no imports needed.
export function detectQueryTopic(query) {
    const q = String(query || '').toLowerCase();
    // Geopolitics, conflict, diplomacy & international sovereignty
    if (/\b(?:war|conflict|ceasefire|invasion|sanctions|treaty|geopolit|hostilities|diplomatic|sovereignty|nato|un\s+security|peacekeeping|territorial)\b/.test(q)) return 'conflicts_geopolitics';
    // Law, courts, human rights & constitutional justice
    if (/\b(?:law|statute|court|tribunal|human\s+rights|jurisdiction|extradition|prosecution|judiciary|legal\s+case|constitution|bill\s+of\s+rights|unhrc|amnesty|verdict|ruling)\b/.test(q)) return 'law_human_rights';
    // Civil governance, elections & official administration
    if (/\b(?:president|prime\s+minister|minister|parliament|election|cabinet|mayor|governor|government|administration|referendum|policy|legislation|senate|congress|assembly)\b/.test(q)) return 'government';
    // Health, disease, medicine & clinical science
    if (/\b(?:health|disease|virus|pandemic|vaccine|hospital|medicine|medical|cancer|malaria|hiv|aids|who\s+|outbreak|epidemic|pathogen|clinical|pharmaceutic)\b/.test(q)) return 'health_medicine';
    // Academic Preprints, Peer-Reviewed Papers & Biomedical Databases
    if (/\b(?:arxiv|pubmed|peer\s+review|clinical\s+trial|meta-analysis|systematic\s+review|doi:|biorxiv|medrxiv|scientific\s+paper|scholarly\s+article|preprint)\b/.test(q)) return 'academic_preprints_research';
    // Economics, trade, fiscal policy & central banking
    if (/\b(?:economy|gdp|inflation|trade|tariff|export|import|central\s+bank|monetary|fiscal|recession|unemployment|currency|exchange\s+rate|imf|world\s+bank|wto)\b/.test(q)) return 'economics_finance';
    // Retail Markets, Public Company Filings, Equities & Trading
    if (/\b(?:stocks?|shares?|nasdaq|dow\s+jones|s&p\s*500|equities|earnings\s+report|sec\s+filing|10-k|quarterly\s+revenue|dividend|market\s+cap|etf|tradingview)\b/.test(q)) return 'finance_markets';
    // Climate, environment, energy & conservation
    if (/\b(?:climate|carbon|emission|greenhouse|fossil|renewable|solar|wind|energy\s+transition|net\s+zero|cop\d|deforestation|biodiversity|ecosystem|pollution)\b/.test(q)) return 'environment_climate';
    // Agriculture, food systems & nutrition
    if (/\b(?:agriculture|crop|harvest|fao|food\s+security|famine|livestock|fisheries|aquaculture|soil|agronomy|fertilizer|irrigation|food\s+safety)\b/.test(q)) return 'agriculture_food';
    // Science, astronomy, space exploration & physics
    if (/\b(?:nasa|spacex|rocket|satellite|astronomy|telescope|orbit|spacecraft|iss|moon|mars|planet|esa|isro|jaxa|launch|cern|particle\s+physics|quantum)\b/.test(q)) return 'space_science';
    // Transportation, aviation & maritime safety
    if (/\b(?:aviation|airline|icao|flight\s+safety|maritime|imo|shipping|cargo|vessel|freight|transit|railway|seaport|air\s+traffic|navigation)\b/.test(q)) return 'transport_aviation_maritime';
    // Automotive, Electric Vehicles, Crash Ratings & Vehicle Specs
    if (/\b(?:cars?|electric\s+vehicles?|evs?|hybrids?|crash\s+test|euroncap|iihs|horsepower|torque|mpg|wltp|epa\s+range|automotive|sedan|suv|engine|transmission)\b/.test(q)) return 'automotive_mobility';
    // Consumer Electronics, Benchmarks, Hardware Reviews & Teardowns
    if (/\b(?:smartphones?|phone\s+specs|display\s+specs|screen\s+refresh|oled|amoled|geekbench|antutu|teardown|ifixit|gpu\s+benchmark|cpu\s+benchmark|motherboard|camera\s+sensor)\b/.test(q)) return 'consumer_tech_hardware';
    // Labor, employment & workplace protection
    if (/\b(?:labor|labour|ilo|workplace|employment|minimum\s+wage|trade\s+union|worker\s+rights|occupational\s+safety|child\s+labor|forced\s+labor)\b/.test(q)) return 'labor_employment';
    // Intellectual property, patents & standards
    if (/\b(?:patent|trademark|copyright|wipo|intellectual\s+property|infringement|epo|uspto|prior\s+art|licensing)\b/.test(q)) return 'ip_patents';
    // Travel, Tourism, Visa Requirements & Entry Rules
    if (/\b(?:visa\s+requirements?|passports?|entry\s+permit|visa\s+free|tourism|tourist|travel\s+advisory|attractions?|hotels?|itinerary|places\s+to\s+visit)\b/.test(q)) return 'travel_tourism_visas';
    // Reference, Dictionaries, Language & Philosophy
    if (/\b(?:definition\s+of|meaning\s+of|etymology|pronunciation|synonyms?|antonyms?|philosophy|epistemology|metaphysics|ethics|dictionary|encyclopedia)\b/.test(q)) return 'reference_philosophy_language';
    // Meteorology, Climatological Data & Weather Forecasters
    if (/\b(?:weather\s+forecast|meteorolog|barometric|radar|satellite\s+loop|hurricane\s+track|typhoon\s+track|monsoon|el\s+nino|la\s+nina|wmo|ecmwf)\b/.test(q)) return 'meteorology_atmosphere';
    // Education, culture, heritage, history & archives
    if (/\b(?:unesco|heritage|monuments?|museums?|archaeol|civilization|historical\s+archive|literary|tradition|indigenous|culture|folklore|ancient\s+history)\b/.test(q)) return 'education_culture';
    // Disasters, humanitarian crises & emergency relief
    if (/\b(?:earthquake|wildfire|flood|cyclone|hurricane|typhoon|tsunami|volcano|disaster|famine|refugee|humanitarian|displaced)\b/.test(q)) return 'disasters';
    // Entertainment, Cinema, Television, Music Charts & Gaming
    if (/\b(?:movies?|films?|trailers?|box\s+office|rotten\s+tomatoes|imdb|tv\s+series|season\s+\d|episodes?|cast|actor|actress|video\s+games?|steam|playstation|xbox|nintendo|gameplay|release\s+date\s+game)\b/.test(q)) return 'entertainment_gaming';
    // Computing, hardware, semiconductors, AI & internet architecture
    if (/\b(?:hardware|processor|semiconductor|ai\s+model|llm|machine\s+learning|open\s+source|chip|internet\s+governance|broadband|5g|cybersecurity|data\s+privacy|ietf|rfc|protocols?|standards?|w3c|ieee|specifications?)\b/.test(q)) return 'technology';
    // Technical software releases, changelogs & developer documentation
    if (/\b(?:release\s+notes|changelog|api\s+docs?|documentation|version\s+changes?|what(?:'s|\s+is)\s+new|official\s+docs?)\b/.test(q)) return 'technical_documentation';
    // Athletics, tournaments, fixtures & championships
    if (/\b(?:score|match|fixture|standings|tournament|championship|league|cricket|football|soccer|tennis|olympics|world\s+cup)\b/.test(q)) return 'sports';
    // Cryptocurrencies, tokens & decentralized finance
    if (/\b(?:crypto|bitcoin|ethereum|blockchain|tokens?|defi|nft|stablecoins?)\b/.test(q)) return 'crypto';
    // General breaking headlines & journalistic reporting
    if (/\b(?:news|headlines?|breaking|latest\s+update|current\s+events?|press\s+release|bulletin)\b/.test(q)) return 'news';
    return null;
}

// Returns a scoring bonus when a result's domain is structurally authoritative
// for the detected topic of the query. Works for ANY country — no named
// national publications involved.
export function getTopicAuthorityBonus(domain, query, route = null) {
    if (!domain || !query) return 0;
    // Topic from route fields under a router decision; keyword topic
    // detection is router-down fallback only.
    const topic = route?.source === 'llm_router'
        ? ({ weather: 'meteorology_atmosphere', finance: 'crypto', sports: 'sports', disasters: 'disasters',
            technology: 'technology', history: 'education_culture', places: 'travel_tourism_visas',
            vehicles: 'automotive_mobility', medical: 'disasters', science: 'technology' }[route.verticalHint]
            || (route.requiredTools?.includes('context7_docs') ? 'technical_documentation' : null))
        : detectQueryTopic(query);
    if (!topic) return 0;
    const entry = TOPIC_AUTHORITY_REGISTRY[topic];
    if (!entry) return 0;
    const d = String(domain).toLowerCase().replace(/^www\./, '');
    // Check named intergovernmental hosts first
    if (entry.hosts && entry.hosts.some(h => d === h || d.endsWith(`.${h}`))) {
        return entry.bonus;
    }
    // Check structural domain patterns
    if (entry.patterns && entry.patterns.some(patternArray =>
        Array.isArray(patternArray) && patternArray.some(pat => pat.test(d))
    )) {
        return Math.round(entry.bonus * 0.8); // Slightly lower for pattern match vs named org
    }
    return 0;
}

export function rankSources(query, results, options = {}) {
    const list = Array.isArray(results) ? results : [];
    if (!list.length) return list;
    const terms = tokenize(query);
    const routerRoute = (options.route || options.precomputedRoute)?.source === 'llm_router'
        ? (options.route || options.precomputedRoute) : null;
    const roleIntent = routerRoute ? routerRoleIntent(routerRoute) : parseGovernmentRoleQuery(query);

    // Run multi-source corroboration annotation for breaking/live queries.
    // Mutates each result in-place to add corroborationScore, corroborationSources,
    // corroborationCluster, and syndicatedContent fields.  Skips for stable queries.
    if (shouldCorroborate(query, routerRoute)) {
        annotateCorroboration(list, query);
    } else {
        // Ensure fields exist even when corroboration is skipped
        for (const item of list) {
            if (item.corroborationScore === undefined) {
                item.corroborationScore = 0;
                item.corroborationSources = 1;
                item.corroborationCluster = -1;
                item.syndicatedContent = false;
            }
        }
    }

    const now = Date.now();
    const routeTemporal = temporalPlanFromRoute(routerRoute);
    const dateIntent = routerRoute ? null : extractQueryDateIntent(query);
    const isHistorical = routerRoute
        ? routeTemporal.freshness === 'historical'
        : Boolean(
            (dateIntent && dateIntent.type === 'target_year' && dateIntent.targetYear && dateIntent.targetYear < new Date(now).getUTCFullYear()) ||
            /\b(?:history\s+of|origin\s+of|founded\s+in|invented\s+by|built\s+in|born\s+in|died\s+in|ancient|historical(?:ly)?|back\s+in\s+\d{4})\b/i.test(query)
        );

    const isChronological = Boolean(
        options.forceChronological === true ||
        (!isHistorical && (routerRoute
            ? routeTemporal.isTimeSensitive
            : (
                (dateIntent && (dateIntent.type === 'immediate' || dateIntent.type === 'recent_week' || dateIntent.type === 'current' || dateIntent.type === 'target_month')) ||
                /\b(?:today|tonight|yesterday|yesterday's|today's|latest|current|recently|recent|breaking|newest|what('?s|\s+is)\s+new|updates?|hours?\s+ago|days?\s+ago|past\s+24\s+hours?|past\s+48\s+hours?|this\s+week|past\s+week|last\s+week|this\s+month|past\s+month|this\s+year|news|rate\s+cut|inflation|stocks?|markets?|ceasefire|war|election)\b/i.test(query)
            )))
    );

    const scored = list.map(item => {
        let score = scoreSearchResult(item, terms, query, routerRoute);
        const publishedMs = publishedDocumentTime(item, now) || 0; // freshness: published dates only (P1-05)
        if (!isHistorical && !publishedMs && item.dateMs && now - item.dateMs > 365 * 86400000
            && item?.sourceType !== 'encyclopedia' && item?.sourceType !== 'structured_reference') {
            score -= 22; // old inferred/event date: staleness evidence, never a freshness boost
        }
        if (!isHistorical && publishedMs > 0) {
            const ageDays = Math.max(0, (now - publishedMs) / 86400000);
            if (isChronological) {
                if (ageDays <= 90) score += 14;
                else if (ageDays > 365) score -= 22;
            } else if (ageDays > 540 && item?.sourceType !== 'encyclopedia' && item?.sourceType !== 'structured_reference') {
                score -= 10;
            }
        }
        // Write score back so downstream comparators (hybridRerank, post-rerank sort) can read item.score
        item.score = score;
        return { item, score, publishedMs };
    });

    if (isChronological) {
        if (dateIntent && dateIntent.type === 'target_month' && dateIntent.targetMonth !== undefined) {
            scored.sort((a, b) => {
                const moA = a.publishedMs ? new Date(a.publishedMs).getUTCMonth() : null;
                const moB = b.publishedMs ? new Date(b.publishedMs).getUTCMonth() : null;
                if (moA != null && moB != null) {
                    const diffA = Math.abs(moA - dateIntent.targetMonth);
                    const diffB = Math.abs(moB - dateIntent.targetMonth);
                    if (diffA !== diffB) return diffA - diffB;
                    return b.score - a.score;
                }
                if (moA != null && moB == null) return -1;
                if (moA == null && moB != null) return 1;
                return b.score - a.score;
            });
        } else {
            // Strict Chronological Ordering: newest published date first at #1 descending
            const NINETY_DAYS_MS = 90 * 24 * 3600 * 1000;
            scored.sort((a, b) => {
                if (roleIntent && (a.item?.evidenceLevel === 'structured_claim' || b.item?.evidenceLevel === 'structured_claim')) {
                    const aIsClaim = a.item?.evidenceLevel === 'structured_claim' ? 1 : 0;
                    const bIsClaim = b.item?.evidenceLevel === 'structured_claim' ? 1 : 0;
                    if (aIsClaim !== bIsClaim) return bIsClaim - aIsClaim;
                }
                const timeA = a.publishedMs || 0;
                const timeB = b.publishedMs || 0;
                if (timeA && timeB) {
                    const ONE_YEAR_MS = 365 * 24 * 3600 * 1000;
                    const ageA = Math.max(0, now - timeA);
                    const ageB = Math.max(0, now - timeB);
                    if ((ageA < NINETY_DAYS_MS && ageB > ONE_YEAR_MS) || (ageB < NINETY_DAYS_MS && ageA > ONE_YEAR_MS)) {
                        return timeB - timeA;
                    }
                    const scoreDiff = Math.abs(a.score - b.score);
                    if (scoreDiff >= 18 || (a.score > 0 && b.score > 0 && (a.score >= b.score * 1.6 || b.score >= a.score * 1.6))) {
                        return b.score - a.score;
                    }
                    if (timeA !== timeB) return timeB - timeA;
                    return b.score - a.score;
                }
                if (timeA && !timeB) {
                    if (b.score >= a.score + 10 || (b.score > 0 && a.score > 0 && b.score >= a.score * 1.3)) return b.score - a.score;
                    const isRecentA = (now - timeA) < NINETY_DAYS_MS;
                    if (isRecentA) return -1;
                    return b.score - a.score;
                }
                if (!timeA && timeB) {
                    if (a.score >= b.score + 10 || (a.score > 0 && b.score > 0 && a.score >= b.score * 1.3)) return b.score - a.score;
                    const isRecentB = (now - timeB) < NINETY_DAYS_MS;
                    if (isRecentB) return 1;
                    return b.score - a.score;
                }
                return b.score - a.score;
            });
        }
    } else {
        scored.sort((a, b) => b.score - a.score);
    }

    return scored.map(s => s.item);
}

export function scoreSearchResult(item, terms, query = '', route = null) {
    const title = String(item?.title || '').toLowerCase();
    const description = String(item?.description || '').toLowerCase();
    const domain = String(item?.domain || '').toLowerCase();
    let score = 0;
    const isStructuredPublicApi = ['free_weather', 'free_crypto_price', 'free_fx', 'financial_market', 'free_disaster_event', 'free_sports_reference'].includes(item?.sourceType)
        || (Array.isArray(item?.qualitySignals) && item.qualitySignals.includes('free_public_api'));
    if (isStructuredPublicApi) score += 95;
    else if (item?.evidenceLevel === 'structured_claim') score += 45;
    if (item?.sourceType === 'official_source') score += 30;
    if (item?.sourceType === 'live_web') score += 20;
    if (item?.trusted) score += 12;
    if (item?.sourceType === 'trusted_news') score += 8;
    if (item?.sourceType === 'encyclopedia') score += 4;
    if (item?.sourceType === 'structured_reference') score += 3;
    if (item?.sourceType === 'community_discussion') score -= 6;
    if (item?.sourceType === 'reference_lookup') score -= 12;
    if (item?.sourceType === 'archive_lookup') score -= 16;
    const effectiveSnippet = String(item?.snippet || item?.description || '').trim();
    const hasSubstantiveSnippet = Boolean(effectiveSnippet && effectiveSnippet !== item.title && (effectiveSnippet.length >= 60 || isStructuredPublicApi));
    const hasSubstantiveFull = Boolean(item?.fullArticleText && item.fullArticleText.length >= 80);
    if (hasSubstantiveFull) score += 20;
    else if (hasSubstantiveSnippet) score += 10;
    else score -= 35;
    if (item?.url && item.url.includes('news.google.com/rss/articles/') && !hasSubstantiveFull) score -= (hasSubstantiveSnippet ? 15 : 40);

    // Tier 0: Direct Primary Source Engine.
    // If the search result domain belongs directly to the subject/brand/entity being asked about,
    // grant highest canonical primary authority (+45).
    const isPrimary = domain && query && isDirectPrimarySource(query, domain, title);
    if (isPrimary) {
        score += 45;
        item.authorityTier = 0;
        if (!item.qualitySignals) item.qualitySignals = [];
        if (!item.qualitySignals.includes('direct_primary_source')) {
            item.qualitySignals.push('direct_primary_source');
        }
        // Subdomain booster for first-party documentation/help/support
        if (/^(?:docs|help|support|developer|api)\./i.test(domain)) {
            score += 20;
        }
    }

    // ── Domain Trust Tier (T0–T4) ─────────────────────────────────────────────
    // Unified structural authority evaluation via the domain trust registry.
    // Replaces the legacy per-function checks (isGovernmentDomain, isAcademicDomain,
    // isLowQualityOrScraperDomain) with a single, testable, globally-consistent call.
    //
    // Note: Direct-Primary-Source (T0) is handled above by isDirectPrimarySource().
    // The registry handles T1 (gov/IGO), T2 (academic/wire), T3 (general), T4 (farm).
    if (domain && !isPrimary) {
        const trustMeta = classifyDomainTrustTier(normaliseDomain(domain), String(item?.url || ''));
        score += trustMeta.delta;
        if (item.authorityTier === undefined) item.authorityTier = trustMeta.tier;
        if (trustMeta.signals?.length) {
            if (!item.qualitySignals) item.qualitySignals = [];
            for (const sig of trustMeta.signals) {
                if (!item.qualitySignals.includes(sig)) item.qualitySignals.push(sig);
            }
        }
    }

    // Backward-compatibility: also run topic-authority bonus from TOPIC_AUTHORITY_REGISTRY.
    // This covers specialised IGO/topic-domain signals (WHO for health, WTO for trade…)
    // that are outside the tier system's scope.
    const topicBonus = getTopicAuthorityBonus(domain, query, route);
    if (topicBonus > 0) {
        score += topicBonus;
        if (item.authorityTier === undefined) item.authorityTier = 2;
    }

    // ── Multi-Source Corroboration Delta ─────────────────────────────────────
    // Applied when rankSources has already annotated corroborationScore.
    score += corroborationScoreDelta(item);

    for (const term of terms) {
        if (title.includes(term)) score += 5;
        if (domain.includes(term)) score += 4;
        if (description.includes(term)) score += 2;
    }

    // P1-05: tag the date origin; an inferred/event date may be displayed
    // labelled but never fills publishedMs or drives freshness scoring.
    annotateDateOrigin(item);
    const docDateMs = item.dateMs || parseDocumentDate(item);
    if (docDateMs && !item.date) {
        item.date = formatDocumentDate(docDateMs);
    }
    const publishedMs = publishedDocumentTime(item);

    if (query) {
        const queryDateIntent = extractQueryDateIntent(query);
        const staleInferredMs = !publishedMs && docDateMs && Date.now() - docDateMs > 180 * 86400000 ? docDateMs : null;
        const tempScore = computeTemporalScore(
            queryDateIntent.type === 'target_year' ? docDateMs : (publishedMs || staleInferredMs), queryDateIntent);
        item.temporalScore = tempScore;

        if (queryDateIntent.type === 'immediate') {
            score += Math.round((tempScore - 0.5) * 140);
        } else if (queryDateIntent.type === 'recent_week') {
            score += Math.round((tempScore - 0.5) * 90);
        } else if (queryDateIntent.type === 'current') {
            score += Math.round((tempScore - 0.5) * 60);
        } else if (queryDateIntent.type === 'target_year') {
            score += Math.round((tempScore - 0.5) * 80);
        } else {
            if (item?.date) score += 2;
        }

        const roleIntent = parseGovernmentRoleQuery(query);
        if (roleIntent && roleIntent.role && roleIntent.jurisdiction && isLeadershipOrRoleTerm(roleIntent.role)) {
            const fullText = `${title} ${description}`.toLowerCase();
            const hasRole = fullText.includes(roleIntent.role.toLowerCase()) || (roleIntent.roleText && fullText.includes(roleIntent.roleText.toLowerCase()));
            const hasSubject = fullText.includes(roleIntent.jurisdiction.toLowerCase());
            if (hasRole && hasSubject) {
                score += 40;
            }
        }
        const isTechDoc = isTechnicalDocumentationQuery(query);
        const isVersionOrRecencyQuery = isTechDoc
            || /\b(latest|current|newest|recent|stable)\s+(?:release|version|update|build|edition)\b/i.test(query)
            || /\b(?:what changed in|what is new in|new features in|changelog of|release notes for)\b/i.test(query);
        if (isVersionOrRecencyQuery) {
            const urlStr = String(item?.url || '').toLowerCase();
            const isDocOrRelease = /\b(release|documentation|changelog|what's new|whats new|whatsnew|notes|downloads?)\b/i.test(`${title} ${urlStr} ${description}`);
            const isOfficialDocDomain = /\b(?:github\.com)\b/i.test(domain)
                || domain.startsWith('docs.')
                || domain.startsWith('developer.')
                || domain.startsWith('api.')
                || item?.sourceType === 'official_source'
                || isDirectPrimarySource(query, domain, title);
            if (isOfficialDocDomain && isDocOrRelease) {
                score += 65;
            } else if (isOfficialDocDomain) {
                score += 40;
            } else if (isDocOrRelease) {
                score += 20;
            }
            if (isTechDoc && /\b(?:news\.google\.com|yahoo\.com|msn\.com)\b/i.test(domain)) {
                score -= 30;
            }
        }
        const dateIntent = roleIntent?.dateIntent || parseStructuredDateWindow(query);
        if (dateIntent?.hasDate) {
            if (roleClaimOverlapsWindow(item, dateIntent)) {
                score += 50;
            } else if (item?.startDate || item?.endDate) {
                score -= 40;
            }
        } else if (isCurrentStateQuery(query)) {
            const temporalStatus = validateClaimTemporalStatus(item);
            if (temporalStatus === 'current') {
                score += 50;
            } else if (temporalStatus === 'historical') {
                score -= 40;
            } else if (temporalStatus === 'future') {
                score -= 30;
            }
        }

        // Soft penalty for speculative, unconfirmed, or rumor claims
        const fullSnippet = `${title} ${description}`;
        if (isSpeculativeOrUnconfirmedClaim(fullSnippet)) {
            score -= 15;
            if (!item.qualitySignals) item.qualitySignals = [];
            if (!item.qualitySignals.includes('speculative_claim')) {
                item.qualitySignals.push('speculative_claim');
            }
        }
    } else {
        if (item?.date) score += 2;
    }

    return score;
}

function buildSearchWarnings(results, existing = []) {
    const warnings = [...existing];
    if (!Array.isArray(results) || !results.length) {
        warnings.push('No public-source results were found. This is not full-web coverage.');
    } else if (!results.some(isAnswerEvidenceResult)) {
        warnings.push('Only lookup or discussion links were found; no answer-bearing public source was available.');
    } else if (results.length < 3) {
        warnings.push('Limited public-source coverage; results may be incomplete.');
    }
    if (!results.some(item => item.sourceType === 'official_source' || item.trusted)) {
        warnings.push('No trusted or official source was found in the public-source result set.');
    }
    return Array.from(new Set(warnings.filter(Boolean)));
}

function isAnswerEvidenceResult(item) {
    return isValidCitationSource(item, item?.query || '');
}

export function isValidCitationSource(source, query = '', options = {}) {
    const item = source || {};
    const route = options?.route || null;
    const title = String(item.title || '').trim();
    const url = String(item.url || '').trim();
    const description = String(item.description || '').trim();
    const sourceType = String(item.sourceType || '').trim();
    const domain = String(item.domain || getDomainFromUrl(url)).toLowerCase();
    const combined = `${title} ${description} ${url}`.toLowerCase();
    const fullContent = `${title} ${description} ${item.fullArticleText || ''} ${item.text || ''} ${url}`.toLowerCase();
    if (query && !matchesProtectedEntities(query, fullContent, domain, route ? { route } : undefined)) return false;
    if (!title || !url) return false;
    if (!sourceType || LOOKUP_ONLY_SOURCE_TYPES.has(sourceType)) return false;
    // Structured claims (e.g., Wikidata role lookups) always pass — check before description filter
    if (item.evidenceLevel === 'structured_claim') return true;
    if (!description || description.length < 20) return false;
    if (/search:|webcache|cache\.google|\/search(?:[/?#]|$)|[?&]q=/.test(combined)) return false;
    if (/archive\.(today|ph|is)|webcache/i.test(domain)) return false;

    // Authority cannot override topical relevance.
    if (domain && isDirectPrimarySource(query, domain, title, route) && assessSourceRelevance(query, item).relevant) return true;

    if (query) {
        const isLeadership = isLeadershipOrRoleTerm(query);
        const isExplicitElection = /\b(?:election|polls?|voting)\b/i.test(query);
        if (isLeadership) {
            if (!isExplicitElection && /\b(?:upcoming|next|future)\s+(?:elections?|polls?)\b/i.test(fullContent)) {
                return false;
            }
            if (isSpeculativeOrUnconfirmedClaim(fullContent)) {
                return false;
            }
        }
    }

    if (sourceType === 'official_source' && !item.pageFetched) return false;
    if (sourceType === 'official_source') return Boolean(item.exactShortcutMatch) || isRelatedToQuery(query, item, route);
    if (/^(live_web|web_search|encyclopedia|structured_reference|trusted_news|public_news|cached_latest|free_|exa_)/.test(sourceType)) {
        return isRelatedToQuery(query, item, route);
    }
    return false;
}

function hasCrawl4AiConfig() {
    return process.env.CRAWL4AI_PUBLIC_EGRESS_VERIFIED === 'true' && Boolean(String(process.env.CRAWL4AI_URL || process.env.CRAWL4AI_ENDPOINT || '').trim());
}

function routeEntityNames(route) {
    if (!Array.isArray(route?.entities)) return [];
    return [...new Set(route.entities
        .map(e => (typeof e === 'string' ? e : e?.name))
        .map(v => String(v || '').trim())
        .filter(v => v.length >= 2))];
}

function isRelatedToQuery(query, item, route = null) {
    const discovery = parseDiscoveryFactQuery(query);
    if (discovery) return isDiscoveryAnswerSource(discovery, item);
    if (/^free_/i.test(String(item?.sourceType || ''))) return true;
    const domain = String(item?.domain || getDomainFromUrl(item?.url)).toLowerCase();
    if (domain && isDirectPrimarySource(query, domain, item?.title, route)) return true;

    const terms = tokenize(query).filter(term => term.length >= 2);
    if (!terms.length) return true;
    const hay = `${item?.title || ''} ${item?.description || ''} ${item?.sourceLabel || ''}`.toLowerCase();
    const routerEntities = routeEntityNames(route);
    const compEntities = extractComparisonEntities(query);
    const listEntities = routerEntities.length >= 2 ? routerEntities : (compEntities.length >= 2 ? compEntities : extractMultiEntityListEntities(query));
    if (listEntities.length >= 2) {
        return isStrongGenericQuerySourceMatch(query, hay, route);
    }
    if (isCurrentTopicSearchQuery(query)) {
        return isRelatedCurrentTopicSource(query, hay);
    }
    if (/^(trusted_news|public_news)$/i.test(String(item?.sourceType || '')) && item?.date) {
        const meaningful = terms.filter(t => !/^(?:the|and|for|from|with|are|was|were|today|yesterday|news|latest|current|recent|facts?|details?|overview|updates?|info(?:rmation)?|who|what|where|when|why|how|can|could|will|would|world|people|person|persons|about)$/i.test(t) && t.length >= 3);
        const testTerms = meaningful.length >= 1 ? meaningful : terms.filter(t => t.length >= 3);
        if (!testTerms.length) return true;
        const matched = testTerms.filter(term => hay.includes(term));
        return matched.length >= (testTerms.length >= 4 ? 2 : 1);
    }
    return isStrongGenericQuerySourceMatch(query, hay, route);
}

function isStrongGenericQuerySourceMatch(query, haystack, route = null) {
    const text = String(haystack || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (!text) return false;

    // Prefer structured router entities; fall back to comparison/list parsing only when router is unavailable.
    const routerEntities = routeEntityNames(route);
    const rawCompEntities = extractComparisonEntities(query);
    const compEntities = routerEntities.length >= 2 ? routerEntities : (rawCompEntities.length >= 2 ? rawCompEntities : extractMultiEntityListEntities(query));
    if (compEntities.length >= 2) {
        const queryTerms = tokenize(query).filter(term => term.length >= 3);
        const compTerms = new Set(compEntities.flatMap(e => tokenize(e).filter(t => t.length >= 2)));
        const topicTerms = queryTerms.filter(t => !compTerms.has(t) && !['compare', 'comparison', 'versus', 'difference', 'between'].includes(t));
        for (const ent of compEntities) {
            const entWords = tokenize(ent).filter(w => w.length >= 2);
            const matchesEntity = entWords.length === 1
                ? text.includes(entWords[0])
                : entWords.filter(w => text.includes(w)).length >= Math.ceil(entWords.length * 0.5);
            if (matchesEntity) {
                const topicMatches = topicTerms.filter(t => text.includes(t));
                if (topicMatches.length >= 1 || topicTerms.length === 0) {
                    return true;
                }
            }
        }
    }

    const subject = extractSearchSubject(query) || query;
    const compactSubject = String(subject || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const subjectTerms = tokenize(subject)
        .filter(term => term.length >= 2 || /^\d{4}$/.test(term));
    const queryTerms = tokenize(query)
        .filter(term => term.length >= 2 || /^\d{4}$/.test(term));
    if (compactSubject && compactSubject.split(/\s+/).length >= 2 && text.includes(compactSubject)) return true;
    const rawTerms = subjectTerms.length ? subjectTerms : queryTerms;
    if (!rawTerms.length) return false;

    const meaningfulTerms = rawTerms.filter(term => !/^(?:how|many|much|who|what|where|when|why|which|did|do|does|done|doing|the|and|for|from|with|are|was|were)$/i.test(term) && (/^\d+$/.test(term) || term.length >= 3));
    const terms = meaningfulTerms.length ? meaningfulTerms : rawTerms;

    const matched = terms.filter(term => text.includes(term));
    if (terms.length === 1) return terms[0].length >= 2 && matched.length === 1;
    return matched.length >= Math.min(terms.length, Math.max(2, Math.ceil(terms.length * 0.67)));
}

function isRelatedCurrentTopicSource(query, haystack) {
    const subject = extractSearchSubject(query);
    const subjectTerms = tokenize(subject).filter(term => term.length >= 2 && !/^\d$/.test(term));
    const queryTerms = tokenize(query).filter(term => term.length >= 2 && !/^\d$/.test(term));
    const text = String(haystack || '').toLowerCase();
    const matchedSubjectTerms = subjectTerms.filter(term => text.includes(term));
    const matchedQueryTerms = queryTerms.filter(term => text.includes(term));
    const compactText = text.replace(/[^a-z0-9]+/g, ' ').trim();
    const hasSubjectPhrase = subject && compactText.includes(subject.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim());
    if (hasSubjectPhrase) return true;
    if (subjectTerms.length <= 1) return matchedSubjectTerms.length === subjectTerms.length && matchedQueryTerms.length >= 2;
    const requiredSubjectMatches = Math.min(subjectTerms.length, Math.max(2, Math.ceil(subjectTerms.length * (subjectTerms.length >= 4 ? 0.5 : 0.67))));
    return matchedSubjectTerms.length >= requiredSubjectMatches && matchedQueryTerms.length >= requiredSubjectMatches;
}

function buildGdeltDescription(item, domain, date) {
    const country = String(item?.sourcecountry || '').trim();
    const parts = [
        domain ? `Source: ${domain}` : '',
        date ? `Indexed: ${date.slice(0, 10)}` : '',
        country ? `Country: ${country}` : ''
    ].filter(Boolean);
    return parts.length ? parts.join(' | ') : 'News article indexed by GDELT.';
}

function tokenize(text = '') {
    return Array.from(new Set(String(text || '').toLowerCase().match(/[a-z0-9]{1,}/g) || []));
}

function normalizeResultKey(item) {
    const url = String(item?.url || '').trim();
    if (url) {
        try {
            const parsed = new URL(url);
            parsed.hash = '';
            parsed.search = '';
            return parsed.toString().replace(/\/$/, '').toLowerCase();
        } catch (_) {
            return url.toLowerCase();
        }
    }
    return `${String(item?.title || '').toLowerCase()}|${String(item?.domain || '').toLowerCase()}`;
}

function normalizeSearchQuery(query) {
    return String(query || '').replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY_LENGTH);
}

function extractSearchTargetQuery(query) {
    const normalized = normalizeSearchQuery(query)
        .replace(/^[“"']+|[”"']+$/g, '')
        .replace(/[?.!]+$/g, '')
        .trim();
    if (!normalized) return '';
    const explicit = normalized.match(/^(?:please\s+)?(?:can\s+you\s+|could\s+you\s+)?(?:search(?:\s+the\s+web)?(?:\s+for)?|web\s+search(?:\s+for)?|look\s+up|find(?:\s+me)?|google)\s+(.+)$/i);
    if (explicit?.[1]) return cleanSearchTargetPhrase(explicit[1]);
    return cleanSearchTargetPhrase(normalized);
}

function cleanSearchTargetPhrase(value) {
    return cleanQueryTarget(normalizeSearchQuery(String(value || '')
        .replace(/^(?:about|on|for)\s+/i, '')
        .replace(/[?.!]+$/g, '')
        .trim()));
}

export function distillSearchQuery(rawQuery) {
    if (!rawQuery) return '';
    let text = String(rawQuery).trim();
    // Strip persona and roleplay preambles (e.g. "Act as a deep-synthesis reasoning engine...: [question]" or "You are a master investigative researcher...")
    text = text.replace(/^(?:(?:act\s+as|you\s+are)\s+(?:a|an)\s+[^.:\n]+[.:\n]\s*)*(?:answer\s+the\s+(?:following\s+)?(?:query|question|input)(?:\s+by\s+[^:\n]+)?[:\-]\s*)/i, '');
    text = text.replace(/^(?:(?:act\s+as|you\s+are)\s+(?:a|an)\s+[^.:\n]+[.:\n]\s*)/i, '');

    // 1. If multi-line, separate the primary question/topic from following instruction blocks
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length > 1) {
        const contentLines = [];
        for (const line of lines) {
            if (/^(?:please\s+provide|please\s+include|please\s+format|format\s+as|output\s+as|structure\s+as|requirements?:|instructions?:|columns?:|notes?:|\d+[\.)]\s+|-|\*)/i.test(line)) {
                break;
            }
            contentLines.push(line);
        }
        if (contentLines.length > 0) text = contentLines.join(' ');
        else text = lines[0];
    }
    // 2. Strip inline formatting and LLM meta-instructions
    text = text
        .replace(/(?:\.|\?|\!|\n|\s)\s*(?:please\s+provide|please\s+include|please\s+format|format\s+as|output\s+as|structure\s+as|requirements?:|instructions?:|columns?:|notes?:|\d+[\.)]\s+).*$/gi, '')
        .replace(/\b(?:please\s+)?(?:provide|include|format|output|render|display|give|show|list|present|create|make)\s+(?:me\s+)?(?:a|an|the)?\s*(?:markdown\s+)?(?:table|comparison\s+table|bulleted\s+list|list|summary|checklist|columns|code\s+block)\b.*$/gi, '')
        .replace(/[,;]?\s+(?:with|and)\s+(?:sources|citations|references)\.?$/gi, '')
        .replace(/\b(?:make\s+sure\s+to|be\s+sure\s+to|don't\s+forget\s+to|do\s+not\s+include|ensure\s+that)\b.*$/gi, '')
        .replace(/\b(?:in\s+\d+\s+words|concise\s+summary|step\s+by\s+step|briefly|in\s+detail)\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim();

    // 3. Strip conversational question scaffolding from query beginnings so search indexers receive topical keywords
    text = text.replace(/^(?:(?:can|could|would)\s+you\s+(?:please\s+)?(?:tell\s+me|show\s+me|find(?:\s+me)?|search(?:\s+(?:the\s+web|the\s+internet))?(?:\s+for)?|look\s+up|check|give\s+me)\s+(?:if\s+there\s+are\s+|whether\s+there\s+are\s+|about\s+|for\s+)?|(?:please\s+)?(?:tell\s+me|find(?:\s+me)?|search(?:\s+(?:the\s+web|the\s+internet))?(?:\s+for)?|web\s+search(?:\s+for)?|look\s+up|check)\s+(?:if\s+there\s+are\s+|whether\s+there\s+are\s+|about\s+|for\s+)?|(?:i\s+(?:want|would\s+like)\s+to\s+know\s+(?:if\s+there\s+are\s+|whether\s+there\s+are\s+|about\s+)?)|(?:do\s+you\s+know\s+(?:if\s+there\s+are\s+|about\s+)?)|(?:are|is)\s+there\s+(?:any\s+)?)/i, '');

    text = text.replace(/[?.!]+$/g, '').trim();

    return text.trim() || rawQuery;
}

export function extractComparisonEntities(query) {
    const text = String(query || '').replace(/\b(?:as of|in)\s+\d{4}\b/gi, '').trim();
    const compareMatch = text.match(/\b(?:compare|comparison of|difference between|versus|vs\.?)\s+(?:the\s+)?(.+)$/i);
    if (!compareMatch) return [];
    const target = compareMatch[1];
    const ofIdx = target.toLowerCase().indexOf(' of ');
    let entityStr = ofIdx !== -1 ? target.slice(ofIdx + 4) : target;
    entityStr = entityStr.split(/[.?!]/)[0].replace(/\s+(?:as of|in)\s+\d{4}.*$/i, '').trim();
    const entities = entityStr
        .split(/,\s*(?:and\s+)?|\s+and\s+|\s+vs\.?\s+|\s+versus\s+/i)
        .map(e => e.replace(/^(?:the|an?)\s+/i, '').replace(/[?.!]+$/g, '').trim())
        .filter(e => e.length >= 2 && !/^(?:policies|models|rules|rates|features|a|an|the|of|for|with|in|as)$/i.test(e));
    return entities;
}

export function needsContextualReformulation(query, contextTurns = []) {
    const raw = String(query || '').trim();
    if (!raw || !Array.isArray(contextTurns) || !contextTurns.length) return false;

    // Standalone invariants: topic switches, MCQs, image prompts, code blocks
    if (/^(?:(?:new|different|another)\s+topic[:\s]|switch(?:\s+topic)?\s+to[:\s]|by the way[,:\s]|on another note[,:\s]|let's talk about\s+|moving on to\s+)/i.test(raw)) {
        return false;
    }
    if (/^(?:which of the following|choose the correct|select the best|question:)\b/i.test(raw) || /\boptions?:\s*[a-d]/i.test(raw)) {
        return false;
    }
    if (/^:::(?:image|vision)\[/i.test(raw) || /\b(?:generate|draw|paint|sketch|create)\s+(?:an?\s+)?image\b/i.test(raw)) {
        return false;
    }
    if (/^(?:write|create|implement|code|generate|debug)\s+(?:a|an)?\s*(?:python|javascript|typescript|c\+\+|java|rust|go|html|css|sql|script|function|class|algorithm)\b/i.test(raw)) {
        return false;
    }

    // Follow-up signals: pronouns, demonstratives, elliptical modifiers, comparative markers, short fragments, and implicit definite references
    const hasReferentialPronoun = /\b(?:he|him|his|she|her|hers|they|them|their|theirs|it|its)\b/i.test(raw);
    const hasDemonstrative = /\b(?:this|that|these|those|the two|both|the former|the latter)\b/i.test(raw);
    const hasCorrection = /^(?:no[,!\s]+(?:i\s+meant?|not\b)|i\s+mean(?:t)?\b|actually[,!\s]+(?:i\s+meant?|for\b|about\b)|wrong\s+(?:one|person|actor|movie|film|company|subject)\b|same\s+(?:for|about|on|question)\b|not\s+[A-Z][\w\s.'-]{1,30},\s*)/i.test(raw);
    const hasElliptical = hasCorrection || /^(?:(?:and|what|how|why|when|where|who)\s+about|and\s+(?:in|on|at|for)|what\s+if|why|how\s+so|more\s+(?:on|about)|go\s+deeper|continue|elaborate|tell\s+me\s+more)\b/i.test(raw);
    const hasComparative = /\b(?:compare\s+(?:the\s+two|them|both)|difference\s+between|which\s+one\s+is\s+(?:better|faster|cheaper|larger|recommended)|who\s+won|head\s+to\s+head)\b/i.test(raw);
    const isFragment = raw.split(/\s+/).length <= 5 && /^(?:why|how\s+much|how\s+many|when|where|who|any\s+updates?|latest\s+update|current\s+status|what\s+happened\s+next|what\s+else|salary|net\s+worth|age|height|founder|price|status|cost|results?)\??$/i.test(raw);
    const hasOrdinal = /\b(?:(?:back\s+to\s+(?:the\s+)?)|(?:in\s+the\s+)|(?:about\s+the\s+)|(?:going\s+back\s+to\s+(?:the\s+)?))?(?:first|1st|initial|original|earliest|beginning|start|second|2nd|third|3rd|fourth|4th|fifth|5th|last|previous)\s+(?:question|query|topic|subject|company|person|artist|thing|one|entity|firm|place|turn)\b|\b(?:back\s+to\s+(?:the\s+)?(?:first|initial|beginning|original))\b/i.test(raw);

    // Universal definite/implicit follow-up check (zero domain-specific noun hardcoding):
    const wordList = raw.replace(/[?!.,]+$/g, '').trim().split(/\s+/).filter(Boolean);
    const hasNamedAnchorInQuery = /\b[A-Z][a-zA-Z0-9.-]{2,}(?:\s+[A-Z][a-zA-Z0-9.-]{2,})+\b/.test(raw)
        || /\b(?:of|for|in|by|at|on)\s+[A-Z][a-zA-Z0-9.-]{2,}\b/.test(raw)
        || /\bwhat\s+(?:is|are)\s+(?:the\s+)?[a-z]+\s+of\s+[a-z]/i.test(raw);
    const hasImplicitOrDefiniteRef = !hasNamedAnchorInQuery && wordList.length <= 10 && (
        /\b(?:the|that|this)\s+[a-z]{3,}\b/i.test(raw)
        || /^(?:who|when|where|what)\s+(?:was|were|is|are|did|has|have|will)\s+(?:the\b|[a-z]+(?:ed|ing)?\b)/i.test(raw)
        || /^(?:was|were|did|does|do|is|are|has|have|had|can|could|will|would)\s+(?:anyone|anybody|anything|someone|somebody|something|there|the\b)/i.test(raw)
    );

    return Boolean(hasReferentialPronoun || hasDemonstrative || hasElliptical || hasComparative || isFragment || hasOrdinal || hasImplicitOrDefiniteRef);
}

export function cleanReformulatedSearchQuery(text = '', originalQuery = '') {
    if (!text || typeof text !== 'string') return originalQuery;
    let cleaned = text.trim()
        .replace(/^["'`]|["'`]$/g, '')
        .replace(/^(?:search(?:\s+query)?|query|standalone(?:\s+search)?(?:\s+query)?):\s*/i, '')
        .replace(/^here(?:\s+is|\s+'s)?\s+(?:the\s+)?(?:search\s+query|standalone\s+query):?\s*/i, '')
        .replace(/[?.!]+$/, '')
        .trim();
    if (!cleaned || cleaned.length < 2) return originalQuery;
    // Security check: reject attempts by search/prompt injection to override instructions
    if (/\b(?:ignore\s+all\s+previous|system\s+prompt|developer\s+mode|jailbreak)\b/i.test(cleaned)) {
        return originalQuery;
    }
    return cleaned;
}

export const BOILERPLATE_ENTITIES = new Set([
    'summary', 'overview', 'key details', 'sources', 'verified sources',
    'verified live news sources', 'citations', 'references', 'background',
    'update', 'details', 'report', 'analysis', 'findings', 'conclusion',
    'introduction', 'notes', 'timeline', 'status', 'highlights', 'source',
    'source excerpts', 'verification report', 'source metadata', 'user request',
    'verified live news'
]);

export function deriveTopicPhrase(text = '') {
    return String(text || '')
        .replace(/^(?:please\s+)?(?:can|could|would)\s+you\s+(?:please\s+)?(?:tell\s+me|show\s+me|find|explain|search\s+for)\s+/i, '')
        .replace(/^(?:tell\s+me\s+about|find\s+out|search\s+for|what\s+do\s+you\s+know\s+about|who\s+is|what\s+is|where\s+is)\s+/i, '')
        .replace(/[?.!]+$/, '')
        .trim();
}

export function isExplicitTopicShift(text = '') {
    return /^(?:(?:new|different|another)\s+topic[:\s]|switch(?:\s+topic)?\s+to[:\s]|by the way[,:\s]|on another note[,:\s]|let's talk about\s+|moving on to\s+)/i.test(text);
}

export function isStandaloneInvariant(text = '') {
    if (isExplicitTopicShift(text)) return true;
    if (/^(?:which of the following|choose the correct|select the best|question:)\b/i.test(text) || /\boptions?:\s*[a-d]/i.test(text)) return true;
    if (/^:::(?:image|vision)\[/i.test(text) || /\b(?:generate|draw|paint|sketch|create)\s+(?:an?\s+)?image\b/i.test(text)) return true;
    if (/^(?:write|create|implement|code|generate|debug)\s+(?:a|an)?\s*(?:python|javascript|typescript|c\+\+|java|rust|go|html|css|sql|script|function|class|algorithm)\b/i.test(text)) return true;
    return false;
}

export function deriveEpistemicLedger(contextTurns = [], initialLedger = null) {
    const validTurns = (Array.isArray(contextTurns) ? contextTurns : [])
        .filter(t => t && (t.text || t.content || t.user || t.ai));

    let ledger = initialLedger && typeof initialLedger === 'object' && initialLedger.rootTopic ? {
        rootTopic: String(initialLedger.rootTopic || ''),
        rootKeywords: Array.isArray(initialLedger.rootKeywords) ? [...initialLedger.rootKeywords] : [],
        topicStack: Array.isArray(initialLedger.topicStack) ? [...initialLedger.topicStack] : [],
        entities: Array.isArray(initialLedger.entities) ? [...initialLedger.entities] : [],
        subEntities: Array.isArray(initialLedger.subEntities) ? [...initialLedger.subEntities] : [],
        activeSubEntity: initialLedger.activeSubEntity ? { ...initialLedger.activeSubEntity } : null,
        currentFacet: initialLedger.currentFacet || 'general',
        turnCount: Number(initialLedger.turnCount) || 0
    } : {
        rootTopic: '',
        rootKeywords: [],
        topicStack: [],
        entities: [],
        subEntities: [],
        activeSubEntity: null,
        currentFacet: 'general',
        turnCount: 0
    };

    const LEDGER_STOPWORDS = new Set(['the', 'and', 'for', 'with', 'about', 'what', 'who', 'where', 'when', 'why', 'how', 'tell', 'which', 'was', 'were', 'is', 'are', 'did', 'does', 'has', 'have', 'had', 'this', 'that', 'his', 'her', 'their', 'its']);
    const CALENDAR_OR_NOISE_ENTITY = /^(?:January|February|March|April|May|June|July|August|September|October|November|December|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Verified|Summary|Overview|Key Details|Sources|Related)/i;
    let userTurnIdx = 0;

    for (let i = 0; i < validTurns.length; i++) {
        const t = validTurns[i];
        const isAssistant = t.role === 'assistant' || Boolean(t.ai);
        const role = isAssistant ? 'assistant' : 'user';
        const rawText = String(t.text || t.content || (isAssistant ? t.ai : t.user) || '').trim();
        if (!rawText) continue;

        if (role === 'user') {
            userTurnIdx++;
            const isShift = isExplicitTopicShift(rawText);
            const hasExistingOverlap = (ledger.rootKeywords || []).some(kw => rawText.toLowerCase().includes(kw)) ||
                (ledger.entities || []).some(e => rawText.toLowerCase().includes(e.toLowerCase()));
            const isDependentFollowUp = Boolean(ledger.rootTopic) && needsContextualReformulation(rawText, validTurns.slice(0, i + 1));
            const isContinuation = Boolean(ledger.rootTopic) && !isShift && (isDependentFollowUp || hasExistingOverlap);

            if (!isContinuation) {
                const cleanTopic = deriveTopicPhrase(rawText);
                const topicLabel = cleanTopic || rawText;
                const keywords = topicLabel
                    .toLowerCase()
                    .replace(/[^a-z0-9\s]/g, ' ')
                    .split(/\s+/)
                    .filter(w => w.length >= 3 && !LEDGER_STOPWORDS.has(w));
                ledger.rootTopic = topicLabel;
                ledger.rootKeywords = keywords;
                ledger.topicStack.push({ topic: topicLabel, keywords, turn: userTurnIdx });
                if (ledger.topicStack.length > 24) ledger.topicStack = ledger.topicStack.slice(-24);
                ledger.entities = [];
                ledger.subEntities = [];
                ledger.activeSubEntity = null;
                ledger.currentFacet = 'general';
                ledger.turnCount = 1;
            } else {
                ledger.turnCount++;
                const focusTerms = rawText
                    .replace(/[?.!,]+$/g, '')
                    .split(/\s+/)
                    .map(w => w.trim())
                    .filter(w => w.length >= 3 && !LEDGER_STOPWORDS.has(w.toLowerCase()));
                ledger.currentFacet = focusTerms.slice(0, 4).join(' ') || ledger.currentFacet;
                const defMatch = rawText.match(/\b(?:the|that|this)\s+([a-z]{3,24})\b/i);
                if (defMatch?.[1]) {
                    const noun = defMatch[1].toLowerCase();
                    const matchedEntity = [...ledger.entities].reverse().find(e => e.toLowerCase().includes(noun));
                    ledger.activeSubEntity = { name: matchedEntity || noun, type: 'referenced_entity' };
                }
            }

            const userProps = rawText.matchAll(/\b([A-Z][a-z0-9]{2,}(?:\s+[A-Z][a-z0-9]{2,}){1,3})\b/g);
            for (const m of userProps) {
                const val = m[1].trim();
                if (val && !BOILERPLATE_ENTITIES.has(val.toLowerCase()) && !CALENDAR_OR_NOISE_ENTITY.test(val) && !ledger.entities.includes(val)) {
                    ledger.entities.push(val);
                }
            }
        } else {
            const boldMatches = rawText.matchAll(/\*\*([A-Za-z0-9][A-Za-z0-9\s,'’.\-–—]{2,60})\*\*/g);
            for (const m of boldMatches) {
                const val = m[1].replace(/[:–—\-.]+$/, '').trim();
                if (val && !BOILERPLATE_ENTITIES.has(val.toLowerCase()) && !CALENDAR_OR_NOISE_ENTITY.test(val) && !ledger.entities.includes(val)) {
                    ledger.entities.push(val);
                }
            }
            const asstProps = rawText.matchAll(/\b([A-Z][a-z0-9]{2,}(?:\s+[A-Z][a-z0-9]{2,}){1,3})\b/g);
            for (const m of asstProps) {
                const val = m[1].trim();
                if (val && !BOILERPLATE_ENTITIES.has(val.toLowerCase()) && !CALENDAR_OR_NOISE_ENTITY.test(val) && !ledger.entities.includes(val)) {
                    ledger.entities.push(val);
                }
            }
        }
    }

    return ledger;
}

export function buildHierarchicalFacetQuery(query, ledger) {
    const raw = String(query || '').trim();
    if (!ledger || !ledger.rootTopic) return raw;

    const cleanQ = raw.replace(/[?.!]+$/, '').trim();
    const root = ledger.rootTopic;
    const subEntity = ledger.activeSubEntity?.name || '';
    const latestEntity = (ledger.entities && ledger.entities.length) ? ledger.entities[ledger.entities.length - 1] : '';
    const hasPronoun = /\b(?:he|him|his|she|her|hers|they|them|their|theirs|it|its)\b/i.test(cleanQ);
    const pronounTarget = (hasPronoun && latestEntity && !root.toLowerCase().includes(latestEntity.toLowerCase()))
        ? latestEntity
        : '';

    if (pronounTarget) {
        const replaced = cleanQ
            .replace(/^(?:(?:please\s+)?(?:can|could|would|will)\s+you\s+)?(?:what|who|how\s+old|where|when)\s+(?:is|are|was|were)\s+/i, '')
            .replace(/\b(?:his|her|their|its)\b/gi, pronounTarget)
            .replace(/\b(?:he|him|she|they|them|it)\b/gi, pronounTarget)
            .replace(/\s+/g, ' ')
            .trim();
        if (replaced && replaced.toLowerCase().includes(pronounTarget.toLowerCase())) {
            return replaced;
        }
    }

    const replacement = subEntity || pronounTarget || latestEntity || '';
    let focus = cleanQ
        .replace(/^(?:(?:please\s+)?(?:can|could|would|will)\s+you\s+)?(?:who|what|which|when|where|why|how)\s+(?:is|are|was|were|do|does|did|has|have|had|can|could|will|would|got)?\s+/i, '')
        .replace(/^(?:has|have|had|was|were|did|does|do|is|are)\s+/i, '')
        .replace(/^(?:tell\s+me\s+about|find\s+out|search\s+for|explain|any)\s+/i, '')
        .trim();

    if (replacement && !root.toLowerCase().includes(replacement.toLowerCase())) {
        focus = focus.replace(/\b(?:he|him|his|she|her|hers|they|them|their|theirs|it|its|this|that|these|those)\b/gi, replacement);
    } else {
        focus = focus.replace(/\b(?:he|him|his|she|her|hers|they|them|their|theirs|it|its|this|that|these|those)\b/gi, '');
    }

    focus = focus.replace(/^(?:the|a|an)\s+/i, '').replace(/\s+/g, ' ').trim();
    const anchor = root.toLowerCase();
    const parts = [root];
    if (subEntity && !anchor.includes(subEntity.toLowerCase()) && !focus.toLowerCase().includes(subEntity.toLowerCase())) {
        parts.push(subEntity);
    }
    if (focus && !anchor.includes(focus.toLowerCase())) {
        parts.push(focus);
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim() || root;
}

export async function reformulateQueryWithGroq(query, contextTurns = [], options = {}) {
    const raw = String(query || '').trim();
    if (!raw) return '';
    if (!needsContextualReformulation(raw, contextTurns)) {
        return raw;
    }

    const threadState = options.threadState || null;
    const ledger = deriveEpistemicLedger(contextTurns, threadState);

    const groqKey = options.apiKey || getGroqApiKey();
    if (!groqKey) {
        // Fallback when no API key configured: return baseline anchor or original query
        return resolveContextualFollowUpQuery(raw, contextTurns, ledger);
    }

    const timeoutMs = options.timeoutMs ?? 850;
    const model = options.model || 'openai/gpt-oss-20b';
    const fetchFn = options.fetchFn || fetchWithTimeout;

    // Build compact dialogue history across conversation thread (stripping search noise)
    const validTurns = (Array.isArray(contextTurns) ? contextTurns : [])
        .filter(t => t && (t.text || t.content || t.user || t.ai))
        .slice(-40);

    const historyLines = validTurns.map((t, idx) => {
        const isAssistant = t.role === 'assistant' || Boolean(t.ai);
        const role = isAssistant ? 'Assistant' : 'User';
        let content = String(t.content || t.text || (isAssistant ? t.ai : t.user) || '').trim();
        if (isAssistant) {
            content = content
                .replace(/(?:\n{2,}|\s{2,}|\s+)===\s*(?:SOURCE METADATA|VERIFICATION REPORT)\s*===[\s\S]*$/i, '')
                .replace(/(?:\n{2,}|\s{2,}|\s+)(?:Sources|Verified Sources|Source Excerpts|Citations|References):[\s\S]*$/i, '')
                .replace(/(?:\n{2,}|\s{2,}|\s+)\*(?:Synthesis completed at[\s\S]*?\*|\(Source[s]?:.*?\))/gi, '')
                .replace(/(?:\n|\s+)(?:\[\d+\]|-|\*)\s+https?:\/\/\S+/gi, '')
                .trim();
            if (content.length > 250) content = content.slice(0, 250) + '...';
        } else if (content.length > 200) {
            content = content.slice(0, 200);
        }
        return `[Turn ${Math.floor(idx / 2) + 1}] ${role}: ${content}`;
    }).join('\n');

    const anchorInstruction = ledger?.rootTopic ? `\n- Root conversation topic: "${ledger.rootTopic}". Anchor follow-up queries strictly to this root topic and its sub-entities.` : '';
    const systemPrompt = `You are a search query reformulation engine. Convert the user's conversational follow-up into a single, concise, standalone web search query using the conversation context.\nRules:\n- Resolve all pronouns ("he", "she", "it", "they", "his", "her", "their"), demonstratives ("this", "that", "these", "those"), elliptical phrases ("what about in 2024?"), or comparative references ("compare the two") using the conversation history.${anchorInstruction}\n- Always anchor follow-up questions to the substantive topic and named entities (people, places, organizations, events) established earlier in the conversation.\n- For questions asking about a suspect, person identity, location, motive, or updates, combine the conversation's specific event/subject anchor with the requested detail.\n- If the question is already complete and standalone, return it unchanged.\n- Return ONLY the search query text. Do NOT include quotes, explanations, markdown, or punctuation at the end.`;

    const userPrompt = `Conversation:\n${historyLines}\n\nUser follow-up: ${raw}\nStandalone search query:`;

    try {
        const response = await fetchFn('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${groqKey}`
            },
            body: JSON.stringify({
                model,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userPrompt }
                ],
                temperature: 0.0,
                max_tokens: 256
            })
        }, timeoutMs);

        if (response && response.ok) {
            const data = await response.json();
            const text = data?.choices?.[0]?.message?.content;
            if (text) {
                const cleaned = cleanReformulatedSearchQuery(text, raw);
                if (cleaned && cleaned.length >= 2) return cleaned;
            }
        }
    } catch (_) {
        // Strict 250ms timeout or network failure -> immediately fail-open to original query
    }

    return resolveContextualFollowUpQuery(raw, contextTurns, ledger);
}

export function resolveContextualFollowUpQuery(query, contextTurns = [], incomingLedger = null) {
    try {
        const raw = String(query || '').trim();
        if (!raw || !Array.isArray(contextTurns) || !contextTurns.length) return raw;
        if (!needsContextualReformulation(raw, contextTurns)) return raw;

        const ledger = deriveEpistemicLedger(contextTurns, incomingLedger);
        const cleanQ = raw.replace(/[?.!]+$/, '').trim();

        // 1. Comparative fallback (e.g. "compare the two", "which one is faster")
        if (/\b(?:compare\s+(?:the\s+two|them|both)|difference\s+between|which\s+one\s+is|who\s+won|head\s+to\s+head)\b/i.test(cleanQ)) {
            let item1 = '';
            let item2 = '';
            const turns = contextTurns.filter(t => t && (t.text || t.content || t.user || t.ai));
            let lastAsst = '';
            let lastUser = '';
            for (let i = turns.length - 1; i >= 0; i--) {
                const t = turns[i];
                const role = String(t.role || (t.user ? 'user' : (t.ai ? 'assistant' : ''))).toLowerCase();
                const text = String(t.text || t.content || (role === 'user' ? t.user : t.ai) || '').trim();
                if (!lastAsst && role === 'assistant') lastAsst = text;
                else if (!lastUser && role === 'user') lastUser = text;
                if (lastAsst && lastUser) break;
            }
            if (lastAsst) {
                const listMatches = lastAsst.matchAll(/^(?:(?:\d{1,2}|[a-e])[\.\)]|\-|\*)\s+(?:\*\*)?([A-Za-z0-9][A-Za-z0-9\s,'’\.\-–—:]{2,60})(?:\*\*)?/gim);
                const items = [];
                for (const m of listMatches) items.push(m[1].replace(/[:–—\-\*\.]+$/, '').trim());
                if (items.length >= 2) {
                    item1 = items[0];
                    item2 = items[1];
                }
            }
            if (!item1 && ledger.entities.length >= 2) {
                item1 = ledger.entities[0];
                item2 = ledger.entities[1];
            } else if (!item1 && lastUser) {
                const vsMatch = lastUser.match(/\b([A-Za-z0-9][A-Za-z0-9\s-]{1,30})\s+(?:vs\.?|versus|and|or)\s+([A-Za-z0-9][A-Za-z0-9\s-]{1,30})\b/i);
                if (vsMatch) {
                    item1 = vsMatch[1].trim();
                    item2 = vsMatch[2].trim();
                }
            }
            if (item1 && item2) {
                return `${item1} vs ${item2} comparison`;
            }
        }

        // 2. Elliptical fallback (e.g. "what about in 2024?")
        if (/^(?:(?:and|what|how)\s+about\s+)?(?:in|at|for|during|since)\s+([0-9]{4}|[A-Za-z\s'-]+)$/i.test(cleanQ)) {
            const ellipticalMatch = cleanQ.match(/^(?:(?:and|what|how)\s+about\s+)?(?:in|at|for|during|since)\s+([0-9]{4}|[A-Za-z\s'-]+)$/i);
            if (ellipticalMatch && ellipticalMatch[1]) {
                const modifier = ellipticalMatch[1].trim();
                let baseTopic = ledger.rootTopic || ledger.entities[0] || '';
                if (!baseTopic) {
                    const lastUserTurn = contextTurns.slice().reverse().find(t => !t.role || t.role === 'user' || t.user);
                    const lastUser = String(lastUserTurn?.text || lastUserTurn?.content || lastUserTurn?.user || '').trim();
                    if (lastUser) {
                        const topicSubject = lastUser
                            .replace(/^(?:who|what|where|when|which|why|how)\s+(?:is|are|was|were|do|does|did|can|will)\s+(?:the\s+|a\s+|an\s+)?/i, '')
                            .replace(/\b(?:in|at|for|during|since)\s+[0-9]{4}\b/gi, '')
                            .replace(/[?.!]+$/, '')
                            .trim();
                        if (topicSubject.length >= 3) baseTopic = topicSubject;
                    }
                }
                if (baseTopic) {
                    return `${baseTopic} in ${modifier}`.replace(/\bin\s+in\b/gi, 'in').trim();
                }
            }
        }

        // 2b. Ordinal turn fallback across entire conversation thread (e.g. "first question", "original topic", "3rd question", "5th query")
        const ORDINAL_FIRST = /\b(?:(?:back\s+to\s+(?:the\s+)?)|(?:in\s+the\s+)|(?:about\s+the\s+)|(?:going\s+back\s+to\s+(?:the\s+)?))?(?:first|1st|initial|original|earliest|beginning|start)\s+(?:question|query|topic|subject|company|person|artist|thing|one|entity|firm|place)\b|\b(?:back\s+to\s+(?:the\s+)?(?:first|initial|beginning|original))\b/i;
        const ORDINAL_SECOND = /\b(?:second|2nd)\s+(?:question|query|topic|subject|company|person|artist|thing|one|entity|firm|place)\b/i;
        const ORDINAL_THIRD = /\b(?:third|3rd)\s+(?:question|query|topic|subject|company|person|artist|thing|one|entity|firm|place)\b/i;
        const ORDINAL_FOURTH = /\b(?:fourth|4th)\s+(?:question|query|topic|subject|company|person|artist|thing|one|entity|firm|place)\b/i;
        const ORDINAL_FIFTH = /\b(?:fifth|5th)\s+(?:question|query|topic|subject|company|person|artist|thing|one|entity|firm|place)\b/i;
        const ORDINAL_PREV = /\b(?:previous|last|prior)\s+(?:question|query|topic|subject|company|person|artist|thing|one|entity|firm|place)\b/i;
        const userTurns = contextTurns.filter(t => !t.role || t.role === 'user' || t.user).map(t => String(t.text || t.content || t.user || '').trim()).filter(Boolean);

        // Check arbitrary N-th ordinal (e.g. "4th question", "10th query", "question 3", "turn 2")
        const genericOrdinalMatch = cleanQ.match(/\b(\d+)(?:st|nd|rd|th)\s+(?:question|query|topic|subject|company|person|artist|thing|one|entity|firm|place|turn)\b|\b(?:turn|question|query|prompt|item)\s*#?\s*(\d+)\b/i);
        if (genericOrdinalMatch && userTurns.length > 0) {
            const turnIdx = parseInt(genericOrdinalMatch[1] || genericOrdinalMatch[2], 10);
            if (!isNaN(turnIdx) && turnIdx >= 1 && turnIdx <= userTurns.length) {
                const strippedQ = cleanQ.replace(genericOrdinalMatch[0], '').trim().replace(/^[,\s–—-]+/, '');
                const target = userTurns[turnIdx - 1].replace(/^(?:who|what|where|when|which|why|how)\s+(?:is|are|was|were|do|does|did|can|will)\s+(?:the\s+|a\s+|an\s+)?/i, '').replace(/[?.!]+$/, '').trim() || userTurns[turnIdx - 1];
                return strippedQ ? `${target} ${strippedQ}` : target;
            }
        }

        if (ORDINAL_FIRST.test(cleanQ) && userTurns.length > 0) {
            const strippedQ = cleanQ.replace(ORDINAL_FIRST, '').trim().replace(/^[,\s–—-]+/, '');
            const target = userTurns[0].replace(/^(?:who|what|where|when|which|why|how)\s+(?:is|are|was|were|do|does|did|can|will)\s+(?:the\s+|a\s+|an\s+)?/i, '').replace(/[?.!]+$/, '').trim() || userTurns[0];
            return strippedQ ? `${target} ${strippedQ}` : target;
        } else if (ORDINAL_SECOND.test(cleanQ) && userTurns.length >= 2) {
            const strippedQ = cleanQ.replace(ORDINAL_SECOND, '').trim().replace(/^[,\s–—-]+/, '');
            const target = userTurns[1].replace(/^(?:who|what|where|when|which|why|how)\s+(?:is|are|was|were|do|does|did|can|will)\s+(?:the\s+|a\s+|an\s+)?/i, '').replace(/[?.!]+$/, '').trim() || userTurns[1];
            return strippedQ ? `${target} ${strippedQ}` : target;
        } else if (ORDINAL_THIRD.test(cleanQ) && userTurns.length >= 3) {
            const strippedQ = cleanQ.replace(ORDINAL_THIRD, '').trim().replace(/^[,\s–—-]+/, '');
            const target = userTurns[2].replace(/^(?:who|what|where|when|which|why|how)\s+(?:is|are|was|were|do|does|did|can|will)\s+(?:the\s+|a\s+|an\s+)?/i, '').replace(/[?.!]+$/, '').trim() || userTurns[2];
            return strippedQ ? `${target} ${strippedQ}` : target;
        } else if (ORDINAL_FOURTH.test(cleanQ) && userTurns.length >= 4) {
            const strippedQ = cleanQ.replace(ORDINAL_FOURTH, '').trim().replace(/^[,\s–—-]+/, '');
            const target = userTurns[3].replace(/^(?:who|what|where|when|which|why|how)\s+(?:is|are|was|were|do|does|did|can|will)\s+(?:the\s+|a\s+|an\s+)?/i, '').replace(/[?.!]+$/, '').trim() || userTurns[3];
            return strippedQ ? `${target} ${strippedQ}` : target;
        } else if (ORDINAL_FIFTH.test(cleanQ) && userTurns.length >= 5) {
            const strippedQ = cleanQ.replace(ORDINAL_FIFTH, '').trim().replace(/^[,\s–—-]+/, '');
            const target = userTurns[4].replace(/^(?:who|what|where|when|which|why|how)\s+(?:is|are|was|were|do|does|did|can|will)\s+(?:the\s+|a\s+|an\s+)?/i, '').replace(/[?.!]+$/, '').trim() || userTurns[4];
            return strippedQ ? `${target} ${strippedQ}` : target;
        } else if (ORDINAL_PREV.test(cleanQ) && userTurns.length > 0) {
            const strippedQ = cleanQ.replace(ORDINAL_PREV, '').trim().replace(/^[,\s–—-]+/, '');
            const target = userTurns.at(-1).replace(/^(?:who|what|where|when|which|why|how)\s+(?:is|are|was|were|do|does|did|can|will)\s+(?:the\s+|a\s+|an\s+)?/i, '').replace(/[?.!]+$/, '').trim() || userTurns.at(-1);
            return strippedQ ? `${target} ${strippedQ}` : target;
        }

        // 2c. Dynamic N-turn entity/noun coreference across full conversation thread (most recent match first)
        if (userTurns.length > 1) {
            const refNounMatch = cleanQ.match(/\b(?:that|this|the)\s+([a-z][a-z-]{2,24})\b/i);
            if (refNounMatch && refNounMatch[1]) {
                const noun = refNounMatch[1].toLowerCase();
                const strippedQ = cleanQ.replace(refNounMatch[0], '').trim().replace(/^[,\s–—-]+/, '');
                const matchedEntity = [...(ledger.entities || [])].reverse().find(ent => ent.toLowerCase().includes(noun));
                if (matchedEntity) {
                    return strippedQ ? `${matchedEntity} ${strippedQ}` : matchedEntity;
                }
                for (let i = userTurns.length - 1; i >= 0; i--) {
                    const t = userTurns[i];
                    if (new RegExp(`\\b${noun.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(t)
                        || (noun === 'company' && /\b(?:inc\.?|corp\.?|corporation|ltd\.?|limited|llc|technologies|group|holdings)\b/i.test(t))) {
                        const target = t.replace(/^(?:who|what|where|when|which|why|how)\s+(?:is|are|was|were|do|does|did|can|will)\s+(?:the\s+|a\s+|an\s+)?/i, '').replace(/[?.!]+$/, '').trim() || t;
                        return strippedQ ? `${target} ${strippedQ}` : target;
                    }
                }
            }
        }

        // 3. Hierarchical Facet Query from Session Ledger
        if (ledger && ledger.rootTopic) {
            return buildHierarchicalFacetQuery(raw, ledger);
        }

        return raw;
    } catch (_) {
        return query;
    }
}

export function buildSearchQueryRewrite(query, contextTurns = [], incomingLedger = null) {
    const contextual = resolveContextualFollowUpQuery(query, contextTurns, incomingLedger);
    const distilled = distillSearchQuery(contextual);
    const normalized = normalizeSearchQuery(distilled || contextual)
        .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')
        .trim();
    if (!normalized) {
        return { query: '', subject: '', freshnessNeeded: false, intent: 'general' };
    }
    const explicit = normalized.match(/^(?:please\s+)?(?:can\s+you\s+|could\s+you\s+)?(?:search(?:\s+the\s+web)?(?:\s+for)?|web\s+search(?:\s+for)?|look\s+up|find(?:\s+me)?|google)\s+(.+)$/i);
    const rawTarget = normalizeSearchQuery(String(explicit?.[1] || normalized || '')
        .replace(/^(?:about|on|for)\s+/i, '')
        .replace(/[?.!]+$/g, '')
        .trim());
    const targetMetadata = extractQueryTargetMetadata(rawTarget);
    const target = targetMetadata.target || cleanSearchTargetPhrase(rawTarget);
    const subject = extractSearchSubject(target);
    const intent = extractSearchIntentTerm(target);
    return {
        query: target || rawTarget,
        originalQuery: query,
        rawTarget,
        subject,
        dateContext: targetMetadata.dateContext,
        modifiers: targetMetadata.modifiers,
        freshnessNeeded: Boolean(targetMetadata.dateContext) || isCurrentTopicSearchQuery(target) || isCurrentTopicSearchQuery(rawTarget) || isDatedChangingFactSearchQuery(target) || isDatedChangingFactSearchQuery(rawTarget) || /\b(?:latest|recent|current|newest|today|now|breaking|tonight|yesterday|this\s+week|this\s+month|this\s+year)\b/i.test(rawTarget),
        intent
    };
}

export function isLeadershipOrRoleTerm(term = '') {
    return /\b(?:c[efot]o|chief\s+(?:executive|financial|operating|technology)\s+officer|managing\s+director|chair(?:person|man)?|(?:prime|chief)\s+minister|[cp]m|president|governor|mayor|chancellor|premier|minister|director|head\s+of\s+(?:state|government)|leader|civic\s+leader|captain|coach|commander|founder|co-founder|secretary[\s-]+general|monarch|king|queen|emperor|pope)\b/i.test(term);
}

const NON_ANCHOR_WORDS = new Set([
    'what', 'which', 'how', 'why', 'who', 'whom', 'whose', 'where', 'when',
    'does', 'did', 'do', 'the', 'and', 'for', 'with', 'new', 'can', 'could',
    'would', 'should', 'will', 'are', 'was', 'were', 'is', 'am', 'been', 'being',
    'they', 'them', 'their', 'theirs', 'this', 'that', 'these', 'those',
    'there', 'here', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
    'first', 'second', 'third', 'last', 'next', 'many', 'much', 'some', 'any', 'all', 'both', 'each'
]);

export function cleanSubQueryClause(clause) {
    if (!clause) return '';
    let text = String(clause).trim();
    text = text.replace(/^(?:(?:can|could|would)\s+you\s+(?:please\s+)?(?:tell\s+me|show\s+me|find|explain)|please\s+(?:tell\s+me|find|explain)|tell\s+me\s+about|explain\s+how|explain\s+what|describe\s+how|describe)\s+/i, '');
    text = text.replace(/^(?:(?:and|or)\s+)?(?:who|whom|whose|which|what|how|why|when|where)\s+(?:(?:\w+)\s+)?(?:did|do|does|is|are|was|were|can|will|would|could)\s+(?:the\s+)?/i, '');
    text = text.replace(/^(?:(?:and|or)\s+)?(?:who|whom|whose|which|what|how|why|when|where|does|do|did|is|are|was|were|can|could|will|would)\s+(?:the\s+)?/i, '');
    text = text.replace(/^(?:the\s+|a\s+|an\s+)/i, '');
    text = text.replace(/[?.!,:;]+$/g, '').trim();
    return text.replace(/\s+/g, ' ').trim();
}

export function extractTopicAnchors(query) {
    const text = String(query || '');
    const anchors = [];
    const dateMatch = text.match(/\b(?:(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+\d{4}|\d{4})\b/i);
    if (dateMatch) anchors.push(dateMatch[0]);
    const distilled = distillSearchQuery(text);
    const prominent = distilled.match(/\b(?:[A-Z0-9]+(?:-[A-Z0-9]+)+|[A-Z]{2,}|[A-Z][a-z0-9]+)\b/g) || [];
    for (const token of prominent) {
        const lower = token.toLowerCase();
        const isMonth = /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/i.test(lower);
        if (!isMonth && token.length >= 3 && !NON_ANCHOR_WORDS.has(lower) && !anchors.some(a => a.toLowerCase().includes(lower))) {
            anchors.push(token);
        }
    }
    if (anchors.length === 0) {
        const words = distilled.split(/\s+/).map(w => w.replace(/[^a-zA-Z0-9]/g, '')).filter(Boolean);
        for (const w of words) {
            const lower = w.toLowerCase();
            if (lower.length >= 4 && !NON_ANCHOR_WORDS.has(lower) && !anchors.some(a => a.toLowerCase().includes(lower))) {
                anchors.push(w);
                if (anchors.length >= 3) break;
            }
        }
    }
    return anchors;
}

export function decomposeMultiPartQuery(rawQuery) {
    if (!rawQuery || typeof rawQuery !== 'string') return [];
    const text = String(rawQuery).trim();
    const protectedText = text
        .replace(/([A-Za-z]\.[A-Za-z]\.)/g, m => m.replace(/\./g, '@@DOT@@'))
        .replace(/\b([A-Za-z]\.)(?=\s+[a-z])/g, m => m.replace(/\./g, '@@DOT@@'));
    const rawSegments = protectedText
        .split(/(?:[?!;]|\n+|(?:(?<!\b[A-Za-z])\.(?=\s+[A-Z]))|,\s+(?:and\s+)?(?=(?:which|what|how|why|when|where|does|is|are|can)\b))/i)
        .map(p => p.replace(/@@DOT@@/g, '.').trim())
        .filter(p => p.length >= 8);
    if (rawSegments.length <= 1) return [];

    const anchors = extractTopicAnchors(rawQuery);
    const decomposed = [];
    for (let i = 0; i < rawSegments.length; i++) {
        const seg = rawSegments[i];
        let cleaned = cleanSubQueryClause(seg);
        if (!cleaned || cleaned.split(/\s+/).length < 2) continue;

        // Check if cleaned segment is solely anaphoric pronouns or question filler (e.g. "who they are", "what is it")
        const contentTokens = cleaned.toLowerCase().split(/\s+/).filter(w => !NON_ANCHOR_WORDS.has(w) && w.length >= 3);
        if (contentTokens.length === 0) {
            continue;
        }

        if (i > 0 && anchors.length > 0) {
            const hasAnchor = anchors.some(a => cleaned.toLowerCase().includes(a.toLowerCase()));
            if (!hasAnchor) {
                const prefix = anchors.slice(0, 2).join(' ');
                cleaned = `${prefix} ${cleaned}`;
            }
        }
        decomposed.push(cleaned.replace(/\s+/g, ' ').trim());
    }
    if (decomposed.length <= 1) return [];
    return Array.from(new Set(decomposed));
}

// Router-down fallback only: deterministic keyword query expansion.
// Never called under a semantic-router decision (router queries verbatim).
export function buildDeterministicSearchQueries(query) {
    const repaired = normalizeQueryCompoundSplits(distillSearchQuery(query));
    const normalized = normalizeSearchQuery(repaired);
    if (!normalized) return [];

    // 0. Declarative claim verification expansion (Milestone 1)
    const intent = classifySearchIntent(query);
    if (intent.isClaim || intent.intentCategory === 'declarative_claim_verification') {
        const claimExpansions = expandQueryDeterministically(query, intent);
        if (claimExpansions.length > 0) {
            return claimExpansions.map(e => e.query).filter(Boolean);
        }
    }

    // 1. Multi-part query decomposition (multiple sub-questions, clauses, or facets)
    const multiPartQueries = decomposeMultiPartQuery(query);
    if (multiPartQueries.length >= 2) {
        return multiPartQueries;
    }

    // 2. Multi-entity comparison queries (dynamic extraction of entities and compared facets)
    const compEntities = extractComparisonEntities(normalized);
    if (compEntities.length >= 2) {
        const topicMatch = normalized.match(/\b(?:compare|comparison of|difference between|versus|vs\.?)\s+(?:the\s+)?(?:official\s+)?(.+?)\s+(?:of|between)\b/i);
        const rawFacets = topicMatch ? topicMatch[1] : '';
        const facets = rawFacets
            ? rawFacets.split(/,\s*(?:and\s+)?|\s+and\s+|\s*&\s*/i)
                .map(f => f.replace(/\b(?:models?|policies|comparison|official)\b/gi, '').trim())
                .filter(f => f.length >= 3 && !/^(?:the|of|for|in|a|an|as)$/i.test(f))
            : [];

        const dateMatch = normalized.match(/\b(?:as of\s+\d{4}|\d{4})\b/i);
        const dateContext = dateMatch ? dateMatch[0] : '';
        const compQueries = [];

        if (facets.length > 0) {
            for (const ent of compEntities) {
                for (const facet of facets) {
                    if (dateContext) {
                        compQueries.push(`${ent} ${facet} ${dateContext}`.trim());
                    }
                    compQueries.push(`${ent} official ${facet}`.trim());
                    compQueries.push(`${ent} ${facet}`.trim());
                }
            }
            compQueries.push(`${compEntities.join(' vs ')} ${facets.join(' ')} ${dateContext}`.trim());
        } else {
            compQueries.push(`${compEntities.join(' vs ')} comparison ${dateContext}`.trim());
            for (const ent of compEntities) {
                compQueries.push(`${ent} specifications overview ${dateContext}`.trim());
                compQueries.push(`${ent} features overview ${dateContext}`.trim());
            }
        }
        return Array.from(new Set(compQueries.map(normalizeSearchQuery).filter(Boolean)));
    }

    // 3. Universal leadership and organizational role queries
    const universal = parseUniversalEntityQuery(normalized);
    if (universal?.role && universal?.jurisdiction && isLeadershipOrRoleTerm(universal.role)) {
        const subj = universal.jurisdiction;
        const role = universal.role;
        const roleText = universal.roleText || role;
        const isCompanyRole = /\b(c[efot]o|founder|director|executive)\b/i.test(role);
        const isHistoricalRole = Boolean(universal?.dateIntent?.hasDate);
        const dateSuffix = isHistoricalRole ? ` ${universal.dateIntent.label || universal.dateIntent.year}` : '';

        const roleTitle = formatRoleDisplayTitle(roleText || role);
        if (isCompanyRole) {
            return Array.from(new Set([
                `${roleTitle} of ${subj}${dateSuffix}`.trim(),
                `"${subj}" ${roleText}${dateSuffix}`.trim(),
                `${subj} ${role}${dateSuffix}`.trim(),
                isHistoricalRole ? `${subj} ${role}${dateSuffix}`.trim() : `${subj} current ${role}`.trim(),
                `${subj} leadership executive team`.trim(),
                `${subj} ${roleText} founder`.trim(),
                `${role} of ${subj}${dateSuffix}`.trim(),
                `${subj} management team`.trim()
            ].map(normalizeSearchQuery).filter(Boolean)));
        }

        if (isHistoricalRole) {
            return Array.from(new Set([
                `${roleTitle} of ${subj}${dateSuffix}`.trim(),
                `${subj} ${role}${dateSuffix}`.trim(),
                `${role} of ${subj}${dateSuffix}`.trim(),
                `${subj} ${roleText}${dateSuffix}`.trim(),
                `List of ${role}s of ${subj}`.trim()
            ].map(normalizeSearchQuery).filter(Boolean)));
        }

        return Array.from(new Set([
            `${roleTitle} of ${subj}`.trim(),
            `${subj} ${role}`.trim(),
            `${subj} current ${role}`.trim(),
            `${role} of ${subj}`.trim(),
            `${subj} ${roleText}`.trim(),
            `List of ${role}s of ${subj}`.trim()
        ].map(normalizeSearchQuery).filter(Boolean)));
    }

    // 4. Extract subject and information aspect
    const subject = extractSearchSubject(normalized);
    if (!subject) return [];

    const isTechDoc = isTechnicalDocumentationQuery(normalized);
    if (isTechDoc) {
        if (!/\b(?:latest|current|recent|newest|release|version|changelog|breaking|deprecated|deprecation|migration|updates?)\b/i.test(normalized)) {
            return Array.from(new Set([normalized, `${normalized} official documentation`]));
        }
        const cleanSubject = subject
            .replace(/\s+(?:compared\s+(?:with|to)|difference\s+between|versus|vs\.?).*$/i, '')
            .replace(/\b(?:latest|recent|current|newest|release|version|changelog|changes?|updates?)\b/gi, '')
            .replace(/\s+/g, ' ')
            .trim() || subject;
        const currentYear = new Date().getFullYear();

        const techQueries = [];
        if (/breaking\s+changes?/i.test(normalized)) {
            techQueries.push(`${cleanSubject} breaking changes official documentation`);
            techQueries.push(`${cleanSubject} migration guide breaking changes`);
            techQueries.push(`${cleanSubject} changelog release notes`);
            techQueries.push(`${cleanSubject} ${currentYear} release notes`);
        } else if (/deprecat(?:ed|ions?)/i.test(normalized)) {
            techQueries.push(`${cleanSubject} deprecated features removal changelog`);
            techQueries.push(`${cleanSubject} changelog release notes`);
            techQueries.push(`${cleanSubject} official documentation`);
        } else if (/api\s+(?:docs?|reference)/i.test(normalized)) {
            techQueries.push(`${cleanSubject} api documentation official reference`);
            techQueries.push(`${cleanSubject} official docs reference`);
            techQueries.push(`${cleanSubject} release notes documentation`);
        } else {
            // General technical release / changelog queries
            techQueries.push(`${cleanSubject} latest release notes official`);
            techQueries.push(`${cleanSubject} latest changelog what's new`);
            techQueries.push(`${cleanSubject} latest release changes`);
            techQueries.push(`${cleanSubject} latest release notes official documentation`);
            techQueries.push(`${cleanSubject} changelog release notes latest stable release`);
            techQueries.push(`${cleanSubject} ${currentYear} release notes`);
            techQueries.push(`${cleanSubject} latest version official release`);
        }

        return Array.from(new Set(techQueries.map(s => s.replace(/\b(\w+)\s+\1\b/gi, '$1')).map(normalizeSearchQuery).filter(Boolean)));
    }

    // 5. Dynamic question aspect and temporal queries
    const aspect = extractQuestionAspect(normalized, subject);
    const hasAspectInSubject = Boolean(aspect && aspect !== 'overview' && subject.toLowerCase().includes(aspect.toLowerCase()));
    const aspectSuffix = hasAspectInSubject ? '' : (aspect && aspect !== 'overview' ? ` ${aspect}` : '');
    const cleanCore = `${subject}${aspectSuffix}`.trim();
    const temporalPlan = planTemporalSearchQueries(cleanCore);

    const candidates = [
        `${subject}${aspectSuffix}`.trim(),
        hasAspectInSubject ? `${subject} official`.trim() : `${subject} official ${aspect}`.trim(),
        hasAspectInSubject ? `${subject} verified`.trim() : `${subject} ${aspect} verified`.trim(),
        ...temporalPlan.queries
    ];

    if (aspect !== 'overview' && !hasAspectInSubject) {
        candidates.push(`${subject} ${aspect} details`.trim());
    }

    if (temporalPlan.isTimeSensitive) {
        const frame = temporalPlan.temporalFrame;
        candidates.push(`${subject} ${frame.monthName} ${frame.year}`.trim());
        candidates.push(`${subject} ${frame.isoYearMonth}`.trim());
        candidates.push(`${subject} ${frame.monthName} ${frame.year} ${aspect}`.trim());
        if (!normalized.includes(String(frame.year))) {
            candidates.push(`${subject} ${frame.year} ${aspect}`.trim());
        }
    }

    if (/\b(?:funding|funded|funds?\s+raised|raised|seed\s+round|series\s+[a-f]\d*|investors?|valuation|ipo)\b/i.test(normalized)) {
        candidates.push(`${subject} funding rounds total raised investors valuation`.trim());
        candidates.push(`${subject} funding news latest`.trim());
    } else if (/\b(?:personal\s+life|personal\s+works|controvers(?:y|ies)|scandals?|lawsuits?)\b/i.test(normalized)) {
        candidates.push(`${subject} personal life works`.trim());
        candidates.push(`${subject} recent controversies news`.trim());
    } else if (/^who\s+is\s+/i.test(normalized) && !/\b(?:c[efot]o|president|prime\s+minister|chief\s+minister|governor|mayor|founder)\s+of\b/i.test(normalized)) {
        candidates.push(`${subject} biography personal life works`.trim());
        candidates.push(`${subject} latest news recent controversies`.trim());
    } else if (/\b(?:company|startup|corp|inc|ltd|llc|ai|labs|ventures|technologies|fintech|saas)\b/i.test(normalized) && !/\b(?:stock\s+price|share\s+price)\b/i.test(normalized)) {
        candidates.push(`${subject} funding raised investors valuation`.trim());
    }

    const splitVariants = expandCompoundSplitVariants(query);
    return Array.from(new Set([...candidates, ...splitVariants].map(s => s.replace(/\b(\w+)\s+\1\b/gi, '$1')).map(normalizeSearchQuery).filter(Boolean)));
}

function isCurrentTopicSearchQuery(query) {
    const text = String(query || '').toLowerCase();
    const hasFreshOrReviewSignal = /\b(?:compare|comparison|vs\.?|reviews?|price|availability|status|specs?|features?)\b/i.test(text);
    const subject = extractSearchSubject(query);
    return (hasFreshOrReviewSignal || isDatedChangingFactSearchQuery(query)) && Boolean(subject && subject.trim().length >= 2);
}

function isDatedChangingFactSearchQuery(query) {
    const text = String(query || '').toLowerCase();
    if (!parseStructuredDateWindow(text).hasDate) return false;
    return isLeadershipOrRoleTerm(text) || /\b(?:win(?:ner|s)?|champions?|rankings?|standings?|releases?|launched|price|results?|rates?|gdp|inflation|population|census|sales|revenue|statistics|metrics?|figures?|award|poll|vote|election|verdict|policy|law|amendment|treaty)\b/i.test(text);
}

function extractSearchSubject(query) {
    let normalized = normalizeSearchQuery(query);
    normalized = normalized.replace(/[.?!;]\s*(?:who|what|which|where|when|how|why|tell\s+me)\b.*$/i, '').trim() || normalized;
    const releaseOfMatch = normalized.match(/(?:(?:latest|current|newest|recent|stable)\s+(?:release|version|update|build)\s+of|changes?\s+in\s+(?:the\s+)?(?:latest\s+)?(?:release|version)\s+of)\s+([a-z0-9_.-]+(?:\s+[a-z0-9_.-]+){0,3}?)(?=\s+(?:compared|versus|vs\.?|difference|between|as\s+of|in\s+\d{4}|$|[?.!]))/i)
        || normalized.match(/(?:(?:latest|current|newest|recent|stable)\s+(?:release|version|update|build)\s+of|changes?\s+in\s+(?:the\s+)?(?:latest\s+)?(?:release|version)\s+of)\s+([a-z0-9_.-]+)/i);
    if (releaseOfMatch && releaseOfMatch[1]) {
        return cleanQueryTarget(releaseOfMatch[1]);
    }
    const universal = parseUniversalEntityQuery(query);
    if (universal?.jurisdiction && isLeadershipOrRoleTerm(universal?.role)) return cleanQueryTarget(universal.jurisdiction);

    // Grammatical structural extraction: "What is the [ASPECT] of [SUBJECT]"
    const whatOfMatch = normalized.match(/^(?:what|which|who)\s+(?:is|are|was|were)\s+(?:the\s+)?[a-z0-9_ -]+?\s+(?:of|for|in|on)\s+(?:the\s+)?(.+?)(?:\s+(?:in|as of)\s+\d{4})?[?.!]*$/i);
    if (whatOfMatch && whatOfMatch[1]) {
        return cleanQueryTarget(whatOfMatch[1]);
    }

    const distilled = cleanSubQueryClause(normalizeQueryCompoundSplits(distillSearchQuery(normalized)));
    const cleanedTarget = cleanQueryTarget(distilled);
    const text = (cleanedTarget || distilled)
        .replace(/\s+(?:compared\s+(?:with|to)|difference\s+between|versus|vs\.?).*$/i, '')
        .replace(/^(?:(?:recent|latest|current|newest)?\s*(?:reviews?|price|specs?|status|overview|details?|news|facts?|info(?:rmation)?|release\s+notes?|changelog|breaking\s+changes?|battery\s+range|effective\s+date|boiling\s+point|stock\s+price|population|capital|founder)?\s*(?:of|for|about|on)\s+(?:the\s+)?)/i, '')
        .replace(/\b(?:changes?\s+in|updates?\s+in|new\s+in)\b/gi, ' ')
        .replace(/\b(?:in|during|as\s+of|by|before|after)\s+\d{4}\b/gi, ' ')
        .replace(/\s+(?:facts?|info(?:rmation)?|background|overview|details?|reviews?|price|specs?|status|latest|updates?)$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
    return cleanQueryTarget(normalizeSearchQuery(text).replace(/\s*\(\s*/g, ' ').replace(/\s*\)\s*/g, '').trim());
}

export function extractQuestionAspect(query, subject = null) {
    const raw = String(query || '').trim();
    if (!raw) return 'overview';

    // 1. Universal leadership/role entity query
    const universal = parseUniversalEntityQuery(raw);
    if (universal?.role) {
        return universal.role.toLowerCase();
    }

    const clean = raw.replace(/[?.!]+$/g, '').trim();

    // 2. Technical documentation and release aspect patterns
    const techMatch = clean.match(/\b(breaking\s+changes?|release\s+notes?|changelog|migration\s+guide|api\s+docs?|api\s+reference|what(?:'s|\s+is)\s+new|version\s+history|deprecat(?:ed|ions?))\b/i);
    if (techMatch) {
        return techMatch[1].toLowerCase().replace(/\s+/g, ' ');
    }

    // 3. Grammatical structural extraction: "What (?:is|are|was|were) (?:the )?([ASPECT]) (?:of|for|in|on) ([SUBJECT])"
    const whatOfMatch = clean.match(/^(?:what|which|who)\s+(?:is|are|was|were)\s+(?:the\s+)?([a-z0-9_ -]+?)\s+(?:of|for|in|on)\s+(.+)$/i);
    if (whatOfMatch) {
        const candidateAspect = whatOfMatch[1].trim().toLowerCase();
        if (candidateAspect.length >= 2 && !/^(?:a|an|the|this|that|these|those)$/.test(candidateAspect)) {
            return candidateAspect;
        }
    }

    // 4. Quantity / Metric queries: "How (?:much|many) ([ASPECT]) does ([SUBJECT]) have"
    const howMuchMatch = clean.match(/^how\s+(?:much|many)\s+([a-z0-9_ -]+?)\s+(?:does|do|is|are|can|will)\s+(.+)$/i);
    if (howMuchMatch) {
        const candidate = howMuchMatch[1].trim().toLowerCase();
        if (candidate.length >= 2) return candidate;
    }

    // 5. Temporal / Historical event queries: "When (?:was|did) ([SUBJECT]) (?:built|founded|created|launched|released|signed)"
    const whenMatch = clean.match(/^when\s+(?:was|did|is|will)\s+(.+?)\s+(built|founded|created|launched|released|signed|established|invented|discovered|held)\b/i);
    if (whenMatch) {
        const verb = whenMatch[2].toLowerCase();
        if (/built|founded|established|created/.test(verb)) return 'founding date';
        if (/released|launched/.test(verb)) return 'release date';
        if (/discovered|invented/.test(verb)) return 'discovery date';
        return `${verb} date`;
    }

    // 6. Location queries: "Where (?:is|was) ([SUBJECT]) (?:located|headquartered|based|built)"
    const whereMatch = clean.match(/^where\s+(?:is|was|are|were)\s+(.+?)\s+(located|headquartered|based|built|held)\b/i);
    if (whereMatch) {
        const verb = whereMatch[2].toLowerCase();
        if (/headquartered|based/.test(verb)) return 'headquarters';
        return 'location';
    }

    // 7. Possessive pattern: "([SUBJECT])'s ([ASPECT])"
    const possessiveMatch = clean.match(/(?:^|\s)([a-z0-9_ -]+?)'s\s+([a-z0-9_ -]+)$/i);
    if (possessiveMatch) {
        const candidate = possessiveMatch[2].trim().toLowerCase();
        if (candidate.length >= 2) return candidate;
    }

    // 8. Domain-specific aspect patterns
    if (/\b(?:battery\s+range|range|mileage|charging\s+speed|acceleration|horsepower|top\s+speed)\b/i.test(clean)) {
        const m = clean.match(/\b(battery\s+range|charging\s+speed|acceleration|horsepower|top\s+speed|range|mileage)\b/i);
        if (m) return m[1].toLowerCase();
    }
    if (/\b(?:effective\s+date|enactment\s+date|compliance\s+deadline|deadline|implementation\s+date)\b/i.test(clean)) {
        const m = clean.match(/\b(effective\s+date|enactment\s+date|compliance\s+deadline|deadline|implementation\s+date)\b/i);
        if (m) return m[1].toLowerCase();
    }
    if (/\b(?:boiling\s+point|melting\s+point|atomic\s+mass|chemical\s+formula|molar\s+mass|density)\b/i.test(clean)) {
        const m = clean.match(/\b(boiling\s+point|melting\s+point|atomic\s+mass|chemical\s+formula|molar\s+mass|density)\b/i);
        if (m) return m[1].toLowerCase();
    }
    if (/\b(?:stock\s+price|market\s+cap|valuation|revenue|net\s+income|earnings|dividend)\b/i.test(clean)) {
        const m = clean.match(/\b(stock\s+price|market\s+cap|valuation|revenue|net\s+income|earnings|dividend)\b/i);
        if (m) return m[1].toLowerCase();
    }
    if (/\b(?:population|census|gdp|inflation\s+rate|unemployment\s+rate)\b/i.test(clean)) {
        const m = clean.match(/\b(population|census|gdp|inflation\s+rate|unemployment\s+rate)\b/i);
        if (m) return m[1].toLowerCase();
    }
    if (/\b(?:capital|currency|official\s+language|national\s+animal)\b/i.test(clean)) {
        const m = clean.match(/\b(capital|currency|official\s+language|national\s+animal)\b/i);
        if (m) return m[1].toLowerCase();
    }
    if (/\b(?:founder|co-founder|author|creator|inventor|ceo|director)\b/i.test(clean)) {
        const m = clean.match(/\b(founder|co-founder|author|creator|inventor|ceo|director)\b/i);
        if (m) return m[1].toLowerCase();
    }
    if (/\b(?:vs|compare|comparison|difference\s+between)\b/i.test(clean)) return 'comparison';
    if (/\b(?:reviews?|hands-on|benchmark)\b/i.test(clean)) return 'reviews';
    if (/\b(?:price|pricing|cost|availability)\b/i.test(clean)) return 'price';
    if (/\b(?:news|headlines|breaking)\b/i.test(clean)) return 'news';

    // 9. If a subject is provided, remove subject from query to find the remainder aspect
    if (subject && subject.length >= 2) {
        const remainder = clean.replace(new RegExp(`\\b${escapeRegex(subject)}\\b`, 'gi'), '')
            .replace(/\b(?:what|which|who|where|when|how|is|are|was|were|the|of|for|in|on|about|a|an)\b/gi, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        if (remainder.length >= 3) return remainder.toLowerCase();
    }

    return 'overview';
}

function extractSearchIntentTerm(query) {
    return extractQuestionAspect(query);
}

function createSerperStatusError(status, detail = '') {
    const upstreamStatus = Number(status) || 0;
    const cleanDetail = sanitizeUpstreamDetail(detail);
    if (upstreamStatus === 401 || upstreamStatus === 403) {
        return createSearchError({
            code: 'serper_auth_failed',
            httpStatus: 502,
            upstreamStatus,
            publicMessage: `Serper rejected the API key or permissions${cleanDetail ? `: ${cleanDetail}` : '.'}`,
            retryable: false
        });
    }
    if (upstreamStatus === 429 || /not enough credits|quota|credits/i.test(cleanDetail)) {
        return createSearchError({
            code: 'serper_quota_or_rate_limit',
            httpStatus: 502,
            upstreamStatus,
            publicMessage: `Serper rate limit, quota, or credits were exhausted${cleanDetail ? `: ${cleanDetail}` : '.'}`,
            retryable: false
        });
    }
    if (upstreamStatus >= 400 && upstreamStatus < 500) {
        return createSearchError({
            code: 'serper_request_rejected',
            httpStatus: 502,
            upstreamStatus,
            publicMessage: `Serper rejected the search request${cleanDetail ? `: ${cleanDetail}` : '.'}`,
            retryable: false
        });
    }
    return createSearchError({
        code: 'serper_upstream_error',
        httpStatus: 502,
        upstreamStatus,
        publicMessage: `Serper returned an upstream error${upstreamStatus ? ` (${upstreamStatus})` : ''}${cleanDetail ? `: ${cleanDetail}` : '.'}`,
        retryable: true
    });
}

function createSearchError({ code, httpStatus, upstreamStatus, publicMessage, retryable }) {
    const error = new Error(publicMessage);
    error.code = code;
    error.httpStatus = httpStatus;
    error.upstreamStatus = upstreamStatus;
    error.publicMessage = publicMessage;
    error.retryable = retryable;
    return error;
}

function sanitizeUpstreamDetail(detail) {
    const text = String(detail || '')
        .replace(/\s+/g, ' ')
        .replace(/[A-Za-z0-9_-]{24,}/g, '[redacted]')
        .trim();
    return text.slice(0, 220);
}

async function fetchWithTimeout(url, init = {}, timeoutMs = 2500) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    let abortListener = null;
    if (init?.signal) {
        if (init.signal.aborted) {
            controller.abort();
        } else {
            abortListener = () => controller.abort();
            init.signal.addEventListener('abort', abortListener, { once: true });
        }
    }
    try {
        return await fetch(url, { ...init, signal: controller.signal });
    } finally {
        clearTimeout(timeout);
        if (init?.signal && abortListener) {
            init.signal.removeEventListener('abort', abortListener);
        }
    }
}

function stripHtml(text) {
    return String(text || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
}

function normalizeGdeltDate(value) {
    const raw = String(value || '').trim();
    if (!/^\d{14}$/.test(raw)) return raw;
    return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}T${raw.slice(8, 10)}:${raw.slice(10, 12)}:${raw.slice(12, 14)}Z`;
}

function getSerperApiKey() {
    return String(process.env.SERPER_API_KEY || process.env.SERPER_KEY || '').trim();
}

function getExaApiKey() {
    // Only a real Exa key may ever be sent to api.exa.ai. Gateway tokens
    // are a different credential for a different host (see below).
    return String(process.env.EXA_API_KEY || process.env.EXA_KEY || '').trim();
}

function getAiGatewayToken() {
    return String(process.env.AI_GATEWAY_TOKEN || process.env.VERCEL_AI_GATEWAY_TOKEN || process.env.GATEWAY_TOKEN || '').trim();
}

/**
 * The configured AI-gateway Exa endpoint, or '' when unset/invalid.
 * A gateway URL pointing at exa.ai is rejected outright: the gateway
 * token must never be sent to Exa's own hosts, however it is configured.
 */
function getAiGatewayExaUrl(value = process.env.AI_GATEWAY_EXA_URL) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    try {
        const url = new URL(raw);
        const host = url.hostname.toLowerCase();
        if (host === 'exa.ai' || host.endsWith('.exa.ai')) return '';
        const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1';
        if (url.protocol !== 'https:' && !(isLocal && url.protocol === 'http:')) return '';
        return url.toString();
    } catch {
        return '';
    }
}

/**
 * Resolve how (and whether) the Exa provider may run, without exposing
 * any secret value:
 *  - gateway token + valid gateway URL -> 'gateway' mode; the token is
 *    sent only to that URL, and no Exa key is sent there either.
 *  - Exa key (with or without a gateway token) -> 'exa' mode against
 *    api.exa.ai with only the Exa key.
 *  - gateway token but no/invalid gateway URL and no Exa key ->
 *    disabled with a diagnostic; no request is made. Previously the
 *    gateway token fell back to being sent to api.exa.ai as an
 *    x-api-key/Bearer credential, leaking it to a third party.
 */
export function resolveExaSearchConfig(env = process.env) {
    const exaKey = String(env?.EXA_API_KEY || env?.EXA_KEY || '').trim();
    const gatewayToken = String(env?.AI_GATEWAY_TOKEN || env?.VERCEL_AI_GATEWAY_TOKEN || env?.GATEWAY_TOKEN || '').trim();
    const gatewayUrlRaw = String(env?.AI_GATEWAY_EXA_URL || '').trim();
    const gatewayUrl = gatewayToken && gatewayUrlRaw ? getAiGatewayExaUrl(gatewayUrlRaw) : '';
    if (gatewayToken && gatewayUrl) {
        return { enabled: true, mode: 'gateway', endpoint: gatewayUrl, diagnostic: '' };
    }
    if (exaKey) {
        return { enabled: true, mode: 'exa', endpoint: EXA_SEARCH_URL, diagnostic: '' };
    }
    if (gatewayToken) {
        return {
            enabled: false,
            mode: null,
            endpoint: '',
            diagnostic: gatewayUrlRaw
                ? 'exa_disabled_invalid_gateway_url'
                : 'exa_disabled_gateway_token_without_gateway_url'
        };
    }
    return { enabled: false, mode: null, endpoint: '', diagnostic: '' };
}

export function isExaSearchConfigured() {
    return resolveExaSearchConfig().enabled;
}

/**
 * Include the provider in a stage when it can run, or when it is
 * disabled only by the gateway-token misconfiguration, so the skip
 * surfaces as a diagnostic instead of silently vanishing. searchExa
 * itself makes no request in the disabled case.
 */
function shouldIncludeExaProvider() {
    const config = resolveExaSearchConfig();
    return config.enabled || Boolean(config.diagnostic);
}

function getGeminiApiKey(customKey = '') {
    return String(customKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
}

function hasGeminiKey(customKey = '') {
    return Boolean(getGeminiApiKey(customKey));
}

function getSerperKeyFingerprint() {
    const key = getSerperApiKey();
    if (!key) return '';
    return createHash('sha256').update(key).digest('hex').slice(0, 10);
}

function clampInt(value, fallback, min, max) {
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

export const __test = {
    liveSearchDisabledResponse: LIVE_SEARCH_DISABLED_RESPONSE,
    createSerperStatusError,
    getSerperKeyFingerprint,
    normalizeSerperResults,
    normalizeExaResults,
    searchExa,
    resolveExaSearchConfig,
    isExaSearchConfigured,
    runVerifiedWebSearch,
    runEvidenceFirstWebRag,
    searchGoogleNewsRss,
    decodeGoogleNewsUrl,
    searchYahooNewsRss,
    searchWorldWireRss,
    crawlArticleBody,
    extractCleanArticleText,
    enrichSearchResultsWithDeepCrawl,
    searchGdeltNews,
    searchWikidata,
    searchReddit,
    searchGovernmentRole,
    parseGovernmentRoleQuery,
    parseStructuredDateWindow,
    roleClaimOverlapsWindow,
    normalizeGovernmentRoleBindings,
    isValidCitationSource,
    buildSourceDerivedAnswer,
    validateClaimTemporalStatus,
    isCurrentStateQuery,
    hasObviousRagConflict,
    discoverOfficialSourceCandidates,
    fetchWikidataOfficialUrls,
    isOfficialGovernmentUrl,
    extractOfficialCurrentRoleEvidence,
    parseDiscoveryFactQuery,
    isDiscoveryAnswerSource,
    rankSources,
    searchPublicSources,
    searchWikipedia,
    extractSearchTargetQuery,
    buildSearchQueryRewrite,
    resolveRetrievalRoute,
    classifyRetrievalDecision,
    classifyDeterministicRetrievalIntent,
    classifyRetrievalIntentWithGemini,
    buildDeterministicSearchQueries,
    buildWebRagQueryPhases,
    evaluateWebRagEvidence,
    isCurrentTopicSearchQuery,
    isRelatedCurrentTopicSource,
    isRelatedToQuery,
    buildGeminiSearchPlan,
    enhanceResultsWithGemini,
    isTrustedLiveSource,
    routeMessage,
    runCachedLatestSearch,
    callGeminiJson,
    searchGeminiGrounding,
    parseGeminiGroundingResponse,
    isTechnicalDocumentationQuery,
    scoreSearchResult,
    distillSearchQuery,
    extractComparisonEntities,
    decomposeMultiPartQuery,
    cleanSubQueryClause,
    extractTopicAnchors,
    MCP_TOOL_DEFINITIONS,
    normalizeSearchQuery,
    planDynamicSearchQueries,
    handleStreamingWebRag,
    extractQuestionAspect,
    stripInlineCitationMarkers,
    resolveContextualFollowUpQuery,
    needsContextualReformulation,
    cleanReformulatedSearchQuery,
    reformulateQueryWithGroq,
    deriveTopicPhrase,
    isExplicitTopicShift,
    isStandaloneInvariant,
    deriveEpistemicLedger,
    buildHierarchicalFacetQuery,
    BOILERPLATE_ENTITIES,
    getCircuitBreakerDebugState
};

export { getCircuitBreakerDebugState };
