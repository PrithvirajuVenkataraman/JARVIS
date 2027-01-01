// Claim↔citation binding validator (P1-04).
//
// Fluent/hybrid prose may only be presented as source-backed when its
// checkable claims are actually supported by the sources it cites:
//   * proper nouns / entities in the answer must appear in a cited
//     source (or the question), allowing common words, aliases and
//     known spelling variants — an invented name fails;
//   * per claim unit (sentence cluster, bullet, table row), the key
//     tokens (names, numbers, dates) must be supported by the source(s)
//     cited for that unit — citing a source that does not support the
//     sentence fails, even if another source would.
// Generic prose with no names/numbers passes: only checkable claims are
// bound, which keeps false rejects low. Callers fall back to extractive
// or labelled output on failure; a failed answer is never "verified".

const COMMON_CAPITALIZED = new Set((
    'january february march april may june july august september october november december ' +
    'jan feb mar apr jun jul aug sep sept oct nov dec monday tuesday wednesday thursday friday saturday sunday ' +
    'the this that these those it he she they we you his her their its my our your him them us me ' +
    'however therefore meanwhile overall finally first second third fourth also but and or if when while after before during between according based given using over under more most other another each both all any no not yes ' +
    'version legacy coverage note notes source sources latest current today yesterday tomorrow table name date title summary overview introduction conclusion background details detail update updates news report research study studies result results finding findings key main total price cost status type category description value year month day ' +
    'president prime minister chief executive officer director chairman chairwoman founder author actor actress singer director professor doctor mr mrs ms miss sir madam ' +
    'ai api url ceo cfo cto coo gdp ott tv pc os id ok ' +
    'here there what who whom whose which where why how is are was were do does did can could would should will shall may might must ' +
    'in on at to for from with without within into onto upon about against through per via as by of off out up down ' +
    'one two three four five six seven eight nine ten eleven twelve hundred thousand million billion ' +
    'new old recent recently currently previously initially eventually generally specifically particularly notably importantly similarly conversely instead otherwise rather quite very much many few several various certain such same different similar available possible likely known given following above below'
).split(/\s+/));

const ALIAS_REQUIREMENTS = Object.freeze({
    usa: ['united', 'states'],
    america: ['united', 'states'],
    uk: ['united', 'kingdom'],
    britain: ['united', 'kingdom'],
    uae: ['united', 'arab', 'emirates'],
    un: ['united', 'nations'],
    eu: ['european', 'union']
});

const SPELLING_VARIANTS = Object.freeze({
    organisation: 'organization', organisations: 'organizations',
    programme: 'program', programmes: 'programs',
    centre: 'center', centres: 'centers',
    defence: 'defense', licence: 'license', practise: 'practice'
});

