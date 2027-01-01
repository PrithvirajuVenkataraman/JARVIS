// Source-bound presentation for model release tables and claim audits.
// Never infer a release date from the publication date of a source.
const missing = 'Not stated';
import { sanitizeSourceText, hasRawMarkup } from './snippet-sanitizer.js';
const clean = value => sanitizeSourceText(String(value ?? '').normalize('NFKC'));
const esc = value => clean(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\[/g, '&#91;').replace(/\]/g, '&#93;').replace(/\|/g, '\\|');
const escapeRE = value => String(value).replace(/[.*+?^{}$()|[\]\\]/g, '\\$&');
const srcId = (source, index = 0) => {
    const id = Number(source?.id ?? source?.sourceId ?? source?.sourceNumber);
    return Number.isInteger(id) && id > 0 ? id : index + 1;
};
const passages = source => [source?.title, source?.description, source?.snippet, source?.extract, source?.fullArticleText, source?.text].filter(Boolean).map(clean).filter(v => v && !hasRawMarkup(v));
const EVENT = '(?:released|releases|launched|launches|introduced|introduces|unveiled|unveils|announced|announces)';
const MONTH = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
const DATE = '(?:\\d{4}-\\d{2}-\\d{2}|' + MONTH + '\\.?\\s+(?:\\d{1,2}(?:st|nd|rd|th)?[,]?\\s+)?\\d{4}|\\d{1,2}\\s+' + MONTH + '\\.?\\s+\\d{4})';
const leadingDate = new RegExp('^\\s*(?:on|in)\\s+(' + DATE + ')[, ]+', 'i');
const staleOrSpeculative = /\b(?:rumou?red|reportedly|expected to|scheduled to|will (?:release|launch)|not (?:released|launched)|could (?:release|launch)|plans to|already been (?:retired|deprecated|discontinued|shut\s+down|removed)|(?:were|was|are|is|have been|has been) (?:retired|deprecated|discontinued))\b/i;

function dateRange(label) {
    if (!label || label === missing || !new RegExp('^' + DATE + '$', 'i').test(label)) return null;
    const value = label.replace(/\b(\d{1,2})(?:st|nd|rd|th)\b/gi, '$1');
    const monthOnly = new RegExp('^' + MONTH + '\\.?\\s+\\d{4}$', 'i').test(value);
    const time = Date.parse(monthOnly ? value.replace(/\s+(\d{4})$/, ' 1, $1') + ' UTC' : value + ' UTC');
    if (!Number.isFinite(time)) return null;
    const d = new Date(time);
    return { start: time, end: monthOnly ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - 1 : time };
}
function knownDateFits(label, { cutoff = null, yearScope = null, now = Date.now() } = {}) {
    if (label === missing) return true;
    const range = dateRange(label);
    return !!range && range.start <= now && (!cutoff || range.end >= cutoff) &&
        (!yearScope || new Date(range.start).getUTCFullYear() === yearScope);
}
const GENERIC_SUBJECT_COUNT_RE = /^(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|several|many|some|most|all|various|multiple|both|other|these|those|few|numerous|dozens?\s+of|hundreds?\s+of|new|recent|major|top|leading|key|big|small|rival|competing|former|current|earlier|older|newer|latest|major\s+ai|chinese|american|european|global)\s+(?:models?|companies?|firms?|labs?|orgs?|organizations?|organisations?|makers?|brands?|vendors?|providers?|developers?|startups?|teams?|researchers?|engineers?|scientists?|products?|devices?|cars?|vehicles?|evs?|phones?|smartphones?|drugs?|medicines?|vaccines?|apps?|tools?|systems?|platforms?|versions?|releases?|updates?|features?|items?|titles?|shows?|movies?|films?|games?|missions?|rockets?|aircraft|ships?)$/i;
const COUNT_ONLY_NAME_RE = /^(?:\d+(?:[.,]\d+)?(?:\s*(?:%|percent|each|apiece|total|more|less|fewer|plus|per\s+\w+|new|models?|versions?|variants?|products?|devices?|cars?|vehicles?|evs?|phones?|drugs?|vaccines?|missions?|releases?|updates?|items?|units?|tiers?|plans?|features?))?|dozens?|hundreds?|thousands?|scores?)$/i;
const LEADING_LOWER_MODIFIER_RE = /^(?:(?:available|unavailable|updated|existing|upcoming|previous|prior|other|nearby|local|global|official|public|private|leading|major|rival|competing|featured|listed|current|former|initial|original|earlier|later|first|second|third|new|latest|recent|meanwhile|however|additionally|also|still|even|now|then|today|yesterday|recently|reportedly|allegedly|currently|previously|shortly|already|just|only|actually|overall|instead|besides)\s+)+/;
const CLAUSE_LEAD_RE = /^(?:in|on|at|to|for|with|from|by|of|about|as|into|over|under|after|before|since|until|during|through|between|against|without|within|that|which|who|whom|whose|when|where|while|because|although|though|if|unless|than|then|also|still|even|only|already|just|now|here|there|have|has|had|was|were|is|are|been|being|will|would|could|should|may|might|must|do|does|did|not|no|more|less|most|least|some|any|all|both|either|neither|each|every|many|several|few|their|its|his|her|our|your|my)(?=\s|$)/i;
const CLAUSE_BODY_RE = /\b(?:have|has|had|was|were|are|is)\s+(?:already\s+)?(?:been|be|retired|discontinued|deprecated|removed|replaced|canceled|cancelled|delayed|shut\s+down|acquired|banned|sued|investigated|reported|confirmed|announced|released|launched)\b/i;

