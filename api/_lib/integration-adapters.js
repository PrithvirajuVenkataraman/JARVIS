import { mappedRequest, mappedRecords, localizedText } from './mapped-public-search.js';
// Adapters executed by the existing MCP executor. No independent orchestration loop.
import { scanDlp } from '../../app/dlp-engine.js';
import { getIntegration } from '../../app/integrations/registry.js';
import { nwsArea, resolveIntegrationGeography, selectIntegrations } from './integration-selector.js';
import { fetchPublicResource, isPublicWebUrl } from './public-web-url.js';
import { buildCacheKey, getCachedRAGEntry, setCachedRAGEntry, getKvConfig } from './distributed-cache.js';
import { createMemoryQuotaStore, createRedisQuotaStore } from './quota-store.js';
import { cleanSnippetText } from './snippet-sanitizer.js';
import { inspectPromptSecurity } from './prompt-guard.js';
import { inspectInputSafety } from './safety-guard.js';
import { isLocationDependentQuery } from './user-location.js';
import { earthquakeArguments, earthquakeWindow, haversineKm } from './local-events.js';

const health = new Map();
const flights = new Map();
const instanceStore = createMemoryQuotaStore();
let sharedStore;
const USER_AGENT = 'JARVIS/1.0 (+https://github.com/PrithvirajuVenkataraman/JARVIS; support@jarvis-assistant.org)';

export function getIntegrationHealth(id) {
    return { ...(health.get(id) || { status: 'unknown', scope: 'warm_instance' }) };
}

export function resetIntegrationHealth() {
    health.clear();
    flights.clear();
    instanceStore.clear();
}

function quotaStore() {
    const config = getKvConfig();
    if (!config.enabled) return instanceStore;
    if (!sharedStore || sharedStore.url !== config.url || sharedStore.token !== config.token) {
        sharedStore = { ...config, store: createRedisQuotaStore(config) };
    }
    return sharedStore.store;
}

function clean(value, limit = 1200) {
    const text = String(value ?? '').slice(0, 24000);
    if (!inspectPromptSecurity(text).safe) return '';
    return cleanSnippetText(text).slice(0, limit);
}

function outboundQuery(value) {
    const input = String(value || '').trim();
    if (!input || input.length > 1200) throw new Error('A query of 1 to 1200 characters is required.');
    if (!inspectInputSafety(input, { channel: 'search' }).safe || !inspectPromptSecurity(input).safe) {
        throw new Error('Integration query blocked by the existing safety boundary.');
    }
    const scanned = scanDlp(input, { maskPii: true, redactCredentials: true });
    if (typeof scanned?.sanitizedText !== 'string' || scanned.truncatedScan) {
        throw new Error('Outbound privacy scan failed.');
    }
    return scanned.sanitizedText;
}

function source(title, url, snippet = '', extra = {}) {
    return isPublicWebUrl(url) && new URL(url).protocol === 'https:'
        ? { title: clean(title, 180), url, snippet: clean(snippet, 500), ...extra }
        : null;
}

function extractSearchTopic(query, stripWords = '') {
    const stop = new Set([
        'what', 'which', 'who', 'where', 'when', 'how', 'is', 'are', 'was', 'were',
        'find', 'search', 'lookup', 'look', 'up', 'show', 'tell', 'me', 'about',
        'the', 'a', 'an', 'of', 'in', 'for', 'on', 'with', 'to', 'from', 'info',
        'information', 'details', 'data', 'list', 'get', 'give', 'latest', 'recent',
        ...stripWords.split(/\s+/).filter(Boolean)
    ]);
    const cleaned = String(query || '')
        .replace(/[?.,!()"'`]/g, ' ')
        .split(/\s+/)
        .filter(tok => tok && !stop.has(tok.toLowerCase()))
        .join(' ')
        .trim();
    return cleaned || String(query || '').trim();
}

// Named places are resolved live through a geocoding data source at
// request time. No city/coordinate table is baked into production code:
// any place the source knows works, and unknown/ambiguous places fail
// honestly instead of silently using device coordinates.
function extractNamedPlacePhrase(query, options = {}) {
    const match = String(query || '').match(/\b(?:sunrise|sunset|solar noon|forecast|weather|aqi|air quality|pm2\.5|pm25|pm10|air pollution|earthquakes?|seismic|tremors?)\b[^?\n]*?\b(?:in|near|at|for)\s+(.+?)\s*[?.!]*$/iu);
    const rawPhrase = match ? match[1] : (options.allowBareTopic
        ? extractSearchTopic(query, 'air quality aqi pm2.5 pm25 pm10 pollution smog current live today now in near at for')
        : '');
    if (!rawPhrase) return '';
    const phrase = rawPhrase
        .replace(/\b(?:today|tomorrow|tonight|this morning|this evening|this week|right now|now)\b.*$/iu, '')
        .replace(/\s+/g, ' ').trim();
    if (!phrase || /^(?:me|here|my (?:location|area|city)|the (?:area|city))$/iu.test(phrase)) return '';
    return phrase.slice(0, 120);
}

function validCoordinateTarget(value) {
    const lat = Number(value?.lat ?? value?.latitude);
    const lon = Number(value?.lon ?? value?.longitude);
    if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180) return null;
    return { lat, lon, label: clean(value?.label || `${lat.toFixed(2)}, ${lon.toFixed(2)}`, 120) };
}

async function geocodeNamedPlace(query, options = {}) {
    const phrase = extractNamedPlacePhrase(query, options);
    if (!phrase) return null;
    const head = phrase.split(',')[0].trim();
    const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(head)}&count=10&language=en&format=json`;
    const response = await fetchPublicResource(url,
        { signal: options.signal, headers: { Accept: 'application/json', 'User-Agent': USER_AGENT } },
        { timeoutMs: 4000, maxBytes: 128000, fetchFn: options.fetchFn });
    if (!response.ok) return null;
    const data = await response.json().catch(() => null);
    const results = (Array.isArray(data?.results) ? data.results : [])
        .map(row => ({ row, target: validCoordinateTarget({
            lat: row?.latitude, lon: row?.longitude,
            label: [row?.name, row?.admin1, row?.country].filter(Boolean).join(', ')
        }) }))
        .filter(item => item.target && item.row?.name);
    if (!results.length) return null;
    const phraseLower = phrase.toLowerCase();
    const qualified = results.filter(({ row }) =>
        [row.admin1, row.country, row.country_code].some(part =>
            part && phraseLower.includes(String(part).toLowerCase())));
    const pool = qualified.length ? qualified : results;
    // Same place name in several countries with no qualifier in the
    // question is ambiguous: do not guess a country.
    const countries = new Set(pool.map(({ row }) => row.country_code).filter(Boolean));
    const sameName = pool.filter(({ row }) => String(row.name).toLowerCase() === head.toLowerCase());
    if (!qualified.length && sameName.length > 1 && countries.size > 1) return null;
    return pool[0].target;
}

function resolveCoordinateTarget(query, options = {}) {
    const resolved = validCoordinateTarget(options.resolvedCoordinateTarget);
    if (resolved) return resolved;
    // A named destination must be geocoded (async, in the executor);
    // never substitute authorized device coordinates for it.
    if (extractNamedPlacePhrase(query)) return null;
    if (options.locationAuthorized === true && (typeof options.locationDependent === 'boolean' ? options.locationDependent : isLocationDependentQuery(query))) {
        const { latitude: lat, longitude: lon } = options.userLocation || {};
        return validCoordinateTarget({ lat, lon, label: options.userLocation?.label });
    }
    return null;
}

const REMOTE_DOMAIN_ALLOWLIST = {
    'microsoft-learn': ['learn.microsoft.com'],
    'aws-knowledge': ['docs.aws.amazon.com', 'aws.amazon.com'],
    'cloudflare-docs': ['developers.cloudflare.com'],
    'openai-docs': ['developers.openai.com', 'platform.openai.com'],
    'svelte-mcp': ['svelte.dev'],
    'astro-docs-mcp': ['docs.astro.build'],
    'huggingface-mcp': ['huggingface.co'],
    twelveswaras: ['twelveswaras.com']
};

function collectRemoteSources(result, fallback) {
    const found = [];
    const seen = new Set();
    const visit = (node, depth = 0) => {
        if (!node || depth > 7 || found.length >= 8) return;
        if (typeof node === 'string') {
            for (const match of node.matchAll(/https:\/\/[^\s<>"\\)\]]+/g)) {
                if (found.length >= 8) break;
                const url = match[0].replace(/[.,;]+$/, '');
                if (!seen.has(url)) {
                    const item = source(fallback.name, url);
                    if (item) { seen.add(url); found.push(item); }
                }
            }
            for (const hfMatch of node.matchAll(/hf:\/\/(models|datasets|spaces)\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?)/g)) {
                if (found.length >= 8) break;
                const prefix = hfMatch[1] === 'models' ? '' : `${hfMatch[1]}/`;
                const url = `https://huggingface.co/${prefix}${hfMatch[2]}`;
                if (!seen.has(url)) {
                    const item = source(`Hugging Face: ${hfMatch[2]}`, url);
                    if (item) { seen.add(url); found.push(item); }
                }
            }
            if (node.length < 100000) { try { visit(JSON.parse(node), depth + 1); } catch { /* Plain text. */ } }
        } else if (Array.isArray(node)) {
            node.slice(0, 30).forEach(item => visit(item, depth + 1));
        } else if (typeof node === 'object') {
            if (typeof node.url === 'string') {
                const item = source(node.title || node.name || fallback.name, node.url, node.content || node.snippet || node.how_to_hear);
                if (item && !seen.has(item.url)) { seen.add(item.url); found.push(item); }
            }
            for (const value of Object.values(node).slice(0, 30)) visit(value, depth + 1);
        }
    };
    visit(result);
    const domains = REMOTE_DOMAIN_ALLOWLIST[fallback.id] || [];
    return found.filter(item => domains.includes(new URL(item.url).hostname));
}

const WORLD_BANK_INDICATORS = [
    { match: /\b(?:population|people|inhabitants)\b|மக்கள் தொகை/i, code: 'SP.POP.TOTL', label: 'population', unit: 'persons' },
    { match: /\bgdp\s+per\s+capita\b/i, code: 'NY.GDP.PCAP.CD', label: 'GDP per capita', unit: 'current US dollars' },
    { match: /\bgdp\s+growth\b/i, code: 'NY.GDP.MKTP.KD.ZG', label: 'GDP growth (annual %)', unit: 'percent' },
    { match: /\binflation\b/i, code: 'FP.CPI.TOTL.ZG', label: 'CPI inflation (annual %)', unit: 'percent' },
    { match: /\b(?:gdp|economic output)\b|ஜிடிபி/i, code: 'NY.GDP.MKTP.CD', label: 'GDP (current US dollars)', unit: 'current US dollars' }
];

// ISO alpha-2 -> alpha-3 is resolved live from the World Bank country
// catalog at request time; no country table is baked into production.
async function resolveIso3Countries(iso2Codes, options = {}) {
    const codes = [...new Set((iso2Codes || []).map(c => String(c).toUpperCase()).filter(c => /^[A-Z]{2}$/.test(c)))];
    if (!codes.length) return {};
    const url = `https://api.worldbank.org/v2/country/${codes.join(';')}?format=json&per_page=${codes.length}`;
    const response = await fetchPublicResource(url,
        { signal: options.signal, headers: { Accept: 'application/json', 'User-Agent': USER_AGENT } },
        { timeoutMs: 4000, maxBytes: 128000, fetchFn: options.fetchFn });
    if (!response.ok) return {};
    const data = await response.json().catch(() => null);
    const rows = Array.isArray(data?.[1]) ? data[1] : [];
    return Object.fromEntries(rows
        .filter(row => /^[A-Z]{3}$/.test(row?.id || '') && /^[A-Z]{2}$/.test(row?.iso2Code || ''))
        .map(row => [row.iso2Code, row.id]));
}

export function buildIntegrationRequest(entry, query, options = {}) {
    const req = buildIntegrationRequestSpec(entry, query, options);
    return req.url;
}

