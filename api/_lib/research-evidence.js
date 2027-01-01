import { extractRegistrableDomain } from '../../app/search/corroboration.mjs';
import { sanitizeSourceText, hasRawMarkup } from './snippet-sanitizer.js';
import { computeBM25Scores } from './bm25.js';
import { classifyDomainTrustTier } from './domain-trust-registry.js';
import { parseDocumentDateWithOrigin, publishedDocumentTime, sourceDateLabel, extractQueryDateIntent } from './hybrid-reranker.js';
import { normalizeQueryCompoundSplits, adjacentCompoundCandidates, fuzzyTokenMatch } from './query-spelling.js';
import { asksForLyricist, classifyWorkAttribution, lyricistEvidence } from './work-attribution.js';
import { normalizeOfficeholderRole, officeholderRoleNames, parseCurrentOfficeholderQuery } from '../../app/frontend-routing.js';
import { EVENT_QUERY_RE, CREATIVE_WORK_INTENT_RE, CREATIVE_ADAPTATION_SOURCE_RE } from './visual-answer-engine.js';
import { sourceMentionsSubject, textMentionsSubject, namedSubjectEntities } from './live-search-answer.js';

// Relational scope words (near/nearby/around) frame where an answer
// applies; they are never the subject. Keeping them as research terms
// let any page containing "near" pass relevance for "earthquake near me".
const STOP = new Set(('a an the and or to of in on at for from by with without as is are was were be been being do does did can could would should will may how what which who where when why tell me please explain compare comparison between versus vs give list name names people persons three two four five six seven eight nine ten official documentation docs information details overview latest current today yesterday recent news updates year near nearby around').split(' '));