const GENERIC_COMPANY_START_RE = /^(?:it|its|they|their|them|he|his|she|her|we|our|you|your|this|that|these|those|there|here|which|who|what|the\s+(?:number|count|amount|share|rate|proportion|total|rest|majority|minority|average|cost|price|pricing|fee|delay|gap|trend|report|study|survey|data|chart|table|list|summary|overview|company|firm|lab|brand|group|team|sector|industry|market|move|plan|change|shift|launch|release|update))\b/i;
const TRAILING_FUNCTION_WORD_RE = /\b(?:of|the|a|an|to|for|with|from|by|in|on|at|and|or|but|as|into|than|that|which|who|whose|is|are|was|were|has|have|had)$/i;
const SUBJECT_FINITE_VERB_RE = /\b(?:had|has|have|was|were|are|is|been|did|does|said|told|asked|went|came|became|remained|grew|fell|rose|dropped|doubled|tripled|halved|jumped|surged|slumped|claimed|alleged|noted|warned|stated|reported|added|called|made|took|gave|kept|got)\b/i;
const NON_PRODUCT_MODEL_RE = /^(?:(?:nearly|almost|roughly|about|around|just|also|still|already|even|never|always|often|more\s+than|less\s+than|up\s+to|over|under)\s+[\p{L}\p{N}-]+(?:\s+[\p{L}\p{N}-]+){0,3}|(?:models?|versions?|devices?|vehicles?|cars?|evs?|drugs?|vaccines?|missions?|phones?|products?|updates?|features?|plans?|tools?|apps?|systems?|services?|reports?|studies?|checks?|tests?|reviews?|trials?)\s+(?:among|from|across|with|for|in|that|which|by|to|of)\b)/iu;
const NON_PRODUCT_TOPIC_RE = /\b(?:pricing|prices?|discounts?|tariffs?|fees?|subscriptions?|subsid(?:y|ies)|lawsuits?|litigation|regulations?|layoffs?|hiring|earnings|revenue|profits?|valuation|funding|shares?|stocks?|sales|shipments?|deliveries|market\s+share|among\s+the)\b/i;
function normalizeCompanyCandidate(value) {
    return clean(value).replace(LEADING_LOWER_MODIFIER_RE, '').trim();
}
function isValidCompanyName(value) {
    const cleaned = normalizeCompanyCandidate(value);
    if (!isMeaningfulName(cleaned)) return false;
    if (GENERIC_COMPANY_START_RE.test(cleaned)) return false;
    if (TRAILING_FUNCTION_WORD_RE.test(cleaned)) return false;
    if (SUBJECT_FINITE_VERB_RE.test(cleaned)) return false;
    if (cleaned.split(/\s+/).length > 4) return false;
    return true;
}
function isValidProductName(value) {
    const cleaned = clean(value);
    if (!isMeaningfulName(cleaned)) return false;
    if (TRAILING_FUNCTION_WORD_RE.test(cleaned)) return false;
    if (NON_PRODUCT_MODEL_RE.test(cleaned)) return false;
    if (NON_PRODUCT_TOPIC_RE.test(cleaned)) return false;
    return true;
}
function isMeaningfulName(value) {
    const cleaned = clean(value);
    if (!cleaned || cleaned.length < 2 || cleaned.length > 100) return false;
    if (!/[\p{L}\p{N}]/u.test(cleaned)) return false;
    if (/^(?:an?|the|its|new|latest|AI|AI models?|models?|large language models?|not stated|unknown|none|n\/a|tbd|various|multiple|several|others?)$/i.test(cleaned)) return false;
    if (GENERIC_SUBJECT_COUNT_RE.test(cleaned)) return false;
    if (COUNT_ONLY_NAME_RE.test(cleaned)) return false;
    if (CLAUSE_LEAD_RE.test(cleaned)) return false;
    if (CLAUSE_BODY_RE.test(cleaned)) return false;
    if (cleaned.includes(': ') || /[;!?]/.test(cleaned)) return false;
    if (cleaned.split(/\s+/).length > 7) return false;
    return true;
}
function sentences(source) {
    return [...new Set(passages(source).flatMap(text => text.split(/(?<=[.!?])\s+(?=[A-Z])|[\r\n|]+/)).map(v => clean(v.replace(/\|/g, ' '))).filter(Boolean))];
}
function deriveDetails(sentence, endAt, verb) {
    const tail = sentence.slice(endAt);
    const date = tail.match(new RegExp('^\\s*,?\\s*(?:on|in)\\s+(' + DATE + ')\\b', 'i'))?.[1] || sentence.match(leadingDate)?.[1] || missing;
    const focus = clean(tail.match(/\b(?:designed for|focused on|optimized for|built for|for)\s+([^.!?;]+?)(?=\s+(?:on|in)\s+(?:[A-Z][a-z]{2,8}\s+\d|\d{4})|[.!?;]|$)/i)?.[1] || '');
    return { date, focus: focus ? (focus.length <= 240 ? focus : 'See cited source') : missing, announcement: /^(?:announc|unveil|introduc)/i.test(verb) };
}
function eventForNames(sentence, company, model) {
    if (staleOrSpeculative.test(sentence)) return null;
    const pattern = new RegExp('(?:^|[^\\p{L}\\p{N}])' + escapeRE(company) + '\\s+(?:(?:has|officially|just|recently|today)\\s+)*(' + EVENT + ')\\s+(?:(?:its|the|a|new|latest)\\s+)*' + escapeRE(model) + '(?=$|[^\\p{L}\\p{N}])', 'iu');
    const passive = new RegExp('(?:^|[^\\p{L}\\p{N}])' + escapeRE(model) + '\\s+(?:(?:was|has been|is|officially)\\s+)*(' + EVENT + ')\\s+by\\s+' + escapeRE(company) + '(?=$|[^\\p{L}\\p{N}])', 'iu');
    const match = pattern.exec(sentence) || passive.exec(sentence);
    if (!match) return null;
    const tail = sentence.slice(match.index + match[0].length);
    if (tail && !/^\s*(?:[,;]|[.!?](?=\s|$)|$|(?:on|in|for|with|designed|focused|optimized|built|which|that)\b)/i.test(tail)) return null;
    return deriveDetails(sentence, match.index + match[0].length, match[1]);
}
function draftNames(draft) {
    const lines = String(draft || '').split('\n');
    const rows = [];
    const cells = line => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(v => clean(v.replace(/\*\*/g, '')));
    for (let i = 0; i < lines.length - 1; i++) {
        if (!/^\s*\|/.test(lines[i]) || !/^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) continue;
        const header = cells(lines[i]).map(x => x.toLowerCase());
        const company = header.findIndex(x => /^(company|developer|provider|organization|organisation)$/.test(x));
        const model = header.findIndex(x => /^(model|model name|ai model)$/.test(x));
        if (company < 0 || model < 0) continue;
        for (let j = i + 2; j < lines.length && /^\s*\|/.test(lines[j]); j++) {
            const row = cells(lines[j]);
            const cleanName = v => clean(String(v || '').replace(/\[\d+(?:,\s*\d+)*\]/g, ''));
            const ids = [...lines[j].matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)].flatMap(m => m[1].split(',').map(Number));
            const c = normalizeCompanyCandidate(cleanName(row[company])), m = cleanName(row[model]);
            if (isValidCompanyName(c) && isValidProductName(m)) rows.push({ company: c, model: m, ids });
        }
    }
    return rows;
}

