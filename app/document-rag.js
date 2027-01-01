/**
 * Universal Document RAG, Section Preservation, Model-Aware Token Budgeting,
 * and Free-Tier LLM Provider Routing (Browser + Node ESM, zero paid dependencies).
 */

import { MODEL_CAPABILITIES, getModelCapabilities, estimateTextTokens } from './model-capabilities.js';
const TOKEN_CHAR_RATIO = 3.8; // Chunk sizing heuristic; capacity checks use estimateTextTokens.
const TOKENS_PER_IMAGE = 1024;
// Compatibility export: these are model capacities. Server quotas are configured separately.
export const MODEL_CONTEXT_LIMITS = Object.freeze(Object.fromEntries(Object.entries(MODEL_CAPABILITIES).map(([model, spec]) => [model, { ...spec, safeInputTokens: spec.contextWindow - spec.maxCompletionTokens, maxOutputTokens: spec.maxCompletionTokens }])));

export function estimateTokens(text = '', imageCount = 0) {
    const str = String(text || '');
    const textTokens = estimateTextTokens(str);
    const imgTokens = Math.max(0, Number(imageCount || 0)) * TOKENS_PER_IMAGE;
    return textTokens + imgTokens;
}

export function getModelTokenBudget(model = '', provider = 'auto', options = {}) {
    const normalizedModel = String(model || '').trim().toLowerCase();
    const inferredProvider = provider && provider !== 'auto'
        ? String(provider).toLowerCase()
        : (normalizedModel.startsWith('gemini') ? 'gemini' : (normalizedModel ? 'groq' : 'gemini'));

    const capability = getModelCapabilities(normalizedModel || (inferredProvider === 'gemini' ? 'gemini-2.5-flash' : 'openai/gpt-oss-120b'), inferredProvider);
    const spec = { ...capability, maxOutputTokens: capability.maxCompletionTokens, safeInputTokens: capability.contextWindow };

    const systemTokens = Math.max(0, Number(options.systemTokens || 600));
    const historyTokens = Math.max(0, Number(options.historyTokens || 0));
    const queryTokens = Math.max(0, Number(options.queryTokens || 120));
    const imageTokens = Math.max(0, Number(options.imageCount || 0)) * TOKENS_PER_IMAGE;
    const reserveOutputTokens = Math.min(
        spec.maxOutputTokens,
        Math.max(512, Number(options.reserveOutputTokens || 2048))
    );

    const effectiveCap = Math.min(
        spec.safeInputTokens,
        Math.max(0, spec.contextWindow - reserveOutputTokens)
    );
    const hardOverride = Number(options.maxInputTokens || 0);
    const targetInputTokens = hardOverride > 0 ? Math.min(effectiveCap, hardOverride) : effectiveCap;

    const availableDocTokens = Math.max(
        0,
        targetInputTokens - systemTokens - historyTokens - queryTokens - imageTokens
    );

    return {
        provider: spec.provider,
        model: normalizedModel || (spec.provider === 'gemini' ? 'gemini-2.5-flash' : 'openai/gpt-oss-120b'),
        contextWindow: spec.contextWindow,
        safeInputTokens: targetInputTokens,
        reserveOutputTokens,
        availableDocTokens
    };
}