const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const SPACE = /\s+/g;
const ENTITY_MAP = { nbsp: ' ', amp: '&', quot: '"', apos: "'", '#39': "'", lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', ndash: '-', mdash: '-', hellip: '...' };
const decodeEntities = value => String(value || '')
    .replace(/&(#\d+|nbsp|amp|quot|apos|lsquo|rsquo|ldquo|rdquo|ndash|mdash|hellip);/gi, (m, code) => {
        if (code.startsWith('#')) {
            const n = Number(code.slice(1));
            return Number.isFinite(n) && n >= 32 && n < 65535 ? String.fromCharCode(n) : m;
        }
        return ENTITY_MAP[code.toLowerCase()] ?? m;
    });
const cleanText = value => decodeEntities(value).replace(/[\u0000-\u001f]/g, ' ').replace(SPACE, ' ').trim();
export const cleanAnswerText = value => {
    if (!value || typeof value !== 'string') return '';
    return value
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
        .replace(/\r\n/g, '\n')
        .replace(/^\s*[-*•+–—]\s+(#{1,6}\s+)/gm, '$1') // unbulletize accidentally bulleted headings
        .replace(/(?:^|\n|\.\s+)(?:The\s+answer|This\s+(?:answer|response|summary))\s+integrates\s+verified\s+information.*?(?:\.|$)/gim, '')
        .replace(/(?:,\s*)?while\s+noting\s+the\s+missing\s+[^.!?\n]+[.!?]?/gi, '')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
};
const normalizedText = value => cleanText(value)
    .normalize('NFKC')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u2018\u2019\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201F]/g, '"')
    .toLowerCase();
const regexLiteral = value => String(value).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const DATE_YEAR = '\\b(?:1\\d|20|21)\\d{2}\\b';
const DATE_MONTH = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
const DATE_DAY = '(?:[12]\\d|3[01]|0?[1-9])(?:st|nd|rd|th)?';
const FULL_CALENDAR_DATE = `\\b(?:${DATE_MONTH}\\.?\\s+${DATE_DAY},?\\s+${DATE_YEAR}|${DATE_DAY}\\s+${DATE_MONTH}\\.?[,]?\\s+${DATE_YEAR}|\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}|\\d{1,2}[/-]\\d{1,2}[/-]\\d{4})\\b`;

function requestedDatePrecision(query) {
    if (/\b(?:(?:what|which)\s+(?:was\s+the\s+)?year|(?:birth|release|publication|launch|landing) year)\b/iu.test(query)) return 'year';
    if (/\b(?:what|which)\s+month\b/iu.test(query)) return 'month';
    return 'day';
}

function normalizeDateSpelling(value) {
    const normalized = normalizedText(value).replace(new RegExp(`\\b${DATE_MONTH}\\.?`, 'giu'), month => month.slice(0, 3))
        .replace(/(\d)(?:st|nd|rd|th)\b/gu, '$1').replace(/[,\.]/gu, '').replace(/\s+/gu, ' ');
    return normalized.replace(/^(\d{1,2})\s+([a-z]{3})(?=\s|$)/u, '$2 $1').replace(/^([a-z]{3}) 0(\d)\b/u, '$1 $2');
}

function recoverDateSpan(value, quote, requirement) {
    if (requestedDatePrecision(requirement.query) !== 'day') return value;
    // Preserve the complete source spelling if a model abbreviates or drops the year from a named date.
    if (!new RegExp(`\\b(?:${DATE_MONTH}\\.?\\s+${DATE_DAY}|${DATE_DAY}\\s+${DATE_MONTH})\\b`, 'iu').test(value)) return value;
    const normalized = normalizeDateSpelling(value);
    const matches = [...new Set((quote.match(new RegExp(FULL_CALENDAR_DATE, 'giu')) || [])
        .filter(candidate => { const full = normalizeDateSpelling(candidate); return full === normalized || full.startsWith(`${normalized} `); }))];
    return matches.length === 1 ? matches[0] : value;
}

function corroborateDateFragment(requirement, inputs, sources) {
    if (requestedDatePrecision(requirement.query) !== 'day') return null;
    const fragments = inputs.filter(input => input?.requirementId === requirement.id)
        .map(input => cleanText(input.value))
        .filter(value => new RegExp(`\\b(?:${DATE_MONTH}\\.?\\s+${DATE_DAY}|${DATE_DAY}\\s+${DATE_MONTH})\\b`, 'iu').test(value))
        .map(normalizeDateSpelling);
    if (!fragments.length) return null;
    const subjectTerms = researchTerms(requirement.query).filter(term => !/^(?:date|day|month|time|exact)$/u.test(term));
    const candidates = new Map();
    for (const source of sources.filter(record => record.pageFetched)) {
        const text = evidenceText(source).slice(0, 16000);
        const inspected = new Set();
        for (const match of text.matchAll(new RegExp(FULL_CALENDAR_DATE, 'giu'))) {
            const key = normalizeDateSpelling(match[0]);
            if (!fragments.some(fragment => key === fragment || key.startsWith(`${fragment} `))) continue;
            if (inspected.has(key)) continue;
            if (inspected.size >= 6) break;
            inspected.add(key);
            const quote = text.slice(Math.max(0, match.index - 180), match.index + match[0].length + 150).trim();
            const words = new Set(researchTerms(quote));
            if (subjectTerms.filter(term => hasTokenOrStem(words, term)).length < Math.min(2, subjectTerms.length)) continue;
            if (subjectTerms.length > 2 && !subjectTerms.slice(-2).some(term => hasTokenOrStem(words, term))) continue;
            if (!valueFitsRequirement(match[0], quote, requirement, source)) continue;
            const publisher = source.publisherDomain || extractRegistrableDomain(new URL(source.url).hostname);
            if (!publisher) continue;
            const records = candidates.get(key) || new Map();
            records.set(publisher, { id: 'corroborated-date', requirementId: requirement.id, value: match[0], sourceId: source.id, sourceUrl: source.url, quote });
            candidates.set(key, records);
        }
    }
    const corroborated = [...candidates.values()].filter(records => records.size >= 2);
    return corroborated.length === 1 ? [...corroborated[0].values()][0] : null;
}

function supportsCurrentOfficeholder(value, quote, source, officeholder) {
    const { role, jurisdiction } = officeholder;
    const name = regexLiteral(normalizedText(value));
    const scope = regexLiteral(normalizedText(normalizeResearchAliases(jurisdiction)));
    const titles = officeholderRoleNames(role).map(regexLiteral).join('|');
    if (!name || !scope || !titles) return false;
    const text = normalizedText(normalizeResearchAliases(quote));
    const title = `(?:${titles})`;
    const qualifier = '(?:the\\s+)?(?:(?:current|incumbent|sitting|acting|interim|present)\\s+)?';
    const scopeEnd = '(?=$|[,.!?;:()]|\\s+(?:since|and|who|has|with|in|on|said|told)\\b)';
    const office = `${qualifier}${title}\\s+(?:of|for|at|in)\\s+(?:the\\s+)?${scope}${scopeEnd}`;
    const namedScopeTitle = `${scope}(?:'s)?\\s+${qualifier}${title}`;
    const stated = new RegExp(`\\b${name}\\s+(?:is|serves? as|holds the office of)\\s+${office}|\\b${name}\\s*,\\s*${office}|\\b${namedScopeTitle}\\s*[:,]?\\s+${name}\\b|\\b${name}\\s*,\\s*${namedScopeTitle}\\b|\\b${title}\\s+of\\s+(?:the\\s+)?${scope}\\s*(?:is|:)\\s+${name}\\b`, 'u');
    const titleText = normalizedText(normalizeResearchAliases(source.title));
    const roles = new RegExp(`\\b${title}\\b`, 'u');
    const historicalTitle = new RegExp(`\\b(?:former|previous|then|incoming|nominee|candidate|ex[- ])\\s*(?:${scope}\\s+)?${title}\\b|\\b${title}[- ]elect\\b`, 'u');
    const at = text.indexOf(normalizedText(value));
    if (at < 0 || historicalTitle.test(text)) return false;
    const containingSentence = text.slice(0, at).split(/[.!?;\n]/u).at(-1) + normalizedText(value)
        + text.slice(at + normalizedText(value).length).split(/[!?;\n]|\.(?=\s|$)/u)[0];
    if (/\b(?:was|served|held|resigned|stepped down)\b/u.test(containingSentence) && !stated.test(containingSentence)) return false;
    const exactClaim = role === 'CEO' ? /(?:^|:)P169$/u.test(source.claimType || '') : Boolean(source.claimType);
    const structured = source.evidenceLevel === 'structured_claim' && source.freshness === 'current_structured_claim'
        && normalizedText(source.holderName) === normalizedText(value)
        && normalizedText(normalizeResearchAliases(source.jurisdiction)) === normalizedText(normalizeResearchAliases(jurisdiction))
        && normalizeOfficeholderRole(source.role) === role && exactClaim
        && (!source.endDate || Date.parse(source.endDate) >= Date.now())
        && (!source.startDate || Date.parse(source.startDate) <= Date.now());
    if (source.evidenceLevel === 'structured_claim') return Boolean(structured && stated.test(text));
    const ownEntity = titleText === normalizedText(normalizeResearchAliases(jurisdiction));
    const infobox = String(source.infobox?.key_people || source.infobox?.incumbent || source.infobox?.government_head || '');
    if (ownEntity && source.sourceType === 'encyclopedia' && infobox && new RegExp(`\\b${name}\\s*\\(\\s*(?:chair(?:man|person|woman)\\s+(?:and|&)\\s+)?${title}\\s*\\)`, 'u').test(normalizedText(infobox)) && roles.test(text)) return true;
    const date = publishedDocumentTime({ ...source, snippet: '', description: '', title: '' });
    const fresh = date && date <= Date.now() && (Date.now() - date) <= 180 * 86400000;
    if (date && !fresh) return false;
    const governmentProfile = /\.(?:gov|nic)(?:\.[a-z]{2})?$/iu.test(source.domain || new URL(source.url).hostname) && roles.test(titleText);
    const profile = governmentProfile || /\b(?:leadership|cabinet|roster|profile|board of directors)\b|\/(?:leadership|cabinet|team|about|profile|governor|mayor)(?:[/?#-]|$)/iu.test(`${source.title} ${source.url} ${quote}`);
    if (stated.test(text) && (fresh || profile)) return true;
    // A roster can put its organization in the page heading and the office beside the person's name.
    const rosterScope = new RegExp(`\\b${title}\\s+of\\s+(?:the\\s+)?${scope}(?:$|\\s+roster\\b)`, 'u').test(titleText);
    return Boolean(profile && source.pageFetched && rosterScope && roles.test(containingSentence)
        && new RegExp(`\\b${name}\\s*[:,]?\\s*(?:(?:is|serves as)\\s+)?${qualifier}${title}\\b`, 'u').test(containingSentence));
}
const countValue = value => Number(value) || NUMBER_WORDS[String(value).toLowerCase()] || 0;
const literalEvidenceText = text => String(text).replace(/[\\[\]`*_<>~{}]/g, character => `\\${character}`);

// Expand known aliases before lexical matching; punctuation still identifies software.
export function normalizeResearchAliases(value = '') {
    return String(value).replace(/\bUnited States(?: of America)?\b/gi, 'United States')
        .replace(/\bU\.?S\.?(?:A\.?)?(?=\W|$)/g, 'United States').replace(/\bu\.s\.?(?:a\.)?(?=\W|$)/gi, 'United States')
        .replace(/\bUnited Kingdom\b/gi, 'United Kingdom').replace(/\bU\.?K\.?(?=\W|$)/g, 'United Kingdom');
}

const isComparison = value => /\b(?:compare|comparison|versus|vs\.?|difference(?:s)? between)\b/i.test(String(value))
    || /\bwhich\s+(?:is|are|one\s+is)\s+(?:better|faster|cheaper|safer|more\s+\w+|best)\b.*\b(?:or|vs\.?|versus)\b/i.test(String(value));
const COMPARISON_ATTRIBUTE = /\b(?:population|land area|area|price|pricing|cost|performance|benchmarks?|speed|latency|memory management|memory|features|specs|specifications|benefits|risks|advantages|disadvantages|pros(?:\s+and\s+cons)?|release dates?|estimate dates?|dates?|GDP|life expectancy|literacy|climate|tax(?:es)?|fees|security|licen[cs](?:e|ing)|battery(?:\s+life)?|camera|range|horsepower|mileage|mpg|safety|engine|architecture|ecosystem|compatibility|support|use cases?|history|timeline)\b/gi;

export function comparisonParts(query) {
    if (!isComparison(query)) return { entities: [], attributes: [] };
    const raw = normalizeResearchAliases(query);
    const attributes = [...new Set((raw.match(COMPARISON_ATTRIBUTE) || []).map(s => s.toLowerCase()))];
    let subject = raw
        .replace(/^.*?\b(?:between|compare|comparing|pros\s+and\s+cons\s+of|comparison\s+of|which\s+is\s+(?:better|faster|cheaper|safer|best)(?:\s+between|\s+among)?)\s*:?\s*/i, '')
        .replace(/^.*?\bof\s+(?=.+\b(?:vs\.?|versus)\b)/i, '');
    subject = subject.split(/\s+(?:for|on|in terms of|with respect to|based on|regarding)\s+|,\s*(?:with|including)\s+/i)[0];
    const prefix = subject.match(/^(.*?)\bof\s+/i);
    if (prefix && !/\b(?:and|versus|vs\.?|or)\b/i.test(prefix[1]) && (prefix[1].match(COMPARISON_ATTRIBUTE) || []).length) {
        subject = subject.slice(prefix[0].length);
    }
    const parts = subject
        .split(/\s*,\s*(?:and|or)\s+|\s+(?:versus|vs\.?)\s+|\s*,\s*|\s+(?:and|or)\s+/i)
        .slice(0, 5);
    const entities = [];
    for (const p of parts) {
        const cleaned = cleanText(
            p.replace(COMPARISON_ATTRIBUTE, '')
                .replace(/^(?:the\s+)?(?:difference(?:s)?|comparison)\s+(?:of|between|among)\s*/i, '')
                .replace(/^(?:(?:the|of|among|between)\s+)+/i, '')
                .replace(/^[\s,:;?.]+|[\s,:;?.]+$/g, '')
        );
        if (cleaned && cleaned.length >= 2 && !/^(?:which|what|who|it|they|them|this|that)$/i.test(cleaned) && !entities.some(e => normalizedText(e) === normalizedText(cleaned))) {
            entities.push(cleaned);
        }
    }
    return { entities: entities.length >= 2 ? entities : [], attributes };
}

const TWO_LETTER_STOP = new Set('of in to on at by as is or an we he it so no my up me if am be do re vs'.split(' '));

export function researchTerms(text = '') {
    const normalized = normalizeResearchAliases(text).toLowerCase();
    const baseTokens = normalized.match(/[\p{L}\p{N}]+/gu) || [];
    const compoundTokens = normalized.match(/[\p{L}\p{N}]+(?:[._-][\p{L}\p{N}]+)+|[\p{L}][\p{L}\p{N}]*(?:\+\+|#)/gu) || [];
    return [...new Set([...baseTokens, ...compoundTokens]
        .filter(t => (t.length > 2 || (t.length === 2 && !TWO_LETTER_STOP.has(t)) || /[._+#-]/.test(t)) && !STOP.has(t)))];
}

export function protectedEntities(query = '') {
    // Punctuation carries identity: Next.js is not Next, C++ is not C.
    return [...new Set((normalizeResearchAliases(query).match(/\b[\p{L}\p{N}]+(?:\.[\p{L}]+)+\b|\b[\p{L}][\p{L}\p{N}]*(?:\+\+|#)|(?<!\w)\.[A-Za-z]{2,}\b/gu) || []).map(s => s.toLowerCase()))];
}

const QUESTION_START_RE = /^(?:who|what|when|where|why|how|which|is|are|was|were|did|do|does|can|could|will|tell\s+me|explain|describe)\b/i;

/** Splits a prompt containing 2-4 independent questions into distinct clauses without breaking comparisons. */
export function splitResearchQuestions(query = '') {
    const raw = String(query || '').replace(/\r\n/g, '\n').trim();
    if (!raw || isComparison(raw)) return raw ? [cleanText(raw)] : [];

    // Do not split single-topic hyphenated/em-dash follow-ups sharing one thread/pronoun.
    const rawLines = raw.split(/\n+/).map(cleanText).filter(Boolean);
    let candidates = [];
    if (rawLines.length >= 2) {
        candidates = rawLines;
    } else if (!/\s[—–-]\s/.test(raw)) {
        const byPunct = raw
            .split(/(?<=[?])\s+|;\s+/)
            .map(cleanText)
            .filter(Boolean);
        candidates = byPunct.length >= 2
            ? byPunct
            : raw
                .split(/,\s*(?:and\s+|also\s+)?(?=(?:who|what|when|where|why|how|which|tell\s+me|explain|describe)\b)|\s+\band\s+(?=(?:who|what|when|where|why|how|which|tell\s+me|explain|describe)\b)/i)
                .map(cleanText)
                .filter(Boolean);
    }

    const substantive = candidates
        .map(part => part.replace(/^(?:and|also)\s+/i, '').trim())
        .filter(part => part.length >= 4 && researchTerms(part).length >= 1);
    if (substantive.length < 2) return [cleanText(raw)];
    // Avoid splitting when the 2nd clause refers back to the 1st clause via a dependent pronoun
    // (e.g. "Who is Sundar Pichai and what is his latest news").
    const DEPENDENT_CLAUSE_PRONOUN_RE = /\b(?:he|him|his|she|her|hers|they|them|their|theirs|it|its)\b/i;
    if (substantive.length === 2 && (!QUESTION_START_RE.test(substantive[1]) || DEPENDENT_CLAUSE_PRONOUN_RE.test(substantive[1]))) {
        return [cleanText(raw)];
    }
    return substantive.slice(0, 4);
}

// Minimal router-down fallback for coordinated 3+ comma-separated lists (e.g. "OpenAI, Google and Anthropic"
// or "yamaha, honda and suzuki"). When the LLM router succeeds, router entities[] drive fan-out and relevance
// directly across every language, verb, and 2-item pair without regex heuristics.
const ENTITY_ATOM = '(?:[\\p{Lu}][\\p{L}\\d.&-]*(?:\\s+[\\p{Lu}\\d][\\p{L}\\d.&-]*){0,2}|[\\p{Ll}][\\p{L}\\d.&-]*)';
const MULTI_ENTITY_CONJ_RE = new RegExp(`(?:^|[\\s(:])(${ENTITY_ATOM}(?:\\s*,\\s*${ENTITY_ATOM})+\\s*(?:,?\\s+(?:and|or)|&)\\s+${ENTITY_ATOM})(?=\\s|$|[?.!,;:])`, 'u');
const MULTI_ENTITY_LEAD_STOP_RE = /^(?:(?:compare|comparing|between|among|from|by|of|for|explain|tell\s+me\s+about|what(?:\s+(?:is|are|was|were|did|do|does|have|has|will|can|would))?|which|who|where|when|how(?:\s+(?:is|are|do|does|did|have|has|will|can|would))?|why|did|do|does|have|has|are|were|is|was|will|can|would)\s+)+/i;
const MULTI_ENTITY_TRAIL_STOP_RE = /(?:\s+(?:in|on|at|by|from|for|of|with|to|about|during|today|yesterday|this|next|last))+$/i;
const MULTI_ENTITY_BAD_TOKEN_RE = /^(?:what|who|when|where|why|how|did|do|does|have|has|is|are|was|were|will|can|would|give|show|list|table|latest|recent|new|compare|comparing|explain|story|tell|the|a|an|and|or|in|on|at|by|from|with|to|of|for|me|about|check|search|find|get|make|using|this|that|these|those|all|some|any)$/i;
export const MULTI_ENTITY_FORMATTING_TAIL_RE = /\b(?:give|show|present|provide|format|make|put|create)\s+(?:me\s+)?(?:a|the|it\s+in\s+a|in\s+a|as\s+a)?\s*(?:markdown\s+)?(?:comparison\s+)?(?:table|list|bullet(?:\s+points?|\s+list)?|bullets|chart|summary)(?:\s+with\s+(?:clickable\s+)?(?:sources?|citations?|links?|references?))?[?.!\s]*$/i;

export function extractCoordinatedEntities(query) {
    const cleaned = String(query || '').replace(MULTI_ENTITY_FORMATTING_TAIL_RE, '').replace(/\s+/g, ' ').trim();
    if (!cleaned) return [];
    const match = MULTI_ENTITY_CONJ_RE.exec(cleaned);
    if (!match) return [];
    const parts = match[1].trim()
        .split(/\s*,\s*(?:and|or)\s+|\s*,\s*|\s+(?:and|or)\s+|\s*&\s*/)
        .map(s => s.replace(MULTI_ENTITY_LEAD_STOP_RE, '').replace(MULTI_ENTITY_TRAIL_STOP_RE, '').replace(/^[\s,:;?.()]+|[\s,:;?.()]+$/g, '').trim())
        .filter(Boolean);
    const unique = [...new Set(parts.filter(p => p.length >= 2 && p.length <= 40 && !MULTI_ENTITY_BAD_TOKEN_RE.test(p) && p.split(/\s+/).length <= 3 && /[\p{L}\p{N}]/u.test(p)))];
    return unique.length >= 3 ? unique.slice(0, 4) : [];
}

function normalizedRouterEntities(options = {}) {
    const raw = Array.isArray(options?.entities)
        ? options.entities
        : (Array.isArray(options?.route?.entities) ? options.route.entities : []);
    return [...new Set(raw
        .map(e => (typeof e === 'string' ? e : e?.name))
        .map(v => String(v || '').trim().toLowerCase())
        .filter(v => v.length >= 2))];
}

function matchesSingleProtectedEntities(query, text, domain = '', options = {}) {
    const hay = String(text).toLowerCase();
    const host = String(domain).toLowerCase();
    const matches = entity => {
        if (entity.includes('+') || entity.includes('#')) return hay.includes(entity);
        const compact = entity.replace(/[^\p{L}\p{N}]/gu, '');
        const escaped = entity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{N}])`, 'u').test(hay)
            || host.split('.').some(label => label === compact);
    };
    // Primary path: trust structured LLM router entities directly (handles any language,
    // any verb, bare 2-item pairs, and compound single names like "Johnson & Johnson").
    const routerEntities = normalizedRouterEntities(options);
    if (routerEntities.length >= 2) {
        return routerEntities.some(matches);
    }
    if (routerEntities.length === 1) {
        return matches(routerEntities[0]);
    }
    // Router-down fallback: extract entities heuristically.
    const entities = protectedEntities(query);
    if (!entities.length || entities.every(matches)) return true;
    const isMultiEntityList = options?.answerScope === 'comparison'
        || options?.route?.answerScope === 'comparison'
        || (entities.length >= 2 && extractCoordinatedEntities(query).length >= 2);
    if (!isComparison(query) && !isMultiEntityList) return false;
    return entities.some(matches) || comparisonParts(query).entities.some(entity => {
        if (protectedEntities(entity).length) return false;
        return normalizedText(normalizeResearchAliases(text)).includes(normalizedText(entity));
    });
}

export function matchesProtectedEntities(query, text, domain = '', options = {}) {
    const routerEntities = normalizedRouterEntities(options);
    if (routerEntities.length) {
        return matchesSingleProtectedEntities(query, text, domain, options);
    }
    const subQuestions = splitResearchQuestions(query);
    if (subQuestions.length >= 2) {
        return subQuestions.some(subQ => matchesSingleProtectedEntities(subQ, text, domain, options));
    }
    return matchesSingleProtectedEntities(query, text, domain, options);
}

export function canonicalResearchUrl(value) {
    try {
        const url = new URL(value);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
        url.hash = '';
        for (const key of [...url.searchParams.keys()]) {
            if (/^(?:utm_.+|fbclid|gclid|msockid)$/i.test(key)) url.searchParams.delete(key);
        }
        return url.toString().replace(/\/$/, '');
    } catch { return ''; }
}

/** Normalized key for URL deduplication (treats www. and apex hostnames as the same page without mutating the fetched URL). */
export function researchUrlDedupKey(value) {
    const canonical = canonicalResearchUrl(value);
    if (!canonical) return '';
    try {
        const url = new URL(canonical);
        if (/^www\./i.test(url.hostname)) url.hostname = url.hostname.replace(/^www\./i, '');
        return url.toString().replace(/\/$/, '');
    } catch { return canonical; }
}

const CONVERSATIONAL_FRAMING_TERMS = new Set('mean means meaning simple simply terms brief briefly concise explain explanation understand basically passed enacted happened become became recent recently final outcome'.split(' '));

function lightMorphRoot(word) {
    const w = String(word || '');
    if (w.length < 4) return w;
    if (w.length >= 5 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
    if (w.length >= 6 && w.endsWith('ing')) return w.slice(0, -3).replace(/e$/, '');
    if (w.length >= 5 && w.endsWith('ed')) return w.slice(0, -2).replace(/e$/, '');
    if (w.length >= 5 && w.endsWith('es')) return w.slice(0, -2).replace(/e$/, '');
    if (w.length >= 4 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1).replace(/e$/, '');
    if (w.endsWith('e') && w.length >= 5) return w.slice(0, -1);
    return w;
}

function hasTokenOrStem(words, token) {
    if (words.has(token)) return true;
    if (token.length >= 4 && token.endsWith('s') && words.has(token.slice(0, -1))) return true;
    if (token.length >= 5 && token.endsWith('es') && words.has(token.slice(0, -2))) return true;
    if (token.length >= 3 && words.has(`${token}s`)) return true;
    if (token.length >= 5) {
        const root = lightMorphRoot(token);
        if (root.length >= 4) {
            for (const w of words) {
                if (w.length >= 4 && lightMorphRoot(w) === root) return true;
            }
        }
        if (fuzzyTokenMatch(token, words)) return true;
    }
    return false;
}

// A lexical match on common words such as "API", "release" or "date"
// is not sufficient when the question identifies a concrete subject.
function topicWords(value = '') {
    const roman = { ii: '2', iii: '3', iv: '4', v: '5', vi: '6', vii: '7', viii: '8', ix: '9' };
    return (normalizeResearchAliases(value).normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
        .map(word => roman[word] || word).join(' ');
}

function containsTopicName(text, name) {
    const phrase = topicWords(name);
    return Boolean(phrase && (' ' + topicWords(text) + ' ').includes(' ' + phrase + ' '));
}

function matchesNamedTopic(query, source, options = {}) {
    const original = String(options.topicQuery || query);
    const question = `${query} ${original}`;
    // Mixed-case identifiers (including products and software names) remain
    // exact anchors even if a planner rewrites the question in lower case.
    const identifiers = [...new Set((question.match(/[\p{L}\p{N}]+/gu) || [])
        .filter(word => word.length >= 4 && /[a-z][A-Z]/u.test(word)))];
    // Router/planner entities are the resolved subjects: an expanded
    // full name need not appear literally in a shorthand prompt
    // (initials resolved to people) to anchor relevance. A source
    // about a namesake sharing only the abbreviation or a generic
    // word does not name the resolved subject and stays out.
    // Only resolved subjects anchor relevance. An unresolved shorthand
    // entity (a person named by bare initials) must not anchor on the
    // initials themselves: that passes acronym namesakes and drops the
    // source naming the people in full. Untyped/other expanded names
    // recovered from the resolved query do anchor.
    const namedEntities = namedSubjectEntities(options.entities);
    const comparison = isComparison(query) || isComparison(original);
    const comparisonNames = comparison ? [...comparisonParts(query).entities, ...comparisonParts(original).entities] : [];
    const anchors = identifiers.length && !comparison ? identifiers : [...identifiers, ...comparisonNames];
    if (!anchors.length && !namedEntities.length) return true;
    const identityText = [source.title, source.description, source.snippet, source.domain, source.url,
        String(source.fullArticleText || source.extract || source.text || '').slice(0, 1800)].filter(Boolean).join(' ');
    // Resolved subjects anchor by distinctive mention (full name,
    // surname, joint subjects/project for subject news), never by a
    // lone first name, role word or initialism a namesake also carries.
    // Comparison subjects stay separate: a source about one side only
    // is still evidence for that side.
    if (namedEntities.length && !comparison) {
        return sourceMentionsSubject({ ...source, fullArticleText: identityText }, namedEntities, question);
    }
    if (namedEntities.length && comparison
        && namedEntities.some(entity => textMentionsSubject(identityText, entity))) return true;
    return anchors.some(name => containsTopicName(identityText, name)
        || textMentionsSubject(identityText, { name }));
}

function assessSingleQueryRelevance(query, source = {}, options = {}) {
    const repairedQuery = normalizeQueryCompoundSplits(query);
    const text = `${source.title || ''} ${source.description || source.snippet || ''} ${source.fullArticleText || source.text || ''}`;
    const domain = source.domain || (() => { try { return new URL(source.url).hostname; } catch { return ''; } })();
    if (!matchesSingleProtectedEntities(repairedQuery, text, domain)) return { relevant: false, score: 0 };
    const rawTerms = researchTerms(repairedQuery);
    const coreTerms = rawTerms.filter(t => !CONVERSATIONAL_FRAMING_TERMS.has(t));
    const terms = coreTerms.length >= 2 ? coreTerms : rawTerms;
    const rawAlphaTokens = normalizeResearchAliases(query).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    const words = new Set(normalizeResearchAliases(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
    const matchedCompoundParts = new Set();
    let compoundHitCount = 0;
    for (const pair of adjacentCompoundCandidates(rawAlphaTokens)) {
        if (!rawTerms.includes(pair.joined) && hasTokenOrStem(words, pair.joined)) {
            matchedCompoundParts.add(pair.left);
            matchedCompoundParts.add(pair.right);
            compoundHitCount++;
        }
    }
    const effectiveTerms = matchedCompoundParts.size
        ? [...terms.filter(t => !matchedCompoundParts.has(t)), ...Array(compoundHitCount).fill('__compound__')]
        : terms;
    const directHits = terms.filter(t => !matchedCompoundParts.has(t) && hasTokenOrStem(words, t)).length;
    const totalHits = directHits + compoundHitCount;
    const isStructuredApi = ['free_weather', 'free_crypto_price', 'free_fx', 'financial_market', 'free_disaster_event', 'free_sports_reference'].includes(source.sourceType)
        || (Array.isArray(source.qualitySignals) && source.qualitySignals.includes('free_public_api'));
    if (!isStructuredApi && !matchesNamedTopic(repairedQuery, source, options)) return { relevant: false, score: 0 };
    const GENERIC_INCIDENT_TERMS = new Set(['attack', 'attacks', 'bombing', 'blast', 'terror', 'terrorist', 'terrorism', 'incident', 'event', 'history', 'war', 'battle', 'crash', 'disaster', 'shooting', 'strike', 'strikes', 'india', 'indian', 'detail', 'details', 'happened', 'movie', 'movies', 'film', 'films', 'actor', 'actress', 'starring', 'released', 'release', 'recent', 'latest', 'news', 'report', 'update', 'updates', 'study', 'studies', 'paper', 'papers', 'research']);
    const distinctiveAnchors = terms.filter(t => !GENERIC_INCIDENT_TERMS.has(t) && (t.length >= 4 || /^\d{2,4}$/.test(t)));
    const hasGenericOnlyMismatch = !isStructuredApi && distinctiveAnchors.length > 0 && !distinctiveAnchors.some(anchor => hasTokenOrStem(words, anchor));
    if (hasGenericOnlyMismatch) return { relevant: false, score: 0 };
    const threshold = isStructuredApi
        ? 1
        : Math.min(isComparison(repairedQuery) ? 2 : 3, Math.max(1, Math.ceil(effectiveTerms.length * (isComparison(repairedQuery) ? 0.2 : 0.35))));
    return { relevant: effectiveTerms.length === 0 || totalHits >= threshold, score: totalHits / Math.max(1, effectiveTerms.length) };
}

export function assessSourceRelevance(query, source = {}, options = {}) {
    const subQuestions = splitResearchQuestions(query);
    if (subQuestions.length >= 2) {
        const evaluated = subQuestions.map(subQ => assessSingleQueryRelevance(subQ, source, { ...options, topicQuery: subQ }));
        return {
            relevant: evaluated.some(r => r.relevant),
            score: Math.max(0, ...evaluated.map(r => r.score))
        };
    }
    return assessSingleQueryRelevance(query, source, options);
}

export function normalizeEvidence(source, query, options = {}) {
    const url = canonicalResearchUrl(source?.url);
    if (!url || !source.title) return null;
    const relevance = assessSourceRelevance(query, source, options);
    if (!relevance.relevant && !options.explicitExtractedUrl) return null;
    const domain = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    if (classifyDomainTrustTier(domain, url).tier === 4) return null;
    const desc = sanitizeSourceText(source.description || '');
    const snip = sanitizeSourceText(source.snippet || '');
    const snippet = snip && snip.length > desc.length && snip !== source.title ? snip : (desc || snip);
    const article = sanitizeSourceText(source.fullArticleText || source.extract || '', { preserveLines: true });
    const isStructuredApi = ['free_weather', 'free_crypto_price', 'free_fx', 'financial_market', 'free_disaster_event', 'free_sports_reference'].includes(source.sourceType)
        || (Array.isArray(source.qualitySignals) && source.qualitySignals.includes('free_public_api'));
    const pageRead = source.pageFetched === true || source.deepCrawled === true || source.isScraped === true || isStructuredApi;
    const body = pageRead ? (article || (isStructuredApi ? snippet : '')) : '';
    const dateInfo = parseDocumentDateWithOrigin(source);
    return {
        ...source, title: sanitizeSourceText(source.title || ''), url, domain, publisherDomain: source.publisherDomain || extractRegistrableDomain(domain),
        dateOrigin: dateInfo.origin || source.dateOrigin || undefined,
        dateMs: dateInfo.ms || source.dateMs || undefined,
        dateLabel: dateInfo.ms ? sourceDateLabel({ ...source, dateOrigin: dateInfo.origin }) : (source.dateLabel || ''),
        publishedMs: dateInfo.origin === 'published' ? dateInfo.ms : undefined,
        snippet, description: snippet, fullArticleText: body, extract: body,
        evidenceLevel: isStructuredApi ? (source.evidenceLevel || 'structured_claim') : source.evidenceLevel,
        evidenceKind: body ? (isStructuredApi ? 'structured' : 'article') : source.evidenceLevel === 'structured_claim' ? 'structured' : 'snippet',
        extractionStatus: source.extractionStatus || (body ? 'extracted' : source.accessible === false ? 'blocked' : 'not_fetched'),
        pageFetched: Boolean(body), fetchedAt: source.fetchedAt || null,
        relevance: relevance.score
    };
}

export function evidenceText(source) {
    let base = sanitizeSourceText(source.fullArticleText || source.text || source.snippet || source.description || '', { preserveLines: true });
    if (source.infobox && typeof source.infobox === 'object') {
        const infoboxEntries = Object.entries(source.infobox)
            .filter(([, v]) => v && typeof v === 'string' && !hasRawMarkup(v))
            .map(([k, v]) => `${k.replace(/_/g, ' ')}: ${sanitizeSourceText(v)}`)
            .join('; ');
        if (infoboxEntries && !base.includes(infoboxEntries)) {
            base = base ? `${base}\nInfobox Details: ${infoboxEntries}` : `Infobox Details: ${infoboxEntries}`;
        }
    }
    return base;
}

export function rankResearchEvidence(plan, sources, limit = 8, options = {}) {
    const lexical = computeBM25Scores(plan.query, sources.map(s => ({ text: `${s.title} ${evidenceText(s)}` })));
    const max = Math.max(1, ...lexical);
    const nowMs = Number.isFinite(options?.now) ? options.now : Date.now();
    const dateIntent = extractQueryDateIntent(plan.query);
    const dated = dateIntent.type !== 'neutral';
    const isPastQuery = dateIntent.type === 'historical' || /\b(1[0-8]\d{2}|19\d{2}|20(?:0\d|1\d|2[0-3]))\b/.test(plan.query);
    const comparisonEntities = comparisonParts(plan.query).entities;
    const hasFreshCandidate = sources.some(s => {
        const ts = publishedDocumentTime(s, nowMs);
        return Boolean(ts && (nowMs - ts) <= 180 * 86400000);
    });
    const ranked = sources.map((s, i) => {
        const trust = classifyDomainTrustTier(s.domain, s.url);
        const published = publishedDocumentTime(s, nowMs); // freshness from published dates only (P1-05)
        const inferredMs = !published ? parseDocumentDateWithOrigin(s, nowMs).ms : null;
        const ageDays = published ? Math.max(0, (nowMs - published) / 86400000)
            : (inferredMs && nowMs - inferredMs > 180 * 86400000 ? (nowMs - inferredMs) / 86400000 : null);
        const recencyDecay = published ? Math.exp(-ageDays / 45) : 0;
        const freshness = dated ? recencyDecay * 0.55 : (!isPastQuery ? recencyDecay * 0.32 : 0);
        const stalenessPenalty = (!isPastQuery && hasFreshCandidate && ageDays !== null && ageDays > 540)
            ? (dated ? -0.45 : -0.25)
            : 0;
        const primary = s.qualitySignals?.includes('direct_primary_source') ? 0.9 : 0;
        const structuredBoost = (s.qualitySignals?.includes('free_public_api') || s.evidenceLevel === 'structured_claim') ? 2.5 : 0;
        const isEventQuery = plan?.entities?.[0]?.type === 'event' || (EVENT_QUERY_RE.test(plan?.query || '') && !CREATIVE_WORK_INTENT_RE.test(plan?.query || ''));
        const socialPenalty = s.lowAuthoritySocial || /(?:^|\.)(?:instagram\.com|facebook\.com|tiktok\.com|threads\.net)$/i.test(s.domain || '') || (isEventQuery && /(?:^|\.)youtube\.com$/i.test(s.domain || '')) ? -0.45 : 0;
        const adaptationMeta = `${s.title || ''} ${s.description || ''} ${s.snippet || ''} ${evidenceText(s).slice(0, 320)}`;
        const isCreativeAdaptation = isEventQuery && (
            CREATIVE_ADAPTATION_SOURCE_RE.test(adaptationMeta)
            || (/wikipedia\.org/i.test(s.url || '') && /\b(?:is an? (?:\d{4}\s+)?(?:[a-z\-]+\s+){0,3}(?:film|movie|television series|web series|docuseries|miniseries|novel|soundtrack|album|video game)|directed by|starring)\b/i.test(adaptationMeta))
            || /\b(?:imdb\.com|rottentomatoes\.com|letterboxd\.com|themoviedb\.org|netflix\.com|primevideo\.com)\b/i.test(s.domain || '')
        );
        const creativeAdaptationPenalty = isCreativeAdaptation ? -1.5 : 0;
        const isRef = s.infobox || s.sourceType === 'encyclopedia' || /wikipedia\.org|britannica\.com|\.gov(?:\.|$)/i.test(s.url) ? (dated || (plan?.answerScope === 'narrow_fact' && !isPastQuery) ? 0.05 : 0.35) : 0;
        return { ...s, __publishedMs: published || 0, retrievalScore: (lexical[i] || 0) / max + s.relevance + (s.pageFetched ? 0.4 : 0) + primary + structuredBoost + socialPenalty + creativeAdaptationPenalty + isRef + trust.delta / 200 + freshness + stalenessPenalty };
    }).sort((a, b) => b.retrievalScore - a.retrievalScore);
    const selected = [];
    const domains = new Map();
    const distinctDomains = new Set(ranked.map(s => s.publisherDomain).filter(Boolean)).size;
    const add = (source, respectDomainCap = false) => {
        if (!source || selected.some(s => s.url === source.url) || selected.length >= limit) return false;
        const dom = source.publisherDomain || '';
        if (respectDomainCap && dom && distinctDomains >= 3 && (domains.get(dom) || 0) >= 2) return false;
        selected.push(source);
        if (dom) domains.set(dom, (domains.get(dom) || 0) + 1);
        return true;
    };
    // For 2..N entity comparisons, guarantee balanced per-entity coverage before filling spare slots.
    if (comparisonEntities.length >= 2) {
        const perEntityQuota = Math.max(1, Math.floor(limit / comparisonEntities.length));
        for (let roundIdx = 0; roundIdx < perEntityQuota; roundIdx++) {
            for (const entity of comparisonEntities) {
                const entityNorm = normalizedText(entity);
                const match = ranked.find(s => !selected.some(sel => sel.url === s.url)
                    && normalizedText(`${s.title} ${evidenceText(s)}`).includes(entityNorm)
                    && (distinctDomains < 3 || (domains.get(s.publisherDomain || '') || 0) < 2));
                if (match) add(match, true);
            }
        }
    }
    // Ensure multi-question queries get balanced coverage across all sub-questions first.
    const subQuestions = splitResearchQuestions(plan.query);
    if (subQuestions.length >= 2) {
        const perQQuota = Math.max(1, Math.floor(limit / subQuestions.length));
        for (let roundIdx = 0; roundIdx < perQQuota; roundIdx++) {
            for (const subQ of subQuestions) {
                const match = ranked.find(s => !selected.some(sel => sel.url === s.url) && assessSingleQueryRelevance(subQ, s).relevant);
                if (match) add(match, true);
            }
        }
    }
    // Preserve coverage of separate subjects/facets before filling the remaining positions.
    for (const facet of plan.facets || []) {
        const match = ranked.find(s => !selected.some(sel => sel.url === s.url)
            && assessSourceRelevance(facet, s).relevant
            && (distinctDomains < 3 || (domains.get(s.publisherDomain || '') || 0) < 2));
        if (match) add(match, true);
    }
    // Ensure non-historical queries retain recent dated developments alongside static overviews.
    if (!isPastQuery && selected.length < limit) {
        const recentCutoff = nowMs - 120 * 86400000;
        const recentPicks = ranked.filter(s => !selected.some(sel => sel.url === s.url) && (s.__publishedMs >= recentCutoff || s.sourceType === 'news' || s.sourceType === 'trusted_news'));
        for (const recentPick of recentPicks.slice(0, 2)) {
            if (selected.length < limit) add(recentPick, true);
        }
    }
    for (const source of ranked) add(source, true);
    for (const source of ranked) add(source, false);
    return selected.map(({ __publishedMs: _, ...s }, i) => ({ ...s, id: i + 1 }));
}

const PERSON_ROLE_PROFESSION_RE = /\b(?:biography|bio|life\s+of|career\s+of|born|composer|musician|music\s+director|singer|lyricist|songwriter|director|filmmaker|producer|artist|painter|sculptor|actor|actress|author|writer|poet|novelist|scientist|physicist|chemist|biologist|mathematician|astronomer|inventor|architect|philosopher|historian|economist|scholar|athlete|player|coach)\b/i;

function buildSingleQuestionRequirements(query, _context = [], options = {}) {
    const q = cleanText(query).slice(0, 1000);
    const focusQ = q.includes('—') ? (q.split('—').pop()?.trim() || q) : q;
    const count = focusQ.match(/\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(people|persons?|individuals?|countries|nations|animals?|species|names|items|reasons|ways|steps|things)\b/i);
    const isExplanationIntent = /\b(?:how|why|explain|describe)\b|\b(?:history|evolution|timeline|overview|summary|mechanism|process|guide|tutorial|causes?|reasons?|future|upcoming|plans?|activities|projects?|careers?|background|achievements?|developments?|updates?)\b|\b(?:tell\s+me\s+about|will\s+\w+(?:\s+\w+)?\s+do|what\s+(?:happened|does|did|will|are\s+(?:the\s+)?(?:latest|recent|upcoming|future)))\b/i.test(focusQ)
        || (/^what\s+(?:is|are)\s+(?:an?\s+)?(?:[a-z\s'-]+[?.,!]*)$/i.test(focusQ) && !/\b(?:price|cost|population|rate|score|temperature|weather|forecast|climate|aqi|air\s+quality|humidity|wind|stock|exchange\s+rate|height|weight|depth|distance|revenue|market\s*cap|valuation|number|amount|percentage|figure|date|year)\b/i.test(focusQ));
    const routedEntities = Array.isArray(options.entities) ? options.entities : [];
    // Resolved person entities are already disambiguated by the
    // semantic router/planner: shorthand in the prompt (initials, a
    // mononym) expands to a full name that need not appear literally
    // in the query, and a role word beside it describes that person
    // rather than asking who holds an office.
    const routedPersons = routedEntities.filter(e => e?.type === 'person' && e.name);
    const matchingPersonEntity = routedPersons.find(e =>
        researchTerms(e.name).some(t => researchTerms(q).includes(t)))
        || (options.llmRouted === true ? routedPersons[0] : undefined);
    const hasLlmPersonBioScope = options.answerScope === 'person_bio';
    const hasNarrowPersonQuestion = options.answerScope === 'narrow_fact'
        || (!hasLlmPersonBioScope && /\b(?:most\s+recent|latest|newest|last|next|upcoming)\s+(?:movie|film|album|song|book|novel|single|series|show|release|concert|tour|game|award|project|role|match|interview)\b|\b(?:when\s+(?:is|was|did|does|will)|release\s+date|box\s+office|net\s+worth|height|age|born\s+in|died\s+in|married\s+to|spouse|wife|husband|salary)\b/i.test(focusQ));
    const hasLlmPersonSignal = hasLlmPersonBioScope || (Boolean(matchingPersonEntity) && !hasNarrowPersonQuestion);
    const llmOverviewOverride = options.llmRouted === true && options.answerScope && !['narrow_fact', 'comparison'].includes(options.answerScope);
    const isRole = !routedPersons.length && !hasLlmPersonSignal && !llmOverviewOverride && !isExplanationIntent && /\b(?:c[efot]o|chief\s+(?:executive|financial|operating|technology|information)\s+officer|managing\s+director|chair(?:person|man|woman)?|(?:prime|chief)\s+minister|[cp]m|president|vice\s+president|vp|governor|mayor|chancellor|premier|minister|director|head\s+of\s+(?:state|government)|leader|civic\s+leader|captain|coach|commander|founder|co-founder|secretary[\s-]+general|monarch|king|queen|emperor|empress|pope|author|writer|novelist|actor|actress|inventor|creator|discoverer|discoverers|winner|champion)\b/i.test(focusQ);
    const isEntityLookup = !hasLlmPersonSignal && !llmOverviewOverride && !isExplanationIntent && /\b(?:capital|headquarters|hq|birthplace|currency|symbol|mascot|national\s+(?:animal|bird|flower|anthem|tree|fruit|sport|flag)|official\s+language)\b/i.test(focusQ);
    const entityKind = count?.[2]?.toLowerCase() || (/\b(?:who|people|persons?|individuals?)\b/i.test(focusQ) || isRole ? 'person' : /\bcountries|nations\b/i.test(focusQ) ? 'country' : isEntityLookup ? (/\bcapital|headquarters|hq|birthplace\b/i.test(focusQ) ? 'place' : /\bcurrency\b/i.test(focusQ) ? 'currency' : 'entity') : 'entity');
    const expectedCount = count ? countValue(count[1]) : undefined;
    const focusComparison = comparisonParts(focusQ);
    const comparison = focusComparison.entities.length >= 2 ? focusComparison : comparisonParts(q);
    const requirements = [];
    const add = (type, description, extra = {}) => requirements.push({ id: `r${requirements.length + 1}`, type,
        description: type === 'date' && requestedDatePrecision(q) === 'day' ? `${description}. Establish the complete calendar date (day, month and year) explicitly supported by the event passage.` : description,
        query: q, ...extra });
    if (options.llmRouted ? options.slots?.work?.facet === 'lyricist' : asksForLyricist(q)) {
        add('names', 'Find the lyricist of this exact track and recording. Return the exact name as value and an explicit lyrics credit as quote.', { entityKind: 'person', lyricist: true });
        return requirements;
    }
    const work = options.llmRouted
        ? (options.workAttribution === true ? (classifyWorkAttribution(q) || { wantsCredit: ['credit','lyricist','composer','singer','author','speaker'].includes(options.slots?.work?.facet) }) : null)
        : classifyWorkAttribution(q);
    if (work) {
        add('explanation', work.wantsCredit
            ? 'Identify the work from the supplied clues and verify the requested credit for that exact work.'
            : 'Identify the work from the supplied clues and verify the connection between the clues and its title.');
        return requirements;
    }

    const isDirectWhoIdentity = !isRole && !isEntityLookup && !count
        && /^who\s+(?:is|was)\s+(?!the\s|a\s|an\s)[^\s?!]+(?:\s+[^\s?!]+){0,3}\s*[?.,!]*$/i.test(focusQ);
    const hasExplicitPersonContext = Array.isArray(_context) && _context.some(c => c?.entityKind === 'person' || c?.type === 'person');
    const isBroadPersonPrompt = hasLlmPersonBioScope
        || isDirectWhoIdentity
        || /^(?:tell\s+me\s+(?:all\s+)?about|biography\s+of|bio\s+of|profile\s+of|who\s+(?:is|was))\s+/i.test(focusQ)
        || (PERSON_ROLE_PROFESSION_RE.test(focusQ) && !/^(?:who|what|when|where|why|how|which|is|are|was|were|did|does|do)\b/i.test(focusQ))
        || (hasExplicitPersonContext && !hasNarrowPersonQuestion);
    const isNamedPersonSubject = !isRole && !isEntityLookup && !count && comparison.entities.length === 0 && !hasNarrowPersonQuestion && (
        hasLlmPersonSignal
        || hasExplicitPersonContext
        || (isBroadPersonPrompt && (PERSON_ROLE_PROFESSION_RE.test(q) || /^(?:dr|prof|mr|mrs|ms|sir|lord)\.?\s+[A-Za-z]/i.test(q) || isDirectWhoIdentity))
    );
    const hasExtractedPersonLabel = hasLlmPersonBioScope || Boolean(matchingPersonEntity?.name) || hasExplicitPersonContext || isDirectWhoIdentity || /^(?:tell\s+me\s+(?:all\s+)?about|biography\s+of|bio\s+of|profile\s+of)\s+/i.test(focusQ) || (PERSON_ROLE_PROFESSION_RE.test(focusQ) && !/^(?:who|what|when|where|why|how|which|is|are|was|were|did|does|do)\b/i.test(focusQ));
    const isLocationQualifierOnly = (entity, queryText, queryTerms) => {
        if (String(entity?.type || '').toLowerCase() !== 'place') return false;
        const name = String(entity?.name || '').trim();
        if (!name) return false;
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const usedInLocationPhrase = new RegExp(`\\b(?:in|at|from|across|within|for|on)\\s+${escaped}\\b`, 'i').test(queryText);
        if (!usedInLocationPhrase) return false;
        const placeTerms = new Set(researchTerms(name));
        const nonPlaceSubjectTerms = queryTerms.filter(t => !placeTerms.has(t) && !CONVERSATIONAL_FRAMING_TERMS.has(t));
        return nonPlaceSubjectTerms.length > 0;
    };
    const qTermsForEntity = researchTerms(normalizeQueryCompoundSplits(q));
    const generalEntityCandidates = !isNamedPersonSubject && !isRole && !isEntityLookup && !count && comparison.entities.length === 0
        ? routedEntities.filter(e => e?.name && e.type !== 'person'
            && (researchTerms(e.name).some(t => qTermsForEntity.includes(t))
                || (options.llmRouted === true && ['company', 'organization', 'product', 'event', 'work', 'team', 'brand'].includes(String(e.type || '').toLowerCase())))
            && !isLocationQualifierOnly(e, q, qTermsForEntity))
        : [];
    const matchingGeneralEntity = generalEntityCandidates.find(e => e.type !== 'place') || generalEntityCandidates[0] || null;

    if (comparison.entities.length >= 2) {
        for (const entity of comparison.entities) {
            for (const attribute of comparison.attributes.length ? comparison.attributes : ['relevant characteristics']) {
                add(/\bdate/.test(attribute) ? 'date' : 'comparison', `${attribute} of ${entity}`, { entities: [entity], attribute, searchQuery: `${entity} ${/\bdate/.test(attribute) ? `${comparison.attributes.filter(a => !/\bdate/.test(a)).join(' ')} estimate ` : ''}${attribute}` });
            }
        }
    } else if (routedPersons.length >= 2 && options.answerScope !== 'person_bio') {
        // News/a question about resolved people together (a pairing,
        // collaboration or joint project): one requirement about
        // their joint development, never an identity lookup for a
        // role word and never separate biographies.
        const names = routedPersons.map(e => e.name);
        add('explanation', `Direct factual answer about ${names.join(' and ')} together addressing: ${q}. Establish the newest reported development involving them jointly (their relationship, pairing or joint project as asked), with dates and project details where reported. Reject namesakes that only share an abbreviation or word with either person.`, {
            entities: names,
            searchQuery: q
        });
    } else if (isNamedPersonSubject && hasExtractedPersonLabel) {
        const cleanFocusLabel = focusQ.replace(/^(?:who\s+(?:is|was)|tell\s+me\s+(?:all\s+)?about|biography\s+of|bio\s+of|profile\s+of)\s+/i, '').replace(/[?!.,;:]+$/g, '').trim();
        const subjectLabel = matchingPersonEntity?.name || cleanFocusLabel || researchTerms(focusQ).slice(0, 4).join(' ') || q;
        const subjectTerms = researchTerms(subjectLabel).slice(0, 5).join(' ') || q;
        add('explanation', `Core identity, brief background introducing ${subjectLabel}, who they are, their personal life and origins (where documented), and significance`, options.compactMultiQuestion !== true && subjectTerms ? { searchQuery: `${subjectTerms} personal life biography works` } : {});
        if (options.compactMultiQuestion !== true || hasLlmPersonSignal) {
            add('explanation', hasLlmPersonSignal && q.toLowerCase() !== subjectLabel.toLowerCase()
                ? `Specific role, involvement, notable works, personal works, and career details for ${subjectLabel} addressing: ${q}`
                : `Notable works, personal works, creative or professional milestones, contributions, and achievements of ${subjectLabel}`, {
                searchQuery: q
            });
        }
        add('explanation', `Awards, recognition, vital status (whether living or passed away/deceased, with date if reported), latest news, current status, ongoing projects, and any reported recent controversies or disputes if documented for ${subjectLabel}`, {
            searchQuery: `${subjectTerms} latest news recent updates ongoing controversies`,
            optionalUnlessAsked: !/\b(?:award|awards|prize|honor|honour|recognition|alive|dead|deceased|died|vital\s+status|controvers)\b/i.test(q)
        });
        const specificDate = !/\bwho\s+(?:is|was)\b/i.test(focusQ)
            && /\bwhen\b|\b(?:what|which)\s+(?:is\s+the\s+)?(?:date|year)|\b(?:release|birth|publication|election|founding|launch|start|end|next|upcoming)?\s*dates?\b/i.test(focusQ);
        if (specificDate) add('date', `Establish the requested date or timing for ${q}`);
    } else if (matchingGeneralEntity && options.answerScope !== 'narrow_fact') {
        const entityLabel = matchingGeneralEntity.name;
        const entityType = matchingGeneralEntity.type || 'subject';
        const entityTerms = researchTerms(entityLabel).slice(0, 5).join(' ') || q;
        const currentYear = new Date().getUTCFullYear();
        const yearMatches = [...`${q} ${entityLabel}`.matchAll(/\b(1[0-9]{3}|20[0-9]{2})\b/g)].map(m => Number(m[1]));
        const hasOnlyPastYear = yearMatches.length > 0 && Math.max(...yearMatches) < currentYear - 1;
        const hasRecencyCue = /\b(?:current(?:ly)?|latest|recent(?:ly)?|today|nowadays|present[\s-]day|still|ongoing|updates?|status|as\s+of|anniversary|trial|verdict|extradition|new\s+developments?|this\s+(?:week|month|year))\b/i.test(focusQ);
        const isPurelyHistoricalEvent = (entityType === 'event' || hasOnlyPastYear) && (hasOnlyPastYear || /\b(?:ancient|medieval|century|world\s+war|cold\s+war|civil\s+war|historical|history\s+of|massacre|assassination|revolution|treaty|battle|siege|partition|earthquake|disaster)\b/i.test(`${q} ${entityLabel}`)) && !hasRecencyCue && entityType !== 'company' && entityType !== 'organization';
        const statusGuidance = isPurelyHistoricalEvent
            ? `Detailed timeline, causes, key figures or participants, major targets or milestones, impact, casualties or outcomes, and investigation, legal consequences, or historical aftermath of ${entityLabel}`
            : entityType === 'company' || entityType === 'organization'
                ? `Current corporate, funding, and market status of ${entityLabel}: whether it has raised funding (total funds raised, funding rounds, lead investors, and valuation if reported) or is bootstrapped, whether it is private or publicly traded, whether it has gone public recently (IPO date, exchange, and how much was raised or valuation if reported), any acquisition or shutdown, and latest news, ongoing developments, or reported controversies`
                : `Current real-world status and lifecycle state of ${entityLabel}: whether it is active, available, released, upcoming, ongoing, discontinued, or changed, major recent figures/milestones (such as valuation, pricing, version, or outcome), and latest verified news or updates`;
        add('explanation', `Core identity and overview introducing ${entityLabel} (${entityType}), what it is, its background or purpose, and direct details addressing: ${q}`, {
            searchQuery: q
        });
        add('explanation', statusGuidance, {
            searchQuery: isPurelyHistoricalEvent
                ? `${entityTerms} timeline causes impact aftermath investigation`
                : (entityType === 'company' || entityType === 'organization')
                    ? `${entityTerms} current status latest news updates funding raised valuation IPO`
                    : `${entityTerms} current status latest news updates`
        });
        const specificDate = /\bwhen\b|\b(?:what|which)\s+(?:is\s+the\s+)?(?:date|year)|\b(?:release|birth|publication|election|founding|launch|start|end|ipo|next|upcoming)?\s*dates?\b/i.test(focusQ);
        const specificValue = /\bhow (?:many|much|old|long|far|fast|large|big|tall|deep|wide)\b|\b(?:price|cost|population|rate|score|temperature|gdp|net\s*worth|valuation|revenue|market\s*cap|funding|raised|invest(?:ed|ment)|series\s+[a-f]\d*|ipo)\b/i.test(focusQ);
        if (specificDate) add('date', `Establish the requested date or timing for ${q}`);
        if (specificValue) add('value', `Establish the requested amount, valuation, or numerical figure for ${q}`);
    } else {
        const plannerRequestsOverview = options.answerScope === 'overview' || options.answerScope === 'person_bio';
        const explicitNamesAsk = !plannerRequestsOverview && !isDirectWhoIdentity
            && /\b(?:who|name(?:s)?|which (?:people|persons?|individuals?|countries|nations|animals?|teams?|cities|companies|brands?))\b/i.test(focusQ);
        const names = (explicitNamesAsk
            || isRole
            || isEntityLookup
            || (count && !/^(?:reasons|ways|steps)$/i.test(count[2])))
            && !(isExplanationIntent && !count && !isRole && !isEntityLookup && /\b(?:future|upcoming|plans?|activities|projects?|careers?|tell\s+me|what\s+(?:does|did|will))\b/i.test(focusQ));
        const date = /\bwhen\b|\b(?:what|which)\s+(?:is\s+the\s+)?(?:date|year)|\b(?:release|birth|publication|election|founding|launch|start|end)?\s*dates?\b/i.test(focusQ);
        const value = !isExplanationIntent && (/\bhow (?:many|much|old|long|far|fast|large|big|tall|deep|wide)\b/i.test(focusQ)
            || /\b(?:what(?:'s| is)?|current|latest)?\s*(?:the\s+)?(?:price|cost|population|rate|scores?|temperature|weather|forecast|aqi|air\s+quality|humidity|wind|exchange\s+rates?|currency|forex|gdp|net\s*worth|height|weight|depth|distance|revenue|market\s*cap|valuation|inflation)\b/i.test(focusQ)
            || /\b(?:what(?:'s| is)?|current|latest)\s+(?:the\s+)?value\b/i.test(focusQ));
        if (names) {
            const description = isRole
                ? `Identify the specific ${/person|people|individual/.test(entityKind) ? 'individuals' : entityKind} satisfying the stated role or condition; verify the official office holder`
                : isEntityLookup
                    ? `Identify the specific ${entityKind} requested for ${q}`
                    : `Identify the specific ${/person|people|individual/.test(entityKind) ? 'individuals' : entityKind} satisfying the stated condition${count ? ' and verify the alleged count' : ''}`;
            add('names', description, { entityKind, expectedCount, countIsClaim: Boolean(count), exclusiveCount: Boolean(count && /\b(?:only|exactly|just)\s+(?:\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/i.test(q)) });
        }
        if (date) add('date', `Establish the requested date or year for ${q}`, { expectedCount: names && /\bdates\b/i.test(q) ? expectedCount : undefined });
        if (value) add('value', `Establish the requested numerical value for ${q}`);
        if (!requirements.length) {
            if (/\bhacker\s*news\b/i.test(q) && /\b(?:top|front\s*page|best|today'?s|trending|latest|#\s*1)\b/i.test(q)) {
                add('explanation', `Identify the current #1 top story on Hacker News with its title, link/domain, points, and comments: ${q}`, { searchQuery: q });
            } else if (options.answerScope === 'narrow_fact' || hasNarrowPersonQuestion) {
                add('explanation', `Direct factual answer to: ${q}`, {
                    expectedCount: /^(?:reasons|ways|steps)$/i.test(count?.[2] || '') ? expectedCount : undefined,
                    searchQuery: q
                });
            } else {
                const subjectTerms = researchTerms(focusQ).slice(0, 5).join(' ') || q;
                add('explanation', `Comprehensive overview explaining ${q}: background, key details, current real-world status or lifecycle state (e.g. living or deceased for people, private vs publicly traded/IPO amount for companies, active/released/discontinued state and key figures for any subject), impact, and latest developments`, {
                    expectedCount: /^(?:reasons|ways|steps)$/i.test(count?.[2] || '') ? expectedCount : undefined,
                    searchQuery: `${subjectTerms} current status latest updates`
                });
            }
        }
    }
    const hasUniversalScopeClaim = /\b(?:worldwide|every\s+country|all\s+countries|everywhere|anywhere|without\s+exception)\b/i.test(q)
        || (/\b(?:in|on|around)\s+the\s+world\b/i.test(q) && /\b(?:can|may|allow\w*|permit\w*|exempt\w*|without)\b/i.test(q));
    if (hasUniversalScopeClaim) {
        const subjectTerms = researchTerms(q).slice(0, 6).join(' ') || q;
        add('qualification', 'Whether unrestricted scope is limited by restrictions, permission, or requirements', {
            searchQuery: `${subjectTerms} restrictions exceptions conditions`
        });
    }
    return requirements;
}

const DATE_ACTIONS = [
    ['launch', 'launch(?:ed|es|ing)?'], ['splashdown', 'splash[ -]?down|splash(?:ed|es|ing)?\\s+down'],
    ['landing', 'land(?:ed|s|ing)?'], ['start', 'start(?:ed|s|ing)?|beg(?:an|in|ins|un)'],
    ['end', 'end(?:ed|s|ing)?|finish(?:ed|es|ing)?|conclud(?:ed|e|es)'],
    ['opening', 'open(?:ed|s|ing)?'], ['closure', 'clos(?:ed|e|es|ing)'],
    ['joining', 'join(?:ed|s|ing)?'], ['departure', 'leave|left|depart(?:ed|s|ure)?']
];

function explicitFactRequirements(query, options = {}) {
    const original = String(options.originalQuery || query).replace(/https?:\/\/\S+/gi, ' ');
    const q = String(query);
    const text = original + ' ' + q;
    const make = (type, label, description, extra = {}) => ({ type, label, description, query: q, searchQuery: q, requiredExplicit: true, ...extra });
    const requestsRelease = /\breleases?\b/i.test(text);
    const asksVersion = /\b(?:exact|latest|newest|current|stable|lts|what(?: is| was)?|which|give(?: me)?|the)\s+(?:[\w.-]+\s+){0,4}version\b/i.test(text)
        || /\b(?:latest|newest|current)\s+(?:stable|lts|software|runtime|package)\b[^?\n]{0,70}\brelease\b/i.test(text);
    if (requestsRelease && asksVersion && !isComparison(q)) {
        const facts = [make('version', 'Version', 'Establish the exact software version identifier for the requested release, not merely its release date.')];
        if (/\b(?:date|when|published|publication)\b/i.test(text)) facts.push(make('date', 'Release date', 'Establish the complete calendar date of the same release.'));
        if (/\b(?:release type|release channel|release status|type of release)\b/i.test(text)) facts.push(make('release_type', 'Release type', 'Establish the explicitly documented release type or channel.'));
        if (/\b(?:distinguish|differentiate)\b[^?\n]{0,100}\bfrom\b/i.test(text)) facts.push(make('explanation', 'Distinction', 'Explain the requested distinction from the other version or release line with evidence.'));
        return facts.map((fact, index) => ({ ...fact, id: 'r' + (index + 1) }));
    }
    // Distinct actions in one date question need separate slots even when
    // the router classifies the turn as one narrow date lookup.
    for (const sentence of original.split(/(?<=[?!;])\s+|[\n]+/u)) {
        if (!/\bwhen\b|\bdates?\b/i.test(sentence) || !/\band\b/i.test(sentence)) continue;
        const clauses = sentence.split(/\band\b/i);
        const actions = clauses.map(clause => DATE_ACTIONS.find(([, pattern]) => new RegExp('\\b(?:' + pattern + ')\\b', 'i').test(clause))).filter(Boolean);
        if (actions.length === 2 && actions[0][0] !== actions[1][0]) return actions.map(([action, pattern], index) => ({
            ...make('date', action[0].toUpperCase() + action.slice(1) + ' date', 'Establish the exact calendar date of the ' + action + ' of the requested subject. Quote a passage connecting that action to its date.', { eventAction: action, eventPattern: pattern }), id: 'r' + (index + 1)
        }));
    }
    return [];
}

function dateBindsToEvent(value, quote, requirement) {
    if (!requirement.eventAction) return true;
    const target = normalizeDateSpelling(value);
    for (const sentence of String(quote).split(/(?<=[.!?])\s+/u)) {
        const dates = [...sentence.matchAll(new RegExp(FULL_CALENDAR_DATE, 'giu'))];
        const actions = DATE_ACTIONS.flatMap(([action, pattern]) => [...sentence.matchAll(new RegExp('\\b(?:' + pattern + ')\\b','gi'))].map(match => ({ action, index: match.index, length: match[0].length })));
        for (const date of dates) {
            if (normalizeDateSpelling(date[0]) !== target) continue;
            const gap = action => Math.min(Math.abs(date.index - (action.index + action.length)), Math.abs(action.index - (date.index + date[0].length)));
            const nearest = actions.sort((a,b) => gap(a) - gap(b))[0];
            if (nearest?.action === requirement.eventAction && gap(nearest) <= 120) return true;
        }
    }
    return false;
}


// Exact event dates can be read from an explicitly requested, fetched page
// without a generation model. Only direct action/date labels or completed
// actions qualify. Conflicting dates, prospective language, and snippets do not.
export function extractExplicitEventDates(requirements, sources, now = Date.now()) {
    if (!requirements.length || !requirements.every(req => req.requiredExplicit && req.type === 'date' && req.eventPattern && requestedDatePrecision(req.query) === 'day' && /\bwhen did\b|\bdates?\b/i.test(req.query))) return null;
    const facts = [];
    const uncertain = /\b(?:scheduled|planned|expected|anticipated|targeted|tentative|proposed|postponed|delayed|rescheduled|will|would|could|not yet|set to|aims? to)\b/i;
    for (const requirement of requirements) {
        const candidates = new Map();
        for (const source of sources.filter(source => source.pageFetched && source.fullArticleText)) {
            const raw = String(source.fullArticleText).slice(0, 30000);
            const text = raw.replace(/\s+/g, ' ').trim();
            const directLabel = new RegExp('\\b(?:' + requirement.eventPattern + ')\\b\\s*(?:on\\s+|:\\s*)?(' + FULL_CALENDAR_DATE + ')', 'giu');
            const quotes = [...text.matchAll(directLabel)].map(match => ({ quote: match[0], value: match[1], prior: text.slice(Math.max(0, match.index - 64), match.index) }));
            for (const sentence of raw.split(/(?<=[.!?])\s+(?=[A-Z])|\n{2,}/u)) {
                const quote = cleanText(sentence);
                if (quote.length < 15 || quote.length > 420 || !/\b(?:launched|splashed|landed|occurred|took place|started|began|ended|finished|opened|closed|joined|departed)\b/i.test(quote)) continue;
                for (const match of quote.matchAll(new RegExp(FULL_CALENDAR_DATE, 'giu'))) quotes.push({ quote, value: match[0], prior: '' });
            }
            for (const { quote, value, prior } of quotes) {
                if (uncertain.test(quote) || uncertain.test(prior.split(/[.;!?]/u).at(-1) || '') || !dateBindsToEvent(value, quote, requirement)) continue;
                if (/^\d{1,2}[/-]/u.test(value)) continue; // Ambiguous numeric dates.
                const timestamp = Date.parse(value.replace(/(\d)(?:st|nd|rd|th)\b/giu, '$1'));
                if (!Number.isFinite(timestamp) || timestamp > now) continue;
                if (!sourceQuote(source, quote) || !valueFitsRequirement(value, quote, requirement, source)) continue;
                const key = new Date(timestamp).toISOString().slice(0, 10);
                if (!candidates.has(key)) candidates.set(key, { requirementId: requirement.id, sourceId: source.id, quote, value });
            }
        }
        if (candidates.size !== 1) return null;
        facts.push([...candidates.values()][0]);
    }
    const result = validateResearchAnswer({ facts }, requirements, sources);
    return result.verified ? result : null;
}

/** Requirements describe the user's requested facts, independently of retrieved headlines. */
export function buildResearchRequirements(query, _context = [], options = {}) {
    const officeholder = options.officeholder || parseCurrentOfficeholderQuery(query);
    if (officeholder?.jurisdiction) {
        const { role, jurisdiction } = officeholder;
        return [{ id: 'r1', type: 'names', entityKind: 'person', query, officeholder,
            searchQuery: `${jurisdiction} ${role} current official profile`,
            description: `Verify the name of the current ${role} of ${jurisdiction}. Quote evidence that identifies the present holder in the stated jurisdiction.` }];
    }
    const explicit = explicitFactRequirements(query, options);
    if (explicit.length) return explicit;
    if (options.narrowDate) {
        const precision = requestedDatePrecision(query);
        return [{ id: 'r1', type: 'date', query, searchQuery: `${query} exact event date`,
            description: `Establish the ${precision === 'day' ? 'complete calendar date (day, month and year)' : precision} of the exact event requested. Use a passage explicitly connecting that date to the requested subject and action.` }];
    }
    if (options.personCareer?.name) {
        const { name } = options.personCareer;
        return [{ id: 'r1', type: 'explanation', query, careerPerson: name,
            searchQuery: `${query} biography previous roles and work`,
            description: `Establish ${name}’s earlier work or positions within the requested time frame.` }];
    }
    if (options.historicalAttribution) {
        return [
            { id: 'r1', type: 'attribution', attribute: 'Reported association', query, searchQuery: `${query} historical accounts`,
                description: 'Identify the person linked to the event in published accounts and quote how the link is described' },
            { id: 'r2', type: 'attribution', attribute: 'What the records support', query, searchQuery: `${query} archives contemporary records historians`,
                description: 'Find an archival, firsthand, or scholarly account discussing what is known, disputed, or unsupported about the claimed role' }
        ];
    }
    const subQuestions = splitResearchQuestions(query);
    if (subQuestions.length >= 2) {
        const combined = [];
        for (const subQ of subQuestions) {
            const subReqs = buildSingleQuestionRequirements(subQ, _context, {
                ...options,
                answerScope: undefined,
                compactMultiQuestion: true
            });
            for (const req of subReqs) {
                combined.push({
                    ...req,
                    id: `r${combined.length + 1}`,
                    searchQuery: req.searchQuery || subQ
                });
                if (combined.length >= 6) break;
            }
            if (combined.length >= 6) break;
        }
        if (combined.length) return combined;
    }
    return buildSingleQuestionRequirements(query, _context, options);
}

function sourceQuote(source, quote) {
    if (typeof quote !== 'string') return '';
    const value = cleanText(quote);
    if (value.length < 8 || value.length > 4000) return '';
    const text = cleanText(evidenceText(source));
    if (!text) return '';
    const normValue = normalizedText(value);
    const normText = normalizedText(text);
    const normTitle = normalizedText(source.title || '');
    if (normValue === normTitle) return '';
    // Headlines and title echoes are discovery clues, not evidence of an answer.
    if (text.length <= cleanText(source.title).length + 12 && normText.includes(normTitle)) return '';
    if (normText.includes(normValue)) return value;
    const stripMd = s => normalizedText(String(s || '').replace(/\|/g, ' ').replace(/(\*{1,3}|_{1,3}|`)/g, '')).replace(/\u00a0/g, ' ').replace(/\s*([,.;:!?])\s*/g, '$1 ').replace(/\s+/g, ' ').trim();
    if (stripMd(text).includes(stripMd(value))) return value;
    return '';
}

const CONNECTIVE_GLUE = new Set('during while where into onto upon after before about over under around between since within across along through following including until also both such each more most other its their this that these those using via per'.split(' '));

function valueFitsExplanationEvidence(val, quote, source = {}) {
    const quoteNorm = normalizedText(quote);
    if (quoteNorm.includes(normalizedText(val))) return true;
    const quoteAndTitle = `${source.title || ''} ${quote}`;
    const stripNumCommas = text => cleanText(text).replace(/(\d),(\d)/g, '$1$2');
    const quoteTerms = new Set(researchTerms(stripNumCommas(quoteAndTitle)));
    const valTerms = researchTerms(stripNumCommas(val)).filter(t => !CONNECTIVE_GLUE.has(t));
    if (!valTerms.length || valTerms.some(t => !hasTokenOrStem(quoteTerms, t))) return false;
    const normNums = text => stripNumCommas(text).match(/\d+/g) || [];
    const sourceNums = new Set(normNums(quoteAndTitle));
    const valNums = normNums(val);
    if (valNums.some(n => !sourceNums.has(n))) return false;
    return true;
}

function valueFitsRequirement(value, quote, requirement, source = {}) {
    const val = cleanText(value);
    const quoteContiguous = normalizedText(quote).includes(normalizedText(val));
    const isNonNumericComparison = requirement.type === 'comparison'
        && !/\b(?:population|area|price|cost|speed|latency|GDP|life expectancy|literacy|tax|fees)\b/i.test(requirement.attribute || '');
    const quoteSupported = quoteContiguous
        || ((requirement.type === 'explanation' || isNonNumericComparison) && valueFitsExplanationEvidence(val, quote, source));
    if (!val || val.length > 1800 || !quoteSupported) return false;
    if (normalizedText(val) === normalizedText(requirement.query) || !/[\p{L}\p{N}]/u.test(val)) return false;
    if (requirement.lyricist && !lyricistEvidence(requirement.query, [{ value: val, quote, sourceId: source.id }], [source])) return false;
    const relevanceTarget = requirement.type === 'qualification'
        ? `${requirement.query} ${requirement.description}`
        : (requirement.type === 'comparison' && requirement.entities?.length
            ? `${requirement.entities.join(' ')} ${requirement.attribute || requirement.description || ''}`.trim()
            : requirement.query);
    const relevanceOpts = requirement.entities?.length ? { entities: requirement.entities.map(name => ({ name })) } : undefined;
    const quoteAndTitleWords = new Set((normalizeResearchAliases(`${source.title || ''} ${quote}`).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []));
    const quoteHasTargetTerm = researchTerms(normalizeQueryCompoundSplits(relevanceTarget)).some(t => hasTokenOrStem(quoteAndTitleWords, t));
    const quoteRelevant = assessSourceRelevance(relevanceTarget, { title: source.title, snippet: quote, url: source.url, domain: source.domain }, relevanceOpts).relevant
        || (requirement.type === 'qualification' && quoteHasTargetTerm);
    const fullSourceRelevant = assessSourceRelevance(relevanceTarget, source, relevanceOpts).relevant || assessSourceRelevance(requirement.query, source, relevanceOpts).relevant;
    if (!quoteRelevant && !((requirement.type === 'explanation' || requirement.type === 'comparison') && fullSourceRelevant && quoteHasTargetTerm)) return false;
    if (requirement.entities?.length) {
        const entityHay = normalizedText(normalizeResearchAliases(`${source.title || ''} ${quote}`));
        const checkEntity = entity => entityHay.includes(normalizedText(normalizeResearchAliases(entity)));
        const matchesEntities = requirement.entities.length >= 2 && (requirement.type === 'comparison' || requirement.type === 'explanation' || requirement.type === 'names')
            ? requirement.entities.some(checkEntity)
            : requirement.entities.every(checkEntity);
        if (!matchesEntities) return false;
    }
    if (requirement.careerPerson) {
        const subject = normalizedText(requirement.careerPerson);
        if (!normalizedText(`${source.title || ''} ${evidenceText(source)}`).includes(subject)) return false;
    }
    if (requirement.officeholder && !supportsCurrentOfficeholder(val, quote, source, requirement.officeholder)) return false;
    if (requirement.type === 'attribution') {
        // Keep the full cited statement so a qualification cannot be stripped from the value.
        if (val.length < 45 || normalizedText(val) !== normalizedText(quote)) return false;
    } else if (requirement.type === 'names') {
        // Entity values are explicitly extracted spans, never counts of capitalized phrases.
        if (val.length > 120 || val.split(SPACE).length > 16 || /[?!:;]/.test(val)) return false;
        if (/^(?:the\s+)?(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:people|persons?|individuals?|countries|names)\b/i.test(val)) return false;
        if (/person|people|individual/.test(requirement.entityKind || '') && /\b(?:passport|travel|control|kingdom|family|requirements?|exemptions?|countries|government|people|persons?|individuals?)\b/i.test(val)) return false;
        if (/^(?:the\s+)?(?:monarch|emperor|empress|king|queen|president|vice\s+president|vp|pope|prince|leader|chief\s+minister|prime\s+minister|[cp]m|c[efot]o|governor|mayor|chancellor|premier|minister|director|head\s+of\s+state|founder|author|actor|actress|inventor|coach|captain)$/i.test(val)) return false;
        const terms = researchTerms(requirement.query).filter(t => !/^\d+$/.test(t) && !/^(?:world|countries|country|individuals|persons|person|only|claim|claimed)$/.test(t));
        const words = new Set(researchTerms(`${source.title || ''} ${quote}`));
        if (terms.length && !terms.some(t => words.has(t))) return false;
    } else if (requirement.type === 'date') {
        const precision = requestedDatePrecision(requirement.query);
        const pattern = precision === 'year' ? DATE_YEAR : precision === 'month' ? `\\b${DATE_MONTH}\\b` : FULL_CALENDAR_DATE;
        if (!new RegExp(pattern, 'iu').test(val) || !dateBindsToEvent(val, quote, requirement)) return false;
    } else if (requirement.type === 'version') {
        if (!/\bv?\d+\.\d+(?:\.\d+)*(?:[-+][\w.-]+)?\b/i.test(val)) return false;
    } else if (requirement.type === 'release_type') {
        if (!/\b(?:security|stable|lts|long.term support|maintenance|alpha|beta|release candidate|pre.release|current|patch|major|minor)\b/i.test(val)) return false;
    } else if (requirement.type === 'value') {
        if (!/\d|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|hundred|thousand|million|billion|trillion)\b/i.test(val)) return false;
    } else if (requirement.type === 'qualification') {
        if (!/\b(?:not|only|require|requires|required|subject|arrangements?|permission|restricted|restrictions?|exempt|exemption|exceptions?|except|limits?|limited|condition|conditions|unless|however|every|all|any)\b/i.test(val)) return false;
        const queryTerms = researchTerms(requirement.query).slice(0, 8);
        const words = new Set(researchTerms(`${source.title || ''} ${quote} ${val}`));
        if (queryTerms.length && !queryTerms.some(t => words.has(t))) return false;
    } else if (requirement.type === 'comparison' && /\b(?:population|area|price|cost|speed|latency|GDP|life expectancy|literacy|tax|fees)\b/i.test(requirement.attribute || '')) {
        if (!/\d|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|hundred|thousand|million|billion|trillion)\b/i.test(val)) return false;
    } else {
        if (val.length < 12 || !/[\p{L}]/u.test(val)) return false;
        const terms = researchTerms(normalizeQueryCompoundSplits(requirement.entities?.join(' ') || requirement.query));
        const words = new Set(normalizeResearchAliases(`${source.title || ''} ${quote} ${val}`).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
        if (terms.length && !terms.some(term => hasTokenOrStem(words, term))) return false;
        if (/^(?:what|who|which|how|why|when|where)\b/i.test(val)) return false;
        if (requirement.type === 'explanation' && /^(?:what (?:is|are)|explain|how .+ works?\b)/i.test(requirement.query) && protectedEntities(requirement.query).length && !/\b(?:is|are|means|refers?|allows?|enables?|renders?|runs?|executes?|functions?|uses?|supports?|processes?|represents?|makes?|can|designed|built|has|have|contains?|provides?|helps?|involves?|operates?|requires?|consists?)\b/i.test(val)) return false;
    }
    return true;
}

function countContradiction(premise, requirements, sources) {
    if (premise?.status !== 'contradicted') return null;
    const source = sources.find(s => s.id != null && premise.sourceId != null && String(s.id) === String(premise.sourceId));
    const quote = source && sourceQuote(source, premise.quote);
    if (!quote) return null;
    const counted = requirements.find(r => r.countIsClaim && r.expectedCount);
    if (!counted || !assessSourceRelevance(counted.query, { title: quote }).relevant) return null;
    const counts = [...quote.matchAll(/\b(\d{1,2}|zero|no|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:(?:specific|living|extant|known|recogni[sz]ed|remaining|different|distinct|such|named|surviving|confirmed|eligible|current|present|total)\s+){0,3}(?:people|persons?|individuals?|countries|nations|animals?|species|items|names)\b/gi)].map(m => countValue(m[1]));
    const negates = new RegExp(`\\b(?:not|incorrect|false|myth|no evidence)\\b`, 'i').test(quote) && (quote.includes(String(counted.expectedCount)) || Object.entries(NUMBER_WORDS).some(([word, n]) => n === counted.expectedCount && new RegExp(`\\b${word}\\b`, 'i').test(quote)));
    if (!counts.some(n => n !== counted.expectedCount) && !negates) return null;
    return { requirementId: counted.id, sourceId: source.id, sourceUrl: source.url, quote, value: quote, id: 'premise-correction', premiseCorrection: true, correctedCount: counts.find(n => n !== counted.expectedCount) };
}

function missingQuery(requirement, proposed) {
    const q = cleanText(proposed).slice(0, 400);
    if (q && normalizedText(q) !== normalizedText(requirement.query) && matchesProtectedEntities(requirement.query, q) && researchTerms(requirement.query).some(term => researchTerms(q).includes(term))) return q;
    if (requirement.searchQuery) return cleanText(requirement.searchQuery).slice(0, 400);
    const topic = requirement.query.replace(/^[\s\d]*(?:one|two|three|four|five|six|seven|eight|nine|ten)?\s*(?:people|persons?|individuals?|countries|nations|animals?)?\s*/i, '').replace(/[?.!]$/g, '');
    return `${topic} ${requirement.type === 'names' ? `specific ${requirement.entityKind} names identified` : requirement.type === 'date' ? 'exact event date' : requirement.type === 'value' ? 'measured value official data' : 'explanation evidence'}`.slice(0, 400);
}

function hasExclusiveCountSupport(requirement, facts) {
    if (!requirement.exclusiveCount) return true;
    const count = requirement.expectedCount;
    const words = [String(count), ...Object.entries(NUMBER_WORDS).filter(([, n]) => n === count).map(([word]) => word)].join('|');
    const explicit = new RegExp(`\\b(?:only|exactly|just|total(?: of)?)\\s+(?:${words})\\b`, 'i');
    return facts.some(f => explicit.test(f.quote));
}

function publicGapDetail(requirement, countOnly) {
    if (countOnly) return 'whether the list is exhaustive';
    if (requirement.officeholder) return 'the current officeholder';
    if (requirement.careerPerson) return 'the earlier career details';
    if (requirement.lyricist) return 'the lyricist';
    if (requirement.label) return requirement.label.toLowerCase();
    if (requirement.type === 'date') return requestedDatePrecision(requirement.query) === 'day' ? 'the exact date' : `the requested ${requestedDatePrecision(requirement.query)}`;
    if (requirement.type === 'value') return 'the requested figure';
    if (requirement.type === 'names') return requirement.expectedCount > 1 ? `all ${requirement.expectedCount} requested names` : 'the requested identity';
    if (requirement.type === 'comparison') return 'the remaining points of comparison';
    if (requirement.type === 'attribution') return 'the historical attribution';
    if (requirement.type === 'qualification') return 'the applicable conditions or exceptions';
    const description = String(requirement.description || '');
    if (/^Current (?:real-world|corporate)|^Awards, recognition/iu.test(description)) return 'the current status and recent developments';
    if (/^Core identity|^Comprehensive overview/iu.test(description)) return 'the background details';
    if (/^Notable works|^Specific role/iu.test(description)) return 'the requested work or career details';
    if (/^Identify the work/iu.test(description)) return 'the work’s identity or attribution';
    return 'the remaining details';
}

// A generic gap names no missing detail the user asked for; it only
// says a broad requirement was not fully saturated. Publishing it as
// "did not confirm the remaining details" is a blanket disclaimer in
// narrow-note clothing, so public notes name specific gaps only.
export function isGenericResearchGap(gap) {
    const label = String(gap?.publicDetail || '').trim().toLowerCase().replace(/[.!?]+$/, '');
    return !label || [
        'the remaining details', 'remaining details',
        'the requested details', 'requested details',
        'the remaining information', 'remaining information',
        // Placeholder labels generated from a requirement type, not a
        // detail the user named. Publishing them ("did not confirm the
        // requested identity") reads as a blanket disclaimer even when
        // the answer itself identifies the subject from ample sources.
        'the requested identity', 'requested identity', 'identity', 'the identity',
        'the complete list', 'complete list',
        'the requested figure', 'requested figure',
        'the remaining points of comparison',
        'the historical attribution',
        'the applicable conditions or exceptions',
        'the current status and recent developments',
        'the background details', 'background details',
        'the requested work or career details',
        'the work’s identity or attribution', "the work's identity or attribution"
    ].includes(label);
}

export function specificResearchGaps(gaps = []) {
    return (Array.isArray(gaps) ? gaps : []).filter(gap => !isGenericResearchGap(gap));
}

export function formatPublicResearchGaps(gaps = [], question = '') {
    // A model-proposed sub-detail publishes only when it overlaps the
    // user's actual question. Requirement text is planner-expanded
    // (it invents facets), so relevance to the requirement alone let
    // unasked caveats publish ("opening dates of each cinema hall",
    // "ownership or management entities" under a venue list).
    const askedTerms = new Set(researchTerms(question).filter(t => t.length >= 4));
    const relevant = gap => {
        if (!question || gap.publicDetailSource !== 'proposed') return true;
        const detailTerms = researchTerms(gap.publicDetail).filter(t => t.length >= 4);
        return detailTerms.some(term => askedTerms.has(term)
            || [...askedTerms].some(asked => asked.length >= 5 && term.length >= 5
                && (asked.startsWith(term.slice(0, 5)) || term.startsWith(asked.slice(0, 5)))));
    };
    const labels = [...new Set(specificResearchGaps(gaps).filter(relevant).map(gap => gap.publicDetail))];
    return labels.join(', ');
}

// Model-written caveats are untrusted presentation input: the fluent
// summariser must never publish its own "Note: Live sources did not
// confirm ..." — only the validated specific-gap note appended by
// the application may appear, and only for a detail the user asked.
export function stripModelLiveSourceNotes(text = '') {
    return String(text || '')
        .replace(/\s*\*?Note:\s*Live sources did not confirm[^.\n]*\.?\*?/giu, '')
        .replace(/\s*\*?Still unverified:[^.\n]*\.?\*?/giu, '')
        .trim();
}

/**
 * Strips fact tags, lenticular brackets, and trailing citation numbers / bracket markers from bullet points.
 * Ensures that lines ending with e.g. "【f1】 .", "[1] .", "(1).", "1." have those citation markers removed
 * and trailing punctuation cleanly preserved.
 */
export function cleanBulletEndCitations(text, isItem = false) {
    if (!text || typeof text !== 'string') return '';
    return text.split('\n').map(line => {
        // Strip accidentally prefixed bullet markers from headings: "- ## Heading" -> "## Heading"
        line = line.replace(/^[\s\-*•+–—]+\s*(#{1,6}\s+)/, '$1');

        let cleaned = line
            .replace(/\s*【[^】]*】\s*([.,;!?]?)/g, '$1')
            .replace(/\s*\[f\d+(?:\s*,\s*f?\d+)*\]\s*([.,;!?]?)/g, '$1');

        const bulletMatch = cleaned.match(/^(\s*(?:[-*•+]|\d+\.)\s+)(.*)$/);
        if (bulletMatch) {
            const prefix = bulletMatch[1];
            let body = bulletMatch[2];
            body = body.replace(/^[\s\-*•+–—]+(?:\s+|$)/, '');
            body = body.replace(/(?:[\s\u00A0]*(?:【[^】]*】|\[f?\d+(?:\s*,\s*f?\d+)*\]|\([1-9]\d{0,1}\)))+[\s\u00A0]*([.,;!?]?)$/g, '$1');
            body = body.replace(/([.,;!?])\s*(?:【[^】]*】|\[f?\d+(?:\s*,\s*f?\d+)*\]|\([1-9]\d{0,1}\))\s*$/g, '$1');
            body = body.replace(/[\s\u00A0]+([.,;!?])/g, '$1').trimEnd();
            return isItem ? body : `${prefix}${body}`;
        }

        if (isItem) {
            cleaned = cleaned.replace(/^[\s\-*•+–—]+(?:\s+|$)/, '');
            cleaned = cleaned.replace(/(?:[\s\u00A0]*(?:【[^】]*】|\[f?\d+(?:\s*,\s*f?\d+)*\]|\([1-9]\d{0,1}\)))+[\s\u00A0]*([.,;!?]?)$/g, '$1');
            cleaned = cleaned.replace(/([.,;!?])\s*(?:【[^】]*】|\[f?\d+(?:\s*,\s*f?\d+)*\]|\([1-9]\d{0,1}\))\s*$/g, '$1');
            cleaned = cleaned.replace(/[\s\u00A0]+([.,;!?])/g, '$1').trimEnd();
        }

        return cleaned;
    }).join('\n');
}

/** Validate exact passages before exposing any model-produced answer as a factual result. */
function gapDetailRelevant(detail, requirement) {
    const detailTerms = researchTerms(detail).filter(t => t.length >= 4);
    if (!detailTerms.length) return false;
    const askedTerms = new Set([
        ...researchTerms(requirement?.query || ''),
        ...researchTerms(requirement?.label || ''),
        ...(requirement?.entities || []).flatMap(entity => researchTerms(entity))
    ]);
    // A model-proposed sub-detail is publishable only when it names
    // something the user/requirement actually asked about. Otherwise
    // it is an invented caveat (ownership/management under a venue
    // list, background under a narrow fact) and must stay internal.
    return detailTerms.some(term => askedTerms.has(term)
        || [...askedTerms].some(asked => asked.length >= 5 && term.length >= 5
            && (asked.startsWith(term.slice(0, 5)) || term.startsWith(asked.slice(0, 5)))));
}


export function validateResearchAnswer(data, requirements, sources) {
    const requested = Array.isArray(requirements) && requirements.length ? requirements : buildResearchRequirements('requested facts');
    const available = Array.isArray(sources) ? sources : [];
    const facts = [];
    const rejectedFacts = [];
    for (const [index, input] of (Array.isArray(data?.facts) ? data.facts : []).slice(0, 80).entries()) {
        const requirement = requested.find(r => r.id === input?.requirementId);
        const source = available.find(s => s.id != null && input?.sourceId != null && String(s.id) === String(input.sourceId));
        const quote = source && sourceQuote(source, input.quote);
        const rawValue = cleanText(input?.value);
        const value = requirement?.type === 'date' && quote ? recoverDateSpan(rawValue, quote, requirement) : rawValue;
        if (!requirement || !source || !quote || !valueFitsRequirement(value, quote, requirement, source)) { rejectedFacts.push({ id: input?.id || `f${index + 1}`, reason: !requirement ? 'unknown_requirement' : !source ? 'unknown_source' : !quote ? 'unsupported_quote' : 'unsupported_value' }); continue; }
        if (requirement.type === 'attribution' && facts.some(f => normalizedText(f.quote) === normalizedText(quote))) continue;
        const normVal = normalizedText(value);
        const isDuplicateName = requirement.type === 'names' && facts.some(f => {
            if (f.requirementId !== requirement.id) return false;
            const normExisting = normalizedText(f.value);
            if (normExisting === normVal) return true;
            const [shorter, longer] = normExisting.length <= normVal.length ? [normExisting, normVal] : [normVal, normExisting];
            return shorter.length >= 2 && new RegExp(`(?:^|[\\s,.])${regexLiteral(shorter)}(?:$|[\\s,.])`, 'u').test(longer);
        });
        if (facts.some(f => f.requirementId === requirement.id && normalizedText(f.value) === normVal) || isDuplicateName) continue;
        const rawHeadline = cleanText(input?.headline).replace(/[*_`#[\]]+/g, '').replace(/[:.!?]+$/, '').trim();
        let verifiedHeadline = '';
        if (rawHeadline && rawHeadline.length >= 6 && rawHeadline.length <= 80 && !/[\r\n]/.test(rawHeadline)) {
            const hWords = rawHeadline.split(/\s+/).filter(Boolean);
            const qNorm = normalizedText(quote);
            const hNums = rawHeadline.match(/\d+(?:[.,]\d+)*/g) || [];
            const qNums = new Set((quote.match(/\d+(?:[.,]\d+)*/g) || []).map(n => n.replace(/,/g, '')));
            const numsOk = hNums.every(n => qNums.has(n.replace(/,/g, '')));
            const hTerms = researchTerms(rawHeadline);
            const matchedTerms = hTerms.filter(t => qNorm.includes(t) || (t.length >= 6 && qNorm.includes(t.slice(0, 5)))).length;
            const overlapOk = hTerms.length >= 2 && matchedTerms >= Math.min(2, hTerms.length) && matchedTerms / hTerms.length >= 0.5;
            if (hWords.length >= 2 && hWords.length <= 12 && numsOk && overlapOk) {
                verifiedHeadline = rawHeadline;
            }
        }
        facts.push({ id: cleanText(input.id) || `f${index + 1}`, requirementId: requirement.id, value, sourceId: source.id, sourceUrl: source.url, quote, ...(requirement.label ? { label: requirement.label } : {}), ...(verifiedHeadline ? { headline: verifiedHeadline } : {}) });
    }
    const correction = countContradiction(data?.premise, requested, available);
    if (correction) facts.push(correction);
    for (const requirement of requested.filter(req => req.type === 'date' && !facts.some(fact => fact.requirementId === req.id))) {
        const recovered = corroborateDateFragment(requirement, Array.isArray(data?.facts) ? data.facts : [], available);
        if (recovered) facts.push(recovered);
    }
    for (const requirement of requested.filter(req => req.officeholder)) {
        const contenders = facts.filter(fact => fact.requirementId === requirement.id);
        if (contenders.length > 1) {
            for (const contender of contenders) {
                rejectedFacts.push({ id: contender.id, reason: 'conflicting_officeholder_evidence' });
                facts.splice(facts.indexOf(contender), 1);
            }
        }
    }
    const currentYear = new Date().getUTCFullYear();
    const recentYearRe = new RegExp(`\\b(?:${currentYear}|${currentYear - 1})\\b`);
    const hasRecentVerifiedNewsFact = facts.some(f => {
        if (recentYearRe.test(String(f?.value || ''))) return true;
        const src = available.find(s => s.id != null && String(s.id) === String(f?.sourceId));
        const ts = Date.parse(String(src?.publishedAt || src?.published || src?.date || ''));
        return Number.isFinite(ts) && (Date.now() - ts) <= 180 * 86_400_000;
    });
    const missing = requested.filter(requirement => {
        const matches = facts.filter(f => f.requirementId === requirement.id);
        if (requirement.type === 'date' && matches.length) return false;
        // A model-reported gap cannot override validated facts that
        // already satisfy this requirement. That mismatch produced
        // "did not confirm the requested identity" under answers that
        // had just identified the subject from qualifying sources.
        const satisfied = ['names', 'date', 'value'].includes(requirement.type) && matches.length >= Math.max(1, requirement.expectedCount || 1)
            && hasExclusiveCountSupport(requirement, matches);
        if (!satisfied && (Array.isArray(data?.gaps) ? data.gaps : []).some(g => g?.requirementId === requirement.id && cleanText(g.detail))) return true;
        if (requirement.optionalUnlessAsked === true && hasRecentVerifiedNewsFact && facts.length >= 2) return false;
        const corrected = matches.find(f => f.premiseCorrection);
        if (corrected) return corrected.correctedCount === undefined || matches.filter(f => !f.premiseCorrection).length < corrected.correctedCount;
        return matches.length < Math.max(1, requirement.expectedCount || 1) || !hasExclusiveCountSupport(requirement, matches);
    });
    const formatGapDetail = requirement => {
        const desc = String(requirement?.description || '').trim();
        const repairedRaw = cleanText(normalizeQueryCompoundSplits(requirement?.query || ''));
        const originalWords = repairedRaw.match(/[\p{L}\p{N}.+-]+/gu) || [];
        const topicWords = originalWords.filter(w => {
            const low = w.toLowerCase();
            return low.length > 2 && !STOP.has(low) && !CONVERSATIONAL_FRAMING_TERMS.has(low);
        });
        const topic = (topicWords.length ? topicWords : researchTerms(repairedRaw)).slice(0, 5).join(' ');
        if (/^Current (?:real-world|corporate(?:, funding,)? and market) status/i.test(desc)) {
            return topic ? `current status and recent developments for ${topic}` : 'current status and recent developments';
        }
        if (/^Core identity(?: and overview|, brief background)?/i.test(desc) || /^Comprehensive overview/i.test(desc)) {
            return topic ? `overview and background details for ${topic}` : 'overview and background details';
        }
        return desc;
    };
    // Gaps come from unsatisfied requirements, not an untrusted model success flag.
    const gaps = missing.map(requirement => {
        const proposed = (Array.isArray(data?.gaps) ? data.gaps : []).find(g => g?.requirementId === requirement.id);
        const countOnly = requirement.exclusiveCount && facts.filter(f => f.requirementId === requirement.id).length >= requirement.expectedCount && !hasExclusiveCountSupport(requirement, facts.filter(f => f.requirementId === requirement.id));
        const proposedDetail = cleanText(proposed?.detail).replace(/[.!?]+$/, '');
        let publicDetail = publicGapDetail(requirement, countOnly);
        let publicDetailSource = 'requirement';
        // Prefer a concise model-named gap over a type placeholder:
        // "the lyricist for Magale" is actionable, "the requested
        // identity" is a blanket disclaimer. Long/instruction-like
        // details stay internal.
        if (isGenericResearchGap({ publicDetail }) && gapDetailRelevant(proposedDetail, requirement) && proposedDetail.length >= 4 && proposedDetail.length <= 80
            && !/^(?:verify|identify|establish|find|determine|confirm)\b/i.test(proposedDetail)
            && !hasRawMarkup(proposedDetail) && !/[<>{}\[\]|]|:::/.test(proposedDetail)) {
            publicDetail = proposedDetail.charAt(0).toLowerCase() + proposedDetail.slice(1);
            publicDetailSource = 'proposed';
        }
        return { requirementId: requirement.id, publicDetailSource, detail: proposedDetail || (countOnly ? `Verify that only ${requirement.expectedCount} entities satisfy the condition; the identified examples do not establish exclusivity` : formatGapDetail(requirement)), publicDetail, explicit: Boolean(requirement.requiredExplicit || requirement.officeholder || requirement.careerPerson || ['names', 'date', 'value', 'comparison', 'attribution', 'qualification'].includes(requirement.type)), query: missingQuery(requirement, proposed?.query) };
    });
    // Publish only complete, validated spans. Free-form `answer` and segment prose
    // are drafts, not evidence: attaching a real citation cannot validate new claims.
    const lines = [];
    for (const fact of facts) {
        const requirement = requested.find(r => r.id === fact.requirementId);
        const label = requirement?.type === 'attribution' ? `**${requirement.attribute}**\n\n` :
            requirement?.entities?.length && requirement.attribute ? `${requirement.entities.join(', ')} (${requirement.attribute}): ` : '';
        const lineKey = `${label}${normalizedText(fact.value).replace(/[.,;:!?'"’_-]+/g, ' ').replace(/\s+/g, ' ').trim()}`;
        if (lines.some(line => line.key === lineKey)) continue;
        lines.push({ key: lineKey, value: normalizedText(fact.value), text: `${label}${literalEvidenceText(fact.value)} [${fact.sourceId}]` });
    }
    let content = '';
    content = lines.map(line => line.text).join('\n\n');
    const hasUnmetCountClaim = requested.some(r => r.countIsClaim && missing.some(m => m.id === r.id));
    const hasUnmetExplicitRequirement = missing.some(m => m.requiredExplicit || m.type === 'date' || m.type === 'value' || m.type === 'names' || m.type === 'comparison' || m.type === 'attribution' || m.type === 'qualification' || m.officeholder || m.careerPerson);
    if (gaps.length) {
        const details = formatPublicResearchGaps(gaps, requested[0]?.query || '');
        if (!content) {
            content = `I couldn't verify ${details || 'the requested information'} from the sources available.`;
        } else if (details && (hasUnmetCountClaim || hasUnmetExplicitRequirement || requested.length === 1)) {
            content = `${content}\n\nStill unverified: ${details}.`;
        }
    }
    const answerStatus = facts.length > 0
        ? (gaps.length ? 'partial' : 'complete')
        : 'unavailable';
    return { content, facts, claims: facts, gaps, missingRequirementIds: missing.map(r => r.id), nextQueries: [...new Set(gaps.map(g => g.query))].slice(0, 2), answerStatus, verified: answerStatus === 'complete', rejectedFacts, coverage: { sufficient: answerStatus === 'complete', gaps: gaps.map(g => g.publicDetail), usefulCount: new Set(facts.map(f => f.sourceId)).size, satisfiedRequirementIds: requested.filter(r => !missing.includes(r)).map(r => r.id), missingRequirementIds: missing.map(r => r.id) } };
}

// For a narrow incumbent question, independently retrieved sources can establish
// an exact title/name pairing without asking a model to infer the identity.
export function corroborateOfficeholder(requirements, sources) {
    if (requirements.length !== 1 || !requirements[0].officeholder) return null;
    const requirement = requirements[0];
    const { role, jurisdiction } = requirement.officeholder;
    const scope = regexLiteral(jurisdiction);
    const titles = officeholderRoleNames(role).map(regexLiteral).join('|');
    const title = `(?:${titles})`;
    const name = String.raw`[\p{Lu}][\p{L}\p{M}.'’-]*(?:\s+[\p{Lu}][\p{L}\p{M}.'’-]*){1,5}`;
    const nameStart = new RegExp(`^(?:${name})`, 'u');
    const roleBeforeName = new RegExp(`\\b(?:${scope}(?:['’]s)?\\s+${title}|${title}\\s+of\\s+(?:the\\s+)?${scope}(?:\\s+is)?)\\s*[:,]?\\s+`, 'giu');
    const titleAfterName = new RegExp(`\\s+(?:is|serves as)\\s+(?:the\\s+)?(?:current\\s+)?${title}\\s+(?:of|for|at|in)\\s+(?:the\\s+)?${scope}\\b`, 'giu');
    const candidates = new Map();
    for (const source of sources) {
        const evidence = evidenceText(source).slice(0, 16000);
        const inspected = new Map();
        let checks = 0;
        const add = (value, quote) => {
            value = cleanText(value).replace(/[.,]+$/u, '');
            const key = normalizedText(value);
            if (!key || checks >= 8 || (inspected.get(key) || 0) >= 2) return;
            checks++;
            inspected.set(key, (inspected.get(key) || 0) + 1);
            quote = sourceQuote(source, quote);
            if (!quote || !valueFitsRequirement(value, quote, requirement, source)) return;
            const entry = candidates.get(key) || { value, records: new Map() };
            const publisher = source.publisherDomain || extractRegistrableDomain(new URL(source.url).hostname);
            if (publisher && !entry.records.has(publisher)) entry.records.set(publisher, { requirementId: requirement.id, sourceId: source.id, value, quote });
            candidates.set(key, entry);
        };
        if (source.holderName) add(source.holderName, source.snippet || source.description || '');
        if (normalizedText(source.title) === normalizedText(jurisdiction)) {
            const infobox = String(source.infobox?.key_people || '').slice(0, 2000);
            const infoboxRole = new RegExp(`\\s*\\(\\s*(?:chair(?:man|person|woman)\\s+(?:and|&)\\s+)?${title}\\s*\\)`, 'giu');
            for (const match of infobox.matchAll(infoboxRole)) {
                const value = infobox.slice(Math.max(0, match.index - 120), match.index).match(new RegExp(`(${name})$`, 'u'))?.[1];
                if (value) add(value, `${value}${match[0]}`);
            }
        }
        for (const match of evidence.matchAll(roleBeforeName)) {
            if (checks >= 8) break;
            const start = match.index + match[0].length;
            const value = evidence.slice(start, start + 100).match(nameStart)?.[0];
            if (value) add(value, evidence.slice(Math.max(0, match.index - 24), start + value.length + 20));
        }
        for (const match of evidence.matchAll(titleAfterName)) {
            if (checks >= 8) break;
            const value = evidence.slice(Math.max(0, match.index - 120), match.index).match(new RegExp(`(${name})$`, 'u'))?.[1];
            if (value) add(value, `${value}${match[0]}`);
        }
    }
    const corroborated = [...candidates.values()].filter(candidate => candidate.records.size >= 2);
    if (corroborated.length !== 1) return null;
    // Prefer the original prose citation over a structured summary when available.
    const facts = [...corroborated[0].records.values()].sort((a, b) => Number(sources.find(s => s.id === a.sourceId)?.evidenceLevel === 'structured_claim') - Number(sources.find(s => s.id === b.sourceId)?.evidenceLevel === 'structured_claim'));
    return validateResearchAnswer({ facts: facts.slice(0, 1) }, requirements, sources);
}

/** Revalidate retained facts when targeted retrieval adds sources or changes citation IDs. */
export function mergeResearchValidation(previous, payload, requirements, sources) {
    const currentSources = Array.isArray(sources) ? sources : [];
    const remap = fact => {
        const url = canonicalResearchUrl(fact.sourceUrl);
        const source = url && currentSources.find(s => canonicalResearchUrl(s.url) === url);
        // Older validations without source URLs cannot safely survive citation renumbering.
        return source ? { ...fact, sourceId: source.id } : null;
    };
    const retained = (Array.isArray(previous?.facts) ? previous.facts : []).map(remap).filter(Boolean);
    const fresh = Array.isArray(payload?.facts) ? payload.facts : [];
    const correction = retained.find(f => f.premiseCorrection);
    const priorPremise = correction ? { status: 'contradicted', sourceId: correction.sourceId, quote: correction.quote } : undefined;
    const incomingPremise = countContradiction(payload?.premise, requirements, currentSources);
    const premise = incomingPremise ? payload.premise : priorPremise || payload?.premise;
    const gaps = [...(Array.isArray(payload?.gaps) ? payload.gaps : [])];
    for (const gap of Array.isArray(previous?.gaps) ? previous.gaps : []) {
        if (gaps.some(g => g?.requirementId === gap.requirementId)) continue;
        const requirement = requirements.find(item => item.id === gap.requirementId);
        const supportedNewFact = requirement && fresh.some(fact => {
            if (fact?.requirementId !== requirement.id) return false;
            const source = currentSources.find(item => item.id != null && String(item.id) === String(fact.sourceId));
            const quote = source && sourceQuote(source, fact.quote);
            if (!quote) return false;
            const value = requirement.type === 'date' ? recoverDateSpan(cleanText(fact.value), quote, requirement) : cleanText(fact.value);
            return !retained.some(prior => prior.requirementId === requirement.id && normalizedText(prior.value) === normalizedText(value))
                && valueFitsRequirement(value, quote, requirement, source);
        });
        if (supportedNewFact) continue;
        gaps.push(gap);
    }
    if (incomingPremise && correction && incomingPremise.correctedCount !== correction.correctedCount) {
        gaps.push({ requirementId: correction.requirementId, detail: 'Retrieved passages give conflicting counts; the actual count remains unverified', query: `${requirements.find(r => r.id === correction.requirementId)?.query || ''} actual count primary evidence` });
    }
    return validateResearchAnswer({ ...payload, facts: [...retained.filter(f => !f.premiseCorrection), ...fresh], premise, gaps }, requirements, currentSources);
}

export function evaluateResearchCoverage(plan, sources, validatedFacts = []) {
    const requirements = plan.requirements || buildResearchRequirements(plan.query);
    const validation = validateResearchAnswer({ facts: validatedFacts }, requirements, sources);
    // Retrieval readiness remains separate from factual completeness.
    const useful = sources.filter(s => evidenceText(s).length >= 100 && normalizedText(evidenceText(s)) !== normalizedText(s.title));
    return { ...validation.coverage, usefulCount: useful.length, retrievalReady: useful.length > 0 };
}

export function selectResearchExcerpt(text, query, limit = 1600) {
    const raw = String(text || '');
    if (raw.length <= limit) return raw;
    const paragraphs = raw.split(/\n\s*\n/).flatMap(p => p.match(/[\s\S]{1,800}(?:\s|$)/g) || [p]);
    const scores = computeBM25Scores(query, paragraphs);
    const order = paragraphs.map((_, i) => i).sort((a, b) => scores[b] - scores[a]);
    const selected = new Set();
    let length = 0;
    const leadCap = Math.min(750, Math.floor(limit * 0.45));
    for (const leadIdx of [0, 1]) {
        if (paragraphs[leadIdx] && length + paragraphs[leadIdx].length <= leadCap + 180) {
            selected.add(leadIdx);
            length += paragraphs[leadIdx].length;
        }
    }
    for (const i of order) {
        if (length >= limit) break;
        for (const index of [i, i + 1]) {
            if (paragraphs[index] && !selected.has(index) && length < limit) { selected.add(index); length += paragraphs[index].length; }
        }
    }
    const joined = [...selected].sort((a, b) => a - b).map(i => paragraphs[i]).join('\n\n');
    if (joined.length <= limit) return joined;
    const head = joined.slice(0, limit);
    const sentenceMatches = [...head.matchAll(/[.!?](?=\s|$)/g)];
    const lastSentence = sentenceMatches.at(-1);
    if (lastSentence && lastSentence.index >= Math.floor(limit * 0.55)) {
        return head.slice(0, lastSentence.index + 1).trimEnd();
    }
    const lastSpace = head.lastIndexOf(' ');
    return (lastSpace > Math.floor(limit * 0.4) ? head.slice(0, lastSpace) : head).trimEnd();
}

export function formatResearchEvidence(sources, query = '') {
    // Balance generous multi-source depth with free-tier TPM limits (e.g. Groq 8k TPM) using water-filling
    // so short stubs only consume their actual text length and unused budget flows to rich fetched articles.
    const TOTAL_BUDGET = 16000;
    const MAX_PER_SOURCE = 9000;
    const texts = sources.map(s => evidenceText(s));
    const limits = new Array(sources.length).fill(0);
    const order = sources.map((_, i) => i).sort((a, b) => texts[a].length - texts[b].length);
    let remainingBudget = TOTAL_BUDGET;
    let remainingCount = sources.length;
    for (const idx of order) {
        const fairShare = remainingCount > 0 ? Math.floor(remainingBudget / remainingCount) : 0;
        const alloc = Math.min(texts[idx].length, Math.min(MAX_PER_SOURCE, fairShare));
        limits[idx] = Math.max(0, alloc);
        remainingBudget -= alloc;
        remainingCount -= 1;
    }
    const comparedEntities = comparisonParts(query).entities;
    return sources.map((s, i) => {
        const excerpt = selectResearchExcerpt(texts[i], query || s.query || s.title, Math.max(200, limits[i]));
        let subjectTag = '';
        if (comparedEntities.length >= 2) {
            const hay = normalizedText(`${s.title || ''} ${excerpt}`);
            const matched = comparedEntities.filter(entity => hay.includes(normalizedText(entity)));
            subjectTag = `\nSubject Scope: ${matched.length === 1 ? `${matched[0]} only` : (matched.length > 1 ? `Multiple (${matched.join(', ')})` : 'Unassigned')}`;
        }
        return `[${s.id || i + 1}] ${s.title}\nURL: ${s.url}\nEvidence: ${s.evidenceKind}; extraction: ${s.extractionStatus}${s.date ? `; published: ${s.date}` : ''}${subjectTag}\n${excerpt}`;
    }).join('\n\n');
}