function sourceTableRows(source) {
    const tables = [source?.description, source?.snippet, source?.extract, source?.fullArticleText, source?.text].filter(Boolean);
    const results = [];
    const cells = line => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(v => clean(v.replace(/\*\*/g, '')));
    for (const table of tables) {
        const lines = String(table).split('\n');
        for (let i = 0; i < lines.length - 1; i++) {
            if (!/^\s*\|/.test(lines[i]) || !/^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) continue;
            const header = cells(lines[i]).map(v => v.toLowerCase());
            const ci = header.findIndex(x => /^(company|developer|provider|organization|organisation)$/.test(x));
            const mi = header.findIndex(x => /^(model|model name|ai model)$/.test(x));
            const di = header.findIndex(x => /^(release|release date|launch date|announced|announcement date)$/.test(x));
            const fi = header.findIndex(x => /^(focus|purpose|use case|specialization|specialisation)$/.test(x));
            if (ci < 0 || mi < 0 || di < 0) continue;
            for (let j = i + 2; j < lines.length && /^\s*\|/.test(lines[j]); j++) {
                const row = cells(lines[j]);
                const company = normalizeCompanyCandidate(row[ci]), model = clean(row[mi]), date = row[di], focus = row[fi] || missing;
                if (!isValidCompanyName(company) || !isValidProductName(model) || !dateRange(date)) continue;
                results.push({ company, model, date, focus: focus.length <= 240 ? focus : 'See cited source', announcement: /announc/.test(header[di]) });
            }
        }
    }
    return results;
}

