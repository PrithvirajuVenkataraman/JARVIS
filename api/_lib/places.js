/**
 * Semantic nearby-places service (Item B).
 *
 * Intent detection is NOT done here: the LLM router decides semantically
 * whether a turn is a local-place request and emits a structured
 * `placeRequest`. This module only sanitises that structure, maps the
 * router-chosen category to OpenStreetMap tags (a data table), queries
 * Overpass server-side, ranks/dedupes results, and builds the answer
 * payload (cards + spoken summary). There are deliberately no keyword
 * lists or regexes here that classify raw user text.
 */

const USER_AGENT = 'JARVIS-Assistant/1.0 (nearby places; contact via app)';
const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
const NOMINATIM_SEARCH_URL = 'https://nominatim.openstreetmap.org/search';
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 200;

export const PLACES_EXECUTE_CONFIDENCE = 0.7;
export const PLACES_SEARCH_CONFIDENCE = 0.4;

/**
 * Category -> OSM tag selectors. Keys are the router's category vocabulary
 * (data table, not intent detection). Each selector is [key, valueRegex]
 * applied to node/way/relation. `radiusMeters` is the default search
 * radius for the category; user/router radius is clamped around it.
 */
export const PLACE_CATEGORY_TAGS = Object.freeze({
    restaurant: { radiusMeters: 3000, selectors: [['amenity', 'restaurant|fast_food|food_court']] },
    cafe: { radiusMeters: 1500, selectors: [['amenity', 'cafe']] },
    coffee: { radiusMeters: 1500, selectors: [['amenity', 'cafe'], ['cuisine', 'coffee_shop']] },
    bar: { radiusMeters: 3000, selectors: [['amenity', 'bar|pub|biergarten|nightclub']] },
    bakery: { radiusMeters: 2000, selectors: [['shop', 'bakery|pastry']] },
    park: { radiusMeters: 5000, selectors: [['leisure', 'park|garden|nature_reserve'], ['boundary', 'national_park']] },
    attraction: { radiusMeters: 8000, selectors: [['tourism', 'attraction|viewpoint|theme_park|zoo|aquarium|gallery']] },
    sightseeing: { radiusMeters: 8000, selectors: [['tourism', 'attraction|viewpoint|museum|gallery|zoo|aquarium'], ['historic', 'monument|castle|fort|memorial']] },
    museum: { radiusMeters: 8000, selectors: [['tourism', 'museum|gallery']] },
    shopping: { radiusMeters: 5000, selectors: [['shop', 'mall|department_store|supermarket|clothes|electronics'], ['amenity', 'marketplace']] },
    hotel: { radiusMeters: 5000, selectors: [['tourism', 'hotel|hostel|guest_house|motel|apartment']] },
    gym: { radiusMeters: 3000, selectors: [['leisure', 'fitness_centre|sports_centre'], ['amenity', 'gym']] },
    pharmacy: { radiusMeters: 2000, selectors: [['amenity', 'pharmacy'], ['shop', 'chemist']] },
    hospital: { radiusMeters: 5000, selectors: [['amenity', 'hospital|clinic|doctors']] },
    atm: { radiusMeters: 1500, selectors: [['amenity', 'atm|bank']] },
    fuel: { radiusMeters: 5000, selectors: [['amenity', 'fuel|charging_station']] },
    cinema: { radiusMeters: 5000, selectors: [['amenity', 'cinema|theatre']] },
    place_of_worship: { radiusMeters: 5000, selectors: [['amenity', 'place_of_worship']] },
    generic: {
        radiusMeters: 4000,
        selectors: [
            ['amenity', 'restaurant|cafe|bar|pub|fast_food|cinema|theatre|marketplace'],
            ['tourism', 'attraction|museum|viewpoint|gallery|zoo|aquarium'],
            ['leisure', 'park|garden']
        ]
    }
});

// Router category synonyms -> table key (structured-data normalisation only).
const CATEGORY_ALIASES = Object.freeze({
    food: 'restaurant', dining: 'restaurant', dinner: 'restaurant', lunch: 'restaurant',
    breakfast: 'cafe', brunch: 'cafe', coffee_shop: 'coffee',
    drinks: 'bar', nightlife: 'bar', pub: 'bar',
    places_to_visit: 'sightseeing', things_to_do: 'sightseeing', tourist_attraction: 'attraction',
    mall: 'shopping', shop: 'shopping', store: 'shopping', market: 'shopping',
    stay: 'hotel', lodging: 'hotel', accommodation: 'hotel',
    fitness: 'gym', workout: 'gym',
    chemist: 'pharmacy', medical: 'hospital', clinic: 'hospital',
    movie: 'cinema', theatre: 'cinema', theater: 'cinema',
    temple: 'place_of_worship', church: 'place_of_worship', mosque: 'place_of_worship',
    gas: 'fuel', petrol: 'fuel', ev_charging: 'fuel',
    other: 'generic', place: 'generic', places: 'generic', venue: 'generic'
});

