import { fetchWithLifecycle as fetch } from './request-lifecycle.js';
import { buildCacheKey, getCachedRAGEntry, setCachedRAGEntry } from './distributed-cache.js';

const WIKIDATA_API_URL = 'https://www.wikidata.org/w/api.php';
const COMMONS_API_URL = 'https://commons.wikimedia.org/w/api.php';
const EN_WIKI_API_URL = 'https://en.wikipedia.org/w/api.php';
const USER_AGENT = 'JARVIS/2.0 (+https://github.com/PrithvirajuVenkataraman/JARVIS)';
const DEFAULT_TIMEOUT_MS = 2800;
const META_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const VLM_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Structural Wikidata P31 (instance of) ontology classes — zero entity-name hardcoding.
export const WIKIDATA_CLASS_MAP = Object.freeze({
    // Person / human
    Q5: 'person',
    // Films / movies
    Q11424: 'movie',
    Q24862: 'movie',     // short film
    Q24869: 'movie',     // feature film
    Q93204: 'movie',     // documentary film
    Q202866: 'movie',    // animated film
    Q506240: 'movie',    // television film
    Q226730: 'movie',    // silent film
    Q1251807: 'movie',   // film remake
    Q18011172: 'movie',  // film project
    // TV / web series & programs
    Q5398426: 'tv_series',
    Q1259759: 'tv_series',  // miniseries
    Q526877: 'tv_series',   // web series
    Q15416: 'tv_series',    // television program
    Q21191270: 'tv_series', // TV series episode
    // Music / albums / songs
    Q482994: 'album',
    Q7366: 'album',      // song
    Q134556: 'album',    // single
    Q169930: 'album',    // EP
    Q208569: 'album',    // studio album
    Q2188189: 'album',   // musical work
    // Books / written works
    Q7725634: 'book',
    Q47461344: 'book',
    Q571: 'book',
    Q8261: 'book',       // novel
    Q49084: 'book',      // short story
    // Video games
    Q7889: 'video_game',
    Q7058673: 'video_game',
    // Events / incidents / disasters / wars / treaties
    Q2223653: 'event',   // terrorist attack
    Q1190554: 'event',   // occurrence
    Q198: 'event',       // war
    Q178561: 'event',    // battle
    Q180684: 'event',    // conflict
    Q350604: 'event',    // armed conflict
    Q124757: 'event',    // riot
    Q7944: 'event',      // earthquake
    Q8070: 'event',      // tsunami
    Q3839081: 'event',   // disaster
    Q8068: 'event',      // flood
    Q744913: 'event',    // aviation accident
    Q131569: 'event',    // treaty
    Q1656682: 'event',   // event
    Q159941: 'event',    // siege
    Q3882219: 'event',   // assassination
    Q12184: 'event',     // pandemic
    // Companies / organizations
    Q4830453: 'company',
    Q43229: 'company',
    Q783794: 'company',
    Q891723: 'company',
    Q167037: 'company',
    Q6881511: 'company',
    Q7210356: 'company',
    Q31855: 'company',
    // Places / geography
    Q515: 'place',
    Q5119: 'place',
    Q6256: 'place',
    Q3624078: 'place',
    Q10864048: 'place',
    Q486972: 'place',
    Q82794: 'place',
    // Landmarks / buildings / structures
    Q811979: 'landmark',
    Q41176: 'landmark',
    Q570116: 'landmark',
    Q4989906: 'landmark',
    Q33506: 'landmark',
    Q44539: 'landmark',
    Q16970: 'landmark',
    Q8502: 'landmark',
    // Software / products
    Q7397: 'product',
    Q166142: 'product',
    Q341: 'product',
    Q2424752: 'product'
});

