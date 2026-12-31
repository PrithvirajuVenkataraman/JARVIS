import { geocodeArea } from './places.js';
import { normalizeUserLocation } from './user-location.js';
import { fetchPublicResource } from './public-web-url.js';

const USGS_QUERY_URL = 'https://earthquake.usgs.gov/fdsnws/event/1/query';
const DAY_MS = 86_400_000;

function validCoords(value) {
    const latitude = Number(value?.latitude ?? value?.lat);
    const longitude = Number(value?.longitude ?? value?.lon ?? value?.lng);
    if (!Number.isFinite(latitude) || Math.abs(latitude) > 90
        || !Number.isFinite(longitude) || Math.abs(longitude) > 180) return null;
    return { latitude, longitude };
}

export function isSemanticEarthquakeRoute(route) {
    if (!['llm_router', 'local_event_resume', 'minimal_fallback'].includes(route?.source)) return false;
    const categories = Array.isArray(route.integration?.categories) ? route.integration.categories : [];
    return categories.includes('earthquakes')
        || route.integration?.providerHint === 'usgs-earthquakes';
}

function localDayStartMs(nowMs, timeZone) {
    try {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
        }).formatToParts(new Date(nowMs));
        const get = type => Number(parts.find(part => part.type === type)?.value);
        const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
        const offsetMs = asUtc - Math.floor(nowMs / 1000) * 1000;
        return Date.UTC(get('year'), get('month') - 1, get('day')) - offsetMs;
    } catch {
        const date = new Date(nowMs);
        return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
    }
}

// Argument parsing only: the semantic router has already decided this is
// an earthquake lookup. Wording here fills window/radius/magnitude slots,
// never selects the intent.
export function earthquakeWindow(query, route, { nowMs = Date.now(), timeZone = 'UTC' } = {}) {
    const text = String(query || '').toLowerCase();
    const todayStart = localDayStartMs(nowMs, timeZone);
    const last = text.match(/\b(?:last|past)\s+(\d{1,3})\s*(hours?|hrs?|days?|weeks?)\b/);
    if (last) {
        const amount = Math.min(90, Math.max(1, Number(last[1])));
        const unitMs = last[2].startsWith('hour') || last[2].startsWith('hr') ? 3_600_000
            : last[2].startsWith('week') ? 7 * DAY_MS : DAY_MS;
        return { startMs: nowMs - amount * unitMs, endMs: nowMs, label: `in the last ${amount} ${last[2]}` };
    }
    if (/\byesterday\b/.test(text)) {
        return { startMs: todayStart - DAY_MS, endMs: todayStart, label: 'yesterday' };
    }
    if (/\b(?:this|past|last)\s+week\b/.test(text) || route?.temporalWindow === 'week') {
        return { startMs: nowMs - 7 * DAY_MS, endMs: nowMs, label: 'in the last 7 days' };
    }
    if (/\b(?:this|past|last)\s+month\b/.test(text) || route?.temporalWindow === 'month') {
        return { startMs: nowMs - 30 * DAY_MS, endMs: nowMs, label: 'in the last 30 days' };
    }
    if (route?.temporalWindow === 'year') {
        return { startMs: nowMs - 365 * DAY_MS, endMs: nowMs, label: 'in the last year' };
    }
    // "today" and an unqualified current check both mean the user's
    // local calendar day so far, not a rolling global feed.
    return { startMs: todayStart, endMs: nowMs, label: 'today' };
}

export function earthquakeArguments(query, _route) {
    const text = String(query || '');
    const radiusMatch = text.match(/\bwithin\s+(\d{1,4}(?:\.\d+)?)\s*(km|kilomet(?:er|re)s?|mi|miles?)\b/i)
        || text.match(/\b(\d{1,4}(?:\.\d+)?)\s*(km|kilomet(?:er|re)s?|mi|miles?)\s+(?:of|from|around|near)\b/i);
    // Only an explicit user-stated radius overrides the regional
    // default; a places-tool radius (clamped to venue scale) must not
    // shrink an earthquake check to a few kilometres.
    let radiusKm = radiusMatch
        ? Number(radiusMatch[1]) * (/^(?:mi|miles?)$/i.test(radiusMatch[2]) ? 1.609344 : 1)
        : 300;
    radiusKm = Math.round(Math.min(1000, Math.max(10, radiusKm)));
    const magnitudeMatch = text.match(/\b(?:magnitude|mag\.?|m)\s*(?:>=|>|above|over|at least)?\s*(\d(?:\.\d)?)\b/i);
    const minMagnitude = magnitudeMatch
        ? Math.min(9, Math.max(0, Number(magnitudeMatch[1])))
        : 2.5;
    return { radiusKm, minMagnitude };
}