export function wantsModelReleaseTable(message = '') {
    const text = clean(message);
    return /\b(?:table|tabular|columns?)\b/i.test(text) &&
        /\b(?:latest|recent|new|releases?|released|launch(?:ed|es)?)\b/i.test(text) &&
        /\b(?:AI\s+models?|language\s+models?|LLMs?|foundation\s+models?)\b/i.test(text);
}
export function buildModelReleaseTable(draft, sources, scope = {}) {
    const proposed = draftNames(draft);
    const rows = new Map();
    const score = x => (x.date !== missing ? 2 : 0) + (x.focus !== missing ? 1 : 0) + (!x.announcement ? 4 : 0);
    const addRow = row => {
        const key = clean(row.company + ' ' + row.model).toLowerCase();
        const old = rows.get(key);
        if (!old) { rows.set(key, row); return; }
        if (old.announcement === row.announcement) {
            const x = dateRange(old.date), y = dateRange(row.date);
            if (old.conflictIds || (x && y && (x.end < y.start || y.end < x.start))) {
                rows.set(key, { ...old, conflictIds: [...new Set([...(old.conflictIds || [old.id]), row.id])] });
                return;
            }
        }
        if (score(row) > score(old)) rows.set(key, row);
    };
    const direct = new RegExp('^(?:\\s*(?:on|in)\\s+' + DATE + '[, ]+)?([\\p{L}][\\p{L}\\p{N}.&-]*(?:\\s+[\\p{L}][\\p{L}\\p{N}.&-]*){0,3}?)\\s+(?:(?:has|officially|just|recently|today)\\s+)*(' + EVENT + ')\\s+(?:(?:its|the|a|new|latest)\\s+)*(?!(?:in|on|at|to|for|with|from|by|of|that|which|who|when|where|have|has|had|was|were|is|are|been)(?=\\s|$))(.+?)(?=\\s+(?:on|in|for|with|designed|focused|optimized|built|which|that|to\\s+help|to\\s+rival)\\b|[,;.!?](?=\\s|$)|$)', 'iu');
    for (const [index, source] of (sources || []).entries()) {
        const id = srcId(source, index);
        if (scope.freshIds && !scope.freshIds.includes(id)) continue;
        for (const row of sourceTableRows(source)) if (knownDateFits(row.date, scope)) addRow({ ...row, id });
        for (const sentence of sentences(source)) {
            const candidates = proposed.filter(row => row.ids.includes(id));
            const matched = !staleOrSpeculative.test(sentence) && direct.exec(sentence);
            if (matched) candidates.push({ company: normalizeCompanyCandidate(matched[1]), model: clean(matched[3]), ids: [id] });
            for (const candidate of candidates) {
                const company = normalizeCompanyCandidate(candidate.company);
                const { model } = candidate;
                if (!isValidCompanyName(company) || !isValidProductName(model)) continue;
                const details = eventForNames(sentence, company, model);
                if (!details || !knownDateFits(details.date, scope)) continue;
                addRow({ company, model, id, ...details });
            }
        }
    }
    // Newest per company: an older (or undated) model from a company
    // with a newer dated model is superseded, not a second row.
    // Conflicting-date rows stay, since no winner is established.
    const byCompany = new Map();
    for (const row of rows.values()) {
        const key = clean(row.company).toLowerCase();
        const group = byCompany.get(key) || [];
        group.push(row);
        byCompany.set(key, group);
    }
    const newestPerCompany = [...byCompany.values()].flatMap(group => {
        const dated = group.filter(row => dateRange(row.date));
        if (!dated.length) return [group.sort((a, b) => score(b) - score(a))[0]];
        const newestStart = Math.max(...dated.map(row => dateRange(row.date).start));
        return dated.filter(row => dateRange(row.date).start === newestStart || row.conflictIds);
    });
    const items = newestPerCompany.sort((a, b) => (dateRange(b.date)?.start || 0) - (dateRange(a.date)?.start || 0)).slice(0, 10);
    if (!items.length) return { text: 'I could not verify a model release with the company and model name together in the qualifying sources. I will not invent release dates or model names.', count: 0 };
    const lines = ['| Company | Model | Focus | Release |', '|---|---|---|---|'];
    for (const row of items) {
        const release = row.conflictIds ? 'Conflicting dates' : row.announcement ? (row.date === missing ? 'Announced; date not stated' : 'Announced ' + row.date) : row.date;
        const citations = (row.conflictIds || [row.id]).map(id => '[' + id + ']').join(' ');
        lines.push('| ' + esc(row.company) + ' | ' + esc(row.model) + ' | ' + esc(row.focus) + ' | ' + esc(release) + ' ' + citations + ' |');
    }
    if (items.some(x => x.date === missing)) lines.push('', '*Not stated* means the source reports the event but does not give its release date. Publication dates are not release dates.');
    if (items.some(x => x.conflictIds)) lines.push('', 'Conflicting dates are shown without picking an unsupported winner.');
    if (items.some(x => x.announcement)) lines.push('', 'An announcement does not establish general availability.');
    return { text: lines.join('\n'), count: items.length };
}

