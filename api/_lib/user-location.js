import { inspectInputSafety } from './safety-guard.js';

function cleanLocationField(value, maxLen = 90) {
    const raw = String(value || '')
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/[^\p{L}\p{N}\s,.'()-]/gu, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLen);
    if (!raw) return '';
    if (!inspectInputSafety(raw, { channel: 'search' }).safe) return '';
    return raw;
}

/**
 * Sanitizes client-provided device coordinates and reverse-geocoded place labels.
 */
export function normalizeUserLocation(raw) {
    if (!raw || typeof raw !== 'object') return null;

    const coordinate = value => value === null || value === undefined || String(value).trim() === '' ? NaN : Number(value);
    const rawLat = coordinate(raw.latitude ?? raw.lat);
    const rawLon = coordinate(raw.longitude ?? raw.lon ?? raw.lng);
    const hasValidCoords = Number.isFinite(rawLat)
        && Number.isFinite(rawLon)
        && Math.abs(rawLat) <= 90
        && Math.abs(rawLon) <= 180;

    const city = cleanLocationField(raw.city || raw.town || '', 80);
    const state = cleanLocationField(raw.state || raw.region || '', 80);
    const country = cleanLocationField(raw.country || '', 80);
    // A label that is just coordinates must never flow into search
    // queries, router prompts or answers.
    let label = cleanLocationField(raw.label || raw.place || '', 160)
        .replace(/-?\d{1,3}\.\d{3,}\s*,\s*-?\d{1,3}\.\d{3,}/g, ' ')
        .replace(/\s+/g, ' ').replace(/^[,\s]+|[,\s]+$/g, '').trim();

    if (!label) {
        label = [...new Set([city, state, country].filter(Boolean))].join(', ');
    }

    if (!label && !hasValidCoords) return null;

    const accuracyNum = coordinate(raw.accuracy);
    return {
        latitude: hasValidCoords ? Number(rawLat.toFixed(5)) : null,
        longitude: hasValidCoords ? Number(rawLon.toFixed(5)) : null,
        accuracy: Number.isFinite(accuracyNum) && accuracyNum >= 0 ? Math.round(accuracyNum) : null,
        city,
        state,
        country,
        label,
        approximate: Boolean(raw.approximate || raw.isApproximate),
        source: cleanLocationField(raw.source || (hasValidCoords ? 'browser_geolocation' : 'location_label'), 40)
    };
}

/**
 * Detects whether a query relies on the user's current physical location ("near me",
 * "my location", local news/weather/services) rather than a named remote place.
 */
export function isLocationDependentQuery(text = '') {
    const raw = String(text || '').trim();
    if (!raw) return false;
    const t = raw.toLowerCase();

    // Ignore code, files, documents, and books
    if (/\b(?:in|from|inside|within)\s+(?:the|this|my)\s+(?:code|document|file|function|class|book|script|loop|thread|game|project|repo|git|array|database|text|message|snippet)\b/i.test(t)) {
        return false;
    }

    const hasExplicitNamedPlace = /\b(?:in|at|for|near)\s+(?!me\b|my\b|here\b|this\b|our\b|the\b|today\b|tomorrow\b|tonight\b|now\b)[A-Za-z][A-Za-z\s.'-]{1,40}\b/i.test(raw);
    if (hasExplicitNamedPlace && !/\b(?:near\s+me|around\s+me|around\s+here|close\s+to\s+me|my\s+(?:current\s+|exact\s+)?(?:location|area|city|town|region|neighbou?rhood)|where\s+(?:am\s+i|i\s+am))\b/i.test(t)) return false;

    if (/\b(?:near\s+me|nearby|near\s+by|around\s+me|around\s+here|close\s+to\s+me|closest\s+(?:to\s+me)?|nearest\s+(?:to\s+me)?|walking\s+distance|within\s+\d+\s*(?:km|kilometers?|miles?|mi|m)\s+(?:of\s+me|from\s+here))\b/i.test(t)) {
        return true;
    }

    if (/\b(?:where\s+am\s+i|where\s+are\s+we|my\s+(?:current\s+|exact\s+)?location|current\s+location|my\s+area|my\s+city|my\s+town|my\s+region|my\s+neighborhood|my\s+neighbourhood|where\s+i(?:'m|\s+am)|where\s+we(?:'re|\s+are)|in\s+my\s+area|for\s+my\s+location|around\s+my\s+(?:location|area|place))\b/i.test(t)) {
        return true;
    }

    if (/\b(?:local\s+(?:weather|news|time|events?|traffic|restaurants?|cafes?|coffee|shops?|hospitals?|clinics?|alerts?|aqi|air\s+quality|updates?))\b/i.test(t)) {
        return true;
    }

    if (!hasExplicitNamedPlace && /\b(?:weather|forecast|temperature|rain|snow|aqi|air\s+quality|humidity|sunset|sunrise|uv\s+index|pollen|traffic|petrol|diesel|fuel\s+price)\b/i.test(t)
        && /\b(?:here|outside|today|now|tonight|right\s+now|currently|this\s+(?:morning|afternoon|evening|week|weekend))\b/i.test(t)) {
        return true;
    }

    return false;
}

/**
 * Resolves a compact place phrase suitable for web search queries.
 */
export function formatSearchPlaceName(userLocation) {
    if (!userLocation) return '';
    if (userLocation.city && userLocation.state) return `${userLocation.city}, ${userLocation.state}`;
    if (userLocation.city && userLocation.country) return `${userLocation.city}, ${userLocation.country}`;
    if (userLocation.label
        && !/-?\d{1,3}\.\d{3,}\s*,\s*-?\d{1,3}\.\d{3,}/.test(userLocation.label)) {
        return userLocation.label;
    }
    // Never put raw coordinates in a web search query.
    return '';
}

/**
 * Rewrites relative spatial placeholders ("near me", "my location", "around here")
 * into concrete place-anchored search queries for upstream web search providers.
 */
export function applyLocationToSearchQuery(query = '', userLocation = null, options = {}) {
    const raw = String(query || '').trim();
    const loc = normalizeUserLocation(userLocation);
    const dependent = typeof options.locationDependent === 'boolean' ? options.locationDependent : isLocationDependentQuery(raw);
    if (!raw || !loc || !dependent) {
        return { query: raw, grounded: false, place: '' };
    }

    const place = formatSearchPlaceName(loc);
    if (!place) {
        return { query: raw, grounded: false, place: '' };
    }

    let next = raw
        .replace(/\b(?:near|close\s+to|around)\s+(?:my\s+(?:current\s+)?location|my\s+area|this\s+place|where\s+i(?:'m|\s+am)|me|here)\b/gi, `near ${place}`)
        .replace(/\b(?:in|at|for)\s+(?:my\s+(?:current\s+)?location|current\s+location|my\s+area|this\s+area|where\s+i(?:'m|\s+am)|here)\b/gi, `in ${place}`)
        .replace(/\b(?:nearby|near\s+by)\b/gi, `near ${place}`)
        .replace(/\b(?:my\s+(?:current\s+)?location|current\s+location|my\s+area|my\s+city|my\s+town|around\s+here)\b/gi, place)
        .replace(/\b(?:here|outside)\b/gi, `in ${place}`)
        .replace(/\s+/g, ' ')
        .trim();

    if (!next.toLowerCase().includes(place.toLowerCase())) {
        next = `${next} in ${place}`.replace(/\s+/g, ' ').trim();
    }

    return { query: next, grounded: true, place };
}

/**
 * Formats an authoritative system/context directive so models use the device's
 * granted location instead of claiming they lack location access.
 */
export function buildUserLocationDirective(userLocation = null) {
    const loc = normalizeUserLocation(userLocation);
    if (!loc) return '';
    const precision = loc.approximate ? ' [approximate network/IP location fallback]' : ' [browser/device location]';
    // No exact coordinates in the model prompt: they leak into answers
    // and history. The device self-location flow answers coordinates
    // directly when the user asks for them.
    return `\nUSER LOCATION CONTEXT: The user's resolved device location is ${loc.label || 'available'}${precision}. Use this location automatically when answering location-dependent queries (including "near me", "here", local weather, local news, or nearby services), and never claim that you do not have access to the user's location. Do not state raw coordinates.`;
}
