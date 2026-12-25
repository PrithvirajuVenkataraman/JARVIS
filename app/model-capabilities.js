// Model capacities are architectural limits, not account quotas. Account quotas live on the server.
// knowledgeCutoff (YYYY-MM) drives deterministic post-cutoff web-search routing and semantic router caching.
export const DEFAULT_KNOWLEDGE_CUTOFF = '2024-06';
const groq = (maxCompletionTokens, reasoning = 'effort', knowledgeCutoff = DEFAULT_KNOWLEDGE_CUTOFF) => ({ provider: 'groq', contextWindow: 131072, maxCompletionTokens, reasoning, reasoningIncludedInCompletion: true, tokensPerSecond: 350, knowledgeCutoff });
const gemini = (reasoning = 'budget', knowledgeCutoff = '2025-03') => ({ provider: 'gemini', contextWindow: 1048576, maxCompletionTokens: 65536, separateInputLimit: true, reasoning, reasoningIncludedInCompletion: true, tokensPerSecond: 200, knowledgeCutoff });
export const GEMMA_CHAT_MODELS = ['gemma-4-31b-it', 'gemma-4-26b-a4b-it'];
export const MODEL_CAPABILITIES = Object.freeze({
    'openai/gpt-oss-120b': { ...groq(65536, 'effort', '2024-06'), tokensPerSecond: 500, minimumReasoningTokens: 128 },
    'openai/gpt-oss-20b': { ...groq(65536, 'effort', '2024-06'), tokensPerSecond: 1000, minimumReasoningTokens: 128 },
    'qwen/qwen3.8-27b': { ...groq(16384, 'effort', '2025-03'), tokensPerSecond: 450, canDisableReasoning: true },
    'openai/gpt-oss-safeguard-20b': groq(65536, 'effort', '2024-06'),
    'qwen-2.5-coder-32b': groq(16384, 'none', '2024-09'),
    'deepseek-r1-distill-qwen-32b': groq(16384, 'fixed', '2024-07'),
    'gemma2-9b-it': { ...groq(8192, 'none', '2024-06'), contextWindow: 8192 },
    'gemini-2.5-flash': { ...gemini('budget', '2025-01'), canDisableReasoning: true },
    'gemini-2.5-flash-lite': { ...gemini('budget', '2025-01'), canDisableReasoning: true },
    'gemini-2.5-pro': { ...gemini('budget', '2025-01'), minimumReasoningTokens: 128 },
    'gemini-2.0-flash': { ...gemini('none', '2024-08'), maxCompletionTokens: 8192 },
    'gemini-1.5-flash': { ...gemini('none', '2024-05'), maxCompletionTokens: 8192 },
    'gemini-3.5-flash-lite': { ...gemini('level', '2025-03'), canDisableReasoning: true },
    ...Object.fromEntries(['gemini-3.5-flash', 'gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.8-flash', 'gemini-flash-latest'].map(model => [model, gemini('level', '2025-03')])),
    'gemma-4-31b-it': { ...gemini('gemma_level', '2025-03'), contextWindow: 262144, maxCompletionTokens: 32768, tokensPerSecond: 45 },
    'gemma-4-26b-a4b-it': { ...gemini('gemma_level', '2025-03'), contextWindow: 262144, maxCompletionTokens: 32768, tokensPerSecond: 70 },
    'gemini-4-hydrogen': { ...gemini('level', '2025-06'), separateInputLimit: false }
});

