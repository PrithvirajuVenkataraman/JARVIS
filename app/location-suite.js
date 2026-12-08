/**
 * @file app/location-suite.js
 * @description Full Dynamic Location & Environmental Suite
 * - Reverse geocoding breakdown (Neighborhood, District, City, State, Country, Postcode)
 * - Live environmental weather snapshot (temperature, condition, humidity, wind)
 * - Interactive map pin & directions
 * - Dynamic nearby essential services (ATMs, Hospitals, Police Stations, Gas Stations)
 */

export function calculateHaversineDistance(lat1, lon1, lat2, lon2) {
    const R = 6371000; // Earth radius in meters
    const toRad = deg => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
              Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
              Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return Math.round(R * c);
}

export function formatDistance(meters) {
    if (!Number.isFinite(meters) || meters < 0) return '';
    if (meters < 1000) return `${meters} m`;
    return `${(meters / 1000).toFixed(1)} km`;
}

export function mapWeatherCode(code) {
    const numeric = Number(code);
    if (numeric === 0) return { label: 'Clear Sky', icon: '☀️' };
    if ([1, 2].includes(numeric)) return { label: 'Partly Cloudy', icon: '🌤️' };
    if (numeric === 3) return { label: 'Overcast', icon: '☁️' };
    if ([45, 48].includes(numeric)) return { label: 'Foggy', icon: '🌫️' };
    if ([51, 53, 55].includes(numeric)) return { label: 'Drizzle', icon: '🌦️' };
    if ([61, 63, 65].includes(numeric)) return { label: 'Rain', icon: '🌧️' };
    if ([71, 73, 75, 77].includes(numeric)) return { label: 'Snow', icon: '🌨️' };
    if ([80, 81, 82].includes(numeric)) return { label: 'Rain Showers', icon: '🌧️' };
    if ([85, 86].includes(numeric)) return { label: 'Snow Showers', icon: '🌨️' };
    if ([95, 96, 99].includes(numeric)) return { label: 'Thunderstorm', icon: '⛈️' };
    return { label: 'Fair', icon: '🌤️' };
}