const SECTION_MARKER_RE = /^(?:---\s*Page\s+(\d+)\s*---|\[Page\s+(\d+)\]|##+\s*(Slide\s+\d+[^\n]*)|##+\s*(Sheet:\s*[^\n]+)|(#{1,4}\s+[^\n]+))/i;

export function parseDocumentSections(rawText = '', meta = {}) {
    const docName = String(meta?.name || meta?.filename || 'Document').trim() || 'Document';
    const text = String(rawText || '').replace(/\r\n?/g, '\n').trim();
    if (!text) return [];

    const lines = text.split('\n');
    const sections = [];
    let current = {
        docName,
        label: meta?.defaultLabel || 'Section 1',
        pageOrSlide: meta?.pageOrSlide || '',
        sheetName: meta?.sheetName || '',
        heading: '',
        lines: []
    };

    const flushCurrent = () => {
        const body = current.lines.join('\n').trim();
        if (!body) return;
        sections.push({
            id: `${docName}#${sections.length + 1}`,
            docName,
            label: current.label,
            pageOrSlide: current.pageOrSlide,
            sheetName: current.sheetName,
            heading: current.heading,
            text: body,
            tokens: estimateTokens(body)
        });
    };

    for (const line of lines) {
        const trimmed = line.trim();
        const match = SECTION_MARKER_RE.exec(trimmed);
        if (match) {
            if (current.lines.length > 0) flushCurrent();
            const pageNum = match[1] || match[2];
            const slideLabel = match[3];
            const sheetLabel = match[4];
            const mdHeading = match[5];
            current = {
                docName,
                label: pageNum
                    ? `Page ${pageNum}`
                    : (slideLabel || sheetLabel || mdHeading.replace(/^#+\s*/, '')).trim(),
                pageOrSlide: pageNum ? `Page ${pageNum}` : (slideLabel ? slideLabel.trim() : ''),
                sheetName: sheetLabel ? sheetLabel.replace(/^Sheet:\s*/i, '').trim() : '',
                heading: mdHeading ? mdHeading.replace(/^#+\s*/, '').trim() : '',
                lines: [line]
            };
        } else {
            current.lines.push(line);
        }
    }
    flushCurrent();

    if (!sections.length) {
        sections.push({
            id: `${docName}#1`,
            docName,
            label: 'Document',
            pageOrSlide: '',
            sheetName: '',
            heading: '',
            text,
            tokens: estimateTokens(text)
        });
    }
    return sections;
}

export function chunkSectionsWithOverlap(sections = [], { chunkTokens = 700, overlapTokens = 100 } = {}) {
    const safeChunkChars = Math.max(400, Math.floor(chunkTokens * TOKEN_CHAR_RATIO));
    const safeOverlapChars = Math.min(Math.floor(safeChunkChars * 0.4), Math.max(0, Math.floor(overlapTokens * TOKEN_CHAR_RATIO)));
    const chunks = [];

    for (const section of sections) {
        const text = String(section?.text || '').trim();
        if (!text) continue;
        if (text.length <= safeChunkChars) {
            chunks.push({
                ...section,
                chunkIndex: 0,
                text,
                tokens: estimateTokens(text)
            });
            continue;
        }
        let offset = 0;
        let part = 0;
        while (offset < text.length) {
            let end = Math.min(text.length, offset + safeChunkChars);
            if (end < text.length) {
                const nl = text.lastIndexOf('\n', end);
                const sp = text.lastIndexOf(' ', end);
                const breakAt = Math.max(nl, sp);
                if (breakAt > offset + Math.floor(safeChunkChars * 0.55)) end = breakAt;
            }
            const slice = text.slice(offset, end).trim();
            if (slice) {
                part += 1;
                chunks.push({
                    ...section,
                    id: `${section.id}:part${part}`,
                    chunkIndex: part - 1,
                    text: slice,
                    tokens: estimateTokens(slice)
                });
            }
            if (end >= text.length) break;
            offset = Math.max(offset + 1, end - safeOverlapChars);
        }
    }
    return chunks;
}

const EXHAUSTIVE_INTENT_RE = /\b(summari[sz]e|overview|full\s+document|entire\s+(?:file|document|pdf|deck|report|contract)|every\s+(?:page|slide|section|clause|item|row)|all\s+(?:pages|slides|sections|chapters|tables|clauses|requirements)|compare|contrast|difference(?:s)?\s+between|across\s+(?:all|the)\s+(?:files|documents)|table\s+of\s+contents|outline|extract\s+all|complete\s+(?:review|analysis|breakdown))\b/i;

export function classifyDocumentQueryMode(query = '', options = {}) {
    const scope = String(options?.llmRoute?.documentScope || options?.documentScope || '').trim();
    if (scope === 'exhaustive') return 'exhaustive';
    if (scope === 'pinpoint' || scope === 'selective') return 'selective';
    const q = String(query || '').trim();
    if (!q) return 'exhaustive';
    if (EXHAUSTIVE_INTENT_RE.test(q)) return 'exhaustive';
    return 'selective';
}

// Diacritic fold for comparison only (café == cafe, Łódź == lodz).
// Only Latin combining marks are stripped: Indic vowel signs and other
// script marks are part of the word and must survive.
const LATIN_FOLD_MAP = { ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ŋ: 'n', ħ: 'h', ı: 'i' };
export function foldForComparison(text = '') {
    return String(text || '')
        .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[ßæœøłđðþŋħı]/g, ch => LATIN_FOLD_MAP[ch] || ch);
}

function tokenizeWords(text = '') {
    // Unicode letters/numbers/marks, not just a-z: a Tamil, Devanagari
    // or accented name used to tokenise to nothing, so BM25 and fuzzy
    // resolution could never see it.
    return foldForComparison(text)
        .replace(/[^\p{L}\p{M}\p{N}_.-]+/gu, ' ')
        .trim()
        .split(/\s+/)
        .filter(tok => [...tok].length > 1);
}

export function scoreSectionRelevance(query = '', chunk = {}, corpusStats = null) {
    const queryTerms = tokenizeWords(query);
    if (!queryTerms.length) return 1;
    const content = `${chunk.docName || ''} ${chunk.label || ''} ${chunk.heading || ''} ${chunk.text || ''}`;
    const docTerms = tokenizeWords(content);
    if (!docTerms.length) return 0;

    const avgLen = corpusStats?.avgLen || Math.max(1, docTerms.length);
    const idfMap = corpusStats?.idf || null;
    const freq = new Map();
    for (const term of docTerms) freq.set(term, (freq.get(term) || 0) + 1);

    const k1 = 1.2;
    const b = 0.75;
    let score = 0;
    const seen = new Set();
    for (const term of queryTerms) {
        if (seen.has(term)) continue;
        seen.add(term);
        const tf = freq.get(term) || 0;
        if (tf === 0) continue;
        const idf = idfMap?.get(term) ?? 1.0;
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (docTerms.length / avgLen))));
    }

    // Metadata filter boost: if user explicitly references "page 12", "slide 4", "sheet revenue", or doc filename
    const qLower = String(query || '').toLowerCase();
    const labelLower = String(chunk.label || '').toLowerCase();
    const docLower = String(chunk.docName || '').toLowerCase();
    if (labelLower && qLower.includes(labelLower)) score += 6;
    if (docLower && qLower.includes(docLower.replace(/\.[^.]+$/, ''))) score += 3;

    return score;
}