export function canonicalModel(model = '') {
    const name = String(model).trim().toLowerCase().replace(/^models\//, '');
    if (/^gpt-oss-(?:120|20)b$/.test(name)) return `openai/${name}`;
    if (name === 'openai/safety-gpt-oss-20b' || name === 'safety-gpt-oss-20b') return 'openai/gpt-oss-safeguard-20b';
    if (/^(?:qwen\/)?qwen-?3\.8-27b$/.test(name)) return 'qwen/qwen3.8-27b';
    return name;
}

export function isValidYearMonth(value) {
    return typeof value === 'string' && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(value.trim());
}

function readCutoffOverrides() {
    const raw = (typeof process !== 'undefined' && process?.env?.JARVIS_MODEL_CUTOFF_OVERRIDES) || '';
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

export function getModelKnowledgeCutoff(model = '', provider = '') {
    const name = canonicalModel(model);
    const overrides = readCutoffOverrides();
    if (name && isValidYearMonth(overrides[name])) return overrides[name].trim();
    if (model && isValidYearMonth(overrides[String(model).trim()])) return overrides[String(model).trim()].trim();
    const known = MODEL_CAPABILITIES[name];
    if (known && isValidYearMonth(known.knowledgeCutoff)) return known.knowledgeCutoff;
    if (name.startsWith('gemini-') || GEMMA_CHAT_MODELS.includes(name) || provider === 'gemini') return '2025-01';
    return DEFAULT_KNOWLEDGE_CUTOFF;
}

export function getModelCapabilities(model, provider = '') {
    const name = canonicalModel(model);
    const known = MODEL_CAPABILITIES[name];
    const inferred = provider || (isGoogleChatModel(name) ? 'gemini' : 'groq');
    const knowledgeCutoff = getModelKnowledgeCutoff(name, inferred);
    return { ...(known || { provider: inferred, contextWindow: 32768, maxCompletionTokens: 4096, reasoning: 'none', reasoningIncludedInCompletion: true, tokensPerSecond: 100 }), knowledgeCutoff, model: name, known: Boolean(known) };
}

export function compareYearMonth(a, b) {
    if (!isValidYearMonth(a) || !isValidYearMonth(b)) return 0;
    return a < b ? -1 : a > b ? 1 : 0;
}

const MONTH_TABLE = Object.freeze([
    ['january', 1], ['jan', 1], ['janury', 1], ['januray', 1], ['jaunary', 1],
    ['february', 2], ['feb', 2], ['februry', 2], ['febuary', 2], ['febrary', 2], ['februray', 2],
    ['march', 3], ['mar', 3], ['mrac', 3], ['mrach', 3], ['marrch', 3],
    ['april', 4], ['apr', 4], ['aprl', 4], ['apirl', 4],
    ['may', 5],
    ['june', 6], ['jun', 6], ['jue', 6],
    ['july', 7], ['jul', 7], ['jly', 7],
    ['august', 8], ['aug', 8], ['augst', 8], ['agust', 8], ['auguts', 8],
    ['september', 9], ['sept', 9], ['sep', 9], ['septmber', 9], ['septembr', 9], ['setember', 9], ['sepetember', 9],
    ['october', 10], ['oct', 10], ['octobr', 10], ['octber', 10], ['octobor', 10],
    ['november', 11], ['nov', 11], ['novembr', 11], ['novmber', 11], ['noveber', 11],
    ['december', 12], ['dec', 12], ['decembr', 12], ['decmber', 12], ['decemeber', 12]
]);
const MONTH_MAP = new Map(MONTH_TABLE);
const pad2 = n => String(n).padStart(2, '0');
const toYm = (y, m) => `${y}-${pad2(Math.min(12, Math.max(1, m)))}`;
const shiftMonths = (date, deltaMonths) => {
    const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + deltaMonths, 1));
    return toYm(d.getUTCFullYear(), d.getUTCMonth() + 1);
};
const MONTH_NAME_RE = [...MONTH_MAP.keys()].sort((a, b) => b.length - a.length).join('|');

function levenshtein(a, b) {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    const prev2 = new Array(b.length + 1).fill(0);
    const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    const curr = new Array(b.length + 1).fill(0);
    for (let i = 1; i <= a.length; i++) {
        curr[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            let best = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
            // Adjacent transposition (Damerau-Levenshtein): "recnetly" <-> "recently" is distance 1.
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
                best = Math.min(best, prev2[j - 2] + 1);
            }
            curr[j] = best;
        }
        for (let j = 0; j <= b.length; j++) { prev2[j] = prev[j]; prev[j] = curr[j]; }
    }
    return prev[b.length];
}

function resolveMonthToken(token = '') {
    const clean = String(token || '').toLowerCase().replace(/[^a-z]/g, '');
    if (!clean) return null;
    if (MONTH_MAP.has(clean)) return MONTH_MAP.get(clean);
    if (clean.length < 4) return null;
    const FULL = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
    let bestIdx = -1;
    let bestDist = 3;
    for (let i = 0; i < FULL.length; i++) {
        const d = levenshtein(clean, FULL[i]);
        if (d < bestDist && d <= (FULL[i].length >= 7 ? 2 : 1)) {
            bestDist = d;
            bestIdx = i + 1;
        }
    }
    return bestIdx > 0 ? bestIdx : null;
}