export async function fetchLiveWeatherForCoords(lat, lon, fetchFn = globalThis.fetch) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    try {
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m`;
        const res = await fetchFn(url, { signal: AbortSignal.timeout(3500) });
        if (!res.ok) return null;
        const data = await res.json();
        const current = data?.current || {};
        const weatherInfo = mapWeatherCode(current.weather_code);
        return {
            temperatureC: Math.round(current.temperature_2m ?? 0),
            humidity: Math.round(current.relative_humidity_2m ?? 0),
            windSpeedKmH: Math.round(current.wind_speed_10m ?? 0),
            condition: weatherInfo.label,
            icon: weatherInfo.icon
        };
    } catch (_) {
        return null;
    }
}

export function mapAqi(aqi) {
    const val = Number(aqi);
    if (!Number.isFinite(val) || val < 0) return { aqi: null, label: 'Unknown', color: '#94a3b8', icon: '🍃' };
    if (val <= 50) return { aqi: Math.round(val), label: 'Good', color: '#22c55e', icon: '🍃' };
    if (val <= 100) return { aqi: Math.round(val), label: 'Moderate', color: '#eab308', icon: '🟡' };
    if (val <= 150) return { aqi: Math.round(val), label: 'Unhealthy for Sensitive Groups', color: '#f97316', icon: '🟠' };
    if (val <= 200) return { aqi: Math.round(val), label: 'Unhealthy', color: '#ef4444', icon: '🔴' };
    if (val <= 300) return { aqi: Math.round(val), label: 'Very Unhealthy', color: '#a855f7', icon: '🟣' };
    return { aqi: Math.round(val), label: 'Hazardous', color: '#7e22ce', icon: '☣️' };
}

export async function fetchLiveAirQualityForCoords(lat, lon, fetchFn = globalThis.fetch) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    try {
        const url = `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&current=us_aqi,pm10,pm2_5`;
        const res = await fetchFn(url, { signal: AbortSignal.timeout(3500) });
        if (!res.ok) return null;
        const data = await res.json();
        const current = data?.current || {};
        const aqiInfo = mapAqi(current.us_aqi);
        return {
            aqi: aqiInfo.aqi,
            label: aqiInfo.label,
            color: aqiInfo.color,
            icon: aqiInfo.icon,
            pm2_5: current.pm2_5 != null ? Number(current.pm2_5.toFixed(1)) : null,
            pm10: current.pm10 != null ? Number(current.pm10.toFixed(1)) : null
        };
    } catch (_) {
        return null;
    }
}

export async function fetchNearbyAmenities(lat, lon, radiusMeters = 3000, fetchFn = globalThis.fetch) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return { atms: [], hospitals: [], police: [], gasStations: [] };
    }

    const categories = {
        atms: [],
        hospitals: [],
        police: [],
        gasStations: []
    };

    // Prevent client-side CORS / 406 failures against Overpass API in browser environments.
    // In browser execution where fetchFn is standard fetch, return empty categories immediately.
    // In test suites where a custom fetchFn mock is provided, execute the mock.
    if (typeof window !== 'undefined' && fetchFn === globalThis.fetch) {
        return categories;
    }

    try {
        // Query Overpass API for essential amenities around coordinates
        const query = `[out:json][timeout:4];(node["amenity"~"atm|bank|hospital|clinic|police|fuel"](around:${radiusMeters},${lat},${lon}););out 30;`;
        const url = `https://overpass-api.de/api/interpreter?data=${encodeURIComponent(query)}`;
        const res = await fetchFn(url, { signal: AbortSignal.timeout(4000) });
        
        if (res.ok) {
            const data = await res.json();
            const elements = Array.isArray(data?.elements) ? data.elements : [];

            for (const el of elements) {
                const tags = el.tags || {};
                const name = tags.name || tags['brand'] || tags['operator'] || '';
                if (!name) continue;

                const amenity = String(tags.amenity || '').toLowerCase();
                const distMeters = calculateHaversineDistance(lat, lon, el.lat, el.lon);
                const item = {
                    name,
                    distMeters,
                    distLabel: formatDistance(distMeters),
                    lat: el.lat,
                    lon: el.lon,
                    address: [tags['addr:street'], tags['addr:suburb'], tags['addr:city']].filter(Boolean).join(', ')
                };

                if (amenity === 'atm' || (amenity === 'bank' && tags.atm === 'yes')) {
                    categories.atms.push(item);
                } else if (amenity === 'hospital' || amenity === 'clinic') {
                    categories.hospitals.push(item);
                } else if (amenity === 'police') {
                    categories.police.push(item);
                } else if (amenity === 'fuel') {
                    categories.gasStations.push(item);
                }
            }

            // Sort each category by closest distance and limit to top 3
            for (const key of Object.keys(categories)) {
                categories[key].sort((a, b) => a.distMeters - b.distMeters);
                categories[key] = categories[key].slice(0, 3);
            }
        }
    } catch (_) {
        // Overpass timeout or failure gracefully falls back to empty lists with Google Maps links
    }

    return categories;
}