export function buildIntegrationRequestSpec(entry, query, options = {}) {
    const q = String(query || '').trim();
    const spec = { url: '', method: 'GET', headers: { Accept: 'application/json', 'User-Agent': USER_AGENT }, body: undefined };

    if (entry.adapter === 'mapped-public-search') return mappedRequest(entry, q, spec, extractSearchTopic, options);
    if (entry.adapter === 'public-search-v2') {
        const u = new URL(entry.endpoint);
        u.searchParams.set(entry.search.queryParam, extractSearchTopic(q, entry.search.strip));
        for (const [key, value] of Object.entries(entry.search.params)) u.searchParams.set(key, value);
        spec.headers = { ...spec.headers, ...entry.requestHeaders };
        spec.url = u.href;
        return spec;
    }

    if (entry.id === 'datacite') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('query', q);
        u.searchParams.set('page[size]', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'openalex') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('search', extractSearchTopic(q, 'openalex papers studies articles literature research'));
        u.searchParams.set('per-page', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'europe-pmc') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('query', extractSearchTopic(q, 'europe pmc pmcid medical literature research'));
        u.searchParams.set('format', 'json');
        u.searchParams.set('pageSize', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'doaj') {
        const topic = extractSearchTopic(q, 'doaj open access journal articles');
        const u = new URL(`${entry.endpoint}${encodeURIComponent(topic)}`);
        u.searchParams.set('pageSize', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'zenodo') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('q', extractSearchTopic(q, 'zenodo dataset archive repository'));
        u.searchParams.set('size', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'opencitations') {
        const doi = q.match(/\b(10\.\d{4,9}\/[^\s,;)]+)/i)?.[1];
        if (!doi) throw new Error('A valid DOI (10.<registrant>/<suffix>) is required for OpenCitations.');
        spec.url = `${entry.endpoint}doi:${doi.split('/').map(part => encodeURIComponent(part)).join('/')}`;
        return spec;
    }
    if (entry.id === 'clinical-trials') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('query.term', q);
        u.searchParams.set('pageSize', '4');
        u.searchParams.set('format', 'json');
        u.searchParams.set('fields', 'NCTId,BriefTitle,OverallStatus,Condition,BriefSummary,StudyType,LastUpdatePostDate,LocationCountry');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'openfda') {
        const drug = extractSearchTopic(q, 'openfda fda drug label warnings dosage side effects medication');
        const safe = drug.replace(/[^a-zA-Z0-9\s-]/g, '').trim();
        if (!safe) throw new Error('Specify the drug label to look up.');
        const u = new URL(entry.endpoint);
        u.searchParams.set('search', `openfda.generic_name:"${safe}" OR openfda.brand_name:"${safe}"`);
        u.searchParams.set('limit', '3');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'rxnorm') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('name', extractSearchTopic(q, 'rxnorm rxcui drug ingredient nomenclature generic brand uses'));
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'pubchem') {
        const compound = extractSearchTopic(q, 'pubchem chemical compound molecule molecular formula weight smiles structure iupac properties');
        spec.url = `${entry.endpoint}${encodeURIComponent(compound)}/property/MolecularFormula,MolecularWeight,ConnectivitySMILES,IUPACName/JSON`;
        return spec;
    }
    if (entry.id === 'uniprot') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('query', extractSearchTopic(q, 'uniprot protein sequence gene organism'));
        u.searchParams.set('size', '4');
        u.searchParams.set('format', 'json');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'rcsb-pdb') {
        const pdbId = q.match(/\b([0-9][A-Za-z0-9]{3})\b/)?.[1]?.toUpperCase();
        if (!pdbId) throw new Error('Provide a 4-character PDB ID for RCSB PDB lookup.');
        spec.url = `${entry.endpoint}${pdbId}`;
        return spec;
    }
    if (entry.id === 'ebi-ols') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('q', extractSearchTopic(q, 'ebi ols ontology term definition'));
        u.searchParams.set('rows', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'who-gho') {
        const term = extractSearchTopic(q, 'who world health organization indicator statistic').replace(/['"]/g, '').split(/\s+/)[0] || 'mortality';
        const u = new URL(entry.endpoint);
        u.searchParams.set('$top', '5');
        u.searchParams.set('$filter', `contains(tolower(IndicatorName),'${term.toLowerCase()}')`);
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'osv-dev') {
        const ecoMatch = q.match(/\b(npm|pypi|crates\.io|cargo|go)\b/i)?.[1]?.toLowerCase();
        const ecosystem = ecoMatch === 'pypi' ? 'PyPI' : ecoMatch === 'cargo' || ecoMatch === 'crates.io' ? 'crates.io' : ecoMatch === 'go' ? 'Go' : 'npm';
        const topic = extractSearchTopic(q, 'osv cve vulnerability vulnerabilities advisory check security package npm pypi crates.io cargo go');
        const pkg = topic.split(/\s+/).find(word => /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]{2,80}$/i.test(word) && !['in', 'for', 'on'].includes(word.toLowerCase()));
        if (!pkg) throw new Error('Specify a package name to query OSV.dev vulnerabilities.');
        return {
            url: entry.endpoint,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': USER_AGENT },
            body: JSON.stringify({ package: { name: pkg, ecosystem } })
        };
    }
    if (entry.id === 'deps-dev') {
        const ecoMatch = q.match(/\b(npm|pypi|cargo|go|maven|nuget)\b/i)?.[1]?.toLowerCase() || 'npm';
        const pkg = extractSearchTopic(q, 'deps.dev dependencies versions license scorecard npm pypi cargo go maven nuget').split(/\s+/).find(t => t.length >= 2);
        if (!pkg) throw new Error('Specify a package name for deps.dev lookup.');
        spec.url = `${entry.endpoint}${ecoMatch}/packages/${encodeURIComponent(pkg)}`;
        return spec;
    }
    if (entry.id === 'github-repos') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('q', extractSearchTopic(q, 'github repositories repo open source stars'));
        u.searchParams.set('sort', 'stars');
        u.searchParams.set('per_page', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'stackexchange') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('order', 'desc');
        u.searchParams.set('sort', 'relevance');
        u.searchParams.set('q', extractSearchTopic(q, 'stackoverflow stack exchange'));
        u.searchParams.set('site', 'stackoverflow');
        u.searchParams.set('pagesize', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'crates-io') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('q', extractSearchTopic(q, 'crates.io rust crate cargo package'));
        u.searchParams.set('per_page', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'usgs-earthquakes') {
        const target = validCoordinateTarget(options.resolvedCoordinateTarget)
            || resolveCoordinateTarget(q, options);
        if (!target && (extractNamedPlacePhrase(q) || options.locationDependent === true)) {
            throw new Error('A location is needed for a local earthquake catalogue query.');
        }
        const route = options.route || options.precomputedRoute || null;
        const window = earthquakeWindow(q, route, {
            nowMs: Number(options.nowMs) || Date.now(),
            timeZone: options.timeZone || 'UTC'
        });
        const { radiusKm, minMagnitude } = earthquakeArguments(q, route);
        const u = new URL(entry.endpoint);
        u.searchParams.set('format', 'geojson');
        u.searchParams.set('limit', '20');
        u.searchParams.set('orderby', 'time');
        u.searchParams.set('starttime', new Date(window.startMs).toISOString());
        u.searchParams.set('endtime', new Date(window.endMs).toISOString());
        u.searchParams.set('minmagnitude', String(minMagnitude));
        if (target) {
            u.searchParams.set('latitude', String(target.lat));
            u.searchParams.set('longitude', String(target.lon));
            u.searchParams.set('maxradiuskm', String(radiusKm));
        }
        spec.url = u.href;
        spec.earthquakeTarget = target;
        spec.earthquakeWindow = window;
        spec.earthquakeRadiusKm = radiusKm;
        spec.earthquakeMinMagnitude = minMagnitude;
        return spec;
    }
    if (entry.id === 'nasa-media') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('q', extractSearchTopic(q, 'nasa images videos footage photos pictures'));
        u.searchParams.set('media_type', 'image,video');
        u.searchParams.set('page_size', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'spaceflight-news') {
        const u = new URL(entry.endpoint);
        const topic = extractSearchTopic(q, 'spaceflight news');
        if (topic && topic.toLowerCase() !== 'news') u.searchParams.set('search', topic);
        u.searchParams.set('limit', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'launch-library') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('limit', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'jpl-sbdb') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('sstr', extractSearchTopic(q, 'asteroid comet neo orbit jpl sbdb'));
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'met-norway' || entry.id === 'sunrise-sunset') {
        const coords = resolveCoordinateTarget(q, options);
        if (!coords) throw new Error('City or authorized coordinates required for weather/ephemeris lookup.');
        const u = new URL(entry.endpoint);
        u.searchParams.set('lat', String(coords.lat));
        u.searchParams.set(entry.id === 'met-norway' ? 'lon' : 'lng', String(coords.lon));
        if (entry.id === 'sunrise-sunset') u.searchParams.set('formatted', '0');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'imf-datamapper') {
        const geography = options.geography || resolveIntegrationGeography(q, options);
        const countries = geography.countries.map(c => options.iso3ByCountry?.[c]).filter(Boolean);
        if (!countries.length || countries.length !== geography.countries.length || countries.length > 3) throw new Error('Specify one to three supported countries for IMF DataMapper.');
        const indicator = /\binflation\b|\bcpi\b/i.test(q) ? 'PCPIPCH' : 'NGDP_RPCH';
        const currentYear = new Date().getUTCFullYear();
        const years = [...new Set(q.match(/\b(?:20\d\d)\b/g) || [String(currentYear - 1), String(currentYear), String(currentYear + 1)])].slice(0, 4);
        const u = new URL(`${entry.endpoint}${indicator}/${countries.slice(0, 3).join('/')}`);
        u.searchParams.set('periods', years.join(','));
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'india-post') {
        const pin = q.match(/\b([1-9]\d{5})\b/)?.[1];
        if (pin) {
            spec.url = `https://api.postalpincode.in/pincode/${pin}`;
        } else {
            const place = extractSearchTopic(q, 'india post pincode pin code post office district tamil nadu india').split(/\s+/)[0];
            if (!place) throw new Error('Provide an Indian 6-digit pincode or post office name.');
            spec.url = `https://api.postalpincode.in/postoffice/${encodeURIComponent(place)}`;
        }
        return spec;
    }
    if (entry.id === 'razorpay-ifsc') {
        const ifsc = q.toUpperCase().match(/\b([A-Z]{4}0[A-Z0-9]{6})\b/)?.[1];
        if (!ifsc) throw new Error('Provide a valid 11-character Indian IFSC code.');
        spec.url = `${entry.endpoint}${ifsc}`;
        return spec;
    }
    if (entry.id === 'wikimedia-commons' && /\b(?:video|videos|footage|documentary)\b/i.test(q)) {
        const u = new URL(entry.endpoint);
        const topic = extractSearchTopic(q, 'wikimedia commons video videos footage documentary openly licensed creative public domain');
        u.search = new URLSearchParams({
            action: 'query', generator: 'search', gsrnamespace: '6', gsrlimit: '4',
            gsrsearch: `${topic} filetype:video`, prop: 'imageinfo', iiprop: 'mime|url|extmetadata',
            iiextmetadatafilter: 'LicenseShortName|LicenseUrl|Artist', format: 'json', formatversion: '2'
        }).toString();
        spec.url = u.href;
        return spec;
    }
    if (['tamil-wikisource', 'tamil-wikipedia', 'tamil-wiktionary', 'wikimedia-commons'].includes(entry.id)) {
        const u = new URL(entry.endpoint);
        u.searchParams.set('action', 'query');
        u.searchParams.set('list', 'search');
        u.searchParams.set('srsearch', extractSearchTopic(q, 'tamil wikisource wikipedia wiktionary wikimedia commons meaning'));
        u.searchParams.set('format', 'json');
        u.searchParams.set('srlimit', '4');
        if (entry.id === 'wikimedia-commons') u.searchParams.set('srnamespace', '6');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'us-nws') {
        const u = new URL(entry.endpoint);
        const stateCode = nwsArea(q);
        if (!stateCode) throw new Error('Specify a U.S. state abbreviation for NWS active alerts.');
        u.searchParams.set('area', stateCode);
        spec.headers = { Accept: 'application/geo+json', 'User-Agent': USER_AGENT };
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'us-federal-register') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('per_page', '4');
        u.searchParams.set('conditions[term]', extractSearchTopic(q, 'federal register us rules notices'));
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'us-treasury') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('sort', '-record_date');
        u.searchParams.set('page[size]', '3');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'sec-edgar') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('q', extractSearchTopic(q, 'sec edgar 10-k 10-q 8-k filing filings'));
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'uk-gov-search') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('q', extractSearchTopic(q, 'gov.uk uk government united kingdom'));
        u.searchParams.set('count', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'uk-postcodes') {
        const pc = q.toUpperCase().match(/\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/)?.[1]?.replace(/\s+/g, '');
        if (!pc) throw new Error('Provide a valid UK postcode.');
        spec.url = `${entry.endpoint}${encodeURIComponent(pc)}`;
        return spec;
    }
    if (entry.id === 'uk-floods') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('_limit', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'nz-geonet') {
        // The feed is nationwide and recent, not a historical or city-specific search.
        const u = new URL(entry.endpoint);
        u.searchParams.set('MMI', '3');
        spec.headers.Accept = 'application/vnd.geo+json;version=2';
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'canada-opendata') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('q', extractSearchTopic(q, 'canada open data government datasets'));
        u.searchParams.set('rows', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.adapter === 'ckan-catalog' || entry.adapter === 'data-gov-catalog') {
        const u = new URL(entry.endpoint);
        const countryNames = entry.countries.map(code => new Intl.DisplayNames(['en'], { type: 'region' }).of(code));
        if (entry.requiredRegion) countryNames.push(...entry.keywords.split(' ').filter(word => !['open','government','data','dataset','catalogue'].includes(word)));
        const topic = extractSearchTopic(q, `open government datasets dataset catalogue catalog ${countryNames.join(' ')}`.toLowerCase());
        u.searchParams.set('q', topic);
        u.searchParams.set(entry.adapter === 'ckan-catalog' ? 'rows' : 'per_page', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'bank-of-canada') {
        const series = /\bpolicy|interest|target rate\b/i.test(q) ? 'V39079' : /\beur\b/i.test(q) ? 'FXEURCAD' : 'FXUSDCAD';
        spec.url = `${entry.endpoint}${series}/json?recent=4`;
        return spec;
    }
    if (entry.id === 'eurostat') {
        const geography = options.geography || resolveIntegrationGeography(q, options);
        const [euGeo] = geography.countries;
        if (geography.countries.length !== 1 || !entry.countries.includes(euGeo)) throw new Error('Specify one covered Eurostat country.');
        const u = new URL(entry.endpoint);
        u.searchParams.set('geo', euGeo === 'GR' ? 'EL' : euGeo);
        u.searchParams.set('coicop', 'CP00');
        u.searchParams.set('lastTimePeriod', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'france-geo') {
        const commune = extractSearchTopic(q, 'france french commune department postal code');
        const u = new URL(entry.endpoint);
        u.searchParams.set('nom', commune);
        u.searchParams.set('fields', 'nom,code,codesPostaux,population,departement');
        u.searchParams.set('limit', '10');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'india-mfapi') {
        const code = q.match(/\b(\d{5,7})\b/)?.[1];
        if (code) {
            spec.url = `https://api.mfapi.in/mf/${encodeURIComponent(code)}/latest`;
            return spec;
        }
        const term = extractSearchTopic(q, 'india indian mutual fund mf nav scheme code amfi');
        const u = new URL(entry.endpoint);
        u.searchParams.set('q', term || 'nifty');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'india-isro') {
        spec.url = /\blaunch(?:er|ers| vehicle| vehicles)?\b/i.test(q)
            ? 'https://isro.vercel.app/api/launchers'
            : entry.endpoint;
        return spec;
    }
    if (entry.id === 'us-nhtsa-recalls') {
        const yearMatch = q.match(/\b(19\d\d|20\d\d)\b/);
        const cleaned = extractSearchTopic(q, 'us usa nhtsa recall recalls safety vehicle car defect defects for by')
            .replace(/\b(?:19\d\d|20\d\d)\b/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        const tokens = cleaned.split(/\s+/).filter(Boolean);
        const make = tokens[0] || '';
        const model = tokens.slice(1).join(' ');
        if (!make || !model || !yearMatch) {
            throw new Error('Specify vehicle year, make, and model for NHTSA recall lookup.');
        }
        const u = new URL(entry.endpoint);
        u.searchParams.set('make', make);
        u.searchParams.set('model', model);
        u.searchParams.set('modelYear', yearMatch[1]);
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'us-bls') {
        const explicitId = q.match(/\b([A-Z]{2,4}\d{8,14})\b/)?.[1];
        const seriesId = explicitId || (/\bunemployment\b|\bjobless\b/i.test(q)
            ? 'LNS14000000'
            : (/\bpayroll\b|\bnonfarm\b|\bemployment\b|\bjobs?\b/i.test(q) ? 'CES0000000001' : 'CUUR0000SA0'));
        spec.url = `${entry.endpoint}${encodeURIComponent(seriesId)}`;
        return spec;
    }
    if (entry.id === 'us-epa-water') {
        const US_STATE_CODES = new Set(['AL','AK','AZ','AR','CA','CO','CT','DE','DC','FL','GA','HI','ID','IL','IN','IA','KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM','NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT','VA','WA','WV','WI','WY']);
        const stateCode = [...q.matchAll(/\b([A-Z]{2})\b/g)].map(m => m[1]).find(c => US_STATE_CODES.has(c)) || 'CA';
        spec.url = `${entry.endpoint}${encodeURIComponent(stateCode)}/ROWS/0:4/JSON`;
        return spec;
    }
    if (entry.id === 'open-meteo-aqi') {
        const coords = resolveCoordinateTarget(q, options);
        if (!coords) throw new Error('City or authorized coordinates required for air quality lookup.');
        const u = new URL(entry.endpoint);
        u.searchParams.set('latitude', String(coords.lat));
        u.searchParams.set('longitude', String(coords.lon));
        u.searchParams.set('current', 'pm2_5,pm10,us_aqi');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'usaspending') {
        spec.url = entry.endpoint;
        return spec;
    }
    if (entry.id === 'listenbrainz') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('count', '4');
        u.searchParams.set('range', 'week');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'germany-nina' || entry.id === 'singapore-weather') {
        spec.url = entry.endpoint;
        return spec;
    }
    if (entry.id === 'itunes-music') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('term', extractSearchTopic(q, 'song songs track album music preview singer composer sang composed lyrics who'));
        u.searchParams.set('media', 'music');
        u.searchParams.set('limit', '5');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'internet-archive') {
        const u = new URL(entry.endpoint);
        const mediaClause = /\bvideo|film|documentary\b/i.test(q) ? 'mediatype:movies AND ' : /\baudio|music|carnatic|recording|song\b/i.test(q) ? 'mediatype:audio AND ' : '';
        u.searchParams.set('q', `${mediaClause}${extractSearchTopic(q, 'internet archive audio video')}`);
        u.searchParams.set('output', 'json');
        u.searchParams.set('rows', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'openverse-audio') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('q', extractSearchTopic(q, 'openverse creative commons audio music free royalty'));
        u.searchParams.set('page_size', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'peertube-search') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('search', extractSearchTopic(q, 'peertube sepiasearch video videos'));
        u.searchParams.set('count', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'gbif') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('q', extractSearchTopic(q, 'gbif species taxonomy scientific name'));
        u.searchParams.set('limit', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'open-library') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('q', extractSearchTopic(q, 'book books open library isbn poem poems poetry lines verse has'));
        u.searchParams.set('limit', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'wikidata') {
        const u = new URL(entry.endpoint);
        const language = /[\u0b80-\u0bff]/.test(q) ? 'ta' : 'en';
        u.searchParams.set('action', 'wbsearchentities');
        u.searchParams.set('search', extractSearchTopic(q, 'wikidata entity music metadata composer'));
        u.searchParams.set('language', language);
        u.searchParams.set('uselang', language);
        u.searchParams.set('format', 'json');
        u.searchParams.set('limit', '4');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'tvmaze') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('q', extractSearchTopic(q, 'tvmaze tv show television series'));
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'anilist') {
        const term = extractSearchTopic(q, 'anilist anime manga');
        return {
            url: entry.endpoint,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': USER_AGENT },
            body: JSON.stringify({
                query: 'query ($search: String) { Page(perPage: 4) { media(search: $search, type: ANIME) { id title { english romaji } siteUrl episodes seasonYear averageScore genres } } }',
                variables: { search: term }
            })
        };
    }
    if (entry.id === 'open-food-facts') {
        const barcode = q.match(/\b(?:\d{8}|\d{12,14})\b/)?.[0];
        if (!barcode) throw new Error('Specify the product barcode to look up.');
        const u = new URL(`${barcode}.json`, entry.endpoint);
        u.searchParams.set('fields', 'code,product_name,brands,nutriscore_grade,nutriments');
        spec.url = u.href;
        return spec;
    }
    if (entry.id === 'themealdb') {
        const u = new URL(entry.endpoint);
        u.searchParams.set('s', extractSearchTopic(q, 'recipe recipes cooking dish meal'));
        spec.url = u.href;
        return spec;
    }

    throw new Error('No verified API operation configured.');
}

