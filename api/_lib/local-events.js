import { geocodeArea } from './places.js';
import { normalizeUserLocation } from './user-location.js';
import { fetchPublicResource } from './public-web-url.js';
import { REALTIME_DOMAINS, planRealtimeRequest, isEntityOnlyRealtimeDomain } from './realtime-engine.js';
import { publishedDocumentTime } from './hybrid-reranker.js';

const USGS_QUERY_URL = 'https://earthquake.usgs.gov/fdsnws/event/1/query';
const DAY_MS = 86_400_000;

function validCoords(value) {
    const latitude = Number(value?.latitude ?? value?.lat);
    const longitude = Number(value?.longitude ?? value?.lon ?? value?.lng);
    if (!Number.isFinite(latitude) || Math.abs(latitude) > 90
        || !Number.isFinite(longitude) || Math.abs(longitude) > 180) return null;
    return { latitude, longitude };
}

const SEMANTIC_ROUTE_SOURCES = new Set(['llm_router', 'local_event_resume', 'local_current_resume']);
export const DIRECT_LOCAL_CURRENT_DOMAINS = Object.freeze(['earthquake', 'weather', 'air_quality']);

// The router's structured local-current decision, or the equivalent
// earthquake decision carried by the integration category on routes
// minted before localCurrentRequest existed (resume markers). Meaning
// comes only from those structured fields, never from user wording.
export function localCurrentRequestOf(route) {
    if (!SEMANTIC_ROUTE_SOURCES.has(route?.source)) return null;
    const request = route.localCurrentRequest;
    if (request?.isLocalCurrentRequest === true && request.domain) return request;
    const categories = Array.isArray(route.integration?.categories) ? route.integration.categories : [];
    if (categories.includes('earthquakes') || route.integration?.providerHint === 'usgs-earthquakes') {
        return {
            isLocalCurrentRequest: true,
            confidence: 1,
            domain: 'earthquake',
            subject: 'earthquake',
            place: String(route.slots?.location || '').trim(),
            userArea: route.locationDependent === true,
            timeScope: 'today'
        };
    }
    return null;
}

export function isSemanticLocalCurrentRoute(route) {
    return Boolean(localCurrentRequestOf(route));
}

export function isSemanticEarthquakeRoute(route) {
    return localCurrentRequestOf(route)?.domain === 'earthquake';
}

