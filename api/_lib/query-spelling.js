// Generic linguistic normalization for split compound words, detached affixes,
// speech-to-text spacing errors, and bounded typographical mistakes.

const BOUND_PREFIXES = new Set([
    'un', 'dis', 'mis', 'non', 'inter', 'intra', 'trans', 'semi', 'poly', 'multi',
    'hyper', 'omni', 'pseudo', 'quasi', 'retro', 'cyber', 'crypto', 'bio', 'geo',
    'tele', 'eco', 'macro', 'micro', 'mega', 'electro', 'hydro', 'photo', 'thermo',
    'neuro', 'socio', 'techno'
]);

const PRODUCTIVE_JOIN_PREFIXES = new Set([
    'de', 're', 'sub', 'pre', 'pro', 'anti', 'counter', 'over', 'under', 'super', 'co'
]);

const FOREIGN_OR_LATIN_SECOND_WORDS = new Set([
    'facto', 'jure', 'novo', 'terre', 'luxe', 'la', 'le', 'les', 'los', 'las',
    'du', 'des', 'van', 'von', 'el', 'al'
]);

const BOUND_SUFFIXES = new Set([
    'tion', 'ation', 'ition', 'ution', 'sion', 'ment', 'ness', 'ity', 'ical',
    'ious', 'eous', 'uous', 'ize', 'ise', 'ify', 'logy', 'graphy', 'metry',
    'nomy', 'sophy', 'phobia', 'cracy', 'ization', 'isation', 'ency', 'ancy'
]);

const STANDALONE_TWO_LETTER_STOPS = new Set([
    'of', 'in', 'to', 'on', 'at', 'by', 'as', 'is', 'or', 'an', 'we', 'he',
    'it', 'so', 'no', 'my', 'up', 'me', 'if', 'am', 'be', 'do', 're', 'vs'
]);

const COMMON_SHORT_STOPWORDS = new Set([
    'the', 'and', 'for', 'are', 'was', 'were', 'has', 'have', 'had', 'not',
    'but', 'you', 'your', 'our', 'their', 'this', 'that', 'these', 'those',
    'with', 'from', 'into', 'onto', 'upon', 'about', 'after', 'before',
    'what', 'which', 'who', 'when', 'where', 'why', 'how', 'can', 'could',
    'will', 'would', 'should', 'may', 'might', 'must', 'all', 'any', 'each'
]);