const INCOMPATIBLE_TYPES = Object.freeze({
    event: new Set(['movie', 'tv_series', 'album', 'book', 'video_game', 'person']),
    incident: new Set(['movie', 'tv_series', 'album', 'book', 'video_game', 'person']),
    person: new Set(['movie', 'tv_series', 'album', 'book', 'video_game', 'event', 'company', 'place']),
    actor: new Set(['movie', 'tv_series', 'album', 'book', 'video_game', 'event', 'company', 'place']),
    director: new Set(['movie', 'tv_series', 'album', 'book', 'video_game', 'event', 'company', 'place']),
    musician: new Set(['movie', 'tv_series', 'book', 'video_game', 'event', 'company', 'place']),
    author: new Set(['movie', 'tv_series', 'album', 'video_game', 'event', 'company', 'place']),
    scientist: new Set(['movie', 'tv_series', 'album', 'book', 'video_game', 'event', 'company', 'place']),
    political_figure: new Set(['movie', 'tv_series', 'album', 'book', 'video_game', 'event', 'company', 'place']),
    company: new Set(['movie', 'tv_series', 'album', 'book', 'video_game', 'person', 'event']),
    place: new Set(['movie', 'tv_series', 'album', 'book', 'video_game', 'person', 'event']),
    landmark: new Set(['movie', 'tv_series', 'album', 'book', 'video_game', 'person']),
    movie: new Set(['person', 'event', 'company', 'place', 'book', 'album']),
    tv_series: new Set(['person', 'event', 'company', 'place', 'book', 'album']),
    book: new Set(['person', 'event', 'company', 'place', 'movie', 'tv_series']),
    album: new Set(['person', 'event', 'company', 'place', 'movie', 'tv_series']),
    product: new Set(['person', 'event', 'movie', 'tv_series', 'album'])
});

const stripHtml = value => String(value || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
const normalizeExpectedType = (value = '') => String(value || '').trim().toLowerCase().replace(/\s+/g, '_');

function inferClassFromLabel(label = '') {
    const l = String(label || '').toLowerCase();
    if (!l) return '';
    if (/\b(?:film|movie|motion picture|documentary)\b/.test(l)) return 'movie';
    if (/\b(?:television series|tv series|web series|miniseries|television program)\b/.test(l)) return 'tv_series';
    if (/\b(?:album|song|single|extended play|soundtrack|musical work)\b/.test(l)) return 'album';
    if (/\b(?:book|novel|literary work|written work|short story)\b/.test(l)) return 'book';
    if (/\b(?:video game)\b/.test(l)) return 'video_game';
    if (/\b(?:terrorist attack|attack|war|battle|conflict|disaster|earthquake|tsunami|riot|treaty|siege|assassination|pandemic|accident|event|occurrence)\b/.test(l)) return 'event';
    if (/\b(?:human|person|actor|actress|singer|writer|politician|scientist)\b/.test(l)) return 'person';
    if (/\b(?:company|business|enterprise|corporation|organization|political party)\b/.test(l)) return 'company';
    if (/\b(?:city|country|sovereign state|capital|town|village|district|state|region)\b/.test(l)) return 'place';
    if (/\b(?:building|monument|museum|temple|church|stadium|landmark|mountain|bridge)\b/.test(l)) return 'landmark';
    if (/\b(?:software|application|product|operating system)\b/.test(l)) return 'product';
    return '';
}

function createScopedSignal(timeoutMs, parentSignal) {
    const controller = new AbortController();
    const onAbort = () => controller.abort(parentSignal?.reason);
    if (parentSignal?.aborted) onAbort();
    else parentSignal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), Math.max(200, timeoutMs));
    return {
        signal: controller.signal,
        dispose() { clearTimeout(timer); parentSignal?.removeEventListener('abort', onAbort); }
    };
}

/**
 * Fetches Wikidata P31 (instance of) Q-IDs + semantic classes + labels for a Q-entity.
 * Cached in L1 + L2 Upstash Redis for 24h.
 */
