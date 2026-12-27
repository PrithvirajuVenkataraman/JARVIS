export function textToEmbeddingVector(text, dim = 512) {
    const v = new Float32Array(dim);
    const tokens = String(text || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return v;
    for (const token of tokens) {
        let h1 = 0x811c9dc5;
        let h2 = 0x5bd1e995;
        for (let i = 0; i < token.length; i++) {
            const code = token.charCodeAt(i);
            h1 ^= code;
            h1 = Math.imul(h1, 0x01000193);
            h2 ^= code;
            h2 = Math.imul(h2, 0x5bd1e995);
        }
        const idx1 = Math.abs(h1) % dim;
        const idx2 = Math.abs(h2) % dim;
        v[idx1] += 1.0;
        v[idx2] += 0.5;
        if (token.length >= 4) {
            for (let i = 0; i < token.length - 2; i++) {
                const trigram = token.slice(i, i + 3);
                let th = 0;
                for (let j = 0; j < trigram.length; j++) th = (th * 31 + trigram.charCodeAt(j)) | 0;
                v[Math.abs(th) % dim] += 0.2;
            }
        }
    }
    let norm = 0;
    for (let i = 0; i < dim; i++) norm += v[i] * v[i];
    norm = Math.sqrt(norm);
    if (norm > 0) {
        for (let i = 0; i < dim; i++) v[i] /= norm;
    }
    return v;
}

export function vectorCosineSimilarity(a, b) {
    let dot = 0;
    for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
    return dot;
}

const ROUTES = Object.freeze(['llm', 'cached_latest', 'live_required', 'clarify']);

const STABLE_KNOWLEDGE_VECTOR = textToEmbeddingVector('conceptual exposition didactic explanation algorithmic implementation programming mathematical proof analytical derivation linguistic creative composition tutorial timeless definition meaning poem story algorithm programming');
const SQL_GENERATION_VECTOR = textToEmbeddingVector('structured query language relational database schema relational algebra select query statement table column sql syntax');
const UNSUPPORTED_LIVE_VECTOR = textToEmbeddingVector('hyperlocal store inventory current in-stock nearby physical retail merchant opening hours');
const CHANGING_FACT_VECTOR = textToEmbeddingVector('dated event outcome tournament winner executive leadership champion ranking valuation release tenure');
const REVIEW_COMPARE_VECTOR = textToEmbeddingVector('consumer product comparison assessment benchmark evaluation specifications availability market valuation reviews');

const CATEGORY_PATTERNS = Object.freeze([
    {
        category: 'web_search',
        route: 'live_required',
        reason: 'explicit_or_current_topic_search_requires_web_sources',
        pattern: /\b(?:search(?:\s+the\s+web)?|web\s+search|lookup|find\s+online)\b/i,
        vector: textToEmbeddingVector('search lookup browse web sources internet online documents find articles')
    },
    {
        category: 'weather',
        route: 'live_required',
        reason: 'weather_requires_live_source',
        pattern: /\b(?:weather|temperature|forecast|rain|snow|storm|humidity|climate|precipitation)\b/i,
        vector: textToEmbeddingVector('weather temperature forecast rain snow atmospheric climate conditions precipitation meteorology')
    },
    {
        category: 'crypto',
        route: 'live_required',
        reason: 'crypto_price_requires_live_source',
        pattern: /\b(?:crypto|cryptocurrency|blockchain|token|coin)\b/i,
        vector: textToEmbeddingVector('cryptocurrency blockchain digital currency pricing market exchange rate tokens quotes digital assets')
    },
    {
        category: 'finance',
        route: 'live_required',
        reason: 'market_price_requires_live_source',
        pattern: /\b(?:price|stock|stocks|shares?|ticker|exchange\s+rate|forex|currency|market\s+cap)\b/i,
        vector: textToEmbeddingVector('market price quote trading exchange currency valuation shares ticker')
    },
    {
        category: 'sports',
        route: 'live_required',
        reason: 'sports_updates_require_live_source',
        pattern: /\b(?:score|match|game|fixture|standings|tournament|championship|league|cricket|football|soccer|tennis|racing)\b/i,
        vector: textToEmbeddingVector('athletic tournament match game championship standings competition score league athletics results')
    },
    {
        category: 'disasters',
        route: 'live_required',
        reason: 'disaster_updates_require_live_source',
        pattern: /\b(?:earthquake|wildfire|flood|cyclone|hurricane|typhoon|tsunami|volcano|disaster|calamity)\b/i,
        vector: textToEmbeddingVector('emergency natural disaster hazard evacuation severe alert crisis catastrophe warning')
    },
    {
        category: 'conflicts_geopolitics',
        route: 'live_required',
        reason: 'geopolitical_conflict_requires_live_source',
        pattern: /\b(?:war|conflict|ceasefire|invasion|sanctions|treaty|geopolitics|hostilities)\b/i,
        vector: textToEmbeddingVector('geopolitics international relations armed diplomacy sovereignty treaty statecraft hostilities')
    },
    {
        category: 'space_science',
        route: 'live_required',
        reason: 'space_updates_require_live_source',
        pattern: /\b(?:rocket|telescope|astronomy|satellite|spaceflight|space\s+(?:agency|mission|launch))\b/i,
        vector: textToEmbeddingVector('astronomy space exploration orbital astrophysics launch celestial planetary missions aerospace')
    },
    {
        category: 'technology',
        route: 'live_required',
        reason: 'tech_updates_require_live_source',
        pattern: /\b(?:hardware|software|processor|semiconductor|chip|gpu|cpu|ai\s+model|llm|technology|tech\s+news|open\s+source|startup)\b/i,
        vector: textToEmbeddingVector('computing technology hardware software architecture processors semiconductor devices breakthrough releases ai startups')
    },
    {
        category: 'vehicles',
        route: 'live_required',
        reason: 'vehicle_specs_recalls_and_news_require_live_source',
        pattern: /\b(?:car|cars|vehicle|vehicles|suv|sedan|truck|motorcycle|ev|electric\s+vehicle|hybrid|mpg|horsepower|recall|safety\s+rating|automotive|motorsport)\b/i,
        vector: textToEmbeddingVector('automobile car vehicle suv truck sedan motorcycle electric vehicle fuel economy horsepower safety rating recall automotive')
    },
    {
        category: 'transportation_itineraries',
        route: 'live_required',
        reason: 'transportation_or_itinerary_requires_live_routing_and_guides',
        pattern: /\b(?:itinerary|itineraries|day\s+trip|days\s+in|plan\s+a?\s*trip|travel\s+plan|route\s+from|how\s+to\s+get\s+(?:from|to)|public\s+transit|metro|subway|train|railway|bus\s+route|airport\s+transfer|flight\s+route|transportation)\b/i,
        vector: textToEmbeddingVector('travel itinerary multi day trip route transport transit metro train bus airport flight navigation schedule')
    },
    {
        category: 'history',
        route: 'live_required',
        reason: 'historical_lookup_uses_archival_sources',
        pattern: /\b(?:history\s+of|historical|ancient|medieval|dynasty|empire|revolution|treaty\s+of|world\s+war|century|colonial|archaeolog)\b/i,
        vector: textToEmbeddingVector('historical archive treaty dynasty civilization empire ancient medieval revolution chronology primary source')
    },
    {
        category: 'government',
        route: 'live_required',
        reason: 'government_current_fact_requires_public_source',
        pattern: /\b(?:government|ministry|minister|president|governor|mayor|parliament|election|cabinet|administration|ceo)\b/i,
        vector: textToEmbeddingVector('prime minister president governor mayor minister civic leadership official tenure government parliament cabinet elections executive ceo')
    },
    {
        category: 'tourism_food_places',
        route: 'live_required',
        reason: 'place_or_travel_request_needs_location_source',
        pattern: /\b(?:tourism|tourist|travel|attractions?|hotel|places\s+to\s+visit)\b/i,
        vector: textToEmbeddingVector('travel tourism geography destination lodging heritage hospitality landmarks attractions places')
    },
    {
        category: 'technical_documentation',
        route: 'live_required',
        reason: 'technical_documentation_and_software_release_requires_web_sources',
        pattern: /\b(?:release\s+notes|changelog|what(?:'s|\s+is)\s+new|version\s+changes?|api\s+docs?|documentation|official\s+docs?|whatsnew|what\s+changed\s+in|(?:latest|previous|current|newest|stable)\s+(?:release|version)|(?:release|version)\s+of\s+[a-z0-9_.-]+)\b/i,
        vector: textToEmbeddingVector('software release notes changelog version changes documentation api docs what is new features deprecations stable release')
    },
    {
        category: 'news',
        route: 'live_required',
        reason: 'freshness_news_query_live',
        pattern: /\b(?:news|headline|press\s+release|breaking(?:\s+news)?|top\s+stories|bulletin|current\s+events)\b/i,
        vector: textToEmbeddingVector('breaking journalism reporting periodic publications announcements press releases news updates dispatches current events')
    }
]);

const LLM_PATTERNS = Object.freeze([
    { test: (t) => vectorCosineSimilarity(textToEmbeddingVector(t), STABLE_KNOWLEDGE_VECTOR) >= 0.16 }
]);

const UNSUPPORTED_FREE_LIVE_PATTERNS = Object.freeze([
    { test: (t) => vectorCosineSimilarity(textToEmbeddingVector(t), UNSUPPORTED_LIVE_VECTOR) >= 0.28 }
]);

export function classifyFreeLiveIntent(message) {
    const text = normalizeMessage(message);
    if (!text) return strictRoute('clarify', 'clarify', 0.2, ['empty_message']);

    const queryVec = textToEmbeddingVector(text);
    const sqlSim = vectorCosineSimilarity(queryVec, SQL_GENERATION_VECTOR);
    if (sqlSim >= 0.28 || /\b(?:SELECT\s+.+\s+FROM|INSERT\s+INTO|CREATE\s+TABLE)\b/i.test(text) || (/\b(?:sql|database)\b/i.test(text) && /\b(?:table|schema|query|column)\b/i.test(text))) {
        return strictRoute('llm', 'sql_generation', 0.99, ['sql_query_generation_request']);
    }

    if (isExplicitSearchCommand(text)) {
        return strictRoute('live_required', 'web_search', 0.88, ['explicit_or_product_search_requires_web_sources']);
    }

    for (const pattern of UNSUPPORTED_FREE_LIVE_PATTERNS) {
        if (pattern.test(text)) {
            return strictRoute('live_required', 'unsupported_free_live', 0.82, ['no_durable_free_source']);
        }
    }

    for (const entry of CATEGORY_PATTERNS.slice(1)) {
        if (entry.pattern.test(text)) {
            return strictRoute(entry.route, entry.category, 0.88, [entry.reason]);
        }
    }

    for (const entry of CATEGORY_PATTERNS.slice(1)) {
        if (vectorCosineSimilarity(queryVec, entry.vector) >= 0.28) {
            return strictRoute(entry.route, entry.category, 0.82, [entry.reason]);
        }
    }

    if (isImplicitCurrentTopicSearch(text)) {
        return strictRoute('live_required', 'web_search', 0.82, ['current_topic_search_requires_web_sources']);
    }

    if (isDatedChangingFactSearch(text)) {
        return strictRoute('live_required', 'web_search', 0.84, ['dated_changing_fact_requires_public_source']);
    }

    const stableScore = vectorCosineSimilarity(queryVec, STABLE_KNOWLEDGE_VECTOR);
    if (stableScore >= 0.16) {
        return strictRoute('llm', 'stable_knowledge', Math.min(0.9, Math.max(0.42, stableScore)), ['default_or_stable_knowledge']);
    }
    return strictRoute('llm', 'stable_knowledge', 0.42, ['default_or_stable_knowledge']);
}

export function routeMessage(message) {
    const route = classifyFreeLiveIntent(message);
    return {
        route: route.route,
        confidence: route.confidence,
        reasons: route.reasons
    };
}

function strictRoute(route, category, confidence, reasons) {
    const normalizedRoute = ROUTES.includes(route) ? route : 'clarify';
    return {
        route: normalizedRoute,
        category: String(category || normalizedRoute),
        confidence: Number(confidence.toFixed(2)),
        reasons: Array.isArray(reasons) ? reasons.map(String).slice(0, 4) : []
    };
}

function normalizeMessage(message) {
    return String(message || '').replace(/\s+/g, ' ').trim().slice(0, 500);
}

function isExplicitSearchCommand(text) {
    return CATEGORY_PATTERNS[0].pattern.test(text);
}

function isImplicitCurrentTopicSearch(text) {
    const normalized = normalizeMessage(text);
    const qVec = textToEmbeddingVector(normalized);
    return vectorCosineSimilarity(qVec, REVIEW_COMPARE_VECTOR) >= 0.18;
}

function isDatedChangingFactSearch(text) {
    const normalized = normalizeMessage(text);
    if (!hasDateWindowSignal(normalized)) return false;
    if (/\b(?:won|winner|champion|champions|ranking|standings|release|price|tenure|election|movie|film|song|album)\b/i.test(normalized)) {
        return true;
    }
    const qVec = textToEmbeddingVector(normalized);
    return vectorCosineSimilarity(qVec, CHANGING_FACT_VECTOR) >= 0.14;
}

function hasDateWindowSignal(text) {
    return /\b(?:\d{4}|\d{1,4}[-/.]\d{1,2}[-/.]\d{2,4}|\p{L}{3,9}\s+\d{1,2},?\s+\d{4})\b/u.test(String(text || ''));
}

export const __test = {
    CATEGORY_PATTERNS,
    LLM_PATTERNS,
    UNSUPPORTED_FREE_LIVE_PATTERNS,
    isDatedChangingFactSearch,
    hasDateWindowSignal,
    isImplicitCurrentTopicSearch
};