/** Merges high-confidence detached affixes and bound prefixes without mutating valid phrases. */
export function normalizeQueryCompoundSplits(text = '') {
    const raw = String(text || '');
    if (!raw.trim()) return raw;
    const tokens = raw.split(/(\s+)/);
    const out = [];
    for (let i = 0; i < tokens.length; i++) {
        const cur = tokens[i];
        if (!cur || /^\s+$/.test(cur)) {
            out.push(cur);
            continue;
        }
        const nextSpace = tokens[i + 1];
        const nextWord = tokens[i + 2];
        if (nextSpace && /^\s+$/.test(nextSpace) && nextWord && /^[a-z]+(?:[?!.,:;])?$/.test(nextWord)) {
            const left = cur.replace(/^["'(\[]+/, '');
            const leftPrefix = cur.slice(0, cur.length - left.length);
            const rightClean = nextWord.replace(/[?!.,:;]+$/, '');
            const rightSuffix = nextWord.slice(rightClean.length);
            const leftLower = left.toLowerCase();
            const isAlphaLeft = /^[a-z]+$/.test(leftLower);
            const isStrictLowerRight = rightClean.length >= 3 && !COMMON_SHORT_STOPWORDS.has(rightClean);

            const isStrictBoundJoin = isAlphaLeft && isStrictLowerRight && (
                (BOUND_PREFIXES.has(leftLower) && rightClean.length >= 4) ||
                (leftLower === 'de' && left === 'de' && rightClean.length >= 5 && !FOREIGN_OR_LATIN_SECOND_WORDS.has(rightClean)) ||
                (left.length >= 3 && BOUND_SUFFIXES.has(rightClean) && !COMMON_SHORT_STOPWORDS.has(leftLower))
            );
            if (isStrictBoundJoin) {
                out.push(`${leftPrefix}${left}${rightClean}${rightSuffix}`);
                i += 2;
                continue;
            }
        }
        out.push(cur);
    }
    return out.join('');
}

/** Generates candidate compound-merged query strings for split prefixes/words. */
export function expandCompoundSplitVariants(query = '') {
    const base = String(query || '').trim();
    if (!base) return [];
    const strictNormalized = normalizeQueryCompoundSplits(base);
    const variants = [];
    if (strictNormalized && strictNormalized !== base) variants.push(strictNormalized);

    const words = strictNormalized.split(/\s+/).filter(Boolean);
    for (let i = 0; i < words.length - 1; i++) {
        const w1 = words[i].replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, '');
        const w2Clean = words[i + 1].replace(/^[^a-zA-Z]+|[^a-zA-Z?!.,:;]+$/g, '');
        const w2Bare = w2Clean.replace(/[?!.,:;]+$/, '');
        const w2Lower = w2Bare.toLowerCase();
        const w1Lower = w1.toLowerCase();
        if (!/^[a-z]+$/.test(w1Lower) || !/^[a-z]+$/.test(w2Lower)) continue;
        if (w2Lower.length < 4 || COMMON_SHORT_STOPWORDS.has(w2Lower)) continue;
        if (STANDALONE_TWO_LETTER_STOPS.has(w1Lower) && !PRODUCTIVE_JOIN_PREFIXES.has(w1Lower) && !BOUND_PREFIXES.has(w1Lower)) continue;
        if ((PRODUCTIVE_JOIN_PREFIXES.has(w1Lower) || BOUND_PREFIXES.has(w1Lower)) && !FOREIGN_OR_LATIN_SECOND_WORDS.has(w2Lower)) {
            const joined = words.slice(0, i).concat(`${words[i]}${words[i + 1]}`, words.slice(i + 2)).join(' ');
            if (joined && joined !== base && !variants.includes(joined)) variants.push(joined);
        }
    }
    return variants.slice(0, 3);
}

/** Returns merged adjacent token pairs for compound-aware lexical matching. */
export function adjacentCompoundCandidates(tokens = []) {
    const list = Array.isArray(tokens) ? tokens : [];
    const pairs = [];
    for (let i = 0; i < list.length - 1; i++) {
        const a = String(list[i] || '').toLowerCase();
        const b = String(list[i + 1] || '').toLowerCase();
        if (!/^\p{L}{2,}$/u.test(a) || !/^\p{L}{3,}$/u.test(b)) continue;
        if (COMMON_SHORT_STOPWORDS.has(b)) continue;
        if (STANDALONE_TWO_LETTER_STOPS.has(a) && !BOUND_SUFFIXES.has(b) && !PRODUCTIVE_JOIN_PREFIXES.has(a)) continue;
        pairs.push({ index: i, left: a, right: b, joined: `${a}${b}` });
    }
    return pairs;
}

/** Computes bounded Optimal String Alignment (Damerau-Levenshtein) edit distance. */
export function damerauLevenshtein(a = '', b = '', maxDist = 2) {
    const s = String(a);
    const t = String(b);
    const m = s.length;
    const n = t.length;
    if (Math.abs(m - n) > maxDist) return maxDist + 1;
    if (s === t) return 0;
    const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) {
        let rowMin = maxDist + 1;
        for (let j = 1; j <= n; j++) {
            const cost = s[i - 1] === t[j - 1] ? 0 : 1;
            let val = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
            if (i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) {
                val = Math.min(val, dp[i - 2][j - 2] + 1);
            }
            dp[i][j] = val;
            if (val < rowMin) rowMin = val;
        }
        if (rowMin > maxDist) return maxDist + 1;
    }
    return dp[m][n];
}

function trigramDice(a, b) {
    if (a.length < 3 || b.length < 3) return 0;
    const grams = str => {
        const set = new Map();
        for (let i = 0; i <= str.length - 3; i++) {
            const g = str.slice(i, i + 3);
            set.set(g, (set.get(g) || 0) + 1);
        }
        return set;
    };
    const ga = grams(a);
    const gb = grams(b);
    let overlap = 0;
    for (const [g, count] of ga) {
        if (gb.has(g)) overlap += Math.min(count, gb.get(g));
    }
    return (2 * overlap) / (Math.max(1, a.length - 2) + Math.max(1, b.length - 2));
}

function phoneticCanonical(word = '') {
    return String(word || '')
        .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/ph/g, 'f').replace(/v/g, 'w').replace(/z/g, 'j')
        .replace(/th/g, 't').replace(/dh/g, 'd').replace(/bh/g, 'b')
        .replace(/kh/g, 'k').replace(/gh/g, 'g').replace(/ch/g, 'c')
        .replace(/sh[iu]n$/g, 'tion').replace(/zh[iu]n$/g, 'sion')
        .replace(/sh/g, 's').replace(/ck/g, 'k').replace(/q/g, 'k')
        .replace(/([a-z])\1+/g, '$1');
}

/** Finds a closely misspelled equivalent word inside a document vocabulary set.
 *  Wrong-match guard: near-tied distinct candidates return '' (no repair)
 *  rather than silently choosing whichever came first. */