function cleanText(value, maxLen = 120) {
    return String(value || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

export function normalizePlaceCategory(value) {
    const raw = cleanText(value, 40).toLowerCase().replace(/[^a-z_ -]/g, '').replace(/[\s-]+/g, '_');
    if (!raw) return 'generic';
    if (Object.hasOwn(PLACE_CATEGORY_TAGS, raw)) return raw;
    if (Object.hasOwn(CATEGORY_ALIASES, raw)) return CATEGORY_ALIASES[raw];
    return 'generic';
}

/**
 * Validate/sanitise the router's structured placeRequest. Returns null when
 * absent/not an object (heuristic fallback path stays unchanged).
 */
export function sanitizePlaceRequest(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const confidenceRaw = Number(raw.confidence);
    const confidence = Number.isFinite(confidenceRaw)
        ? Math.min(1, Math.max(0, confidenceRaw))
        : 0;
    const radiusRaw = Number(raw.radiusMeters);
    const constraints = Array.isArray(raw.constraints)
        ? [...new Set(raw.constraints.map(c => cleanText(c, 40).toLowerCase()).filter(Boolean))].slice(0, 6)
        : [];
    return {
        isLocalPlaceRequest: raw.isLocalPlaceRequest === true,
        confidence,
        category: normalizePlaceCategory(raw.category),
        constraints,
        area: cleanText(raw.area, 100),
        radiusMeters: Number.isFinite(radiusRaw) && radiusRaw > 0
            ? Math.round(Math.min(15000, Math.max(300, radiusRaw)))
            : null,
        openNow: raw.openNow === true,
        followUpOfPreviousPlaces: raw.followUpOfPreviousPlaces === true
    };
}

export function categoryRadiusMeters(category, requestedRadius) {
    const base = PLACE_CATEGORY_TAGS[normalizePlaceCategory(category)]?.radiusMeters || 4000;
    if (!Number.isFinite(requestedRadius) || requestedRadius <= 0) return base;
    // Honour an explicit radius but clamp to a sane band around the default.
    return Math.round(Math.min(Math.max(requestedRadius, 300), Math.max(base * 2, 3000), 15000));
}

export function roundCoord(value, dp = 3) {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    const factor = 10 ** dp;
    return Math.round(n * factor) / factor;
}

export function haversineMeters(lat1, lon1, lat2, lon2) {
    const toRad = d => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2
        + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return Math.round(6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

export function formatDistanceLabel(meters) {
    if (!Number.isFinite(meters) || meters < 0) return '';
    if (meters < 950) return `${Math.round(meters / 10) * 10} m away`;
    return `${(meters / 1000).toFixed(1)} km away`;
}

const DAY_CODES = ['su', 'mo', 'tu', 'we', 'th', 'fr', 'sa'];

/**
 * Best-effort open-now from an OSM opening_hours string. Supports "24/7",
 * plain ranges ("09:00-22:00"), day-prefixed rules ("Mo-Fr 09:00-22:00;
 * Sa 10:00-14:00"), overnight ranges and "off". Anything unparseable
 * returns null (unknown) rather than guessing.
 */
export function parseOpeningHoursOpenNow(openingHours, now = new Date()) {
    const raw = String(openingHours || '').trim();
    if (!raw) return null;
    if (/^24\/7$/i.test(raw)) return true;
    const today = DAY_CODES[now.getDay()];
    const minutes = now.getHours() * 60 + now.getMinutes();
    let sawApplicableRule = false;
    let sawAnyRule = false;
    for (const part of raw.split(';')) {
        const rule = part.trim();
        if (!rule) continue;
        const match = rule.match(/^(?:([A-Za-z]{2}(?:\s*[-,]\s*[A-Za-z]{2})*)\s+)?(.+)$/);
        if (!match) continue;
        const [, dayPart, timePart] = match;
        let applies = true;
        if (dayPart) {
            const days = new Set();
            for (const token of dayPart.split(',')) {
                const range = token.trim().toLowerCase().split('-').map(s => s.trim());
                if (range.length === 2) {
                    const order = ['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su'];
                    let i = order.indexOf(range[0]);
                    const end = order.indexOf(range[1]);
                    if (i < 0 || end < 0) { applies = false; break; }
                    while (true) {
                        days.add(order[i]);
                        if (i === end) break;
                        i = (i + 1) % 7;
                    }
                } else if (range[0]) {
                    days.add(range[0]);
                }
            }
            applies = days.has(today);
        }
        const times = String(timePart || '').trim();
        if (/^off$/i.test(times)) {
            sawAnyRule = true;
            if (applies) sawApplicableRule = true;
            continue;
        }
        const ranges = [...times.matchAll(/(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})/g)];
        if (!ranges.length) continue;
        sawAnyRule = true;
        if (!applies) continue;
        sawApplicableRule = true;
        for (const [, h1, m1, h2, m2] of ranges) {
            const start = Number(h1) * 60 + Number(m1);
            let end = Number(h2) * 60 + Number(m2);
            if (end === 0 && start > 0) end = 24 * 60;
            if (end > start) {
                if (minutes >= start && minutes < end) return true;
            } else if (minutes >= start || minutes < end) {
                return true; // overnight range
            }
        }
    }
    if (!sawAnyRule) return null;
    // A rule set exists; if none applies today the place is closed today,
    // and if today's ranges did not include now it is closed now.
    void sawApplicableRule;
    return false;
}

export function buildOverpassQuery(category, lat, lon, radiusMeters) {
    const entry = PLACE_CATEGORY_TAGS[normalizePlaceCategory(category)] || PLACE_CATEGORY_TAGS.generic;
    const radius = Math.round(Math.min(15000, Math.max(300, radiusMeters || entry.radiusMeters)));
    const clauses = [];
    for (const [key, values] of entry.selectors) {
        for (const type of ['node', 'way', 'relation']) {
            clauses.push(`${type}["${key}"~"^(${values})$"]["name"](around:${radius},${lat},${lon});`);
        }
    }
    return `[out:json][timeout:4];(${clauses.join('')});out center 60;`;
}

function placeAddress(tags) {
    const parts = [
        [tags['addr:housenumber'], tags['addr:street']].filter(Boolean).join(' '),
        tags['addr:suburb'] || tags['addr:neighbourhood'] || '',
        tags['addr:city'] || tags['addr:town'] || '',
        tags['addr:postcode'] || ''
    ].filter(Boolean);
    return cleanText(parts.join(', '), 160);
}

function safeHttpUrl(value) {
    const raw = cleanText(value, 300);
    if (!raw) return '';
    try {
        const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
        return ['http:', 'https:'].includes(url.protocol) ? url.toString() : '';
    } catch {
        return '';
    }
}

export function parseOverpassElements(elements, origin, placeRequest = {}, now = new Date()) {
    const places = [];
    for (const el of Array.isArray(elements) ? elements : []) {
        const tags = el?.tags && typeof el.tags === 'object' ? el.tags : {};
        const name = cleanText(tags.name || tags['name:en'], 120);
        if (!name) continue;
        const lat = Number(el.lat ?? el.center?.lat);
        const lon = Number(el.lon ?? el.center?.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        const openingHours = cleanText(tags.opening_hours, 120);
        const cuisine = cleanText(String(tags.cuisine || '').replace(/;/g, ', '), 80);
        const kind = cleanText(tags.amenity || tags.tourism || tags.leisure || tags.shop || tags.historic || '', 40).replace(/_/g, ' ');
        const tagHaystack = Object.entries(tags)
            .filter(([k]) => !k.startsWith('name') && k !== 'website' && k !== 'url')
            .map(([k, v]) => `${k} ${v}`)
            .join(' ')
            .toLowerCase()
            .replace(/[_:;-]/g, ' ');
        places.push({
            id: `${el.type || 'node'}/${el.id ?? name}`,
            name,
            category: normalizePlaceCategory(placeRequest.category),
            kind,
            cuisine,
            latitude: roundCoord(lat, 5),
            longitude: roundCoord(lon, 5),
            distanceMeters: origin ? haversineMeters(origin.latitude, origin.longitude, lat, lon) : null,
            address: placeAddress(tags),
            openingHours,
            openNow: parseOpeningHoursOpenNow(openingHours, now),
            phone: cleanText(tags.phone || tags['contact:phone'], 40),
            website: safeHttpUrl(tags.website || tags['contact:website'] || tags.url),
            priceLevel: cleanText(tags.price_range || tags['price:level'], 20),
            rating: null,
            ratingSource: null,
            _haystack: `${name.toLowerCase()} ${kind} ${cuisine.toLowerCase()} ${tagHaystack}`
        });
    }
    return places;
}

export function dedupePlaces(places) {
    const out = [];
    for (const place of places) {
        const key = place.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
        const dup = out.find(p => p.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() === key
            && Number.isFinite(p.distanceMeters) && Number.isFinite(place.distanceMeters)
            && Math.abs(p.distanceMeters - place.distanceMeters) < 150
            && haversineMeters(p.latitude, p.longitude, place.latitude, place.longitude) < 150);
        if (!dup) out.push(place);
        else if ((place.openingHours && !dup.openingHours) || (place.address && !dup.address)) {
            Object.assign(dup, {
                openingHours: dup.openingHours || place.openingHours,
                openNow: dup.openNow ?? place.openNow,
                address: dup.address || place.address,
                website: dup.website || place.website,
                phone: dup.phone || place.phone,
                cuisine: dup.cuisine || place.cuisine
            });
        }
    }
    return out;
}

function constraintTokens(constraints) {
    return (Array.isArray(constraints) ? constraints : [])
        .flatMap(c => String(c).toLowerCase().split(/[^a-z0-9]+/))
        .filter(t => t.length > 2);
}

// Structured follow-up refinement semantics for router-emitted constraint
// strings (not raw-query intent detection): these tokens change sorting.
const CONSTRAINT_SORT = Object.freeze({
    closer: 'distance', nearest: 'distance', closest: 'distance',
    cheaper: 'price', budget: 'price', affordable: 'price', inexpensive: 'price'
});

export function constraintMatchScore(place, constraints) {
    const tokens = constraintTokens(constraints).filter(t => !CONSTRAINT_SORT[t]);
    if (!tokens.length) return 0;
    const haystack = place._haystack || `${place.name} ${place.kind || ''} ${place.cuisine || ''}`.toLowerCase();
    return tokens.filter(t => haystack.includes(t)).length / tokens.length;
}

export function rankPlaces(places, placeRequest = {}) {
    const constraints = placeRequest.constraints || [];
    const sortMode = constraintTokens(constraints).map(t => CONSTRAINT_SORT[t]).find(Boolean) || '';
    const scored = places.map(place => {
        let score = 0;
        if (Number.isFinite(place.distanceMeters)) score -= place.distanceMeters / 1000;
        if (place.openNow === true) score += 2;
        if (place.openNow === false) score -= placeRequest.openNow ? 6 : 1.5;
        score += constraintMatchScore(place, constraints) * 3;
        if (place.rating) score += Math.min(2, Number(place.rating) - 3);
        if (place.website) score += 0.2;
        return { place, score };
    });
    scored.sort((a, b) => {
        if (sortMode === 'distance') {
            return (a.place.distanceMeters ?? Infinity) - (b.place.distanceMeters ?? Infinity);
        }
        if (sortMode === 'price') {
            const pa = a.place.priceLevel ? a.place.priceLevel.length : 99;
            const pb = b.place.priceLevel ? b.place.priceLevel.length : 99;
            if (pa !== pb) return pa - pb;
        }
        return b.score - a.score
            || (a.place.distanceMeters ?? Infinity) - (b.place.distanceMeters ?? Infinity);
    });
    let ranked = scored.map(s => s.place);
    if (placeRequest.openNow) {
        const open = ranked.filter(p => p.openNow !== false);
        if (open.length >= 2) ranked = open;
    }
    return ranked;
}

/**
 * Attach ratings only when a web source that mentions the place also
 * states an explicit numeric rating. Never invents a rating.
 */
export function attachRatingEvidence(places, sources) {
    const list = Array.isArray(sources) ? sources : [];
    for (const place of places) {
        const nameKey = place.name.toLowerCase();
        for (const source of list) {
            const text = `${source?.title || ''} ${source?.description || source?.snippet || source?.extract || ''}`;
            if (!text.toLowerCase().includes(nameKey)) continue;
            const match = text.match(/(\d(?:\.\d)?)\s*(?:\/\s*5|out of 5|stars?\b|★)/i);
            if (!match) continue;
            const rating = Number(match[1]);
            if (!(rating > 0 && rating <= 5)) continue;
            place.rating = rating;
            place.ratingSource = {
                title: cleanText(source.title, 120),
                url: safeHttpUrl(source.url),
                domain: cleanText(source.domain, 80)
            };
            break;
        }
    }
    return places;
}

const placesCache = new Map();

export function clearPlacesCache() {
    placesCache.clear();
}

async function fetchJsonWithTimeout(fetchFn, url, { timeoutMs = 4000, signal, ...init } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('places_timeout')), timeoutMs);
    const onAbort = () => controller.abort(signal?.reason || new Error('aborted'));
    if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
        const response = await fetchFn(url, {
            ...init,
            signal: controller.signal,
            headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...(init.headers || {}) }
        });
        if (!response?.ok) {
            const err = new Error(`places_http_${response?.status || 'unknown'}`);
            err.status = response?.status;
            throw err;
        }
        return await response.json();
    } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
    }
}

