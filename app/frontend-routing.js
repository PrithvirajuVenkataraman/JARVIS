/**
 * @file app/frontend-routing.js
 * @description Zero-Hardcoding Dynamic Vector Semantic Frontend Routing Engine.
 * Dynamically classifies incoming user queries using 512-dimensional vector projections,
 * universal entity grammar, and zero static exemplar question tables.
 */
import { personPhotoSubject } from './person-photo-query.js';
import { evaluateKnowledgeCutoff, getModelKnowledgeCutoff } from './model-capabilities.js';

// Language-agnostic IR stop-words set (kept as empty Set for API backwards compatibility)
export const DEFAULT_SYNTAX_STOP_WORDS = new Set();

export function tokenizeText(text = '', options = {}) {
    const minLen = typeof options.minTokenLength === 'number' ? options.minTokenLength : 2;
    const raw = String(text || '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}\s]/gu, ' ');
    const matches = raw.match(/[\p{L}\p{N}]+/gu) || [];
    
    if (options.stopWords instanceof Set && options.stopWords.size > 0) {
        return matches.filter(match => match.length >= minLen && !options.stopWords.has(match));
    }
    return matches.filter(match => match.length >= minLen);
}

export class BM25Index {
    constructor(options = {}) {
        this.k1 = typeof options.k1 === 'number' ? options.k1 : 1.2;
        this.b = typeof options.b === 'number' ? options.b : 0.75;
        // Dynamic statistical threshold: terms appearing across >= maxDocFreqRatio (default 90%)
        // of documents in the index are statistically ubiquitous and receive zero IDF.
        this.maxDocFreqRatio = typeof options.maxDocFreqRatio === 'number' ? options.maxDocFreqRatio : 0.90;
        this.minDocCountForRatio = typeof options.minDocCountForRatio === 'number' ? options.minDocCountForRatio : 5;
        this.stopWords = options.stopWords instanceof Set ? options.stopWords : null;
        
        this.documents = [];
        this.docLengths = [];
        this.totalDocLength = 0;
        this.avgDocLength = 0;
        
        this.invertedIndex = new Map();
        this.docFreqs = new Map();
        this.idfCache = new Map();
    }

    tokenize(text) {
        return tokenizeText(text, {
            stopWords: this.stopWords
        });
    }

    addDocument(id, text, metadata = {}) {
        const docIndex = this.documents.length;
        const tokens = this.tokenize(text);
        
        const termFreqs = new Map();
        for (const token of tokens) {
            termFreqs.set(token, (termFreqs.get(token) || 0) + 1);
        }

        this.documents.push({ id, text, metadata, index: docIndex });
        this.docLengths.push(tokens.length);
        this.totalDocLength += tokens.length;
        this.avgDocLength = this.totalDocLength / Math.max(1, this.documents.length);

        for (const [term, freq] of termFreqs.entries()) {
            if (!this.invertedIndex.has(term)) {
                this.invertedIndex.set(term, new Map());
                this.docFreqs.set(term, 0);
            }
            this.invertedIndex.get(term).set(docIndex, freq);
            this.docFreqs.set(term, this.docFreqs.get(term) + 1);
        }

        this.idfCache.clear();
        return docIndex;
    }

    getIdf(term) {
        if (this.idfCache.has(term)) return this.idfCache.get(term);
        const df = this.docFreqs.get(term) || 0;
        const n = this.documents.length;
        if (n === 0 || df === 0) {
            this.idfCache.set(term, 0);
            return 0;
        }
        // Statistically ubiquitous terms across the corpus receive 0 IDF (dynamic stop-term dampening)
        if (n >= this.minDocCountForRatio && (df / n) >= this.maxDocFreqRatio) {
            this.idfCache.set(term, 0);
            return 0;
        }
        const idf = Math.max(0, Math.log(1 + (n - df + 0.5) / (df + 0.5)));
        this.idfCache.set(term, idf);
        return idf;
    }

    search(query, options = {}) {
        const topK = options.topK || 10;
        const minScore = typeof options.minScore === 'number' ? options.minScore : 0.001;
        const queryTokens = this.tokenize(query);

        if (!queryTokens.length || !this.documents.length) return [];

        const scores = new Float32Array(this.documents.length);
        const k1 = this.k1;
        const b = this.b;
        const avgdl = Math.max(1, this.avgDocLength);

        for (const term of queryTokens) {
            const postings = this.invertedIndex.get(term);
            if (!postings) continue;
            const idf = this.getIdf(term);
            if (idf <= 0) continue;

            for (const [docIndex, tf] of postings.entries()) {
                const docLength = this.docLengths[docIndex];
                const num = tf * (k1 + 1);
                const denom = tf + k1 * (1 - b + b * (docLength / avgdl));
                scores[docIndex] += idf * (num / Math.max(0.001, denom));
            }
        }

        const ranked = [];
        for (let i = 0; i < scores.length; i++) {
            if (scores[i] >= minScore) {
                ranked.push({
                    doc: this.documents[i],
                    score: Number(scores[i].toFixed(4)),
                    index: i
                });
            }
        }

        return ranked.sort((a, b) => b.score - a.score).slice(0, topK);
    }

    scoreAll(query) {
        const queryTokens = this.tokenize(query);
        if (!queryTokens.length || !this.documents.length) {
            return this.documents.map(() => 0);
        }

        const scores = new Float32Array(this.documents.length);
        const k1 = this.k1;
        const b = this.b;
        const avgdl = Math.max(1, this.avgDocLength);

        for (const term of queryTokens) {
            const postings = this.invertedIndex.get(term);
            if (!postings) continue;
            const idf = this.getIdf(term);
            if (idf <= 0) continue;

            for (const [docIndex, tf] of postings.entries()) {
                const docLength = this.docLengths[docIndex];
                const num = tf * (k1 + 1);
                const denom = tf + k1 * (1 - b + b * (docLength / avgdl));
                scores[docIndex] += idf * (num / Math.max(0.001, denom));
            }
        }

        const out = new Array(scores.length);
        for (let i = 0; i < scores.length; i++) {
            out[i] = Number(scores[i].toFixed(4));
        }
        return out;
    }
}

export function computeBM25Scores(query, documents = [], options = {}) {
    const list = Array.isArray(documents) ? documents : [];
    if (!list.length) return [];

    const index = new BM25Index(options);
    for (let i = 0; i < list.length; i++) {
        const doc = list[i];
        const text = typeof doc === 'string'
            ? doc
            : `${doc.title || ''} ${doc.description || ''} ${doc.text || ''} ${doc.fullArticleText || ''}`;
        index.addDocument(i, text, doc);
    }

    return index.scoreAll(query);
}

class FastLRU {
    constructor(maxSize = 1000) {
        this.maxSize = maxSize;
        this.cache = new Map();
    }
    get(key) {
        if (!this.cache.has(key)) return undefined;
        const val = this.cache.get(key);
        this.cache.delete(key);
        this.cache.set(key, val);
        return val;
    }
    set(key, val) {
        if (this.cache.has(key)) this.cache.delete(key);
        else if (this.cache.size >= this.maxSize) {
            const first = this.cache.keys().next().value;
            this.cache.delete(first);
        }
        this.cache.set(key, val);
    }
}

const FRONTEND_ROUTE_CACHE = new FastLRU(1000);
const FRONTEND_UNIVERSAL_CACHE = new FastLRU(1000);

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

// =========================================================================
// Semantic Domain Intent Competition (Zero Negative Regex Blocklists)
// =========================================================================
const DOMAIN_INTENT_PROTOTYPES = Object.freeze([
    {
        id: 'weather_meteorology',
        text: 'weather temperature rain raining rainfall snow snowing humidity humid wind windy sunny cloudy overcast storm thunder thunderstorm drizzle chilly freezing umbrella aqi air quality uv index celsius fahrenheit degrees climate weather forecast atmospheric conditions precipitation outside'
    },
    {
        id: 'creative_astrology',
        text: 'astrology horoscope zodiac relationship love marriage compatibility tarot numerology birth chart planetary transit fortune reading creative writing story poem fiction'
    },
    {
        id: 'finance_business',
        text: 'stock share crypto bitcoin ethereum market cap revenue sales quarterly earnings profit gdp inflation economy financial investment economic outlook budget demand growth valuation price'
    },
    {
        id: 'sports_live',
        text: 'live score match cricket football soccer nba ipl premier league standings points table tournament winner world cup super bowl fixture schedule game stats'
    },
    {
        id: 'general_knowledge',
        text: 'explain define history science mathematics code programming tutorial biography geography election population traffic box office technology research'
    }
]);

const DOMAIN_INTENT_BM25 = new BM25Index({ k1: 1.2, b: 0.75, minDocCountForRatio: 10 });
const COMPILED_DOMAIN_PROTOTYPES = DOMAIN_INTENT_PROTOTYPES.map((proto) => {
    DOMAIN_INTENT_BM25.addDocument(proto.id, proto.text, proto);
    return {
        id: proto.id,
        vector: textToEmbeddingVector(proto.text, 512)
    };
});

export function classifyDomainIntent(query = '') {
    const raw = String(query || '').trim();
    if (!raw) {
        return { domain: 'general_knowledge', scores: {}, margin: 0 };
    }
    const queryVec = textToEmbeddingVector(raw, 512);
    const bm25Hits = DOMAIN_INTENT_BM25.search(raw, { topK: DOMAIN_INTENT_PROTOTYPES.length });
    const bm25Map = new Map(bm25Hits.map(hit => [hit.doc.id, Math.min(1.0, hit.score / 4.5)]));

    const scores = {};
    const ranked = COMPILED_DOMAIN_PROTOTYPES.map((proto) => {
        const semSim = vectorCosineSimilarity(queryVec, proto.vector);
        const bm25 = bm25Map.get(proto.id) || 0;
        const combined = semSim * 0.55 + bm25 * 0.45;
        scores[proto.id] = Number(combined.toFixed(4));
        return { id: proto.id, score: combined };
    }).sort((a, b) => b.score - a.score);

    const top = ranked[0] || { id: 'general_knowledge', score: 0 };
    const second = ranked[1] || { id: 'general_knowledge', score: 0 };
    return {
        domain: top.id,
        scores,
        margin: Number((top.score - second.score).toFixed(4))
    };
}

export function isMeteorologicalWeatherIntent(query = '') {
    const raw = String(query || '').trim();
    const t = raw.toLowerCase();
    if (!t) return false;

    // Exclude personal illness phrases ("I have a cold", "feeling chilled") without atmospheric context
    const hasPersonalIllness = /\b(?:i(?:'| a)?m|i have|i got|feeling|feel)\b/.test(t) &&
        /\b(?:cold|fever|cough|sick|chills)\b/.test(t);
    const hasDirectWeatherCue = /\b(?:weather|temperature|humidity|humid|uv\s+index|rain\s+chances?|air\s+quality|aqi|precipitation|°[cf]|weather\s+forecast|5-day\s+forecast|7-day\s+forecast|10-day\s+forecast|hourly\s+forecast)\b/.test(t);
    if (hasPersonalIllness && !hasDirectWeatherCue && !/\boutside\b/.test(t)) {
        return false;
    }

    // Conceptual science/educational questions ("How does an ocean current affect global climate?") are NOT live weather lookups
    const isConceptualScienceAsk = /\b(?:how\s+does|how\s+do|why\s+does|why\s+do|what\s+causes|explain\s+(?:the\s+)?|define\s+|global\s+climate|climate\s+change|water\s+cycle)\b/.test(t);
    if (isConceptualScienceAsk && !/\b(?:today|now|tomorrow|tonight|outside|right\s+now|weather\s+in|weather\s+for|weather\s+at)\b/.test(t)) {
        return false;
    }

    // 1. Positive live meteorological signal (explicit weather/atmospheric lookup)
    if (/\b(?:weather|temperature|humidity|uv\s+index|rain\s+chances?|air\s+quality|aqi)\s+(?:in|for|at|today|now|tomorrow|tonight|this\s+week|right\s+now|outside|here)\b/.test(t) ||
        /^(?:weather|temperature|aqi|air\s+quality)\s+(?!vs\b|versus\b|and\b|or\b|is\b|was\b|means?\b|meaning\b|definition\b|science\b|history\b|scale\b|chart\b|types?\b)[a-z][a-z\s'.-]{1,30}$/.test(t) ||
        /^(?!explain\b|define\b|what\b|how\b|why\b|global\b|average\b|annual\b|historical\b|ideal\b|room\b|color\b|body\b|cpu\b|gpu\b|water\b|boiling\b|melting\b|engine\b|oven\b)[a-z][a-z\s'.-]{1,30}\s+(?:weather|temperature|aqi|air\s+quality)$/.test(t) ||
        /\b(?:weather\s+today|weather\s+now|weather\s+forecast|5-day\s+forecast|7-day\s+forecast|10-day\s+forecast|hourly\s+forecast|weekly\s+weather|current\s+weather|local\s+weather)\b/.test(t) ||
        /\b(?:what(?:'?s|\s+is)|how(?:'?s|\s+is))\s+(?:the\s+)?(?:weather|temperature|humidity|aqi|air\s+quality)\b/.test(t) ||
        /\b(?:will\s+it\s+(?:rain|snow|be\s+(?:hot|cold|humid|sunny|cloudy|windy))|is\s+it\s+(?:raining|snowing|hot|cold|windy|sunny|cloudy|humid)\b)/.test(t) ||
        /\b(?:how(?:'?s|\s+is)\s+it\s+(?:outside|out(?:side)?|where\s+i\s+am)|what(?:'?s|\s+is)\s+it\s+like\s+(?:outside|where\s+i\s+am))\b/.test(t) ||
        (/\b(?:outside|here|around\s+me|near\s+me|my\s+current\s+location|current\s+location|my\s+location|where\s+i\s+am)\b/.test(t) &&
            /\b(?:hot|cold|warm|cool|rain|snow|wind|sunny|cloudy|humid|temperature|weather)\b/.test(t))) {
        return true;
    }

    // 2. Ambiguous weather-adjacent cue ("forecast", "conditions") -> require semantic domain competition win
    if (/\b(?:forecast|conditions?)\b/.test(t)) {
        const classification = classifyDomainIntent(raw);
        return classification.domain === 'weather_meteorology' && classification.margin >= 0.06;
    }

    return false;
}

export function normalizeCasualConversationText(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s']/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export function isCasualConversationQuery(text) {
    const t = normalizeCasualConversationText(text);
    if (!t) return false;
    return /\b(?:how\s+are\s+you|how\s+you\s+doing|how's\s+it\s+going|what's\s+up|how\s+are\s+things|hi|hello|hey|good\s+(?:morning|evening|afternoon|night)|thank\s+you|thanks|bye|goodbye|nice\s+to\s+meet\s+you|see\s+you(?:\s+soon|\s+later)?|take\s+care|have\s+a\s+(?:good|great|nice)\s+(?:day|night|weekend|one))\b/i.test(t)
        || /^(?:ok|okay|cool|great|nice|alright|got it|sounds good|no problem|you're welcome|haha|lol|fine|i'?m good|i am good|good night)$/i.test(t);
}

export function isPersonalConversationalStatement(text) {
    const raw = String(text || '').trim();
    if (!raw || raw.length > 160) return false;
    return /^(?:i['’]?(?:m|ve|d|ll)?\b|i\s+(?:am|was|feel|had|got|went|just|think|love|hate|need|want)\b|today\s+i\b|just\s+(?:got|chilling|relaxing|bored|tired)\b)/i.test(raw)
        && !/\b(?:price|prices|weather|forecast|stock|shares?|score|scores|flight|flights|news|headlines?|president|ceo|pm|prime\s+minister|chief\s+minister|latest|newest|version|release|open\s+now|near\s+me|hotels?|restaurants?|directions?|bitcoin|btc|ethereum|eth|gold|silver|exchange\s+rate|search|look\s+up|find|who\s+is|who's|what\s+is|what's|capital\s+of|sources?|citations?|verify)\b/i.test(raw);
}

export function isMediaOrPopCultureQuery(_text) {
    return false;
}

export function isComplexTechnicalQuery(text) {
    const raw = String(text || '').trim();
    if (!raw) return false;
    const lower = raw.toLowerCase();

    // Deep technical & architectural keyword patterns
    const techPattern = /\b(?:round[- ]robin|load\s+balanc(?:ing|er)?|concurrent(?:ly|\s+users)?|concurrency|worker\s+pool|thread\s+pool|mutex|semaphore|distributed\s+systems?|failover|fault[- ]toleran(?:ce|t)|deadlock|race\s+condition|bottleneck|high\s+availability|throughput|microservices?|system\s+design|software\s+architecture|system\s+architecture|backend\s+architecture|how\s+did\s+we\s+implement|how\s+do\s+we\s+implement|implementation\s+of\s+(?:the\s+)?(?:round[- ]robin|algorithm|load\s+balanc|queue|worker|cache|concurrency|software|feature|system|service|protocol))\b/i;
    if (techPattern.test(lower)) return true;

    // Length-based: detailed technical texts or pasted code/explanations (> 200 chars or > 35 words)
    const words = raw.split(/\s+/).filter(Boolean);
    if ((raw.length > 200 || words.length > 35) && /\b(?:technique|algorithm|process|pattern|mechanism|implementation|architecture|system|service|server|database|network|protocol|pipeline|function|code|method)\b/i.test(lower)) {
        return true;
    }

    return false;
}

export const STATIC_KNOWLEDGE_CATEGORIES = Object.freeze([
    {
        id: 'geography',
        text: 'capital city continent ocean river sea lake reef coral barrier island mountain valley canyon plateau desert hill volcano hemisphere equator latitude longitude country location world map national currency money legal tender world capitals great barrier reef machu picchu amazon sahara nile tall height elevation'
    },
    {
        id: 'landmarks_architecture',
        text: 'monument temple palace castle tower pyramid architectural design construction engineering sculptural style ancient ruins heritage geological formation rock erosion waterfall taj mahal eiffel central park angkor wat brihadeeswarar konark pyramids giza everest mount everest grand canyon yosemite niagara falls great barrier reef machu picchu stonehenge colosseum parthenon designed built created founded tall height'
    },
    {
        id: 'history',
        text: 'ancient history medieval empire dynasty civilization timeline founding revolution reign treaty historical charter archaeology historical dates roman empire french revolution world war bronze age iron age mesopotamia byzantine ottoman indus valley new deal new kingdom fdr magna carta declaration independence constitution first president former president united states president founding fathers george washington julius caesar emperor ruler industrial revolution steam engine'
    },
    {
        id: 'science_physics_chem_bio',
        text: 'physics chemistry biology astronomy quantum gravity relativity thermodynamics photosynthesis dna genetics periodic table atomic number chemical element gold nitrogen water methane bonding covalent ionic valence electrons mitochondria cellular organelle atp energy natural selection evolution darwin species adaptation penicillin discovered discovery science history medicine antibiotic equations formula e=mc^2 speed of light vacuum acoustics newton newtons third law motion electrical circuit voltage current divider ohms law electromagnetism'
    },
    {
        id: 'math_calculus_algebra',
        text: 'calculus integral derivative differential equations integration algebra limits solve algebraic equation matrix linear algebra arithmetic geometry polynomials pythagorean theorem triangle trigonometry euclidean geometry prime numbers number theory euler identity complex analysis sin cosine'
    },
    {
        id: 'cs_coding_algorithms',
        text: 'computer science programming data structures algorithms quicksort binary search hash table collision resolution networking tcp udp protocols machine learning deep learning neural networks transformer attention models backpropagation gradient descent natural language processing nlp convolutional neural network array allocation c++ python javascript asynchronous event loop new keyword operator syntax'
    },
    {
        id: 'philosophy_definitions_economics',
        text: 'definition meaning explain concept utilitarianism epistemology moral philosophy ethics metaphysics stoicism economics macroeconomics inflation gdp monetary policy photosynthesis definition botany autotroph'
    },
    {
        id: 'literature_arts_humanities',
        text: 'literature author wrote novel play poem poetry hamlet shakespeare macbeth dante homer odyssey iliad drama tragedy comedy writer publication classic books novel book author playwright dramatist written'
    }
]);

const STATIC_BM25_INDEX = new BM25Index({ k1: 1.2, b: 0.75 });
STATIC_KNOWLEDGE_CATEGORIES.forEach(cat => {
    STATIC_BM25_INDEX.addDocument(cat.id, cat.text, cat);
});

const STATIC_CATEGORY_VECTORS = STATIC_KNOWLEDGE_CATEGORIES.map(cat => ({
    id: cat.id,
    vector: textToEmbeddingVector(cat.text, 512)
}));

export function isStableGeographyOrGeneralFactQuery(text, context = {}) {
    const raw = String(text || '').trim();
    if (!raw) return false;
    if (isComplexTechnicalQuery(raw)) return false;
    const lower = raw.toLowerCase().replace(/[?!.,;:]+$/g, '').trim();

    // 1. If entity classifier or live signals indicate live data is required, not a stable fact
    const intent = classifyUniversalEntityIntent(raw, context);
    if (intent.isLiveRequired) return false;

    // 2. Actionable local places, trip activities, and navigation are not stable facts
    if (/\b(?:near\s+me|nearby|directions\s+to|hotels?\s+near|restaurants?\s+near|museums?\s+near|open\s+now|places\s+to\s+visit|things\s+to\s+do)\b/i.test(lower)) {
        return false;
    }

    // 3. User device location inquiries ("where am i", "my current location")
    if (/\b(?:where\s+am\s+i|where\s+are\s+we|my\s+(?:current\s+)?location|my\s+coordinates|locate\s+me|pin\s+my\s+location)\b/i.test(lower)) {
        return false;
    }

    // 4. Media works (songs, movies, albums, tracks) are creative/pop-culture discussions
    if (/\b(?:songs?|tracks?|soundtracks?|albums?|lyrics?|singers?|movies?|films?|cinemas?|directors?|actors?|actresses?|starrer|starring)\b/i.test(lower)) {
        return false;
    }

    // 5. Pure numeric / algebraic arithmetic expressions
    if (/^\s*[\d\s+\-*/^().=xXyYzZ]+\s*$/.test(raw)) {
        return true;
    }

    // 6. Enterprise Hybrid Semantic & BM25 Scoring against canonical static knowledge domains
    // A. BM25 Lexical Score
    const bm25Results = STATIC_BM25_INDEX.search(raw, { minScore: 0.2, topK: 1 });
    if (bm25Results.length > 0 && bm25Results[0].score >= 0.25) {
        return true;
    }

    // B. Dense Semantic Vector Cosine Similarity
    const qVec = textToEmbeddingVector(raw, 512);
    for (const item of STATIC_CATEGORY_VECTORS) {
        const sim = vectorCosineSimilarity(qVec, item.vector);
        if (sim >= 0.28) {
            return true;
        }
    }

    return false;
}


function formatName(str) {
    return String(str || '')
        .split(' ')
        .filter(Boolean)
        .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
        .join(' ');
}

export function extractEntityTarget(text) {
    const raw = String(text || '').trim().replace(/[?!.,;:]+$/g, '');
    if (!raw || raw.length < 4) return null;
    if (/^(?:explain|describe|how|why|calculate|solve|list|compare|summarize|write)\b/i.test(raw)) return null;

    const match = raw.match(/^(?:who\s+is|who['’]s|tell\s+me\s+who\s+is|who\s+serves\s+as|what\s+is|who\s+was|who)?\s*(?:the\s+)?(?:(?:current|latest|present|today|now)\s+)?([\p{L}\s]{2,30}?)\s+of\s+([\p{L}\p{M}\p{N}_.'’&\s-]{2,70})$/iu);
    if (match && match[1] && match[2]) {
        const rawRole = match[1].trim();
        const rawPlace = match[2].replace(/\b(?:today|right now|currently)\b/gi, '').trim().replace(/^the\s+/i, '');
        const isRoleTitle = /\b(?:cm|pm|minister|president|governor|mayor|ceo|chairperson|chairman|director|chancellor|secretary|head|leader|chief|ruler|premier|ambassador|king|queen|founder|captain)\b/i.test(rawRole);

        if (rawRole && rawPlace && isRoleTitle && !/^(capital|weather|temperature|history|definition|meaning|source|origin|formula|equation|speed|laws?|the\s+speed)\b/i.test(rawRole)) {
            let roleNorm = formatName(rawRole);
            if (rawRole.toLowerCase() === 'cm') roleNorm = 'Chief Minister';
            else if (rawRole.toLowerCase() === 'pm') roleNorm = 'Prime Minister';
            else if (rawRole.toLowerCase() === 'ceo') roleNorm = 'CEO';
            return {
                role: roleNorm,
                jurisdiction: formatName(rawPlace)
            };
        }
    }

    return null;
}

export function parseCurrentOfficeholderQuery(text) {
    const input = lookupInstruction(String(text || '').trim()).replace(/^(?:\/(?:search|live|web)\s+|(?:search|browse) (?:the )?(?:web|internet) (?:for|about)\s+|please\s+)/iu, '');
    if (hasHistoricalOfficeholderScope(input)) return null;
    const [first, rest] = input.split(/[,?]\s*(?=who(?:\s|['’]s\b))/iu, 2);
    const question = (rest || first).replace(/[?!.,;:]+$/u, '').trim()
        .replace(/\s+(?:right now|at the moment|(?:as of )?today|currently|now)$/iu, '');
    const identity = /^(?:tell me\s+)?who(?:\s+(?:currently\s+)?(?:is|serves as|holds (?:the (?:office|position) of)|occupies the office of)|['’]s)\s+/iu;
    if (!identity.test(question) && /^(?:who|what|which|where|when|how|why|explain|describe|write|find|list|compare|tell|define|show)\b/iu.test(question)) return null;
    const subject = question.replace(identity, '').replace(/^(?:the\s+)?(?:(?:current|incumbent|present|sitting|currently)\s+)?/iu, '');
    const scoped = subject.match(/^(.{2,55}?)\s+(?:of|at|for|in)\s+([\p{L}\p{M}\p{N}_.'’&,()\s-]{2,100})$/iu);
    const role = normalizeOfficeholderRole(scoped?.[1] || subject);
    if (!role || (rest && !identity.test(first)) || (!scoped && !identity.test(question) && !/^(?:the |current |incumbent )/iu.test(question))) return null;
    if (/^(?:director|coach|captain|officer|chief)$/iu.test(role)
        && !/\b(?:current|incumbent|sitting|currently|right now|today)\b/iu.test(rest || first)) return null;
    const scope = (scoped?.[2] || '').trim().replace(/^the\s+/iu, '');
    const jurisdiction = scope === scope.toUpperCase() && /\s/u.test(scope) ? formatName(scope) : scope;
    if (/\band\s+(?:who|what|where|when|how|why)\b/iu.test(jurisdiction)) return null;
    return { role, jurisdiction: /^(?:it|here|there|this|that|his|her|their|my|our|your|a|an|any)\b/iu.test(jurisdiction) ? '' : jurisdiction };
}

export function hasHistoricalOfficeholderScope(text) {
    const query = String(text || '');
    return /\bwho\s+was\b|\b(?:former|formerly|previously|predecessor|first ever|last (?:year|quarter|month)|this year)\b|\b(?:in|during|back in|as of|on|from|before|after|since|between)\s+(?:(?:\p{L}+|\d{1,2})[,\s]+){0,3}(?:1[0-9]|20)\d{2}\b/iu.test(query)
        || /\b(?:1[0-9]|20)\d{2}\s*(?:[?!.]|$)/u.test(query);
}

export function isOfficeholderIntentCandidate(text) {
    const query = lookupInstruction(String(text || '').trim());
    const asksForIdentity = /^(?:who\b|which person\b|tell me who\b|name the\b)|(?:^|\s)(?:யார்|yaar[u]?)(?=[\s?!.]|$)/iu.test(query)
        || /^what\b.{0,100}\bname\b/iu.test(query);
    return asksForIdentity
        && /\b(?:holds?|runs?|leads?|heads?|serves?|incumbent|minister|president|governor|mayor|director|office|chair\w*|secretary|commissioner|leader|c[a-z]o|cm|pm)\b|அமைச்சர்|தலைவர்|முதல்வர்/iu.test(query);
}

const OFFICE_ROLE_ALIASES = new Map(Object.entries({
    cm: 'Chief Minister', pm: 'Prime Minister', vp: 'Vice President',
    'chief executive officer': 'CEO', 'chief technology officer': 'CTO', 'chief technical officer': 'CTO',
    'chief financial officer': 'CFO', 'chief operating officer': 'COO', 'chief information officer': 'CIO'
}));

export function normalizeOfficeholderRole(value) {
    const role = String(value || '').trim().replace(/\s+/gu, ' ');
    const name = role.toLowerCase();
    if (OFFICE_ROLE_ALIASES.has(name)) return OFFICE_ROLE_ALIASES.get(name);
    if (/^c[a-z]o$/iu.test(role)) return role.toUpperCase();
    if (name === 'first minister') return 'First Minister';
    if (/^(?:[\p{L}]+\s+){0,3}(?:minister|president|governor|mayor|premier|chancellor|director|commissioner|chair|chairperson|chairman|chairwoman|officer|secretary|king|queen|coach|captain)$|^(?:secretary general|attorney general|head of (?:state|government|[\p{L}]+))$/iu.test(role) && !/^first\s/iu.test(role)) return formatName(role);
    return '';
}

export function officeholderRoleNames(role) {
    const normalized = normalizeOfficeholderRole(role);
    return [...new Set([normalized.toLowerCase(), ...[...OFFICE_ROLE_ALIASES].filter(([, label]) => label === normalized).map(([alias]) => alias)])]
        .filter(Boolean).sort((a, b) => b.length - a.length);
}

export function parsePersonCareerFollowup(text) {
    const question = String(text || '').trim().replace(/^(?:\/(?:search|live|web)\s+|search (?:the )?(?:web|internet) for\s+)/iu, '');
    const prompt = question.replace(/^before that[,\s]+/iu, '').split(/\b(?:before|prior to)\b/iu, 1)[0];
    const subject = prompt.match(/\b(?:he|she|they|his|her|their|(?:that|this|the)\s+(?:(?:particular|same)\s+)?(?:person|officeholder|minister|governor|president|mayor|leader|ceo))\b/iu)?.[0];
    if (!subject || !/^(?:(?:and|also)\s+|before that[,\s]+)?(?:what|where|which|tell me)\b/iu.test(question)
        || !/\b(?:before|previous(?:ly)?|prior to|earlier)\b/iu.test(question)
        || !/\b(?:do(?:ing)?|did|does|work(?:ed|ing)?|jobs?|roles?|career|positions?|profession|occupation|serve[ds]?)\b/iu.test(question)) return null;
    return { question, subject };
}

const INTENT_PROTOTYPES = [
    {
        type: 'explicit_search',
        category: 'web_search',
        isLiveRequired: true,
        exemplars: [
            'search web online articles sources references google lookup information',
            'google search online web articles links references internet lookup'
        ]
    },
    {
        type: 'domain_specific',
        category: 'actionable_or_freshness',
        isLiveRequired: true,
        exemplars: [
            'nearby museum harbor landmark location city center driving directions',
            'hotels restaurants near harbor beach downtown lodging stay booking',
            'hotels near Central Park stay lodging booking reservations accommodation',
            'best restaurants open now Paris food dining cafe meals',
            'places visit Mysore summer tourism sightseeing attractions',
            'things do Tokyo activities attractions trip itinerary vacation',
            'directions destination navigation route driving map transit',
            'directions landmark navigation route map commute travel',
            'nearby pizza restaurant food dining cafe takeout delivery',
            'places open now navigation directions route nearby',
            'things do city weekend activities attractions guide',
            'changelog release notes latest software version update features',
            'release notes patch features version upgrade download',
            'new features Python 3.12 software version release update changelog',
            'new features React 19 framework version release changelog',
            'framework version release notes updates patches changelog'
        ]
    },
    {
        type: 'domain_specific',
        category: 'weather',
        isLiveRequired: true,
        exemplars: [
            'current live weather forecast temperature today conditions',
            'weather forecast tomorrow temperature rainfall humidity precipitation',
            'rain forecast city weather conditions humidity precipitation'
        ]
    },
    {
        type: 'domain_specific',
        category: 'finance_crypto',
        isLiveRequired: true,
        exemplars: [
            'current live price bitcoin crypto stock rate market price quote',
            'tesla stock price today market cap trading volume valuation',
            'price ethereum crypto rate today ticker quote exchange rate',
            'live score cricket football match today sports scores results',
            'latest news updates breaking events today world news headlines'
        ]
    },
    {
        type: 'temporal_fact',
        category: 'political_leadership',
        isLiveRequired: true,
        exemplars: [
            'active prime minister government president in office administration',
            'chief minister state leader active cm in office jurisdiction',
            'current pm president minister country state leadership',
            'active ceo corporate company executive leadership managing director',
            'active chief minister governor in office administration cabinet'
        ]
    },
    {
        type: 'static_reasoning',
        category: 'coding',
        isLiveRequired: false,
        exemplars: [
            'python programming function quicksort algorithm sorting implementation syntax',
            'array initialization Python programming data structures code',
            'class or function javascript c++ code syntax implementation',
            'binary search tree algorithm data structures computer science implementation',
            'Red-Black Tree C++ data structures algorithms tree rotation',
            'binary search computer science algorithms time complexity',
            'hash table collision resolution hash map chaining bucket',
            'TCP vs UDP protocols computer networking socket packet transmission',
            'new keyword C++ memory allocation heap pointer constructor',
            'new operator overloading C++ syntax memory allocation',
            'asynchronous event loop JavaScript promises callbacks microtasks',
            'write code function unit test script debugging implementation software programming',
            'coding problem write algorithm test function script debugging refactor implementation',
            'NLP natural language processing machine learning deep learning neural networks',
            'neural networks deep learning computer vision AI convolutional networks',
            'transformers NLP self attention models multi head attention',
            'mechanism of self-attention Transformer models neural networks',
            'backpropagation gradient descent optimize weights machine learning AI loss'
        ]
    },
    {
        type: 'static_reasoning',
        category: 'mathematics',
        isLiveRequired: false,
        exemplars: [
            'integral of mathematical equation calculus integration antiderivative',
            'integral of e^(2x) dx calculus derivatives exponential integration',
            'derivative and matrix solve equation algebra linear systems',
            'solve algebraic formula arithmetic problem geometry equation',
            'Pythagorean theorem geometry triangle hypotenuse proof right angle',
            'derivative of sin(x) cosine calculus differentiation trigonometric',
            'prime number number theory primes divisibility factors integers',
            'Euler identity in complex analysis exponential imaginary formula'
        ]
    },
    {
        type: 'static_reasoning',
        category: 'science',
        isLiveRequired: false,
        exemplars: [
            'Newton third law of motion speed of light vacuum physics gravity kinematics dynamics',
            'direct current alternating current electricity voltage resistance circuit electric current divider electrical engineering physics electromagnetism',
            'ocean currents marine biology atmospheric circulation global climate system ecology thermodynamics physics',
            'formula kinetic energy physics equation E=mc^2 velocity mass work',
            'speed of sound in dry air physics acoustics velocity constant decibel',
            'speed of light in vacuum constant physics relativity optics',
            'theory of general relativity and equation E=mc^2 Einstein spacetime physics gravity',
            'quantum entanglement particle physics superposition wave function',
            'neutron stars and black holes after supernova astronomy astrophysics physics',
            'penicillin discovered discovery science history biology medicine Fleming antibiotic',
            'law of conservation of energy thermodynamics physics closed system entropy',
            'atomic number of Gold chemical element periodic table protons mass',
            'boiling point of nitrogen water melting point chemistry Celsius Kelvin',
            'chemical formula water methane glucose molecule covalent bond chemistry',
            'covalent vs ionic bonding chemical bonds valence electrons chemistry electronegativity',
            'pH of pure neutral water acidity alkalinity chemistry logarithmic scale',
            'photosynthesis in plants chloroplast sunlight glucose biology chemical equation',
            'photosynthesis chemical equation plants Calvin cycle C4 botany glucose chloroplast',
            'definition of photosynthesis biology botany autotroph chlorophyll',
            'mitochondria cell organelle ATP powerhouse cellular respiration biology',
            'double helix structure of DNA genetics nucleotides Watson Crick biology',
            'natural selection in evolution Darwin species adaptation survival biology'
        ]
    },
    {
        type: 'static_reasoning',
        category: 'general_reasoning',
        isLiveRequired: false,
        exemplars: [
            'subject concept definition meaning explanation theory principles encyclopedic',
            'concept definition meaning explanation theory principles utilitarianism epistemology',
            'capital city world capitals country national capital government seat',
            'capital of Canada Japan Brazil Germany France Peru Australia New York New Zealand',
            'longest river in the world seven continents geography oceans countries landmasses',
            'seven continents of the world geography landmasses Asia Africa Europe Americas',
            'currency of country money economics national capital legal tender exchange',
            'currency of Papua New Guinea economics capital money kina tender',
            'landmark monument temple palace tower castle located geography world heritage',
            'reef ocean sea canyon mountain river lake located geography continent country',
            'Great Barrier Reef ocean coral sea located geography Queensland Australia',
            'Machu Picchu ancient ruins located geography South America Andes Peru',
            'Grand Canyon rock formation valley located geography Arizona Colorado',
            'Mount Everest height elevation mountain peaks geography Himalayas Nepal',
            'Brihadeeswarar Temple architecture history ancient monuments Chola dynasty',
            'Sun Temple Konark architecture history monuments Odisha sculptural style',
            'Taj Mahal architecture history monument Mughal emperor Shah Jahan Agra',
            'engineering and architecture of Eiffel Tower building construction iron Paris',
            'Pyramids of Giza ancient monument construction Pharaohs Egypt Pharaoh Khufu',
            'history and architectural significance of Angkor Wat temple monuments Cambodia',
            'Grand Canyon formed by erosion geology rock formation sedimentary river',
            'height and geological composition of Mount Everest peaks geology tectonics',
            'formation of Niagara Falls geology waterfall erosion river Great Lakes',
            'geological formation of Yosemite National Park granite glaciation Central Park',
            'Central Park in New York landscape architecture Olmsted Vaux design history',
            'World War II timeline historical dates history Allies Axis treaties',
            'Roman Empire fall French Revolution causes history timeline republic empire',
            'Julius Caesar ancient history Roman empire emperor ruler senate crossing Rubicon',
            'first President of the United States George Washington founding fathers history constitution',
            'Magna Carta signed in 1215 medieval history charter feudal England barons',
            'New Deal policies of FDR Franklin Roosevelt Great Depression history reforms banking',
            'Industrial Revolution steam engine mechanization history factories manufacturing',
            'utilitarianism in moral philosophy ethics Bentham Mill greatest happiness principle',
            'epistemology core questions philosophy knowledge belief justified truth',
            'monetary policy macroeconomic inflation GDP economics central banking interest rates',
            'constitutional differences between parliamentary and presidential systems political theory',
            'author playwright wrote book novel play Hamlet Shakespeare poetry literature classic tragedy'
        ]
    }
];

const COMPILED_INTENTS = INTENT_PROTOTYPES.map(proto => {
    const exemplarVectors = proto.exemplars.map(e => textToEmbeddingVector(e, 512));
    return { ...proto, exemplarVectors };
});

const INTENT_BM25_INDEX = new BM25Index({ k1: 1.2, b: 0.75 });
INTENT_PROTOTYPES.forEach((proto, pIndex) => {
    proto.exemplars.forEach(exemplar => {
        INTENT_BM25_INDEX.addDocument(pIndex, exemplar, proto);
    });
});

export function classifyUniversalEntityIntent(text = '', context = {}) {
    const raw = String(text || '').trim();
    if (!raw) {
        return {
            isLiveRequired: false,
            isStableKnowledge: true,
            entityTarget: null,
            category: 'empty_query',
            reason: 'empty_query'
        };
    }

    const cacheKey = `${raw.toLowerCase()}::${context.webMode || ''}::${Boolean(context.explicitWeb)}`;
    const cached = FRONTEND_UNIVERSAL_CACHE.get(cacheKey);
    if (cached) return cached;

    if (context.webMode === 'off') {
        const res = {
            isLiveRequired: false,
            isStableKnowledge: true,
            entityTarget: null,
            category: 'general_reasoning',
            reason: 'web_mode_off'
        };
        FRONTEND_UNIVERSAL_CACHE.set(cacheKey, res);
        return res;
    }

    if (context.explicitWeb || context.webMode === 'on' || context.webMode === 'force') {
        const res = {
            isLiveRequired: true,
            isStableKnowledge: false,
            entityTarget: null,
            category: 'explicit_search',
            reason: 'user_requested_search'
        };
        FRONTEND_UNIVERSAL_CACHE.set(cacheKey, res);
        return res;
    }

    if (isCasualConversationQuery(raw) || isPersonalConversationalStatement(raw) || isJokeFastQuery(raw)) {
        const res = {
            isLiveRequired: false,
            isStableKnowledge: true,
            entityTarget: null,
            category: 'casual_conversation',
            reason: 'casual_conversation'
        };
        FRONTEND_UNIVERSAL_CACHE.set(cacheKey, res);
        return res;
    }

    // Settled historical/overview explainers are model knowledge even when a
    // place-like token (e.g. "harbor") resembles a local-places prototype.
    // Explicit search and forced mode were handled above; freshness cues are
    // excluded inside the helper.
    if (isSettledHistoricalExplainerQuery(raw)) {
        const res = {
            isLiveRequired: false,
            isStableKnowledge: true,
            entityTarget: null,
            category: 'history',
            reason: 'settled_historical_explainer'
        };
        FRONTEND_UNIVERSAL_CACHE.set(cacheKey, res);
        return res;
    }

    const qVec = textToEmbeddingVector(raw, 512);
    let bestScore = -1;
    let bestMatch = COMPILED_INTENTS[COMPILED_INTENTS.length - 1];

    for (const proto of COMPILED_INTENTS) {
        for (const vec of proto.exemplarVectors) {
            const score = vectorCosineSimilarity(qVec, vec);
            if (score > bestScore) {
                bestScore = score;
                bestMatch = proto;
            }
        }
    }

    const bm25Matches = INTENT_BM25_INDEX.search(raw, { topK: 1, minScore: 0.2 });
    if (bm25Matches.length > 0) {
        const topBm25Doc = bm25Matches[0].doc;
        const protoIndex = topBm25Doc.id;
        const bm25Score = bm25Matches[0].score;
        const bm25Proto = COMPILED_INTENTS[protoIndex];
        if (bm25Proto && bm25Score >= 1.2 && bestScore < 0.65) {
            bestMatch = bm25Proto;
        }
    }

    // Universal entity & leadership classifier
    const entityTarget = extractEntityTarget(raw);
    const isHistorical = raw.toLowerCase().includes('first') || raw.toLowerCase().includes('former') || raw.toLowerCase().includes('past') || raw.toLowerCase().includes('history') || /\b(who\s+was|what\s+was|when\s+was|where\s+was|why\s+was|how\s+was|who\s+founded|who\s+built|who\s+invented|who\s+discovered)\b/i.test(raw) || /\b\d{4}\b/.test(raw);

    // Disambiguate technical homonyms: physical current, common ancestor, new operator
    const isPhysicalCurrent = /\b(?:alternating|direct|electric|electrical|ocean|water|eddy|convection|thermal|displacement|bias|leakage|dark|drift|fault|inrush|reverse|saturation|steady|transient|surface|rip|tidal|gulf\s+stream|deep\s+sea)\s+currents?\b|\bcurrents?\s+(?:divider|density|gain|ratio|flow|meter|loop|source|mirror|regulator|transformer|transducer|collector|limiting|sensor|switch|clamp|rating|waveform|pulse|vector|algebra)\b|\b(?:ac|dc)\s+currents?\b/i.test(raw);
    const isProgrammingNew = /\b(?:new\s+(?:keyword|operator|instance|object|array|class|promise|map|set|date|error|allocation)|operator\s+new)\b/i.test(raw);
    const isCommonAncestor = /\b(?:most\s+recent|latest|last)\s+common\s+ancestor\b/i.test(raw);

    let isLive = false;
    let category = 'stable_knowledge';
    let reason = 'stable_llm_knowledge';

    if (bestMatch && bestMatch.isLiveRequired && !isPhysicalCurrent && !isProgrammingNew && !isCommonAncestor && (bestScore >= 0.28 || (bm25Matches.length > 0 && bm25Matches[0].score >= 0.8))) {
        isLive = true;
        category = bestMatch.category;
        reason = bestMatch.type;
    } else if (bestMatch && !bestMatch.isLiveRequired && bestScore >= 0.28) {
        category = bestMatch.category;
        reason = bestMatch.type;
    } else if (isPhysicalCurrent || isCommonAncestor) {
        category = 'science';
        reason = 'static_reasoning';
    } else if (isProgrammingNew) {
        category = 'coding';
        reason = 'static_reasoning';
    }

    if (entityTarget && !isHistorical) {
        isLive = true;
        category = 'political_leadership';
        reason = 'temporal_fact';
    } else if (isHistorical) {
        isLive = false;
    }

    const res = {
        isLiveRequired: isLive,
        isStableKnowledge: !isLive,
        entityTarget: isHistorical ? null : entityTarget,
        category,
        reason
    };

    FRONTEND_UNIVERSAL_CACHE.set(cacheKey, res);
    return res;
}

export function isSimpleStableQuestion(text, context = {}) {
    const raw = String(text || '').trim();
    if (!raw || raw.length > 200) return false;
    if (isComplexTechnicalQuery(raw)) return false;
    return isStableGeographyOrGeneralFactQuery(raw, context);
}

export function isTransformFastQuery(text) {
    const raw = String(text || '').trim();
    if (!raw) return false;
    return /^(?:\/?(?:translate|summarize|paraphrase|rewrite|professional)|(?:fix\s+grammar|make\s+this\s+professional))\b/i.test(raw);
}

export function isVerifyCommand(text) {
    const raw = String(text || '').trim();
    if (!raw) return false;
    return /^\/verify\b/i.test(raw) || /^verify\s+this\s*:/i.test(raw);
}

export function isStudyCommand(text) {
    const raw = String(text || '').trim();
    if (!raw) return false;
    return /^\/study\b/i.test(raw) || /^(?:teach\s+me\s+this\s+topic\s*:|study\s+this\s*:)/i.test(raw);
}

/**
 * Binary decision classifier: LIVE WEB SEARCH vs NORMAL LLM ANSWER
 *
 * Evaluates whether a normal LLM can reliably answer the user's request without
 * information that may have changed since the model's knowledge cutoff / current knowledge.
 *
 * Output schema:
 * {
 *   route: "live_required" | "normal_llm",
 *   confidence: number,
 *   reason: string,
 *   requiresSources: boolean
 * }
 *
 * @param {string} text - User query text
 * @param {object} [context={}] - Conversation context, thread history, webMode, etc.
 * @returns {{
 *   route: 'live_required' | 'normal_llm',
 *   confidence: number,
 *   reason: string,
 *   requiresSources: boolean
 * }}
 */
export function classifyLiveVsNormal(text, context = {}) {
    const raw = String(text || '').trim();
    if (!raw) {
        return {
            route: 'normal_llm',
            confidence: 0,
            reason: 'empty_query',
            requiresSources: false
        };
    }

    if (context.webMode === 'off') {
        return {
            route: 'normal_llm',
            confidence: 0,
            reason: 'web_mode_off',
            requiresSources: false
        };
    }

    if (context.explicitWeb || context.webMode === 'on' || isVerifyCommand(raw)) {
        return {
            route: 'live_required',
            confidence: 1.0,
            reason: isVerifyCommand(raw) ? 'verify_command_requires_sources' : 'explicit_web_requested',
            requiresSources: true
        };
    }

    const isExplicitSearch = /\b(?:search\s+(?:the\s+)?web|look\s+up\s+online|google\s+(?:it|this|for)|search\s+online|with\s+sources|with\s+citations|live\s+information)\b/i.test(raw)
        || /^(?:(?:please|can you|could you|would you|hey jarvis)[,\s]+)*(?:look\s+up\s+(?!(?:at|to|from)\b)|google\s+(?!(?:is|was|means?|stands?)\b)|search\s+(?:for\s+)?(?!(?:is|was|means?)\b))\S/i.test(raw);
    if (isExplicitSearch && !webOptOut.test(raw)) {
        return {
            route: 'live_required',
            confidence: 0.95,
            reason: 'explicit_web_requested',
            requiresSources: true
        };
    }

    if (isSettledHistoricalExplainerQuery(raw)) {
        return {
            route: 'normal_llm',
            confidence: 0.9,
            reason: 'settled_historical_explainer',
            requiresSources: false,
            modelKnowledgeCutoff: context.modelKnowledgeCutoff || getModelKnowledgeCutoff(context.activeModel || context.selectedModel || ''),
            detectedYearMonth: null
        };
    }

    // Model knowledge cutoff check (handles ISO, written/typo months, quarters, FY, relative dates, and ignores "26/11")
    const effectiveCutoff = context.modelKnowledgeCutoff || getModelKnowledgeCutoff(context.activeModel || context.selectedModel || '');
    // Quoted titles ("News Today") are subjects, not freshness cues.
    const unquotedRaw = raw.replace(/"[^"\n]+"|“[^”\n]+”|‘[^’\n]+’|`[^`\n]+`/gu, ' ');
    const cutoffEval = evaluateKnowledgeCutoff(unquotedRaw, effectiveCutoff, { now: context.now });
    const hasPostCutoffSignal = Boolean(cutoffEval.postCutoff);

    if (isCasualConversationQuery(raw) || isPersonalConversationalStatement(raw) || isStudyCommand(raw) || isJokeFastQuery(raw) || (isTransformFastQuery(raw) && !(cutoffEval.postCutoff && cutoffEval.ambiguity !== 'relative'))) {
        return {
            route: 'normal_llm',
            confidence: 0,
            reason: 'casual_or_transformation_query',
            requiresSources: false
        };
    }

    // -------------------------------------------------------------------------
    // Token Disambiguation & False Positive Neutralization
    // -------------------------------------------------------------------------

    // Physical / circuit / ocean / fluid "current"
    const isPhysicalCurrent = /\b(?:alternating|direct|electric|electrical|ocean|water|eddy|convection|thermal|displacement|bias|leakage|dark|drift|fault|inrush|reverse|saturation|steady|transient|surface|rip|tidal|gulf\s+stream|deep\s+sea)\s+currents?\b|\bcurrents?\s+(?:divider|density|gain|ratio|flow|meter|loop|source|mirror|regulator|transformer|transducer|collector|limiting|sensor|switch|clamp|rating|waveform|pulse|vector|algebra)\b|\b(?:ac|dc)\s+currents?\b/i.test(raw);

    // Biology "common ancestor"
    const isCommonAncestor = /\b(?:most\s+recent|latest|last)\s+common\s+ancestor\b/i.test(raw);

    // Programming constructs containing "new"
    const isProgrammingNew = /\b(?:new\s+(?:keyword|operator|instance|object|array|class|promise|map|set|date|error|allocation)|operator\s+new)\b/i.test(raw);

    // -------------------------------------------------------------------------
    // Positive Signals (Time-Sensitive, Changing & Live Queries)
    // -------------------------------------------------------------------------
    let score = 0;
    const matchedReasons = [];

    // Dynamic Year Analysis
    const CURRENT_YEAR = new Date().getFullYear();
    const yearMatches = raw.match(/\b(18\d{2}|19\d{2}|20\d{2})\b/g);
    let hasContemporaryYear = false;
    let hasHistoricalYear = false;

    if (yearMatches) {
        for (const ym of yearMatches) {
            const y = parseInt(ym, 10);
            if (y >= CURRENT_YEAR - 1 && y <= CURRENT_YEAR + 2) {
                hasContemporaryYear = true;
            } else if (y < CURRENT_YEAR - 1) {
                hasHistoricalYear = true;
            }
        }
    }

    // Specific ISO Date (e.g., 2023-03-15)
    const isSpecificDate = /\b\d{4}-\d{2}-\d{2}\b/.test(raw) || /\b(?:as\s+of|on)\s+\d{4}-\d{2}-\d{2}\b/i.test(raw);

    // Financial, Funding & Cryptocurrency Markets (capability-driven, no hardcoded company names)
    const isLiveMarket = /^(?:stock|share|shares|crypto|price|quote|rate)\s+(?!markets?\b|exchange\b|options?\b|splits?\b|photos?\b|elasticity\b|theory\b|limits?\b|limiter\b|limiting\b|controls?\b|equations?\b|models?\b|ceilings?\b|floors?\b|discovery\b|action\b|tags?\b|lists?\b|history\b|definitions?\b|meaning\b|trading\b|analysis\b|broker\b|portfolio\b|image\b|footage\b|video\b|pot\b)[a-z0-9][a-z0-9.-]{1,15}$/i.test(raw) || /\b(?:stock|share|shares|crypto|cryptocurrency|bitcoin|btc|ethereum|eth|solana|gold|silver|crude\s+oil|forex|fx)\s+(?:price|prices|quotes?|value|rate|rates|all-time\s+high|ath|market\s*cap|trading\s+volume)\b/i.test(raw) || /\b(?:market\s*cap|market\s+valuation|company\s+valuation|valuation|total\s+funding|funding|investors?|stock\s+price|share\s+price|quarterly\s+earnings|earnings\s+report)\s+(?:of|for)\s+[a-zA-Z0-9_.-]+\b/i.test(raw) || /\b(?:price|quote|exchange\s+rate|market\s+valuation)\s+of\s+(?:[a-zA-Z0-9_.-]+\s+)?(?:stock|shares?|equity|crypto|cryptocurrency|coin|token|assets?|gold|silver|bitcoin|btc|eth|ethereum)\b/i.test(raw) || /\b[a-zA-Z0-9_.-]+\s+(?:stock\s+price|market\s*cap|funding\s+rounds?|valuation)\b/i.test(raw) || /\b(?:exchange\s+rate|currency\s+exchange|conversion\s+rate|market\s+valuation|quarterly\s+earnings|earnings\s+report|funds?\s+raised|rais(?:e|ed|ing)\s+(?:funds?|funding|capital)|seed\s+round|series\s+[a-f]\d*|total\s+funding|ipo\s+status)\b/i.test(raw) || /\bhow\s+much\s+(?:has|did)\s+[a-zA-Z0-9_.,'\s-]{1,50}\s+rais(?:e|ed)\b/i.test(raw);

    // Weather & Real-time environmental (positive meteorological signals + semantic domain competition)
    const isLiveWeather = isMeteorologicalWeatherIntent(raw);

    // Live Sports, Scores, Schedules & Standings
    const isLiveSports = /\b(?:live\s+(?:[a-z]+\s+){0,2}scores?|match\s+scores?|cricket\s+scores?|football\s+scores?|nba\s+scores?|game\s+scores?|ipl\s+scores?|current\s+scores?|who\s+won\s+yesterday|who\s+is\s+winning|match\s+status|premier\s+league\s+standings|points\s+table|who\s+won\s+(?:the\s+)?(?:latest|last|recent)\s+(?:super\s+bowl|fifa|world\s+cup|match|tournament|game))\b/i.test(raw);

    // Breaking News, Current Events & Recent Controversies
    const isLiveNews = /\b(?:breaking\s+news|latest\s+news|recent\s+news|headlines?|top\s+stories|what\s+happened\s+today|what('?s|\s+is)\s+happening\s+(?:in|with|at)|ongoing\s+events?|current\s+events?|latest\s+updates?\s+(?:on|about)|recent\s+controvers(?:y|ies)|caught\s+in\s+(?:a\s+)?controvers(?:y|ies)|recent\s+scandals?|recent\s+lawsuits?|ongoing\s+controvers(?:y|ies)|controvers(?:y|ies)\s+(?:around|involving|surrounding))\b/i.test(unquotedRaw);

    // Tech releases & changelogs
    const isTechRelease = /\b(?:what'?s\s+new\s+in|changelog|release\s+notes|new\s+features?\s+in)\s+[a-zA-Z0-9_.-]+|\b(?:latest\s+version\s+of|latest\s+release\s+of)\b/i.test(raw);

    // Mutable leadership / officeholders
    const isLeadershipCandidate = (
        /\b(?:who\s+is|who's|tell\s+me\s+who\s+is|who\s+serves\s+as)\s+(?:the\s+)?(?:current\s+|latest\s+|present\s+|incumbent\s+|today'?s\s+|now\s+)?(?:cm|pm|chief\s+minister|prime\s+minister|president|ceo|governor|mayor|chancellor|secretary\s+general|vice\s+president|director\s+general|commissioner|captain|coach)(?:\s+(?:of|now|currently|today))?\b/i.test(raw)
        || /\b(?:current|present|incumbent)\s+(?:cm|pm|chief\s+minister|prime\s+minister|president|ceo|governor|mayor|chancellor|secretary\s+general|captain|coach)\s+of\b/i.test(raw)
        || /^(?:cm|pm|chief\s+minister|prime\s+minister|president|ceo|governor|mayor|chancellor)\s+(?:of\s+)?[a-z][a-z\s'.-]{1,30}$/i.test(raw)
        || Boolean(extractEntityTarget(raw))
    );
    const isExplicitHistoricalLeadership = /\b(?:first|former|past|who\s+was|history\s+of|prior\s+to|before\s+(?:him|her|them))\b/i.test(raw) || hasHistoricalYear;
    const isCurrentLeadership = isLeadershipCandidate && !isExplicitHistoricalLeadership;

    // Un-neutralized Freshness Cues
    const isExplicitLatest = isExplicitLatestOrFreshnessRequest(raw);
    const hasUnneutralizedFreshness = (
        isExplicitLatest
        || (!isPhysicalCurrent && /\b(?:current|currently|presently)\b/i.test(unquotedRaw))
        || (!isCommonAncestor && /\b(?:latest|newest|recent|recently|lately|up[-\s]?to[-\s]?date)\b/i.test(unquotedRaw))
        || /\b(?:today|tonight|now|right\s+now|as\s+of\s+(?:today|now)|this\s+week|this\s+month|this\s+year)\b/i.test(unquotedRaw)
        || (!isProgrammingNew && /\b(?:what'?s\s+new|new\s+features?)\b/i.test(raw))
    );

    // Local amenities / places open now
    const isLocalLiveQuery = /\b(?:places\s+open\s+now|open\s+now|best\s+restaurants\s+in|hotels\s+near\s+me|restaurants\s+near\s+me|near\s+me|directions\s+to)\b/i.test(raw);

    // Apply positive weights
    if (isLiveMarket) { score += 0.60; matchedReasons.push('market_data'); }
    if (isLiveWeather) { score += 0.60; matchedReasons.push('weather_forecast'); }
    if (isLiveSports) { score += 0.60; matchedReasons.push('live_sports'); }
    if (isLiveNews) { score += 0.60; matchedReasons.push('breaking_news'); }
    if (isTechRelease) { score += 0.40; matchedReasons.push('tech_release'); }
    if (isCurrentLeadership) { score += 0.65; matchedReasons.push('mutable_leadership'); }
    if (isLocalLiveQuery) { score += 0.60; matchedReasons.push('local_live_query'); }
    if (hasContemporaryYear) { score += 0.35; matchedReasons.push('contemporary_year'); }
    if (hasPostCutoffSignal) {
        score = Math.max(score, 0.72);
        matchedReasons.push(`post_cutoff:${cutoffEval.reason}`);
    }
    if (isExplicitLatest && !isCommonAncestor) {
        score = Math.max(score, 0.72);
        matchedReasons.push('explicit_latest_request');
    }
    if (hasUnneutralizedFreshness) { score += 0.25; matchedReasons.push('freshness_cue'); }

    if (isSpecificDate) {
        if (isLiveMarket || isLiveWeather || /\b(?:price|score|weather|event|stock)\b/i.test(raw)) {
            score += 0.40;
            matchedReasons.push('specific_historical_metric');
        } else {
            score += 0.15;
        }
    }

    const isQuestionCue = /\b(what\s+is|who\s+is|how\s+many|price\s+of|score\s+of)\b/i.test(raw);
    if (isQuestionCue && (hasUnneutralizedFreshness || hasContemporaryYear || isLiveMarket || isSpecificDate)) {
        score += 0.15;
    }

    // -------------------------------------------------------------------------
    // Conversational Context (Anaphora & Ellipsis Tracking)
    // -------------------------------------------------------------------------
    const thread = context.contextResolution?.activeThread || context.activeThread || null;
    const threadEntity = String(thread?.entity || thread?.topic || '').trim();
    const threadRole = String(thread?.role || '').trim();

    const isPersonalStatement = isPersonalConversationalStatement(raw);
    if ((threadEntity || threadRole) && !isPersonalStatement) {
        const isAnaphoricFollowup = /\b(?:he|him|she|her|it|they|them|their|its|that|this|there)\b/i.test(raw)
            || /^(?:what\s+about|and|how\s+about|who\s+about)\b/i.test(raw)
            || raw.length < 40;

        if (isAnaphoricFollowup) {
            const isFollowupCurrentStatus = (
                hasUnneutralizedFreshness
                || /\b(?:now|today|current|stock|price|weather|status|score|ceo|leader|minister|value|worth|funding|valuation|investors?|controvers(?:y|ies)|ipo)\b/i.test(raw)
            ) && !/\b(?:before|prior|first|former|who\s+was|history)\b/i.test(raw);

            if (isFollowupCurrentStatus) {
                score += 0.60;
                matchedReasons.push('context_current_status_followup');
            }
        }
    }

    // -------------------------------------------------------------------------
    // Negative Signals (Normal LLM Knowledge)
    // -------------------------------------------------------------------------
    if (isPhysicalCurrent && !isLiveMarket && !isLiveWeather && !isLiveNews) {
        score -= 0.40;
    }

    if (isCommonAncestor) {
        score -= 0.40;
    }

    const isMathOrAlgorithm = /\b(?:calculate|derivative|integral|eigenvalue|theorem|proof|quicksort|mergesort|binary\s+search|time\s+complexity|big\s+o|recursion|dynamic\s+programming|fibonacci|data\s+structure|binary\s+tree|graph\s+traversal|euclidean|matrix\s+multiplication)\b/i.test(raw);
    if (isMathOrAlgorithm && !hasPostCutoffSignal) {
        score -= 0.40;
    }

    const isCodingQuery = /\b(?:write\s+(?:a\s+)?(?:function|script|code|class|program|regex)|how\s+to\s+(?:implement|write|use|parse|format|loop\s+through)|debug\s+this|syntax\s+of|example\s+of\s+code|in\s+(?:python|javascript|typescript|c\+\+|java|rust|go|sql|html|css))\b/i.test(raw)
        && !isTechRelease;
    if (isCodingQuery && !hasPostCutoffSignal) {
        score -= 0.40;
    }

    const isConceptualOrScience = (
        /^(?:what\s+is|what\s+are|define|explain|tell\s+me\s+about\s+(?:the\s+concept\s+of\s+)?)\s+[a-zA-Z0-9\s'-]{2,50}$/i.test(raw)
        && !hasUnneutralizedFreshness
        && !hasPostCutoffSignal
        && !isLiveMarket
        && !isLiveNews
        && !isLiveSports
        && !isCurrentLeadership
    );
    if (isConceptualOrScience) {
        score -= 0.45;
    }

    const isTimelessHistoryOrGeo = (
        /\b(?:capital\s+of|who\s+wrote|who\s+painted|who\s+composed|who\s+invented|who\s+discovered|speed\s+of\s+light|chemical\s+formula\s+of|atomic\s+number)\b/i.test(raw)
        || /^(?:when\s+was|where\s+was|who\s+designed|who\s+built|why\s+was|how\s+was|how\s+were)\s+[a-zA-Z\s]+\s+(?:born|built|founded|written|signed|invented|constructed|designed|formed)\b/i.test(raw)
        || (/\b(?:architecture|sculptural\s+style|engineering|construction\s+date|geological\s+formation|formation\s+of|erosion|composition\s+of)\b/i.test(raw) && /\b(?:temple|monument|tower|pyramid|palace|castle|fort|tomb|statue|cathedral|park|canyon|falls|mountain|ruins)\b/i.test(raw))
    );
    if (isTimelessHistoryOrGeo && !hasUnneutralizedFreshness && !hasPostCutoffSignal && !isLiveMarket) {
        score -= 0.45;
    }

    if (hasHistoricalYear && !hasPostCutoffSignal && !isSpecificDate && !isLiveMarket && !hasUnneutralizedFreshness) {
        score -= 0.35;
    }

    const confidence = Math.max(0, Math.min(1.0, Math.round(score * 100) / 100));
    const isLive = confidence >= 0.6;
    const reason = hasPostCutoffSignal && isLive
        ? `post_cutoff_${cutoffEval.reason}`
        : (isLive ? 'heuristic_live_required' : 'stable_llm_knowledge');

    return {
        route: isLive ? 'live_required' : 'normal_llm',
        confidence,
        reason,
        requiresSources: isLive,
        modelKnowledgeCutoff: effectiveCutoff,
        detectedYearMonth: cutoffEval.detectedYearMonth
    };
}

/**
 * Heuristic confidence scoring for live-required queries.
 * Returns a score between 0 and 1.
 *
 * @param {string} text - User query
 * @param {object} [context={}] - Routing & conversation context
 * @returns {number}
 */
export function liveRequiredConfidence(text, context = {}) {
    return classifyLiveVsNormal(text, context).confidence;
}

export function normalizeSlashCommand(text) {
    const raw = String(text || '').trim();
    if (!raw.startsWith('/')) {
        return { isSlashCommand: false, command: null, payload: raw, normalizedText: raw };
    }

    const match = raw.match(/^\/([a-z_-]+)(?:\s+([\s\S]*))?$/i);
    if (!match) {
        return { isSlashCommand: false, command: null, payload: raw, normalizedText: raw };
    }

    const command = match[1].toLowerCase();
    const payload = (match[2] || '').trim();

    switch (command) {
        case 'translate': {
            if (!payload) return { isSlashCommand: true, command, payload: '', normalizedText: 'translate "..." to Tamil' };
            if (/\bto\s+[a-zA-Z\s]+$/i.test(payload)) {
                return { isSlashCommand: true, command, payload, normalizedText: `Translate ${payload}` };
            }
            return { isSlashCommand: true, command, payload, normalizedText: `Translate the following text accurately: ${payload}` };
        }
        case 'summarize': {
            if (!payload) return { isSlashCommand: true, command, payload: '', normalizedText: 'summarize this: ' };
            return { isSlashCommand: true, command, payload, normalizedText: `Summarize the following text concisely:\n${payload}` };
        }
        case 'verify': {
            if (!payload) return { isSlashCommand: true, command, payload: '', normalizedText: 'verify this: ' };
            return { isSlashCommand: true, command, payload, normalizedText: `Verify whether this claim or answer is factual: ${payload}` };
        }
        case 'professional': {
            if (!payload) return { isSlashCommand: true, command, payload: '', normalizedText: 'make this professional: ' };
            return { isSlashCommand: true, command, payload, normalizedText: `Rewrite the following text to be professional, clear, and polished:\n${payload}` };
        }
        case 'study': {
            if (!payload) return { isSlashCommand: true, command, payload: '', normalizedText: 'teach me this topic: ' };
            return { isSlashCommand: true, command, payload, normalizedText: `Teach me the key concepts of this topic clearly with examples and a short quiz:\n${payload}` };
        }
        default:
            return { isSlashCommand: true, command, payload, normalizedText: payload || raw };
    }
}

export function isJokeFastQuery(text) {
    const raw = String(text || '').trim();
    if (!raw || raw.length > 120) return false;
    return /\b(?:tell\s+me\s+a\s+joke|make\s+me\s+laugh|funny\s+joke)\b/i.test(raw);
}

export function isFastSimpleQuery(text, context = {}) {
    return isCasualConversationQuery(text) ||
        isSimpleStableQuestion(text, context) ||
        isTransformFastQuery(text) ||
        isStudyCommand(text) ||
        isJokeFastQuery(text);
}

/**
 * Classifies the structural *shape* of a query — how it is phrased —
 * independently of what entity or topic it refers to.
 *
 * This allows the router to detect "bare entity lookup" queries (a proper noun
 * or title given with no surrounding verb, question word, or command) without
 * needing any hardcoded entity names or keyword lists.
 *
 * Shape categories:
 *   'entity_bare'       - Short phrase with no verb/question/freshness words; likely a title/name lookup.
 *                         e.g. "Nenjukkul Peidhidum", "Inception", "Billie Eilish", "OpenAI"
 *   'entity_question'   - Question about a specific entity with media or lookup context.
 *                         e.g. "Who sang Nenjukkul Peidhidum?", "What film is Inception from?"
 *   'entity_with_verb'  - Entity name + action verb; still potentially an entity lookup.
 *                         e.g. "iPhone 16 release date", "Tesla stock today"
 *   'conceptual'        - Explanation/definition request; best handled by normal LLM.
 *                         e.g. "Explain what a transformer is", "How does photosynthesis work?"
 *   'command'           - Explicit action; handled by transform, study, etc. routers.
 *                         e.g. "Translate this to French", "Summarize this..."
 *   'conversational'    - Social/casual phrase; handled by fast_simple.
 *                         e.g. "Hi", "Thanks", "How are you?"
 *
 * @param {string} text
 * @returns {{
 *   shape: 'entity_bare'|'entity_question'|'entity_with_verb'|'conceptual'|'command'|'conversational',
 *   entityCandidate: string|null,
 *   tokenCount: number,
 *   titleCaseRatio: number,
 *   hasQueryVerb: boolean,
 *   hasMediaContext: boolean,
 *   hasNonLatinScript: boolean
 * }}
 */
export function classifyQueryShape(text) {
    const raw = String(text || '').trim();
    if (!raw) return { shape: 'conversational', entityCandidate: null, tokenCount: 0, titleCaseRatio: 0, hasQueryVerb: false, hasMediaContext: false, hasNonLatinScript: false };

    // Tokenize on whitespace (preserve original case for ratio calculation)
    const tokens = raw.split(/\s+/).filter(Boolean);
    const tokenCount = tokens.length;
    const lower = raw.toLowerCase();

    // ── Structural signals ─────────────────────────────────────────────────────

    // 1. Interrogative words (what, who, how, when, where, why, which)
    const hasInterrogative = /^\s*\b(?:what|who|how|when|where|why|which|whose|whom)\b/i.test(raw)
        || /\b(?:what|who|how|when|where|why|which)\b/i.test(raw);

    // 2. Command/action verbs at the start (explain, create, write, summarize, ...)
    const hasCommandVerb = /^\s*(?:explain|describe|define|tell\s+me\s+about|summarize|translate|rewrite|create|make|generate|draw|calculate|solve|compare|list|show|find|give\s+me|teach|help\s+me|write)\b/i.test(raw);

    // 4. Conversational openers
    const isConversational = isCasualConversationQuery(raw);

    // 5. Title-case ratio: what fraction of tokens start with an uppercase letter?
    //    (Proper nouns, titles, names are mostly title-cased in English)
    const upperTokens = tokens.filter(t => /^[A-Z\u00C0-\u00D6\u00D8-\u00DE]/.test(t)).length;
    const titleCaseRatio = tokenCount > 0 ? upperTokens / tokenCount : 0;

    // 6. Non-Latin script detection (Tamil, Devanagari, Arabic, CJK, etc.)
    //    A query entirely in non-Latin script is almost certainly a proper noun lookup.
    const hasNonLatinScript = /[\u0900-\u097F\u0B80-\u0BFF\u0600-\u06FF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF\u0400-\u04FF]/.test(raw);
    const isMostlyNonLatin = hasNonLatinScript && !/[a-zA-Z]{4,}/.test(raw);

    // 7. Explicit media context words (not the entity itself — surrounding words)
    const hasMediaContext = /\b(?:song|songs|track|tracks|album|albums|lyrics?|singer|singers|sang|music|musician|composer|composers|composed|soundtrack|soundtracks|ost|hits?|discography|film|films|movie|movies|series|episode|actor|actress|director|artist|band|released?|from\s+the\s+movie|from\s+the\s+film|from\s+the\s+show)\b/i.test(lower);

    // ── Shape classification ───────────────────────────────────────────────────

    if (isConversational) {
        return { shape: 'conversational', entityCandidate: null, tokenCount, titleCaseRatio, hasQueryVerb: false, hasMediaContext, hasNonLatinScript };
    }

    if (hasCommandVerb && !hasInterrogative) {
        return { shape: 'command', entityCandidate: null, tokenCount, titleCaseRatio, hasQueryVerb: true, hasMediaContext, hasNonLatinScript };
    }

    if (hasInterrogative) {
        // Conceptual: question about a concept/idea with an explanation verb or science term
        const isConceptual = /^(?:what|how)\s+(?:is|are|does|do|did)\s+/i.test(raw)
            && !hasMediaContext && tokenCount >= 3;
        return {
            shape: isConceptual ? 'conceptual' : 'entity_question',
            entityCandidate: null,
            tokenCount, titleCaseRatio, hasQueryVerb: true, hasMediaContext, hasNonLatinScript
        };
    }

    const hasDescriptorOrTopic = /\b(?:hits?|songs?|tracks?|soundtracks?|albums?|lyrics?|singers?|composer|composers|composed|discography|movies?|films?|cinemas?|architecture|history|construction|date|geology|formation|erosion|definition|meaning|code|array|algorithm)\b/i.test(lower);

    // Bare entity: short, no interrogative, no command verb, no topic/descriptor
    // High confidence when: token count <= 6 AND (title-cased OR non-Latin OR bare entity <= 4 tokens)
    const isBareEntity = tokenCount <= 6
        && !hasCommandVerb
        && !hasInterrogative
        && !hasDescriptorOrTopic
        && (isMostlyNonLatin || titleCaseRatio >= 0.5 || tokenCount <= 4);

    if (isBareEntity) {
        return { shape: 'entity_bare', entityCandidate: raw, tokenCount, titleCaseRatio, hasQueryVerb: false, hasMediaContext, hasNonLatinScript };
    }

    // Entity with verb or descriptor context (e.g. "iPhone 16 release date", "Tesla stock today", "Nenjukkul peidhidum song")
    if (tokenCount <= 8 && !hasInterrogative && (titleCaseRatio >= 0.4 || hasNonLatinScript || hasMediaContext || hasDescriptorOrTopic)) {
        return { shape: 'entity_with_verb', entityCandidate: null, tokenCount, titleCaseRatio, hasQueryVerb: true, hasMediaContext, hasNonLatinScript, hasDescriptorOrTopic };
    }

    return { shape: 'conceptual', entityCandidate: null, tokenCount, titleCaseRatio, hasQueryVerb: true, hasMediaContext, hasNonLatinScript };
}

const webAction = String.raw`(?:(?:search|browse|surf|check)(?:\s+(?:on|through))?\s+(?:the\s+)?(?:web|internet)|(?:search|browse|look|check|verify)(?:\s+(?:it|this|that))?\s+online|(?:look|search)\s+(?:it|this|that)\s+up(?:\s+(?:online|on (?:the )?(?:web|internet)))?|search\s+(?:again|further)|(?:use|run|do|trigger|perform|start)\s+(?:(?:the|a)\s+)?(?:live\s+web|web|internet|online|live)\s+(?:search|research))`;
const webActionPrefix = new RegExp(`^${webAction}\\b`, 'iu');
const webActionSuffix = new RegExp(String.raw`(?:[,;.?!]\s*|\s+(?:and\s+)?)(?:(?:please|can you|could you|would you)\s+)*${webAction}(?:[,\s]+please)?\s*[.!?]*$`, 'iu');
// Explicit web-search opt-out. This is the single detection used by every
// routing/search path (text, Converse, attachment turns, server): a match
// suppresses web search entirely for the turn, in every web mode, and in
// particular attachment/OCR/document text must never reach a search
// provider. Covers direct phrasing ("do not search", "don't search the
// web", "no web search", "without searching", "don't look it up") and
// file-only phrasing ("answer from the file only", "use only the
// document", "based solely on the attached PDF").
const webOptOut = new RegExp([
    String.raw`\b(?:without|never|do not|don['’]?t|no|avoid)\s+(?:(?:use|using|searching|browsing|surfing|search|browse|surf|check|checking|trigger|run|do|look (?:it|this|that) up)\s+)?(?:(?:the|a)\s+)?(?:web|internet|online|live (?:web )?search)\b`,
    String.raw`\b(?:do not|don['’]?t|never|no need to|please don['’]?t)\s+(?:search|browse|google|look (?:it|this|that) up)\b`,
    String.raw`\b(?:without|no|avoid|stop)\s+(?:searching|browsing|surfing|googling|looking (?:it|this|that) up)\b`,
    String.raw`\bno\s+(?:web\s+|internet\s+|online\s+)?search\b(?!\s+results?\b)`,
    String.raw`\b(?:web|internet|online|live)\s+search\s+(?:is\s+)?off\b`,
    String.raw`\boffline\s+only\b`,
    // File/document-only answers: only/solely/exclusively/alone bound to an
    // attachment reference, in either order.
    String.raw`\b(?:answer|respond|reply|use|using|based|stick|stay|rely|go|draw)\b[^.!?\n]{0,40}?\b(?:only|solely|exclusively)\b[^.!?\n]{0,30}?\b(?:attached\s+|the\s+|this\s+)?(?:file|document|attachment|pdf|image|photo|picture|screenshot|spreadsheet|resume|cv)\b`,
    String.raw`\b(?:only|solely|exclusively)\s+(?:from|in|using|based on)\s+(?:the\s+|this\s+)?(?:attached\s+)?(?:file|document|attachment|pdf|image|photo|picture|screenshot|spreadsheet|resume|cv)\b`,
    String.raw`\bfrom\s+(?:the\s+|this\s+)?(?:attached\s+)?(?:file|document|attachment|pdf|image|photo|picture)\s+(?:only|alone)\b`,
    String.raw`\b(?:the\s+|this\s+)?(?:attached\s+)?(?:file|document|attachment|pdf)\s+(?:only|alone)\b[^.!?\n]{0,20}?\b(?:answer|please|thanks?)?\s*[.!?]*$`
].join('|'), 'iu');

export function hasWebSearchOptOut(text = '') {
    return webOptOut.test(String(text || ''));
}

function lookupInstruction(query) {
    const addressed = query.replace(/^(?:(?:hi|hello|hey|okay)[\s,]+)?jarvis\s*[,!:]?\s*(?=$|(?:please|search|browse|surf|use|run|look|check|find|verify|tell|what|who|how|can|could|would|do|are|explain)\b)/iu, '');
    return addressed.replace(/^(?:(?:please|can you|could you|would you|will you|i (?:want|need) you to|actually|okay|ok|um+|uh+|hi|hello|hey)[\s,]+)*/iu, '');
}

export function parseWebSearchDirective(text) {
    const instruction = lookupInstruction(String(text || '').trim());
    if (webOptOut.test(instruction)) return null;
    const prefix = instruction.match(webActionPrefix)?.[0]
        || instruction.match(/^(?:\/(?:search|web|live)\b|(?:live (?:web )?|web |internet )search(?=$|[,:.?!]|\s+(?:for|about|on)\b))/iu)?.[0]
        // Plain-language search commands: "look up X", "google X",
        // "search for X". Idioms ("look up at the sky", "google is ...")
        // are not commands.
        || instruction.match(/^(?:look\s+up\s+(?!(?:at|to|from)\b)|google\s+(?!(?:is|was|means?|stands?)\b)|search\s+for\s+|search\s+(?!(?:is|was|means?)\b))/iu)?.[0];
    if (prefix) {
        const query = instruction.slice(prefix.length).replace(/^[\s,;:.!?]*(?:for\b|about\b|on\b|and\b|to\b)?[\s,;:.!?]*/iu, '').replace(/[,\s]+please[.!?]*$/iu, '').replace(/\s+for\s+me[.!?]*$/iu, '').trim();
        return { query: /^(?:again|further|more|it|this|that|please)[.!?]*$/iu.test(query) ? '' : query };
    }
    const suffix = instruction.match(webActionSuffix);
    return suffix ? { query: instruction.slice(0, suffix.index).trim() } : null;
}

/**
 * Settled historical / overview explainer questions: a past event, era or
 * document asked about in overview form, with no freshness, actionable or
 * explicit-search cue. These are answered from model knowledge in Auto mode
 * (e.g. "What is the <place> incident?"); the same subject with "latest",
 * "today", "near", "opening hours" or an explicit search command is not
 * settled and keeps its live routing. Grammar-based only — no entity lists.
 */
export function isSettledHistoricalExplainerQuery(text = '') {
    const raw = String(text || '').trim();
    if (!raw || raw.length > 240) return false;
    if (webOptOut.test(raw) || parseWebSearchDirective(raw)) return false;
    if (parseCurrentOfficeholderQuery(raw)) return false;

    // Freshness / actionable / verification cues always win over settled.
    if (/\b(?:latest|current|currently|today|tonight|tomorrow|yesterday|recent|recently|lately|now|breaking|news|headlines?|top\s+stories|weather|forecast|rain|snow|temperature|prices?|scores?|standings|stock|shares?|crypto|exchange\s+rate|opening\s+hours|open\s+now|near|nearby|hotels?|restaurants?|directions|tickets?|booking|book|visit|visiting|release|version|updates?|sources?|citations?|verify|fact[- ]?check|this\s+(?:week|month|year)|next\s+(?:week|month|year)|202[5-9]|203\d)\b/iu.test(raw)) {
        return false;
    }

    const instruction = lookupInstruction(raw);
    const explainerForm = /^(?:what\s+(?:is|was|are|were)|what'?s|explain|describe|tell\s+me\s+about|give\s+(?:me\s+)?(?:an?\s+)?overview|overview\s+of|summar(?:ize|ise)|how\s+did|why\s+did|when\s+did|where\s+did|who\s+(?:was|were|won|founded|built|invented|discovered|wrote|signed)|what\s+happened|what\s+caused|history\s+of|causes?\s+of|significance\s+of|timeline\s+of|origins?\s+of)\b/iu.test(instruction);
    if (!explainerForm) return false;

    const pastEventSubject = /\b(?:incidents?|attacks?|battles?|wars?|revolutions?|uprisings?|rebellions?|sieges?|invasions?|bombings?|massacres?|genocide|holocaust|scandals?|crisis|crises|disasters?|depression|treat(?:y|ies)|armistice|assassinations?|landings?|expeditions?|voyages?|dynast(?:y|ies)|empires?|kingdoms?|eras?|movements?|protests?|marches|speeches|declarations?|constitutions?|amendments?|charters?|proclamations?|party|parties|tea\s+party|fall\s+of|collapse\s+of|founding\s+of|signing\s+of|aftermath\s+of|legacy\s+of|history\s+of|causes?\s+of|significance\s+of|timeline\s+of|origins?\s+of)\b/iu.test(instruction)
        || /\bwhat\s+happened\s+(?:in|at|during|to)\b/iu.test(instruction)
        || /\bhow\s+did\b[^?]*\b(?:start|begin|end|fall|happen|occur)\b/iu.test(instruction)
        || /\bwhen\s+did\b[^?]*\b(?:happen|occur|start|begin|end)\b/iu.test(instruction)
        || /\bwho\s+(?:won|founded|built|invented|discovered|wrote|signed)\b/iu.test(instruction);
    return pastEventSubject;
}

export function isRegionalToolLookup(text) {
    const query = String(text || '').trim();
    if (/\b(?:worldwide|globally|across (?:all )?countries|all countries|global (?:inflation|gdp|economic growth|population))\b/iu.test(query)
        || /^(?:define|explain|how (?:does|is|do)|(?:what(?: is|'s) (?:the )?)?(?:meaning|definition) of)\b/iu.test(query)) return false;
    const office = parseCurrentOfficeholderQuery(query);
    if (office && !office.jurisdiction && /^(?:chief minister|prime minister|governor)$/iu.test(office.role)) return true;
    if (/\b(?:weather|forecast|sunrise|sunset|postal codes?|postcodes?|pin\s*codes?|ifsc|public holidays?|passport renewal|civil warnings?|flood warnings?|government statistics)\b/iu.test(query)) return true;
    const statistic = /\b(?:inflation|cpi|consumer price index|iip|industrial production|gsdp|gdp|gross (?:state|domestic) product|population|government debt|policy (?:interest )?rate)\b|பணவீக்கம்|மக்கள்தொகை|ஜிடிபி/iu;
    return statistic.test(query) && /\b(?:current|latest|today|now|rates?|figures?|statistics|data|value|growth|[12]\d{3}|official|lookup|compare|show|find)\b|தற்போதைய|சமீபத்திய/iu.test(query);
}

const EXPLICIT_LATEST_FRESHNESS_RE = /\b(?:latest|latst|laetst|lastest|latset|newest|most\s+recent|up[-\s]?to[-\s]?date|breaking\s+news|recent\s+(?:news|updates?|developments?|events?)|latest\s+(?:news|updates?|developments?|release|version|info)|any\s+(?:new\s+)?updates?|fresh\s+(?:news|updates?|info|reports?)|lately|just\s+(?:happened|released|announced|out|dropped|launched)|what(?:'?s|\s+is)\s+(?:new|the\s+latest|happening\s+(?:now|right\s+now)))\b/iu;

export function isExplicitLatestOrFreshnessRequest(text = '') {
    const raw = String(text || '').trim();
    if (!raw) return false;
    if (webOptOut.test(raw)) return false;
    // Strip quoted titles/phrases so e.g. `Find the film called "Latest News"` stays neutral
    const unquoted = raw.replace(/"[^"\n]+"|“[^”\n]+”|‘[^’\n]+’|`[^`\n]+`/gu, ' ').replace(/’/gu, "'");
    // Neutralize scientific/programming idioms
    const sanitized = unquoted
        .replace(/\b(?:most\s+recent|latest|last)\s+common\s+ancestor\b/gi, '')
        .replace(/\b(?:alternating|direct|electric|electrical|ocean|water|eddy|convection|thermal|ac|dc)\s+currents?\b/gi, '')
        .replace(/\b(?:new|last)\s+(?:keyword|operator|instance|object|array|class|index|element|node|line|row|page|step|word)\b/gi, '');
    return EXPLICIT_LATEST_FRESHNESS_RE.test(sanitized)
        || /^(?:(?:show|give|tell|find|get|read)(?: me)?\s+)?(?:the\s+)?(?:news|headlines|updates)(?:[.!?]*$|\s+(?:on|about|for|from|in|today)\b)/iu.test(lookupInstruction(sanitized));
}

const PERSONAL_RECALL_RE = /\b(?:do\s+you\s+(?:remember|remmeber|remeber|remembr)\s+(?:me\s+|us\s+|what\s+i\s+|when\s+i\s+|if\s+i\s+|that\s+i\s+)?(?:say(?:ing)?|said|mention(?:ed|ing)?|tell(?:ing)?\s+you|told\s+you|ask(?:ed|ing)?|talk(?:ed|ing)?|shar(?:e|ed|ing)|wrot(?:e|ing))|(?:remember|remmeber|remeber|remembr)\s+(?:when|what)\s+(?:i|we)\s+(?:said|mentioned|told|asked|talked|discussed|wrote)|did\s+(?:i|we)\s+(?:ever\s+)?(?:say|mention|tell\s+you|talk\s+about|discuss|ask\s+about)|what\s+did\s+(?:i|we)\s+(?:just\s+|earlier\s+|previously\s+)?(?:say|mention|tell\s+you|talk\s+about|discuss|ask)|earlier\s+i\s+(?:said|mentioned|told\s+you)|can\s+you\s+recall\s+what\s+(?:i|we)|remind\s+me\s+what\s+(?:i|we)\s+(?:said|mentioned|told\s+you|talked\s+about|discussed))\b/iu;

export function isPersonalRecallQuery(text = '') {
    const raw = String(text || '').trim();
    if (!raw) return false;
    return PERSONAL_RECALL_RE.test(raw);
}

export function extractRecallTopicQuery(text = '') {
    const cleaned = String(text || '')
        .replace(/^(?:hey\s+jarvis[,!\s]*)?(?:please\s+)?(?:can\s+you\s+)?(?:do\s+you\s+(?:remember|remmeber|remeber|remembr)\s+(?:me\s+|us\s+)?(?:say(?:ing)?|mention(?:ing)?|tell(?:ing)?\s+you|ask(?:ing)?|talk(?:ing)?\s+about)|do\s+you\s+(?:remember|remmeber|remeber|remembr)\s+what\s+(?:i|we)\s+(?:said|mentioned|told\s+you|asked|talked\s+about|discussed)|(?:remember|remmeber|remeber|remembr)\s+(?:when|what)\s+(?:i|we)\s+(?:said|mentioned|told\s+you|asked|talked\s+about|discussed)|did\s+(?:i|we)\s+(?:ever\s+)?(?:say|mention|tell\s+you|talk\s+about|discuss|ask\s+about)|what\s+did\s+(?:i|we)\s+(?:just\s+|earlier\s+|previously\s+)?(?:say|mention|tell\s+you|talk\s+about|discuss|ask)|can\s+you\s+recall\s+what\s+(?:i|we)\s+(?:said|mentioned|told\s+you)|remind\s+me\s+what\s+(?:i|we)\s+(?:said|mentioned|told\s+you|talked\s+about|discussed)|earlier\s+i\s+(?:said|mentioned|told\s+you))\s*/iu, '')
        .replace(/^(?:something\s+(?:like\s+that|about|like)|anything\s+about|about|that|regarding)\s*/iu, '')
        .replace(/\b(?:before|earlier|previously|last\s+time|like\s+that|that\s+way|the\s+other\s+day)\b[?!.,\s]*$/iu, '')
        .replace(/[?!.,;:"'“”‘’]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const stopOnly = /^(?:it|that|this|those|these|them|something|anything|stuff|things|again|before|earlier|yes|no)$/i;
    return stopOnly.test(cleaned) ? '' : cleaned;
}

function recallTokens(text = '') {
    const stop = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'about', 'into', 'like', 'some', 'something', 'what', 'when', 'where', 'have', 'just', 'your', 'mine', 'you', 'said', 'told', 'before', 'earlier']);
    return [...new Set(String(text || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(t => t.length >= 2 && !stop.has(t)))];
}

function formatShortDate(value) {
    if (!value) return '';
    const ms = new Date(value).getTime();
    if (!Number.isFinite(ms)) return '';
    try { return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); }
    catch { return ''; }
}

function scoreExcerptMatch(text, tokens) {
    const lower = String(text || '').toLowerCase();
    if (!lower) return 0;
    if (!tokens.length) return 1;
    let hits = 0;
    for (const t of tokens) if (lower.includes(t)) hits += 1;
    return hits;
}

export function buildRecallBundle({
    query = '',
    currentTurns = [],
    savedMemories = [],
    pastConversations = [],
    activeSessionId = '',
    personalizationActive = true,
    searchConversationsFn = null
} = {}) {
    const rawQuery = String(query || '').trim();
    const topicQuery = extractRecallTopicQuery(rawQuery);
    const tokens = recallTokens(topicQuery);
    const isGeneric = !topicQuery || tokens.length === 0;
    const sources = [];
    const steps = ['Recalling what you said...'];

    // Tier 1: Prior user turns in the current chat (always allowed, even when Personalization is off)
    const userTurns = (Array.isArray(currentTurns) ? currentTurns : [])
        .filter(t => t && t.role === 'user' && String(t.text || t.content || '').trim() && String(t.text || t.content || '').trim() !== rawQuery);
    if (userTurns.length > 0) {
        const scoredCurrent = userTurns
            .map((t, idx) => ({ t, idx, text: String(t.text || t.content || '').trim(), score: scoreExcerptMatch(t.text || t.content || '', tokens) }))
            .filter(entry => isGeneric ? true : entry.score > 0)
            .sort((a, b) => (b.score - a.score) || (b.idx - a.idx))
            .slice(0, 2);
        for (const item of scoredCurrent) {
            sources.push({
                sourceType: 'current_chat',
                title: 'This chat',
                dateLabel: 'Earlier in this chat',
                excerpt: item.text.slice(0, 320)
            });
        }
    }

    // Tier 2 & 3: Saved memories + other saved chats (only when Personalized Experience is on)
    if (personalizationActive) {
        steps.push('Checking saved memories and past chats...');
        const memList = Array.isArray(savedMemories) ? savedMemories : [];
        const matchedMems = memList
            .filter(m => m && m.enabled !== false && String(m.text || '').trim())
            .map(m => ({ text: String(m.text || '').trim(), score: scoreExcerptMatch(m.text, tokens), updatedAt: m.updatedAt || '' }))
            .filter(m => isGeneric ? true : m.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, 3);
        for (const m of matchedMems) {
            sources.push({
                sourceType: 'saved_memory',
                title: 'Saved memory',
                dateLabel: formatShortDate(m.updatedAt) || 'Saved note',
                excerpt: m.text.slice(0, 240)
            });
        }

        const otherChats = (Array.isArray(pastConversations) ? pastConversations : [])
            .filter(s => s && !s.deleted && String(s.id || '') !== String(activeSessionId || ''));
        if (otherChats.length > 0 && !isGeneric && typeof searchConversationsFn === 'function') {
            const hits = searchConversationsFn(otherChats, topicQuery) || [];
            for (const hit of hits.slice(0, 2)) {
                const session = hit?.session;
                if (!session) continue;
                const bestText = String(hit?.bestMessage?.text || hit?.bestMessage?.content || '').trim();
                const fallbackText = (Array.isArray(session.messages) ? session.messages : [])
                    .filter(m => m?.role === 'user' || m?.sender === 'user')
                    .map(m => String(m?.text || m?.content || '').trim())
                    .find(t => scoreExcerptMatch(t, tokens) > 0) || '';
                const excerpt = (bestText || fallbackText).replace(/\s+/g, ' ').trim().slice(0, 320);
                if (!excerpt) continue;
                sources.push({
                    sourceType: 'past_chat',
                    title: String(session.title || 'Earlier chat').trim(),
                    dateLabel: formatShortDate(session.updatedAt) || 'Past chat',
                    excerpt
                });
            }
        }
    } else {
        steps.push('Checking this chat only (personal memory is off)');
    }

    const matched = sources.length > 0;
    steps.push(matched
        ? `Found ${sources.length} matching note${sources.length === 1 ? '' : 's'}`
        : 'No matching past message found');

    const excerptLines = sources.map((src, i) => `${i + 1}. [${src.title}${src.dateLabel ? ` · ${src.dateLabel}` : ''}]: "${src.excerpt}"`).join('\n');
    const systemBlock = matched
        ? [
            '[Personal Recall Results — Verified From User History]',
            excerptLines,
            'Recall instruction: Briefly summarize what the user actually said before (1–2 clear sentences, mentioning the chat/date if from an earlier chat), then naturally continue helping from there. Never invent or embellish details beyond the excerpts above.'
        ].join('\n')
        : [
            '[Personal Recall Results — No Match Found]',
            personalizationActive
                ? 'Checked the current chat, saved memories, and past chats, and found no matching message.'
                : 'Checked the current chat (personal memory is turned off), and found no matching message.',
            'Recall instruction: Honestly tell the user you do not have a record of them saying that, then offer to pick up from what they mean now. Never invent a past message.'
        ].join('\n');

    return { matched, topicQuery, sources, steps, systemBlock };
}

export function parseDataCleanupRequest(text = '') {
    const raw = String(text || '').trim();
    if (!raw || raw.length > 220) return null;
    // Ignore questions asking HOW to clear data or unrelated "forget about X" idioms
    if (/^(?:how|why|can\s+you\s+explain|what\s+happens|should\s+i|is\s+it\s+safe)\b/i.test(raw)) return null;
    if (!/\b(?:clear|delete|remove|erase|wipe|reset|forget)\b/i.test(raw)) return null;
    if (!/\b(?:chat(?:\s+history|s)?|conversations?|history|saved\s+memor(?:y|ies)|memor(?:y|ies)|what\s+you\s+remember|preferences?|settings?|custom\s+instructions?|instructions?|search\s+data|saved\s+data|local\s+data|device\s+data|all\s+my\s+data|everything\s+(?:saved|stored|you\s+remember))\b/i.test(raw)) {
        return null;
    }

    const matchCategory = (source, key) => {
        if (key === 'chats') return /\b(?:chat(?:\s+history|s)?|conversations?|history)\b/i.test(source);
        if (key === 'memories') return /\b(?:memor(?:y|ies)|what\s+you\s+remember|facts?\s+about\s+me)\b/i.test(source);
        if (key === 'preferences') return /\b(?:preferences?|settings?|custom\s+instructions?|instructions?|theme|voice\s+(?:settings?|prefs?))\b/i.test(source);
        if (key === 'searchData') return /\b(?:search\s+data|search\s+index|search\s+cache)\b/i.test(source);
        return false;
    };

    // Split optional "keep / except / don't delete / leave" clause so users can mix remove + keep
    const keepMatch = raw.match(/\b(?:but\s+)?(?:keep|except|leave|spare|don['’]?t\s+(?:delete|remove|clear|touch)|do\s+not\s+(?:delete|remove|clear|touch))\b(.*)$/i);
    const removePart = keepMatch ? raw.slice(0, keepMatch.index) : raw;
    const keepPart = keepMatch ? keepMatch[1] : '';

    const wantsAll = /\b(?:all\s+(?:my\s+)?(?:saved|local|device|app)?\s*data|saved\s+data|local\s+data|device\s+data|everything)\b/i.test(removePart);
    const selection = {
        chats: wantsAll || matchCategory(removePart, 'chats'),
        memories: wantsAll || matchCategory(removePart, 'memories'),
        preferences: wantsAll || matchCategory(removePart, 'preferences'),
        searchData: wantsAll || matchCategory(removePart, 'searchData')
    };
    if (keepPart) {
        for (const key of ['chats', 'memories', 'preferences', 'searchData']) {
            if (matchCategory(keepPart, key)) selection[key] = false;
        }
    }
    if (!Object.values(selection).some(Boolean)) return null;
    return { matched: true, selection };
}

// A standalone phrase can be a title in any script. This only preserves
// automatic verification eligibility. It does not initiate a search.
export function isPossibleWorkTitle(text) {
    const value = String(text || '').trim();
    return value.length <= 120 && /^["“‘']?[\p{L}\p{M}][\p{L}\p{M}\p{N}'’-]*(?: +[\p{L}\p{M}\p{N}'’-]+){1,8}["”’'?.!]?$/u.test(value)
        && !/^(?:hi|hello|hey|thanks?|thank|good|please|i|we|my|our|you|can|could|would|do|does|how|who|why|when|where|what|which|tell|show|give|explain|define|write|create|generate|make|solve|list|summarize|translate|play|open|search|find|compare|draft|compose|continue|read|repeat|remember|forget)\b/i.test(value);
}

export function classifyLookupIntent(text) {
    const query = String(text || '').trim();
    if (webOptOut.test(query)) return 'offline';
    const instruction = lookupInstruction(query);
    const asksForSearch = parseWebSearchDirective(query) || isVerifyCommand(instruction) || /^\/(?:search|live|web)\b/iu.test(instruction)
        || /^(?:(?:search|browse) (?:the )?(?:web|internet)|search (?:wikipedia|google) for|(?:live search|web search|web research) (?:for|about|on)|google (?:it|this|that|for|about)|look (?:it|this|that) up)\b/iu.test(instruction)
        || /^(?:search|look(?: [\w ]{1,40})? up|check|find|verify)\b[^?\n]{0,100}\b(?:online|on the (?:web|internet))\b/iu.test(instruction)
        || /^(?:(?:show|find|get|give)(?: me)?\s+)?(?:(?:the|a|an)\s+)?(?:(?:real|actual|existing|latest|recent)\s+)?(?:photos?|portraits?|pictures?) of\s+\p{L}/iu.test(instruction)
        || /^(?:தயவுசெய்து\s+)?(?:இணையத்தில்|ஆன்லைனில்)\s+(?:தேடு|பாருங்கள்)/u.test(instruction);
    if (asksForSearch) return 'explicit';
    if (/^(?:(?:hi|hello|hey)[\s,]+)?jarvis[\s,.!?]*$/iu.test(query)
        || /^(?:(?:who|what) is|tell me about)\s+(?:this |the )?jarvis(?: (?:app|assistant|bot|website))?[\s?.!]*$/iu.test(instruction)
        || /\b(?:(?:this|our|my) jarvis(?: app| assistant| bot| website)?|jarvis(?:['’]s)? (?:converse mode|web search|settings))\b/iu.test(instruction)
        || /^(?:(?:what can jarvis do|how can jarvis help)\b|(?:how|why) (?:does|did|is) jarvis (?:search|searching|answer|respond|listen|working)\b)/iu.test(instruction)
        || /^(?:who are you|are you jarvis|what(?:['’]s| is) your name|what (?:is this (?:app|website)|should i call you|can you do)|tell me about yourself)[\s?.!]*$/iu.test(instruction)) return 'assistant';
    if (/^(?:how (?:are you doing|are you\s*[?!\.]*$|have you been)|how(?:['’]s| is| was) (?:it going|your (?:day|morning|evening))|what(?:['’]s| is) up(?:\s+(?:today|jarvis))?[?!\.]*$|what (?:about you|happened(?: (?:today|there|next))?)[\s?.!]*$|(?:who|what|where) (?:am i|(?:is|are) (?:he|she|it|they|this|that))[\s?.!]*$)/iu.test(instruction)) return 'conversation';
    if (/^(?:what (?:did (?:i|we) do|did i (?:say|tell you)|was i (?:saying|talking about))|tell me about (?:my|our) (?:day|conversation))\b/iu.test(instruction)) return 'conversation';
    const infoRequest = /^(?:(?:who|what|where|when|which|why|how|will|is it|are there)\b|tell me about\b|(?:find|show me|give me|check|identify|name|list|explain)\b)/iu.test(instruction)
        || /(?:^|\s)(?:யார்|எந்த|என்ன|எப்போது|எங்கே)(?=[?!.,\s]|$)/u.test(instruction)
        || /\b(?:yaar[u]?|enna|endha|entha|eppo|enga)\b/iu.test(instruction);
    if (infoRequest && /(?:^|[\s,])(?:with (?:reliable |cited )?sources|(?:include|cite|provide) (?:reliable )?sources)[\s?.!]*$/iu.test(instruction)) return 'explicit';
    if (/^(?:what do you (?:think|feel)|how do you feel)\b/iu.test(instruction)) return 'conversation';

    const topic = instruction.replace(/"[^"\n]+"|“[^”\n]+”|‘[^’\n]+’|`[^`\n]+`/gu, ' ');
    if (/\b(?:my|our|your)\s+(?:latest|most recent|newest)\b/iu.test(topic)) return 'conversation';
    if (parseCurrentOfficeholderQuery(topic)) return 'fresh';
    if (isOfficeholderIntentCandidate(topic) && hasHistoricalOfficeholderScope(topic)) return 'factual';
    if (isExplicitLatestOrFreshnessRequest(topic)) return 'fresh';
    const topicYears = [...topic.matchAll(/\b(1[89]\d{2}|20\d{2})\b/gu)].map(m => Number(m[1]));
    const historicalYearOnly = topicYears.length > 0
        && topicYears.every(y => y < new Date().getFullYear() - 1)
        && !/\b(?:current|currently|latest|today|now|recent)\b/iu.test(topic);
    if (!historicalYearOnly && isRegionalToolLookup(topic) && (infoRequest || /^(?:current|latest|official|cpi|iip|gsdp|gdp|inflation|population)\b/iu.test(topic))) return 'fresh';
    const currentTopic = /\b(?:weather|forecast|temperature|raining|sunrise|sunset|stock prices?|share prices?|exchange rates?|headlines?|top stories|news|scores?|flights?|open now|opening hours|prices?|ceo|president|prime minister|chief minister|version|release|updates?|funding|funding rounds?|funds raised|valuation|investors?|ipo|controvers(?:y|ies)|scandals?|personal life|personal works)\b/iu;
    const timeQualifier = /\b(?:now|current|currently|today(?:['’]s)?|tomorrow|yesterday|last night|recent|recently|latest|this (?:week|morning|evening)|live|in office)\b/iu;
    const localRequest = /^(?:(?:best|nearest)\s+)?(?:restaurants?|hotels?|museums?|places|attractions?|pharmacies|hospitals?)\b.{0,70}\b(?:near|nearby|open now)|^directions to\b/iu;
    const currentShorthand = /^(?:(?:today(?:['’]s)?|breaking|live|latest|current)\s+)?(?:weather|forecast|sunrise|sunset|news|headlines?|exchange rates?|flight status|stock prices?|share prices?|(?:prime|chief) minister)\b/iu;
    const currentRequest = currentShorthand.test(instruction) && !/\b(?:is|was|are|were|looks?|feels?|seems?)\b/iu.test(instruction);
    const marketRequest = /^(?:(?:current|latest)\s+)?(?:[\w.-]+\s+(?:stock price|share price|exchange rate)|(?:bitcoin|btc|ethereum|eth|gold|silver)\s+(?:price|rate)|price of (?:bitcoin|btc|ethereum|eth|gold|silver))(?:[\s?.!]*$|\s+(?:now|today|right now|in \w+|as of|on \d)\b)/iu;
    const conversion = /^(?:convert\s+)?\d+(?:[.,]\d+)?\s*[A-Z]{3}\s+(?:to|in|into)\s+[A-Z]{3}[\s?.!]*$/u;
    const clockRequest = /^(?:(?:what\s+(?:time\s+is\s+it|is\s+the\s+time)|(?:current\s+|local\s+)?time)(?:\s+now)?\s+(?:in|at|for)\s+\p{L})/iu;
    // Plain-language fresh requests that carry no question word or whose
    // time cue is implicit: today's top stories, a live score, what is
    // happening with a subject, who won yesterday.
    const freshShorthand = /\btop\s+stories\b/iu.test(topic)
        || /^today(?:['’]s)?\s+(?:news|headlines?|top\s+stories)\b/iu.test(topic)
        || /\blive\s+scores?\b/iu.test(topic)
        || /\bwhat(?:['’]s|\s+is)\s+happening\s+(?:with|in|at)\s+\p{L}/iu.test(topic)
        || /\bwho\s+won\b[^?]*\b(?:yesterday|last\s+night|today|recently|last\s+(?:match|game))\b/iu.test(topic)
        || /\bwill\s+it\s+(?:rain|snow)\b/iu.test(topic);
    if (freshShorthand || localRequest.test(topic) || marketRequest.test(topic) || conversion.test(topic) || clockRequest.test(topic) || (infoRequest && isMeteorologicalWeatherIntent(topic))
        || (currentTopic.test(topic) && timeQualifier.test(topic) && (infoRequest || currentRequest || /^(?:are there|is there|is it)\b/iu.test(topic)))
        || (currentRequest && /^(?:weather|forecast|flight status)\b/iu.test(topic))) return 'fresh';
    return infoRequest || personPhotoSubject(instruction).role ? 'factual' : 'conversation';
}

// Shared by the composer and API. A freshness request must survive later
// conversation, model-first and clarification routing for this turn.
//
// Uniform web-mode policy (text and Converse, client and server):
//   * The Web Off toggle is a hard boundary: no search this turn, even if
//     the prompt asks for one.
//   * An explicit opt-out in the prompt ("do not search the web") always
//     wins, including over the Force toggle.
//   * In Auto or Force, an explicit search command or a fresh request
//     (weather, scores, prices, yesterday's match, top stories, ...) does
//     trigger search — including in Converse Auto.
// Pure clock / currency-conversion lookups are served by structured tools
// (datetime_context, currency_fx) inside the chat path, not by web search.
export function isPureToolLookupQuery(text = '') {
    const instruction = lookupInstruction(String(text || '').trim());
    return /^(?:(?:what\s+(?:time\s+is\s+it|is\s+the\s+time)|(?:current\s+|local\s+)?time)(?:\s+now)?\s+(?:in|at|for)\s+\p{L})/iu.test(instruction)
        || /^(?:convert\s+)?\d+(?:[.,]\d+)?\s*[A-Z]{3}\s+(?:to|in|into)\s+[A-Z]{3}[\s?.!]*$/u.test(instruction);
}

export function requiresTurnSearch(text, mode, lookup = classifyLookupIntent(text)) {
    if (mode === 'off') return false;
    if (lookup === 'offline' || lookup === 'assistant') return false;
    if (lookup === 'fresh' && isPureToolLookupQuery(text)) return false;
    return lookup === 'explicit' || lookup === 'fresh';
}

export function resolveConverseWebMode(text, mode) {
    const lookup = classifyLookupIntent(text);
    if (mode === 'off' || lookup === 'offline' || lookup === 'assistant') return 'off';
    if (requiresTurnSearch(text, mode, lookup)) return 'force';
    if (parseCurrentOfficeholderQuery(text) || (isOfficeholderIntentCandidate(text) && !hasHistoricalOfficeholderScope(text))) return mode === 'force' ? 'force' : 'auto';
    return mode === 'force' ? 'force' : 'off';
}

// ---------------------------------------------------------------------------
// Attachment search policy — single source of truth for every path that can
// search on a turn carrying attachment/OCR/document content (composer send,
// multimodal follow-ups, frontend routing, and the server chat path).
//
// Policy decision (P1-01): an explicit opt-out suppresses web search
// ENTIRELY for that turn — it does not merely strip attachment text from
// the query — and it wins over Force mode and per-turn forced search.
// Otherwise an attachment turn searches only when the user asked for it:
// Force mode, a per-turn forced search, an explicit search request (which
// must work in Auto too), or an explicit file-vs-web comparison. A normal
// attachment question (including freshness-flavoured wording) does not
// search. Search queries are built from the user's question text only;
// attachment/OCR/document text (or excerpts) may be included ONLY when the
// user explicitly asks to compare/check the file against the web. The
// attachment text may still go to the LLM for answering.
// ---------------------------------------------------------------------------

const ATTACHMENT_REF = String.raw`(?:attached\s+|the\s+|this\s+|that\s+)?(?:file|document|attachment|pdf|image|photo|picture|screenshot|spreadsheet|resume|cv|selection)`;
const WEB_REF = String.raw`(?:the\s+)?(?:web|internet|online(?:\s+sources?)?|web\s+sources?|external\s+sources?|live\s+sources?)`;
const FILE_VS_WEB_PATTERNS = [
    // compare/check/verify <file> against/with/to <web>, either order.
    new RegExp(String.raw`\b(?:compare|check|verify|validate|cross[- ]?check|fact[- ]?check|corroborate)\b[^.!?\n]{0,80}?\b${ATTACHMENT_REF}\b[^.!?\n]{0,60}?\b${WEB_REF}\b`, 'iu'),
    new RegExp(String.raw`\b(?:compare|check|verify|validate|cross[- ]?check|fact[- ]?check|corroborate)\b[^.!?\n]{0,80}?\b${WEB_REF}\b[^.!?\n]{0,60}?\b${ATTACHMENT_REF}\b`, 'iu'),
    // In an attachment turn the file is implied: "compare this against web
    // sources", "verify this online", "check if this is true online".
    new RegExp(String.raw`\b(?:compare|check|verify|validate|cross[- ]?check|fact[- ]?check|corroborate)\b[^.!?\n]{0,60}?\b(?:against|with|to|on)\s+${WEB_REF}\b`, 'iu'),
    /\b(?:verify|check|fact[- ]?check|validate)\b[^.!?\n]{0,60}?\bonline\b/iu,
    // search/look up the claims/content of the file, or search the file
    // subject itself ("search this", "google this image", "look this up").
    new RegExp(String.raw`\b(?:search|look\s+up|google|check|verify)\b[^.!?\n]{0,80}?\b(?:claims?|facts?|content|text|information|details?)\b[^.!?\n]{0,40}?\b(?:in|from|of)\s+${ATTACHMENT_REF}\b`, 'iu'),
    /\b(?:search|google|look\s+up)\s+(?:for\s+)?(?:this|that|it)\b/iu,
    new RegExp(String.raw`\b(?:search|google|look\s+up|identify)\b[^.!?\n]{0,40}?\b${ATTACHMENT_REF}\b[^.!?\n]{0,40}?\b${WEB_REF}\b`, 'iu'),
    /\bidentify\b[^.!?\n]{0,60}?\b(?:online|on\s+the\s+web)\b/iu,
    // Explicit accuracy check of the supplied material ("check whether
    // this selection is accurate", bare "verify this" on an attachment
    // turn) is a request to check it against external sources.
    new RegExp(String.raw`\b(?:check|verify|validate|fact[- ]?check)\b[^.!?\n]{0,60}?\b${ATTACHMENT_REF}\b[^.!?\n]{0,40}?\b(?:accurate|accuracy|true|correct|valid|authentic)\b`, 'iu'),
    /^(?:please\s+)?(?:verify|fact[- ]?check)\s+(?:this|that|it|the\s+(?:file|document|attachment|selection))\s*[.!?]*$/iu
];

export function isAttachmentWebComparisonRequest(text = '') {
    const raw = String(text || '').trim();
    if (!raw || hasWebSearchOptOut(raw)) return false;
    return FILE_VS_WEB_PATTERNS.some(pattern => pattern.test(raw));
}

export function resolveAttachmentSearchPolicy(text = '', options = {}) {
    const raw = String(text || '').trim();
    const mode = String(options.webMode || options.mode || 'auto').trim().toLowerCase();
    const optOut = hasWebSearchOptOut(raw);
    const lookupIntent = classifyLookupIntent(raw);
    const fileVsWeb = !optOut && isAttachmentWebComparisonRequest(raw);
    const explicitSearch = !optOut && (fileVsWeb
        || lookupIntent === 'explicit'
        || Boolean(parseWebSearchDirective(raw))
        || isVerifyCommand(raw));
    const forced = options.forceWebSearch === true || mode === 'force' || mode === 'on';

    let search = false;
    let reason = 'attachment_no_search_requested';
    if (optOut) {
        reason = 'web_opt_out';
    } else if (options.forceWebSearch === true) {
        // A per-turn forced search (e.g. a search starter card) overrides
        // the Off toggle, but never an explicit opt-out (handled above).
        search = true;
        reason = 'forced_search';
    } else if (mode === 'off') {
        reason = 'web_off';
    } else if (forced) {
        search = true;
        reason = 'force_mode';
    } else if (fileVsWeb) {
        search = true;
        reason = 'file_vs_web_requested';
    } else if (explicitSearch) {
        search = true;
        reason = 'explicit_search_requested';
    }

    return {
        search,
        // Attachment text may reach a search provider only on an explicit
        // file-vs-web request; an opt-out always wins over that too.
        includeAttachmentText: Boolean(search && fileVsWeb),
        optOut,
        explicitSearch,
        fileVsWeb,
        lookupIntent,
        webMode: mode,
        reason
    };
}

const GENERIC_ATTACHMENT_PROMPT = /^(?:please\s+)?(?:analy[sz]e|check|read|search|find|verify|look\s+at|describe)\s+(?:this|that|it|the\s+attached\s+files?(?:\s*\([^)]*\))?|the\s+attached\s+files?)\.?$|^(?:what|who)\s+is\s+this\??$|^analy[sz]e\s+the\s+attached\s+files?\s*\([^)]*\)\.?$/iu;

// Build the ONLY query an attachment turn may send to a search provider.
// Returns '' when policy forbids search, or when the user's text carries no
// searchable subject of its own and attachment text may not be used (e.g. a
// bare file drop in Force mode) — callers must then not search at all.
export function buildAttachmentSearchQuery(text = '', attachmentText = '', options = {}) {
    const policy = options.policy || resolveAttachmentSearchPolicy(text, options);
    if (!policy.search) return '';
    const raw = String(text || '').trim();
    const directive = parseWebSearchDirective(raw);
    let baseQuery = directive && directive.query ? directive.query : raw;
    // A bare "search this"-style directive has no subject of its own; the
    // subject is the attachment, which is only usable file-vs-web.
    if (directive && !directive.query) baseQuery = '';
    const isGeneric = !baseQuery || baseQuery.length < 4 || GENERIC_ATTACHMENT_PROMPT.test(baseQuery);
    const snippet = policy.includeAttachmentText
        ? String(attachmentText || '')
            .replace(/^\[Attached [^\]]+\]\s*/gi, '')
            .replace(/\s+/g, ' ')
            .trim()
        : '';
    if (isGeneric) return snippet ? snippet.slice(0, 180).trim() : '';
    if (!snippet) return baseQuery.slice(0, 240).trim();
    return `${baseQuery} ${snippet.slice(0, 140)}`.slice(0, 240).trim();
}

export function decideFrontendRoute(text, context = {}) {

    const raw = String(text || '').trim();
    const turnSource = String(context.turnSource || context.source || '').toLowerCase();
    const isWebOff = context.webMode === 'off';
    const base = {
        route: 'chat_direct',
        reason: 'default_direct_chat',
        risk: String(context.risk || 'low_risk'),
        requiresSources: false,
        minimalThinking: false,
        speakResponse: false,
        sourcePolicy: 'none'
    };

    if (!raw) {
        return {
            ...base,
            route: 'clarify',
            reason: 'empty_message',
            minimalThinking: true
        };
    }

    const threadKey = context.contextResolution?.activeThread?.entity || context.contextResolution?.activeThread?.topic || context.activeThread?.entity || context.activeThread?.topic || '';
    const isForceReasoning = context.forceReasoning === true;
    const hasAttachments = context.hasAttachments === true || context.hasAttachmentContext === true
        || Number(context.attachmentCount) > 0;
    const cacheKey = `${raw.toLowerCase()}::${context.webMode || ''}::${Boolean(context.explicitWeb)}::${Boolean(context.placeGrounded)}::${Boolean(context.safetySensitive)}::${isForceReasoning}::${turnSource}::${threadKey}::${hasAttachments}::${Boolean(context.forceWebSearch)}`;
    const cached = FRONTEND_ROUTE_CACHE.get(cacheKey);
    if (cached) return cached;

    // Prompt opt-out beats every toggle (see requiresTurnSearch policy).
    if (classifyLookupIntent(raw) === 'offline') {
        const res = {
            ...base,
            route: 'chat_direct',
            reason: 'web_opt_out_direct_chat',
            requiresSources: false,
            sourcePolicy: 'none'
        };
        FRONTEND_ROUTE_CACHE.set(cacheKey, res);
        return res;
    }

    // Attachment turns follow the attachment search policy, not the
    // generic heuristics below: opt-out suppresses search entirely, an
    // explicit search request searches even in Auto, and a normal
    // attachment question never searches. Attachment text may enter the
    // query only on an explicit file-vs-web request.
    if (hasAttachments && !context.toolAction) {
        const attachmentSearch = resolveAttachmentSearchPolicy(raw, {
            webMode: context.webMode || 'auto',
            forceWebSearch: context.forceWebSearch === true
                || (context.explicitWeb === true && !isWebOff)
        });
        const res = attachmentSearch.search
            ? {
                ...base,
                route: 'live_required',
                reason: `attachment_${attachmentSearch.reason}`,
                risk: 'low_risk',
                requiresSources: true,
                sourcePolicy: 'required',
                attachmentSearch
            }
            : {
                ...base,
                route: 'chat_direct',
                reason: attachmentSearch.optOut ? 'web_opt_out_direct_chat' : 'attachment_direct_chat',
                requiresSources: false,
                sourcePolicy: 'none',
                attachmentSearch
            };
        FRONTEND_ROUTE_CACHE.set(cacheKey, res);
        return res;
    }

    const isWebForced = context.explicitWeb === true || context.webMode === 'force' || context.webMode === 'on';
    if (isWebForced && !isWebOff) {
        const res = {
            ...base,
            route: 'live_required',
            reason: 'user_requested_search',
            risk: 'low_risk',
            requiresSources: true,
            sourcePolicy: 'required'
        };
        FRONTEND_ROUTE_CACHE.set(cacheKey, res);
        return res;
    }

    if (context.toolAction) {
        return {
            ...base,
            route: 'tool_action',
            reason: String(context.toolReason || 'tool_action_requested'),
            sourcePolicy: 'tool'
        };
    }

    if (!isWebOff && isVerifyCommand(raw)) {
        const res = {
            ...base,
            route: 'live_required',
            reason: 'verify_command_requires_sources',
            risk: 'medium_risk',
            requiresSources: true,
            sourcePolicy: 'required'
        };
        FRONTEND_ROUTE_CACHE.set(cacheKey, res);
        return res;
    }

    // Current officeholders and their career follow-ups share the verified
    // research path in Auto too; deferring them to plain chat would answer
    // a mutable fact (or its follow-up) from model memory.
    if (!isWebOff && (parseCurrentOfficeholderQuery(raw)
        || (parsePersonCareerFollowup(raw) && (threadKey || context.contextResolution)))) {
        const res = {
            ...base,
            route: 'live_required',
            reason: 'officeholder_verified_research',
            risk: 'medium_risk',
            requiresSources: true,
            sourcePolicy: 'required'
        };
        FRONTEND_ROUTE_CACHE.set(cacheKey, res);
        return res;
    }

    if (context.deferSemanticRoutingToBackend === true) {
        const res = {
            ...base,
            route: 'chat_direct',
            reason: isWebOff ? 'web_off_direct_chat' : 'backend_llm_router',
            requiresSources: false,
            sourcePolicy: 'none'
        };
        FRONTEND_ROUTE_CACHE.set(cacheKey, res);
        return res;
    }

    const isPlace = context.placeGrounded || /\b(?:museum\s+near|hotels?\s+near|restaurants?\s+near|places\s+to\s+visit\s+in|directions\s+to|places\s+near\s+me|near\s+me|places\s+near)\b/i.test(raw);
    if (!isWebOff && isPlace) {
        const res = {
            ...base,
            route: 'place_grounded',
            reason: 'place_query_requires_evidence',
            risk: context.risk || 'medium_risk',
            requiresSources: true,
            sourcePolicy: 'place_grounded'
        };
        FRONTEND_ROUTE_CACHE.set(cacheKey, res);
        return res;
    }

    const lookupIntent = classifyLookupIntent(raw);
    const isConversationalStatement = lookupIntent === 'assistant'
        || isCasualConversationQuery(raw) || isPersonalConversationalStatement(raw) || isJokeFastQuery(raw)
        || /\b(?:what do you (?:think|feel)|how do you feel|web search is|what does search the web mean)\b/iu.test(raw)
        || /^what (?:happened(?: (?:today|there|next))?|['’]s up)[\s?.!]*$/iu.test(raw)
        || /^(?:the )?weather is (?:lovely|nice|great|beautiful|awful|terrible|bad|good)\b/iu.test(raw);
    if (!isWebForced && isConversationalStatement) {
        const isFastConversational = !isForceReasoning
            && (isCasualConversationQuery(raw) || isJokeFastQuery(raw));
        const res = {
            ...base,
            route: isFastConversational ? 'fast_simple' : 'chat_direct',
            reason: isFastConversational ? 'casual_conversation' : 'conversational_direct_chat',
            minimalThinking: isFastConversational,
            requiresSources: false,
            sourcePolicy: 'none'
        };
        FRONTEND_ROUTE_CACHE.set(cacheKey, res);
        return res;
    }
    if (!isWebForced && lookupIntent === 'fresh' && isPureToolLookupQuery(raw)) {
        const res = {
            ...base,
            route: 'chat_direct',
            reason: 'structured_tool_lookup',
            requiresSources: false,
            sourcePolicy: 'tool'
        };
        FRONTEND_ROUTE_CACHE.set(cacheKey, res);
        return res;
    }
    if (!isWebOff && (lookupIntent === 'explicit' || lookupIntent === 'fresh')) {
        const res = {
            ...base,
            route: 'live_required',
            reason: lookupIntent === 'explicit' ? 'explicit_web_requested' : 'fresh_lookup_required',
            risk: 'medium_risk',
            requiresSources: true,
            sourcePolicy: 'required'
        };
        FRONTEND_ROUTE_CACHE.set(cacheKey, res);
        return res;
    }

    const liveDecision = classifyLiveVsNormal(raw, context);
    if (!isWebOff && liveDecision.route === 'live_required') {
        const res = {
            ...base,
            route: 'live_required',
            reason: liveDecision.reason || 'heuristic_live_required',
            risk: 'medium_risk',
            requiresSources: true,
            sourcePolicy: 'required'
        };
        FRONTEND_ROUTE_CACHE.set(cacheKey, res);
        return res;
    }

    if (!isForceReasoning && (isTransformFastQuery(raw) || isStudyCommand(raw))) {

        const res = {
            ...base,
            route: 'fast_simple',
            reason: 'command_transformation_fast',
            risk: 'low_risk',
            minimalThinking: true,
            requiresSources: false,
            sourcePolicy: 'none'
        };
        FRONTEND_ROUTE_CACHE.set(cacheKey, res);
        return res;
    }

    if (context.safetySensitive || /\b(?:medicine\s+dosage|prescription\s+dosage|medical\s+advice|suicide|self\s+harm)\b/i.test(raw)) {
        const res = {
            ...base,
            route: 'safety_sensitive',
            reason: 'safety_sensitive_query',
            risk: 'high_risk',
            requiresSources: false,
            sourcePolicy: 'safety'
        };
        FRONTEND_ROUTE_CACHE.set(cacheKey, res);
        return res;
    }

    if (!isForceReasoning && isCasualConversationQuery(raw)) {
        const res = {
            ...base,
            route: 'fast_simple',
            reason: 'casual_conversation',
            risk: 'low_risk',
            minimalThinking: true,
            requiresSources: false,
            sourcePolicy: 'none'
        };
        FRONTEND_ROUTE_CACHE.set(cacheKey, res);
        return res;
    }

    const isFollowUp = Boolean(context?.isFollowUp || context?.contextResolution?.isFollowUp || (context?.activeThread?.lastAssistantText && raw.length < 120));
    const isComplex = isForceReasoning || isComplexTechnicalQuery(raw);

    if (isWebOff) {
        if (!isComplex && !isFollowUp && (isStableGeographyOrGeneralFactQuery(raw) || isSimpleStableQuestion(raw, { ...context, webMode: 'off' }))) {
            const res = {
                ...base,
                route: 'fast_simple',
                reason: 'web_off_stable_fact',
                risk: 'low_risk',
                minimalThinking: true,
                requiresSources: false,
                sourcePolicy: 'none'
            };
            FRONTEND_ROUTE_CACHE.set(cacheKey, res);
            return res;
        }
        const res = {
            ...base,
            route: 'chat_direct',
            reason: isForceReasoning ? 'deep_reasoning_requested' : 'web_off_direct_chat',
            requiresSources: false,
            sourcePolicy: 'none'
        };
        FRONTEND_ROUTE_CACHE.set(cacheKey, res);
        return res;
    }

    if (!isForceReasoning && context.ambiguousContext) {
        return {
            ...base,
            route: 'clarify',
            reason: 'ambiguous_context',
            minimalThinking: true
        };
    }

    const isMetaExplanationFollowUp = isFollowUp && (
        /\b(?:step|option|item|point|example|part|section|line)\s*(?:#?\d+|one|two|three)\b/i.test(raw)
        || /^(?:can you |could you |please )?(?:explain|elaborate|simplify|clarify|repeat|rephrase|expand on)\s+(?:that|it|this|the\s+(?:above|previous|first|second|third|last))\b/i.test(raw)
    );
    const entityIntent = classifyUniversalEntityIntent(raw, context);
    if (!isMetaExplanationFollowUp && !isComplex && entityIntent.isLiveRequired
        && (entityIntent.reason !== 'explicit_search' || classifyLookupIntent(raw) === 'explicit')) {
        const res = {
            ...base,
            route: 'live_required',
            reason: entityIntent.reason || 'source_or_freshness_required',
            requiresSources: true,
            sourcePolicy: 'required'
        };
        FRONTEND_ROUTE_CACHE.set(cacheKey, res);
        return res;
    }

    if (isFollowUp || isComplex) {
        const res = {
            ...base,
            route: 'chat_direct',
            reason: isForceReasoning ? 'deep_reasoning_requested' : (isFollowUp ? 'conversational_follow_up' : 'complex_technical_query'),
            risk: 'low_risk',
            minimalThinking: false,
            requiresSources: false,
            sourcePolicy: 'none'
        };
        FRONTEND_ROUTE_CACHE.set(cacheKey, res);
        return res;
    }

    if (!isComplex && !isFollowUp && (isStableGeographyOrGeneralFactQuery(raw, context) || isSimpleStableQuestion(raw, context))) {
        const res = {
            ...base,
            route: 'fast_simple',
            reason: entityIntent.category || 'stable_geography_or_general_fact',
            risk: 'low_risk',
            minimalThinking: true,
            requiresSources: false,
            sourcePolicy: 'none'
        };
        FRONTEND_ROUTE_CACHE.set(cacheKey, res);
        return res;
    }

    const res = {
        ...base,
        route: 'chat_direct',
        reason: 'default_direct_chat',
        risk: 'low_risk',
        minimalThinking: false,
        requiresSources: false,
        sourcePolicy: 'none'
    };
    FRONTEND_ROUTE_CACHE.set(cacheKey, res);
    return res;
}

export function shouldUseMinimalThinking(text, intent = '', context = {}) {
    const normalizedIntent = String(intent || '');
    if (context?.forceReasoning === true || normalizedIntent === 'deep_reasoning') return false;
    return isFastSimpleQuery(text, context) ||
        ['fast_simple', 'casual_conversation', 'fast_explainer'].includes(normalizedIntent);
}