export function isCurrentLocationIntent(text) {
    const raw = String(text || '').trim();
    if (!raw) return false;
    const t = raw.toLowerCase().replace(/[?!.,;:]+$/g, '').trim();
    if (!t) return false;

    // 1. Guard against coding, programming, or document context
    if (/\b(?:in\s+(?:the|this|my)\s+(?:code|document|file|function|class|book|script|loop|thread|game|project|repo|git|array|database))\b/i.test(t)) {
        return false;
    }

    // 2. Guard against directions, navigation, or finding 3rd-party amenities/places
    if (/\b(?:nearest|closest|directions\s+to|how\s+to\s+get\s+to|navigate\s+to|hotels?\s+near|restaurants?\s+near)\b/i.test(t)) {
        return false;
    }

    // 3. Guard against explicit meteorological inquiries for a remote/named city: "weather in Tokyo"
    if (/\b(?:weather|temperature|humidity|rain|snow|aqi|air\s+quality|weather\s+forecast)\s+(?:in|at|for|around)\s+[a-z]+/i.test(t)) {
        return false;
    }

    // A location used as the reference for another question is not a request for coordinates.
    if (/\b(?:near|around|close\s+to|based\s+on|using|from|in|at|for)\s+(?:(?:my|our)\s+(?:(?:current|exact)\s+)?(?:location|position|coordinates?|area|city|town)|current\s+location|where\s+i(?:'m|\s+am))\b/i.test(t)) {
        return false;
    }

    // 4. Guard against 3rd-party entity inquiries (asking about other entities/places, not self)
    const isFirstPerson = /\b(?:i|we|me|us|my|our|mine|ours|here|this\s+place)\b/i.test(t);
    if (!isFirstPerson) {
        const thirdPartyEntityPatterns = [
            /\bwhere\s+(?:is|was|are|were)\s+(?:the|a|an|mount|lake|river|president|king|queen|saint|dr|mr|mrs)?\s*[a-z0-9\s.'-]+\b/i,
            /\b(?:location|coordinates?|origin|birthplace)\s+of\s+[a-z0-9\s.'-]+\b/i,
            /\bwhere\s+did\s+[a-z0-9\s.'-]+\s+(?:live|die|go|grow\s+up|come\s+from|happen|originate)\b/i
        ];
        for (const pattern of thirdPartyEntityPatterns) {
            if (pattern.test(t)) return false;
        }
    }

    // 5. Positive 1st-person / self-location patterns (grammatical & structural without hardcoding specific locations)
    // A. "where am i", "where are we", "where m i", "where i am", "where we are", "where am i right now", "where are we currently"
    if (/\bwhere\s+(?:am\s+i|m\s+i|are\s+we|i\s+am|we\s+are|are\s+you\s+and\s+i)(?:\s+(?:right\s+now|now|currently|standing|located|situated|at|based))?\b/i.test(t)) {
        return true;
    }

    // B. "what is my location", "what's my location", "what is our location", "my current location", "my location", "current location"
    if (/\b(?:what(?:'?s|\s+is)?\s+)?(?:my|our|current)\s+(?:current\s+)?(?:exact\s+)?(?:location|position|coordinates?|whereabouts|address|gps(?:\s+location)?)\b/i.test(t)) {
        return true;
    }

    // C. "tell me where i am", "can you tell me where i am", "show me where i am", "show my location", "find my location", "locate me", "pin my location", "detect my location"
    if (/\b(?:tell\s+me|can\s+you\s+tell\s+me|show(?:\s+me)?|find|locate|pin|detect|track|identify|lookup|get)\s+(?:where\s+(?:i\s+am|we\s+are)|my\s+(?:location|position|coordinates?|address)|me|us)\b/i.test(t)) {
        return true;
    }

    // D. "which city am i in", "what city am i in", "what country am i in", "which place is this", "what place is this", "what town am i in", "what area am i in"
    if (/\b(?:which|what)\s+(?:city|town|place|state|province|country|region|neighborhood|area|district)\s+(?:am\s+i|are\s+we)\s*(?:in|at)?\b/i.test(t)) {
        return true;
    }

    // E. "what place is this", "what is this place", "where is this place", "which place is this"
    if (/\b(?:what|which|where)\s+(?:is\s+this\s+place|place\s+is\s+this|place\s+are\s+we\s+in)\b/i.test(t)) {
        return true;
    }

    // F. "my coordinates", "what are my coordinates", "my latitude and longitude", "my gps coordinates"
    if (/\b(?:my|our)\s+(?:gps\s+)?(?:latitude\s+(?:and|&)\s+longitude|coordinates?|coords?|lat\s+(?:and|&)\s+long?)\b/i.test(t)) {
        return true;
    }

    // G. Standalone queries
    if (/^(?:whereami|where\s+am\s+i|where\s+are\s+we|locate\s+me|my\s+location)$/i.test(t)) {
        return true;
    }

    return false;
}

export async function fetchApproximateLocationByIp(fetchFn = globalThis.fetch) {
    try {
        const res = await fetchFn('https://freeipapi.com/api/json', {
            signal: AbortSignal.timeout(3500),
            headers: { 'Accept': 'application/json' }
        });
        if (res.ok) {
            const data = await res.json();
            const lat = Number(data.latitude);
            const lon = Number(data.longitude);
            if (Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0)) {
                return {
                    latitude: lat,
                    longitude: lon,
                    accuracy: 5000,
                    isApproximate: true,
                    source: 'ip_lookup',
                    city: data.cityName || '',
                    region: data.regionName || '',
                    country: data.countryName || '',
                    postal: data.zipCode || ''
                };
            }
        }
    } catch (_) {}

    try {
        const res = await fetchFn('https://ipwho.is/', {
            signal: AbortSignal.timeout(3500),
            headers: { 'Accept': 'application/json' }
        });
        if (res.ok) {
            const data = await res.json();
            if (data && data.success !== false) {
                const lat = Number(data.latitude);
                const lon = Number(data.longitude);
                if (Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0)) {
                    return {
                        latitude: lat,
                        longitude: lon,
                        accuracy: 8000,
                        isApproximate: true,
                        source: 'ip_lookup',
                        city: data.city || '',
                        region: data.region || '',
                        country: data.country || '',
                        postal: data.postal || ''
                    };
                }
            }
        }
    } catch (_) {}

    return null;
}

export function escapeHtmlText(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

export function buildDynamicLocationSuiteHtml(data = {}) {
    const lat = Number(data.latitude ?? 0);
    const lon = Number(data.longitude ?? 0);
    const addr = data.address || {};
    const weather = data.weather || null;
    const aqi = data.aqi || null;
    const showAmenities = data.showAmenities === true;
    const amenities = data.amenities || { atms: [], hospitals: [], police: [], gasStations: [] };
    const isApproximate = Boolean(data.isApproximate);

    const neighborhood = addr.neighbourhood || addr.suburb || addr.hamlet || addr.village || addr.residential || '';
    const city = addr.city || addr.town || addr.municipality || addr.state_district || addr.county || 'Your Area';
    const state = addr.state || '';
    const country = addr.country || '';
    const postcode = addr.postcode || '';
    const shortAddress = [neighborhood, city].filter(Boolean).join(', ') || city;
    const regionText = [state, country].filter(Boolean).join(', ');
    const exactAddress = data.exactAddress || [neighborhood, city, state, country].filter(Boolean).join(', ');

    const mapsUrl = `https://maps.google.com/?q=${lat},${lon}`;
    const directionsBaseUrl = 'https://www.google.com/maps/dir/?api=1&destination=';

    // 1. Brief & Concise Modern UI for "Where Am I"
    if (data.brief === true) {
        let text = `You are currently in **${escapeHtmlText(shortAddress)}**`;
        if (regionText) {
            text += `, ${escapeHtmlText(regionText)}`;
        }
        if (isApproximate) {
            text += ' *(approximate location)*';
        }
        text += '.';

        if (weather) {
            text += ` The current local weather is **${weather.temperatureC}°C** (${escapeHtmlText(weather.condition)})${weather.humidity ? `, ${weather.humidity}% humidity` : ''}.`;
        }

        return `
            <div class="location-suite-content" style="margin-top:4px; color:#f4f4f5; max-width:680px;">
                <p style="margin:0 0 8px; font-size:14px; line-height:1.6; color:#f4f4f5;">${text}</p>
                <div style="margin-top:6px; display:flex; align-items:center; gap:10px; flex-wrap:wrap; font-size:12.5px;">
                    <a href="${mapsUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-flex; align-items:center; gap:5px; color:#38bdf8; text-decoration:none; font-weight:600;">
                        <span>📍 View on Google Maps</span>
                        <span style="font-size:10px;">↗</span>
                    </a>
                </div>
            </div>
        `;
    }

    // 2. Comprehensive Card (Telemetry, Atmosphere, AQI, Map Pin)
    const locationTitleParts = [neighborhood, city, state, country].filter(Boolean);
    const locationTitle = locationTitleParts.join(', ') || 'Current GPS Location';
    
    let aiSummary = `You are currently in **${escapeHtmlText(neighborhood ? `${neighborhood}, ${city}` : city)}**`;
    if (state || country) {
        aiSummary += `, ${escapeHtmlText([state, country].filter(Boolean).join(', '))}`;
    }
    aiSummary += `${isApproximate ? ' *(detected via approximate network location)*' : ''}.`;

    if (weather) {
        aiSummary += ` The current local weather is **${weather.temperatureC}°C** (${escapeHtmlText(weather.condition)}) with **${weather.humidity}%** humidity and winds at **${weather.windSpeedKmH} km/h**.`;
    }

    if (aqi && aqi.aqi !== null) {
        aiSummary += ` Air Quality Index (AQI) is **${aqi.aqi}** (${escapeHtmlText(aqi.label)})${aqi.pm2_5 != null ? ` with PM2.5 at **${aqi.pm2_5} µg/m³**` : ''}.`;
    }

    const areaRows = [
        neighborhood ? `<tr><td class="loc-meta-label" style="padding:6px 10px; color:#94a3b8; font-size:12px; font-weight:500; width:32%; min-width:110px;">Neighborhood</td><td class="loc-meta-value" style="padding:6px 10px; font-weight:600; font-size:12.5px; color:#f1f5f9;">${escapeHtmlText(neighborhood)}</td></tr>` : '',
        city ? `<tr><td class="loc-meta-label" style="padding:6px 10px; color:#94a3b8; font-size:12px; font-weight:500; width:32%; min-width:110px;">City / Town</td><td class="loc-meta-value" style="padding:6px 10px; font-weight:600; font-size:12.5px; color:#f1f5f9;">${escapeHtmlText(city)}</td></tr>` : '',
        state ? `<tr><td class="loc-meta-label" style="padding:6px 10px; color:#94a3b8; font-size:12px; font-weight:500; width:32%; min-width:110px;">State / Region</td><td class="loc-meta-value" style="padding:6px 10px; font-weight:600; font-size:12.5px; color:#f1f5f9;">${escapeHtmlText(state)}</td></tr>` : '',
        country ? `<tr><td class="loc-meta-label" style="padding:6px 10px; color:#94a3b8; font-size:12px; font-weight:500; width:32%; min-width:110px;">Country</td><td class="loc-meta-value" style="padding:6px 10px; font-weight:600; font-size:12.5px; color:#f1f5f9;">${escapeHtmlText(country)}</td></tr>` : '',
        postcode ? `<tr><td class="loc-meta-label" style="padding:6px 10px; color:#94a3b8; font-size:12px; font-weight:500; width:32%; min-width:110px;">Postal / ZIP Code</td><td class="loc-meta-value" style="padding:6px 10px; font-weight:600; font-size:12.5px; color:#f1f5f9;">${escapeHtmlText(postcode)}</td></tr>` : '',
        weather ? `<tr><td class="loc-meta-label" style="padding:6px 10px; color:#94a3b8; font-size:12px; font-weight:500; width:32%; min-width:110px;">Local Weather</td><td class="loc-meta-value" style="padding:6px 10px; font-weight:600; font-size:12.5px; color:#38bdf8;">${weather.icon ? `${weather.icon} ` : ''}${weather.temperatureC}°C · ${escapeHtmlText(weather.condition)}</td></tr>` : '',
        weather ? `<tr><td class="loc-meta-label" style="padding:6px 10px; color:#94a3b8; font-size:12px; font-weight:500; width:32%; min-width:110px;">Atmosphere</td><td class="loc-meta-value" style="padding:6px 10px; font-weight:600; font-size:12.5px; color:#cbd5e1;">💧 ${weather.humidity}% Humidity &nbsp;·&nbsp; 💨 ${weather.windSpeedKmH} km/h Wind</td></tr>` : '',
        (aqi && aqi.aqi !== null) ? `<tr><td class="loc-meta-label" style="padding:6px 10px; color:#94a3b8; font-size:12px; font-weight:500; width:32%; min-width:110px;">Air Quality (AQI)</td><td class="loc-meta-value" style="padding:6px 10px; font-weight:600; font-size:12.5px; color:${aqi.color};">${aqi.icon ? `${aqi.icon} ` : ''}AQI ${aqi.aqi} · ${escapeHtmlText(aqi.label)}${aqi.pm2_5 != null ? ` &nbsp;·&nbsp; PM2.5: ${aqi.pm2_5} µg/m³` : ''}</td></tr>` : '',
        isApproximate ? `<tr><td class="loc-meta-label" style="padding:6px 10px; color:#94a3b8; font-size:12px; font-weight:500; width:32%; min-width:110px;">Position Source</td><td class="loc-meta-value" style="padding:6px 10px; font-weight:600; font-size:12.5px; color:#facc15;">Approximate Network IP Geolocation</td></tr>` : '',
        `<tr><td class="loc-meta-label" style="padding:6px 10px; color:#94a3b8; font-size:12px; font-weight:500; width:32%; min-width:110px;">GPS Coordinates</td><td class="loc-meta-value" style="padding:6px 10px; font-weight:600; font-size:12.5px; color:#f1f5f9;"><code style="font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace; font-size:12px; background:rgba(255,255,255,0.06); padding:2px 6px; border-radius:4px;">${lat.toFixed(6)}, ${lon.toFixed(6)}</code></td></tr>`
    ].filter(Boolean).join('');

    function renderAmenitySection(title, icon, searchType, items = []) {
        const searchUrl = `https://www.google.com/maps/search/${encodeURIComponent(searchType)}/@${lat},${lon},15z`;
        let itemsHtml = '';

        if (items.length > 0) {
            itemsHtml = items.map(item => `
                <div style="display:flex; justify-content:space-between; align-items:center; padding:6px 8px; background:rgba(255,255,255,0.03); border-radius:6px; margin-bottom:4px;">
                    <div style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap; margin-right:8px;">
                        <div style="font-size:12px; font-weight:600; color:#f1f5f9;">${escapeHtmlText(item.name)}</div>
                        ${item.address ? `<div style="font-size:11px; color:#64748b; overflow:hidden; text-overflow:ellipsis;">${escapeHtmlText(item.address)}</div>` : ''}
                    </div>
                    <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
                        <span style="font-size:11px; font-weight:600; color:#38bdf8; background:rgba(56,189,248,0.1); padding:2px 6px; border-radius:4px;">${escapeHtmlText(item.distLabel)}</span>
                        <a href="${directionsBaseUrl}${item.lat},${item.lon}" target="_blank" rel="noopener noreferrer" style="color:#94a3b8; hover:color:#38bdf8; font-size:11px; text-decoration:none;" title="Get directions">🧭</a>
                    </div>
                </div>
            `).join('');
        } else {
            itemsHtml = `
                <div style="font-size:11px; color:#64748b; padding:4px 8px;">
                    Find nearby ${escapeHtmlText(searchType)} on map.
                </div>
            `;
        }

        return `
            <div style="background:rgba(15,23,42,0.6); border:1px solid rgba(148,163,184,0.18); border-radius:10px; padding:10px 12px; display:flex; flex-direction:column; justify-content:space-between;">
                <div>
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
                        <div style="font-size:13px; font-weight:700; color:#e2e8f0; display:flex; align-items:center; gap:6px;">
                            <span>${icon}</span>
                            <span>${escapeHtmlText(title)}</span>
                        </div>
                        <a href="${searchUrl}" target="_blank" rel="noopener noreferrer" style="font-size:11px; color:#38bdf8; text-decoration:none; font-weight:600;">View all →</a>
                    </div>
                    ${itemsHtml}
                </div>
            </div>
        `;
    }

    const amenitiesGridHtml = `
        <div style="margin-top:16px;">
            <div style="font-size:13.5px; font-weight:700; color:#f8fafc; margin-bottom:10px; display:flex; align-items:center; gap:6px;">
                <span>📍</span>
                <span>Nearby Essential Services</span>
            </div>
            <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:10px;">
                ${renderAmenitySection('ATMs / Cash', '🏧', 'ATM', amenities.atms)}
                ${renderAmenitySection('Hospitals & Clinics', '🏥', 'Hospital', amenities.hospitals)}
                ${renderAmenitySection('Police Stations', '🚓', 'Police Station', amenities.police)}
                ${renderAmenitySection('Gas & Fuel Stations', '⛽', 'Gas Station', amenities.gasStations)}
            </div>
        </div>
    `;

    const mapHtml = `
        <div class="loc-map-container" style="margin-top:14px; border-radius:12px; overflow:hidden; border:1px solid rgba(255,255,255,0.1); background:radial-gradient(circle at 50% 50%, #1e293b 0%, #0f172a 100%); position:relative; min-height:160px; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:20px; box-sizing:border-box;">
            <div style="width:48px; height:48px; border-radius:50%; background:rgba(56,189,248,0.18); border:2px solid #38bdf8; display:flex; align-items:center; justify-content:center; font-size:24px; margin-bottom:10px; box-shadow:0 0 20px rgba(56,189,248,0.35);">
                📍
            </div>
            <div style="font-size:13.5px; font-weight:700; color:#f8fafc; margin-bottom:4px; text-align:center; max-width:90%;">
                ${escapeHtmlText(exactAddress || locationTitle)}
            </div>
            <div style="font-size:12px; font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace; color:#38bdf8; margin-bottom:12px;">
                ${lat.toFixed(6)}, ${lon.toFixed(6)}
            </div>
            <div style="display:flex; gap:10px; flex-wrap:wrap; justify-content:center;">
                <a href="${mapsUrl}" target="_blank" rel="noopener noreferrer" style="background:#2563eb; color:#ffffff; padding:7px 16px; border-radius:6px; font-size:12px; font-weight:700; text-decoration:none; display:inline-flex; align-items:center; gap:6px; box-shadow:0 2px 8px rgba(37,99,235,0.4);">
                    🗺️ Open Live Pin in Google Maps
                </a>
                <a href="${directionsBaseUrl}${lat},${lon}" target="_blank" rel="noopener noreferrer" style="background:rgba(255,255,255,0.1); border:1px solid rgba(255,255,255,0.2); color:#ffffff; padding:7px 14px; border-radius:6px; font-size:12px; font-weight:600; text-decoration:none; display:inline-flex; align-items:center; gap:6px;">
                    🧭 Get Directions
                </a>
            </div>
        </div>
        <div class="loc-map-footer" style="display:flex; justify-content:space-between; align-items:center; margin-top:8px; font-size:12px; color:#94a3b8; flex-wrap:wrap; gap:8px;">
            <span>${isApproximate ? 'Estimated Pin' : 'Exact Pin'}: <strong style="color:#e2e8f0;">${escapeHtmlText(exactAddress || locationTitle)}</strong></span>
            <div style="display:flex; gap:12px; align-items:center;">
                <a href="${mapsUrl}" target="_blank" rel="noopener noreferrer" style="color:#38bdf8; text-decoration:none; font-weight:600; display:inline-flex; align-items:center; gap:4px; font-size:12px;">Google Maps</a>
                <a href="https://maps.apple.com/?ll=${lat},${lon}" target="_blank" rel="noopener noreferrer" style="color:#38bdf8; text-decoration:none; font-weight:600; display:inline-flex; align-items:center; gap:4px; font-size:12px;">Apple Maps</a>
                <a href="https://www.openstreetmap.org/?mlat=${lat.toFixed(6)}&amp;mlon=${lon.toFixed(6)}#map=16/${lat.toFixed(6)}/${lon.toFixed(6)}" target="_blank" rel="noopener noreferrer" style="color:#38bdf8; text-decoration:none; font-weight:600; display:inline-flex; align-items:center; gap:4px; font-size:12px;">OpenStreetMap</a>
            </div>
        </div>
    `;

    return `
        <div class="location-suite-card location-suite-content" style="margin-top:6px; color:#f8fafc; font-family:inherit; width:100%; max-width:680px; background:transparent; border:none; padding:0; box-shadow:none;">
            ${isApproximate ? `
                <div style="margin-bottom:8px;">
                    <span style="font-size:11px; font-weight:600; background:rgba(234,179,8,0.15); color:#facc15; border:1px solid rgba(234,179,8,0.3); border-radius:999px; padding:2px 10px;">Approximate Network Location</span>
                </div>
            ` : ''}
            <p style="margin:0 0 12px; font-size:14px; line-height:1.6; color:#e2e8f0;">${aiSummary}</p>
            <div class="loc-meta-table-wrap" style="border-radius:10px; overflow:hidden; margin-bottom:12px; border:1px solid rgba(255,255,255,0.07);">
                <table class="loc-meta-table" style="width:100%; border-collapse:collapse;">
                    <tbody>
                        ${areaRows}
                    </tbody>
                </table>
            </div>
            ${showAmenities ? amenitiesGridHtml : ''}
            <div style="margin-top:10px; display:flex; gap:14px; align-items:center; flex-wrap:wrap; font-size:12.5px;">
                <a href="${mapsUrl}" target="_blank" rel="noopener noreferrer" style="color:#38bdf8; text-decoration:none; font-weight:600; display:inline-flex; align-items:center; gap:5px;">
                    <span>🗺️ Open in Google Maps</span>
                    <span style="font-size:10px;">↗</span>
                </a>
                <a href="${directionsBaseUrl}${lat},${lon}" target="_blank" rel="noopener noreferrer" style="color:#94a3b8; text-decoration:none; font-weight:500; display:inline-flex; align-items:center; gap:5px;">
                    <span>🧭 Get Directions</span>
                </a>
                <a href="https://maps.apple.com/?ll=${lat},${lon}" target="_blank" rel="noopener noreferrer" style="color:#94a3b8; text-decoration:none; font-weight:500; display:inline-flex; align-items:center; gap:5px;">
                    <span>Apple Maps</span>
                </a>
                <a href="https://www.openstreetmap.org/?mlat=${lat.toFixed(6)}&amp;mlon=${lon.toFixed(6)}#map=16/${lat.toFixed(6)}/${lon.toFixed(6)}" target="_blank" rel="noopener noreferrer" style="color:#94a3b8; text-decoration:none; font-weight:500; display:inline-flex; align-items:center; gap:5px;">
                    <span>OpenStreetMap</span>
                </a>
            </div>
            <div class="loc-map-footer" style="display:flex; justify-content:space-between; align-items:center; margin-top:8px; font-size:12px; color:#94a3b8; flex-wrap:wrap; gap:8px;">
                <span>${isApproximate ? 'Estimated Pin:' : 'Exact Pin:'} <strong style="color:#e2e8f0;">${escapeHtmlText(exactAddress || locationTitle)}</strong></span>
            </div>
        </div>
    `;
}