export async function geocodeArea(area, { fetchFn = globalThis.fetch, signal } = {}) {
    const query = cleanText(area, 100);
    if (!query || typeof fetchFn !== 'function') return null;
    const url = `${NOMINATIM_SEARCH_URL}?format=jsonv2&limit=1&q=${encodeURIComponent(query)}`;
    try {
        const data = await fetchJsonWithTimeout(fetchFn, url, { timeoutMs: 4000, signal });
        const hit = Array.isArray(data) ? data[0] : null;
        const lat = Number(hit?.lat);
        const lon = Number(hit?.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
        return {
            latitude: roundCoord(lat, 3),
            longitude: roundCoord(lon, 3),
            label: cleanText(hit.display_name, 160) || query,
            source: 'named_area'
        };
    } catch {
        return null;
    }
}

async function queryOverpass({ placeRequest, origin, radiusMeters, fetchFn, signal, now }) {
    const query = buildOverpassQuery(placeRequest.category, origin.latitude, origin.longitude, radiusMeters);
    const data = await fetchJsonWithTimeout(fetchFn, OVERPASS_URL, {
        timeoutMs: 4000,
        signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `data=${encodeURIComponent(query)}`
    });
    return parseOverpassElements(data?.elements, origin, placeRequest, now);
}

/**
 * Overpass lookup with in-memory cache (rounded coords + category +
 * radius), one auto-widen retry when fewer than 3 results, ~4s timeout.
 */
export async function fetchNearbyPlaces({
    placeRequest,
    origin,
    fetchFn = globalThis.fetch,
    signal,
    now = new Date(),
    useCache = true
} = {}) {
    const request = sanitizePlaceRequest(placeRequest) || placeRequest;
    if (!origin || !Number.isFinite(origin.latitude) || !Number.isFinite(origin.longitude)
        || typeof fetchFn !== 'function') {
        return { places: [], radiusMeters: 0, widened: false, status: 'unavailable' };
    }
    const roundedOrigin = {
        latitude: roundCoord(origin.latitude, 3),
        longitude: roundCoord(origin.longitude, 3)
    };
    let radiusMeters = categoryRadiusMeters(request.category, request.radiusMeters);
    if (origin.approximate) radiusMeters = Math.min(15000, Math.round(radiusMeters * 2));
    const cacheKey = `${roundedOrigin.latitude},${roundedOrigin.longitude}|${request.category}|${radiusMeters}`;
    if (useCache) {
        const hit = placesCache.get(cacheKey);
        if (hit && hit.expiresAt > Date.now()) {
            return { ...hit.value, places: hit.value.places.map(p => ({ ...p })), cached: true };
        }
        if (hit) placesCache.delete(cacheKey);
    }
    let widened = false;
    try {
        let places = dedupePlaces(await queryOverpass({
            placeRequest: request, origin: roundedOrigin, radiusMeters, fetchFn, signal, now
        }));
        if (places.length < 3 && radiusMeters < 15000) {
            widened = true;
            radiusMeters = Math.min(15000, radiusMeters * 2);
            const wider = dedupePlaces(await queryOverpass({
                placeRequest: request, origin: roundedOrigin, radiusMeters, fetchFn, signal, now
            }));
            if (wider.length > places.length) places = wider;
        }
        const value = {
            places: rankPlaces(places, request).slice(0, 12),
            radiusMeters,
            widened,
            status: places.length ? 'ok' : 'empty'
        };
        if (useCache) {
            if (placesCache.size >= MAX_CACHE_ENTRIES) {
                placesCache.delete(placesCache.keys().next().value);
            }
            placesCache.set(cacheKey, { value, expiresAt: Date.now() + CACHE_TTL_MS });
        }
        return { ...value, places: value.places.map(p => ({ ...p })) };
    } catch (err) {
        return {
            places: [],
            radiusMeters,
            widened,
            status: err?.name === 'AbortError' || /timeout/i.test(String(err?.message || '')) ? 'timeout' : 'error'
        };
    }
}

/** Sanitise the frontend-sent previous places context (in-memory only). */
export function sanitizePlacesContext(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const placeRequest = sanitizePlaceRequest(raw.placeRequest);
    if (!placeRequest) return null;
    const places = (Array.isArray(raw.places) ? raw.places : []).slice(0, 12).map(p => {
        if (!p || typeof p !== 'object') return null;
        const name = cleanText(p.name, 120);
        const latitude = roundCoord(p.latitude, 5);
        const longitude = roundCoord(p.longitude, 5);
        if (!name || latitude === null || longitude === null) return null;
        return {
            id: cleanText(p.id, 80) || name,
            name,
            category: normalizePlaceCategory(p.category || placeRequest.category),
            kind: cleanText(p.kind, 40),
            cuisine: cleanText(p.cuisine, 80),
            latitude,
            longitude,
            distanceMeters: Number.isFinite(Number(p.distanceMeters)) ? Math.round(Number(p.distanceMeters)) : null,
            address: cleanText(p.address, 160),
            openingHours: cleanText(p.openingHours, 120),
            openNow: typeof p.openNow === 'boolean' ? p.openNow : null,
            phone: cleanText(p.phone, 40),
            website: safeHttpUrl(p.website),
            priceLevel: cleanText(p.priceLevel, 20),
            rating: Number.isFinite(Number(p.rating)) && Number(p.rating) > 0 && Number(p.rating) <= 5 ? Number(p.rating) : null,
            ratingSource: p.ratingSource && typeof p.ratingSource === 'object'
                ? {
                    title: cleanText(p.ratingSource.title, 120),
                    url: safeHttpUrl(p.ratingSource.url),
                    domain: cleanText(p.ratingSource.domain, 80)
                }
                : null,
            _haystack: cleanText(p._haystack, 600).toLowerCase()
                || `${name} ${cleanText(p.kind, 40)} ${cleanText(p.cuisine, 80)}`.toLowerCase()
        };
    }).filter(Boolean);
    const originLat = roundCoord(raw.origin?.latitude, 3);
    const originLon = roundCoord(raw.origin?.longitude, 3);
    return {
        placeRequest,
        places,
        areaLabel: cleanText(raw.areaLabel, 160),
        origin: originLat !== null && originLon !== null
            ? { latitude: originLat, longitude: originLon, approximate: raw.origin?.approximate === true }
            : null,
        savedAt: Number.isFinite(Number(raw.savedAt)) ? Number(raw.savedAt) : Date.now()
    };
}

/**
 * Re-rank/filter cached previous results for a follow-up refinement.
 * Returns null when the cached set cannot satisfy the refinement and a
 * fresh query is needed.
 */
export function applyPlacesFollowUp(previous, placeRequest) {
    if (!previous?.places?.length) return null;
    const constraints = placeRequest.constraints || [];
    const filterTokens = constraintTokens(constraints).filter(t => !CONSTRAINT_SORT[t]);
    let places = previous.places.map(p => ({ ...p }));
    if (filterTokens.length) {
        const matched = places.filter(p => constraintMatchScore(p, constraints) > 0);
        if (matched.length >= 2) places = matched;
        else if (matched.length === 1) places = matched;
        else return null; // cached set has nothing matching; re-query
    }
    if (placeRequest.openNow) {
        const open = places.filter(p => p.openNow !== false);
        if (open.length) places = open;
    }
    return rankPlaces(places, placeRequest).slice(0, 6);
}

/**
 * Guardrail decision. Pure: no raw-text inspection.
 *  - web off / low confidence / not a place request -> chat
 *  - high confidence + location or named area (or follow-up cache) -> execute
 *  - high confidence, nowhere to anchor -> needs_location
 *  - medium confidence -> search_only (place-anchored live search)
 */
export function decidePlacesAction(placeRequest, {
    webOff = false,
    hasLocation = false,
    hasPrevious = false
} = {}) {
    const request = sanitizePlaceRequest(placeRequest);
    if (!request || !request.isLocalPlaceRequest || webOff) return 'chat';
    if (request.confidence >= PLACES_EXECUTE_CONFIDENCE) {
        if (request.followUpOfPreviousPlaces && hasPrevious) return 'execute';
        if (hasLocation || request.area) return 'execute';
        return 'needs_location';
    }
    if (request.confidence >= PLACES_SEARCH_CONFIDENCE) return 'search_only';
    return 'chat';
}

function publicPlace(place) {
    const { _haystack, ...rest } = place;
    return {
        ...rest,
        distanceLabel: formatDistanceLabel(place.distanceMeters),
        mapsUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${place.name} ${place.address || ''}`.trim())}`,
        directionsUrl: `https://www.google.com/maps/dir/?api=1&destination=${place.latitude},${place.longitude}`
    };
}

const CATEGORY_LABELS = Object.freeze({
    restaurant: 'places to eat', cafe: 'cafés', coffee: 'coffee spots', bar: 'bars',
    bakery: 'bakeries', park: 'parks', attraction: 'attractions', sightseeing: 'places to visit',
    museum: 'museums', shopping: 'shopping spots', hotel: 'places to stay', gym: 'gyms',
    pharmacy: 'pharmacies', hospital: 'clinics and hospitals', atm: 'ATMs and banks',
    fuel: 'fuel and charging stations', cinema: 'cinemas and theatres',
    place_of_worship: 'places of worship', generic: 'places'
});

export function buildPlacesAnswer({
    places = [],
    placeRequest = {},
    areaLabel = '',
    approximate = false,
    disclosure = '',
    sources = []
} = {}) {
    const shown = places.slice(0, 6).map(publicPlace);
    const label = CATEGORY_LABELS[normalizePlaceCategory(placeRequest.category)] || 'places';
    const where = areaLabel ? ` near ${areaLabel}` : ' near you';
    const constraintText = (placeRequest.constraints || []).length
        ? ` matching ${placeRequest.constraints.join(', ')}`
        : '';
    const intro = shown.length
        ? `Here are ${shown.length} ${label}${where}${constraintText}, closest and best-matching first.`
        : `I could not find ${label}${where}${constraintText} in map data right now.`;
    const lines = shown.map((place, i) => {
        const bits = [
            place.cuisine || place.kind,
            place.distanceLabel,
            place.openNow === true ? 'open now' : place.openNow === false ? 'likely closed now' : '',
            place.rating ? `rated ${place.rating}/5${place.ratingSource?.domain ? ` (${place.ratingSource.domain})` : ''}` : ''
        ].filter(Boolean);
        return `${i + 1}. **${place.name}**${bits.length ? ` - ${bits.join(' · ')}` : ''}`;
    });
    const notes = [
        approximate ? 'Your location looks approximate, so I searched a wider radius - distances are rough.' : '',
        disclosure
    ].filter(Boolean);
    const response = [intro, ...lines, ...notes].join('\n');
    const spokenTop = shown.slice(0, 3);
    const spokenSummary = shown.length
        ? `I found ${shown.length} ${label}${where}. `
            + spokenTop.map((place, i) => {
                const bits = [
                    place.cuisine || place.kind,
                    place.distanceLabel,
                    place.openNow === true ? 'open now' : ''
                ].filter(Boolean).join(', ');
                const lead = i === 0 ? 'Closest is' : i === 1 ? 'Then' : 'And';
                return `${lead} ${place.name}${bits ? `, ${bits}` : ''}.`;
            }).join(' ')
            + ' The full list with directions is in the chat.'
        : `I could not find ${label}${where} in map data right now. Try naming a nearby area and I will look again.`;
    return {
        response,
        spokenSummary,
        places: shown,
        sources: Array.isArray(sources) ? sources : []
    };
}

export function buildNeedsLocationAnswer(placeRequest = {}) {
    const label = CATEGORY_LABELS[normalizePlaceCategory(placeRequest.category)] || 'places';
    const response = `I can find ${label} for you - I just need a location to search around. `
        + 'Tap "Use my location" below, or tell me an area or neighbourhood name.';
    return {
        response,
        spokenSummary: `I can find ${label} for you. Which area should I search around?`,
        places: [],
        needsLocation: true
    };
}

/**
 * Orchestrate one places turn. `searchFn(query)` is the existing live-search
 * pipeline (injected by chat-groq); it runs in parallel with Overpass for
 * reputation/rating enrichment and is the fallback when map data is
 * empty/down or confidence is only medium. Search queries never contain
 * coordinates - only the area label.
 */
export async function resolvePlacesTurn({
    placeRequest,
    userLocation = null,
    previousContext = null,
    webOff = false,
    fetchFn = globalThis.fetch,
    searchFn = null,
    signal,
    now = new Date()
} = {}) {
    const request = sanitizePlaceRequest(placeRequest);
    const previous = sanitizePlacesContext(previousContext);
    const hasLocation = Boolean(userLocation
        && Number.isFinite(Number(userLocation.latitude))
        && Number.isFinite(Number(userLocation.longitude)));
    const action = decidePlacesAction(request, {
        webOff,
        hasLocation,
        hasPrevious: Boolean(previous?.places?.length)
    });
    if (action === 'chat') return { action, places: [], sources: [] };
    if (action === 'needs_location') {
        return { action, ...buildNeedsLocationAnswer(request), placeRequest: request };
    }

    const areaLabel = request.area || previous?.areaLabel
        || cleanText(userLocation?.label || [userLocation?.city, userLocation?.state].filter(Boolean).join(', '), 160);
    const anchoredQuery = [
        CATEGORY_LABELS[request.category] || 'places',
        ...(request.constraints || []),
        areaLabel ? `in ${areaLabel}` : '',
        request.openNow ? 'open now' : ''
    ].filter(Boolean).join(' ');
    const runSearch = async () => {
        if (typeof searchFn !== 'function') return { sources: [], ragText: '' };
        try {
            const result = await searchFn(anchoredQuery);
            return {
                sources: Array.isArray(result?.sources) ? result.sources : [],
                ragText: String(result?.ragText || '')
            };
        } catch {
            return { sources: [], ragText: '' };
        }
    };

    if (action === 'search_only') {
        const search = await runSearch();
        return {
            action,
            placeRequest: request,
            places: [],
            sources: search.sources,
            ragText: search.ragText,
            anchoredQuery,
            disclosure: 'I searched the web for this rather than map data, so treat distances and opening times as unverified.'
        };
    }

    // Follow-up refinement against cached results first.
    if (request.followUpOfPreviousPlaces && previous?.places?.length) {
        const refined = applyPlacesFollowUp(previous, request);
        if (refined?.length) {
            const answer = buildPlacesAnswer({
                places: refined,
                placeRequest: request,
                areaLabel: previous.areaLabel || areaLabel,
                approximate: Boolean(previous.origin?.approximate)
            });
            return {
                action,
                placeRequest: request,
                ...answer,
                placesContext: {
                    placeRequest: request,
                    places: refined,
                    areaLabel: previous.areaLabel || areaLabel,
                    origin: previous.origin,
                    savedAt: Date.now()
                },
                fromCache: true
            };
        }
        // Fall through to a fresh query anchored at the previous origin/area.
        if (!request.area && previous.areaLabel) request.area = previous.areaLabel;
    }

    // Named area wins over device location and never prompts.
    let origin = null;
    let resolvedAreaLabel = areaLabel;
    if (request.area) {
        const geocoded = await geocodeArea(request.area, { fetchFn, signal });
        if (geocoded) {
            origin = geocoded;
            resolvedAreaLabel = request.area;
        }
    }
    if (!origin && hasLocation) {
        origin = {
            latitude: roundCoord(userLocation.latitude, 3),
            longitude: roundCoord(userLocation.longitude, 3),
            approximate: userLocation.approximate === true,
            source: userLocation.source || 'browser_geolocation'
        };
    }
    if (!origin && previous?.origin) origin = previous.origin;
    if (!origin) {
        return { action: 'needs_location', ...buildNeedsLocationAnswer(request), placeRequest: request };
    }

    const [mapResult, search] = await Promise.all([
        fetchNearbyPlaces({ placeRequest: request, origin, fetchFn, signal, now }),
        runSearch()
    ]);
    let places = mapResult.places;
    let disclosure = '';
    if (places.length) {
        places = rankPlaces(attachRatingEvidence(places, search.sources), request).slice(0, 6);
        if (mapResult.widened) {
            disclosure = `Few results close by, so I widened the search to ${(mapResult.radiusMeters / 1000).toFixed(1)} km.`;
        }
    } else {
        disclosure = mapResult.status === 'empty'
            ? 'Map data had nothing matching there, so these are web-search results only - distances and opening times are unverified.'
            : 'Map lookup was unavailable, so these are web-search results only - distances and opening times are unverified.';
    }
    const answer = buildPlacesAnswer({
        places,
        placeRequest: request,
        areaLabel: resolvedAreaLabel,
        approximate: origin.approximate === true,
        disclosure: places.length ? disclosure : '',
        sources: search.sources
    });
    return {
        action,
        placeRequest: request,
        ...answer,
        disclosure: places.length ? '' : disclosure,
        ragText: search.ragText,
        anchoredQuery,
        radiusMeters: mapResult.radiusMeters,
        mapStatus: mapResult.status,
        placesContext: places.length ? {
            placeRequest: request,
            places,
            areaLabel: resolvedAreaLabel,
            origin: {
                latitude: roundCoord(origin.latitude, 3),
                longitude: roundCoord(origin.longitude, 3),
                approximate: origin.approximate === true
            },
            savedAt: Date.now()
        } : null
    };
}
