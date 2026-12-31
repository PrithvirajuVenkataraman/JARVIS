import { BM25Index } from './bm25.js';
import { INTEGRATIONS } from '../../app/integrations/registry.js';
import { isRegionalToolLookup } from '../../app/frontend-routing.js';
import { isLocationDependentQuery, normalizeUserLocation } from './user-location.js';

// ISO country names are generated locally by ICU. No geocoding or device access.
const ISO = 'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(' ');
export const INTEGRATION_COUNTRY_CODES = Object.freeze(ISO);
const names = new Intl.DisplayNames(['en'], { type: 'region' });
const countryAliases = new Map(ISO.map(code => [names.of(code).toLowerCase(), code]));
for (const [alias, code] of Object.entries({
    germany: 'DE', german: 'DE', deutschland: 'DE',
    india: 'IN', indian: 'IN',
    japan: 'JP', japanese: 'JP', tokyo: 'JP',
    usa: 'US', 'united states': 'US', american: 'US', 'u.s.': 'US', 'new york': 'US', california: 'US',
    uk: 'GB', britain: 'GB', 'great britain': 'GB', england: 'GB', london: 'GB', manchester: 'GB',
    france: 'FR', french: 'FR', paris: 'FR', lyon: 'FR',
    canada: 'CA', canadian: 'CA', toronto: 'CA', ontario: 'CA', quebec: 'CA', ottawa: 'CA',
    singapore: 'SG', singaporean: 'SG',
    'south korea': 'KR', seoul: 'KR',
    'north korea': 'KP',
    russia: 'RU', vietnam: 'VN', australia: 'AU', sydney: 'AU', 'new zealand': 'NZ', dubai: 'AE', uae: 'AE',
    'ஜெர்மனி': 'DE', 'இந்தியா': 'IN', 'ஜப்பான்': 'JP', 'அமெரிக்கா': 'US', 'இங்கிலாந்து': 'GB', 'சிங்கப்பூர்': 'SG', 'பிரான்ஸ்': 'FR'
})) countryAliases.set(alias, code);

const regionAliases = new Map([
    ['queensland', 'AU-QLD'], ['new south wales', 'AU-NSW'], ['victoria australia', 'AU-VIC'], ['australian victoria', 'AU-VIC'], ['datavic', 'AU-VIC'],
    ['tamil nadu', 'IN-TN'], ['tamilnadu', 'IN-TN'], ['தமிழ்நாடு', 'IN-TN'], ['தமிழகம்', 'IN-TN'],
    ['chennai', 'IN-TN'], ['சென்னை', 'IN-TN'],
    ['madurai', 'IN-TN'], ['மதுரை', 'IN-TN'],
    ['coimbatore', 'IN-TN'], ['கோயம்புத்தூர்', 'IN-TN'], ['கோவை', 'IN-TN'],
    ['tiruchirappalli', 'IN-TN'], ['trichy', 'IN-TN'], ['திருச்சி', 'IN-TN'],
    ['salem', 'IN-TN'], ['tirunelveli', 'IN-TN'], ['thanjavur', 'IN-TN'], ['vellore', 'IN-TN'], ['erode', 'IN-TN'], ['kanchipuram', 'IN-TN']
]);
for (const entry of INTEGRATIONS) {
    if (entry.enabled && entry.requiredRegion) for (const alias of entry.regionAliases || []) regionAliases.set(alias, entry.requiredRegion);
}