const WORD_RE = /[\p{L}][\p{L}\p{M}]*(?:['’.-][\p{L}\p{M}0-9]+)*/gu;
const NUMBER_TOKEN_RE = /(?<![\d.,])\d{1,2}(?:,\d{2})+,\d{3}(?:\.\d+)?\b|(?<![\d.,])\d{1,3}(?:,\d{3})+(?:\.\d+)?\b|(?<![\d.,])\d+(?:\.\d+)?\b/g;
const PROSE_NUMBER_WORDS = Object.freeze({
    zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7',
    eight: '8', nine: '9', ten: '10', eleven: '11', twelve: '12', fifteen: '15', twenty: '20',
    thirty: '30', forty: '40', fifty: '50', sixty: '60', seventy: '70', eighty: '80', ninety: '90',
    hundred: '100', thousand: '1000', million: '1000000', billion: '1000000000'
});

export function normalizeClaimToken(token = '') {
    let value = String(token || '')
        .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/['’]s$/u, '')
        .replace(/[.]+$/u, '');
    if (SPELLING_VARIANTS[value]) value = SPELLING_VARIANTS[value];
    return value;
}

function corpusTokenSet(text = '') {
    const set = new Set();
    for (const match of String(text || '').matchAll(WORD_RE)) {
        const raw = match[0];
        const normalized = normalizeClaimToken(raw);
        if (!normalized) continue;
        set.add(normalized);
        // Compound parts and joined form: "Next.js" supports Next / nextjs.
        const parts = normalized.split(/[.-]+/).filter(Boolean);
        for (const part of parts) set.add(part);
        if (parts.length > 1) set.add(parts.join(''));
    }
    return set;
}

function acronymSet(text = '') {
    const set = new Set();
    const words = [...String(text || '').matchAll(WORD_RE)].map(m => m[0]);
    let run = [];
    const flush = () => {
        const significant = run.filter(w => !/^(?:and|of|the|for|de|da|van|von)$/i.test(w));
        if (significant.length >= 2) set.add(significant.map(w => normalizeClaimToken(w)[0]).join(''));
        run = [];
    };
    for (const word of words) {
        if (/^\p{Lu}/u.test(word) || /^(?:and|of|the|for)$/i.test(word)) run.push(word);
        else flush();
    }
    flush();
    return set;
}

function tokenSupported(token, corpusTokens, corpusAcronyms) {
    const normalized = normalizeClaimToken(token);
    if (!normalized || COMMON_CAPITALIZED.has(normalized)) return true;
    if (corpusTokens.has(normalized)) return true;
    // Plural / possessive variants.
    if (normalized.endsWith('es') && corpusTokens.has(normalized.slice(0, -2))) return true;
    if (normalized.endsWith('s') && corpusTokens.has(normalized.slice(0, -1))) return true;
    if (corpusTokens.has(`${normalized}s`) || corpusTokens.has(`${normalized}es`)) return true;
    // Compound parts all present (e.g. answer "Smith-Jones", source "Smith Jones").
    const parts = normalized.split(/[.-]+/).filter(Boolean);
    if (parts.length > 1 && parts.every(part => corpusTokens.has(part) || COMMON_CAPITALIZED.has(part))) return true;
    if (parts.length > 1 && corpusTokens.has(parts.join(''))) return true;
    // Known aliases (USA / United States, UK / United Kingdom, ...).
    const alias = ALIAS_REQUIREMENTS[normalized];
    if (alias && alias.every(part => corpusTokens.has(part))) return true;
    // Acronym whose expansion is in the corpus.
    if (/^[a-z]{2,}$/.test(normalized) && corpusAcronyms.has(normalized)) return true;
    return false;
}

function isNameWord(word) {
    if (!word || word.length < 2) return false;
    const normalized = normalizeClaimToken(word);
    if (COMMON_CAPITALIZED.has(normalized)) return false;
    if (/^\p{Lu}{2,}$/u.test(word.replace(/[.]/g, ''))) return true; // acronym
    if (/^\p{Lu}/u.test(word)) return true;
    if (/\p{Ll}\p{Lu}/u.test(word)) return true; // CamelCase
    return false;
}

/**
 * Proper-noun tokens in a claim unit. Sentence-initial single capitals are
 * not names (generic prose); a capitalized run at sentence start, an
 * acronym, or CamelCase is.
 */
export function extractProperNameTokens(unit = '') {
    const text = String(unit || '')
        .replace(/\[(\d+(?:\s*,\s*\d+)*)\]/g, ' ')
        .replace(/^\s*(?:[-*•+]|\d+[.)])\s+/, '')
        .replace(/^\s*\*\*[^*]{1,60}:\*\*\s*/, '');
    const words = [...text.matchAll(WORD_RE)].map(m => ({ word: m[0], index: m.index }));
    const names = [];
    words.forEach((entry, i) => {
        const { word } = entry;
        if (!isNameWord(word)) return;
        const before = text.slice(0, entry.index).trimEnd();
        const sentenceInitial = before === '' || /[.!?:;\n|]$/.test(before) || /["“'(]$/.test(before);
        if (sentenceInitial) {
            const isAcronym = /^\p{Lu}{2,}$/u.test(word.replace(/[.]/g, ''));
            const isCamel = /\p{Ll}\p{Lu}/u.test(word);
            const next = words[i + 1]?.word;
            const startsNameRun = next && isNameWord(next) && /^\p{Lu}/u.test(next);
            if (!isAcronym && !isCamel && !startsNameRun) return;
        }
        names.push(word);
    });
    return names;
}

function extractNumbers(unit = '') {
    const text = String(unit || '')
        .replace(/\[(\d+(?:\s*,\s*\d+)*)\]/g, ' ')
        .replace(/^\s*\d+[.)]\s+/, ' ');
    return (text.match(NUMBER_TOKEN_RE) || []).map(token => token.replace(/,/g, ''));
}

function allowedNumbers(corpus = '') {
    const allowed = new Set((String(corpus).match(NUMBER_TOKEN_RE) || []).map(t => t.replace(/,/g, '')));
    const lower = String(corpus).toLowerCase();
    for (const [word, digit] of Object.entries(PROSE_NUMBER_WORDS)) {
        if (new RegExp(`\\b${word}\\b`, 'i').test(lower)) {
            allowed.add(digit);
            if (new RegExp(`\\b${word}\\s+decades?\\b`, 'i').test(lower)) allowed.add(String(Number(digit) * 10));
        }
    }
    return allowed;
}

function citationIdsIn(text = '') {
    const ids = [];
    for (const match of String(text || '').matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)) {
        for (const part of match[1].split(',')) {
            const id = Number(part.trim());
            if (Number.isInteger(id) && id > 0) ids.push(id);
        }
    }
    return [...new Set(ids)];
}

/** Split prose into claim clusters: { text, citationIds, kind }. */
export function claimClusters(prose = '') {
    const clusters = [];
    const lines = String(prose || '')
        .replace(/```[\s\S]*?```/g, ' ')
        .split('\n');
    let pending = [];
    let lastCitationIds = [];
    const flushPending = citationIds => {
        if (!pending.length) return;
        clusters.push({ text: pending.join(' '), citationIds, kind: 'prose' });
        pending = [];
    };
    let inTable = false;
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) { flushPending(lastCitationIds); lastCitationIds = []; inTable = false; continue; }
        if (/^#{1,6}\s/.test(line)) { flushPending(lastCitationIds); lastCitationIds = []; continue; }
        if (/^\|?[\s:|-]+\|?$/.test(line) && line.includes('-')) { inTable = true; continue; }
        if (line.startsWith('|')) {
            flushPending(lastCitationIds); lastCitationIds = [];
            if (!inTable) { inTable = true; continue; } // header row: labels, not claims
            clusters.push({ text: line, citationIds: citationIdsIn(line), kind: 'table-row' });
            continue;
        }
        inTable = false;
        if (/^(?:[-*•+]|\d+[.)])\s+/.test(line)) {
            flushPending(lastCitationIds); lastCitationIds = [];
            clusters.push({ text: line, citationIds: citationIdsIn(line), kind: 'bullet' });
            continue;
        }
        // Prose paragraph: split into sentences; a citation binds its own
        // sentence plus preceding uncited sentences in the cluster.
        const protectedLine = line
            .replace(/(\d)\.(\d)/g, '$1\u0001$2')
            .replace(/\b(\p{Lu})\.(\p{Lu})\./gu, '$1\u0001$2\u0001')
            .replace(/\b(\p{Lu})\.(?=\s+\p{Lu})/gu, '$1\u0001')
            .replace(/\b(e\.g|i\.e|etc|vs|Mr|Mrs|Ms|Dr|Prof|St)\./gi, '$1\u0001');
        const sentences = protectedLine.match(/[^.!?]+(?:[.!?]+|$)/g) || [protectedLine];
        for (const sentence of sentences) {
            const text = sentence.replace(/\u0001/g, '.').trim();
            if (!text) continue;
            pending.push(text);
            const ids = citationIdsIn(text);
            if (ids.length) { flushPending(ids); lastCitationIds = ids; }
        }
    }
    flushPending(lastCitationIds);
    return clusters;
}