const RELATIVE_LIVE_RE = /\b(?:today|tonight|tomorrow|tmrw|yesterday|right\s+now|currently|presently|as\s+of\s+(?:now|today)|so\s+far|(?:this|next)\s+(?:week|wk|month|mnth|quarter|qrtr|year|yr)|last\s+(?:week|wk|month|mnth|quarter|qrtr|night)|(?:past|last)\s+\d+\s+(?:days?|weeks?|months?|years?)|latest|newest|most\s+recent|recent|recently|lately|up[-\s]?to[-\s]?date|any\s+(?:new\s+)?updates?|fresh\s+(?:news|updates?|info|details?|reports?)|just\s+(?:happened|released|announced|out|dropped|launched)|happening\s+(?:now|right\s+now)|what(?:'?s|\s+is)\s+new|upcoming|breaking|live\s+score|live\s+update|ongoing|these\s+days|nowadays|at\s+present)\b/i;
const FUZZY_RELATIVE_TARGETS = Object.freeze(['today', 'tonight', 'tomorrow', 'yesterday', 'currently', 'recently', 'latest', 'upcoming', 'presently']);
const FUZZY_RELATIVE_SAFE_SKIP = new Set(['later', 'least', 'latter', 'water', 'lates', 'tones', 'today', 'recite', 'center', 'parent', 'resent', 'recent', 'newest', 'latest', 'current', 'currents', 'currency', 'currencies', 'concurrent', 'present', 'presents', 'presence', 'decent', 'accent', 'ascent', 'percent', 'descent', 'consent']);

function matchFuzzyRelativeLiveToken(text = '') {
    const words = String(text || '').toLowerCase().match(/[a-z]{5,12}/g) || [];
    for (const word of words) {
        if (FUZZY_RELATIVE_SAFE_SKIP.has(word)) continue;
        // Collapse 3+ repeated letters (e.g., "currrently" -> "currently", "todaay" kept via Levenshtein)
        const collapsed = word.replace(/([a-z])\1{2,}/g, '$1$1');
        for (const target of FUZZY_RELATIVE_TARGETS) {
            if (collapsed === target) return word;
            if (Math.abs(word.length - target.length) > 1 && Math.abs(collapsed.length - target.length) > 1) continue;
            // Require distance === 1 (tight enough to reject "currency"/"current" vs "currently" while catching real typos)
            const d = Math.min(levenshtein(word, target), levenshtein(collapsed, target));
            if (d === 1 && !word.endsWith('ly') === !target.endsWith('ly')) return word;
        }
    }
    return '';
}
const PAST_AGO_RE = /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|fifty|hundred)\s+(day|days|week|weeks|month|months|year|years|decade|decades|centur(?:y|ies))\s+ago\b/i;
const RELATIVE_OFFSET_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twenty: 20, thirty: 30, fifty: 50, hundred: 100 };

/**
 * Extracts explicit and relative dates/timeframes from arbitrary user queries
 * (including typos, quarters, fiscal years, written months, ISO dates, and
 * DD/MM/YYYY) while avoiding false positives on events like "26/11" or "9/11"
 * and numeric measurements like "2026px" / "$2026".
 */