function includesName(query, name) {
    const pattern = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^\\p{L}\\p{N}])${pattern}(?=$|[^\\p{L}\\p{N}])`, 'iu').test(query);
}

// One longest-first alternation instead of ~300 unicode-lookbehind regexes:
// compiling those on first use cost ~1s of cold-start research budget.
const escapeName = name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const countryExpression = new RegExp(`(?<![\\p{L}\\p{N}])(?:${[...countryAliases.keys()].sort((a, b) => b.length - a.length)
    .map(escapeName).join('|')})(?![\\p{L}\\p{N}])`, 'giu');
const regionMatchers = [...regionAliases].map(([alias, region]) => ({
    region, expression: new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeName(alias)}(?=$|[^\\p{L}\\p{N}])`, 'iu')
}));
const countryCodes = new Set(ISO);
const ambiguousCodes = new Set(['AM', 'AS', 'AT', 'BE', 'BY', 'DO', 'IN', 'IS', 'IT', 'ME', 'MY', 'NO', 'SO', 'TO']);
const codeContext = /\b(?:country|countries|compare|versus|vs|gdp|population|inflation|eurostat|postcode|weather|forecast|sunrise|sunset)\b/i;
const usStates = new Set('AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC'.split(' '));

export function nwsArea(query) {
    const codes = [...query.matchAll(/\b[A-Z]{2}\b/g)].map(m => m[0]).filter(code => usStates.has(code));
    return codes.length === 1 ? codes[0] : '';
}