export async function fetchWikidataInstanceClasses(wikidataId, options = {}) {
    const qid = String(wikidataId || '').trim().toUpperCase();
    if (!/^Q\d+$/.test(qid)) return { qid: '', classIds: [], types: [], labels: [] };

    const cacheKey = buildCacheKey('wd_p31', qid);
    if (false) { // Realtime policy: media verification always live
        const hit = await getCachedRAGEntry(cacheKey).catch(() => null);
        if (hit?.hit && hit.data) return hit.data;
    }

    const scope = createScopedSignal(options.timeoutMs || DEFAULT_TIMEOUT_MS, options.signal);
    try {
        const url = new URL(WIKIDATA_API_URL);
        url.searchParams.set('action', 'wbgetentities');
        url.searchParams.set('ids', qid);
        url.searchParams.set('props', 'claims|labels');
        url.searchParams.set('languages', 'en');
        url.searchParams.set('format', 'json');
        url.searchParams.set('origin', '*');

        const res = await fetch(url.toString(), {
            headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
            signal: scope.signal
        });
        if (!res.ok) return { qid, classIds: [], types: [], labels: [] };
        const data = await res.json();
        const entity = data?.entities?.[qid];
        const p31Claims = Array.isArray(entity?.claims?.P31) ? entity.claims.P31 : [];
        const classIds = [...new Set(
            p31Claims
                .map(c => c?.mainsnak?.datavalue?.value?.id)
                .filter(id => typeof id === 'string' && /^Q\d+$/.test(id))
        )].slice(0, 8);

        const mappedTypes = new Set();
        const unknownIds = [];
        for (const id of classIds) {
            if (WIKIDATA_CLASS_MAP[id]) mappedTypes.add(WIKIDATA_CLASS_MAP[id]);
            else unknownIds.push(id);
        }

        const labels = [];
        // Only issue a label lookup when P31 contains Q-IDs not already in our ontology map.
        if (unknownIds.length > 0 && mappedTypes.size === 0) {
            const labelUrl = new URL(WIKIDATA_API_URL);
            labelUrl.searchParams.set('action', 'wbgetentities');
            labelUrl.searchParams.set('ids', unknownIds.slice(0, 5).join('|'));
            labelUrl.searchParams.set('props', 'labels');
            labelUrl.searchParams.set('languages', 'en');
            labelUrl.searchParams.set('format', 'json');
            labelUrl.searchParams.set('origin', '*');
            const lRes = await fetch(labelUrl.toString(), {
                headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
                signal: scope.signal
            }).catch(() => null);
            if (lRes?.ok) {
                const lData = await lRes.json().catch(() => null);
                for (const id of unknownIds.slice(0, 5)) {
                    const label = lData?.entities?.[id]?.labels?.en?.value || '';
                    if (label) {
                        labels.push(label);
                        const inferred = inferClassFromLabel(label);
                        if (inferred) mappedTypes.add(inferred);
                    }
                }
            }
        }

        const result = { qid, classIds, types: [...mappedTypes], labels };
        await setCachedRAGEntry(cacheKey, result, { ttlMs: META_CACHE_TTL_MS }).catch(() => {});
        return result;
    } catch {
        return { qid, classIds: [], types: [], labels: [] };
    } finally {
        scope.dispose();
    }
}

/**
 * Pure ontology verification comparing an expected semantic type against Wikidata P31 classes.
 */
export function verifyWikidataTypeAlignment({ expectedType = '', actualTypes = [], targetDomain = '' } = {}) {
    const requested = normalizeExpectedType(targetDomain || expectedType);
    const types = Array.isArray(actualTypes) ? actualTypes.map(normalizeExpectedType).filter(Boolean) : [];
    if (!types.length) {
        return { aligned: true, confidence: 'low', reason: 'wikidata_p31_missing', actualType: '' };
    }
    if (!requested || requested === 'entity' || requested === 'other' || requested === 'concept') {
        return { aligned: true, confidence: 'medium', reason: 'no_strict_expected_type', actualType: types[0] };
    }
    // Direct match (treat actor/director/musician/author/scientist/political_figure as person)
    const personAlias = new Set(['person', 'actor', 'director', 'musician', 'author', 'scientist', 'political_figure']);
    const expectedMatches = types.some(t => t === requested || (personAlias.has(requested) && t === 'person') || (requested === 'incident' && t === 'event'));
    if (expectedMatches) {
        return { aligned: true, confidence: 'high', reason: 'wikidata_p31_match', actualType: types.find(t => t === requested) || types[0] };
    }
    const blocked = INCOMPATIBLE_TYPES[requested];
    if (blocked && types.some(t => blocked.has(t))) {
        const offending = types.find(t => blocked.has(t));
        return { aligned: false, confidence: 'high', reason: `wikidata_p31_mismatch:${offending}_vs_${requested}`, actualType: offending };
    }
    return { aligned: true, confidence: 'medium', reason: 'wikidata_p31_compatible', actualType: types[0] };
}

/**
 * Parses a Wikimedia Commons or English Wikipedia upload URL into `{ wiki, filename }`.
 */
export function extractWikimediaFileInfo(imageUrl = '') {
    if (!imageUrl || typeof imageUrl !== 'string') return null;
    try {
        const u = new URL(imageUrl);
        if (u.protocol !== 'https:') return null;
        if (!/^(?:upload\.wikimedia\.org|commons\.wikimedia\.org)$/i.test(u.hostname)) return null;
        const parts = u.pathname.split('/').filter(Boolean);
        // e.g. /wikipedia/commons/thumb/a/ab/File_Name.jpg/320px-File_Name.jpg
        //   or /wikipedia/en/a/ab/Poster.jpg
        const wikiIdx = parts.indexOf('wikipedia');
        if (wikiIdx === -1 || wikiIdx + 1 >= parts.length) return null;
        const wiki = parts[wikiIdx + 1]; // 'commons' or 'en'
        if (wiki !== 'commons' && wiki !== 'en') return null;
        const thumbIdx = parts.indexOf('thumb');
        let rawName = '';
        if (thumbIdx !== -1 && thumbIdx + 3 < parts.length) {
            rawName = parts[thumbIdx + 3];
        } else {
            rawName = parts[parts.length - 1];
        }
        const filename = decodeURIComponent(rawName || '').replace(/^\d+px-/, '').trim();
        if (!filename || !/\.[a-z0-9]{2,5}$/i.test(filename)) return null;
        return { wiki, filename };
    } catch {
        return null;
    }
}