export function fuzzyTokenMatch(queryToken, docWords) {
    const q = String(queryToken || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    if (q.length < 5 || !/^\p{L}+$/u.test(q)) return '';
    const qFold = phoneticCanonical(q);
    const maxDist = q.length >= 8 ? 2 : 1;
    const scored = [];
    for (const rawWord of docWords) {
        const w = String(rawWord || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        if (w.length < 4 || !/^\p{L}+$/u.test(w) || w === q) continue;
        const wFold = phoneticCanonical(w);
        // First sound must agree after folding (ph/f, v/w, z/j, c/k...),
        // so a typo never jumps to an unrelated word.
        if (wFold[0] !== qFold[0]) continue;
        let score = Infinity;
        if (Math.abs(w.length - q.length) <= maxDist) {
            const dist = damerauLevenshtein(q, w, maxDist);
            if (dist <= maxDist) score = Math.min(score, dist);
        }
        if (qFold === wFold) score = Math.min(score, 0.5);
        else {
            const foldDist = damerauLevenshtein(qFold, wFold, maxDist);
            if (foldDist <= maxDist) score = Math.min(score, foldDist + 0.25);
            else if (q.length >= 7 && Math.abs(w.length - q.length) <= 3 && w.slice(0, 3) === q.slice(0, 3)
                && trigramDice(q, w) >= 0.70) score = Math.min(score, 2.5);
        }
        if (Number.isFinite(score)) scored.push({ word: w, score });
    }
    if (!scored.length) return '';
    scored.sort((a, b) => a.score - b.score || a.word.localeCompare(b.word));
    if (scored.length > 1 && scored[1].score <= scored[0].score + 0.45) return '';
    return scored[0].word;
}

/** Repairs split words and typos in a query using canonical vocabulary from retrieved results. */
export function repairQueryFromEvidence(query = '', sources = []) {
    const base = normalizeQueryCompoundSplits(query);
    if (!Array.isArray(sources) || !sources.length) return base;
    const vocabFreq = new Map();
    for (const src of sources) {
        const titleWords = String(src?.title || '').toLowerCase().match(/[\p{L}]{4,}/gu) || [];
        const bodyWords = String(src?.snippet || src?.description || src?.fullArticleText || '').toLowerCase().match(/[\p{L}]{4,}/gu) || [];
        for (const w of new Set(titleWords)) vocabFreq.set(w, (vocabFreq.get(w) || 0) + 2);
        for (const w of new Set(bodyWords)) vocabFreq.set(w, (vocabFreq.get(w) || 0) + 1);
    }
    const vocabSet = new Set([...vocabFreq.entries()].filter(([, freq]) => freq >= 2).map(([w]) => w));
    if (!vocabSet.size) return base;

    const parts = base.split(/(\s+)/);
    const wordPositions = [];
    for (let i = 0; i < parts.length; i++) {
        if (parts[i] && !/^\s+$/.test(parts[i])) wordPositions.push(i);
    }

    // 1. Merge split adjacent tokens when their exact concatenation exists in retrieved evidence.
    const mergedIndices = new Set();
    for (let p = 0; p < wordPositions.length - 1; p++) {
        const i1 = wordPositions[p];
        const i2 = wordPositions[p + 1];
        if (mergedIndices.has(i1)) continue;
        const raw1 = parts[i1];
        const raw2 = parts[i2];
        const c1 = raw1.replace(/^["'(\[]+/, '');
        const c2 = raw2.replace(/[?!.,:;"')\]]+$/, '');
        if (!/^[a-z]{2,}$/i.test(c1) || !/^[a-z]{3,}$/i.test(c2)) continue;
        const lower1 = c1.toLowerCase();
        const lower2 = c2.toLowerCase();
        if (STANDALONE_TWO_LETTER_STOPS.has(lower1) && !BOUND_SUFFIXES.has(lower2) && !PRODUCTIVE_JOIN_PREFIXES.has(lower1)) continue;
        if (COMMON_SHORT_STOPWORDS.has(lower2)) continue;
        const candidate = `${lower1}${lower2}`;
        if (vocabSet.has(candidate) && !vocabSet.has(lower1)) {
            const leftPrefix = raw1.slice(0, raw1.length - c1.length);
            const rightSuffix = raw2.slice(c2.length);
            const cased = /^[A-Z]/.test(c1) ? `${candidate[0].toUpperCase()}${candidate.slice(1)}` : candidate;
            parts[i1] = `${leftPrefix}${cased}${rightSuffix}`;
            parts[i2] = '';
            if (i2 > 0 && /^\s+$/.test(parts[i2 - 1])) parts[i2 - 1] = '';
            mergedIndices.add(i2);
        }
    }

    // 2. Correct single-word typos absent from evidence using high-confidence fuzzy evidence matches.
    for (const idx of wordPositions) {
        const tok = parts[idx];
        if (!tok) continue;
        const clean = tok.replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, '');
        const lower = clean.toLowerCase();
        if (lower.length < 5 || COMMON_SHORT_STOPWORDS.has(lower) || vocabFreq.has(lower)) continue;
        const match = fuzzyTokenMatch(lower, vocabSet);
        if (match && match !== lower) {
            const cased = /^[A-Z]/.test(clean) ? `${match[0].toUpperCase()}${match.slice(1)}` : match;
            parts[idx] = tok.replace(clean, cased);
        }
    }

    return parts.join('').replace(/\s+/g, ' ').trim();
}