export function roundCoord3(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.round(number * 1000) / 1000 : null;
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

async function resolveTarget({ route, request = null, userLocation, geographicPreference, fetchFn, signal }) {
    const device = normalizeUserLocation(userLocation);
    const deviceCoords = validCoords(device);
    const userArea = request ? request.userArea === true : route.locationDependent === true;
    const named = String(request?.place || route.slots?.location || '').trim();
    if (deviceCoords && userArea) {
        return { ...deviceCoords, label: device.label || device.city || 'your location', source: 'device' };
    }
    if (named) {
        const geocoded = await geocodeArea(named, { fetchFn, signal }).catch(() => null);
        const coords = validCoords(geocoded);
        if (coords) return { ...coords, label: geocoded.label || named, source: 'named_place' };
        // Label-only target: search can still scope subject+place+time
        // to the named place; direct coordinate APIs cannot run and
        // their handlers say so instead of searching worldwide.
        return { label: named, source: 'named_place_unresolved' };
    }
    // No device fallback for a request that is not anchored to the
    // user area: an entity-only score/price/hours check must not be
    // silently scoped to wherever the user happens to be.
    if (device?.label && userArea) {
        return { label: device.label, source: 'device_label' };
    }
    const saved = String(geographicPreference || '').trim();
    if (saved && userArea) {
        const geocoded = await geocodeArea(saved, { fetchFn, signal }).catch(() => null);
        const coords = validCoords(geocoded);
        if (coords) return { ...coords, label: geocoded.label || saved, source: 'saved_location' };
        return { label: saved, source: 'saved_location' };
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
    const request = localCurrentRequestOf(route);
    const target = await resolveTarget({ route, request, userLocation, geographicPreference, fetchFn, signal });
    if (!target || !validCoords(target)) {
        if (request?.userArea !== true && route.locationDependent !== true) return null;
        if (target && !validCoords(target) && request?.place) return null;
        const response = 'I need your location to check earthquakes near you. Tap “Use my location”, or name a city or area.';
        return { action: 'needs_location', response, spokenSummary: response, sources: [], needsLocation: true, localCurrentRequest: request };
    }

    const window = earthquakeWindow(query, route, { nowMs, timeZone });
    const { radiusKm, minMagnitude } = earthquakeArguments(query, route);
    const url = new URL(USGS_QUERY_URL);
    url.searchParams.set('format', 'geojson');
    url.searchParams.set('latitude', String(roundCoord3(target.latitude)));
    url.searchParams.set('longitude', String(roundCoord3(target.longitude)));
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

// ---------------------------------------------------------------------
// General local-current framework. Structured domains (earthquake,
// weather, air quality) answer directly from free authoritative APIs.
// Every other domain is search-backed, but only after the place is
// resolved: queries are scoped subject + place + time, never a literal
// relative placeholder searched worldwide, and a user-area request
// with no resolvable location gates on location instead of searching.
// ---------------------------------------------------------------------

const RELATIVE_PLACE_RE = /\b(?:near|around|close to)\s+(?:me|here|my\s+(?:location|area|city))\b|\bmy\s+(?:location|area|city)\b|\bnearby\b/gi;

export function localCurrentTimeLabel(request, route, { nowMs = Date.now(), timeZone = 'UTC' } = {}) {
    let dateLabel = '';
    try {
        dateLabel = new Intl.DateTimeFormat('en-GB', {
            timeZone, day: 'numeric', month: 'short', year: 'numeric'
        }).format(new Date(nowMs));
    } catch {
        dateLabel = new Date(nowMs).toISOString().slice(0, 10);
    }
    const window = route?.temporalWindow || 'day';
    if (window === 'week') return `last 7 days ${dateLabel}`;
    if (window === 'month') return `last 30 days ${dateLabel}`;
    if (request?.timeScope === 'scheduled') return `upcoming ${dateLabel}`;
    if (request?.timeScope === 'recent') return `latest ${dateLabel}`;
    return `today ${dateLabel}`;
}

export function buildLocalCurrentSearchQueries(request, placeLabel, { route = null, nowMs = Date.now(), timeZone = 'UTC' } = {}) {
    const subject = String(request?.subject || request?.domain || '')
        .replace(RELATIVE_PLACE_RE, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const place = String(placeLabel || request?.place || '').trim();
    if (!subject || (!place && !isEntityOnlyRealtimeDomain(request?.domain))) return [];
    const time = localCurrentTimeLabel(request, route, { nowMs, timeZone });
    const queries = place ? [
        `${subject} ${place} ${time}`,
        `${subject} in ${place} ${time.split(' ').slice(-3).join(' ')}`
    ] : [
        `${subject} ${time}`,
        `${subject} ${time.split(' ').slice(-3).join(' ')}`
    ];
    for (const suffix of REALTIME_DOMAINS[request?.domain]?.querySuffixes || []) {
        queries.push(place ? `${subject} ${place} ${suffix} ${time}` : `${subject} ${suffix} ${time}`);
    }
    return [...new Set(queries.map(q => q.replace(/\s+/g, ' ').trim()).filter(q => q && !new RegExp(RELATIVE_PLACE_RE.source, 'i').test(q)))].slice(0, 3);
}

const WEATHER_CODES = new Map([
    [0, 'clear sky'], [1, 'mainly clear'], [2, 'partly cloudy'], [3, 'overcast'],
    [45, 'fog'], [48, 'depositing rime fog'], [51, 'light drizzle'], [53, 'drizzle'],
    [55, 'dense drizzle'], [56, 'freezing drizzle'], [57, 'freezing drizzle'],
    [61, 'light rain'], [63, 'rain'], [65, 'heavy rain'], [66, 'freezing rain'],
    [67, 'freezing rain'], [71, 'light snow'], [73, 'snow'], [75, 'heavy snow'],
    [77, 'snow grains'], [80, 'light rain showers'], [81, 'rain showers'],
    [82, 'violent rain showers'], [85, 'snow showers'], [86, 'snow showers'],
    [95, 'thunderstorm'], [96, 'thunderstorm with hail'], [99, 'thunderstorm with hail']
]);

function finiteOrNull(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

async function fetchDirectJson(url, { fetchFn, signal }) {
    try {
        const response = await fetchPublicResource(url.toString(), {
            signal,
            headers: { Accept: 'application/json', 'User-Agent': 'JARVIS/1.0 (+https://jarvisjr.vercel.app)' }
        }, { timeoutMs: 6000, maxBytes: 512000, fetchFn });
        if (!response.ok) return null;
        return await response.json().catch(() => null);
    } catch {
        return null;
    }
}

function directSource({ title, url, domain, publisher, source, snippet }) {
    return {
        id: 1, title, url, domain, publisher, source, snippet,
        qualitySignals: ['official_api', 'structured_vertical', 'free_public_api'],
        trusted: true
    };
}

async function resolveWeatherTurn({ request: _request, target, timeZone, fetchFn, signal }) {
    const url = new URL('https://api.open-meteo.com/v1/forecast');
    url.searchParams.set('latitude', String(roundCoord3(target.latitude)));
    url.searchParams.set('longitude', String(roundCoord3(target.longitude)));
    url.searchParams.set('current', 'temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,weather_code,wind_speed_10m,wind_direction_10m');
    url.searchParams.set('daily', 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max');
    url.searchParams.set('forecast_days', '3');
    url.searchParams.set('timezone', timeZone || 'auto');
    const data = await fetchDirectJson(url, { fetchFn, signal });
    const current = data?.current;
    const temperature = finiteOrNull(current?.temperature_2m);
    if (!current || temperature === null) return null;
    const placeLabel = target.label || 'your location';
    const condition = WEATHER_CODES.get(Number(current.weather_code)) || 'current conditions';
    const feels = finiteOrNull(current.apparent_temperature);
    const humidity = finiteOrNull(current.relative_humidity_2m);
    const wind = finiteOrNull(current.wind_speed_10m);
    const precipitation = finiteOrNull(current.precipitation);
    const daily = data?.daily || {};
    const high = finiteOrNull(Array.isArray(daily.temperature_2m_max) ? daily.temperature_2m_max[0] : null);
    const low = finiteOrNull(Array.isArray(daily.temperature_2m_min) ? daily.temperature_2m_min[0] : null);
    const rainChance = finiteOrNull(Array.isArray(daily.precipitation_probability_max) ? daily.precipitation_probability_max[0] : null);
    const parts = [
        `It is ${temperature.toFixed(1)}°C and ${condition} in ${placeLabel} right now. [1]`,
        feels !== null ? `Feels like ${feels.toFixed(1)}°C.` : '',
        humidity !== null ? `Humidity ${Math.round(humidity)}%.` : '',
        wind !== null ? `Wind ${wind.toFixed(0)} km/h.` : '',
        precipitation !== null && precipitation > 0 ? `Precipitation ${precipitation.toFixed(1)} mm in the last hour.` : '',
        high !== null && low !== null ? `Today: ${low.toFixed(0)}–${high.toFixed(0)}°C${rainChance !== null ? `, up to ${Math.round(rainChance)}% chance of precipitation` : ''}.` : ''
    ].filter(Boolean);
    const response = parts.join(' ');
    return {
        action: 'answer',
        domain: 'weather',
        response,
        spokenSummary: response.replace(/\s*\[\d+\]/g, ''),
        sources: [directSource({
            title: `Open-Meteo current weather — ${placeLabel}`,
            url: url.toString(),
            domain: 'api.open-meteo.com',
            publisher: 'Open-Meteo',
            source: 'open_meteo_weather',
            snippet: `${placeLabel}: ${temperature.toFixed(1)}°C, ${condition}${feels !== null ? `, feels like ${feels.toFixed(1)}°C` : ''}.`
        })],
        needsLocation: false,
        target: { label: placeLabel, source: target.source }
    };
}

export function usAqiBand(aqi) {
    const value = Number(aqi);
    if (!Number.isFinite(value)) return '';
    if (value <= 50) return 'good';
    if (value <= 100) return 'moderate';
    if (value <= 150) return 'unhealthy for sensitive groups';
    if (value <= 200) return 'unhealthy';
    if (value <= 300) return 'very unhealthy';
    return 'hazardous';
}

async function resolveAirQualityTurn({ request: _request, target, timeZone, fetchFn, signal }) {
    const url = new URL('https://air-quality-api.open-meteo.com/v1/air-quality');
    url.searchParams.set('latitude', String(roundCoord3(target.latitude)));
    url.searchParams.set('longitude', String(roundCoord3(target.longitude)));
    url.searchParams.set('current', 'us_aqi,european_aqi,pm2_5,pm10,carbon_monoxide,nitrogen_dioxide,ozone');
    url.searchParams.set('timezone', timeZone || 'auto');
    const data = await fetchDirectJson(url, { fetchFn, signal });
    const current = data?.current;
    const usAqi = finiteOrNull(current?.us_aqi);
    const pm25 = finiteOrNull(current?.pm2_5);
    if (!current || (usAqi === null && pm25 === null)) return null;
    const placeLabel = target.label || 'your location';
    const pm10 = finiteOrNull(current.pm10);
    const european = finiteOrNull(current.european_aqi);
    const parts = [
        usAqi !== null
            ? `Air quality in ${placeLabel} right now is US AQI ${Math.round(usAqi)} (${usAqiBand(usAqi)}). [1]`
            : `Air quality in ${placeLabel} right now: [1]`,
        pm25 !== null ? `PM2.5 ${pm25.toFixed(1)} µg/m³.` : '',
        pm10 !== null ? `PM10 ${pm10.toFixed(1)} µg/m³.` : '',
        european !== null ? `European AQI ${Math.round(european)}.` : ''
    ].filter(Boolean);
    const response = parts.join(' ');
    return {
        action: 'answer',
        domain: 'air_quality',
        response,
        spokenSummary: response.replace(/\s*\[\d+\]/g, ''),
        sources: [directSource({
            title: `Open-Meteo air quality — ${placeLabel}`,
            url: url.toString(),
            domain: 'air-quality-api.open-meteo.com',
            publisher: 'Open-Meteo',
            source: 'open_meteo_air_quality',
            snippet: `${placeLabel}: ${usAqi !== null ? `US AQI ${Math.round(usAqi)} (${usAqiBand(usAqi)})` : 'air quality'}${pm25 !== null ? `, PM2.5 ${pm25.toFixed(1)} µg/m³` : ''}.`
        })],
        needsLocation: false,
        target: { label: placeLabel, source: target.source }
    };
}

const DOMAIN_LABELS = {
    weather: 'the weather', air_quality: 'air quality', earthquake: 'earthquakes',
    hazard: 'that local hazard', traffic: 'traffic', outage: 'that outage',
    local_news: 'local news', events: 'local events', prices: 'that local price',
    opening_hours: 'those opening hours', sports: 'that live score', finance: 'that live price', transport: 'that transport status', other: 'that local fact'
};

export async function resolveLocalCurrentTurn({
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
    const request = localCurrentRequestOf(route);
    if (!request) return null;
    const intents = Array.isArray(route.intents) ? route.intents.filter(Boolean) : [];
    if (intents.length > 1) return null;
    const label = DOMAIN_LABELS[request.domain] || 'that local fact';
    if (webOff) {
        const response = `Web search is off, so I cannot check ${label} live right now. Turn Web search on and ask again.`;
        return { action: 'answer', domain: request.domain, response, spokenSummary: response, sources: [], needsLocation: false, localCurrentRequest: request };
    }
    if (request.domain === 'earthquake') {
        const result = await resolveEarthquakeTurn({ query, route, userLocation, geographicPreference, timeZone, webOff, fetchFn, signal, nowMs });
        return result ? { ...result, domain: 'earthquake', localCurrentRequest: request } : null;
    }
    const target = await resolveTarget({ route, request, userLocation, geographicPreference, fetchFn, signal });
    if (!target?.label && isEntityOnlyRealtimeDomain(request.domain) && request.userArea !== true) {
        const searchQueries = buildLocalCurrentSearchQueries(request, '', { route, nowMs, timeZone });
        if (!searchQueries.length) return null;
        return {
            action: 'search', domain: request.domain, localCurrentRequest: request,
            placeLabel: '', target: null, searchQueries,
            realtimePlan: planRealtimeRequest(route, { placeLabel: '', hasCoords: false }),
            standaloneQuery: searchQueries[0], needsLocation: false
        };
    }
    if (!target?.label) {
        if (request.userArea !== true) return null;
        const response = `I need your location to check ${label} near you. Tap “Use my location”, or name a city or area.`;
        return { action: 'needs_location', domain: request.domain, response, spokenSummary: response, sources: [], needsLocation: true, localCurrentRequest: request };
    }
    if (DIRECT_LOCAL_CURRENT_DOMAINS.includes(request.domain)) {
        if (!validCoords(target)) return null;
        const result = request.domain === 'weather'
            ? await resolveWeatherTurn({ request, target, timeZone, fetchFn, signal })
            : await resolveAirQualityTurn({ request, target, timeZone, fetchFn, signal });
        return result ? { ...result, localCurrentRequest: request } : null;
    }
    const searchQueries = buildLocalCurrentSearchQueries(request, target.label, { route, nowMs, timeZone });
    if (!searchQueries.length) return null;
    return {
        action: 'search',
        domain: request.domain,
        localCurrentRequest: request,
        placeLabel: target.label,
        target: { label: target.label, source: target.source },
        searchQueries,
        realtimePlan: planRealtimeRequest(route, { placeLabel: target.label, hasCoords: Boolean(validCoords(target)) }),
        standaloneQuery: searchQueries[0],
        needsLocation: false
    };
}

// Scope gate for synthesis/extractive facts on a local-current turn:
// a fact must be about the resolved place, must not be a worldwide /
// global statistic, and (for time-sensitive domains) must not be old.
const TIME_SENSITIVE_DOMAINS = new Set(Object.entries(REALTIME_DOMAINS).filter(([, c]) => c.maxEvidenceAgeMs <= 4 * DAY_MS).map(([id]) => id));
const WORLDWIDE_RE = /\b(?:worldwide|globally|global|across the world|around the world|every continent)\b/i;

export function localCurrentPlaceTerms(placeLabel) {
    return [...new Set(String(placeLabel || '').toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(term => term.length >= 3))];
}

export function isLocalCurrentFact(fact, scope, source = null, { nowMs = Date.now(), placeInContext = false } = {}) {
    if (!scope) return true;
    const text = `${fact?.value || ''} ${fact?.quote || ''}`;
    const haystack = `${text} ${source?.title || ''}`.toLowerCase();
    const terms = localCurrentPlaceTerms(scope.placeLabel);
    if (scope.placeLabel && !placeInContext && terms.length && !terms.some(term => haystack.includes(term))) return false;
    if (scope.placeLabel && WORLDWIDE_RE.test(text) && !terms.some(term => text.toLowerCase().includes(term))) return false;
    if (TIME_SENSITIVE_DOMAINS.has(scope.domain)) {
        // Age, not calendar year, decides staleness: a 31 Dec fact is
        // still current on 1 Jan, and a January fact is stale by June
        // of the same year. Publication time only; inferred/event
        // dates do not qualify, and undated copy cannot prove a
        // time-sensitive fact unless it is a structured official source.
        const publishedMs = source ? publishedDocumentTime(source, nowMs) : null;
        const domainMaxDays = (REALTIME_DOMAINS[scope.domain]?.maxEvidenceAgeMs || 4 * DAY_MS) / DAY_MS;
        const maxAgeDays = scope.temporalWindow === 'month' ? Math.max(45, domainMaxDays)
            : scope.temporalWindow === 'week' ? Math.max(14, domainMaxDays) : domainMaxDays;
        if (publishedMs) {
            if (publishedMs - nowMs > 15 * 60_000) return false;
            if (nowMs - publishedMs > maxAgeDays * DAY_MS) return false;
        } else if (source && !source.qualitySignals?.includes('official_api')) {
            return false;
        }
    }
    return true;
}