/**
 * Fetches Wikimedia Commons / Wikipedia imageinfo + extmetadata for a thumbnail URL.
 * Cached in L1 + L2 Upstash Redis for 24h.
 */
export async function fetchCommonsImageMetadata(imageUrl, options = {}) {
    const info = extractWikimediaFileInfo(imageUrl);
    if (!info) return null;

    const cacheKey = buildCacheKey('commons_meta', `${info.wiki}:${info.filename}`);
    if (false) { // Realtime policy: media verification always live
        const hit = await getCachedRAGEntry(cacheKey).catch(() => null);
        if (hit?.hit && hit.data) return hit.data;
    }

    const scope = createScopedSignal(options.timeoutMs || DEFAULT_TIMEOUT_MS, options.signal);
    const apiBase = info.wiki === 'en' ? EN_WIKI_API_URL : COMMONS_API_URL;
    try {
        const url = new URL(apiBase);
        url.searchParams.set('action', 'query');
        url.searchParams.set('titles', `File:${info.filename}`);
        url.searchParams.set('prop', 'imageinfo');
        url.searchParams.set('iiprop', 'url|size|mime|extmetadata');
        url.searchParams.set('format', 'json');
        url.searchParams.set('origin', '*');

        const res = await fetch(url.toString(), {
            headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
            signal: scope.signal
        });
        if (!res.ok) return null;
        const data = await res.json();
        const page = Object.values(data?.query?.pages || {})[0];
        const ii = page?.imageinfo?.[0];
        if (!ii) return null;

        const ext = ii.extmetadata || {};
        const objectName = stripHtml(ext.ObjectName?.value || '');
        const description = stripHtml(ext.ImageDescription?.value || '').slice(0, 500);
        const categories = stripHtml(ext.Categories?.value || '').slice(0, 600);
        const license = stripHtml(ext.LicenseShortName?.value || '').slice(0, 80);
        const mime = String(ii.mime || '').toLowerCase();
        const width = Number(ii.width) || 0;
        const height = Number(ii.height) || 0;
        const aspectRatio = width > 0 && height > 0 ? Number((width / height).toFixed(3)) : 0;
        const combined = `${info.filename} ${objectName} ${description} ${categories}`.toLowerCase();

        const metadata = {
            wiki: info.wiki,
            filename: info.filename,
            mime,
            width,
            height,
            aspectRatio,
            objectName,
            description,
            categories,
            license,
            isSvg: mime === 'image/svg+xml' || /\.svg$/i.test(info.filename),
            isPoster: /\b(?:film posters?|movie posters?|theatrical poster|dvd cover|blu-ray cover|video game covers?|album covers?|book covers?|soundtrack cover|fair use.*poster|non-free.*poster)\b/i.test(combined),
            isMap: /\b(?:locator map|location map|relief map|svg map|outline map|maps? of)\b/i.test(combined),
            isFlagOrEmblem: /\b(?:flags? of|coat of arms|emblem of|seal of|national flag)\b/i.test(combined),
            isLogo: /\b(?:logos? of|wordmark|brand logo|company logo|non-free logos?)\b/i.test(combined)
        };
        await setCachedRAGEntry(cacheKey, metadata, { ttlMs: META_CACHE_TTL_MS }).catch(() => {});
        return metadata;
    } catch {
        return null;
    } finally {
        scope.dispose();
    }
}

/**
 * Verifies Wikimedia Commons image metadata against the prompt's semantic entity & type.
 */