export function extractIntegrationGeography(text = '') {
    const query = String(text).normalize('NFKC');
    const countries = new Set();
    const regions = new Set();
    const occupied = [];
    for (const match of query.matchAll(countryExpression)) {
        const code = countryAliases.get(match[0].toLowerCase());
        if (code) occupied.push({ start: match.index, end: match.index + match[0].length, code });
    }
    for (const span of occupied.sort((a, b) => a.start - b.start)) countries.add(span.code);
    // Uppercase US is an explicit country abbreviation; lowercase 'us' is a pronoun.
    if (/\bUS\b/.test(query)) countries.add('US');
    const state = /\b(?:NWS|NOAA|national weather service|US|United States|USA)\b/i.test(query)
        && /\b(?:NWS|weather|alerts?|warnings?|forecast)\b/i.test(query) && nwsArea(query);
    if (state) countries.add('US');
    if (codeContext.test(query)) {
        for (const { 0: code, index } of query.matchAll(/\b[A-Z]{2}\b/g)) {
            if (code === state || !countryCodes.has(code)) continue;
            const preceding = query.slice(0, index);
            if (!ambiguousCodes.has(code) || /\b(?:country(?: code)?|compare)\s*[:=]?\s*$/iu.test(preceding)) countries.add(code);
        }
    }
    if (!countries.size && (/\b(?:pincode|pin\s*code|ifsc|mospi|esankhyiki)\b/i.test(query) || /\b[A-Z]{4}0[A-Z0-9]{6}\b/.test(query))) {
        countries.add('IN');
    }
    if (!countries.size && /\b(?:uk\s+postcode|[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/i.test(query)) {
        countries.add('GB');
    }
    for (const { region, expression } of regionMatchers) {
        if (expression.test(query)) {
            regions.add(region);
            countries.add(region.slice(0, 2));
        }
    }
    if (countries.has('AU') && includesName(query, 'victoria')) regions.add('AU-VIC');
    return { countries: [...countries], regions: [...regions] };
}

export function resolveIntegrationGeography(query, context = {}) {
    const routerGeo = context.routerIntegration?.geography;
    if (routerGeo && (routerGeo.countries?.length || routerGeo.regions?.length)) {
        return { countries: [...routerGeo.countries], regions: [...routerGeo.regions], source: routerGeo.source || 'query' };
    }
    const explicit = extractIntegrationGeography(query);
    if (explicit.countries.length || explicit.regions.length) return { ...explicit, source: 'query' };
    if (/\b(?:there|that country|these countries|same country|compare|what about|and what|its|their|that state)\b|அங்கே|அந்த நாடு/i.test(query)) {
        const turns = (Array.isArray(context.conversationHistory) ? context.conversationHistory : [])
            .filter(t => t?.role === 'user' || t?.user)
            .slice(-6)
            .reverse();
        for (const turn of turns) {
            const geo = extractIntegrationGeography(typeof turn.content === 'string' ? turn.content : turn.user || turn.text || '');
            if (geo.countries.length || geo.regions.length) return { ...geo, source: 'conversation' };
        }
    }
    const selected = extractIntegrationGeography(context.geographicPreference || '');
    if (selected.countries.length || selected.regions.length) return { ...selected, source: 'preference' };
    const usesRegion = isRegionalToolLookup(query);
    if (context.locationAuthorized === true && (typeof context.locationDependent === 'boolean' ? context.locationDependent : (usesRegion || isLocationDependentQuery(query)))) {
        const location = context.userLocation;
        const device = extractIntegrationGeography([location?.country, location?.state, location?.city].filter(Boolean).join(' '));
        if (device.countries.length || device.regions.length) return { ...device, source: 'authorized_device' };
    }
    if (usesRegion) {
        const coarse = normalizeUserLocation(context.deviceRegion);
        const region = extractIntegrationGeography([coarse?.country, coarse?.state].filter(Boolean).join(' '));
        if (region.countries.length || region.regions.length) return { ...region, source: 'authorized_device' };
    }
    return { countries: [], regions: [], source: 'global' };
}

export function integrationGeographyLabel(geography) {
    if (!geography) return '';
    const regions = geography.regions.map(code => [...regionAliases].find(([, value]) => value === code)?.[0]).filter(Boolean);
    return [...regions, ...geography.countries.map(code => names.of(code))].join(', ');
}

// Semantic category detectors (lightweight regex + domain cues)
const categories = {
    programming: /\b(?:docs?|documentation|api|sdk|reference|timeout|library|framework|wrangler|durable\s+objects|runes|\$state|\$derived|islands|package|dependencies|repo|repository|open\s*source|github|gitlab|rubygems|packagist|open[-\s]vsx|stack\s*(?:overflow|exchange)|error|exception|crate|rust|crates\.io|svelte|astro|azure|aws|cloudflare|openai)\b/i,
    ai_ml: /\b(?:hugging\s*face|huggingface|open\s*weights|model\s*card|llm|transformer|embedding|codex|openai)\b/i,
    security: /\b(?:cve|vulnerability|vulnerabilities|advisory|osv|security\s+audit|deps\.dev|scorecard)\b/i,
    academic: /\b(?:hal\s+(?:research|archive|open\s+science)|datacite|openalex|doaj|zenodo|opencitations|datasets?|doi|academic\s+(?:papers?|publications?|research)|peer[\s-]reviewed|open\s+access\s+journal|citation\s+count|research\s+papers?|europe\s*pmc)\b|ஆய்வுக் கட்டுரை|ஆய்வு/i,
    medical: /\b(?:clinical\s+(?:trials?|studies)|clinicaltrials|recruiting\s+trials?|openfda|fda|rxnorm|rxcui|drug\s+label|medication|pharmacology|side\s+effects|dosage|indications|ontology|mondo|doid|who\s+health|health\s+indicator|public\s+health|europe\s*pmc)\b|மருத்துவ.*ஆய்வு|maruthuva.*aaivu/i,
    biology: /\b(?:inaturalist|uniprot|protein|rcsb|pdb|crystal\s+structure|gene|ontology|species|taxonomy|organism)\b/i,
    chemistry: /\b(?:pubchem|chemical|compound|molecular\s+formula|molecular\s+weight|smiles)\b/i,
    earthquakes: /\b(?:earthquakes?|usgs|seismic|tremor|aftershock|magnitude)\b|நிலநடுக்கம்|nilana[dt]ukkam/i,
    astronomy: /\b(?:nasa|space|astronomy|spaceflight|launch|rocket|satellite|asteroid|comet|neo|jpl|sbdb|images?|footage|nebula|galaxy|moon|mars|sunrise|sunset|twilight|solar\s+noon)\b/i,
    weather: /\b(?:weather|forecast|rainfall|flood|nws|noaa|nina|bbk|met\s+norway|nea|sunrise|sunset|warnings?)\b|வானிலை|மழை/i,
    government: /\b(?:mospi|esankhyiki|cpi|consumer\s+price\s+index|inflation|iip|industrial\s+production|gsdp|gross\s+state\s+domestic\s+product|state\s+gdp|federal\s+register|gov\.uk|open\s+canada|open\s+data|passport\s+renewal|eurostat|us\s+treasury|sec\s+edgar|parliament|executive\s+order|regulations?|civil\s+warning)\b|பணவீக்கம்|மாநில மொத்த உள்நாட்டு உற்பத்தி|panaveekkam/i,
    economics: /\b(?:gdp|gross\s+domestic|population|world\s+bank|imf|inflation|hicp|eurostat|treasury|national\s+debt|bank\s+of\s+canada|policy\s+interest\s+rate|sec\s+edgar|10-k|10-q|ifsc|economic\s+outlook|fiscal)\b|ஜிடிபி|மக்கள் தொகை/i,
    geography: /\b(?:pincode|pin\s*code|post\s+office|postcode|commune|department|postal\s+code|zip\s+code)\b/i,
    india_services: /\b(?:pincode|pin\s*code|post\s+office|india\s*post|ifsc|micr|upi|rtgs|neft|imps)\b|\b[A-Z]{4}0[A-Z0-9]{6}\b/i,
    tamil_culture: /\b(?:classical texts|tamil\s+(?:literature|history|meaning|dictionary|word|wiki|temple|heritage)|dynasty|temple|epic)\b|திருக்குறள்|சங்க|தமிழ்|அகராதி|பொருள்/i,
    indian_classical_music: /\b(?:raga|ragam|raaga|carnatic|hindustani|melakarta|janya|arohanam|avarohanam|swara|swaram|swarangal|tala|talam|thalam|adi\s+tala|rupaka|chapu)\b|ராகம்|தாளம்|ஸ்வரம்|இசை/i,
    music_discovery: /\b(?:song|songs|track|album|singer|composer|music|playlist|itunes|listenbrainz|audio\s+preview|royalty\s*free\s*music|openverse|creative\s+commons\s+audio|internet\s+archive)\b|பாடல்|இசை/i,
    music_theory: /\b(?:scale|chord|transpose|circle\s+of\s+fifths|midi|music\s+theory|interval|progression|key|bpm|tempo|metronome|swara|tala|melakarta)\b|இசை|ஸ்வரம்|தாளம்/i,
    video: /\b(?:video|videos|footage|documentary|peertube|sepiasearch|tutorial\s+video|youtube|vimeo|tv\s+show|television|nasa\s+video|wikimedia\s+commons)\b|வீடியோ/i,
    biodiversity: /\b(?:gbif|taxonomy|taxonomic|scientific\s+name|species|biodiversity|flora|fauna)\b/i,
    books_education: /\b(?:books?|author|isbn|open\s+library|literature|poems?|poetry|verses?|stanza|novels?|sonnet|encyclopedia|thirukkural|wikidata|wikimedia\s+commons)\b|புத்தகம்|நூல்|கவிதை/i,
    entertainment: /\b(?:tvmaze|tv\s+show|television\s+(?:show|series)|episodes?|anime|manga|anilist)\b/i,
    food_nutrition: /\b(?:food\s+hygiene|hygiene\s+rating|nutrition|calories|protein|ingredients?|food\s+product|barcode|open\s+food\s+facts|recipe|recipes|dish|cooking|dish|cuisine)\b|உணவு|சமையல்/i
};

// Multilingual & Tanglish gloss expansion (helps local lexical retrieval without paid translation)
const SYNONYM_GLOSSES = [
    [/ஆய்வு|ஆராய்ச்சி|aaivu|maruthuva/i, ' academic research clinical trials medical studies '],
    [/மருத்துவ/i, ' medical clinical trials drug '],
    [/நிலநடுக்கம்|nilanadukkam|nilatukkam/i, ' earthquake seismic tremor usgs '],
    [/பணவீக்கம்/i, ' inflation cpi mospi consumer price index '],
    [/ஜிடிபி/i, ' gdp economic output world bank '],
    [/மக்கள் தொகை/i, ' population world bank '],
    [/திருக்குறள்|tirukkural/i, ' thirukkural classical tamil wikisource '],
    [/\b(poems?|poetry|verses?|stanza|sonnet|novels?)\b|கவிதை/i, ' books literature author openlibrary '],
    [/தமிழ்|tamil\b/i, ' tamil wikisource wikipedia wiktionary '],
    [/ராகம்|raagam|ragam/i, ' raga raaga twelveswaras carnatic hindustani '],
    [/தாளம்|thalam|talam/i, ' tala music theory '],
    [/ஸ்வரம்|swaram|swaras/i, ' swara melakarta music theory '],
    [/இசை|பாடல்|paattu/i, ' music song track itunes audio '],
    [/உணவு|சமையல்/i, ' nutrition food recipe open food facts '],
    [/\bpin\s*code\b/i, ' pincode india post '],
    [/\b10-k\b|\b10-q\b|\b8-k\b/i, ' sec edgar filing '],
    [/\bcve-\d{4}-\d+\b|\bvulnerability\b|\bsecurity advisory\b/i, ' osv vulnerability '],
    [/\b[A-Z]{4}0[A-Z0-9]{6}\b/, ' ifsc razorpay india bank branch ']
];

const index = new BM25Index();
const tokenSets = new Map();
function tokenize(str) {
    return String(str || '').toLowerCase().replace(/[^a-z0-9\u0b80-\u0bff]+/g, ' ').trim().split(/\s+/).filter(t => t.length >= 2);
}
for (const entry of INTEGRATIONS) {
    const docText = `${entry.name} ${entry.keywords} ${entry.categories.join(' ')}`;
    index.addDocument(entry.id, docText);
    tokenSets.set(entry.id, new Set(tokenize(docText)));
}

// Lightweight typo/fuzzy similarity (character bigram overlap for terms len >= 4)
function fuzzyScore(queryTokens, entryTokens) {
    let bonus = 0;
    for (const qTok of queryTokens) {
        if (qTok.length < 4 || entryTokens.has(qTok)) continue;
        for (const eTok of entryTokens) {
            if (eTok.length < 4 || Math.abs(qTok.length - eTok.length) > 2) continue;
            if (eTok.startsWith(qTok.slice(0, 3)) || qTok.startsWith(eTok.slice(0, 3))) {
                let common = 0;
                for (let i = 0; i < qTok.length - 1; i++) {
                    if (eTok.includes(qTok.slice(i, i + 2))) common++;
                }
                if (common / Math.max(qTok.length - 1, 1) >= 0.65) {
                    bonus += 0.6;
                    break;
                }
            }
        }
    }
    return Math.min(2.5, bonus);
}

export const DEFAULT_SELECTION_WEIGHTS = Object.freeze({
    semantic: 1,
    fuzzy: 0.7,
    intent: 2,
    geography: 2.2,
    language: 0.4,
    authority: 1,
    health: 1,
    latency: 0.1
});

export function selectIntegrations(query, context = {}, options = {}) {
    if (process.env.JARVIS_INTEGRATIONS_ENABLED === 'false') return [];
    const text = String(query || '').normalize('NFKC').slice(0, 6000);
    if (!text.trim()) return [];
    const geo = resolveIntegrationGeography(text, context);
    const language = /[\u0b80-\u0bff]/.test(text) ? 'ta' : 'en';

    let expanded = text;
    for (const [pattern, gloss] of SYNONYM_GLOSSES) {
        if (pattern.test(text)) expanded += gloss;
    }
    if (/\b[A-Z]{4}0[A-Z0-9]{6}\b/.test(text)) expanded += ' ifsc';

    const routerCategories = Array.isArray(context.routerIntegration?.categories) ? context.routerIntegration.categories : [];
    const providerHint = String(context.routerIntegration?.providerHint || '').trim();
    const matchedCategories = routerCategories.length ? [...routerCategories]
        : Object.entries(categories).filter(([, regex]) => regex.test(expanded)).map(([name]) => name);
    // Explicit provider terms are declared by the registry, so new domains do not need a second keyword table.
    for (const entry of INTEGRATIONS) {
        if (entry.enabled && (entry.requiredTerms?.some(term => includesName(expanded, term)) || (entry.name.length >= 4 && includesName(text, entry.name.toLowerCase())))) {
            for (const category of entry.categories) if (!matchedCategories.includes(category)) matchedCategories.push(category);
        }
    }
    if (!matchedCategories.length && !providerHint) return [];

    const queryTokens = tokenize(expanded);
    const scores = new Map(index.search(expanded, { topK: INTEGRATIONS.length }).map(hit => [hit.doc.id, hit.score]));
    const weights = { ...DEFAULT_SELECTION_WEIGHTS, ...options.weights };
    const textLower = text.toLowerCase();
    const selected = [];

    for (const entry of INTEGRATIONS) {
        if (!entry.enabled) continue;
        const catOverlap = entry.categories.filter(c => matchedCategories.includes(c)).length;
        const named = entry.name.length >= 4 && includesName(text, entry.name.toLowerCase());
        const hinted = (providerHint && entry.id === providerHint) || named;
        if (!catOverlap && !hinted) continue;
        if (context.webMode === 'off' && entry.type !== 'local_compute') continue;

        // Declarative geographic & required-country filtering
        if (entry.coverage !== 'global' && geo.countries.length && !geo.countries.every(c => entry.countries.includes(c))) continue;
        if (entry.requiredCountry && !geo.countries.includes(entry.requiredCountry)) continue;
        if (entry.requiredRegion && (!geo.regions.includes(entry.requiredRegion) || geo.regions.some(region => !entry.regions.includes(region) && !entry.requiredRegion.startsWith(region + '-')))) continue;
        if (entry.coverage === 'country' && !entry.countries.length) continue;
        if (entry.id === 'eurostat' && geo.countries.length !== 1) continue;

        // Declarative country presence requirement when query is purely economic/stats without global cues
        if (entry.id === 'world-bank' && !geo.countries.length) continue;

        // Declarative brand/keyword gate (prevents Azure queries hitting AWS MCP, etc.)
        if (!hinted && (!routerCategories.length || entry.strictRequiredTerms) && Array.isArray(entry.requiredTerms) && entry.requiredTerms.length) {
            const hasTerm = entry.requiredTerms.some(term => textLower.includes(term.toLowerCase()))
                || (entry.id === 'razorpay-ifsc' && /\b[A-Z]{4}0[A-Z0-9]{6}\b/.test(text));
            if (!hasTerm) continue;
        }

        const health = options.health?.(entry.id);
        if (health?.blockedUntil > Date.now()) continue;

        const bm25 = scores.get(entry.id) || 0;
        const fuzzy = fuzzyScore(queryTokens, tokenSets.get(entry.id));
        const categoryBoost = catOverlap * 1.25;
        if (bm25 <= 0 && fuzzy <= 0 && !entry.requiredTerms && !entry.requiredCountry) continue;

        const geoMatch = geo.countries.some(c => entry.countries.includes(c))
            ? weights.geography + (geo.regions.some(r => entry.regions.includes(r)) ? 1.2 : 0)
            : 0;
        const langMatch = entry.languages.includes(language) ? weights.language : 0;
        const healthBonus = health?.lastSuccess ? weights.health : 0;
        const latencyPenalty = ((health?.latencyMs || entry.timeoutMs) / 1000) * weights.latency;

        const totalScore = (hinted ? 10 : 0) + (bm25 * weights.semantic)
            + (fuzzy * weights.fuzzy)
            + (categoryBoost * weights.intent)
            + weights.authority
            + geoMatch
            + langMatch
            + healthBonus
            - latencyPenalty;

        selected.push({
            id: entry.id,
            score: Number(totalScore.toFixed(4)),
            geography: geo,
            language,
            reason: fuzzy > 0 ? 'local_bm25_fuzzy_and_intent' : 'local_bm25_and_intent'
        });
    }

    return selected
        .sort((a, b) => b.score - a.score)
        .slice(0, Math.max(1, Math.min(5, options.limit || 3)));
}