export function haversineKm(a, b) {
    const rad = value => value * Math.PI / 180;
    const dLat = rad(b.latitude - a.latitude);
    const dLon = rad(b.longitude - a.longitude);
    const h = Math.sin(dLat / 2) ** 2
        + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

async function resolveTarget({ route, userLocation, geographicPreference, fetchFn, signal }) {
    const device = normalizeUserLocation(userLocation);
    const deviceCoords = validCoords(device);
    if (deviceCoords && route.locationDependent === true) {
        return { ...deviceCoords, label: device.label || device.city || 'your location', source: 'device' };
    }
    const named = String(route.slots?.location || '').trim();
    if (named) {
        const geocoded = await geocodeArea(named, { fetchFn, signal }).catch(() => null);
        const coords = validCoords(geocoded);
        if (coords) return { ...coords, label: geocoded.label || named, source: 'named_place' };
        return null;
    }
    if (deviceCoords) {
        return { ...deviceCoords, label: device.label || device.city || 'your location', source: 'device' };
    }
    const saved = String(geographicPreference || '').trim();
    if (saved && route.locationDependent === true) {
        const geocoded = await geocodeArea(saved, { fetchFn, signal }).catch(() => null);
        const coords = validCoords(geocoded);
        if (coords) return { ...coords, label: geocoded.label || saved, source: 'saved_location' };
    }
    return null;
}

function formatEventTime(ms, timeZone) {
    try {
        return new Intl.DateTimeFormat('en-GB', {
            timeZone, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true
        }).format(new Date(ms));
    } catch {
        return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    }
}

export async function resolveEarthquakeTurn({
    query,
    route,
    userLocation = null,
    geographicPreference = '',
    timeZone = 'UTC',
    webOff = false,
    fetchFn = globalThis.fetch,
    signal,
    nowMs = Date.now()
} = {}) {
    if (!isSemanticEarthquakeRoute(route)) return null;
    const intents = Array.isArray(route.intents) ? route.intents.filter(Boolean) : [];
    if (intents.length > 1) return null;
    if (webOff) {
        const response = 'Web search is off, so I cannot check live earthquake records right now. Turn Web search on and ask again.';
        return { action: 'answer', response, spokenSummary: response, sources: [], needsLocation: false };
    }
    const target = await resolveTarget({ route, userLocation, geographicPreference, fetchFn, signal });
    if (!target) {
        if (route.locationDependent !== true) return null;
        const response = 'I need your location to check earthquakes near you. Tap “Use my location”, or name a city or area.';
        return { action: 'needs_location', response, spokenSummary: response, sources: [], needsLocation: true };
    }

    const window = earthquakeWindow(query, route, { nowMs, timeZone });
    const { radiusKm, minMagnitude } = earthquakeArguments(query, route);
    const url = new URL(USGS_QUERY_URL);
    url.searchParams.set('format', 'geojson');
    url.searchParams.set('latitude', String(target.latitude));
    url.searchParams.set('longitude', String(target.longitude));
    url.searchParams.set('maxradiuskm', String(radiusKm));
    url.searchParams.set('minmagnitude', String(minMagnitude));
    url.searchParams.set('starttime', new Date(window.startMs).toISOString());
    url.searchParams.set('endtime', new Date(window.endMs).toISOString());
    url.searchParams.set('orderby', 'time');
    url.searchParams.set('limit', '20');

    let data;
    try {
        const response = await fetchPublicResource(url.toString(), {
            signal,
            headers: { Accept: 'application/json', 'User-Agent': 'JARVIS/1.0 (+https://jarvisjr.vercel.app)' }
        }, { timeoutMs: 6000, maxBytes: 512000, fetchFn });
        if (!response.ok) return null;
        data = await response.json().catch(() => null);
    } catch {
        return null;
    }
    if (!data || !Array.isArray(data.features)) return null;

    const events = data.features.map(feature => {
        const props = feature?.properties || {};
        const coords = Array.isArray(feature?.geometry?.coordinates) ? feature.geometry.coordinates : [];
        const eventCoords = validCoords({ latitude: coords[1], longitude: coords[0] });
        const timeMs = Number(props.time);
        const magnitude = Number(props.mag);
        if (!eventCoords || !Number.isFinite(timeMs) || !Number.isFinite(magnitude)) return null;
        return {
            magnitude,
            place: String(props.place || props.title || 'Location not stated').trim(),
            timeMs,
            depthKm: Number.isFinite(Number(coords[2])) ? Number(coords[2]) : null,
            distanceKm: haversineKm(target, eventCoords),
            url: String(props.url || '').trim()
        };
    }).filter(Boolean)
        .filter(event => event.distanceKm <= radiusKm + 1)
        .sort((a, b) => b.timeMs - a.timeMs);

    const magnitudeLabel = `M${minMagnitude.toFixed(1)}+`;
    const placeLabel = target.label || 'your location';
    const sources = [{
        id: 1,
        title: `USGS earthquake catalogue — ${magnitudeLabel} within ${radiusKm} km of ${placeLabel}, ${window.label}`,
        url: url.toString(),
        domain: 'earthquake.usgs.gov',
        publisher: 'USGS Earthquake Hazards Program',
        source: 'usgs_earthquakes',
        snippet: events.length
            ? events.slice(0, 5).map(event => `M${event.magnitude.toFixed(1)} — ${event.place}, ${Math.round(event.distanceKm)} km away`).join('; ')
            : `No ${magnitudeLabel} earthquake was catalogued within ${radiusKm} km of ${placeLabel} ${window.label}.`,
        qualitySignals: ['official_api', 'structured_vertical', 'free_public_api'],
        trusted: true
    }];
    for (const event of events.slice(0, 5)) {
        if (/^https:\/\//.test(event.url) && !sources.some(source => source.url === event.url)) {
            sources.push({
                id: sources.length + 1,
                title: `M${event.magnitude.toFixed(1)} earthquake — ${event.place}`,
                url: event.url,
                domain: 'earthquake.usgs.gov',
                publisher: 'USGS Earthquake Hazards Program',
                source: 'usgs_earthquakes',
                snippet: `${event.place}; ${Math.round(event.distanceKm)} km from ${placeLabel}; ${formatEventTime(event.timeMs, timeZone)}.`,
                qualitySignals: ['official_api', 'structured_vertical', 'free_public_api'],
                trusted: true
            });
        }
    }

    let response;
    if (!events.length) {
        response = `No — USGS recorded no ${magnitudeLabel} earthquake within ${radiusKm} km of ${placeLabel} ${window.label}. [1]\n\nSmaller tremors can be missed by the catalogue, so this does not rule out a very small local shake.`;
    } else {
        const lines = events.slice(0, 5).map((event, index) => {
            const depth = event.depthKm === null ? '' : `, ${event.depthKm.toFixed(1)} km deep`;
            return `- **M${event.magnitude.toFixed(1)}** — ${event.place}, about ${Math.round(event.distanceKm)} km from ${placeLabel}, ${formatEventTime(event.timeMs, timeZone)}${depth}. [${Math.min(index + 2, sources.length)}]`;
        });
        response = `Yes — USGS recorded ${events.length} ${magnitudeLabel} earthquake${events.length === 1 ? '' : 's'} within ${radiusKm} km of ${placeLabel} ${window.label}. [1]\n\n${lines.join('\n')}`;
    }
    return {
        action: 'answer',
        response,
        spokenSummary: response.replace(/\s*\[\d+\]/g, '').replace(/\*\*/g, ''),
        sources,
        needsLocation: false,
        target: { label: placeLabel, source: target.source },
        radiusKm,
        minMagnitude,
        eventCount: events.length
    };
}