export function auditSourceRecords(sources = []) {
    return sources.slice(0, 8).map((s, i) => ({
        id: srcId(s, i),
        title: clean(s?.title).slice(0, 200),
        description: clean(s?.description || s?.snippet).slice(0, 600),
        text: clean(s?.text || s?.extract || s?.fullArticleText).slice(0, 1200),
        date: clean(s?.dateLabel || s?.date), url: clean(s?.url)
    }));
}
export function auditClaimUnits(answer = '') {
    const units = String(answer || '').trim().split(/\n+|(?<=[.!?;])\s+(?=[A-Z0-9])/)
        .map(x => clean(x.replace(/^(?:[-*•]|\d+[.)])\s+/, ''))).filter(Boolean);
    return { claims: units.slice(0, 20).map((claim, index) => ({ id: index + 1, claim })), omitted: Math.max(0, units.length - 20) };
}
export function renderClaimLedger(raw, answer, sources = [], checkBinding = () => true) {
    const records = auditSourceRecords(sources);
    const { claims, omitted } = auditClaimUnits(answer);
    let parsed = null;
    const fence = String.fromCharCode(96).repeat(3);
    let body = String(raw || '').trim();
    if (body.startsWith(fence) && body.endsWith(fence)) body = body.slice(3, -3).replace(/^json\s*/i, '').trim();
    try { parsed = JSON.parse(body); } catch {}
    const rows = claims.map(unit => {
        const proposed = Array.isArray(parsed?.claims) ? parsed.claims.find(x => Number(x?.claimId) === unit.id) : null;
        let status = ['supported', 'conflicting', 'unsupported'].includes(proposed?.status) ? proposed.status : 'unsupported';
        const evidence = (Array.isArray(proposed?.evidence) ? proposed.evidence : []).slice(0, 3).map(item => {
            const record = records.find(s => s.id === Number(item?.sourceId));
            const quote = clean(item?.quote);
            return record && quote.length >= 12 && [record.title, record.description, record.text].some(p => p.includes(quote))
                ? { quote, sourceId: record.id } : null;
        }).filter(Boolean);
        if (status !== 'unsupported' && (!evidence.length || !checkBinding(unit.claim, evidence, status))) status = 'unsupported';
        return { ...unit, status, evidence: status === 'unsupported' ? [] : evidence };
    });
    const agree = rows.length && rows.every(r => r.status === 'supported') && !omitted;
    const conflict = rows.some(r => r.status === 'conflicting');
    const someSupported = rows.some(r => r.status === 'supported');
    const verdict = agree ? 'agree' : conflict ? 'disagree' : someSupported ? 'minor_differences' : 'reviewed';
    const label = agree ? 'Agree' : conflict ? 'Disagree' : someSupported ? 'Minor differences' : 'Inconclusive';
    const statusLabel = { supported: 'Supported', unsupported: 'Unsupported', conflicting: 'Conflicting' };
    const lines = ['**Verdict:** ' + label, '', '**Evidence ledger**', '', '| Claim | Verdict | Evidence |', '|---|---|---|'];
    for (const row of rows) {
        const quote = row.evidence.map(e => '“' + esc(e.quote) + '” [' + e.sourceId + ']').join('; ');
        lines.push('| ' + esc(row.claim) + ' | ' + statusLabel[row.status] + ' | ' + (quote || 'No supporting passage verified.') + ' |');
    }
    if (omitted) lines.push('', omitted + ' additional claim units were not audited in this request.');
    lines.push('', '**Corrected version**', '');
    for (const row of rows) {
        if (row.status === 'supported') lines.push('- ' + esc(row.claim) + ' ' + row.evidence.map(e => '[' + e.sourceId + ']').join(' '));
        if (row.status === 'conflicting') lines.push('- The evidence instead states: ' + row.evidence.map(e => '“' + esc(e.quote) + '” [' + e.sourceId + ']').join('; '));
    }
    if (!someSupported && !conflict) lines.push('No corrected factual version can be verified from the available passages.');
    if (rows.some(r => r.status === 'unsupported')) lines.push('', 'Unsupported means the available evidence did not establish the claim; it does not by itself prove the claim false.');
    return { text: lines.join('\n'), verdict };
}
