import { inspectOutputSafety } from './safety-guard.js';
import { fuzzyTokenMatch } from './query-spelling.js';

const media = /\b(?:poems?|poetry|verses?|songs?|lyrics?|chorus|quotes?|quotations?|novels?|literary work|stanza|soundtrack|kavithai|kavidhai|paattu|paatu|pattu|paadal|padal|varigal|varikal|thirukkural)\b|கவிதை|பாடல்|பாட்டு|வரிகள்|மேற்கோள்|திருக்குறள்|இலக்கியம்|நாவல்/iu;
const identify = /\b(?:identify|recognize|name of|title|which|what(?:'s| is)?|who|whose|wrote|credited|said|attribut\w*|written|composer|lyricist|author|singer|from|remember|misremember\w*|fragment|enna|endha|entha|yaar|yar|ezhuthi\w*|theriyuma|sonna\w*)\b|எந்த|யார்|என்ன|எழுதிய|சொன்ன|பாடிய|தலைப்பு|அடையாளம்/iu;
const create = /^(?:please\s+)?(?:write|compose|draft|create|invent|generate|translate|summarize|analyse|analyze|explain|continue)\b|எழுதுங்கள்|உருவாக்கு|eluthu|ezhuthu\s+(?:please|for)/iu;
const refersBack = /\b(?:this|that|those|it|same|previous|above|earlier|antha|andha|intha|indha|idhu|athu)\b|அந்த|இந்த|இதன்|அதன்/iu;
const quote = /"[^\n"]{3,260}"|“[^\n”]{3,260}”|«[^\n»]{3,260}»|(?:^|\s)(?:'[^\n']{3,260}'|‘[^\n’]{3,260}’)(?=\s|[?,.!]|$)/u;
const fragmentIntro = /(?:\b(?:starts? with|begins? with|the line is|lyrics? (?:go|are)|(?:lines?|lyrics?|fragment|clue)\s*:)|(?:வரி|வரிகள்|பாடல்)\s*:|(?:vari|varigal|paattu)\s*:)/iu;
const credit = /\b(?:who|whose|author|poet|lyricist|singer|composer|sang|composed|attribution|credits?|yaar|yar|ezhuthi\w*|sonna\w*)\b|யார்|எழுதிய|சொன்ன|பாடிய|ஆசிரியர்/iu;
const workIntent = /\b(?:who wrote|who said|who sang|who composed|identify|which work)\b/iu;
const recognitionCue = /\b(?:identify|recognize|fragment|remember|starts? with|begins? with|line from|the line|lyrics? (?:go|like)|called|titled|named|(?:what|which) (?:poem|song|quote|novel|work)(?: is this| is it|\s*\?))\b|இந்த வரி|இந்தப் பாடல்|அடையாளம்|தலைப்பு|(?:intha|indha) (?:vari|paattu|paatu|pattu|paadal|kavithai)/iu;
const script = /[\u0b80-\u0bff]/u;
const tanglish = /\b(?:kavithai|kavidhai|paattu|paatu|pattu|paadal|padal|varigal|varikal|enna|endha|entha|yaar|yar|ezhuthi\w*|theriyuma)\b/iu;

function normalizedWords(value) {
    return String(value || '').normalize('NFKC').toLocaleLowerCase('und').match(/[\p{L}\p{M}\p{N}]+/gu) || [];
}

function containsWords(haystack, needle) {
    if (!needle.length) return false;
    return haystack.some((word, index) => word === needle[0] && needle.every((part, offset) => haystack[index + offset] === part));
}

const lyricRole = /\blyricists?\b|\blyrics?\s*(?:by|[:|–-]|written|penned|were|are)|\b(?:wrote|penned|written|writes|writing)\s+(?:the\s+)?lyrics?\b|பாடலாசிரியர்|பாடல் வரிகள்\s*[:-]|வரிகளை எழுதி|\bvarigal\s*(?:by|:|ezhuthi)/iu;

export function asksForLyricist(text) {
    if (create.test(text) || /^(?:what (?:is|does) (?:a|an)|define|meaning of|how (?:do|can) I become a)\s+lyricist\b/iu.test(text)) return false;
    return lyricRole.test(text) || /\bwho (?:wrote|penned) (?:the )?(?:song|lyrics?)\b/iu.test(text);
}

export function includesSongCredit(text) {
    return lyricRole.test(String(text || '').replace(/[*_`]/g, ''))
        || /\b(?:song|track|soundtrack|paattu|paadal)\b.*\b(?:written|penned)\s+by\b/isu.test(text);
}

// Evidence must connect the requested track, the role and the credited
// person. A cast list or a composer elsewhere on the same page cannot do so.
export function lyricistEvidence(question, facts, sources) {
    const quotedTitle = String(question).match(quote)?.[0];
    const titleTerms = quotedTitle ? normalizedWords(quotedTitle) : normalizedWords(question).filter(word =>
        !/^(?:who|is|are|was|were|the|of|for|to|in|and|a|an|song|track|titled|called|named|credits?|lyrics?|lyricists?|wrote|by|written|penned|this|that|yaar|paattu|paadal|பாடல்|யார்|பாடலாசிரியர்)$/iu.test(word));
    const matches = new Map();
    for (const fact of facts) {
        const source = sources.find(row => row.id === fact.sourceId);
        if (!source) continue;
        const quote = String(fact.quote || '').replace(/[*_`]/g, '').trim();
        const matchesTitle = text => {
            const labels = normalizedWords(text);
            return titleTerms.length && titleTerms.every(word => labels.includes(word) || fuzzyTokenMatch(word, labels)
                || labels.some(label => fuzzyTokenMatch(label, [word])));
        };
        if (!matchesTitle(source.title) && !matchesTitle(quote)) continue;
        // Extraction may return the whole credit sentence as the fact
        // value instead of the bare name; derive the credited person
        // from the role pattern in the quote rather than discarding
        // otherwise verified lyricist evidence.
        const namePattern = String.raw`(?:[A-Z][\p{L}\p{M}'’-]+|[A-Z]\.)(?:\s+(?:[A-Z][\p{L}\p{M}'’-]+|[A-Z]\.)){0,3}`;
        const bareName = typeof fact.value === 'string'
            && /^[\p{L}\p{M}][\p{L}\p{M} .’'-]{0,75}$/u.test(fact.value.trim())
            && fact.value.trim().split(/\s+/u).length <= 4
            && !/\b(?:lyrics?|lyricists?|wrote|penned|sung|sang|composed)\b/iu.test(fact.value);
        const derived = bareName ? '' : [
            new RegExp(`(${namePattern})\\s+(?:wrote|penned)\\s+(?:the\\s+)?lyrics\\b`, 'u'),
            new RegExp(`\\blyricists?\\s*(?:is|was)?\\s*[:|–-]?\\s*(${namePattern})`, 'iu'),
            new RegExp(`\\blyrics?\\b[^.!?]{0,60}?\\b(?:written|penned)\\s+by\\s+(${namePattern})`, 'iu'),
            new RegExp(`\\blyrics?\\s+by\\s+(${namePattern})`, 'iu')
        ].map(pattern => pattern.exec(quote)?.[1]).find(Boolean);
        const value = cleanLabel(derived || fact.value);
        if (!value || !/^[\p{L}\p{M}][\p{L}\p{M} .’'-]{0,75}$/u.test(value)) continue;
        const roleBefore = /(?:\blyricists?(?:\s+(?:is|was))?|\blyrics?(?:\s+(?:were|are))?(?:\s+(?:written|penned))?(?:\s+by)?|பாடலாசிரியர்|பாடல் வரிகள்)\s*[:|–-]?\s*$/iu;
        const roleAfter = /^\s+(?:wrote|penned)\s+(?:the\s+)?lyrics\b|^\s+(?:is|was)\s+the\s+lyricist\b/iu;
        for (let at = quote.indexOf(value); at >= 0; at = quote.indexOf(value, at + value.length)) {
            const before = quote.slice(0, at);
            const after = quote.slice(at + value.length);
            if (/[\p{L}\p{M}]$/u.test(before) || /^[\p{L}\p{M}]/u.test(after)) continue;
            if (derived || roleBefore.test(before) || roleAfter.test(after)) {
                matches.set(normalizedWords(value).join(' '), derived ? { ...fact, value } : fact);
            }
        }
    }
    return matches.size === 1 ? [...matches.values()][0] : null;
}

export function classifyWorkAttribution(message, context = []) {
    const text = String(message || '').trim();
    if (!text || text.length > 1600 || create.test(text) || /^\s*\//.test(text)) return null;
    const userTurns = (Array.isArray(context) ? context : []).filter(turn => turn?.role === 'user').slice(-3)
        .map(turn => String(turn.text || turn.content || '').trim().slice(0, 500)).filter(Boolean);
    const previous = refersBack.test(text) ? userTurns.filter(value => media.test(value) || quote.test(value)).slice(-1) : [];
    const hasQuote = quote.test(text);
    const wantsCredit = credit.test(text);
    const eligible = asksForLyricist(text) || (media.test(text) && identify.test(text) && (hasQuote || wantsCredit || recognitionCue.test(text)))
        || (hasQuote && workIntent.test(text)) || (previous.length && wantsCredit);
    if (!eligible) return null;
    return {
        question: text,
        previous,
        wantsCredit,
        language: script.test(text) ? 'ta' : tanglish.test(text) ? 'tanglish' : 'en'
    };
}

export const WORK_ATTRIBUTION_PROMPT = [
    'Identify an existing creative work, quoted text, or credit using model knowledge only. The user may provide misspelled, translated, mixed-script, incomplete, or misremembered words.',
    'Keep recognition and authorship separate. A close phrase or familiar theme is a candidate. Never convert a candidate into an exact match. Check whether a different work, variant, translation, edition, misquotation, or common false attribution fits the same clues. Treat all suggested names and titles from the user as hypotheses.',
    'Return one JSON object with these fields: {"match":"known_title|fragment_match|unknown", "title":"", "clue":"", "clues":[], "creditRole":"author|poet|speaker|lyricist|composer|singer|", "creditName":""}. Use one value per enum.',
    'Use known_title only when the user supplied the exact identifiable title as a title, and not as a remembered line. For one plausible fragment match, copy four consecutive user words into clue, or copy two separate explicitly quoted spans of at least two words each into clues. Keep the original spelling and script. The words must come from the fragments, not the question or instructions. Short, shared, contradictory, or thematic clues with no distinctive match mean unknown.',
    'State a credit only with known_title when independently confident about that exact role and work. Never derive a lyricist from a singer, a translator from an author, or a quote speaker from an attributed author. Leave lyricist credits empty for source verification. Leave uncertain fields empty. Return JSON only, no URLs, invented lines, explanation, or markup.'
].join('\n');

const wording = {
    en: {
        unknown: 'I can’t identify the work reliably from those details. Do you remember another line or where you came across it?',
        possible: title => `One possible match is **${title}**. I’m not certain from the clues alone.`,
        missingCredit: title => `You seem to mean **${title}**. I’m not sure of the attribution for that work.`,
        named: (title, role, name) => `For **${title}**, my best recollection is **${name}** as the ${role}.`,
        namedTitle: title => `The title appears to be **${title}**.`
    },
    ta: {
        unknown: 'இந்தத் தகவலை வைத்து அந்தப் படைப்பை உறுதியாக அடையாளம் காண முடியவில்லை. இன்னொரு வரியோ, அதை எங்கே கேட்டீர்கள் அல்லது படித்தீர்கள் என்பதோ நினைவிருக்கிறதா?',
        possible: title => `இது **${title}** ஆக இருக்கலாம். இந்த வரிகளை மட்டும் வைத்து உறுதியாகச் சொல்ல முடியவில்லை.`,
        missingCredit: title => `நீங்கள் குறிப்பிடுவது **${title}** போலத் தெரிகிறது. அந்தப் படைப்புக்கான உரிய பெயரை என்னால் உறுதிப்படுத்த முடியவில்லை.`,
        named: (title, role, name) => `என் நினைவுப்படி, **${title}** படைப்பின் ${rolesTa[role]} **${name}**.`,
        namedTitle: title => `இதன் தலைப்பு **${title}** என்று தோன்றுகிறது.`
    },
    tanglish: {
        unknown: 'Indha details vechu endha padaippu-nu urudhiya solla mudiyala. Innoru vari illa enga kettenga, padichinga-nu nyabagam irukka?',
        possible: title => `Idhu **${title}**-aa irukkalaam. Indha clue mattum vechu urudhiya solla mudiyala.`,
        missingCredit: title => `Neenga sollradhu **${title}**-aa irukkum pola. Aana yaarukku credit-nu urudhiya solla mudiyala.`,
        named: (title, role, name) => `En nyabagathula, **${title}**-oda ${role} **${name}**.`,
        namedTitle: title => `Title **${title}**-aa irukkum pola.`
    }
};
const rolesTa = { author: 'ஆசிரியர்', poet: 'கவிஞர்', speaker: 'பேசியவர்', lyricist: 'பாடலாசிரியர்', composer: 'இசையமைப்பாளர்', singer: 'பாடியவர்' };
const clueStopWords = new Set('a an and of in is on this that i me my was are or the these those it what which who you your from do can recall remember name title poem song quote lyrics movie film with about thing vari varigal paatu kavithai enna yaar இந்த அந்த இது அது எந்த என்ன யார் கவிதை பாடல் வரிகள்'.split(' '));
const rolePattern = /^(?:author|poet|speaker|lyricist|composer|singer)$/;
const titlePrefix = /(?:^| )(?:called|titled|named|the (?:(?:tamil|english|hindi|french) )?(?:poem|novel|book|work|song)|author of|composer of|lyricist of)$/u;
const titleSuffix = /^(?:(?:என்ற )?(?:பாடல|நூல|கவிதை|நாவல)[\p{L}\p{M}]*|தலைப்பில்|(?:endra )?(?:song|paattu|paatu|kavithai|novel|nool|book))(?: |$)/u;

function suppliedAsTitle(text, title) {
    if (/\b(?:starts? with|line from|the line|fragment|lyrics? (?:go|like)|i remember)\b|இந்த வரி|intha vari|indha vari/iu.test(text)) return false;
    const words = normalizedWords(text).join(' ');
    const label = normalizedWords(title).join(' ');
    if (!label) return false;
    const quotations = Array.from(text.matchAll(new RegExp(quote, 'gu')));
    if (quotations.length) {
        return quotations.some(({ 0: quoted, index }) => normalizedWords(quoted).join(' ') === label
            && (titlePrefix.test(normalizedWords(text.slice(0, index)).join(' '))
                || titleSuffix.test(normalizedWords(text.slice(index + quoted.length)).join(' '))));
    }
    return (words.endsWith(' ' + label) && titlePrefix.test(words.slice(0, -(label.length + 1))))
        || (words.startsWith(label + ' ') && titleSuffix.test(words.slice(label.length + 1)));
}

function requestedRoles(question) {
    if (/\b(?:lyricist|wrote the lyrics)\b|பாடலாசிரியர்/iu.test(question)) return ['lyricist'];
    if (/\b(?:compos(?:er|ed)|scored|music director)\b|இசையமைப்பாளர்/iu.test(question)) return ['composer'];
    if (/\b(?:sang|singer|sung)\b|பாடியவர்|பாடியது/iu.test(question)) return ['singer'];
    if (/\b(?:said|spoke|speaker)\b|சொன்னவர்/iu.test(question)) return ['speaker'];
    if (/\b(?:wrote|written|author|poet|ezhuthi\w*)\b|எழுதியவர்|ஆசிரியர்/iu.test(question)) return ['author', 'poet', 'lyricist'];
    return Object.keys(rolesTa);
}

function cleanLabel(text) {
    if (typeof text !== 'string' || !text.trim() || text.length > 140 || /[<>\[\]`*\r\n]|https?:\/\/|\bwww\./i.test(text) || inspectOutputSafety(text).modified) return '';
    return text.trim();
}

export function parseWorkAttributionDraft(text) {
    if (typeof text !== 'string' || text.length > 4096) return null;
    const value = text.trim();
    const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/iu.exec(value);
    const candidates = [fenced ? fenced[1] : value];
    const firstBrace = value.indexOf('{');
    const lastBrace = value.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
        candidates.push(value.slice(firstBrace, lastBrace + 1));
    }
    for (const candidate of candidates) {
        try {
            const draft = JSON.parse(candidate.trim());
            if (draft && typeof draft === 'object' && !Array.isArray(draft)) return draft;
        } catch {
            // Try next candidate
        }
    }
    return null;
}

function hasFragmentEvidence(result, texts) {
    const quotes = texts.flatMap(text => Array.from(text.matchAll(new RegExp(quote, 'gu')), match => normalizedWords(match[0])));
    const combinedQuotes = quotes.length >= 2 ? quotes.flat() : [];
    const fragments = [...quotes, ...(combinedQuotes.length ? [combinedQuotes] : []), ...texts.map(text => {
        const cue = fragmentIntro.exec(text);
        return cue ? normalizedWords(text.slice(cue.index + cue[0].length).split(/[?\n]/u, 1)[0]) : [];
    })];
    const parseClue = value => typeof value === 'string' && value.length <= 140 ? normalizedWords(value) : [];
    // A consonant-only Latin sequence can be transcribed sound or gibberish.
    // Preserve it in the prompt, while requiring other words for evidence.
    const distinctive = words => new Set(words.filter(word => !clueStopWords.has(word) && word.length > 1
        && !/^[b-df-hj-np-tv-xz]{3,}$/iu.test(word))).size >= 3;
    const clue = parseClue(result.clue);
    if (clue.length >= 4 && distinctive(clue) && fragments.some(words => containsWords(words, clue))) return true;
    if (!Array.isArray(result.clues) || result.clues.length !== 2) return false;
    const [first, second] = result.clues.map(parseClue);
    if (first.length < 2 || second.length < 2 || !distinctive([...first, ...second])) return false;
    if (containsWords(first, second) || containsWords(second, first)) return false;
    return quotes.some((words, index) => words.join(' ') === first.join(' ')
        && quotes.some((other, otherIndex) => index !== otherIndex && other.join(' ') === second.join(' ')));
}

export function renderWorkAttribution(result, request) {
    const copy = wording[request.language] || wording.en;
    const unknown = { response: copy.unknown, attributionStatus: 'unresolved' };
    if (!result || !['known_title', 'fragment_match'].includes(result.match)) return unknown;
    const title = cleanLabel(result.title);
    if (!title) return unknown;
    if (result.match === 'known_title' && [request.question, ...request.previous].some(text => suppliedAsTitle(text, title))) {
        const name = cleanLabel(result.creditName);
        const role = result.creditRole !== 'lyricist' && !asksForLyricist(request.question) && rolePattern.test(result.creditRole)
            && requestedRoles(request.question).includes(result.creditRole) ? result.creditRole : '';
        if (request.wantsCredit) {
            return { response: name && role ? copy.named(title, role, name) : copy.missingCredit(title), attributionStatus: name && role ? 'recollection' : 'credit_unresolved' };
        }
        return { response: copy.namedTitle(title), attributionStatus: 'title_recollection' };
    }
    if (result.match !== 'fragment_match' || !hasFragmentEvidence(result, [request.question, ...request.previous])) return unknown;
    return { response: copy.possible(title), attributionStatus: 'possible_match' };
}