function sourceCorpusById(facts = [], sources = []) {
    const byId = new Map();
    const add = (id, text) => {
        const key = Number(id);
        if (!Number.isInteger(key) || key <= 0 || !text) return;
        byId.set(key, `${byId.get(key) || ''} ${text}`);
    };
    for (const fact of Array.isArray(facts) ? facts : []) {
        add(fact?.sourceId, `${fact?.value || ''} ${fact?.quote || ''}`);
    }
    for (const source of Array.isArray(sources) ? sources : []) {
        add(source?.id ?? source?.sourceId,
            `${source?.title || ''} ${source?.text || ''} ${source?.snippet || ''} ${source?.description || ''} ${source?.extract || ''} ${source?.fullArticleText || ''} ${source?.date || ''} ${source?.publishedDate || ''} ${source?.dateLabel || ''} ${source?.domain || ''}`);
    }
    return byId;
}

/**
 * Validate name/number binding. options:
 *  - sources: source records for metadata corpora
 *  - requireCitations: every checkable cluster must carry a citation
 *    (table rows must cite in-row)
 *  - freshSourceIds: when set, citations must point at these ids
 *    (e.g. published-within-window sources for a "latest" request)
 */
export function validateClaimBindings(prose, facts = [], question = '', options = {}) {
    const reasons = [];
    const byId = sourceCorpusById(facts, options.sources);
    const validIds = new Set(byId.keys());
    const globalCorpus = `${question || ''} ${[...byId.values()].join(' ')}`;
    const globalTokens = corpusTokenSet(globalCorpus);
    const globalAcronyms = acronymSet(globalCorpus);
    const globalNumbers = allowedNumbers(globalCorpus);
    const freshIds = options.freshSourceIds ? new Set([...options.freshSourceIds].map(Number)) : null;

    for (const cluster of claimClusters(prose)) {
        const names = extractProperNameTokens(cluster.text);
        const numbers = extractNumbers(cluster.text);
        if (!names.length && !numbers.length) continue;
        const cited = cluster.citationIds.filter(id => validIds.has(id));
        for (const id of cluster.citationIds) {
            if (!validIds.has(id)) reasons.push({ type: 'unknown_citation', token: `[${id}]`, sentence: cluster.text.slice(0, 200) });
            else if (freshIds && !freshIds.has(id)) reasons.push({ type: 'stale_citation', token: `[${id}]`, sentence: cluster.text.slice(0, 200) });
        }
        if (options.requireCitations && !cluster.citationIds.length) {
            reasons.push({ type: 'uncited_claim', token: names[0] || numbers[0] || '', sentence: cluster.text.slice(0, 200) });
            continue;
        }
        // Cited clusters bind to their cited sources (+ question); uncited
        // clusters bind to the whole cited corpus (invented-name check).
        const boundCorpus = cited.length
            ? `${question || ''} ${cited.map(id => byId.get(id)).join(' ')}`
            : globalCorpus;
        const boundTokens = cited.length ? corpusTokenSet(boundCorpus) : globalTokens;
        const boundAcronyms = cited.length ? acronymSet(boundCorpus) : globalAcronyms;
        const boundNumbers = cited.length ? allowedNumbers(boundCorpus) : globalNumbers;
        // A spelled-out expansion whose acronym is in the corpus passes.
        const expansionInitials = names.map(n => normalizeClaimToken(n)[0]).join('');
        const expansionSupported = names.length >= 2 && boundTokens.has(expansionInitials);
        for (const name of names) {
            if (expansionSupported) continue;
            if (!tokenSupported(name, boundTokens, boundAcronyms)) {
                reasons.push({
                    type: cited.length ? 'unsupported_by_cited_source' : 'invented_name',
                    token: name,
                    sentence: cluster.text.slice(0, 200)
                });
            }
        }
        for (const number of numbers) {
            const value = Number(number);
            const supported = boundNumbers.has(number)
                || [...boundNumbers].some(n => Number(n) === value);
            if (!supported) {
                reasons.push({
                    type: cited.length ? 'unsupported_by_cited_source' : 'invented_number',
                    token: number,
                    sentence: cluster.text.slice(0, 200)
                });
            }
        }
        if (reasons.length >= 12) break;
    }
    return { ok: reasons.length === 0, reasons };
}