export function extractQueryTimeframe(query = '', options = {}) {
    const raw = String(query || '').trim();
    const now = options.now instanceof Date ? options.now : (options.now ? new Date(options.now) : new Date());
    const currentYm = toYm(now.getUTCFullYear(), now.getUTCMonth() + 1);
    const currentYear = now.getUTCFullYear();
    const dates = [];
    const matchedExpressions = [];
    const seenYearsWithMonth = new Set();

    const addDate = (ym, expr, precision) => {
        if (!isValidYearMonth(ym)) return;
        dates.push({ ym, year: Number(ym.slice(0, 4)), month: Number(ym.slice(5, 7)), expr, precision });
        if (precision === 'month' || precision === 'day') seenYearsWithMonth.add(Number(ym.slice(0, 4)));
        if (!matchedExpressions.includes(expr)) matchedExpressions.push(expr);
    };

    // Neutralize biology/physics/programming idioms so relative words don't false-trigger.
    const sanitized = raw
        .replace(/\b(?:most\s+recent|latest|last)\s+common\s+ancestor\b/gi, '')
        .replace(/\b(?:alternating|direct|electric|electrical|ocean|water|eddy|convection|thermal|ac|dc)\s+currents?\b/gi, '')
        .replace(/\b(?:new|last)\s+(?:keyword|operator|instance|object|array|class|index|element|node|line|row|page|step|word)\b/gi, '');

    // 1. ISO full/partial dates: 2026-03-14, 2026/03/14, 2026-03
    for (const m of sanitized.matchAll(/\b(1[89]\d{2}|20\d{2})[-/.](0[1-9]|1[0-2])(?:[-/.](0[1-9]|[12]\d|3[01]))?\b/g)) {
        addDate(toYm(Number(m[1]), Number(m[2])), m[0], m[3] ? 'day' : 'month');
    }

    // 2. Numeric DD/MM/YYYY or MM/DD/YYYY (strictly requires 4-digit year so "26/11" & "9/11" are ignored)
    for (const m of sanitized.matchAll(/\b(\d{1,2})[/-](\d{1,2})[/-](1[89]\d{2}|20\d{2})\b/g)) {
        const a = Number(m[1]);
        const b = Number(m[2]);
        const y = Number(m[3]);
        if (a >= 1 && a <= 12 && b >= 1 && b <= 31) {
            // If both <= 12, be conservative and pick the later month so we never miss a post-cutoff date.
            const month = b <= 12 ? Math.max(a, b) : a;
            addDate(toYm(y, month), m[0], 'day');
        } else if (b >= 1 && b <= 12 && a >= 1 && a <= 31) {
            addDate(toYm(y, b), m[0], 'day');
        }
    }

    // 3. Written month + year (both orders, exact + fuzzy typo matching)
    const dmyRe = new RegExp(`\\b(?:(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?)?(${MONTH_NAME_RE}|[a-z]{4,10})\\.?,?\\s+(?:(\\d{1,2})(?:st|nd|rd|th)?,?\\s+)?(1[89]\\d{2}|20\\d{2})\\b`, 'gi');
    for (const m of sanitized.matchAll(dmyRe)) {
        const monthNum = resolveMonthToken(m[2]);
        if (!monthNum) continue;
        const hasDay = Boolean(m[1] || m[3]);
        addDate(toYm(Number(m[4]), monthNum), m[0].trim(), hasDay ? 'day' : 'month');
    }
    const ymdWrittenRe = new RegExp(`\\b(1[89]\\d{2}|20\\d{2})[-,\\s]+(${MONTH_NAME_RE}|[a-z]{4,10})\\.?\\s*(?:(\\d{1,2})(?:st|nd|rd|th)?)?\\b`, 'gi');
    for (const m of sanitized.matchAll(ymdWrittenRe)) {
        const monthNum = resolveMonthToken(m[2]);
        if (!monthNum) continue;
        addDate(toYm(Number(m[1]), monthNum), m[0].trim(), m[3] ? 'day' : 'month');
    }

    // 4. Quarters & halves: Q1 2026, Q4'25, H2 2026
    for (const m of sanitized.matchAll(/\bQ([1-4])\s*['’]?(?:(1[89]\d{2}|20\d{2})|(\d{2}))\b/gi)) {
        const q = Number(m[1]);
        const y = m[2] ? Number(m[2]) : (2000 + Number(m[3]));
        addDate(toYm(y, q * 3), m[0], 'month'); // End of quarter (conservative)
    }
    for (const m of sanitized.matchAll(/\bH([12])\s*['’]?(?:(1[89]\d{2}|20\d{2})|(\d{2}))\b/gi)) {
        const h = Number(m[1]);
        const y = m[2] ? Number(m[2]) : (2000 + Number(m[3]));
        addDate(toYm(y, h === 1 ? 6 : 12), m[0], 'month');
    }

    // 5. Part-of-year qualifiers: early 2026, mid-2026, late 2025
    for (const m of sanitized.matchAll(/\b(early|mid|middle|late|end\s+of|start\s+of|beginning\s+of)\s*[-]?\s*(1[89]\d{2}|20\d{2})\b/gi)) {
        const qual = m[1].toLowerCase();
        const y = Number(m[2]);
        const month = /early|start|begin/.test(qual) ? 3 : /mid/.test(qual) ? 7 : 12;
        addDate(toYm(y, month), m[0], 'month');
    }

    // 6. Fiscal years: FY2026, FY 26, 2025-26, 2025–2026
    for (const m of sanitized.matchAll(/\bFY\s*['’]?(?:(20\d{2})|(\d{2}))\b/gi)) {
        const y = m[1] ? Number(m[1]) : (2000 + Number(m[2]));
        addDate(toYm(y, 12), m[0], 'year');
    }
    for (const m of sanitized.matchAll(/\b(1[89]\d{2}|20\d{2})\s*[-–/]\s*(?:(1[89]\d{2}|20\d{2})|(\d{2}))\b/g)) {
        const startY = Number(m[1]);
        const endY = m[2] ? Number(m[2]) : (Math.floor(startY / 100) * 100 + Number(m[3]));
        if (endY >= startY && endY - startY <= 2) {
            addDate(toYm(endY, 12), m[0], 'year');
        }
    }

    // 7. Standalone 4-digit years (skip currency/unit/pixel/code-like/BC/BCE/port/RFC/ISO contexts; browser-safe without variable lookbehind)
    const NON_YEAR_PREFIX_RE = /(?:^|[\s(])(?:http|https|rfc|iso|ieee|iec|port|room|suite|apt|unit|ext|pin|zip|error|code|status|errno|issue|pr|bug|ticket|build|rev|ver|version|model|no\.?|num\.?|id)\s*[:#-]?\s*$/i;
    for (const m of sanitized.matchAll(/(?<![$€£₹¥:\w.])(1[89]\d{2}|20\d{2})(?![\w.%]|\s*(?:bc|bce|px|em|rem|ms|sec|min|kg|km|gb|mb|kb|tb|hz|mhz|ghz|mah|w|v|mAh|dollars?|usd|inr|rs|eur|gbp)\b)/gi)) {
        const y = Number(m[1]);
        if (y < 1800 || y > currentYear + 5) continue;
        if (seenYearsWithMonth.has(y)) continue;
        const prefix = sanitized.slice(Math.max(0, m.index - 16), m.index);
        if (NON_YEAR_PREFIX_RE.test(prefix)) continue;
        addDate(toYm(y, 12), m[0], 'year');
    }

    // 7b. Decades (e.g., "1990s" -> 1999, "2020s" -> 2029) & spoken word years ("twenty twenty six" from VTT)
    for (const m of sanitized.matchAll(/\b(1[89]\d|20\d)0s\b/gi)) {
        const endYear = Number(m[1]) * 10 + 9;
        addDate(toYm(endYear, 12), m[0], 'year');
    }
    const SPOKEN_ONES = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
    const SPOKEN_TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50 };
    for (const m of sanitized.matchAll(/\btwenty[\s-]+(twenty|thirty|forty|fifty)(?:[\s-]+(one|two|three|four|five|six|seven|eight|nine))?\b|\btwenty[\s-]+(ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen)\b/gi)) {
        const y = m[3] ? (2000 + SPOKEN_ONES[m[3].toLowerCase()]) : (2000 + SPOKEN_TENS[m[1].toLowerCase()] + (m[2] ? SPOKEN_ONES[m[2].toLowerCase()] : 0));
        if (y >= 2010 && y <= currentYear + 5) addDate(toYm(y, 12), m[0], 'year');
    }

    // 8. Relative "N units ago"
    let hasPastAgo = false;
    const agoMatch = sanitized.match(PAST_AGO_RE);
    if (agoMatch) {
        hasPastAgo = true;
        const count = Number(agoMatch[1]) || RELATIVE_OFFSET_WORDS[agoMatch[1].toLowerCase()] || 1;
        const unit = agoMatch[2].toLowerCase();
        const deltaMonths = /day|week/.test(unit) ? -Math.ceil(count / 30)
            : /month/.test(unit) ? -count
            : /year/.test(unit) ? -count * 12
            : /decade/.test(unit) ? -count * 120
            : -count * 1200;
        addDate(shiftMonths(now, deltaMonths), agoMatch[0], /year|decade|centur/.test(unit) ? 'year' : 'month');
    }

    // 9. Relative current/recent/upcoming terms (exact + universal Levenshtein typo tolerance)
    const relMatch = sanitized.match(RELATIVE_LIVE_RE);
    const fuzzyRelToken = !relMatch ? matchFuzzyRelativeLiveToken(sanitized) : '';
    const hasOpenEndedSince = /\bsince\s+(?:(?:early|mid|late|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+)?(1[89]\d{2}|20\d{2})\b/i.test(sanitized)
        && !/\b(?:to|until|till|through)\s+(?:[a-z]+\s+)?(1[89]\d{2}|20\d{2})\b/i.test(sanitized);
    const hasRelativeLive = Boolean(relMatch) || Boolean(fuzzyRelToken) || hasOpenEndedSince;
    if (relMatch) {
        matchedExpressions.push(relMatch[0]);
    } else if (fuzzyRelToken) {
        matchedExpressions.push(fuzzyRelToken);
    } else if (hasOpenEndedSince) {
        matchedExpressions.push('since_present');
    }
    const isLastYear = /\blast\s+year\b/i.test(sanitized);
    if (isLastYear) {
        addDate(toYm(currentYear - 1, 12), 'last year', 'year');
    }

    // Pick the LATEST referenced date (so "compare 2020 and 2026" triggers post-cutoff!).
    dates.sort((a, b) => compareYearMonth(a.ym, b.ym));
    const latestDate = dates.length ? dates[dates.length - 1] : null;
    return {
        currentYm,
        dates,
        latestDate,
        hasRelativeLive,
        hasPastAgo,
        matchedExpressions
    };
}

/**
 * Determines whether a query references facts at/after a model's knowledgeCutoff (YYYY-MM).
 * Conservative on boundary months/years so uncertain post-cutoff facts always trigger live search.
 */
export function evaluateKnowledgeCutoff(query = '', modelOrCutoff = '', options = {}) {
    const cutoffYm = isValidYearMonth(modelOrCutoff)
        ? modelOrCutoff.trim()
        : getModelKnowledgeCutoff(modelOrCutoff, options.provider || '');
    const tf = extractQueryTimeframe(query, options);
    const cutoffYear = Number(cutoffYm.slice(0, 4));
    const currentIsAfterCutoff = compareYearMonth(tf.currentYm, cutoffYm) >= 0;

    if (tf.latestDate) {
        const { ym, year, precision } = tf.latestDate;
        if (precision === 'year') {
            if (year > cutoffYear) {
                return { postCutoff: true, reason: 'explicit_year_after_cutoff', detectedYearMonth: ym, cutoffYearMonth: cutoffYm, matchedExpressions: tf.matchedExpressions, ambiguity: 'year_only' };
            }
            if (year === cutoffYear) {
                return { postCutoff: true, reason: 'cutoff_year_boundary', detectedYearMonth: ym, cutoffYearMonth: cutoffYm, matchedExpressions: tf.matchedExpressions, ambiguity: 'year_only' };
            }
        } else {
            const cmp = compareYearMonth(ym, cutoffYm);
            if (cmp > 0) {
                return { postCutoff: true, reason: 'explicit_date_after_cutoff', detectedYearMonth: ym, cutoffYearMonth: cutoffYm, matchedExpressions: tf.matchedExpressions, ambiguity: 'none' };
            }
            if (cmp === 0) {
                return { postCutoff: true, reason: 'cutoff_month_boundary', detectedYearMonth: ym, cutoffYearMonth: cutoffYm, matchedExpressions: tf.matchedExpressions, ambiguity: 'none' };
            }
        }
    }

    if (tf.hasRelativeLive && currentIsAfterCutoff) {
        return { postCutoff: true, reason: 'relative_after_cutoff', detectedYearMonth: tf.currentYm, cutoffYearMonth: cutoffYm, matchedExpressions: tf.matchedExpressions, ambiguity: 'relative' };
    }

    return { postCutoff: false, reason: tf.latestDate ? 'pre_cutoff' : 'no_temporal_signal', detectedYearMonth: tf.latestDate?.ym || null, cutoffYearMonth: cutoffYm, matchedExpressions: tf.matchedExpressions, ambiguity: 'none' };
}

export function isGoogleChatModel(model) {
    const name = canonicalModel(model);
    return name.startsWith('gemini-') || GEMMA_CHAT_MODELS.includes(name);
}

// This estimates text, not encoded file size. Provider-reported usage calibrates server estimates.
export function estimateTextTokens(text = '') {
    let ascii = 0, unicode = 0;
    for (const character of String(text)) {
        if (character.codePointAt(0) < 128) ascii++; else unicode++;
    }
    return Math.ceil(ascii / 3.8 + unicode);
}
