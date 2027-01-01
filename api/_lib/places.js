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

import { damerauLevenshtein } from './query-spelling.js';

const USER_AGENT = 'JARVIS-Assistant/1.0 (nearby places; contact via app)';
const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
const NOMINATIM_SEARCH_URL = 'https://nominatim.openstreetmap.org/search';
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 200;

export const PLACES_EXECUTE_CONFIDENCE = 0.4;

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
    haircut: { radiusMeters: 3000, selectors: [['shop', 'hairdresser|beauty']] },
    dentist: { radiusMeters: 5000, selectors: [['amenity', 'dentist'], ['healthcare', 'dentist']] },
    grocery: { radiusMeters: 3000, selectors: [['shop', 'supermarket|convenience|greengrocer|grocery']] },
    place_of_worship: { radiusMeters: 5000, selectors: [['amenity', 'place_of_worship']] },
    library: { radiusMeters: 5000, selectors: [['amenity', 'library']] },
    veterinary: { radiusMeters: 5000, selectors: [['amenity', 'veterinary'], ['healthcare', 'veterinary']] },
    police: { radiusMeters: 5000, selectors: [['amenity', 'police']] },
    school: { radiusMeters: 5000, selectors: [['amenity', 'school|kindergarten']] },
    university: { radiusMeters: 8000, selectors: [['amenity', 'university|college']] },
    parking: { radiusMeters: 2000, selectors: [['amenity', 'parking']] },
    bookstore: { radiusMeters: 3000, selectors: [['shop', 'books']] },
    post_office: { radiusMeters: 3000, selectors: [['amenity', 'post_office']] },
    bank: { radiusMeters: 3000, selectors: [['amenity', 'bank']] },
    transit: { radiusMeters: 5000, selectors: [['amenity', 'bus_station|ferry_terminal'], ['railway', 'station|halt|tram_stop'], ['public_transport', 'station']] },
    airport: { radiusMeters: 15000, selectors: [['aeroway', 'aerodrome|terminal']] },
    playground: { radiusMeters: 3000, selectors: [['leisure', 'playground']] },
    swimming_pool: { radiusMeters: 5000, selectors: [['leisure', 'swimming_pool'], ['sport', 'swimming']] },
    spa: { radiusMeters: 5000, selectors: [['leisure', 'spa'], ['amenity', 'spa'], ['shop', 'massage']] },
    laundry: { radiusMeters: 3000, selectors: [['shop', 'laundry|dry_cleaning']] },
    car_repair: { radiusMeters: 5000, selectors: [['shop', 'car_repair'], ['amenity', 'car_wash']] },
    pet_store: { radiusMeters: 5000, selectors: [['shop', 'pet']] },
    florist: { radiusMeters: 3000, selectors: [['shop', 'florist']] },
    optician: { radiusMeters: 5000, selectors: [['shop', 'optician'], ['healthcare', 'optometrist']] },
    childcare: { radiusMeters: 3000, selectors: [['amenity', 'childcare|kindergarten']] },
    fire_station: { radiusMeters: 8000, selectors: [['amenity', 'fire_station']] },
    government: { radiusMeters: 8000, selectors: [['office', 'government'], ['amenity', 'townhall|courthouse']] },
    doctor: { radiusMeters: 5000, selectors: [['healthcare', 'doctor'], ['amenity', 'doctors']] },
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
    movie: 'cinema', movies: 'cinema', theatre: 'cinema', theatres: 'cinema', theater: 'cinema', theaters: 'cinema', cinemas: 'cinema', cinema_hall: 'cinema', cinema_halls: 'cinema',
    temple: 'place_of_worship', church: 'place_of_worship', mosque: 'place_of_worship',
    gas: 'fuel', petrol: 'fuel', ev_charging: 'fuel',
    barber: 'haircut', salon: 'haircut', hairdresser: 'haircut', hair_salon: 'haircut',
    dental: 'dentist', dental_clinic: 'dentist',
    groceries: 'grocery', supermarket: 'grocery', grocery_store: 'grocery', convenience_store: 'grocery',
    vet: 'veterinary', animal_hospital: 'veterinary', animal_clinic: 'veterinary',
    police_station: 'police', book_store: 'bookstore', bookshop: 'bookstore', books: 'bookstore',
    car_park: 'parking', parking_lot: 'parking', college: 'university',
    bus_station: 'transit', train_station: 'transit', metro_station: 'transit', station: 'transit',
    pool: 'swimming_pool', massage: 'spa', dry_cleaning: 'laundry', dry_cleaner: 'laundry',
    mechanic: 'car_repair', pet_shop: 'pet_store', flower_shop: 'florist', flowers: 'florist',
    kindergarten: 'childcare', daycare: 'childcare', nursery: 'childcare',
    post: 'post_office', courthouse: 'government', townhall: 'government',
    physician: 'doctor', general_practitioner: 'doctor', gp: 'doctor',
    restaurants: 'restaurant', cafes: 'cafe', bars: 'bar', bakeries: 'bakery', parks: 'park', attractions: 'attraction', museums: 'museum', hotels: 'hotel', gyms: 'gym', pharmacies: 'pharmacy', hospitals: 'hospital', libraries: 'library', schools: 'school', universities: 'university', bookstores: 'bookstore', banks: 'bank',
    other: 'generic', place: 'generic', places: 'generic', venue: 'generic', venues: 'generic'
});

