// Source-bound presentation for model release tables and claim audits.
// Never infer a release date from the publication date of a source.
const missing = 'Not stated';
const clean = value => String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
const esc = value => clean(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\[/g, '&#91;').replace(/\]/g, '&#93;').replace(/\|/g, '\\|');
const escapeRE = value => String(value).replace(/[.*+?^{}$()|[\]\\]/g, '\\$&');
const srcId = (source, index = 0) => {
    const id = Number(source?.id ?? source?.sourceId ?? source?.sourceNumber);
    return Number.isInteger(id) && id > 0 ? id : index + 1;
};
const passages = source => [source?.title, source?.description, source?.snippet, source?.extract, source?.fullArticleText, source?.text].filter(Boolean).map(clean);
const EVENT = '(?:released|releases|launched|launches|introduced|introduces|unveiled|unveils|announced|announces)';
const MONTH = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
const DATE = '(?:\\d{4}-\\d{2}-\\d{2}|' + MONTH + '\\.?\\s+(?:\\d{1,2}(?:st|nd|rd|th)?[,]?\\s+)?\\d{4}|\\d{1,2}\\s+' + MONTH + '\\.?\\s+\\d{4})';
const leadingDate = new RegExp('^\\s*(?:on|in)\\s+(' + DATE + ')[, ]+', 'i');
const staleOrSpeculative = /\b(?:rumou?red|reportedly|expected to|scheduled to|will (?:release|launch)|not (?:released|launched)|could (?:release|launch)|plans to)\b/i;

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
function isMeaningfulName(value) {
    return value && value.length <= 100 && !/^(?:an?|the|its|new|latest|AI|AI models?|models?|large language models?|not stated|unknown)$/i.test(value) && /[\p{L}\p{N}]/u.test(value);
}
function sentences(source) {
    return [...new Set(passages(source).flatMap(text => text.split(/(?<=[.!?])\s+(?=[A-Z])|[\r\n|]+/)).map(v => clean(v.replace(/\|/g, ' '))).filter(Boolean))];
}
function deriveDetails(sentence, endAt, verb) {
    const tail = sentence.slice(endAt);
    const date = tail.match(new RegExp('\\b(?:on|in)\\s+(' + DATE + ')\\b', 'i'))?.[1] || sentence.match(leadingDate)?.[1] || missing;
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
            const c = cleanName(row[company]), m = cleanName(row[model]);
            if (isMeaningfulName(c) && isMeaningfulName(m)) rows.push({ company: c, model: m, ids });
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
                const company = row[ci], model = row[mi], date = row[di], focus = row[fi] || missing;
                if (!isMeaningfulName(company) || !isMeaningfulName(model) || !dateRange(date)) continue;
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

const PROVIDERS = [
    { name: 'OpenAI', aliases: ['OpenAI'], domains: ['openai.com'], family: /^(?:GPT(?:[-\s]|$)|o\d(?:[-\s]|$)|ChatGPT(?:\s|$)|Sora(?:[-\s]|$)|Codex(?:[-\s]|$)|DALL[- ]?E(?:[-\s]|$))/i },
    { name: 'Google', aliases: ['Google', 'Google DeepMind', 'DeepMind'], domains: ['blog.google', 'google.com', 'deepmind.google', 'ai.google', 'research.google'], family: /^(?:Gemini|Gemma|Veo|Imagen|Lyria|Nano Banana|Genie|LearnLM)(?:[-\s]|$)/i },
    { name: 'Anthropic', aliases: ['Anthropic'], domains: ['anthropic.com', 'claude.com'], family: /^Claude(?:[-\s]|$)/i },
    { name: 'Meta', aliases: ['Meta', 'Meta AI'], domains: ['meta.com', 'ai.meta.com'], family: /^(?:Llama|SAM|Movie Gen)(?:[-\s]|$)/i },
    { name: 'Microsoft', aliases: ['Microsoft'], domains: ['microsoft.com'], family: /^(?:Phi|MAI)(?:[-\s]|$)/i },
    { name: 'xAI', aliases: ['xAI'], domains: ['x.ai'], family: /^Grok(?:[-\s]|$)/i },
    { name: 'Mistral AI', aliases: ['Mistral AI', 'Mistral'], domains: ['mistral.ai'], family: /^(?:Mistral|Mixtral|Codestral|Devstral|Pixtral|Magistral|Ministral)(?:[-\s]|$)/i },
    { name: 'DeepSeek', aliases: ['DeepSeek'], domains: ['deepseek.com'], family: /^DeepSeek(?:[-\s]|$)/i },
    { name: 'Alibaba', aliases: ['Alibaba', 'Alibaba Cloud'], domains: ['alibabacloud.com', 'qwen.ai'], family: /^Qwen(?:[-\s\d]|$)/i }
];
const providerFor = name => PROVIDERS.find(p => p.aliases.some(a => a.toLowerCase() === clean(name).toLowerCase()));
const canonicalCompany = name => providerFor(name)?.name || clean(name);
const companyKey = name => canonicalCompany(name).toLowerCase();
export function requestedModelCompanies(query) {
    if (!wantsModelReleaseTable(query)) return [];
    const text = clean(query);
    const candidates = [];
    // The named list is the scope, not a hint to search for only the first result.
    const list = text.match(/\b(?:released|launched|introduced|announced)?\s*(?:by|from|of)\s+(.+?)(?=\s+(?:in|during|between|since|as of|this year|last month|over the)\b|[?!;.]|$)/i)?.[1];
    if (list) for (const part of list.split(/\s*,\s*(?:and\s+)?|\s+(?:and|&)\s+/)) {
        const n = clean(part).replace(/\s+models?$/i, '');
        if (/^[\p{L}][\p{L}\p{N}.&-]*(?:\s+[\p{L}][\p{L}\p{N}.&-]*){0,3}$/u.test(n) && (providerFor(n) || /^[A-Z]/.test(n))) candidates.push(canonicalCompany(n));
    }
    if (!candidates.length) for (const p of PROVIDERS) if (p.aliases.some(a => new RegExp('(?:^|[^\\p{L}\\p{N}])' + escapeRE(a) + '(?=$|[^\\p{L}\\p{N}])', 'iu').test(text))) candidates.push(p.name);
    return [...new Set(candidates)].slice(0, 8);
}
export function modelReleaseSearchQueries(query, now = Date.now()) {
    const year = clean(query).match(/\b20\d{2}\b/)?.[0] || String(new Date(now).getUTCFullYear());
    return requestedModelCompanies(query).map(company => {
        const domain = providerFor(company)?.domains[0];
        return company + ' AI model releases announcements ' + year + (domain ? ' site:' + domain : '');
    });
}
function officialProvider(source, company) {
    const p = providerFor(company);
    if (!p) return false;
    try {
        const domain = new URL(source.url).hostname.toLowerCase();
        return p.domains.some(d => domain === d || domain.endsWith('.' + d));
    } catch { return false; }
}
function sourceMentionsCompany(source, company) {
    if (officialProvider(source, company)) return true;
    const aliases = providerFor(company)?.aliases || [company];
    const text = passages(source).join(' ');
    return aliases.some(a => new RegExp('(?:^|[^\\p{L}\\p{N}])' + escapeRE(a) + '(?=$|[^\\p{L}\\p{N}])', 'iu').test(text));
}
// Give each named provider a fair share of the existing source budget.
export function balanceModelReleaseSources(query, sources, limit = 18) {
    const companies = requestedModelCompanies(query);
    if (!companies.length) return sources.slice(0, limit);
    const groups = companies.map(c => sources.filter(s => sourceMentionsCompany(s, c))
        .sort((a,b) => Number(officialProvider(b,c)) - Number(officialProvider(a,c))));
    const seen = new Set(), selected = [];
    const take = s => {
        const key = s?.url || s?.id;
        if (s && key && !seen.has(key) && selected.length < limit) { seen.add(key); selected.push(s); }
    };
    for (let i = 0; i < Math.max(0, ...groups.map(g => g.length)); i++) for (const group of groups) take(group[i]);
    return selected;
}
function plausibleModel(company, model, official = false) {
    const value = clean(model);
    if (!isMeaningfulName(value) || value.split(/\s+/).length > 8 || /[!?;:]|\b(?:and|or|each|models?|between|despite|concerns|already|including|nearly|most|fewest|new|released|announced|retired|quarter|available|have|were|the|with)\b/i.test(value)) return false;
    const p = providerFor(company);
    return (p?.family.test(value) || (!p || official) && /^[\p{Lu}\d][\p{L}\p{N}.+_-]*(?:\s+[\p{Lu}\d][\p{L}\p{N}.+_-]*){0,5}$/u.test(value));
}
function plausibleCompany(company) {
    return !!providerFor(company) || (/^[\p{Lu}][\p{L}\p{N}.&-]*(?:\s+[\p{Lu}][\p{L}\p{N}.&-]*){0,3}$/u.test(company) && !/\b(?:Models?|Number|Three|Two|Four|It|They|Reportedly|According)\b/i.test(company));
}
function officialTitleRow(source, company) {
    if (!officialProvider(source, company)) return null;
    const title = clean(source.title).replace(/\s*[-|]\s*(?:OpenAI|Google(?: DeepMind)?|Anthropic|Claude|Meta|Microsoft|xAI|Mistral AI|DeepSeek|Alibaba Cloud)\s*$/i, '');
    const m = /^(?:introducing|announcing|launching|releasing)\s+(.+?)(?=\s*[:;–—]|\s+(?:for|with|is|our)\b|$)/i.exec(title)
        || /^(.+?)\s+(?:is now available|is here|now available)(?=$|[.!:])/i.exec(title);
    if (!m || !plausibleModel(company, m[1], true)) return null;
    return { company, model: clean(m[1]), date: missing, focus: missing, announcement: true };
}

export function buildModelReleaseTable(draft, sources, scope = {}) {
    const proposed = draftNames(draft);
    const rows = new Map();
    const companies = scope.companies || [];
    const requestedKeys = new Set(companies.map(companyKey));
    const score = x => (x.date !== missing ? 2 : 0) + (x.focus !== missing ? 1 : 0) + (!x.announcement ? 4 : 0);
    const addRow = row => {
        row = { ...row, company: canonicalCompany(row.company) };
        if (requestedKeys.size && row.date === missing && (!row.official || !row.inScopePublication)) return;
        if (!plausibleCompany(row.company) || !plausibleModel(row.company, row.model, row.official) || (requestedKeys.size && !requestedKeys.has(companyKey(row.company)))) return;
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
    const direct = new RegExp('^(?:\\s*(?:on|in)\\s+' + DATE + '[, ]+)?([\\p{L}][\\p{L}\\p{N}.&-]*(?:\\s+[\\p{L}][\\p{L}\\p{N}.&-]*){0,3}?)\\s+(?:(?:has|officially|just|recently|today)\\s+)*(' + EVENT + ')\\s+(?:(?:its|the|a|new|latest)\\s+)*(.+?)(?=\\s+(?:on|in|for|with|designed|focused|optimized|built|which|that)\\b|[,;.!?](?=\\s|$)|$)', 'iu');
    for (const [index, source] of (sources || []).entries()) {
        const id = srcId(source, index);
        const publicationValue = source.publishedAt || source.publishedDate || source.date || source.dateLabel || '';
        const published = Date.parse(publicationValue);
        const inScopePublication = Number.isFinite(published) && published <= (scope.now || Date.now()) &&
            (!scope.yearScope || new Date(published).getUTCFullYear() === scope.yearScope) && (!scope.cutoff || published >= scope.cutoff);
        if (scope.freshIds && !scope.freshIds.includes(id)) continue;
        for (const row of sourceTableRows(source)) if (knownDateFits(row.date, scope)) addRow({ ...row, id, official: officialProvider(source, row.company), inScopePublication });
        for (const company of companies.length ? companies : PROVIDERS.map(p => p.name)) {
            const row = officialTitleRow(source, company);
            if (row && inScopePublication) addRow({ ...row, id, official: true, inScopePublication });
        }
        for (const sentence of sentences(source)) {
            const candidates = proposed.filter(row => row.ids.includes(id));
            const matched = !staleOrSpeculative.test(sentence) && direct.exec(sentence);
            if (matched) candidates.push({ company: clean(matched[1]), model: clean(matched[3]), ids: [id] });
            for (const candidate of candidates) {
                const { company, model } = candidate;
                if (!isMeaningfulName(company) || !isMeaningfulName(model)) continue;
                const details = eventForNames(sentence, company, model);
                if (!details || !knownDateFits(details.date, scope)) continue;
                addRow({ company, model, id, ...details, official: officialProvider(source, company), inScopePublication });
            }
        }
    }
    const sorted = [...rows.values()].sort((a, b) => (dateRange(b.date)?.start || 0) - (dateRange(a.date)?.start || 0));
    const items = [];
    if (companies.length) {
        const groups = companies.map(c => sorted.filter(row => companyKey(row.company) === companyKey(c)));
        for (let i = 0; i < Math.max(0, ...groups.map(g => g.length)) && items.length < 10; i++) {
            for (const group of groups) if (group[i] && items.length < 10) items.push(group[i]);
        }
    } else items.push(...sorted.slice(0, 10));
    const missingCompanies = companies.filter(c => !items.some(row => companyKey(row.company) === companyKey(c)));
    if (!items.length && !companies.length) return { text: 'I could not verify a model release with the company and model name together in the qualifying sources. I will not invent release dates or model names.', count: 0 };
    const lines = ['| Company | Model | Focus | Release |', '|---|---|---|---|'];
    for (const row of items) {
        const release = row.conflictIds ? 'Conflicting dates' : row.announcement ? (row.date === missing ? 'Announced; date not stated' : 'Announced ' + row.date) : row.date;
        const citations = (row.conflictIds || [row.id]).map(id => '[' + id + ']').join(' ');
        lines.push('| ' + esc(row.company) + ' | ' + esc(row.model) + ' | ' + esc(row.focus) + ' | ' + esc(release) + ' ' + citations + ' |');
    }
    for (const company of missingCompanies) lines.push('| ' + esc(company) + ' | No verified model found | Not verified | Not verified |');
    if (missingCompanies.length) lines.push('', 'No qualifying model announcement was verified for: ' + missingCompanies.map(esc).join(', ') + '. This is an evidence gap, not a claim that these companies released nothing.');
    if (items.some(x => x.date === missing)) lines.push('', '*Not stated* means the source reports the event but does not give its release date. Publication dates are not release dates.');
    if (items.some(x => x.conflictIds)) lines.push('', 'Conflicting dates are shown without picking an unsupported winner.');
    if (items.some(x => x.announcement)) lines.push('', 'An announcement does not establish general availability.');
    return { text: lines.join('\n'), count: items.length, missingCompanies };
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