export function verifyCommonsMetadataAlignment({ metadata, expectedType = '', targetDomain = '', allowCreative = false } = {}) {
    if (!metadata || typeof metadata !== 'object') {
        return { aligned: true, confidence: 'low', sparse: true, reason: 'commons_metadata_unavailable' };
    }
    const requested = normalizeExpectedType(targetDomain || expectedType);
    const metaTextLen = (metadata.description || '').length + (metadata.categories || '').length + (metadata.objectName || '').length;
    const sparse = metaTextLen < 20;

    if (metadata.mime && !metadata.mime.startsWith('image/')) {
        return { aligned: false, confidence: 'high', sparse, reason: 'invalid_media_mime' };
    }
    if (metadata.width > 0 && metadata.height > 0) {
        if (metadata.width < 80 || metadata.height < 80) {
            return { aligned: false, confidence: 'high', sparse, reason: 'thumbnail_too_small' };
        }
        if (metadata.aspectRatio > 5.5 || metadata.aspectRatio < 0.18) {
            return { aligned: false, confidence: 'high', sparse, reason: 'extreme_aspect_ratio' };
        }
    }

    const nonCreativeTarget = ['event', 'incident', 'person', 'actor', 'director', 'musician', 'author', 'scientist', 'political_figure', 'place', 'landmark', 'company'].includes(requested);
    if (!allowCreative && nonCreativeTarget && metadata.isPoster) {
        return { aligned: false, confidence: 'high', sparse, reason: `poster_on_${requested}` };
    }
    const wantsRealPhoto = ['person', 'actor', 'director', 'musician', 'author', 'scientist', 'political_figure', 'movie', 'tv_series', 'album'].includes(requested);
    if (wantsRealPhoto && (metadata.isMap || metadata.isFlagOrEmblem)) {
        return { aligned: false, confidence: 'high', sparse, reason: `map_or_flag_on_${requested}` };
    }
    if (['person', 'actor', 'director', 'musician', 'author', 'scientist', 'political_figure', 'event', 'incident'].includes(requested) && metadata.isLogo) {
        return { aligned: false, confidence: 'high', sparse, reason: `logo_on_${requested}` };
    }

    return { aligned: true, confidence: sparse ? 'low' : 'high', sparse, reason: sparse ? 'commons_metadata_sparse' : 'commons_metadata_ok' };
}

function isAllowedThumbFetchUrl(rawUrl) {
    try {
        const u = new URL(rawUrl);
        if (u.protocol !== 'https:') return false;
        const allowed = ['upload.wikimedia.org', 'commons.wikimedia.org', 'image.tmdb.org', 'images.unsplash.com'];
        return allowed.some(h => u.hostname === h || u.hostname.endsWith(`.${h}`));
    } catch {
        return false;
    }
}

/**
 * Optional, cached Vision-LLM verification gate. Runs ONLY when explicitly enabled
 * (JARVIS_MEDIA_VLM_VERIFY=true or options.forceVlm=true) AND Wikidata/Commons metadata
 * is ambiguous or sparse. Fails open-safe on 429/timeout so it never blocks answers.
 */
export async function verifyThumbnailWithOptionalVlm({ imageUrl, entityTitle, expectedType = '', query = '', forceVlm = false, signal, timeoutMs = 3500, geminiKey = '' } = {}) {
    const enabled = forceVlm || process.env.JARVIS_MEDIA_VLM_VERIFY === 'true';
    if (!enabled || !imageUrl || !entityTitle || !isAllowedThumbFetchUrl(imageUrl)) {
        return { checked: false, aligned: true, reason: 'vlm_disabled' };
    }
    const apiKey = String(geminiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
    if (!apiKey) return { checked: false, aligned: true, reason: 'vlm_no_key' };

    const cacheKey = buildCacheKey('vlm_verify', `${imageUrl}|${entityTitle}|${expectedType}`);
    const hit = await getCachedRAGEntry(cacheKey).catch(() => null);
    if (hit?.hit && hit.data) return { ...hit.data, cacheHit: true };

    const scope = createScopedSignal(timeoutMs, signal);
    try {
        const imgRes = await fetch(imageUrl, { headers: { 'User-Agent': USER_AGENT }, signal: scope.signal });
        if (!imgRes.ok) return { checked: false, aligned: true, reason: 'vlm_image_fetch_failed' };
        const mime = String(imgRes.headers?.get('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
        if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(mime)) {
            return { checked: false, aligned: true, reason: 'vlm_unsupported_mime' };
        }
        const buf = Buffer.from(await imgRes.arrayBuffer());
        if (!buf.length || buf.length > 2 * 1024 * 1024) {
            return { checked: false, aligned: true, reason: 'vlm_image_size_out_of_bounds' };
        }

        const prompt = `Does this image accurately represent the requested subject "${entityTitle}" (expected type: "${expectedType || 'general'}", user prompt: "${String(query || '').slice(0, 160)}")? Reject movie/TV posters when the subject is a real-world event, person, or place, and reject unrelated logos/maps/diagrams. Reply strictly JSON: {"matches": true, "reason": "short reason"}`;
        const vRes = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
            jarvisBudget: { purpose: 'extraction', complexity: 'instant', deadlineAt: Date.now() + timeoutMs, responseRequirements: { targetOutputTokens: 256, minOutputTokens: 32, reasoningEffort: 'none' } },
            signal: scope.signal,
            body: JSON.stringify({
                contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType: mime, data: buf.toString('base64') } }] }],
                generationConfig: { temperature: 0, maxOutputTokens: 256, responseMimeType: 'application/json' }
            })
        });
        if (!vRes.ok) return { checked: false, aligned: true, reason: `vlm_http_${vRes.status}` };
        const data = await vRes.json();
        const text = (data?.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
        const parsed = JSON.parse(String(text).replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, ''));
        const verdict = { checked: true, aligned: parsed?.matches !== false, reason: String(parsed?.reason || '').slice(0, 120) || (parsed?.matches === false ? 'vlm_mismatch' : 'vlm_match') };
        await setCachedRAGEntry(cacheKey, verdict, { ttlMs: VLM_CACHE_TTL_MS }).catch(() => {});
        return verdict;
    } catch {
        return { checked: false, aligned: true, reason: 'vlm_unavailable' };
    } finally {
        scope.dispose();
    }
}