function cleanText(value, maxLen = 120) {
    return String(value || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

const COORD_PAIR = /-?\d{1,3}\.\d{3,}\s*[,/ ]\s*-?\d{1,3}\.\d{3,}/g;

/** Area/constraint text must never carry raw coordinates into a web
 *  search query or the rendered answer. */
export function stripCoordinateText(value, maxLen = 160) {
    return cleanText(String(value || '').replace(COORD_PAIR, ' ').replace(/\(\s*\)/g, ' '), maxLen)
        .replace(/^[,\s]+|[,\s]+$/g, '');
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
        ? [...new Set(raw.constraints.map(c => stripCoordinateText(c, 40).toLowerCase()).filter(Boolean))].slice(0, 6)
        : [];
    let category = normalizePlaceCategory(raw.category);
    let cleanConstraints = constraints;
    // Structured-data repair: a router constraint that itself names a
    // known venue category is the category, not a soft preference.
    // Leaving it as a constraint over the generic selector pool let
    // unrelated kinds into the count/list.
    if (category === 'generic') {
        const promoted = cleanConstraints
            .map(c => ({ constraint: c, category: normalizePlaceCategory(c) }))
            .find(item => item.category !== 'generic');
        if (promoted) {
            category = promoted.category;
            cleanConstraints = cleanConstraints.filter(c => c !== promoted.constraint);
        }
    } else {
        cleanConstraints = cleanConstraints.filter(c => normalizePlaceCategory(c) !== category);
    }
    const scope = ['in_area', 'nearby', 'near_me'].includes(raw.scope)
        ? raw.scope
        : (raw.area ? 'nearby' : 'near_me');
    return {
        isLocalPlaceRequest: raw.isLocalPlaceRequest === true,
        confidence,
        category,
        constraints: cleanConstraints,
        scope,
        exhaustive: raw.exhaustive === true,
        area: stripCoordinateText(raw.area, 100),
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
    if (value === null || value === undefined || String(value).trim() === '') return null;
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
const WEEKDAY_TO_CODE = Object.freeze({
    Sun: 'su', Mon: 'mo', Tue: 'tu', Wed: 'we', Thu: 'th', Fri: 'fr', Sat: 'sa'
});

/**
 * Validate a client-supplied IANA timezone. Returns the canonical zone
 * name Intl resolves it to, or '' for anything junk/unsupported. The
 * shape check runs first so values with spaces, quotes or other
 * injection-flavoured characters never reach Intl at all.
 */
export function validateTimeZone(value) {
    const raw = String(value || '').trim();
    if (!raw || raw.length > 64) return '';
    if (!/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(raw)) return '';
    try {
        return new Intl.DateTimeFormat('en-US', { timeZone: raw }).resolvedOptions().timeZone || '';
    } catch {
        return '';
    }
}

/** UTC offset (minutes east of UTC) of `timeZone` at instant `now`. */
export function timeZoneOffsetMinutes(now, timeZone) {
    const zone = validateTimeZone(timeZone);
    if (!zone) return 0;
    const parts = Object.fromEntries(
        new Intl.DateTimeFormat('en-US', {
            timeZone: zone, hourCycle: 'h23',
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit'
        }).formatToParts(now).map(p => [p.type, p.value])
    );
    const asUtc = Date.UTC(
        Number(parts.year), Number(parts.month) - 1, Number(parts.day),
        Number(parts.hour) % 24, Number(parts.minute), Number(parts.second)
    );
    return Math.round((asUtc - Math.floor(now.getTime() / 1000) * 1000) / 60000);
}

function offsetLabel(offsetMinutes) {
    const sign = offsetMinutes < 0 ? '-' : '+';
    const abs = Math.abs(offsetMinutes);
    const hh = String(Math.floor(abs / 60)).padStart(2, '0');
    const mm = String(abs % 60).padStart(2, '0');
    return `UTC${sign}${hh}:${mm}`;
}

/**
 * Coarse timezone estimate from coordinates alone (longitude / 15,
 * whole hours) as an Etc/GMT zone. Free and dependency-free; labelled
 * approximate wherever it is used because real zones have half-hour
 * offsets and political boundaries this cannot see.
 */
export function approximateTimeZoneFromCoords(latitude, longitude) {
    if (latitude === null || latitude === undefined || longitude === null || longitude === undefined) return null;
    const lat = Number(latitude);
    const lon = Number(longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
        return null;
    }
    const offsetHours = Math.min(14, Math.max(-12, Math.round(lon / 15)));
    return {
        // Etc/GMT signs are inverted by definition: Etc/GMT-5 is UTC+05.
        timeZone: offsetHours === 0 ? 'UTC' : `Etc/GMT${offsetHours > 0 ? '-' : '+'}${Math.abs(offsetHours)}`,
        offsetMinutes: offsetHours * 60,
        label: offsetLabel(offsetHours * 60)
    };
}

/**
 * Decide which timezone opening hours are evaluated in. Priority:
 *  1. A named area in a clearly different timezone than the client
 *     (offset differs by >1h) uses the area's approximate zone, since
 *     opening hours are local to the place, not the asker. A nearby
 *     named area keeps the client's precise zone.
 *  2. The client's validated IANA zone.
 *  3. A coordinates-derived approximate zone.
 *  4. UTC, explicitly labelled as a fallback.
 * Returns { timeZone, source, approximate, label }.
 */
export function resolvePlacesTimeZone({
    timeZone = '',
    origin = null,
    areaOrigin = null,
    now = new Date()
} = {}) {
    const clientZone = validateTimeZone(timeZone);
    const areaApprox = areaOrigin
        ? approximateTimeZoneFromCoords(areaOrigin.latitude, areaOrigin.longitude)
        : null;
    if (areaApprox) {
        const clientOffset = clientZone ? timeZoneOffsetMinutes(now, clientZone) : null;
        if (clientOffset === null || Math.abs(clientOffset - areaApprox.offsetMinutes) > 60) {
            return {
                timeZone: areaApprox.timeZone,
                source: 'area_approx',
                approximate: true,
                label: areaApprox.label
            };
        }
        return { timeZone: clientZone, source: 'client', approximate: false, label: clientZone };
    }
    if (clientZone) {
        return { timeZone: clientZone, source: 'client', approximate: false, label: clientZone };
    }
    const coordsApprox = origin
        ? approximateTimeZoneFromCoords(origin.latitude, origin.longitude)
        : null;
    if (coordsApprox) {
        return {
            timeZone: coordsApprox.timeZone,
            source: 'coords_approx',
            approximate: true,
            label: coordsApprox.label
        };
    }
    return { timeZone: 'UTC', source: 'utc_fallback', approximate: true, label: 'UTC' };
}

function zonedDayAndMinutes(now, timeZone) {
    const parts = Object.fromEntries(
        new Intl.DateTimeFormat('en-US', {
            timeZone, hourCycle: 'h23',
            weekday: 'short', hour: '2-digit', minute: '2-digit'
        }).formatToParts(now).map(p => [p.type, p.value])
    );
    return {
        today: WEEKDAY_TO_CODE[parts.weekday] || DAY_CODES[now.getUTCDay()],
        minutes: (Number(parts.hour) % 24) * 60 + Number(parts.minute)
    };
}

/** "23:00" -> "11:00 pm"; minutes may be 1440 (midnight close). */
export function formatClockLabel(minutes) {
    if (!Number.isFinite(minutes)) return '';
    const total = ((Math.round(minutes) % 1440) + 1440) % 1440;
    const hour24 = Math.floor(total / 60);
    const minute = String(total % 60).padStart(2, '0');
    const suffix = hour24 < 12 ? 'am' : 'pm';
    const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
    return `${hour12}:${minute} ${suffix}`;
}

const UNKNOWN_HOURS = Object.freeze({
    openNow: null, alwaysOpen: false,
    closesAtMinutes: null, closesAt: '', openTill: '',
    opensAtMinutes: null, opensAt: ''
});

/**
 * Best-effort open-now from an OSM opening_hours string, evaluated in
 * `options.timeZone` (a validated IANA zone; invalid/absent in an
 * options object means UTC, never the server's zone). Omitting options
 * entirely keeps the legacy server-local behaviour for direct callers;
 * the places turn always passes a resolved zone. Supports "24/7",
 * plain ranges ("09:00-22:00"), day-prefixed rules ("Mo-Fr 09:00-22:00;
 * Sa 10:00-14:00"), overnight ranges and "off". Anything unparseable
 * returns openNow null (unknown) rather than guessing. When open, the
 * closing time is reported (closesAt "23:00", openTill "11:00 pm") in
 * the same local zone; when closed, today's next opening if known.
 */
export function evaluateOpeningHours(openingHours, now = new Date(), options) {
    const raw = String(openingHours || '').trim();
    if (!raw) return { ...UNKNOWN_HOURS };
    if (/^24\/7$/i.test(raw)) return { ...UNKNOWN_HOURS, openNow: true, alwaysOpen: true };
    let today;
    let minutes;
    if (options === undefined) {
        today = DAY_CODES[now.getDay()];
        minutes = now.getHours() * 60 + now.getMinutes();
    } else {
        const requested = typeof options === 'string' ? options : options?.timeZone;
        ({ today, minutes } = zonedDayAndMinutes(now, validateTimeZone(requested) || 'UTC'));
    }
    const order = ['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su'];
    const yesterday = order[(order.indexOf(today) + 6) % 7];
    const validDay = d => order.includes(d);
    // Parse rules first: an explicit "off" for today (e.g. "Su off"
    // after a generic range) overrides today's ranges, while an
    // overnight range that started yesterday still covers the early
    // hours of today.
    const rules = [];
    for (const part of raw.split(';')) {
        const rule = part.trim();
        if (!rule) continue;
        const match = rule.match(/^(?:([A-Za-z]{2}(?:\s*[-,]\s*[A-Za-z]{2})*)\s+)?(.+)$/);
        if (!match) continue;
        const [, dayPart, timePart] = match;
        let days = null; // null = every day
        if (dayPart) {
            days = new Set();
            let bad = false;
            for (const token of dayPart.split(',')) {
                const range = token.trim().toLowerCase().split('-').map(x => x.trim());
                if (range.length === 2) {
                    let i = order.indexOf(range[0]);
                    const endIdx = order.indexOf(range[1]);
                    if (i < 0 || endIdx < 0) { bad = true; break; }
                    while (true) {
                        days.add(order[i]);
                        if (i === endIdx) break;
                        i = (i + 1) % 7;
                    }
                } else if (validDay(range[0])) {
                    days.add(range[0]);
                } else { bad = true; break; }
            }
            if (bad || !days.size) continue; // e.g. "PH off": unparseable, not closed
        }
        const times = String(timePart || '').trim();
        if (/^off$/i.test(times)) {
            rules.push({ days, off: true, ranges: [] });
            continue;
        }
        const ranges = [...times.matchAll(/(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})/g)]
            .map(([, h1, m1, h2, m2]) => ({
                start: Number(h1) * 60 + Number(m1),
                end: Number(h2) * 60 + Number(m2)
            }))
            .filter(r => r.start < 24 * 60 && r.end <= 24 * 60
                && r.start % 60 < 60 && r.end % 60 < 60);
        if (!ranges.length) continue;
        rules.push({ days, off: false, ranges });
    }
    if (!rules.length) return { ...UNKNOWN_HOURS };
    const appliesOn = (rule, day) => !rule.days || rule.days.has(day);
    // "Su off" closes Sunday's own sessions; it must not kill a
    // Saturday 18:00-02:00 session still spilling into Sunday 01:00.
    // A day that was itself off, however, starts no overnight session.
    const todayOff = rules.some(rule => rule.off && appliesOn(rule, today));
    const yesterdayOff = rules.some(rule => rule.off && appliesOn(rule, yesterday));
    let closesAtMinutes = null;
    let opensAtMinutes = null;
    for (const rule of rules) {
        if (rule.off) continue;
        for (const { start, end: rawEnd } of rule.ranges) {
            let end = rawEnd;
            if (end === 0 && start > 0) end = 24 * 60;
            const overnight = end <= start;
            // Today's session (suppressed when today is explicitly off).
            if (!todayOff && appliesOn(rule, today)) {
                const isOpen = overnight
                    ? minutes >= start
                    : minutes >= start && minutes < end;
                if (isOpen) {
                    const closes = overnight ? end + 24 * 60 : end;
                    if (closesAtMinutes === null || closes > closesAtMinutes) closesAtMinutes = closes;
                } else if (start > minutes && (opensAtMinutes === null || start < opensAtMinutes)) {
                    opensAtMinutes = start;
                }
            }
            // Yesterday's overnight session spilling into today, even
            // when today is off; not when yesterday itself was off.
            if (overnight && !yesterdayOff && appliesOn(rule, yesterday) && minutes < end) {
                if (closesAtMinutes === null || end > closesAtMinutes) closesAtMinutes = end;
            }
        }
    }
    if (closesAtMinutes !== null) {
        const hh = String(Math.floor(closesAtMinutes / 60) % 24).padStart(2, '0');
        const mm = String(closesAtMinutes % 60).padStart(2, '0');
        return {
            ...UNKNOWN_HOURS,
            openNow: true,
            closesAtMinutes,
            closesAt: `${hh}:${mm}`,
            openTill: formatClockLabel(closesAtMinutes)
        };
    }
    return {
        ...UNKNOWN_HOURS,
        openNow: false,
        opensAtMinutes,
        opensAt: opensAtMinutes === null ? '' : formatClockLabel(opensAtMinutes)
    };
}

export function parseOpeningHoursOpenNow(openingHours, now = new Date(), options) {
    return evaluateOpeningHours(openingHours, now, options).openNow;
}

/** Stamp a place with open-now fields evaluated in the given zone. */
function applyOpeningHours(place, now, options) {
    const evaluated = evaluateOpeningHours(place.openingHours, now, options);
    place.openNow = evaluated.openNow;
    place.alwaysOpen = evaluated.alwaysOpen;
    place.closesAt = evaluated.closesAt;
    place.openTill = evaluated.openTill;
    place.opensAt = evaluated.opensAt;
    return place;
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
    // Cap well above the 6 shown / 12 kept: a 60-element arbitrary-order
    // cap dropped the closest and (once ratings attach) highest-rated
    // places before ranking ever saw them. 200 named elements parse and
    // rank in milliseconds; the 4s server timeout is the perf guard.
    return `[out:json][timeout:4];(${clauses.join('')});out center 200;`;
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

export function parseOverpassElements(elements, origin, placeRequest = {}, now = new Date(), options) {
    const places = [];
    for (const el of (Array.isArray(elements) ? elements : []).slice(0, 500)) {
        const tags = el?.tags && typeof el.tags === 'object' ? el.tags : {};
        const name = cleanText(tags.name || tags['name:en'], 120);
        if (!name) continue;
        const rawLat = el.lat ?? el.center?.lat;
        const rawLon = el.lon ?? el.center?.lon;
        if (rawLat === null || rawLat === undefined || rawLon === null || rawLon === undefined) continue;
        const lat = Number(rawLat);
        const lon = Number(rawLon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
        const openingHours = cleanText(tags.opening_hours, 120);
        const cuisine = cleanText(String(tags.cuisine || '').replace(/;/g, ', '), 80);
        const kind = cleanText(tags.amenity || tags.tourism || tags.leisure || tags.shop || tags.historic || tags.healthcare || tags.office || tags.aeroway || tags.railway || tags.public_transport || tags.sport || '', 40).replace(/_/g, ' ');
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
            locality: cleanText(tags['addr:city'] || tags['addr:town'] || tags['addr:village'] || '', 80),
            suburb: cleanText(tags['addr:suburb'] || tags['addr:neighbourhood'] || '', 80),
            postcode: cleanText(tags['addr:postcode'] || '', 20),
            openingHours,
            ...(() => {
                const evaluated = evaluateOpeningHours(openingHours, now, options);
                return {
                    openNow: evaluated.openNow,
                    alwaysOpen: evaluated.alwaysOpen,
                    closesAt: evaluated.closesAt,
                    openTill: evaluated.openTill,
                    opensAt: evaluated.opensAt
                };
            })(),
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


// --- Fuzzy name matching (places/businesses/areas) ---
// Normalise for comparison only: diacritics folded, & -> and,
// apostrophes dropped, punctuation -> space. Display names untouched.
export function normalizePlaceNameKey(value = '') {
    return String(value || '')
        .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase().replace(/&/g, ' and ')
        .replace(/['’]/g, '')
        .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
function placeNameTokens(value = '') {
    return normalizePlaceNameKey(value).split(' ').filter(Boolean);
}
const GENERIC_PLACE_TOKENS = new Set(['restaurant','cafe','coffee','hotel','foods','food','kitchen','bakery','bar','shop','store','the','and','of','house','point','corner','junction','nagar','road','street','centre','center','mall','plaza','theatre','theater','teater','cinema','cinemas','cineplex','hall']);
// One token may differ by a small edit (spelling variants of a name or dish)
// only when the rest anchors it; short tokens must be exact.
function fuzzyPlaceToken(a, b) {
    if (a === b) return true;
    // Numbered names are distinct places ("Place02" vs "Place15",
    // "Hotel 24" vs "Hotel 25"): digit-bearing tokens are exact only.
    if (/\d/.test(a) || /\d/.test(b)) return false;
    const minLen = Math.min(a.length, b.length);
    if (minLen < 5) return false;
    const cap = Math.max(a.length, b.length) >= 7 ? 2 : 1;
    return damerauLevenshtein(a, b, cap) <= cap;
}
export function placeNamesFuzzyMatch(a, b) {
    const ta = placeNameTokens(a); const tb = placeNameTokens(b);
    if (!ta.length || ta.length !== tb.length) return false;
    let fuzzyCount = 0; let distinctive = 0;
    for (let i = 0; i < ta.length; i++) {
        if (ta[i] === tb[i]) { if (!GENERIC_PLACE_TOKENS.has(ta[i])) distinctive++; continue; }
        if (!fuzzyPlaceToken(ta[i], tb[i])) return false;
        fuzzyCount++;
        if (!GENERIC_PLACE_TOKENS.has(ta[i])) distinctive++;
    }
    return fuzzyCount <= 1 && distinctive >= 1;
}

function venueNameVariantMatch(a, b) {
    const ta = placeNameTokens(a); const tb = placeNameTokens(b);
    if (!ta.length || ta.length !== tb.length || ta.length > 5) return false;
    let distinctive = 0;
    for (let i = 0; i < ta.length; i++) {
        if (ta[i] === tb[i]) {
            if (!GENERIC_PLACE_TOKENS.has(ta[i])) distinctive++;
            continue;
        }
        const genericPair = GENERIC_PLACE_TOKENS.has(ta[i]) && GENERIC_PLACE_TOKENS.has(tb[i]);
        if (!genericPair && !fuzzyPlaceToken(ta[i], tb[i])) return false;
        if (!GENERIC_PLACE_TOKENS.has(ta[i]) && !GENERIC_PLACE_TOKENS.has(tb[i])) distinctive++;
    }
    return distinctive >= 1;
}

export function dedupePlaces(places) {
    const out = [];
    for (const place of places) {
        const key = place.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
        const dup = out.find(p => (p.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() === key || placeNamesFuzzyMatch(p.name, place.name) || venueNameVariantMatch(p.name, place.name))
            && Number.isFinite(p.distanceMeters) && Number.isFinite(place.distanceMeters)
            && Math.abs(p.distanceMeters - place.distanceMeters) < 150
            && haversineMeters(p.latitude, p.longitude, place.latitude, place.longitude) < 150);
        if (!dup) out.push(place);
        else if ((place.openingHours && !dup.openingHours) || (place.address && !dup.address)) {
            Object.assign(dup, {
                name: place.address && !dup.address ? place.name : dup.name,
                kind: place.kind === 'cinema' && dup.kind !== 'cinema' ? place.kind : dup.kind,
                locality: dup.locality || place.locality || '',
                suburb: dup.suburb || place.suburb || '',
                postcode: dup.postcode || place.postcode || '',
                openingHours: dup.openingHours || place.openingHours,
                openNow: dup.openNow ?? place.openNow,
                alwaysOpen: dup.alwaysOpen || place.alwaysOpen || false,
                closesAt: dup.closesAt || place.closesAt || '',
                openTill: dup.openTill || place.openTill || '',
                opensAt: dup.opensAt || place.opensAt || '',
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

const CONSTRAINT_SYNONYMS = Object.freeze({ veg: 'vegetarian' });

export function constraintMatchScore(place, constraints) {
    // Score per constraint, not per token: a multi-word constraint
    // ("north indian", "gluten free") only counts when every token
    // matches. Partial token matches used to score > 0, which made
    // countUsablePlaces stop widening and the answer claim "matching
    // north indian" for a place that only matched "north".
    const groups = (Array.isArray(constraints) ? constraints : [])
        .map(c => constraintTokens([c])
            .filter(t => !CONSTRAINT_SORT[t])
            .map(t => CONSTRAINT_SYNONYMS[t] || t))
        .filter(tokens => tokens.length);
    if (!groups.length) return 0;
    const haystack = place._haystack || `${place.name} ${place.kind || ''} ${place.cuisine || ''}`.toLowerCase();
    const words = haystack.split(/[^a-z0-9]+/).filter(Boolean);
    // Whole-word matching only ("bar" must not match "barbecue"), and a
    // negated mention is not a match: diet:vegetarian=no, "non
    // vegetarian" and "no vegetarian" all fail a vegetarian constraint.
    const matches = token => words.some((word, i) => {
        const normalized = CONSTRAINT_SYNONYMS[word] || word;
        // A misspelt constraint matches the
        // haystack word by small edit; short tokens stay exact so
        // "bar" never matches "barbecue"/"barn".
        if (normalized !== token && !fuzzyPlaceToken(token, normalized)) return false;
        const before = words[i - 1] || '';
        const after = words[i + 1] || '';
        if (['no', 'non', 'not', 'never'].includes(before)) return false;
        if (after === 'no' || after === 'false') return false;
        return true;
    });
    return groups.filter(tokens => tokens.every(matches)).length / groups.length;
}

/**
 * Numeric price tier (1 = cheapest) or null when unknown. Only
 * symbol runs ($, ₹₹, €€€), a bare 1-4 level, or an explicit
 * cheap/moderate/expensive word count; anything else ("$$-$$$",
 * free text) is unknown rather than ranked by string length, which
 * sorted "expensive" (9) ahead of "cheap" (5) under "cheaper".
 */
export function priceTier(place) {
    const raw = String(place?.priceLevel || '').trim().toLowerCase();
    if (!raw) return null;
    const symbols = raw.match(/^([$₹€£])\1{0,3}$/);
    if (symbols) return raw.length;
    if (/^[1-4]$/.test(raw)) return Number(raw);
    if (/^(cheap|inexpensive|budget|low)$/.test(raw)) return 1;
    if (/^(moderate|medium|mid-range|midrange)$/.test(raw)) return 2;
    if (/^(expensive|pricey|high)$/.test(raw)) return 3;
    if (/^(very expensive|fine dining|luxury)$/.test(raw)) return 4;
    return null;
}

function categoryKinds(category) {
    const entry = PLACE_CATEGORY_TAGS[normalizePlaceCategory(category)];
    if (!entry) return new Set();
    return new Set(entry.selectors.flatMap(([, values]) => values.split('|').map(v => v.replace(/_/g, ' '))));
}

export function placeMatchesCategory(place, category) {
    const clean = normalizePlaceCategory(category);
    if (clean === 'generic') return true;
    const kinds = categoryKinds(clean);
    const kind = String(place?.kind || '').toLowerCase().trim();
    if (kinds.has(kind)) return true;
    // Some categories are identified by a secondary tag (cuisine,
    // sport, healthcare) rather than the primary kind.
    const haystack = String(place?._haystack || `${place?.name || ''} ${kind} ${place?.cuisine || ''}`).toLowerCase();
    return [...kinds].some(value => new RegExp(`(?:^|[^a-z0-9])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`).test(haystack));
}

function localityKey(value) {
    return normalizePlaceNameKey(value).replace(/\b(?:city|town|village|district|municipality)\b/g, ' ').replace(/\s+/g, ' ').trim();
}

export function placeInLocality(place, locality) {
    const wanted = localityKey(locality);
    if (!wanted) return true;
    const stated = localityKey(place?.locality || '');
    if (!stated) return null; // unknown, not proof either way
    return stated === wanted || ` ${stated} `.includes(` ${wanted} `) || ` ${wanted} `.includes(` ${stated} `);
}

/**
 * Primary list integrity: category kind must match, a stated
 * different locality is excluded from an in-area list, and when
 * filter constraints match some places the non-matching remainder
 * is not counted/shown as if it matched. Unknown-locality places
 * stay only inside the locality search radius/bbox; callers label
 * the count as found/named, never as a proven exhaustive total.
 */
export function filterPlacesForRequest(places, placeRequest = {}, { locality = '' } = {}) {
    const request = sanitizePlaceRequest(placeRequest) || placeRequest;
    let out = (Array.isArray(places) ? places : []).filter(place => placeMatchesCategory(place, request.category));
    if (request.scope === 'in_area' && locality) {
        out = out.filter(place => placeInLocality(place, locality) !== false);
    }
    const filterConstraints = (request.constraints || [])
        .filter(c => !constraintTokens([c]).some(t => CONSTRAINT_SORT[t]));
    if (filterConstraints.length) {
        const matching = out.filter(place => constraintMatchScore(place, filterConstraints) > 0);
        if (matching.length) out = matching;
    }
    return out;
}


export function rankPlaces(places, placeRequest = {}) {
    const constraints = placeRequest.constraints || [];
    const sortMode = constraintTokens(constraints).map(t => CONSTRAINT_SORT[t]).find(Boolean) || '';
    const hasFilterConstraints = constraintTokens(constraints).some(t => !CONSTRAINT_SORT[t]);
    const scored = places.map(place => {
        let score = 0;
        if (Number.isFinite(place.distanceMeters)) score -= place.distanceMeters / 1000;
        if (place.openNow === true) score += 2;
        if (place.openNow === false) score -= placeRequest.openNow ? 6 : 1.5;
        score += constraintMatchScore(place, constraints) * 3;
        if (place.rating) score += Math.min(4, (Number(place.rating) - 3) * 2);
        if (place.website) score += 0.2;
        return { place, score };
    });
    const openTier = place => !placeRequest.openNow ? 0
        : place.openNow === true ? 0 : place.openNow === false ? 2 : 1;
    scored.sort((a, b) => {
        // An explicit open-now request outranks rating: a closed
        // 4.9-star place must not lead an "open now" list, and
        // unknown hours sit between known-open and known-closed.
        const tierDiff = openTier(a.place) - openTier(b.place);
        if (tierDiff) return tierDiff;
        // Constraint fit outranks closer/cheaper and rating: "closer
        // vegetarian" must not lead with the nearest non-vegetarian
        // place, and "cheaper vegetarian" must not lead with a cheap
        // place that does not match. Closer/cheaper orders the places
        // that match equally well.
        if (hasFilterConstraints) {
            const fitDiff = constraintMatchScore(b.place, constraints)
                - constraintMatchScore(a.place, constraints);
            if (fitDiff) return fitDiff;
        }
        if (sortMode === 'distance') {
            const distDiff = (a.place.distanceMeters ?? Infinity) - (b.place.distanceMeters ?? Infinity);
            if (distDiff) return distDiff;
        }
        if (sortMode === 'price') {
            // Unknown price sorts after every known tier; two unknowns
            // fall through to rating/distance instead of string length.
            const pa = priceTier(a.place) ?? 99;
            const pb = priceTier(b.place) ?? 99;
            if (pa !== pb) return pa - pb;
        }
        const ra = Number(a.place.rating) || 0, rb = Number(b.place.rating) || 0;
        if (rb !== ra) return rb - ra;
        return b.score - a.score
            || (a.place.distanceMeters ?? Infinity) - (b.place.distanceMeters ?? Infinity);
    });
    let ranked = scored.map(s => s.place);
    if (placeRequest.openNow) {
        // Drop known-closed places whenever anything open-or-unknown
        // remains, even a single result; keep them (labelled closed)
        // only when everything is closed.
        const notClosed = ranked.filter(p => p.openNow !== false);
        if (notClosed.length) ranked = notClosed;
    }
    return ranked;
}

/**
 * Attach ratings only when a web source states an explicit numeric
 * rating for that named place. A bare decimal is never a rating:
 * "2.5 km away" and "3.5% charge" carry no rating context, and a
 * neighbour's "rated 4.9/5" in the same list must not be copied onto
 * the place before it. So every candidate number must carry rating
 * context (star symbol/word, /5, rated/rating, or a review count)
 * immediately around it, sit close to an occurrence of the place's
 * own name, and have no sentence/list boundary or other named place
 * between the name and the rating. Never invents a rating.
 */
const RATING_CANDIDATE_PATTERNS = [
    /(?:★|⭐)\s*(?<rating>\d(?:\.\d{1,2})?)/gid,
    /(?<rating>\d(?:\.\d{1,2})?)\s*(?:\/\s*5\b|out of\s+5\b|★|⭐)/gid,
    /(?<rating>\d(?:\.\d{1,2})?)\s*-?\s*(?<starWord>stars?)\b/gid,
    /\b(?:rated|ratings?|score)\b\s*(?:is|of|:|=|-)?\s*(?<rating>\d(?:\.\d{1,2})?)/gid,
    /(?<rating>\d\.\d{1,2})\s*(?:\/\s*5\s*)?(?:rating|rated)\b/gid,
    /(?<rating>\d\.\d{1,2})\s*(?:\(\s*[\d,]+\s*(?:reviews?|ratings?)\b|[-·•|,]\s*[\d,]+\s*(?:reviews?|ratings?)\b)/gid,
    /[\d,]+\s*(?:reviews?|ratings?)\b\s*[-·•|,]?\s*(?<rating>\d\.\d{1,2})/gid
];

// Occurrences of a place name in source text, tolerant of diacritics,
// punctuation, &/and, apostrophes and one small token edit
// (spelling/diacritic variants of the same business name).
// Positions map back to the original text so rating distance/boundary
// guards operate unchanged. A fuzzy occurrence that also matches a
// different listed place is dropped by the caller (ambiguity guard).
function nameOccurrences(text, name) {
    const nameTokens = placeNameTokens(name);
    if (!nameTokens.length) return [];
    const tokens = [];
    for (const m of String(text || '').matchAll(/[\p{L}\p{N}&'’]+/gu)) {
        for (const tok of placeNameTokens(m[0])) {
            tokens.push({ tok, start: m.index, end: m.index + m[0].length });
        }
    }
    const out = [];
    for (let i = 0; i + nameTokens.length <= tokens.length; i++) {
        let fuzzyCount = 0; let distinctive = 0; let ok = true;
        for (let j = 0; j < nameTokens.length; j++) {
            const a = nameTokens[j]; const b = tokens[i + j].tok;
            if (a === b) { if (!GENERIC_PLACE_TOKENS.has(a)) distinctive++; continue; }
            if (!fuzzyPlaceToken(a, b)) { ok = false; break; }
            fuzzyCount++;
            if (!GENERIC_PLACE_TOKENS.has(a)) distinctive++;
        }
        if (!ok || fuzzyCount > 1 || distinctive < 1) continue;
        out.push({ start: tokens[i].start, end: tokens[i + nameTokens.length - 1].end, fuzzy: fuzzyCount > 0 });
    }
    return out;
}

function ratingCandidates(text) {
    const candidates = [];
    const seen = new Set();
    for (const pattern of RATING_CANDIDATE_PATTERNS) {
        pattern.lastIndex = 0;
        for (const match of text.matchAll(pattern)) {
            const [numStart, numEnd] = match.indices.groups.rating;
            const key = `${numStart}:${numEnd}`;
            if (seen.has(key)) continue;
            const rating = Number(match.groups.rating);
            if (!(rating > 0 && rating <= 5)) continue;
            const beforeNum = text[numStart - 1] || '';
            const afterNum = text.slice(numEnd, numEnd + 16);
            // Part of a longer number, a price, a different scale
            // ("4.6/10"), or a unit-bearing quantity is not a rating.
            if (/[\d.₹$€£]/.test(beforeNum)) continue;
            if (/^\d/.test(afterNum)) continue;
            if (/^\s*(?:%|km\b|m\b|miles?\b|hours?\b|mins?\b|minutes?\b|\/\s*(?!5\b)\d)/i.test(afterNum)) continue;
            if (match.groups.starWord?.toLowerCase() === 'star') {
                // Singular "star" directly modifying a noun is a class
                // ("a 5 star hotel"), not a rating; "4.6 star rating"
                // and a trailing "rated 5 star" still count.
                const following = text.slice(match.index + match[0].length)
                    .match(/^\s+([A-Za-z]+)/)?.[1]?.toLowerCase() || '';
                if (following && !['rating', 'ratings', 'review', 'reviews'].includes(following)) continue;
            }
            seen.add(key);
            candidates.push({
                rating,
                numStart,
                numEnd,
                start: match.index,
                end: match.index + match[0].length
            });
        }
    }
    return candidates;
}

// Discriminating locality tokens for one branch of a same-named set:
// address tokens (suburb/street/city) this place has that its same-name
// siblings do not. A rating for a chain name with two branches in
// the pool belongs to a branch only when the source segment names
// that branch's locality; otherwise it is ambiguous and attaches to
// neither, instead of copying one branch's rating onto both.
function discriminatingLocalityTokens(place, siblings) {
    const nameTokens = new Set(placeNameTokens(place.name || ''));
    const siblingTokens = new Set(siblings.flatMap(sib => placeNameTokens(sib.address || '')));
    return placeNameTokens(place.address || '')
        .filter(tok => tok.length >= 4 && !/\d/.test(tok)
            && !GENERIC_PLACE_TOKENS.has(tok) && !nameTokens.has(tok)
            && !siblingTokens.has(tok));
}

export function attachRatingEvidence(places, sources) {
    const list = Array.isArray(sources) ? sources : [];
    const placeList = Array.isArray(places) ? places : [];
    // Cache name occurrences per source+name: the pool is wider now,
    // and recomputing every other place's occurrences for every place
    // was quadratic in pool size.
    const occurrenceCache = new Map();
    const occurrencesFor = (sourceIndex, text, name) => {
        const key = `${sourceIndex}|${normalizePlaceNameKey(name || '')}`;
        if (!occurrenceCache.has(key)) occurrenceCache.set(key, nameOccurrences(text, name || ''));
        return occurrenceCache.get(key);
    };
    for (const place of placeList) {
        if (Number(place.rating) > 0) continue; // keep verified rating
        const nameKey = normalizePlaceNameKey(place.name || '');
        if (!nameKey) continue;
        // Same-name entries at the same spot are duplicates of one
        // place (node vs way), not branches: they need no locality.
        const sameNameSiblings = placeList.filter(other => other !== place
            && normalizePlaceNameKey(other.name || '') === nameKey
            && !(Number.isFinite(place.latitude) && Number.isFinite(place.longitude)
                && Number.isFinite(other.latitude) && Number.isFinite(other.longitude)
                && haversineMeters(place.latitude, place.longitude, other.latitude, other.longitude) < 150));
        const localityTokens = sameNameSiblings.length
            ? discriminatingLocalityTokens(place, sameNameSiblings) : null;
        if (sameNameSiblings.length && !localityTokens.length) continue;
        for (let sourceIndex = 0; sourceIndex < list.length; sourceIndex++) {
            const source = list[sourceIndex];
            const text = `${source?.title || ''} ${source?.description || source?.snippet || source?.extract || ''}`;
            const otherOccurrences = placeList
                .filter(other => other !== place && normalizePlaceNameKey(other.name || '') !== nameKey)
                .flatMap(other => occurrencesFor(sourceIndex, text, other.name || ''));
            // Ambiguity guard: a fuzzy occurrence that equally matches
            // another listed place cannot carry this place's rating.
            const occurrences = occurrencesFor(sourceIndex, text, place.name || '')
                .filter(occ => !occ.fuzzy || !otherOccurrences.some(other =>
                    other.start === occ.start && other.end === occ.end));
            if (!occurrences.length) continue;
            let best = null;
            for (const candidate of ratingCandidates(text)) {
                for (const occurrence of occurrences) {
                    let gap;
                    let distance;
                    if (candidate.start >= occurrence.end) {
                        distance = candidate.start - occurrence.end;
                        if (distance > 80) continue;
                        gap = text.slice(occurrence.end, candidate.start);
                    } else if (candidate.end <= occurrence.start) {
                        distance = occurrence.start - candidate.end;
                        if (distance > 40) continue;
                        gap = text.slice(candidate.end, occurrence.start);
                    } else {
                        continue; // rating inside the name itself
                    }
                    // No crossing into another item: a sentence/list
                    // boundary or another named place between this
                    // name and the rating means it is not ours.
                    if (/[.!?;\n\r•]/.test(gap) || /\b\d{1,2}[.)]\s/.test(gap)) continue;
                    const gapStart = Math.min(occurrence.end, candidate.end);
                    const gapEnd = Math.max(occurrence.start, candidate.start);
                    if (otherOccurrences.some(other => other.start >= gapStart && other.start < gapEnd)) continue;
                    if (localityTokens) {
                        // Same-name branch: the bounded segment around
                        // name+rating must name THIS branch's locality.
                        const segStart = Math.max(0, Math.min(occurrence.start, candidate.start) - 80);
                        const segEnd = Math.min(text.length, Math.max(occurrence.end, candidate.end) + 80);
                        let segment = text.slice(segStart, segEnd);
                        const relStart = Math.min(occurrence.start, candidate.start) - segStart;
                        const relEnd = Math.max(occurrence.end, candidate.end) - segStart;
                        const beforeBoundary = Math.max(...[...segment.slice(0, relStart).matchAll(/[.!?;\n\r•]/g)].map(m => m.index + 1), 0);
                        const afterMatch = segment.slice(relEnd).search(/[.!?;\n\r•]/);
                        segment = segment.slice(beforeBoundary, afterMatch >= 0 ? relEnd + afterMatch : undefined);
                        const segmentTokens = new Set(placeNameTokens(segment));
                        if (!localityTokens.some(tok => segmentTokens.has(tok))) continue;
                    }
                    if (!best || distance < best.distance) best = { candidate, occurrence, distance };
                }
            }
            if (!best) continue;
            const { candidate, occurrence } = best;
            place.rating = candidate.rating;
            // Review count only from the same bounded segment around
            // the name+rating, never from a neighbouring item.
            let regionStart = Math.min(occurrence.start, candidate.start);
            let regionEnd = Math.max(occurrence.end, candidate.end);
            const extendStart = Math.max(0, regionStart - 40);
            const startBoundary = Math.max(
                ...[...text.slice(extendStart, regionStart).matchAll(/[.!?;\n\r•]/g)]
                    .map(m => extendStart + m.index + 1),
                ...otherOccurrences.filter(o => o.end <= regionStart && o.end > extendStart).map(o => o.end),
                extendStart
            );
            regionStart = startBoundary;
            const extendEnd = Math.min(text.length, regionEnd + 60);
            const endBoundary = Math.min(
                ...[...text.slice(regionEnd, extendEnd).matchAll(/[.!?;\n\r•]/g)]
                    .map(m => regionEnd + m.index),
                ...otherOccurrences.filter(o => o.start >= regionEnd && o.start < extendEnd).map(o => o.start),
                extendEnd
            );
            regionEnd = endBoundary;
            const region = text.slice(regionStart, regionEnd);
            for (const reviews of region.matchAll(/([\d,]+)\s*(?:reviews?|ratings?)\b/gi)) {
                const countStart = regionStart + reviews.index;
                const countEnd = countStart + reviews[1].length;
                if (countStart < candidate.numEnd && countEnd > candidate.numStart) continue;
                if (/[\d.]/.test(text[countStart - 1] || '')) continue;
                const count = Number(reviews[1].replace(/,/g, ''));
                if (count > 0) { place.reviewCount = count; break; }
            }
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
const timeZoneCache = new Map();

export function clearPlacesCache() {
    placesCache.clear();
    timeZoneCache.clear();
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
        // Byte-bounded body: Overpass/Nominatim JSON for <=200
        // elements is far below 2 MiB; response.json() would buffer
        // an unbounded upstream body first.
        const MAX_PLACES_JSON_BYTES = 2 * 1024 * 1024;
        const declared = Number(response.headers?.get?.('content-length'));
        if (Number.isFinite(declared) && declared > MAX_PLACES_JSON_BYTES) {
            try { await response.body?.cancel?.(); } catch { /* ignored */ }
            throw new Error('places_body_too_large');
        }
        if (!response.body?.getReader) return await response.json();
        const reader = response.body.getReader();
        const chunks = [];
        let size = 0;
        try {
            while (true) {
                const chunk = await reader.read();
                if (chunk.done) break;
                size += chunk.value.byteLength;
                if (size > MAX_PLACES_JSON_BYTES) {
                    try { await reader.cancel(); } catch { /* ignored */ }
                    throw new Error('places_body_too_large');
                }
                chunks.push(chunk.value);
            }
        } finally {
            try { reader.releaseLock(); } catch { /* ignored */ }
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        return JSON.parse(new TextDecoder().decode(bytes));
    } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
    }
}

/**
 * Exact IANA timezone for the search origin via Open-Meteo
 * timezone=auto (free, no key; same source mcp-tools uses). The sync
 * longitude estimate is whole-hour only, so a named area 30-60 min
 * from the client zone (or India/Nepal-style half-hour zones) got
 * open-now verdicts in the wrong zone under the old >60min threshold.
 * Fetched only when it can change the answer: a named area (place
 * zone may differ from the asker's) or no client zone at all. Cached
 * by ~11km cell; any failure falls back to the labelled sync estimate.
 */
export async function resolvePlacesTimeZoneAccurate({
    timeZone = '',
    origin = null,
    areaOrigin = null,
    fetchFn = globalThis.fetch,
    signal,
    now = new Date()
} = {}) {
    const fallback = resolvePlacesTimeZone({ timeZone, origin, areaOrigin, now });
    const target = areaOrigin || (!validateTimeZone(timeZone) ? origin : null);
    if (!target || typeof fetchFn !== 'function'
        || !Number.isFinite(Number(target.latitude)) || !Number.isFinite(Number(target.longitude))) {
        return fallback;
    }
    const lat = roundCoord(target.latitude, 3);
    const lon = roundCoord(target.longitude, 3);
    const cacheKey = `${roundCoord(lat, 1)},${roundCoord(lon, 1)}`;
    const cachedZone = timeZoneCache.get(cacheKey);
    if (cachedZone) {
        return { timeZone: cachedZone, source: areaOrigin ? 'area' : 'coords', approximate: false, label: cachedZone };
    }
    try {
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m&timezone=auto`;
        const data = await fetchJsonWithTimeout(fetchFn, url, { timeoutMs: 1500, signal });
        const zone = validateTimeZone(data?.timezone);
        if (!zone) return fallback;
        if (timeZoneCache.size >= MAX_CACHE_ENTRIES) {
            timeZoneCache.delete(timeZoneCache.keys().next().value);
        }
        timeZoneCache.set(cacheKey, zone);
        return { timeZone: zone, source: areaOrigin ? 'area' : 'coords', approximate: false, label: zone };
    } catch {
        return fallback;
    }
}

function areaTokenKey(value) {
    return normalizePlaceNameKey(stripCoordinateText(value, 160));
}
// Area/city phrase match tolerant of one misspelt token
// (one misspelt token in an area/city name), exact = 4,
// fuzzy = 3 so an exact same-named candidate still outranks it.
function areaPhraseScore(phraseKey, haystackKey) {
    if (!phraseKey) return 0;
    if (` ${haystackKey} `.includes(` ${phraseKey} `)) return 4;
    const phraseTokens = phraseKey.split(' ').filter(Boolean);
    const hayTokens = haystackKey.split(' ').filter(Boolean);
    for (let i = 0; i + phraseTokens.length <= hayTokens.length; i++) {
        let fuzzy = 0; let ok = true;
        for (let j = 0; j < phraseTokens.length; j++) {
            if (phraseTokens[j] === hayTokens[i + j]) continue;
            if (!fuzzyPlaceToken(phraseTokens[j], hayTokens[i + j])) { ok = false; break; }
            fuzzy++;
        }
        if (ok && fuzzy <= 1) return 3;
    }
    return 0;
}

/**
 * Geocode a named area with proximity bias and label/city validation.
 * A single unbiased Nominatim hit used to win outright (a same-named
 * neighbourhood in another city) and its display label was discarded.
 * Now: up to 5 candidates, a viewbox bias around the known origin
 * (device/previous, unbounded so a genuinely distant area still
 * resolves), candidates scored on name match, known-city match and
 * proximity, and a far candidate whose city contradicts the known
 * city (with no explicit city in the query) is rejected rather than
 * searched. The validated label is returned for the answer/context.
 */
export async function geocodeArea(area, { fetchFn = globalThis.fetch, signal, biasOrigin = null, knownCity = '' } = {}) {
    const query = stripCoordinateText(area, 100);
    if (!query || typeof fetchFn !== 'function') return null;
    const biasLat = biasOrigin?.latitude === null || biasOrigin?.latitude === undefined
        ? NaN : Number(biasOrigin.latitude);
    const biasLon = biasOrigin?.longitude === null || biasOrigin?.longitude === undefined
        ? NaN : Number(biasOrigin.longitude);
    const hasBias = Number.isFinite(biasLat) && Number.isFinite(biasLon)
        && Math.abs(biasLat) <= 90 && Math.abs(biasLon) <= 180;
    const viewbox = hasBias
        ? `&viewbox=${(biasLon - 0.5).toFixed(3)},${(biasLat + 0.5).toFixed(3)},${(biasLon + 0.5).toFixed(3)},${(biasLat - 0.5).toFixed(3)}&bounded=0`
        : '';
    const url = `${NOMINATIM_SEARCH_URL}?format=jsonv2&limit=5&addressdetails=1${viewbox}&q=${encodeURIComponent(query)}`;
    try {
        const data = await fetchJsonWithTimeout(fetchFn, url, { timeoutMs: 4000, signal });
        const queryParts = query.split(',').map(part => areaTokenKey(part)).filter(Boolean);
        const headKey = queryParts[0] || '';
        const explicitCityKey = queryParts.length > 1 ? queryParts[queryParts.length - 1] : '';
        const knownCityKey = areaTokenKey(knownCity);
        const candidates = (Array.isArray(data) ? data : []).map(hit => {
            if (hit?.lat === null || hit?.lat === undefined || hit?.lon === null || hit?.lon === undefined) return null;
            const lat = Number(hit.lat);
            const lon = Number(hit.lon);
            if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
            const display = stripCoordinateText(hit.display_name, 160);
            const address = hit.address && typeof hit.address === 'object' ? hit.address : {};
            const city = cleanText(address.city || address.town || address.village || address.county || '', 80);
            const haystackKey = areaTokenKey(`${hit.name || ''} ${display} ${city} ${address.state || ''}`);
            const nameScore = areaPhraseScore(headKey, haystackKey);
            const nameMatch = nameScore > 0;
            const cityKey = areaTokenKey(city);
            const knownCityScore = knownCityKey
                ? Math.max(cityKey === knownCityKey ? 4 : 0, areaPhraseScore(knownCityKey, haystackKey)) : 0;
            const knownCityMatch = knownCityScore > 0;
            const explicitCityScore = explicitCityKey
                ? Math.max(cityKey === explicitCityKey ? 4 : 0, areaPhraseScore(explicitCityKey, haystackKey)) : 0;
            const explicitCityMatch = explicitCityScore > 0;
            const distanceMeters = hasBias ? haversineMeters(biasLat, biasLon, lat, lon) : null;
            let score = nameScore + knownCityScore + explicitCityScore;
            // A locality query must resolve to the locality, not a
            // same-named station/venue inside it. Administrative
            // areas can be a whole taluk/district, so a town/city
            // place outranks them for an in-area enumeration.
            const hitClass = String(hit.class || '').toLowerCase();
            const hitType = String(hit.type || '').toLowerCase();
            if (hitClass === 'place' && ['city', 'town', 'village', 'suburb', 'neighbourhood', 'borough', 'municipality'].includes(hitType)) score += 6;
            else if (hitClass === 'boundary' && hitType === 'administrative') score += 2;
            else if (['railway', 'amenity', 'tourism', 'leisure', 'shop', 'building'].includes(hitClass)) score -= 6;
            if (distanceMeters !== null) {
                if (distanceMeters <= 10000) score += 2;
                else if (distanceMeters <= 50000) score += 1;
            }
            const bbox = Array.isArray(hit.boundingbox) && hit.boundingbox.length === 4
                ? hit.boundingbox.map(Number) : null;
            return { lat, lon, display, city, nameMatch, knownCityMatch, explicitCityMatch, distanceMeters, score,
                locality: cleanText(hit.name || city || query, 80),
                bbox: bbox && bbox.every(Number.isFinite) ? bbox : null,
                osmType: cleanText(hit.osm_type, 20), osmId: Number(hit.osm_id) || null,
                placeClass: hitClass, placeType: hitType };
        }).filter(Boolean);
        if (!candidates.length) return null;
        candidates.sort((a, b) => b.score - a.score
            || (a.distanceMeters ?? Infinity) - (b.distanceMeters ?? Infinity));
        const best = candidates[0];
        // Wrong-city guard: with a known origin/city and no explicit
        // city in the query, a far hit outside the known city is a
        // same-named place elsewhere - reject it so the caller can
        // fall back to the known origin / ask, instead of searching
        // the wrong city.
        if (hasBias && knownCityKey && !explicitCityKey
            && best.distanceMeters > 75000 && !best.knownCityMatch) {
            return null;
        }
        const labelParts = best.display.split(',').map(part => part.trim()).filter(Boolean);
        const label = stripCoordinateText(labelParts.slice(0, 3).join(', '), 160) || query;
        const localityRadiusMeters = best.bbox
            ? Math.round(Math.min(15000, Math.max(1000,
                haversineMeters(best.lat, best.lon, best.bbox[0], best.bbox[2]) )))
            : null;
        return {
            latitude: roundCoord(best.lat, 3),
            longitude: roundCoord(best.lon, 3),
            label,
            city: best.city,
            locality: best.locality || best.city || query,
            bbox: best.bbox,
            localityRadiusMeters,
            osmType: best.osmType,
            osmId: best.osmId,
            placeClass: best.placeClass,
            placeType: best.placeType,
            source: 'named_area'
        };
    } catch {
        return null;
    }
}

async function queryOverpass({ placeRequest, origin, radiusMeters, fetchFn, signal, now, timeZone, timeoutMs = 4000 }) {
    const query = buildOverpassQuery(placeRequest.category, origin.latitude, origin.longitude, radiusMeters);
    const data = await fetchJsonWithTimeout(fetchFn, OVERPASS_URL, {
        timeoutMs: Math.max(1, timeoutMs),
        signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `data=${encodeURIComponent(query)}`
    });
    return parseOverpassElements(data?.elements, origin, placeRequest, now, { timeZone });
}

/**
 * Overpass lookup with in-memory cache (rounded coords + category +
 * radius), one auto-widen retry when fewer than 3 usable results
 * (after open-now/constraint filtering), ~4s timeout.
 */
/** Places that actually satisfy the request: open-now excludes
 *  known-closed, filter constraints must match. Widening keys off
 *  this, not the raw total (10 closed/non-matching places are not
 *  3 usable results). */
export function countUsablePlaces(places, placeRequest = {}) {
    const constraints = placeRequest.constraints || [];
    const hasFilter = constraintTokens(constraints).some(t => !CONSTRAINT_SORT[t]);
    return (Array.isArray(places) ? places : []).filter(place =>
        (!placeRequest.openNow || place.openNow !== false)
        && (!hasFilter || constraintMatchScore(place, constraints) > 0)).length;
}

export async function fetchNearbyPlaces({
    placeRequest,
    origin,
    fetchFn = globalThis.fetch,
    signal,
    now = new Date(),
    useCache = false, // Realtime policy: places always queried live; caller cannot re-enable reuse.
    timeZone = '',
    timeZoneInfo = null
} = {}) {
    useCache = false; // ignore any caller request to reuse places
    const request = sanitizePlaceRequest(placeRequest) || placeRequest;
    if (!origin || origin.latitude === null || origin.latitude === undefined
        || origin.longitude === null || origin.longitude === undefined
        || !Number.isFinite(Number(origin.latitude)) || !Number.isFinite(Number(origin.longitude))
        || Math.abs(Number(origin.latitude)) > 90 || Math.abs(Number(origin.longitude)) > 180
        || typeof fetchFn !== 'function') {
        return { places: [], radiusMeters: 0, widened: false, status: 'unavailable' };
    }
    const roundedOrigin = {
        latitude: roundCoord(origin.latitude, 3),
        longitude: roundCoord(origin.longitude, 3)
    };
    let radiusMeters = categoryRadiusMeters(request.category, request.radiusMeters);
    if (request.scope === 'in_area' && Number.isFinite(Number(origin.localityRadiusMeters))) {
        radiusMeters = Math.round(Math.min(15000, Math.max(radiusMeters, Number(origin.localityRadiusMeters))));
    }
    if (origin.approximate && request.scope !== 'in_area') radiusMeters = Math.min(15000, Math.round(radiusMeters * 2));
    const initialRadiusMeters = radiusMeters;
    const locality = origin.locality || origin.city || request.area || '';
    // Opening hours are evaluated in the resolved local zone, never the
    // server's. The zone is part of the cache key so one user's zone
    // cannot leak open-now verdicts into another's results.
    const tzInfo = timeZoneInfo?.timeZone
        ? { ...timeZoneInfo, timeZone: validateTimeZone(timeZoneInfo.timeZone) || 'UTC' }
        : resolvePlacesTimeZone({ timeZone, origin: roundedOrigin, now });
    const cacheKey = `${roundedOrigin.latitude},${roundedOrigin.longitude}|${request.category}|${radiusMeters}|${tzInfo.timeZone}|${[...(request.constraints||[])].sort().join(',')}|${request.openNow?'open':''}`;
    if (useCache) {
        const hit = placesCache.get(cacheKey);
        if (hit && hit.expiresAt > Date.now()) {
            // Re-evaluate open-now at the current instant: a cached
            // verdict can cross a closing time within the cache TTL.
            const places = hit.value.places.map(p => applyOpeningHours({ ...p }, now, { timeZone: tzInfo.timeZone }));
            return { ...hit.value, places, timeZoneInfo: tzInfo, cached: true };
        }
        if (hit) placesCache.delete(cacheKey);
    }
    let widened = false;
    // One total map-lookup budget: the widen retry shares the first
    // query's deadline instead of stacking a second full timeout, and
    // expiry aborts the in-flight fetch rather than abandoning it.
    const mapDeadlineAt = Date.now() + 4000;
    try {
        let places = filterPlacesForRequest(dedupePlaces(await queryOverpass({
            placeRequest: request, origin: roundedOrigin, radiusMeters, fetchFn, signal, now, timeZone: tzInfo.timeZone,
            timeoutMs: mapDeadlineAt - Date.now()
        })), request, { locality });
        let fartherPlaces = [];
        if (request.scope !== 'in_area' && countUsablePlaces(places, request) < 3 && radiusMeters < 15000 && mapDeadlineAt - Date.now() > 250) {
            const widerRadius = Math.min(15000, radiusMeters * 2);
            try {
                const wider = dedupePlaces(await queryOverpass({
                    placeRequest: request, origin: roundedOrigin, radiusMeters: widerRadius, fetchFn, signal, now, timeZone: tzInfo.timeZone,
                    timeoutMs: mapDeadlineAt - Date.now()
                }));
                // Merge, never discard: a wider query capped at 200
                // elements (or partially failing) can omit places the
                // first query already verified.
                const merged = filterPlacesForRequest(dedupePlaces([...places, ...wider]), request, { locality });
                places = merged.filter(place => !Number.isFinite(place.distanceMeters) || place.distanceMeters <= initialRadiusMeters);
                fartherPlaces = merged.filter(place => Number.isFinite(place.distanceMeters) && place.distanceMeters > initialRadiusMeters);
                widened = true;
                radiusMeters = widerRadius;
            } catch {
                // Keep the first query's verified places; a failed
                // widen retry must not turn results into an error.
                if (!places.length) throw new Error('places_widen_failed');
            }
        }
        const value = {
            // Pre-rating pool: ratings attach AFTER this slice, so a
            // narrow pool silently excluded the highest-rated place
            // whenever 24 nearer/unrated places outranked it before
            // ratings existed. 60 keeps attach cost bounded (source
            // occurrences are cached per name) while covering the
            // realistic rated set.
            places: rankPlaces(places, request).slice(0, 60),
            fartherPlaces: rankPlaces(fartherPlaces, request).slice(0, 12),
            initialRadiusMeters,
            radiusMeters,
            widened,
            status: places.length ? 'ok' : 'empty',
            timeZoneInfo: tzInfo
        };
        if (useCache) {
            if (placesCache.size >= MAX_CACHE_ENTRIES) {
                placesCache.delete(placesCache.keys().next().value);
            }
            placesCache.set(cacheKey, { value, expiresAt: Date.now() + CACHE_TTL_MS });
        }
        return { ...value, places: value.places.map(p => ({ ...p })), fartherPlaces: value.fartherPlaces.map(p => ({ ...p })) };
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
        if (!name || latitude === null || longitude === null
            || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
        return {
            id: cleanText(p.id, 80) || name,
            name,
            category: normalizePlaceCategory(p.category || placeRequest.category),
            kind: cleanText(p.kind, 40),
            cuisine: cleanText(p.cuisine, 80),
            latitude,
            longitude,
            distanceMeters: p.distanceMeters !== null && p.distanceMeters !== undefined && Number.isFinite(Number(p.distanceMeters)) && Number(p.distanceMeters) >= 0 ? Math.round(Number(p.distanceMeters)) : null,
            address: cleanText(p.address, 160),
            locality: cleanText(p.locality, 80),
            suburb: cleanText(p.suburb, 80),
            postcode: cleanText(p.postcode, 20),
            openingHours: cleanText(p.openingHours, 120),
            openNow: typeof p.openNow === 'boolean' ? p.openNow : null,
            alwaysOpen: p.alwaysOpen === true,
            closesAt: cleanText(p.closesAt, 8),
            openTill: cleanText(p.openTill, 16),
            opensAt: cleanText(p.opensAt, 16),
            phone: cleanText(p.phone, 40),
            website: safeHttpUrl(p.website),
            priceLevel: cleanText(p.priceLevel, 20),
            rating: safeHttpUrl(p.ratingSource?.url) && p.rating !== null && p.rating !== undefined && Number.isFinite(Number(p.rating)) && Number(p.rating) > 0 && Number(p.rating) <= 5 ? Number(p.rating) : null,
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
        areaLabel: stripCoordinateText(raw.areaLabel, 160),
        origin: originLat !== null && originLon !== null && Math.abs(originLat) <= 90 && Math.abs(originLon) <= 180
            ? {
                latitude: originLat, longitude: originLon,
                approximate: raw.origin?.approximate === true,
                // 'named_area' origins stay anchored to that area on
                // follow-up; device origins are recomputed from the
                // current location instead of going stale.
                source: cleanText(raw.origin?.source, 40),
                locality: cleanText(raw.origin?.locality, 80),
                city: cleanText(raw.origin?.city, 80),
                localityRadiusMeters: Number.isFinite(Number(raw.origin?.localityRadiusMeters)) ? Math.min(15000, Math.max(0, Number(raw.origin.localityRadiusMeters))) : null
            }
            : null,
        // When the origin was captured; freshness is checked against
        // this as well as savedAt so neither slides forward forever.
        originAt: raw.originAt !== null && raw.originAt !== undefined && Number.isFinite(Number(raw.originAt)) ? Number(raw.originAt) : 0,
        // Zone the cached open-now verdicts were computed in; validated
        // here and re-resolved against the current client zone on use.
        timeZone: validateTimeZone(raw.timeZone),
        savedAt: raw.savedAt !== null && raw.savedAt !== undefined && Number.isFinite(Number(raw.savedAt)) ? Number(raw.savedAt) : 0
    };
}

/**
 * Re-rank/filter cached previous results for a follow-up refinement.
 * Returns null when the cached set cannot satisfy the refinement and a
 * fresh query is needed.
 */
export function applyPlacesFollowUp(previous, placeRequest, { now = new Date(), timeZone = '', currentOrigin = null } = {}) {
    if (!previous?.places?.length) return null;
    const constraints = placeRequest.constraints || [];
    const filterTokens = constraintTokens(constraints).filter(t => !CONSTRAINT_SORT[t]);
    // Cached open-now verdicts go stale and may have been computed in a
    // different zone; re-evaluate from opening_hours when a zone is given.
    let places = previous.places.map(p => (timeZone
        ? applyOpeningHours({ ...p }, now, { timeZone })
        : { ...p }));
    // Distances were computed from the origin at search time; if the
    // user has moved, recompute from where they are now rather than
    // reporting stale distances from the old spot.
    if (currentOrigin && Number.isFinite(Number(currentOrigin.latitude))
        && Number.isFinite(Number(currentOrigin.longitude))) {
        places = places.map(place => ({
            ...place,
            distanceMeters: haversineMeters(
                Number(currentOrigin.latitude), Number(currentOrigin.longitude),
                place.latitude, place.longitude)
        }));
    }
    if (filterTokens.length) {
        const matched = places.filter(p => constraintMatchScore(p, constraints) > 0);
        if (matched.length >= 2) places = matched;
        else if (matched.length === 1) places = matched;
        else return null; // cached set has nothing matching; re-query
    }
    if (placeRequest.openNow) {
        const open = places.filter(p => p.openNow !== false);
        if (!open.length) return null; // all cached places closed: re-query wider
        places = open;
    }
    return rankPlaces(places, placeRequest).slice(0, 6);
}

/**
 * Guardrail decision. Pure: no raw-text inspection.
 *  - web off / low confidence / not a place request -> chat, except a
 *    follow-up refinement of cached results, which needs no external
 *    lookup and may execute with web off
 *  - high confidence + location or named area (or follow-up cache) -> execute
 *  - actionable confidence, nowhere to anchor -> needs_location
 */
export function decidePlacesAction(placeRequest, {
    webOff = false,
    hasLocation = false,
    hasPrevious = false
} = {}) {
    const request = sanitizePlaceRequest(placeRequest);
    if (!request || !request.isLocalPlaceRequest) return 'chat';
    if (webOff && !(request.followUpOfPreviousPlaces && hasPrevious
        && request.confidence >= PLACES_EXECUTE_CONFIDENCE)) return 'chat';
    if (request.confidence >= PLACES_EXECUTE_CONFIDENCE) {
        if (request.followUpOfPreviousPlaces && hasPrevious) return 'execute';
        if (hasLocation || request.area) return 'execute';
        return 'needs_location';
    }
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
    place_of_worship: 'places of worship', haircut: 'hair salons and barbers',
    dentist: 'dentists', grocery: 'grocery stores', generic: 'places',
    library: 'libraries', veterinary: 'vets', police: 'police stations', school: 'schools',
    university: 'universities and colleges', parking: 'parking', bookstore: 'bookstores',
    post_office: 'post offices', bank: 'banks', transit: 'stations', airport: 'airports',
    playground: 'playgrounds', swimming_pool: 'swimming pools', spa: 'spas and massage places',
    laundry: 'laundries and dry cleaners', car_repair: 'car repair places', pet_store: 'pet stores',
    florist: 'florists', optician: 'opticians', childcare: 'childcare and kindergartens',
    fire_station: 'fire stations', government: 'government offices', doctor: 'doctors'
});

const CATEGORY_NAME_SUFFIXES = Object.freeze({
    cinema: ['cinemas', 'cinema', 'theatres', 'theatre', 'theaters', 'theater', 'cineplex'],
    restaurant: ['restaurants', 'restaurant'], cafe: ['cafes', 'cafe', 'coffee'],
    hotel: ['hotels', 'hotel', 'resorts', 'resort'], museum: ['museums', 'museum', 'gallery'],
    hospital: ['hospitals', 'hospital', 'clinics', 'clinic'], school: ['schools', 'school'],
    university: ['universities', 'university', 'colleges', 'college'],
    library: ['libraries', 'library'], pharmacy: ['pharmacies', 'pharmacy'],
    gym: ['gyms', 'gym', 'fitness'], park: ['parks', 'park', 'gardens', 'garden']
});

function sourceText(source) {
    return [source?.title, source?.description, source?.snippet, source?.fullArticleText, source?.text]
        .filter(Boolean).join('\n').slice(0, 30000);
}

/**
 * Names a live source explicitly places in the requested locality
 * but map data missed. This is deliberately conservative: the name
 * must carry the category suffix, the locality must appear in the
 * same local segment, and unverified/closed/nearest/outside
 * sections never qualify. Candidates are labelled as source-named,
 * not silently merged into map-verified cards.
 */
export function extractWebPlaceCandidates(sources, placeRequest = {}, { locality = '', existing = [] } = {}) {
    const request = sanitizePlaceRequest(placeRequest) || placeRequest;
    const suffixes = CATEGORY_NAME_SUFFIXES[request.category] || [];
    const wanted = localityKey(locality || request.area || '');
    if (!suffixes.length || !wanted) return [];
    const suffixPattern = suffixes.join('|');
    const namePattern = new RegExp(`\\b([\\p{Lu}][\\p{L}\\p{N}&'’-]*(?:\\s+(?:[\\p{Lu}][\\p{L}\\p{N}&'’-]*|of|the|and)){0,4}\\s+(?:${suffixPattern}))\\b`, 'giu');
    const out = [];
    for (const [sourceIndex, source] of (Array.isArray(sources) ? sources : []).entries()) {
        const text = sourceText(source);
        if (!text) continue;
        for (const match of text.matchAll(namePattern)) {
            const name = cleanText(match[1].replace(/^(?:The|All|Also|And)\s+/i, ''), 100);
            if (!name || localityKey(name) === wanted) continue;
            const nameTokens = normalizePlaceNameKey(name).split(' ');
            if (nameTokens.slice(0, -1).some(token => suffixes.includes(token))) continue;
            const segmentStart = Math.max(text.lastIndexOf('\n', match.index), text.lastIndexOf('. ', match.index), match.index - 220);
            const segmentEndCandidates = [text.indexOf('\n', match.index), text.indexOf('. ', match.index + match[0].length)]
                .filter(index => index >= 0);
            const segmentEnd = Math.min(match.index + match[0].length + 260, ...(segmentEndCandidates.length ? segmentEndCandidates : [text.length]));
            const segment = text.slice(segmentStart, segmentEnd);
            if (!localityKey(segment).includes(wanted)) continue;
            const segmentWords = new Set(normalizePlaceNameKey(segment).split(' '));
            if (['unverified', 'closed', 'nearest', 'outside'].some(word => segmentWords.has(word))
                || /not confirmed|also listed in open map data/i.test(segment)) continue;
            if ([...existing, ...out].some(place => placeNamesFuzzyMatch(place.name, name) || venueNameVariantMatch(place.name, name)
                || normalizePlaceNameKey(place.name) === normalizePlaceNameKey(name))) continue;
            out.push({ name, sourceIndex, sourceTitle: cleanText(source?.title, 140), sourceUrl: safeHttpUrl(source?.url), locality: locality || request.area });
            if (out.length >= 6) return out;
        }
    }
    return out;
}

export function detectPlaceCountConflicts(sources, placeRequest = {}, { locality = '' } = {}) {
    const request = sanitizePlaceRequest(placeRequest) || placeRequest;
    const suffixes = CATEGORY_NAME_SUFFIXES[request.category] || [];
    const wanted = localityKey(locality || request.area || '');
    if (!suffixes.length || !wanted) return [];
    const counts = new Set();
    const pattern = new RegExp(`\\b(\\d{1,3})\\s+(?:${suffixes.join('|')})\\b`, 'gi');
    for (const source of (Array.isArray(sources) ? sources : [])) {
        const text = sourceText(source);
        for (const match of text.matchAll(pattern)) {
            const segment = text.slice(Math.max(0, match.index - 180), match.index + match[0].length + 180);
            if (localityKey(segment).includes(wanted)) counts.add(Number(match[1]));
        }
    }
    return counts.size > 1 ? [...counts].sort((a, b) => a - b) : [];
}


export function buildPlacesAnswer({
    places = [],
    placeRequest = {},
    areaLabel = '',
    approximate = false,
    disclosure = '',
    sources = [],
    timeZoneInfo = null,
    fartherPlaces = [],
    webCandidates = [],
    countConflicts = [],
    totalFound = null
} = {}) {
    const request = sanitizePlaceRequest(placeRequest) || placeRequest;
    const shown = places.slice(0, 6).map(publicPlace);
    const label = CATEGORY_LABELS[normalizePlaceCategory(placeRequest.category)] || 'places';
    const safeArea = stripCoordinateText(areaLabel, 160);
    const localityLabel = stripCoordinateText(request.area || safeArea.split(',')[0] || '', 100);
    const where = request.scope === 'in_area' && localityLabel ? ` in ${localityLabel}` : safeArea ? ` near ${safeArea}` : ' near you';
    const constraints = (placeRequest.constraints || [])
        .map(c => stripCoordinateText(c, 40)).filter(Boolean);
    const filterConstraints = constraints.filter(c => !constraintTokens([c]).some(t => CONSTRAINT_SORT[t]));
    const matchedCount = filterConstraints.length
        ? places.slice(0, 6).filter(pl => constraintMatchScore(pl, filterConstraints) > 0).length
        : 0;
    // Never claim a constraint matched when none of the shown places
    // actually matches it.
    const constraintText = filterConstraints.length && matchedCount
        ? ` matching ${filterConstraints.join(', ')}`
        : '';
    const sortMode = constraintTokens(constraints).map(t => CONSTRAINT_SORT[t]).find(Boolean) || '';
    const topIsClosest = shown.length && Number.isFinite(shown[0].distanceMeters)
        && shown.every(pl => !Number.isFinite(pl.distanceMeters) || shown[0].distanceMeters <= pl.distanceMeters);
    const topRating = shown.length ? Number(shown[0].rating) || 0 : 0;
    const topIsHighestRated = topRating > 0
        && shown.every(pl => topRating >= (Number(pl.rating) || 0));
    // Copy must describe the ordering rankPlaces actually applied:
    // open-now tier, then constraint fit, then explicit
    // closer/cheaper, then rating. "Highest-rated" / "Closest" /
    // "Cheapest" are only claimed when the lead place really is
    // that; an unknown price is never "cheapest".
    const topPriceTier = shown.length ? priceTier(shown[0]) : null;
    const topIsCheapest = topPriceTier !== null
        && shown.every(pl => (priceTier(pl) ?? Infinity) >= topPriceTier);
    const hasKnownPrice = shown.some(pl => priceTier(pl) !== null);
    let orderPhrase = 'best-matching first';
    let spokenLead = 'Best match is';
    if (placeRequest.openNow && shown.some(pl => pl.openNow === true)
        && filterConstraints.length && matchedCount) {
        orderPhrase = 'open-now, best-matching options first';
        spokenLead = shown[0].openNow === true ? 'Open now, first is' : 'Best match is';
    } else if (filterConstraints.length && matchedCount && sortMode === 'distance') {
        orderPhrase = 'best-matching first, then closest';
    } else if (filterConstraints.length && matchedCount && sortMode === 'price' && hasKnownPrice) {
        orderPhrase = 'best-matching first, then cheapest with known prices';
    } else if (sortMode === 'distance' && topIsClosest && !filterConstraints.length) {
        orderPhrase = 'closest first'; spokenLead = 'Closest is';
    } else if (sortMode === 'price' && topIsCheapest) {
        orderPhrase = 'cheapest first'; spokenLead = 'Cheapest is';
    } else if (placeRequest.openNow && shown.some(pl => pl.openNow === true)) {
        orderPhrase = 'open-now options first';
        spokenLead = shown[0].openNow === true ? 'Open now, first is' : 'Best match is';
    } else if (filterConstraints.length && matchedCount) {
        orderPhrase = 'best-matching first'; spokenLead = 'Best match is';
    } else if (topIsHighestRated) {
        orderPhrase = 'highest-rated first'; spokenLead = 'Top rated is';
    } else if (topIsClosest) {
        orderPhrase = 'closest first'; spokenLead = 'Closest is';
    }
    const allClosed = shown.length && shown.every(pl => pl.openNow === false);
    const namedTotal = Number.isFinite(Number(totalFound)) ? Number(totalFound) : places.length + webCandidates.length;
    const intro = shown.length || webCandidates.length
        ? (placeRequest.openNow && allClosed
            ? `I could not find ${label}${where} that are open now; these are likely closed now, ${orderPhrase}.`
            : request.scope === 'in_area'
                ? `I found ${namedTotal} named ${label}${where}${constraintText}:`
                : `Here are ${shown.length} ${label}${where}${constraintText}, ${orderPhrase}.`)
        : `I could not find ${label}${where} in map data right now.`;
    const lines = shown.map((place, i) => {
        const bits = [
            place.cuisine || place.kind,
            place.distanceLabel,
            place.openNow === true ? 'open now'
                : place.openNow === false ? 'likely closed now'
                : placeRequest.openNow ? 'opening hours unknown' : '',
            place.openNow === true && place.openTill ? `till ${place.openTill}` : '',
            place.openNow === true && place.alwaysOpen ? 'open 24 hours' : '',
            place.openNow === false && place.opensAt ? `opens ${place.opensAt}` : '',
            place.rating ? `rated ${place.rating}/5${place.ratingSource?.domain ? ` (${place.ratingSource.domain})` : ''}` : ''
        ].filter(Boolean);
        return `${i + 1}. **${place.name}**${bits.length ? ` - ${bits.join(' · ')}` : ''}`;
    });
    const webLines = webCandidates.map((candidate, i) => `${shown.length + i + 1}. **${candidate.name}** - named in live sources for ${localityLabel || 'this area'}; map location not verified`);
    const fartherShown = fartherPlaces.slice(0, 3).map(publicPlace);
    const fartherLines = fartherShown.length
        ? ['', `Farther away, not counted above:`, ...fartherShown.map(place => `- **${place.name}**${place.distanceLabel ? ` - ${place.distanceLabel}` : ''}${place.locality ? ` · ${place.locality}` : ''}`)]
        : [];
    const notes = [
        filterConstraints.length && shown.length && !matchedCount
            ? `I could not verify ${filterConstraints.join(', ')} for these from map data, so treat that part as unconfirmed.`
            : '',
        placeRequest.openNow && shown.some(pl => pl.openNow === null)
            ? 'Opening hours are unknown for some of these, so I cannot confirm they are open now.'
            : '',
        sortMode === 'price' && shown.length && !hasKnownPrice
            ? 'I could not verify prices for these from map data, so I cannot confirm which is cheapest.'
            : sortMode === 'price' && shown.some(pl => priceTier(pl) === null)
                ? 'Prices are unknown for some of these, so the cheapest ordering only covers places with known prices.'
                : '',
        approximate ? 'Your location looks approximate, so I searched a wider radius - distances are rough.' : '',
        timeZoneInfo?.source === 'utc_fallback' && shown.length
            ? 'Opening times are checked in UTC because your timezone was unavailable, so "open now" may be off.'
            : '',
        timeZoneInfo?.approximate && timeZoneInfo?.source !== 'utc_fallback' && shown.length
            ? `Opening times use an approximate local timezone (${timeZoneInfo.label}) estimated from the search area.`
            : '',
        countConflicts.length > 1
            ? `Live sources disagree on the total (${countConflicts.join(' vs ')}), so I am listing the verified names rather than asserting that total.`
            : '',
        disclosure
    ].filter(Boolean);
    const response = [intro, ...lines, ...webLines, ...fartherLines, ...notes].join('\n');
    const spokenTop = shown.slice(0, 3);
    const spokenSummary = shown.length
        ? `I found ${request.scope === 'in_area' ? namedTotal : shown.length} ${label}${where}. `
            + (placeRequest.openNow && allClosed ? 'None look open now. ' : '')
            + spokenTop.map((place, i) => {
                const bits = [
                    place.cuisine || place.kind,
                    place.distanceLabel,
                    place.openNow === true
                        ? `open now${place.openTill ? ` till ${place.openTill}` : place.alwaysOpen ? ', 24 hours' : ''}`
                        : place.openNow === false ? 'likely closed now'
                        : placeRequest.openNow ? 'opening hours unknown' : ''
                ].filter(Boolean).join(', ');
                const lead = i === 0 ? spokenLead : i === 1 ? 'Then' : 'And';
                return `${lead} ${place.name}${bits ? `, ${bits}` : ''}.`;
            }).join(' ')
            + ' The full list with directions is in the chat.'
        : `I could not find ${label}${where} in map data right now. Try naming a nearby area and I will look again.`;
    return {
        response,
        spokenSummary,
        places: shown,
        sources: Array.isArray(sources) ? sources : [],
        timeZoneInfo: timeZoneInfo || null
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

function normalizedAreaKey(value) {
    return stripCoordinateText(value, 160).toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** A neighbourhood matches a stored "Neighbourhood, City" label. */
export function areasMatch(a, b) {
    const left = normalizedAreaKey(a);
    const right = normalizedAreaKey(b);
    if (!left || !right) return false;
    return left === right
        || ` ${right} `.includes(` ${left} `)
        || ` ${left} `.includes(` ${right} `);
}

/**
 * A previous places context may only anchor a turn (area label,
 * rating-search query, origin, cached list) when the router marked
 * the turn as a follow-up AND it still matches that context: fresh
 * (<30 min), same category, and no different named area. A fresh
 * search - however the router phrased it - must never inherit the
 * previous area: searching near Whitefield after an Indiranagar list
 * answered "near Indiranagar, 0 m away" from the stale label.
 */
export function isTruePlacesFollowUp(request, previous, now = new Date()) {
    if (!request?.followUpOfPreviousPlaces || !previous?.places?.length) return false;
    const nowMs = now?.getTime?.() || Date.now();
    const ageMs = nowMs - Number(previous.savedAt || 0);
    if (!(ageMs >= 0 && ageMs < 30 * 60 * 1000)) return false;
    // The origin ages too: a context whose list was re-stamped but
    // whose origin is old must not anchor distances/searches.
    const originAt = Number(previous.originAt || 0);
    if (originAt && !(nowMs - originAt >= 0 && nowMs - originAt < 30 * 60 * 1000)) return false;
    if (normalizePlaceCategory(previous.placeRequest?.category)
        !== normalizePlaceCategory(request.category)) return false;
    if (request.area
        && !areasMatch(request.area, previous.areaLabel)
        && !areasMatch(request.area, previous.placeRequest?.area)) return false;
    return true;
}

/**
 * Orchestrate one places turn. `searchFn(query)` is the existing live-search
 * pipeline (injected by chat-groq); it runs in parallel with Overpass for
 * reputation/rating enrichment and is the fallback when map data is
 * empty/down. Search queries never contain coordinates - only the
 * (coordinate-stripped) area label.
 */
export async function resolvePlacesTurn({
    placeRequest,
    userLocation = null,
    previousContext = null,
    webOff = false,
    fetchFn = globalThis.fetch,
    searchFn = null,
    signal,
    now = new Date(),
    timeZone = ''
} = {}) {
    const request = sanitizePlaceRequest(placeRequest);
    const previous = sanitizePlacesContext(previousContext);
    const hasLocation = Boolean(userLocation
        && userLocation.latitude !== null && userLocation.latitude !== undefined
        && userLocation.longitude !== null && userLocation.longitude !== undefined
        && Number.isFinite(Number(userLocation.latitude))
        && Number.isFinite(Number(userLocation.longitude))
        && Math.abs(Number(userLocation.latitude)) <= 90
        && Math.abs(Number(userLocation.longitude)) <= 180);
    const action = decidePlacesAction(request, {
        webOff,
        hasLocation,
        hasPrevious: Boolean(previous?.places?.length)
    });
    if (action === 'chat') return { action, places: [], sources: [] };
    if (action === 'needs_location') {
        // placesContext null tells the frontend to drop any stale
        // previous list instead of anchoring a later turn to it.
        return { action, ...buildNeedsLocationAnswer(request), placeRequest: request, placesContext: null };
    }

    const trueFollowUp = isTruePlacesFollowUp(request, previous, now);
    const deviceOrigin = hasLocation ? {
        latitude: roundCoord(userLocation.latitude, 3),
        longitude: roundCoord(userLocation.longitude, 3),
        approximate: userLocation.approximate === true,
        source: userLocation.source || 'browser_geolocation'
    } : null;
    const deviceLabel = stripCoordinateText(
        userLocation?.label || [userLocation?.city, userLocation?.state].filter(Boolean).join(', '), 160);
    // A previous list anchored to a named area stays anchored there;
    // a device-anchored list follows the user. Legacy contexts have
    // no origin source, so a stored named area implies named anchor.
    const previousIsNamedArea = Boolean(previous
        && (previous.origin?.source === 'named_area' || previous.placeRequest?.area));
    // Moved well beyond the search radius since a device-anchored
    // list: the cached places are no longer "near you", so re-query
    // around the current location instead of refining stale results.
    const movedFar = Boolean(trueFollowUp && !previousIsNamedArea && !request.area
        && deviceOrigin && previous?.origin
        && haversineMeters(previous.origin.latitude, previous.origin.longitude,
            deviceOrigin.latitude, deviceOrigin.longitude)
            > Math.max(5000, categoryRadiusMeters(request.category, request.radiusMeters)));
    // A true follow-up keeps the previous label (possibly empty =
    // "near you"); the current device label must not relabel a
    // re-query anchored at the previous origin. A moved-far device
    // follow-up is a fresh near-me search and takes the device label.
    const areaLabel = stripCoordinateText(request.area
        || (trueFollowUp && !movedFar
            ? previous?.areaLabel
            : deviceLabel), 160);
    const buildAnchoredQuery = label => [
        CATEGORY_LABELS[request.category] || 'places',
        ...(request.constraints || []),
        label ? `in ${label}` : '',
        request.openNow ? 'open now' : '',
        request.scope === 'in_area' || request.exhaustive ? 'names addresses list' : 'best rated reviews ratings'
    ].filter(Boolean).join(' ');
    let anchoredQuery = buildAnchoredQuery(areaLabel);
    const runSearch = async () => {
        if (webOff || typeof searchFn !== 'function') return { sources: [], ragText: '' };
        try {
            // The turn signal travels with the search so a timeout or
            // client disconnect cancels the underlying work instead of
            // leaving it running against provider quota.
            const result = await searchFn(anchoredQuery, { signal });
            return {
                sources: Array.isArray(result?.sources) ? result.sources : [],
                ragText: String(result?.ragText || '')
            };
        } catch {
            return { sources: [], ragText: '' };
        }
    };

    // Follow-up refinement against cached results first. Only a true
    // follow-up (matching area/category, still fresh) may reuse the
    // cached list, label or origin; anything else is a fresh search.
    if (trueFollowUp && !movedFar) {
        // Prefer the current client zone; fall back to the zone the
        // cached results were computed in, then the cached origin.
        const followUpTz = resolvePlacesTimeZone({
            timeZone: validateTimeZone(timeZone) || previous.timeZone || '',
            origin: previous.origin,
            now
        });
        // Device-anchored lists recompute distances from the current
        // location; named-area lists keep distances from that area.
        const currentOrigin = !previousIsNamedArea && deviceOrigin ? deviceOrigin : null;
        const refined = applyPlacesFollowUp(previous, request, {
            now, timeZone: followUpTz.timeZone, currentOrigin
        });
        if (refined?.length) {
            const followUpLabel = currentOrigin && deviceLabel
                ? deviceLabel
                : previous.areaLabel || areaLabel;
            const answer = buildPlacesAnswer({
                places: refined,
                placeRequest: request,
                areaLabel: followUpLabel,
                approximate: Boolean((currentOrigin || previous.origin)?.approximate),
                timeZoneInfo: followUpTz
            });
            return {
                action,
                placeRequest: request,
                ...answer,
                placesContext: {
                    placeRequest: request,
                    // Preserve the full cached set, not just the refined
                    // subset, so the next refinement ("actually closer")
                    // still answers from cache instead of re-querying
                    // and re-triggering web search. Distances follow
                    // the recomputed origin when there is one.
                    places: currentOrigin
                        ? previous.places.map(place => ({
                            ...place,
                            distanceMeters: haversineMeters(
                                currentOrigin.latitude, currentOrigin.longitude,
                                place.latitude, place.longitude)
                        }))
                        : previous.places,
                    areaLabel: followUpLabel,
                    origin: currentOrigin || previous.origin,
                    originAt: currentOrigin
                        ? (now?.getTime?.() || Date.now())
                        : (previous.originAt || previous.savedAt),
                    timeZone: followUpTz.timeZone,
                    // No sliding freshness: refining a list does not
                    // make the underlying results newer, so the 30-min
                    // window still runs from the original search.
                    savedAt: previous.savedAt
                },
                fromCache: true
            };
        }
        // Cache miss: fall through to a fresh query. A named-area list
        // re-queries that area/origin; a device-anchored list uses the
        // current device coords, never a geocode of its old label.
        if (!request.area && previousIsNamedArea && previous.areaLabel) {
            request.area = previous.areaLabel;
        }
    }
    if (webOff) {
        // Only the cached follow-up above may run with web off; a fresh
        // map/search lookup is external retrieval the user turned off.
        const response = 'Web search is off, so I cannot look up nearby places right now. Turn Web search on and ask again, and I will find real places near you.';
        return { action: 'web_off', placeRequest: request, response, spokenSummary: response, places: [], sources: [], placesContext: null };
    }

    // Named area wins over device location and never prompts.
    let origin = null;
    let areaOrigin = null;
    let resolvedAreaLabel = areaLabel;
    let disclosurePrefix = '';
    if (request.area && trueFollowUp && previousIsNamedArea && previous?.origin) {
        // True follow-up re-query: keep the exact previous origin
        // instead of re-geocoding its label to an area centroid,
        // which would recompute every distance from the wrong point.
        origin = previous.origin;
        areaOrigin = previous.origin;
        resolvedAreaLabel = previous.areaLabel || request.area;
    } else if (request.area) {
        const geocoded = await geocodeArea(request.area, {
            fetchFn, signal,
            biasOrigin: deviceOrigin || (trueFollowUp ? previous?.origin : null),
            knownCity: userLocation?.city || ''
        });
        if (geocoded) {
            origin = geocoded;
            areaOrigin = geocoded;
            // Use the validated geocode label (city included), not
            // just the raw area text the router emitted.
            resolvedAreaLabel = geocoded.label || request.area;
            anchoredQuery = buildAnchoredQuery(geocoded.locality || resolvedAreaLabel);
        }
    }
    if (request.area && !origin) {
        // Geocode dead-end must not strand the user: search around a
        // known origin (current device coords, else the follow-up
        // origin) with that disclosed, or ask with the location chip.
        const knownOrigin = deviceOrigin || (trueFollowUp ? previous?.origin : null);
        if (knownOrigin) {
            disclosurePrefix = `I could not find "${request.area}" on the map, so I searched near you instead.`;
            origin = knownOrigin;
            areaOrigin = null;
            resolvedAreaLabel = deviceLabel || previous?.areaLabel || '';
            request.area = '';
            anchoredQuery = buildAnchoredQuery(resolvedAreaLabel);
        } else {
            return { action: 'needs_location', placeRequest: request, needsLocation: true,
                response: `I could not find the area "${request.area}" on the map. Please check the area name, or tap "Use my location" below and I will search around you.`,
                spokenSummary: `I could not find ${request.area} on the map. Please check the area name, or share your location.`,
                places: [], placesContext: null };
        }
    }
    if (!origin && deviceOrigin) origin = deviceOrigin;
    // Previous origin is a follow-up anchor only; a fresh search with
    // no location/area asks instead of silently searching the old area.
    if (!origin && trueFollowUp && previous?.origin) origin = previous.origin;
    if (!origin) {
        return { action: 'needs_location', ...buildNeedsLocationAnswer(request), placeRequest: request, placesContext: null };
    }

    const tzInfo = await resolvePlacesTimeZoneAccurate({
        timeZone, origin, areaOrigin, fetchFn, signal, now
    });
    const [mapResult, search] = await Promise.all([
        fetchNearbyPlaces({ placeRequest: request, origin, fetchFn, signal, now, timeZoneInfo: tzInfo }),
        runSearch()
    ]);
    let places = mapResult.places;
    let rankedAll = [];
    let disclosure = disclosurePrefix;
    const locality = origin.locality || origin.city || request.area || resolvedAreaLabel.split(',')[0];
    const fartherPlaces = rankPlaces(attachRatingEvidence(mapResult.fartherPlaces || [], search.sources), request);
    if (places.length) {
        rankedAll = rankPlaces(attachRatingEvidence(places, search.sources), request);
        places = rankedAll.slice(0, 6);
        if (mapResult.widened && fartherPlaces.length) {
            disclosure = [disclosure,
                `Few results close by, so farther options are listed separately and not counted in the main list.`]
                .filter(Boolean).join(' ');
        }
    }
    const webCandidates = request.scope === 'in_area' || request.exhaustive
        ? extractWebPlaceCandidates(search.sources, request, { locality, existing: rankedAll })
        : [];
    const countConflicts = request.scope === 'in_area' || request.exhaustive
        ? detectPlaceCountConflicts(search.sources, request, { locality })
        : [];
    if (!places.length && !webCandidates.length) {
        disclosure = [disclosure, mapResult.status === 'empty'
            ? 'Map data had nothing matching there, so I am not listing unverified names.'
            : 'Map lookup was unavailable, so I am not listing unverified names.']
            .filter(Boolean).join(' ');
    }
    const answer = buildPlacesAnswer({
        places,
        placeRequest: request,
        areaLabel: resolvedAreaLabel,
        approximate: origin.approximate === true,
        disclosure: places.length || webCandidates.length ? disclosure : '',
        sources: search.sources,
        timeZoneInfo: tzInfo,
        fartherPlaces,
        webCandidates,
        countConflicts,
        totalFound: rankedAll.length + webCandidates.length
    });
    return {
        action,
        placeRequest: request,
        ...answer,
        disclosure: places.length || webCandidates.length ? '' : disclosure,
        webCandidates,
        countConflicts,
        fartherPlaces,
        ragText: search.ragText,
        anchoredQuery,
        radiusMeters: mapResult.radiusMeters,
        mapStatus: mapResult.status,
        placesContext: places.length ? {
            placeRequest: request,
            // Keep up to 12 ranked places for follow-up refinements
            // even though only 6 are shown (ratings were attached over
            // the wider 60-place ranked set before this slice).
            places: rankedAll.slice(0, 12),
            areaLabel: stripCoordinateText(resolvedAreaLabel, 160),
            origin: {
                latitude: roundCoord(origin.latitude, 3),
                longitude: roundCoord(origin.longitude, 3),
                approximate: origin.approximate === true,
                source: origin.source || '',
                locality: origin.locality || '',
                city: origin.city || '',
                localityRadiusMeters: origin.localityRadiusMeters || null
            },
            originAt: now?.getTime?.() || Date.now(),
            timeZone: tzInfo.timeZone,
            savedAt: now?.getTime?.() || Date.now()
        } : null
    };
}