function buildCorpusStats(chunks = []) {
    if (!chunks.length) return { avgLen: 1, idf: new Map() };
    const docFreq = new Map();
    let totalLen = 0;
    const tokenized = chunks.map(ch => tokenizeWords(`${ch.label || ''} ${ch.text || ''}`));
    for (const terms of tokenized) {
        totalLen += terms.length;
        const unique = new Set(terms);
        for (const t of unique) docFreq.set(t, (docFreq.get(t) || 0) + 1);
    }
    const N = chunks.length;
    const idf = new Map();
    for (const [term, df] of docFreq.entries()) {
        idf.set(term, Math.log(1 + (N - df + 0.5) / (df + 0.5)));
    }
    return { avgLen: Math.max(1, totalLen / N), idf };
}

function formatDocumentBlock(doc, bodyText) {
    const headerParts = [`### ${doc.name || 'Document'}`];
    if (doc.pageCount) headerParts.push(`Pages/Sections: ${doc.pageCount}`);
    if (doc.parser || doc.ocrMethod) headerParts.push(`Extraction: ${doc.parser || doc.ocrMethod}`);
    return `${headerParts.join(' | ')}\n${String(bodyText || '').trim()}`;
}

const ACK_SECTION_RE = /\b(acknowledg(?:e)?ments?|acknowledgements?)\b/i;
const CONTRIBUTION_INTENT_RE = /\b(work|worked|working|contribut\w*|role|responsib\w*|did|does|help\w*|author\w*|acknowledg\w*|credit\w*|involv\w*|participat\w*|assist\w*|collaborat\w*|other than|else)\b/i;
const CONTRIBUTION_EVIDENCE_RE = /\b(acknowledg\w*|author contributions?|contributors?|research assistant|data curation|code availability|data availability|affiliations?|corresponding author|funding|supplementary (?:material|information)|appendix)\b/i;
const QUERY_STOPWORDS = new Set(['what','whats','who','whom','when','where','why','how','did','does','done','the','this','that','paper','document','file','pdf','work','worked','working','contribution','contributions','role','other','than','else','about','tell','give','show','find','search','here','there','his','her','their','they','them','with','from','into','onto','been','were','was','are','and','for','you','your','please','exactly','entire','full','all']);
export function exactEntityPhrases(query = '') {
    const phrases = new Set();
    const q = String(query || '');
    for (const m of q.matchAll(/["'“]([^"'”]{2,80})["'”]/g)) phrases.add(m[1].trim());
    // Capitalised name phrases anywhere in the question — exact-entity
    // evidence must never be ranked away. Unicode case classes so
    // accented/non-Latin capitalised names count too.
    for (const m of q.matchAll(/(?<![\p{L}\p{M}])(\p{Lu}[\p{Ll}\p{M}]+(?:\s+\p{Lu}[\p{Ll}\p{M}]+){0,3})(?![\p{L}\p{M}])/gu)) {
        if (!/^(What|Who|When|Where|Why|How|Did|Does|The|This|That|Paper|Document)$/.test(m[1])) phrases.add(m[1]);
    }
    return [...phrases].filter(Boolean);
}
export function normalizeEntityToken(token = '') {
    return foldForComparison(token)
        .replace(/['’]s$/, '').replace(/[^\p{L}\p{M}\p{N}]/gu, '');
}
function editDistance(aRaw, bRaw, cap = 3) {
    // Code points, not UTF-16 units: astral/combining characters in
    // non-Latin names must count as one character each.
    const a = [...String(aRaw || '')];
    const b = [...String(bRaw || '')];
    if (Math.abs(a.length - b.length) > cap) return cap + 1;
    let prev2 = null;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const cur = [i]; let rowMin = i;
        for (let j = 1; j <= b.length; j++) {
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
            // Adjacent transposition counts as one typo.
            if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
                cur[j] = Math.min(cur[j], prev2[j - 2] + 1);
            }
            rowMin = Math.min(rowMin, cur[j]);
        }
        if (rowMin > cap) return cap + 1;
        prev2 = prev; prev = cur;
    }
    return prev[b.length];
}
// Transcription/transliteration fold: sounds a speech recogniser or a
// different romanisation commonly swaps (v/w, ph/f, z/j, aspirated
// consonants, doubled letters). Used only to score candidates anchored
// in the document, never to invent an entity.
function phoneticFold(token = '') {
    return String(token || '')
        .replace(/ph/g, 'f').replace(/v/g, 'w').replace(/z/g, 'j')
        .replace(/th/g, 't').replace(/dh/g, 'd').replace(/bh/g, 'b')
        .replace(/kh/g, 'k').replace(/gh/g, 'g').replace(/ch/g, 'c')
        .replace(/sh/g, 's').replace(/(\p{L})\1+/gu, '$1');
}
function fuzzyCandidateScore(queryToken, docToken, docFold = null) {
    if (!queryToken || !docToken) return Infinity;
    if (queryToken === docToken) return 0;
    const qLen = [...queryToken].length;
    const dLen = [...docToken].length;
    const minLen = Math.min(qLen, dLen);
    if (minLen < 4) return Infinity; // short names: exact only
    const qFold = phoneticFold(queryToken);
    const dFold = docFold ?? phoneticFold(docToken);
    if (qFold === dFold) return 0.5;
    let best = Infinity;
    if (minLen >= 5 && Math.abs(qLen - dLen) <= 4
        && (queryToken.startsWith(docToken) || docToken.startsWith(queryToken))) {
        best = 0.8 + Math.abs(qLen - dLen) * 0.2;
    }
    const cap = minLen >= 9 ? 2 : 1;
    const dist = editDistance(queryToken, docToken, cap);
    if (dist <= cap) best = Math.min(best, dist);
    const foldDist = editDistance(qFold, dFold, cap);
    if (foldDist <= cap) best = Math.min(best, foldDist + 0.25);
    return best;
}
export function resolveFuzzyEntities(query = '', chunks = []) {
    const rawTerms = tokenizeWords(query).map(normalizeEntityToken)
        .filter(t => t.length >= 3 && !QUERY_STOPWORDS.has(t));
    const queryTerms = [...new Set(rawTerms)];
    // Speech often splits one name: joined adjacent
    // pairs are candidates too, and a strong joined match suppresses
    // the weaker per-part matches.
    const joinedTerms = [];
    for (let i = 0; i + 1 < rawTerms.length; i++) joinedTerms.push(rawTerms[i] + rawTerms[i + 1]);
    // Name-like tokens in the document: capitalised / ALL-CAPS /
    // Mc-/O'-style words (names, places, organisations), diacritics
    // folded. Fuzzy matching is anchored to these first so a misspelt
    // name resolves without every common word becoming an "entity".
    // Second tier: lowercase / caseless-script tokens (a name written
    // lowercase throughout, Tamil/Devanagari names have no case at
    // all). That tier is consulted only when the capitalised tier
    // finds nothing, and only for exact/phonetic matches or a single
    // edit in a long token, so ordinary vocabulary stays out.
    const docNames = new Map();
    const docLowerNames = new Map();
    for (const chunk of chunks) {
        const text = `${chunk.heading || ''} ${chunk.text || ''}`;
        for (const m of text.matchAll(/[\p{L}][\p{L}\p{M}'’-]*/gu)) {
            const word = m[0];
            const letters = word.replace(/[^\p{L}]/gu, '');
            if ([...letters].length < 3) continue;
            const isAllCaps = [...letters].length >= 3 && letters === letters.toUpperCase() && letters !== letters.toLowerCase();
            const isCapitalised = /^\p{Lu}/u.test(word);
            const norm = normalizeEntityToken(word);
            if ([...norm].length < 3 || QUERY_STOPWORDS.has(norm)) continue;
            if (isAllCaps || isCapitalised) {
                if (!docNames.has(norm)) {
                    const display = isAllCaps
                        ? norm.charAt(0).toUpperCase() + norm.slice(1)
                        : word.replace(/['’]s$/i, '');
                    docNames.set(norm, { display, fold: phoneticFold(norm) });
                }
            } else if (!docLowerNames.has(norm)) {
                docLowerNames.set(norm, {
                    display: word.replace(/['’]s$/i, ''),
                    fold: phoneticFold(norm),
                    // Caseless scripts (Tamil, Devanagari, CJK…) carry
                    // no capitalisation signal at all.
                    caseless: letters === letters.toLowerCase() && letters === letters.toUpperCase()
                });
            }
        }
    }
    const resolveAgainst = (term, candidates, accept) => {
        const scored = [...candidates.entries()]
            .map(([norm, entry]) => ({ norm, display: entry.display, caseless: entry.caseless === true, score: fuzzyCandidateScore(term, norm, entry.fold) }))
            .filter(c => Number.isFinite(c.score) && accept(c))
            .sort((a, b) => a.score - b.score || a.norm.localeCompare(b.norm));
        if (!scored.length) return { matches: [], ambiguous: false };
        const best = scored[0];
        if (best.score === 0) return { matches: [best], ambiguous: false };
        // Wrong-match guard: near-tied distinct entities are ambiguous.
        // Keep both as evidence but flag it so the answer never claims
        // one person when the spelling could be either.
        const near = scored.filter(c => c.score <= best.score + 0.45);
        return { matches: near, ambiguous: near.length > 1 };
    };
    const resolveTerm = term => {
        const capitalised = resolveAgainst(term, docNames, () => true);
        if (capitalised.matches.length) return capitalised;
        // Exact Latin lowercase is ordinary vocabulary (BM25 already
        // ranks it); the lowercase tier exists for a misspelt query
        // against a lowercase-written name, and for exact names in
        // caseless scripts where capitalisation cannot signal a name.
        return resolveAgainst(term, docLowerNames,
            c => (c.score === 0 && c.caseless)
                || (c.score > 0 && (c.score <= 0.5 || (c.score <= 1 && [...term].length >= 7))));
    };
    let resolutions = joinedTerms.map(resolveTerm).filter(r => r.matches.length && r.matches[0].score <= 1);
    if (!resolutions.length) resolutions = queryTerms.map(resolveTerm);
    const matched = new Map();
    let ambiguous = false;
    for (const r of resolutions) {
        if (r.ambiguous) ambiguous = true;
        for (const c of r.matches) matched.set(c.norm, c.display);
    }
    return {
        queryTerms,
        matchedTokens: [...matched.keys()],
        matchedNames: [...matched.values()],
        ambiguous,
        contributionIntent: CONTRIBUTION_INTENT_RE.test(String(query || ''))
    };
}
export function chunkExactEntityScore(query = '', chunk = {}, resolution = null) {
    const text = `${chunk.label || ''} ${chunk.heading || ''} ${chunk.text || ''}`;
    const lower = foldForComparison(text);
    let score = 0;
    for (const phrase of exactEntityPhrases(query)) {
        if (lower.includes(foldForComparison(phrase))) score += 1000;
        for (const part of phrase.split(/\s+/)) if ([...part].length > 2 && lower.includes(foldForComparison(part))) score += 120;
    }
    if (resolution?.matchedTokens?.length) {
        const chunkTokens = new Set(tokenizeWords(text).map(normalizeEntityToken));
        for (const token of resolution.matchedTokens) if (chunkTokens.has(token)) score += 1000;
    }
    const contributionIntent = resolution ? resolution.contributionIntent : CONTRIBUTION_INTENT_RE.test(String(query || ''));
    if (contributionIntent && ACK_SECTION_RE.test(text)) score += 500;
    if (contributionIntent && score > 0 && CONTRIBUTION_EVIDENCE_RE.test(text)) score += 250;
    return score;
}
export function isContributionEvidenceChunk(chunk = {}) {
    return CONTRIBUTION_EVIDENCE_RE.test(`${chunk.label || ''} ${chunk.heading || ''} ${chunk.text || ''}`);
}
function formatChunkBlock(chunk) {
    const loc = [chunk.docName || 'Document', chunk.label || ''].filter(Boolean).join(' — ');
    return `[Source: ${loc}]\n${String(chunk.text || '').trim()}`;
}

export function buildDocumentGroundingBudget({
    query = '',
    docs = [],
    provider = 'auto',
    model = '',
    systemTokens = 650,
    historyTokens = 0,
    imageCount = 0,
    reserveOutputTokens = 2048,
    maxInputTokens = 0,
    chunkTokens = 700,
    overlapTokens = 100
} = {}) {
    const cleanDocs = (Array.isArray(docs) ? docs : [])
        .map(doc => {
            const rawText = String(doc?.extractedText ?? doc?.text ?? '').trim();
            const sections = Array.isArray(doc?.sections) && doc.sections.length
                ? doc.sections.map(s => ({
                    ...s,
                    docName: s.docName || doc.name || doc.filename || 'Document',
                    tokens: s.tokens || estimateTokens(s.text)
                }))
                : parseDocumentSections(rawText, { name: doc?.name || doc?.filename || 'Document' });
            return {
                name: String(doc?.name || doc?.filename || 'Document').trim() || 'Document',
                mimeType: String(doc?.mimeType || '').trim(),
                size: Number(doc?.size || doc?.sizeBytes || 0),
                pageCount: Number(doc?.pageCount || sections.length || 0),
                parser: String(doc?.parser || doc?.ocrMethod || '').trim(),
                text: rawText,
                sections,
                tokens: estimateTokens(rawText)
            };
        })
        .filter(d => d.text || d.sections.length);

    const budget = getModelTokenBudget(model, provider, {
        systemTokens,
        historyTokens,
        queryTokens: estimateTokens(query) + 120,
        imageCount,
        reserveOutputTokens,
        maxInputTokens
    });

    if (!cleanDocs.length || budget.availableDocTokens < 128) {
        return {
            coverage: 'empty',
            text: '',
            sectionsUsed: [],
            batches: [],
            totalDocTokens: 0,
            estimatedTokens: 0,
            availableDocTokens: budget.availableDocTokens,
            budget
        };
    }

    const fullCombined = cleanDocs.map(d => formatDocumentBlock(d, d.text)).join('\n\n---\n\n');
    const totalDocTokens = estimateTokens(fullCombined);

    // Zero truncation when everything fits cleanly within the active model's budget!
    if (totalDocTokens <= budget.availableDocTokens) {
        const fullChunks = chunkSectionsWithOverlap(cleanDocs.flatMap(d => d.sections), { chunkTokens, overlapTokens });
        const entityResolution = resolveFuzzyEntities(query, fullChunks);
        entityResolution.mentionChunkCount = entityResolution.matchedTokens.length
            ? fullChunks.filter(c => chunkExactEntityScore(query, c, entityResolution) >= 1000).length : 0;
        return {
            coverage: 'full',
            text: fullCombined,
            sectionsUsed: cleanDocs.flatMap(d => d.sections),
            batches: [],
            totalDocTokens,
            estimatedTokens: totalDocTokens,
            availableDocTokens: budget.availableDocTokens,
            entityResolution,
            budget
        };
    }

    const mode = classifyDocumentQueryMode(query);
    const allSections = cleanDocs.flatMap(d => d.sections);
    const chunks = chunkSectionsWithOverlap(allSections, { chunkTokens, overlapTokens });
    // Scan the WHOLE document for the (possibly misspelt) entity first:
    // every mention chunk is evidence and must never be ranked away.
    const entityResolution = resolveFuzzyEntities(query, chunks);
    const mentionChunks = entityResolution.matchedTokens.length
        ? chunks.filter(c => chunkExactEntityScore(query, c, entityResolution) >= 1000)
        : [];
    entityResolution.mentionChunkCount = mentionChunks.length;

    if (mode === 'exhaustive') {
        // Controlled Map-Reduce batches covering 100% of sections/chunks without dropping pages
        const perBatchBudget = Math.max(800, Math.floor(budget.availableDocTokens * 0.78));
        const batches = [];
        let currentBatch = [];
        let currentTokens = 0;

        for (const chunk of chunks) {
            const block = formatChunkBlock(chunk);
            const blockTokens = estimateTokens(block) + 12;
            if (currentBatch.length > 0 && currentTokens + blockTokens > perBatchBudget) {
                batches.push({
                    index: batches.length,
                    text: currentBatch.map(formatChunkBlock).join('\n\n'),
                    chunks: currentBatch,
                    tokens: currentTokens
                });
                currentBatch = [];
                currentTokens = 0;
            }
            currentBatch.push(chunk);
            currentTokens += blockTokens;
        }
        if (currentBatch.length > 0) {
            batches.push({
                index: batches.length,
                text: currentBatch.map(formatChunkBlock).join('\n\n'),
                chunks: currentBatch,
                tokens: currentTokens
            });
        }

        // Also provide an even sampled preview across ALL batches if single-turn fallback is invoked
        const previewBudget = budget.availableDocTokens;
        const selected = [];
        let used = 0;
        // Exact-entity / acknowledgement chunks are mandatory in preview too.
        for (const chunk of chunks.filter(c => chunkExactEntityScore(query, c, entityResolution) > 0)) {
            const t = estimateTokens(formatChunkBlock(chunk)) + 12;
            if (used + t <= previewBudget && !selected.includes(chunk)) { selected.push(chunk); used += t; }
        }
        let round = 0;
        while (used < previewBudget) {
            let addedInRound = false;
            for (const batch of batches) {
                const candidate = batch.chunks[round];
                if (!candidate) continue;
                const formatted = formatChunkBlock(candidate);
                const t = estimateTokens(formatted) + 12;
                if (used + t <= previewBudget) {
                    selected.push(candidate);
                    used += t;
                    addedInRound = true;
                }
            }
            if (!addedInRound) break;
            round += 1;
        }

        return {
            coverage: batches.length > 1 ? 'map_reduce' : 'full',
            text: selected.map(formatChunkBlock).join('\n\n'),
            sectionsUsed: selected,
            batches,
            totalDocTokens,
            estimatedTokens: used,
            availableDocTokens: budget.availableDocTokens,
            entityResolution,
            budget
        };
    }

    // Selective QA: BM25 + section/page metadata ranking within available token budget
    const corpusStats = buildCorpusStats(chunks);
    const ranked = chunks
        .map((chunk, idx) => ({ chunk, idx, score: scoreSectionRelevance(query, chunk, corpusStats) + chunkExactEntityScore(query, chunk, entityResolution) }))
        .sort((a, b) => (b.score - a.score) || (a.idx - b.idx));

    // Mandatory evidence first: every chunk mentioning the resolved entity,
    // plus (for work/contribution questions) acknowledgement / author-
    // contribution / methods / data / code sections anywhere in the doc,
    // so the answer is never built from one captured sentence.
    const mandatoryIdx = new Set();
    if (mentionChunks.length) {
        chunks.forEach((chunk, idx) => { if (mentionChunks.includes(chunk)) mandatoryIdx.add(idx); });
        if (entityResolution.contributionIntent) {
            chunks.forEach((chunk, idx) => { if (isContributionEvidenceChunk(chunk)) mandatoryIdx.add(idx); });
        }
    }
    const mandatory = ranked.filter(item => mandatoryIdx.has(item.idx));
    const mandatoryTokens = mandatory.reduce((sum, item) => sum + estimateTokens(formatChunkBlock(item.chunk)) + 12, 0);
    if (mandatory.length && mandatoryTokens > budget.availableDocTokens) {
        // Evidence alone exceeds one prompt: map-reduce over ALL mandatory
        // chunks (full-document mention scan), preview = highest scored.
        const perBatchBudget = Math.max(800, Math.floor(budget.availableDocTokens * 0.78));
        const ordered = [...mandatory].sort((a, b) => a.idx - b.idx);
        const batches = []; let cur = []; let curTokens = 0;
        for (const item of ordered) {
            const t = estimateTokens(formatChunkBlock(item.chunk)) + 12;
            if (cur.length && curTokens + t > perBatchBudget) {
                batches.push({ index: batches.length, text: cur.map(i => formatChunkBlock(i.chunk)).join('\n\n'), chunks: cur.map(i => i.chunk), tokens: curTokens });
                cur = []; curTokens = 0;
            }
            cur.push(item); curTokens += t;
        }
        if (cur.length) batches.push({ index: batches.length, text: cur.map(i => formatChunkBlock(i.chunk)).join('\n\n'), chunks: cur.map(i => i.chunk), tokens: curTokens });
        const preview = []; let used = 0;
        for (const item of mandatory) {
            const t = estimateTokens(formatChunkBlock(item.chunk)) + 12;
            if (used + t <= budget.availableDocTokens) { preview.push(item); used += t; }
        }
        preview.sort((a, b) => a.idx - b.idx);
        return {
            coverage: 'map_reduce',
            text: preview.map(i => formatChunkBlock(i.chunk)).join('\n\n'),
            sectionsUsed: preview.map(i => i.chunk),
            batches,
            totalDocTokens,
            estimatedTokens: used,
            availableDocTokens: budget.availableDocTokens,
            entityResolution,
            budget
        };
    }

    const chosen = [];
    let usedTokens = 0;
    const orderedRanked = [...mandatory, ...ranked.filter(item => !mandatoryIdx.has(item.idx))];
    for (const item of orderedRanked) {
        const formatted = formatChunkBlock(item.chunk);
        const t = estimateTokens(formatted) + 12;
        if (usedTokens + t > budget.availableDocTokens) {
            if (chosen.length === 0 && budget.availableDocTokens > 60) {
                const maxChars = Math.max(0, Math.floor((budget.availableDocTokens - 60) * TOKEN_CHAR_RATIO));
                chosen.push({
                    idx: item.idx,
                    chunk: { ...item.chunk, text: item.chunk.text.slice(0, maxChars) }
                });
                usedTokens += estimateTokens(chosen[0].chunk.text);
                break;
            }
            continue;
        }
        chosen.push(item);
        usedTokens += t;
    }

    // Restore chronological document order for coherence
    chosen.sort((a, b) => a.idx - b.idx);
    const selectedChunks = chosen.map(c => c.chunk);

    return {
        coverage: selectedChunks.length === chunks.length ? 'full' : 'rag_selected',
        text: selectedChunks.map(formatChunkBlock).join('\n\n'),
        sectionsUsed: selectedChunks,
        batches: [],
        totalDocTokens,
        estimatedTokens: usedTokens,
        availableDocTokens: budget.availableDocTokens,
        entityResolution,
        budget
    };
}

export function selectLlmProviderRoute({
    docs = [],
    images = [],
    query = '',
    selectedModel = '',
    hasGroq = true,
    hasGemini = true,
    groqRateLimited = false,
    geminiRateLimited = false
} = {}) {
    const cleanModel = String(selectedModel || '').trim().toLowerCase();
    const hasImg = Array.isArray(images) && images.length > 0;
    const totalDocTokens = (Array.isArray(docs) ? docs : []).reduce(
        (sum, d) => sum + estimateTokens(d?.extractedText ?? d?.text ?? ''),
        0
    );
    const docCount = Array.isArray(docs) ? docs.length : 0;
    const queryMode = classifyDocumentQueryMode(query);

    if (cleanModel && cleanModel !== 'auto') {
        const wantsGemini = cleanModel.startsWith('gemini');
        if (wantsGemini && hasGemini && !geminiRateLimited) {
            return { provider: 'gemini', reason: 'user_selected_model', totalDocTokens, coverageMode: queryMode };
        }
        if (!wantsGemini && hasGroq && !groqRateLimited) {
            return { provider: 'groq', reason: 'user_selected_model', totalDocTokens, coverageMode: queryMode };
        }
    }

    if (hasImg || docCount > 1 || totalDocTokens > 5200) {
        if (hasGemini && !geminiRateLimited) {
            return {
                provider: 'gemini',
                reason: hasImg ? 'multimodal_attachment' : (docCount > 1 ? 'multi_document_context' : 'large_document_context'),
                totalDocTokens,
                coverageMode: queryMode
            };
        }
    }

    if (docCount === 1 && totalDocTokens > 0 && totalDocTokens <= 5200 && queryMode === 'selective') {
        if (hasGroq && !groqRateLimited) {
            return {
                provider: 'groq',
                reason: 'compact_document_fast_qa',
                totalDocTokens,
                coverageMode: queryMode
            };
        }
    }

    if (hasGemini && !geminiRateLimited) {
        return { provider: 'gemini', reason: 'default_primary_gemini', totalDocTokens, coverageMode: queryMode };
    }
    if (hasGroq && !groqRateLimited) {
        return { provider: 'groq', reason: 'fallback_groq', totalDocTokens, coverageMode: queryMode };
    }
    return { provider: hasGemini ? 'gemini' : (hasGroq ? 'groq' : 'none'), reason: 'best_available', totalDocTokens, coverageMode: queryMode };
}