/**
 * Full tiered media cross-verification pipeline:
 * 1) Wikidata P31 ontology alignment (deterministic, cached 24h)
 * 2) Wikimedia Commons imageinfo + extmetadata check (deterministic, cached 24h)
 * 3) Optional VLM spot-check ONLY when metadata is ambiguous/sparse and enabled
 */
export async function verifyEntityMedia({ entity, query = '', expectedType = '', targetDomain = '', allowCreative = false, signal, timeoutMs = DEFAULT_TIMEOUT_MS, forceVlm = false } = {}) {
    if (!entity) return { entityAllowed: false, imageAllowed: false, reason: 'no_entity', checks: {} };
    const effectiveExpected = normalizeExpectedType(targetDomain || expectedType);
    const wdData = entity.wikidataId ? await fetchWikidataInstanceClasses(entity.wikidataId, { signal, timeoutMs }) : { qid: '', classIds: [], types: [], labels: [] };
    const wdCheck = verifyWikidataTypeAlignment({ expectedType: effectiveExpected, actualTypes: wdData.types, targetDomain });
    if (!wdCheck.aligned) {
        return { entityAllowed: false, imageAllowed: false, reason: wdCheck.reason, checks: { wikidata: wdCheck, wikidataClasses: wdData.classIds, wikidataTypes: wdData.types } };
    }

    const imageUrl = entity.image?.url || '';
    if (!imageUrl) {
        return { entityAllowed: true, imageAllowed: false, reason: 'no_image', checks: { wikidata: wdCheck, wikidataTypes: wdData.types } };
    }
    const commonsMeta = await fetchCommonsImageMetadata(imageUrl, { signal, timeoutMs });
    const commonsCheck = verifyCommonsMetadataAlignment({ metadata: commonsMeta, expectedType: effectiveExpected || wdCheck.actualType, targetDomain, allowCreative });
    if (!commonsCheck.aligned) {
        return { entityAllowed: true, imageAllowed: false, reason: commonsCheck.reason, checks: { wikidata: wdCheck, commons: commonsCheck, commonsMeta } };
    }

    let vlmCheck = { checked: false, aligned: true, reason: 'vlm_skipped_confident_metadata' };
    if (forceVlm || (wdCheck.confidence !== 'high' && commonsCheck.sparse)) {
        vlmCheck = await verifyThumbnailWithOptionalVlm({
            imageUrl,
            entityTitle: entity.fullName || entity.name || '',
            expectedType: effectiveExpected || wdCheck.actualType,
            query,
            forceVlm,
            signal
        });
        if (!vlmCheck.aligned) {
            return { entityAllowed: true, imageAllowed: false, reason: vlmCheck.reason, checks: { wikidata: wdCheck, commons: commonsCheck, vlm: vlmCheck } };
        }
    }

    return {
        entityAllowed: true,
        imageAllowed: true,
        reason: 'verified',
        checks: {
            wikidata: wdCheck,
            wikidataTypes: wdData.types,
            commons: commonsCheck,
            vlm: vlmCheck
        }
    };
}