function mwHostPrefix(id) {
    return {
        'tamil-wikisource': 'https://ta.wikisource.org/wiki/',
        'tamil-wikipedia': 'https://ta.wikipedia.org/wiki/',
        'tamil-wiktionary': 'https://ta.wiktionary.org/wiki/',
        'wikimedia-commons': 'https://commons.wikimedia.org/wiki/'
    }[id];
}

export function normalizeIntegrationResponse(id, data, _options = {}) {
    let records;

    const numeric = val => Number.isSafeInteger(val) && val > 0;
    const slug = val => typeof val === 'string' && /^[a-z0-9_.-]{1,150}$/i.test(val) && val !== '.' && val !== '..';
    if (getIntegration(id)?.adapter === 'mapped-public-search') {
        records = mappedRecords(getIntegration(id), data, clean, _options, extractSearchTopic);
    } else if (id === 'rubygems' && Array.isArray(data)) {
        records = data.slice(0, 4).filter(r => slug(r.name)).map(r => ({ title: clean(r.name), url: `https://rubygems.org/gems/${encodeURIComponent(r.name)}`, date: null, summary: clean(r.info, 320), version: clean(r.version, 80), type: 'package metadata' }));
    } else if (id === 'packagist' && Array.isArray(data?.results)) {
        records = data.results.slice(0, 4).filter(r => typeof r.name === 'string' && r.name.split('/').length === 2 && r.name.split('/').every(slug)).map(r => ({ title: clean(r.name), url: `https://packagist.org/packages/${r.name.split('/').map(encodeURIComponent).join('/')}`, date: null, summary: clean(r.description, 320), type: 'package metadata' }));
    } else if (id === 'open-vsx' && Array.isArray(data?.extensions)) {
        records = data.extensions.slice(0, 4).filter(r => slug(r.namespace) && slug(r.name)).map(r => ({ title: clean(r.displayName || r.name), url: `https://open-vsx.org/extension/${encodeURIComponent(r.namespace)}/${encodeURIComponent(r.name)}`, date: null, summary: clean(r.description, 320), version: clean(r.version, 80), type: 'extension metadata' }));
    } else if (id === 'gitlab-public' && Array.isArray(data)) {
        records = data.slice(0, 4).filter(r => numeric(r.id) && r.visibility === 'public').map(r => ({ title: clean(r.name_with_namespace || r.name), url: `https://gitlab.com/api/v4/projects/${r.id}`, date: null, summary: clean(r.description, 320), type: 'public project metadata' }));
    } else if (id === 'hal' && Array.isArray(data?.response?.docs)) {
        records = data.response.docs.slice(0, 4).filter(r => typeof r.uri_s === 'string' && /^https:\/\/([a-z0-9-]+\.)?(hal\.science|archives-ouvertes\.fr)\/[a-z0-9-]+(v\d+)?\/?$/i.test(r.uri_s)).map(r => ({ title: clean(r.title_s?.[0]), url: r.uri_s, date: Number.isInteger(r.producedDateY_i) ? String(r.producedDateY_i) : null, summary: 'HAL scholarly repository metadata; peer review status not established.', type: 'publication metadata' }));
    } else if (id === 'inaturalist' && Array.isArray(data?.results)) {
        records = data.results.slice(0, 4).filter(r => numeric(r.id) && r.is_active !== false).map(r => ({ title: clean(r.name), url: `https://www.inaturalist.org/taxa/${r.id}`, date: null, summary: clean([r.rank, r.preferred_common_name].filter(Boolean).join(': '), 320), type: 'taxonomic metadata; not occurrence data' }));
    } else if (id === 'uk-parliament-bills' && Array.isArray(data?.items)) {
        records = data.items.slice(0, 4).filter(r => numeric(r.billId)).map(r => ({ title: clean(r.shortTitle), url: `https://bills.parliament.uk/bills/${r.billId}`, date: null, metadataModified: r.lastUpdate || null, summary: clean(`Parliamentary bill metadata. Current House: ${r.currentHouse || 'not specified'}.`, 320), type: 'bill metadata; not proof of enacted law' }));
    } else if (id === 'uk-food-hygiene' && Array.isArray(data?.establishments)) {
        records = data.establishments.slice(0, 4).filter(r => numeric(r.FHRSID)).map(r => ({ title: clean(r.BusinessName), url: `https://ratings.food.gov.uk/business/${r.FHRSID}`, date: null, inspectionDate: clean(r.RatingDate, 32), summary: clean(`Hygiene inspection rating: ${r.RatingValue || 'not available'}. ${[r.AddressLine1, r.AddressLine2, r.AddressLine3, r.AddressLine4, r.PostCode].filter(Boolean).join(', ')}. Inspection date: ${r.RatingDate || 'unknown'}.`, 400), type: 'food hygiene inspection record; not a food quality or menu review' }));
    } else if (id === 'datacite' && Array.isArray(data?.data)) {
        records = data.data.slice(0, 4).map(item => {
            const a = item.attributes || {};
            return { title: clean(a.titles?.[0]?.title), doi: a.doi, url: a.doi ? `https://doi.org/${encodeURI(a.doi)}` : '', date: a.published || (a.publicationYear ? String(a.publicationYear) : null), type: a.types?.resourceTypeGeneral || 'dataset metadata', creators: a.creators?.slice(0, 5).map(c => clean(c.name, 100)), license: 'CC0 metadata; dataset license varies' };
        });
    } else if (id === 'openalex' && Array.isArray(data?.results)) {
        records = data.results.slice(0, 4).map(w => ({
            title: clean(w.title || w.display_name),
            url: w.doi || w.id,
            date: w.publication_date || (w.publication_year ? String(w.publication_year) : null),
            citedByCount: w.cited_by_count ?? null,
            type: clean(w.type || 'scholarly work', 40),
            summary: `${clean(w.title, 180)} (${w.publication_year || 'unknown year'}, citations: ${w.cited_by_count ?? 0}, ${w.open_access?.is_oa ? 'Open Access' : 'Metadata'}).`
        }));
    } else if (id === 'europe-pmc' && Array.isArray(data?.resultList?.result)) {
        records = data.resultList.result.slice(0, 4).map(r => ({
            title: clean(r.title),
            url: r.pmid ? `https://europepmc.org/article/MED/${r.pmid}` : r.doi ? `https://doi.org/${encodeURI(r.doi)}` : 'https://europepmc.org/',
            date: r.firstPublicationDate || (r.pubYear ? String(r.pubYear) : null),
            type: r.source === 'PPR' ? 'preprint (not peer-reviewed)' : 'biomedical publication',
            summary: `${clean(r.title, 180)} — ${clean(r.authorString || '', 120)} (${r.journalTitle || r.source || 'Europe PMC'}, ${r.pubYear || ''}).`
        }));
    } else if (id === 'doaj' && Array.isArray(data?.results)) {
        records = data.results.slice(0, 4).map(r => {
            const b = r.bibjson || {};
            const link = b.link?.find(l => isPublicWebUrl(l.url))?.url || `https://doaj.org/article/${r.id}`;
            return { title: clean(b.title), url: link, date: b.year ? String(b.year) : null, summary: `${clean(b.title, 180)} — ${clean(b.journal?.title || 'DOAJ Journal', 90)}.` };
        });
    } else if (id === 'zenodo' && Array.isArray(data?.hits?.hits)) {
        records = data.hits.hits.slice(0, 4).map(h => ({
            title: clean(h.metadata?.title),
            url: h.links?.html || (h.doi ? `https://doi.org/${encodeURI(h.doi)}` : ''),
            date: h.metadata?.publication_date || null,
            summary: clean(h.metadata?.description || h.metadata?.title, 450)
        }));
    } else if (id === 'opencitations' && Array.isArray(data)) {
        const count = data[0]?.count ?? null;
        records = count !== null ? [{ title: 'OpenCitations DOI citation count', url: 'https://opencitations.net/', date: null, citationCount: Number(count), summary: `OpenCitations reports ${count} indexed incoming citations for this DOI (CC0).` }] : [];
    } else if (id === 'clinical-trials' && Array.isArray(data?.studies)) {
        records = data.studies.slice(0, 4).map(item => {
            const p = item.protocolSection || {};
            const nct = p.identificationModule?.nctId;
            return { title: clean(p.identificationModule?.briefTitle), id: nct, url: /^NCT\d{8}$/.test(nct || '') ? `https://clinicaltrials.gov/study/${nct}` : '', date: p.statusModule?.lastUpdatePostDateStruct?.date || null, status: p.statusModule?.overallStatus, countries: [...new Set((p.contactsLocationsModule?.locations || []).map(l => l.country).filter(Boolean))], conditions: p.conditionsModule?.conditions?.slice(0, 8), summary: clean(p.descriptionModule?.briefSummary, 700), type: 'registered study; not an efficacy or clinical guidance claim' };
        });
    } else if (id === 'openfda' && Array.isArray(data?.results)) {
        records = data.results.slice(0, 3).map(r => {
            const brand = r.openfda?.brand_name?.[0] || r.openfda?.generic_name?.[0] || 'FDA Drug Label';
            const generic = r.openfda?.generic_name?.[0] || '';
            const ind = r.indications_and_usage?.[0] || r.purpose?.[0] || r.warnings?.[0] || '';
            return { title: clean(`${brand}${generic ? ` (${generic})` : ''} — FDA Label`, 180), url: 'https://open.fda.gov/', date: data.meta?.last_updated || null, summary: `${clean(ind, 480)} [FDA labeling metadata; not medical advice]` };
        });
    } else if (id === 'rxnorm' && data?.drugGroup) {
        const concepts = (data.drugGroup.conceptGroup || []).flatMap(g => g.conceptProperties || []).slice(0, 4);
        records = concepts.map(c => ({ title: clean(c.name), rxcui: c.rxcui, url: `https://mor.nlm.nih.gov/RxNav/search?searchBy=RXCUI&searchTerm=${encodeURIComponent(c.rxcui)}`, date: null, summary: `${clean(c.name, 180)} (RxCUI: ${c.rxcui}, TTY: ${c.tty || ''}).` }));
    } else if (id === 'pubchem' && Array.isArray(data?.PropertyTable?.Properties)) {
        records = data.PropertyTable.Properties.slice(0, 4).map(c => ({ title: clean(c.IUPACName || `PubChem CID ${c.CID}`), url: `https://pubchem.ncbi.nlm.nih.gov/compound/${c.CID}`, date: null, formula: c.MolecularFormula, molecularWeight: c.MolecularWeight, smiles: c.ConnectivitySMILES || c.CanonicalSMILES, summary: `Formula: ${c.MolecularFormula}, Molecular Weight: ${c.MolecularWeight}, SMILES: ${c.ConnectivitySMILES || c.CanonicalSMILES || 'n/a'}.` }));
    } else if (id === 'uniprot' && Array.isArray(data?.results)) {
        records = data.results.slice(0, 4).map(u => ({ title: clean(`${u.uniProtkbId || u.primaryAccession} (${u.organism?.scientificName || ''})`), accession: u.primaryAccession, url: `https://www.uniprot.org/uniprotkb/${encodeURIComponent(u.primaryAccession)}`, date: u.entryAudit?.lastAnnotationUpdateDate || null, summary: clean(u.proteinDescription?.recommendedName?.fullName?.value || u.uniProtkbId, 320) }));
    } else if (id === 'rcsb-pdb' && data?.rcsb_id) {
        records = [{ title: clean(data.struct?.title || data.rcsb_id), url: `https://www.rcsb.org/structure/${encodeURIComponent(data.rcsb_id)}`, date: data.rcsb_accession_info?.initial_release_date || null, summary: `PDB ${data.rcsb_id}: ${clean(data.struct?.title, 260)} (Method: ${data.exptl?.[0]?.method || 'unknown'}).` }];
    } else if (id === 'ebi-ols' && Array.isArray(data?.response?.docs)) {
        records = data.response.docs.slice(0, 4).map(d => ({ title: clean(`${d.label} (${d.obo_id || d.short_form})`), ontology: d.ontology_name, url: `https://www.ebi.ac.uk/ols4/ontologies/${encodeURIComponent(d.ontology_name || 'efo')}/classes/${encodeURIComponent(encodeURIComponent(d.iri || ''))}`, date: null, summary: clean(d.description?.[0] || `${d.label} in ${d.ontology_name} (${d.obo_id || d.short_form})`, 400) }));
    } else if (id === 'who-gho' && Array.isArray(data?.value)) {
        records = data.value.slice(0, 5).map(ind => ({ title: clean(ind.IndicatorName), code: ind.IndicatorCode, url: `https://www.who.int/data/gho/data/indicators/indicator-details/GHO/${encodeURIComponent(ind.IndicatorCode)}`, date: null, summary: `WHO GHO Indicator ${ind.IndicatorCode}: ${clean(ind.IndicatorName, 240)}.` }));
    } else if (id === 'osv-dev' && data && typeof data === 'object' && ('vulns' in data || Object.keys(data).length === 0)) {
        const vulns = Array.isArray(data.vulns) ? data.vulns.slice(0, 4) : [];
        records = vulns.length
            ? vulns.map(v => ({ title: clean(`${v.id}: Security advisory`), url: `https://osv.dev/vulnerability/${encodeURIComponent(v.id)}`, date: v.published || v.modified || null, summary: `OSV published advisory ${clean(v.id, 80)} for the queried package. Review the affected and fixed versions on the advisory page.` }))
            : [{ title: 'OSV.dev package advisory check', url: 'https://osv.dev/', date: new Date().toISOString().slice(0, 10), summary: 'OSV.dev reported zero known advisories for this query.' }];
    } else if (id === 'deps-dev' && data?.packageKey) {
        const versions = Array.isArray(data.versions) ? data.versions : [];
        const def = versions.find(v => v.isDefault) || versions.at(-1);
        const sys = String(data.packageKey.system || 'NPM').toLowerCase();
        records = [{ title: clean(`${data.packageKey.name} (${sys})`), url: `https://deps.dev/${sys}/${encodeURIComponent(data.packageKey.name)}`, date: def?.publishedAt || null, summary: `${data.packageKey.name}: latest default version ${def?.versionKey?.version || 'unknown'} (${versions.length} indexed versions, PURL: ${data.purl}).` }];
    } else if (id === 'github-repos' && Array.isArray(data?.items)) {
        records = data.items.slice(0, 4).map(r => ({ title: clean(r.full_name), url: r.html_url, date: r.updated_at || null, stars: r.stargazers_count, summary: `${clean(r.description || r.full_name, 300)} (Stars: ${r.stargazers_count}, Language: ${r.language || 'n/a'}).` }));
    } else if (id === 'stackexchange' && Array.isArray(data?.items)) {
        records = data.items.slice(0, 4).map(q => ({ title: clean(q.title), url: q.link, date: Number.isFinite(q.creation_date) ? new Date(q.creation_date * 1000).toISOString() : null, summary: `${clean(q.title, 200)} (Score: ${q.score}, Answers: ${q.answer_count}, Answered: ${q.is_answered}).` }));
    } else if (id === 'crates-io' && Array.isArray(data?.crates)) {
        records = data.crates.slice(0, 4).map(c => ({ title: clean(`${c.id} v${c.max_stable_version || c.newest_version || ''}`), url: `https://crates.io/crates/${encodeURIComponent(c.id)}`, date: c.updated_at || null, summary: `${clean(c.description, 260)} (Downloads: ${c.downloads}).` }));
    } else if (id === 'usgs-earthquakes' && Array.isArray(data?.features)) {
        const target = validCoordinateTarget(_options.resolvedCoordinateTarget)
            || resolveCoordinateTarget(_options.query || '', _options);
        const radiusKm = Number(_options.earthquakeRadiusKm) || 300;
        const minMagnitude = Number(_options.earthquakeMinMagnitude) || 2.5;
        const windowLabel = _options.earthquakeWindow?.label || 'in the selected window';
        const placeLabel = target?.label || 'the selected area';
        records = data.features.slice(0, 5).map(item => {
            const coords = Array.isArray(item.geometry?.coordinates) ? item.geometry.coordinates : [];
            const distanceKm = target && Number.isFinite(Number(coords[0])) && Number.isFinite(Number(coords[1]))
                ? Math.round(haversineKm(
                    { latitude: target.lat, longitude: target.lon },
                    { latitude: Number(coords[1]), longitude: Number(coords[0]) }
                ))
                : null;
            const magnitude = Number(item.properties?.mag);
            const place = clean(item.properties?.place || item.properties?.title, 180);
            return {
                title: clean(item.properties?.title || `M${magnitude.toFixed(1)} earthquake — ${place}`),
                url: item.properties?.url,
                magnitude: item.properties?.mag,
                date: Number.isFinite(item.properties?.time) ? new Date(item.properties.time).toISOString() : null,
                distanceKm,
                summary: clean(`M${Number.isFinite(magnitude) ? magnitude.toFixed(1) : '?'} earthquake — ${place}${distanceKm === null ? '' : `, about ${distanceKm} km from ${placeLabel}`}.`, 320),
                scope: target ? `within ${radiusKm} km of ${placeLabel} ${windowLabel}` : 'global events in selected window'
            };
        });
        if (!records.length) {
            // Zero is an answer, not a provider failure: returning no
            // records used to discard the catalogue result and fall back
            // to unrelated web snippets.
            records = [{
                title: clean(`USGS earthquake catalogue — no M${minMagnitude.toFixed(1)}+ event ${target ? `within ${radiusKm} km of ${placeLabel}` : 'worldwide'} ${windowLabel}`),
                url: 'https://earthquake.usgs.gov/earthquakes/search/',
                date: new Date().toISOString(),
                summary: clean(`USGS recorded no M${minMagnitude.toFixed(1)}+ earthquake ${target ? `within ${radiusKm} km of ${placeLabel}` : 'worldwide'} ${windowLabel}. Smaller tremors can be missed by the catalogue.`, 320),
                scope: target ? `within ${radiusKm} km of ${placeLabel} ${windowLabel}` : 'global events in selected window',
                eventCount: 0
            }];
        }
    } else if (id === 'nasa-media' && Array.isArray(data?.collection?.items)) {
        records = data.collection.items.slice(0, 4).map(item => {
            const a = item.data?.[0] || {};
            return { title: clean(a.title), url: a.nasa_id ? `https://images.nasa.gov/details/${encodeURIComponent(a.nasa_id)}` : '', date: a.date_created || null, mediaType: a.media_type, credit: clean(a.photographer || a.secondary_creator || a.center), description: clean(a.description, 600), license: 'NASA media guidelines; verify individual asset credits before reuse' };
        });
    } else if (id === 'spaceflight-news' && Array.isArray(data?.results)) {
        records = data.results.slice(0, 4).map(a => ({ title: clean(a.title), url: a.url, date: a.published_at || null, summary: `${clean(a.summary, 350)} (${clean(a.news_site, 40)}).` }));
    } else if (id === 'launch-library' && Array.isArray(data?.results)) {
        records = data.results.slice(0, 4).map(l => ({ title: clean(l.name), url: l.slug ? `https://thespacedevs.com/launch/${encodeURIComponent(l.slug)}` : 'https://thespacedevs.com/llapi', date: l.net || l.last_updated || null, summary: `${clean(l.name, 140)} — Status: ${l.status?.name || 'unknown'}, NET: ${l.net || 'TBD'}, Provider: ${l.launch_service_provider?.name || 'unknown'}.` }));
    } else if (id === 'jpl-sbdb' && data?.object) {
        const o = data.object;
        const elems = (data.orbit?.elements || []).slice(0, 5).map(e => `${e.name}=${e.value}${e.units ? ' ' + e.units : ''}`).join(', ');
        records = [{ title: clean(o.fullname || o.shortname), url: `https://ssd.jpl.nasa.gov/tools/sbdb_lookup.html#/?sstr=${encodeURIComponent(o.des || o.shortname)}`, date: null, summary: `${clean(o.fullname)} (Orbit class: ${o.orbit_class?.name || 'unknown'}, NEO: ${o.neo}, PHA: ${o.pha}; elements: ${elems}).` }];
    } else if (id === 'met-norway' && Array.isArray(data?.properties?.timeseries)) {
        const first = data.properties.timeseries[0];
        const d = first?.data?.instant?.details || {};
        records = first ? [{ title: 'MET Norway Location Forecast', url: 'https://www.yr.no/', date: first.time || null, summary: `Forecast at ${first.time}: air temp ${d.air_temperature}°C, humidity ${d.relative_humidity}%, wind ${d.wind_speed} m/s.` }] : [];
    } else if (id === 'sunrise-sunset' && data?.results && data?.status === 'OK') {
        const r = data.results;
        records = [{ title: 'Solar Ephemeris (Sunrise & Sunset UTC)', url: 'https://sunrise-sunset.org/', date: r.sunrise?.slice(0, 10) || null, summary: `Sunrise: ${r.sunrise}, Solar Noon: ${r.solar_noon}, Sunset: ${r.sunset}, Day length: ${r.day_length}s.` }];
    } else if (id === 'imf-datamapper' && data?.values) {
        const ind = _options.indicator;
        const meta = data.indicators?.[ind] || {};
        const byCountry = data.values[ind] || {};
        const indicator = ind === 'PCPIPCH' ? 'consumer price inflation' : 'real GDP growth';
        const projectionYear = Number(meta['projection-year']);
        const regions = new Intl.DisplayNames(['en'], { type: 'region' });
        records = (_options.geography?.countries || []).slice(0, 3).flatMap(country => {
            const iso3 = _options.iso3ByCountry?.[country];
            const series = byCountry[iso3];
            if (!series) return [];
            const requestedYear = _options.years?.[0];
            const year = requestedYear || Object.keys(series).filter(value => Number(value) <= new Date().getUTCFullYear()).sort().at(-1);
            const value = series[year];
            if (!Number.isFinite(value)) return [];
            const name = regions.of(country);
            const status = projectionYear > 0 && Number(year) >= projectionYear ? 'IMF projection' : 'IMF WEO observation/estimate';
            return [{ title: `${name} ${indicator} in ${year}`, url: `https://www.imf.org/external/datamapper/${ind}/WEOWORLD/${iso3}`, date: null, observationPeriod: year, country, status, summary: `${name} ${indicator} in ${year}: ${value}% (${status}).` }];
        });
    } else if (id === 'india-post' && Array.isArray(data) && Array.isArray(data[0]?.PostOffice)) {
        records = data[0].PostOffice.slice(0, 5).map(po => ({ title: clean(`${po.Name} (${po.Pincode}) — ${po.District}, ${po.State}`), url: 'https://www.indiapost.gov.in/', date: null, district: po.District, state: po.State, summary: `${po.Name} (${po.BranchType}, ${po.DeliveryStatus}), District: ${po.District}, Division: ${po.Division}, State: ${po.State}, Pincode: ${po.Pincode}.` }));
    } else if (id === 'razorpay-ifsc' && data?.IFSC) {
        records = [{ title: clean(`${data.BANK} — ${data.BRANCH} (${data.IFSC})`), url: `https://ifsc.razorpay.com/${encodeURIComponent(data.IFSC)}`, date: null, summary: `${data.BANK}, ${data.BRANCH}, ${data.ADDRESS}, ${data.DISTRICT}, ${data.STATE} (${data.ISO3166 || 'IN'}). MICR: ${data.MICR || 'n/a'}, UPI: ${Boolean(data.UPI)}, RTGS: ${Boolean(data.RTGS)}, NEFT: ${Boolean(data.NEFT)}, IMPS: ${Boolean(data.IMPS)}.` }];
    } else if (id === 'wikimedia-commons' && Array.isArray(data?.query?.pages)) {
        records = data.query.pages.slice(0, 4).flatMap(page => {
            const file = page.imageinfo?.[0];
            const license = file?.extmetadata?.LicenseShortName?.value || '';
            const author = clean(file?.extmetadata?.Artist?.value, 140);
            if (!/^https:\/\/commons\.wikimedia\.org\/wiki\/File:/i.test(file?.descriptionurl || '') || !/^(?:video\/|application\/ogg$)/i.test(file?.mime || '')) return [];
            if (!/^(?:Public domain|CC0|CC BY(?:-SA)? \d\.\d)$/i.test(license)) return [];
            return [{ title: clean(page.title.replace(/^File:/i, '')), url: file.descriptionurl, date: null, license, creator: author, summary: `${clean(page.title, 150)}. License ${license}. Creator ${author || 'listed on the file page'}.` }];
        });
    } else if (['tamil-wikisource', 'tamil-wikipedia', 'tamil-wiktionary', 'wikimedia-commons'].includes(id) && Array.isArray(data?.query?.search)) {
        const host = mwHostPrefix(id);
        records = data.query.search.slice(0, 4).map(hit => ({ title: clean(hit.title), url: `${host}${encodeURIComponent(String(hit.title || '').replace(/\s+/g, '_'))}`, date: hit.timestamp || null, summary: clean(hit.snippet || hit.title, 360) }));
    } else if (id === 'us-nws' && Array.isArray(data?.features)) {
        records = data.features.slice(0, 4).map(f => ({ title: clean(f.properties?.headline || f.properties?.event), url: isPublicWebUrl(f.properties?.['@id']) ? f.properties['@id'] : 'https://www.weather.gov/', date: f.properties?.sent || null, summary: clean(`${f.properties?.severity || ''} ${f.properties?.event || ''}: ${f.properties?.areaDesc || ''}`, 360) }));
    } else if (id === 'us-federal-register' && Array.isArray(data?.results)) {
        records = data.results.slice(0, 4).map(r => ({ title: clean(r.title), url: r.html_url, date: r.publication_date || null, summary: clean(r.abstract || r.title, 360) }));
    } else if (id === 'us-treasury' && Array.isArray(data?.data)) {
        records = data.data.slice(0, 3).map(r => ({ title: clean(`US Debt to the Penny (${r.record_date})`), url: 'https://fiscaldata.treasury.gov/datasets/debt-to-the-penny/', date: r.record_date || null, summary: `On ${r.record_date}, total US public debt outstanding was $${Number(r.tot_pub_debt_out_amt).toLocaleString('en-US')}.` }));
    } else if (id === 'sec-edgar' && Array.isArray(data?.hits?.hits)) {
        records = data.hits.hits.slice(0, 4).map(h => {
            const s = h._source || {};
            return { title: clean(`${s.display_names?.[0] || 'SEC Filing'} (${s.form || ''})`), url: 'https://www.sec.gov/edgar/searchedgar/companysearch', date: s.file_date || null, summary: `${clean(s.display_names?.[0] || '', 120)} filed ${s.form || ''} on ${s.file_date || 'unknown date'} (${s.file_description || ''}).` };
        });
    } else if (id === 'uk-gov-search' && Array.isArray(data?.results)) {
        records = data.results.slice(0, 4).map(r => ({ title: clean(r.title), url: r.link?.startsWith('http') ? r.link : `https://www.gov.uk${r.link || '/'}`, date: r.public_timestamp || null, summary: clean(r.description || r.title, 320) }));
    } else if (id === 'uk-postcodes' && data?.result?.postcode) {
        const p = data.result;
        records = [{ title: clean(`UK Postcode ${p.postcode}`), url: 'https://postcodes.io/', date: null, summary: `${p.postcode}: ${p.admin_district || ''}, ${p.region || ''}, ${p.country || ''} (Constituency: ${p.parliamentary_constituency || 'n/a'}).` }];
    } else if (id === 'uk-floods' && Array.isArray(data?.items)) {
        records = data.items.slice(0, 4).map(item => ({ title: clean(item.description || item.eaAreaName || 'England Flood Warning'), url: 'https://check-for-flooding.service.gov.uk/', date: item.timeRaised || item.timeSeverityChanged || null, summary: clean(`${item.severity || ''} — ${item.eaAreaName || ''}: ${item.message || item.description || ''}`, 360) }));
    } else if (id === 'nz-geonet' && data?.type === 'FeatureCollection' && Array.isArray(data.features)) {
        records = data.features.map(f => f?.properties).filter(p => p && typeof p.publicID === 'string'
            && /^[a-z0-9]{1,40}$/i.test(p.publicID) && Number.isFinite(p.magnitude) && Number.isFinite(p.depth)
            && Number.isFinite(Date.parse(p.time)) && p.quality !== 'deleted')
            .sort((a, b) => Date.parse(b.time) - Date.parse(a.time)).slice(0, 4).map(p => ({
                title: clean(`Magnitude ${p.magnitude.toFixed(1)} earthquake: ${p.locality || 'New Zealand region'}`),
                url: `https://www.geonet.org.nz/earthquake/${encodeURIComponent(p.publicID)}`, date: p.time,
                summary: clean(`GeoNet nationwide recent earthquake feed (MMI 3 or greater). Depth ${p.depth.toFixed(1)} km; quality ${p.quality || 'unknown'}.`, 320)
            }));
    } else if (id === 'canada-opendata' && Array.isArray(data?.result?.results)) {
        records = data.result.results.slice(0, 4).map(r => ({ title: clean(r.title), url: `https://open.canada.ca/data/en/dataset/${encodeURIComponent(r.id || '')}`, date: r.metadata_modified || null, summary: clean(r.notes || r.title, 320) }));
    } else if (getIntegration(id)?.adapter === 'ckan-catalog') {
        const entry = getIntegration(id);
        records = data?.success === true && Array.isArray(data?.result?.results)
            ? data.result.results.slice(0, 4).filter(r => r?.private !== true && (r.state === undefined || r.state === 'active') && typeof r.id === 'string' && /^[a-z0-9_-]{1,128}$/i.test(r.id)).map(r => {
                const url = new URL(entry.catalogRecordBase);
                if (url.pathname.endsWith('/package_show')) url.searchParams.set('id', r.id);
                else url.pathname += encodeURIComponent(r.id);
                return { title: clean(localizedText(r.title)), url: url.href, date: null, metadataModified: r.metadata_modified || null,
                    summary: clean(localizedText(r.notes || r.description || r.title), 320), type: 'dataset metadata', license: clean(r.license_title || r.license_id || 'Not specified', 160) };
            }) : [];
    } else if (getIntegration(id)?.adapter === 'data-gov-catalog') {
        const entry = getIntegration(id);
        const selected = Array.isArray(data?.results) ? data.results : [];
        records = selected.slice(0, 4).filter(r => r?.type === 'dataset' && r.access_level === 'public'
            && typeof r.slug === 'string' && /^[a-z0-9-]{1,200}$/i.test(r.slug)).map(r => ({
            title: clean(r.title), url: new URL(encodeURIComponent(r.slug), entry.catalogRecordBase).href, date: null, metadataModified: r.last_harvested_date || null,
            summary: clean(r.description || r.title, 320), type: 'dataset metadata', license: clean(r.dcat?.license || 'Not specified', 160)
        }));
    } else if (id === 'bank-of-canada' && Array.isArray(data?.observations)) {
        const seriesKey = Object.keys(data.seriesDetail || {})[0] || 'Series';
        records = data.observations.slice(-4).map(o => ({ title: clean(`Bank of Canada ${seriesKey} (${o.d})`), url: 'https://www.bankofcanada.ca/rates/exchange/', date: o.d || null, summary: `Bank of Canada ${seriesKey} on ${o.d}: ${o[seriesKey]?.v ?? 'n/a'}.` }));
    } else if (id === 'eurostat' && data?.value && data?.dimension?.time) {
        const labels = Object.entries(data.dimension.time.category?.index || {}).sort((a, b) => a[1] - b[1]);
        const geoName = Object.values(data.dimension.geo?.category?.label || {})[0] || 'EU';
        records = labels.map(([period, idx]) => ({ title: clean(`Eurostat HICP (${geoName}, ${period})`), url: 'https://ec.europa.eu/eurostat/databrowser/', date: data.updated || null, observationPeriod: period, summary: `Eurostat HICP inflation rate for ${geoName} in ${period}: ${data.value[String(idx)]}%.` })).filter(r => !r.summary.endsWith('undefined%.'));
    } else if (id === 'france-geo' && Array.isArray(data)) {
        const fold = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
        const target = fold(extractSearchTopic(_options?.query || '', 'france french commune department postal code'));
        const ranked = data.slice().sort((a, b) => {
            const na = fold(a?.nom);
            const nb = fold(b?.nom);
            const exactA = target && na === target ? 1 : 0;
            const exactB = target && nb === target ? 1 : 0;
            if (exactA !== exactB) return exactB - exactA;
            const preA = target && na.startsWith(target) ? 1 : 0;
            const preB = target && nb.startsWith(target) ? 1 : 0;
            if (preA !== preB) return preB - preA;
            return (Number(b?.population) || 0) - (Number(a?.population) || 0);
        });
        records = ranked.slice(0, 4).map(c => ({ title: clean(`${c.nom} (${c.departement?.nom || c.code})`), url: 'https://geo.api.gouv.fr/', date: null, summary: `${c.nom} (INSEE ${c.code}, Dept: ${c.departement?.nom || ''}, Postal codes: ${(c.codesPostaux || []).slice(0, 4).join(', ')}, Population: ${c.population || 'n/a'}).` }));
    } else if (id === 'india-mfapi' && Array.isArray(data)) {
        records = data.slice(0, 5).filter(s => s && s.schemeCode && s.schemeName).map(s => ({
            title: clean(`${s.schemeName} (AMFI ${s.schemeCode})`),
            url: `https://api.mfapi.in/mf/${encodeURIComponent(String(s.schemeCode))}`,
            date: null,
            summary: clean(`Indian mutual fund scheme ${s.schemeName} (Scheme Code: ${s.schemeCode}).`, 280)
        }));
    } else if (id === 'india-mfapi' && data?.meta?.scheme_code && Array.isArray(data?.data) && data.data[0]) {
        const m = data.meta;
        const latest = data.data[0];
        records = [{
            title: clean(`${m.scheme_name || m.scheme_code} (AMFI ${m.scheme_code})`),
            url: `https://api.mfapi.in/mf/${encodeURIComponent(String(m.scheme_code))}/latest`,
            date: latest.date || null,
            summary: clean(`${m.fund_house || ''} — ${m.scheme_category || ''} Latest NAV: ₹${latest.nav} (${latest.date}).`, 280)
        }];
    } else if (id === 'india-isro' && (Array.isArray(data?.spacecrafts) || Array.isArray(data?.launchers))) {
        const isLaunch = Array.isArray(data?.launchers);
        const list = isLaunch ? data.launchers : data.spacecrafts;
        const qTerms = extractSearchTopic(_options?.query || '', 'isro india indian spacecraft spacecrafts satellite launch launcher launchers list')
            .toLowerCase().split(/\s+/).filter(t => t.length >= 2);
        const matched = qTerms.length
            ? list.filter(item => qTerms.some(t => String(item?.name || item?.id || '').toLowerCase().includes(t)))
            : [];
        const picked = (matched.length ? matched : list.slice(-6)).slice(0, 6);
        records = picked.map(item => {
            const label = String(item?.name || item?.id || '').trim();
            return {
                title: clean(`ISRO ${isLaunch ? 'Launcher' : 'Spacecraft'}: ${label}`),
                url: 'https://www.isro.gov.in/',
                date: null,
                summary: clean(`ISRO ${isLaunch ? 'launch vehicle' : 'spacecraft'} entry: ${label}.`, 240)
            };
        });
    } else if (id === 'us-nhtsa-recalls' && Array.isArray(data?.results)) {
        records = data.results.slice(0, 5).map(r => ({
            title: clean(`NHTSA Recall ${r.NHTSACampaignNumber || ''}: ${r.Component || 'Vehicle Safety'}`),
            url: 'https://www.nhtsa.gov/recalls',
            date: r.ReportReceivedDate || null,
            summary: clean(`${r.Manufacturer || ''} ${r.ModelYear || ''} ${r.Make || ''} ${r.Model || ''} — ${r.Summary || ''}`, 280)
        }));
    } else if (id === 'us-bls' && Array.isArray(data?.Results?.series)) {
        const s = data.Results.series[0];
        const names = {
            CUUR0000SA0: 'US CPI-U (All Items, SA/NSA)',
            LNS14000000: 'US Unemployment Rate (%)',
            CES0000000001: 'US Total Nonfarm Payrolls (thousands)'
        };
        const rows = Array.isArray(s?.data) ? s.data.slice(0, 4) : [];
        records = rows.map(r => ({
            title: clean(`${names[s.seriesID] || s.seriesID} — ${r.periodName} ${r.year}`),
            url: `https://data.bls.gov/timeseries/${encodeURIComponent(String(s.seriesID))}`,
            date: `${r.year}-${String(r.period || '').replace(/^M/, '')}`,
            observationPeriod: `${r.periodName} ${r.year}`,
            summary: clean(`${names[s.seriesID] || s.seriesID} in ${r.periodName} ${r.year}: ${r.value} (BLS series ${s.seriesID}).`, 240)
        }));
    } else if (id === 'us-epa-water' && Array.isArray(data)) {
        records = data.slice(0, 5).filter(w => w && w.pws_name).map(w => ({
            title: clean(`EPA Water System: ${w.pws_name} (${w.pwsid || ''})`),
            url: 'https://www.epa.gov/ground-water-and-drinking-water',
            date: null,
            summary: clean(`PWSID ${w.pwsid || ''} | Primacy: ${w.primacy_agency_code || ''} | Population served: ${w.population_served_count ?? 'n/a'} | Type: ${w.pws_type_code || ''}.`, 240)
        }));
    } else if (id === 'open-meteo-aqi' && data?.current) {
        const c = data.current;
        const placeLabel = _options?.resolvedCoordinateTarget?.label || _options?.resolvedCoordinateTarget?.name || `${data.latitude}, ${data.longitude}`;
        records = [{
            title: clean(`Air Quality (US AQI): ${placeLabel}`),
            url: 'https://open-meteo.com/en/docs/air-quality-api',
            date: c.time || null,
            summary: clean(`Current air quality at ${placeLabel}: US AQI ${c.us_aqi ?? 'n/a'}, PM2.5 ${c.pm2_5 ?? 'n/a'} µg/m³, PM10 ${c.pm10 ?? 'n/a'} µg/m³ (as of ${c.time || 'now'} UTC).`, 260)
        }];
    } else if (id === 'usaspending' && Array.isArray(data?.results)) {
        const terms = extractSearchTopic(_options?.query || '', 'us usa united states federal agency spending budget outlays government usaspending')
            .toLowerCase().split(/\s+/).filter(t => t.length >= 2);
        const rows = data.results.filter(a => a && a.agency_name);
        const matched = terms.length
            ? rows.filter(a => {
                const hay = `${a.agency_name} ${a.abbreviation || ''}`.toLowerCase();
                return terms.some(t => hay.includes(t));
            })
            : [];
        const picked = (matched.length ? matched : rows)
            .slice()
            .sort((a, b) => (Number(b.budget_authority_amount) || 0) - (Number(a.budget_authority_amount) || 0))
            .slice(0, 5);
        records = picked.map(a => {
            const slug = String(a.agency_slug || a.toptier_code || '').trim();
            const fmtUsd = v => Number.isFinite(Number(v)) ? `$${Math.round(Number(v)).toLocaleString('en-US')}` : 'n/a';
            return {
                title: clean(`${a.agency_name}${a.abbreviation ? ` (${a.abbreviation})` : ''}`),
                url: slug ? `https://www.usaspending.gov/agency/${encodeURIComponent(slug)}` : 'https://www.usaspending.gov/',
                date: a.active_fy ? String(a.active_fy) : null,
                summary: clean(`FY ${a.active_fy || 'current'} budgetary resources: ${fmtUsd(a.budget_authority_amount)}; outlays: ${fmtUsd(a.outlay_amount)}.`, 280)
            };
        });
    } else if (id === 'germany-nina' && Array.isArray(data)) {
        records = data.slice(0, 4).map(w => ({ title: clean(w.i18nTitle?.en || w.i18nTitle?.de || w.id), url: 'https://warnung.bund.de/', date: w.startDate || null, summary: clean(`${w.severity || ''} alert: ${w.i18nTitle?.en || w.i18nTitle?.de || ''}`, 280) }));
    } else if (id === 'singapore-weather' && Array.isArray(data?.items)) {
        const latest = data.items[0];
        records = (latest?.forecasts || []).slice(0, 6).map(f => ({ title: clean(`Singapore NEA: ${f.area} — ${f.forecast}`), url: 'https://www.weather.gov.sg/', date: latest.update_timestamp || null, summary: `${f.area}: ${f.forecast} (Valid ${latest.valid_period?.start || ''} to ${latest.valid_period?.end || ''}).` }));
    } else if (id === 'itunes-music' && Array.isArray(data?.results)) {
        records = data.results.slice(0, 5).map(t => ({ title: clean(`${t.trackName || t.collectionName} by ${t.artistName}`), url: t.trackViewUrl || t.collectionViewUrl || t.artistViewUrl, date: t.releaseDate || null, summary: `${clean(t.trackName, 90)} by ${clean(t.artistName, 80)} (Album: ${clean(t.collectionName, 90)}, Genre: ${clean(t.primaryGenreName, 60)}, Released: ${t.releaseDate?.slice(0, 10) || 'unknown'}).` }));
    } else if (id === 'listenbrainz' && Array.isArray(data?.payload?.artists)) {
        records = data.payload.artists.slice(0, 5).map(a => ({ title: clean(a.artist_name), url: a.artist_mbid ? `https://musicbrainz.org/artist/${a.artist_mbid}` : 'https://listenbrainz.org/', date: null, summary: `${clean(a.artist_name, 100)} — ${a.listen_count} ListenBrainz listens this period.` }));
    } else if (id === 'internet-archive' && Array.isArray(data?.response?.docs)) {
        records = data.response.docs.slice(0, 4).map(d => ({ title: clean(d.title || d.identifier), url: `https://archive.org/details/${encodeURIComponent(d.identifier)}`, date: d.date || d.publicdate || null, summary: clean(`${d.title || ''} (${d.mediatype || 'media'}) — ${d.description || d.creator || ''}`, 360) }));
    } else if (id === 'openverse-audio' && Array.isArray(data?.results)) {
        records = data.results.slice(0, 4).map(a => ({ title: clean(a.title), url: isPublicWebUrl(a.foreign_landing_url) ? a.foreign_landing_url : a.url, date: null, license: `${a.license} ${a.license_version || ''}`.trim(), summary: `${clean(a.title, 120)} by ${clean(a.creator || 'Unknown', 60)} (License: ${a.license || 'CC'}).` }));
    } else if (id === 'peertube-search' && Array.isArray(data?.data)) {
        records = data.data.slice(0, 4).map(v => ({ title: clean(v.name), url: v.url, date: v.publishedAt || null, license: clean(v.licence?.label) || null, summary: `${clean(v.name, 120)} (${clean(v.channel?.displayName) || 'PeerTube'}, ${clean(v.licence?.label) || 'license unconfirmed'}).` }));
    } else if (id === 'gbif' && Array.isArray(data?.results)) {
        records = data.results.slice(0, 4).map(item => ({ title: clean(item.scientificName || item.canonicalName), url: Number.isSafeInteger(item.key) ? `https://www.gbif.org/species/${item.key}` : '', rank: item.rank, kingdom: item.kingdom, family: item.family, datasetKey: item.datasetKey, date: null, scope: 'taxonomic metadata; not occurrence data' }));
    } else if (id === 'open-library' && Array.isArray(data?.docs)) {
        records = data.docs.slice(0, 4).map(b => ({ title: clean(b.title), url: b.key ? `https://openlibrary.org${b.key}` : 'https://openlibrary.org/', date: b.first_publish_year ? String(b.first_publish_year) : null, summary: `${clean(b.title, 140)} by ${clean((b.author_name || []).slice(0, 2).join(', ') || 'Unknown', 100)} (${b.first_publish_year || 'unknown year'}, ${b.edition_count || 0} editions).` }));
    } else if (id === 'wikidata' && Array.isArray(data?.search)) {
        records = data.search.slice(0, 4).map(e => ({ title: clean(`${e.label} (${e.id})`), url: `https://www.wikidata.org/wiki/${encodeURIComponent(e.id)}`, date: null, summary: clean(e.description || e.label, 280) }));
    } else if (id === 'tvmaze' && Array.isArray(data)) {
        records = data.slice(0, 4).map(item => ({ title: clean(item.show?.name), url: item.show?.url, date: item.show?.premiered || null, language: item.show?.language, summary: clean(item.show?.summary, 600), license: 'CC BY-SA; TVmaze attribution and ShareAlike apply' }));
    } else if (id === 'anilist' && Array.isArray(data?.data?.Page?.media)) {
        records = data.data.Page.media.slice(0, 4).map(m => ({ title: clean(m.title?.english || m.title?.romaji), url: m.siteUrl, date: m.seasonYear ? String(m.seasonYear) : null, summary: `${clean(m.title?.english || m.title?.romaji)} (${m.seasonYear || 'year unknown'}, ${m.episodes ?? '?'} eps, score: ${m.averageScore ?? 'n/a'}, genres: ${(m.genres || []).slice(0, 4).join(', ')}).` }));
    } else if (id === 'open-food-facts' && data?.status === 1 && /^\d{8,14}$/.test(data.code || '')) {
        const p = data.product;
        records = p?.product_name ? [{ title: clean(p.product_name), url: `https://world.openfoodfacts.org/product/${data.code}`, date: null, summary: `${clean(p.product_name, 100)} (${clean(p.brands, 60)}): Nutri-Score ${p.nutriscore_grade || 'unknown'}, energy ${p.nutriments?.['energy-kcal_100g'] ?? 'unknown'} kcal per 100 g. Open Food Facts contributor data.` }] : [];
    } else if (id === 'themealdb' && Array.isArray(data?.meals)) {
        records = data.meals.slice(0, 4).map(m => ({ title: clean(`${m.strMeal} (${m.strArea || ''} ${m.strCategory || ''})`), url: isPublicWebUrl(m.strSource) ? m.strSource : `https://www.themealdb.com/meal/${encodeURIComponent(m.idMeal)}`, date: null, summary: clean(m.strInstructions || m.strMeal, 450) }));
    }

    if (!records) throw new Error('Provider response schema invalid.');
    return records.filter(record => record.title && isPublicWebUrl(record.url) && inspectPromptSecurity(JSON.stringify(record)).safe);
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const TAMIL_MONTHS = ['ஜனவரி', 'பிப்ரவரி', 'மார்ச்', 'ஏப்ரல்', 'மே', 'ஜூன்', 'ஜூலை', 'ஆகஸ்ட்', 'செப்டம்பர்', 'அக்டோபர்', 'நவம்பர்', 'டிசம்பர்'];
const CPI_INTENT = /\b(?:cpi|consumer price index|inflation)\b|பணவீக்கம்|நுகர்வோர் விலைக் குறியீடு|panaveekkam/i;
const GSDP_INTENT = /\b(?:gsdp|gross state domestic product|state gdp)\b|மாநில மொத்த உள்நாட்டு உற்பத்தி/i;

async function readMospiData(entry, query, geography, options) {
    if (geography.countries.length !== 1 || geography.countries[0] !== 'IN') return [];
    const run = async (dataset, filters) => {
        if (typeof options.remoteCall !== 'function') throw new Error('MCP transport unavailable.');
        const response = await options.remoteCall({ serverUrl: entry.endpoint, toolName: 'get_data', args: { dataset, filters }, fetchFn: options.fetchFn, signal: options.signal, timeoutMs: entry.timeoutMs });
        if (response.isError) throw new Error('MoSPI read failed.');
        const parsed = JSON.parse(response.text);
        if (parsed.statusCode !== true || !Array.isArray(parsed.data)) throw new Error('MoSPI response schema invalid.');
        return parsed.data;
    };
    const tamilNadu = geography.regions.includes('IN-TN');
    if (GSDP_INTENT.test(query)) {
        if (!tamilNadu || /\b(?:quarter|growth|per capita|compare|versus|vs)\b/i.test(query)) return [];
        const fiscal = query.match(/\b(20\d{2})\s*[-–]\s*(?:20)?(\d{2})\b/);
        if (!fiscal || Number(fiscal[1]) < 2011 || Number(fiscal[2]) !== (Number(fiscal[1]) + 1) % 100) return [];
        const year = `${fiscal[1]}-${fiscal[2]}`;
        const rows = await run('NAS', { base_year: '2011-12', series: 'Current', frequency_code: 'Annually', indicator_code: '23', state_code: '24', year });
        return rows.filter(row => row.state === 'Tamil Nadu' && row.year === year && row.indicator === 'Gross State Domestic Product' && row.base_year === '2011-12' && row.unit === '₹ Crore' && /^\d+(?:\.\d+)?$/.test(row.current_price) && /^\d+(?:\.\d+)?$/.test(row.constant_price)).slice(0, 1).map(row => ({
            title: `Tamil Nadu Gross State Domestic Product in ${year}`, url: 'https://esankhyiki.mospi.gov.in/',
            country: 'IN', region: 'IN-TN', observationPeriod: year,
            date: null, currentPrice: Number(row.current_price), constantPrice: Number(row.constant_price), unit: 'INR crore', baseYear: '2011-12',
            summary: `Tamil Nadu GSDP in fiscal year ${year} was ${Number(row.current_price).toLocaleString('en-IN')} crore rupees at current prices and ${Number(row.constant_price).toLocaleString('en-IN')} crore rupees at constant 2011-12 prices. Source: NSO/MoSPI National Accounts Statistics.`
        }));
    }
    const temporalQuery = query.replace(/\b(?:base(?:\s+year)?\s*[:=]?\s*|base\s*[(-])(2012|2024)\b/gi, ' ');
    const year = Number(temporalQuery.match(/\b(20\d\d)\b/)?.[1]);
    const monthIndex = MONTHS.findIndex((month, index) => new RegExp(`\\b${month}\\b`, 'i').test(query) || query.includes(TAMIL_MONTHS[index]));
    if (!Number.isInteger(year) || year < 2012 || year > new Date().getUTCFullYear() || monthIndex < 0) return [];
    // IIP Monthly General Index support
    if (/\b(?:iip|industrial production|index of industrial production)\b/i.test(query)) {
        if (tamilNadu || year < 2023) return [];
        const filters = { base_year: '2022-23', frequency: 'Monthly', year, month_code: monthIndex + 1, type: 'General' };
        const rows = await run('IIP', filters);
        return rows.filter(row => Number(row.year) === year && row.month === MONTHS[monthIndex] && row.type === 'General' && row.category === 'General' && row.base_year === '2022-23' && /^\d+(?:\.\d+)?$/.test(row.index) && /^-?\d+(?:\.\d+)?$/.test(row.growth_rate)).slice(0, 1).map(row => ({
            title: `All India Index of Industrial Production (IIP) in ${row.month} ${year}`,
            url: 'https://esankhyiki.mospi.gov.in/', country: 'IN',
            observationPeriod: `${year}-${String(monthIndex + 1).padStart(2, '0')}`, date: null,
            summary: `All India General IIP (base ${row.base_year}) was ${row.index} in ${row.month} ${year} (${row.growth_rate}% YoY growth). Source: NSO, MoSPI.`
        }));
    }

    if (!CPI_INTENT.test(query)) return [];
    if (/\b(?:rural|urban|food|housing|fuel|compare|versus|vs)\b/i.test(query)) return [];
    const state = tamilNadu ? 'Tamil Nadu' : 'All India';
    const base = query.match(/\bbase(?:\s+year)?\s*[:=]?\s*(2012|2024)\b/i)?.[1] || (year >= 2026 ? '2024' : '2012');
    const newer = base === '2024';
    const filters = { base_year: base, series: 'Current', year, month_code: monthIndex + 1, state_code: newer ? (tamilNadu ? 31 : 1) : (tamilNadu ? 33 : 99), sector_code: 3, ...(!newer ? { group_code: '0', subgroup_code: '0.99' } : {}) };
    const rows = await run('CPI', filters);
    return rows.filter(row => row.state === state && row.month === MONTHS[monthIndex] && Number(row.year) === year && (row.baseyear || row.base_year) === base && row.sector === 'Combined' && (newer ? row.division === 'CPI (General)' && !row.group : row.group === 'General') && /^\d+(?:\.\d+)?$/.test(row.index) && /^-?\d+(?:\.\d+)?$/.test(row.inflation)).slice(0, 1).map(row => ({
        title: `${state} consumer price index and inflation in ${row.month} ${year}`,
        url: 'https://esankhyiki.mospi.gov.in/', country: 'IN', region: tamilNadu ? 'IN-TN' : null,
        observationPeriod: `${year}-${String(monthIndex + 1).padStart(2, '0')}`, date: null, status: row.status === 'F' ? 'final' : row.status === 'P' ? 'provisional' : 'unknown',
        summary: `${state} general combined consumer price index (${base}=100) was ${row.index} in ${row.month} ${year}, with ${row.inflation}% year-on-year inflation. Source: National Statistical Office, MoSPI.`
    }));
}

async function readWorldBankIndicators(entry, query, geography, options) {
    const selectedInd = WORLD_BANK_INDICATORS.find(i => i.match.test(query));
    if (!selectedInd || /\b(?:ppp|forecast|state)\b/i.test(query) || geography.regions.length || !geography.countries.length || geography.countries.length > 4) return [];
    const years = [...new Set(query.match(/\b(?:19[6-9]\d|20\d\d)\b/g) || [])];
    if (years.length > 1) return [];
    const year = years[0];
    const records = [];
    const signal = AbortSignal.any([AbortSignal.timeout(entry.timeoutMs), ...(options.signal ? [options.signal] : [])]);
    for (const country of geography.countries) {
        const url = new URL(`${country}/indicator/${selectedInd.code}`, entry.endpoint);
        url.searchParams.set('format', 'json');
        if (year) url.searchParams.set('date', year);
        else url.searchParams.set('mrnev', '1');
        try {
            const result = await fetchPublicResource(url.href, { signal, headers: { Accept: 'application/json' } }, { timeoutMs: entry.timeoutMs, maxBytes: entry.maxBytes, fetchFn: options.fetchFn });
            if (!result.ok) continue;
            const [meta, rows] = await result.json();
            const row = rows?.find(item => item.country?.id === country && item.indicator?.id === selectedInd.code && Number.isFinite(item.value) && (!year || item.date === year));
            if (!row) continue;
            const name = clean(row.country.value, 80);
            const period = clean(row.date, 4);
            const valFmt = selectedInd.unit === 'percent' ? `${Number(row.value).toFixed(2)}%` : row.value.toLocaleString('en-US');
            records.push({
                title: `${name} ${selectedInd.label}`,
                url: `https://data.worldbank.org/indicator/${selectedInd.code}?locations=${country}`,
                country, observationPeriod: period, date: meta?.lastupdated || null,
                value: row.value, unit: selectedInd.unit,
                summary: `${name} ${selectedInd.label} in ${period} was ${valFmt} (${selectedInd.unit}; World Bank WDI).`
            });
        } catch { if (signal.aborted) break; }
    }
    return records;
}

function buildRemoteMcpArgs(entry, query) {
    if (entry.id === 'twelveswaras') {
        const tradition = /\bhindustani\b/i.test(query) ? 'hindustani' : /\bcarnatic\b/i.test(query) ? 'carnatic' : undefined;
        const notesMatch = query.match(/\b((?:[SRGMDN][123]?|r|g|m|d|n)(?:\s+(?:[SRGMDN][123]?|r|g|m|d|n)){2,7})\b/);
        if (notesMatch && /\b(?:notes?|swara|swaras|which\s+ragas?)\b/i.test(query)) {
            return { toolName: 'raagas_with_notes', args: { notes: notesMatch[1], ...(tradition ? { tradition } : {}) } };
        }
        const name = extractSearchTopic(query, 'carnatic hindustani raga ragam raaga melakarta swara swaras notes find identify');
        return { toolName: 'find_raaga', args: { name, ...(tradition ? { tradition } : {}) } };
    }
    if (entry.id === 'huggingface-mcp') {
        const repoMatch = query.match(/\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\b/)?.[1];
        if (repoMatch) {
            return { toolName: 'hub_repo_details', args: { repo_ids: [repoMatch], repo_type: /\bdataset\b/i.test(query) ? 'dataset' : /\bspace\b/i.test(query) ? 'space' : 'model' } };
        }
        const path = /\bdataset/i.test(query) ? 'datasets' : /\bpaper/i.test(query) ? 'papers' : /\bspace/i.test(query) ? 'spaces' : 'models';
        const term = extractSearchTopic(query, 'hugging face huggingface hf model models dataset datasets space spaces paper papers');
        return { toolName: 'hf_fs', args: { operations: [{ cmd: 'search', args: [path, term] }] } };
    }
    if (entry.id === 'svelte-mcp') {
        const section = query.match(/(\$state|\$derived|\$effect|\$props|\$bindable|routing|load|stores|actions|snippets)/i)?.[1]
            || extractSearchTopic(query, 'svelte sveltekit docs documentation runes').split(/\s+/)[0]
            || '$state';
        return { toolName: 'get-documentation', args: { section } };
    }
    const parameters = Object.fromEntries(Object.entries(entry.requestParameters || {}).map(([key, value]) => [key, value === '$query' ? query : value]));
    return { toolName: entry.tools[0].name, args: parameters };
}

function recordSources(entry, records) {
    return records.map(record => source(record.title, record.url, record.summary || record.description || record.title, {
        publishedAt: record.date || null, publisher: entry.name, license: record.license || entry.license.summary,
        qualitySignals: ['free_public_api'], fullArticleText: record.summary || JSON.stringify(record)
    })).filter(Boolean);
}

export async function executeIntegrationLookup(args = {}, options = {}) {
    try {
        if (process.env.JARVIS_INTEGRATIONS_ENABLED === 'false') throw new Error('External integrations are disabled.');
        const query = outboundQuery(args.query);
        const selected = args.provider || selectIntegrations(query, options, { limit: 1, health: getIntegrationHealth })[0]?.id;
        const entry = getIntegration(selected);
        if (!entry?.enabled || entry.type === 'local_compute') throw new Error('No enabled external integration matches this query.');
        if (options.webMode === 'off') throw new Error('External integrations are disabled for this request.');
        const geography = options.geography || resolveIntegrationGeography(query, options);
        if (entry.coverage !== 'global' && (!geography.countries.every(country => entry.countries.includes(country)) || (entry.requiredCountry && !geography.countries.includes(entry.requiredCountry)))) throw new Error('The selected provider does not cover the requested country.');
        if (entry.requiredRegion && (!geography.regions?.includes(entry.requiredRegion) || geography.regions.some(region => !entry.regions.includes(region) && !entry.requiredRegion.startsWith(region + '-')))) throw new Error('The selected provider does not cover the requested region.');
        // Resolve coordinate requests before cache or quota access. A device
        // lookup can share a country and query with a different destination.
        let iso3ByCountry = options.iso3ByCountry || {};
        if (entry.id === 'imf-datamapper' && geography.countries.some(c => !iso3ByCountry[c])) {
            iso3ByCountry = { ...iso3ByCountry, ...await resolveIso3Countries(geography.countries, options).catch(() => ({})) };
        }
        let resolvedCoordinateTarget = validCoordinateTarget(options.resolvedCoordinateTarget);
        if (!resolvedCoordinateTarget && ['sunrise-sunset', 'met-norway', 'open-meteo-aqi', 'usgs-earthquakes'].includes(entry.id)) {
            resolvedCoordinateTarget = await geocodeNamedPlace(query, { ...options, allowBareTopic: entry.id === 'open-meteo-aqi' }).catch(() => null);
        }
        if (!resolvedCoordinateTarget && entry.id === 'usgs-earthquakes' && options.locationDependent === true
            && !resolveCoordinateTarget(query, options) && String(options.geographicPreference || '').trim()) {
            resolvedCoordinateTarget = await geocodeNamedPlace(
                `earthquake near ${String(options.geographicPreference).trim().slice(0, 80)}`,
                options
            ).catch(() => null);
        }
        const requestSpec = entry.type === 'public_api' && entry.id !== 'world-bank'
            ? buildIntegrationRequestSpec(entry, query, { ...options, geography, resolvedCoordinateTarget, iso3ByCountry }) : null;
        const cacheKey = buildCacheKey('integration-v2', query, {
            provider: entry.id, countries: geography.countries, regions: geography.regions,
            ...(['sunrise-sunset', 'met-norway', 'open-meteo-aqi', 'usgs-earthquakes'].includes(entry.id) ? { coordinateTarget: requestSpec.url } : {})
        });
        const useCache = false; // Realtime policy: integration data fetched live every turn.
        if (useCache && !options.skipCache) {
            const cached = await getCachedRAGEntry(cacheKey, { allowStale: false, timeoutMs: 300, signal: options.signal });
            if (cached?.data) return { ...cached.data, cached: true };
        }
        if (useCache && flights.has(cacheKey)) return await flights.get(cacheKey);
        if (getIntegrationHealth(entry.id).blockedUntil > Date.now()) throw new Error('Provider is temporarily unavailable; use live search fallback.');
        const store = options.quotaStore || quotaStore();
        const reserved = await store.transact(`integration:${entry.id}`, state => {
            const now = Date.now();
            const allowed = !(state.nextAt > now);
            return { state: allowed ? { nextAt: now + entry.rateLimits.minIntervalMs, updatedAt: now } : state, value: allowed };
        });
        if (!reserved) throw new Error('Provider rate reservation unavailable; use live search fallback.');
        const run = async () => {
            const started = Date.now();
            try {
                let records;
                let sources;
                if (entry.id === 'mospi' || entry.id === 'world-bank') {
                    records = entry.id === 'mospi'
                        ? await readMospiData(entry, query, geography, options)
                        : await readWorldBankIndicators(entry, query, geography, options);
                    sources = recordSources(entry, records);
                } else if (entry.type === 'remote_mcp') {
                    if (typeof options.remoteCall !== 'function') throw new Error('Existing MCP transport unavailable.');
                    const callSpec = buildRemoteMcpArgs(entry, query);
                    const result = await options.remoteCall({
                        serverUrl: entry.endpoint,
                        toolName: callSpec.toolName,
                        args: callSpec.args,
                        fetchFn: options.fetchFn,
                        signal: options.signal,
                        timeoutMs: entry.timeoutMs
                    });
                    if (result.isError || typeof result.text !== 'string' || !inspectPromptSecurity(result.text).safe) {
                        throw new Error('MCP read operation failed.');
                    }
                    sources = collectRemoteSources(result.rawResult || result.text, entry);
                    if (!sources.length) throw new Error('MCP result has no usable source attribution.');
                    records = [{ title: entry.name, excerpt: clean(result.text, 8500), url: sources[0].url, date: null }];
                } else {
                    const spec = requestSpec;
                    const response = await fetchPublicResource(
                        spec.url,
                        { signal: options.signal, method: spec.method, headers: spec.headers, ...(spec.body ? { body: spec.body } : {}) },
                        { timeoutMs: entry.timeoutMs, maxBytes: entry.maxBytes, fetchFn: options.fetchFn }
                    );
                    if (!response.ok) {
                        const seconds = Number(response.headers.get('retry-after'));
                        const date = Date.parse(response.headers.get('retry-after') || '');
                        const retryMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : Number.isFinite(date) ? Math.max(0, date - Date.now()) : 60000;
                        if (response.status === 429 || response.status === 503) {
                            health.set(entry.id, { ...getIntegrationHealth(entry.id), status: 'backoff', blockedUntil: Date.now() + Math.max(60000, Math.min(86400000, retryMs)) });
                        }
                        throw new Error(`Provider HTTP ${response.status}`);
                    }
                    records = normalizeIntegrationResponse(entry.id, await response.json(), {
                        ...options, query, geography, iso3ByCountry, resolvedCoordinateTarget,
                        earthquakeTarget: spec.earthquakeTarget, earthquakeWindow: spec.earthquakeWindow,
                        earthquakeRadiusKm: spec.earthquakeRadiusKm, earthquakeMinMagnitude: spec.earthquakeMinMagnitude,
                        indicator: /\binflation\b|\bcpi\b/i.test(query) ? 'PCPIPCH' : 'NGDP_RPCH',
                        years: [...new Set(query.match(/\b(?:20\d\d)\b/g) || [])]
                    });
                    sources = recordSources(entry, records);
                }
                if (!records.length || !sources.length) throw new Error('No attributable records returned; continue live search.');
                const retrievedAt = new Date().toISOString();
                const payload = { provider: entry.id, records, retrievedAt, sources, attribution: entry.license, untrustedExternalData: true };
                const output = { isError: false, text: JSON.stringify(payload), sources, structuredContent: payload };
                health.set(entry.id, { status: 'healthy', scope: 'warm_instance', lastSuccess: retrievedAt, latencyMs: Date.now() - started, failures: 0, blockedUntil: 0, rateCoordination: store.mode });
                if (useCache) await setCachedRAGEntry(cacheKey, output, entry.cacheTtlMs, { noSwr: true });
                return output;
            } catch (error) {
                const previous = getIntegrationHealth(entry.id);
                const failures = (previous.failures || 0) + 1;
                health.set(entry.id, { ...previous, status: 'degraded', failures, latencyMs: Date.now() - started, blockedUntil: Math.max(previous.blockedUntil || 0, failures >= 3 ? Date.now() + 60000 : 0) });
                return { isError: true, text: `Integration ${entry.id} unavailable. Continue the existing live search fallback.`, sources: [], errorCode: /schema/i.test(error.message) ? 'schema_invalid' : 'provider_unavailable' };
            }
        };
        const pending = run();
        if (useCache) flights.set(cacheKey, pending);
        try { return await pending; } finally { if (useCache) flights.delete(cacheKey); }
    } catch (error) {
        return { isError: true, text: clean(error.message, 200), sources: [] };
    }
}
