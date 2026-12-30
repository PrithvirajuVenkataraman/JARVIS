// A focused specialty question is not a general entity overview.
const words = value => String(value || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
const generic = new Set(['the','a','an','in','at','of','for','and','is','are','its','about']);
const food = /\b(?:restaurants?|caf[eé]s?|cafeterias?|baker(?:y|ies)|eatery|food|diner|bistro|canteen|pizzeria)\b/iu;
export function specialtyIntent(question, businessFact, semantic = null) {
    const text = String(question || '').trim().replace(/[?!.]+$/, '');
    if (/[?;\n]|\b(?:and what|and how|also tell|compare|versus)\b/i.test(text)) return null;
    const match = text.match(/^(?:what (?:is|are) (?:so )?(?:special|unique|distinctive) (?:about|in|at)|what makes)\s+(.+?)(?:\s+(?:special|unique|distinctive))?$/i)
        || text.match(/^what (?:is|are)\s+(.+?)\s+(?:best known|known|famous|popular) for$/i);
    const subject = (match?.[1] || semantic?.subject || (['special','signature'].includes(businessFact?.factType) ? businessFact.businessName : '') || '').trim();
    const tokens = [...new Set(words(subject).filter(w => !generic.has(w)))];
    if (!tokens.length || /^(?:it|this|that|there|them|they|he|she|this place)$/i.test(subject)) return null;
    return { subject, tokens, focus: String(semantic?.focus || ''), food: semantic ? semantic.food === true : food.test(subject) || Boolean(businessFact?.isNamedBusinessFactRequest && ['menu','signature'].includes(businessFact.factType)) };
}
export function specialtyQueries(intent) {
    return intent.food ? [intent.subject + ' signature dishes must try menu', intent.subject + ' famous food customer reviews']
        : [intent.subject + ' distinctive features known for', intent.subject + ' highlights specialties'];
}
export function matchesSpecialtySubject(intent, source) {
    if (!intent) return true;
    // Identity must be in the result metadata, not buried in unrelated page text.
    let url = '';
    try { url = decodeURIComponent(new URL(source.url).pathname); } catch { /* title and snippet remain usable */ }
    const identity = new Set(words([source.title, url, source.snippet, source.description].filter(Boolean).join(' ')));
    return intent.tokens.every(token => identity.has(token));
}
export function isSpecialtyPassage(intent, passage) {
    if (!intent) return true;
    const text = String(passage || '').trim();
    if (!text) return false;
    if (!intent.food) return !/^(?:address|opening hours|contact|phone|book now)\s*[:\-]/i.test(text);
    // Pure logistics and generic venue amenities cannot answer what to order.
    const culinary = /\b(?:signature|specialt(?:y|ies)|special dish|must[- ]try|famous for|known for|popular for|recommended|menu|dish(?:es)?|serves?|served|flavou?r|cuisine|recipe|breakfast|lunch|dinner|coffee|tea|meals?|snacks?|desserts?|beverages?)\b/iu;
    const logistics = /\b(?:banquet|parking|capacity|seating|wedding hall|event venue|opening hours|phone number|located at|address|reservation|conference hall|accommodation)\b/i;
    const explicit = /\b(?:signature|specialt(?:y|ies)|must[- ]try|famous for|known for|popular for|recommended|dish(?:es)?|cuisine|recipe)\b/i;
    return culinary.test(text) && (!logistics.test(text) || explicit.test(text));
}

// A deterministic rescue is deliberately more conservative than model
// extraction: only complete, attributed passages with an explicit
// distinguishing claim, never arbitrary venue metadata or truncated text.
export function isSpecialtyRescuePassage(intent, passage) {
    if (!isSpecialtyPassage(intent, passage)) return false;
    const text = String(passage || '').trim();
    if (!/[.!?]$/u.test(text) || /(?:\.\.\.|…)$/u.test(text)) return false;
    if (/\b(?:banquet|parking|seating capacity|wedding hall|opening hours|phone number|address|book now|reservation|conference hall)\b/iu.test(text)) return false;
    const distinction = /\b(?:signature|specialt(?:y|ies)|special dish|must[- ]try|famous for|known for|renowned for|popular for|recommended|recommend(?:s|ed)?|unique|distinctive|notable for|stands? out|highlights?|main attractions?)\b/iu;
    const offering = /\b(?:serves?|served|offers?|features?)\b/iu;
    return distinction.test(text) || (intent.food && offering.test(text));
}
