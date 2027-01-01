import { APP_CONFIG } from './config.js';

let active = null;
let routingRegion = null;
let regionRequest = null;
const reverseInFlight = new Map(); // concurrent coalescing only; nothing stored for later (realtime policy)
const aborted = () => new DOMException('Location request cancelled', 'AbortError');

export function getDevicePosition(nav = navigator, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) { reject(aborted()); return; }
        if (!nav.geolocation) { reject(new Error('Device location is unavailable in this browser.')); return; }
        let settled = false;
        const finish = (callback, value) => { if (settled) return; settled = true; signal?.removeEventListener('abort', cancel); callback(value); };
        const cancel = () => finish(reject, aborted());
        signal?.addEventListener('abort', cancel, { once: true });
        nav.geolocation.getCurrentPosition(value => finish(resolve, value), error => finish(reject, error), { enableHighAccuracy: true, timeout: 8000, maximumAge: 0 });
    });
}

function readCoordinates(position) {
    const { latitude, longitude } = position?.coords || {};
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) throw new Error('The device returned an invalid location.');
    return { latitude, longitude };
}

async function reverseAddress({ latitude, longitude }, { fetchFn, reverseUrl, signal, regional = false }) {
    if (!reverseUrl || signal?.aborted) return {};
    const key = `${latitude.toFixed(2)},${longitude.toFixed(2)}`;
    if (reverseInFlight.has(key)) return reverseInFlight.get(key);
    const promise = reverseAddressLive({ latitude, longitude }, { fetchFn, reverseUrl, signal, regional })
        .finally(() => { if (reverseInFlight.get(key) === promise) reverseInFlight.delete(key); });
    reverseInFlight.set(key, promise);
    return promise;
}
async function reverseAddressLive({ latitude, longitude }, { fetchFn, reverseUrl, signal, regional = false }) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(cancel, 4000);
    try {
        const url = new URL(reverseUrl);
        url.searchParams.set('lat', regional ? latitude.toFixed(2) : String(latitude));
        url.searchParams.set('lon', regional ? longitude.toFixed(2) : String(longitude));
        url.searchParams.set('format', 'json');
        if (regional) {
            url.searchParams.set('zoom', '5');
            url.searchParams.set('accept-language', 'en');
        }
        const response = await fetchFn(url, { signal: controller.signal });
        return response.ok ? (await response.json()).address || {} : {};
    } catch {
        return {};
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
    }
}

export function getRoutingRegion() { return routingRegion; }
export function waitForRoutingRegion(timeoutMs = 0) {
    if (!regionRequest) return Promise.resolve(routingRegion);
    if (!timeoutMs) return regionRequest.promise;
    let timer;
    return Promise.race([regionRequest.promise, new Promise(resolve => { timer = setTimeout(resolve, timeoutMs, null); })])
        .finally(() => clearTimeout(timer));
}

export function clearRoutingRegion() {
    regionRequest?.controller.abort();
    regionRequest = null;
    if (routingRegion) {
        routingRegion = null;
        globalThis.dispatchEvent?.(new Event('jarvis:routing-region'));
    }
}

export function detectRoutingRegion({ position, nav = navigator, fetchFn = fetch, reverseUrl = APP_CONFIG.externalUrls.nominatimReverse } = {}) {
    if (routingRegion || regionRequest || !reverseUrl) return waitForRoutingRegion();
    const controller = new AbortController();
    const { signal } = controller;
    const promise = (async () => {
        try {
            const coordinates = readCoordinates(position || await getDevicePosition(nav, signal));
            const address = await reverseAddress(coordinates, { fetchFn, reverseUrl, signal, regional: true });
            if (signal.aborted) return null;
            const country = typeof address.country === 'string' ? address.country.trim().slice(0, 80) : '';
            const state = typeof address.state === 'string' ? address.state.trim().slice(0, 80) : '';
            if (country) {
                routingRegion = { country, state };
                globalThis.dispatchEvent?.(new Event('jarvis:routing-region'));
            }
            return routingRegion;
        } catch {
            return null;
        }
    })().finally(() => { if (regionRequest?.controller === controller) regionRequest = null; });
    regionRequest = { controller, promise };
    return promise;
}

export async function resolveDeviceLocation({ nav = navigator, fetchFn = fetch, reverseUrl, signal } = {}) {
    // Realtime policy: geolocate + reverse-geocode fresh on every request.
    const position = await getDevicePosition(nav, signal);
    const { latitude, longitude } = readCoordinates(position);
    const address = await reverseAddress({ latitude, longitude }, { fetchFn, reverseUrl, signal });
    const place = [...new Set([address.neighbourhood || address.suburb || address.village, address.city || address.town || address.municipality, address.state, address.country].filter(Boolean))].join(', ');
    if (signal?.aborted) throw aborted();
    const resolved = { latitude, longitude, place, accuracy: Number(position.coords.accuracy) || null };
    globalThis.__jarvisLastResolvedLocation = {
        latitude,
        longitude,
        label: place,
        place,
        accuracy: resolved.accuracy,
        approximate: false,
        source: 'browser_geolocation',
        updatedAt: Date.now()
    };
    return resolved;
}

export function normalizeResolvedLocation(value) {
    const latitude = Number(value?.latitude), longitude = Number(value?.longitude);
    const place = String(value?.place || value?.label || '').trim();
    if (!place || !Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
    return { latitude, longitude, place, accuracy: Number(value?.accuracy) || null };
}
export function formatLocation(value) {
    return `${value.place || 'Location name unavailable.'}\nLatitude ${value.latitude.toFixed(5)}, Longitude ${value.longitude.toFixed(5)}`;
}
export function cancel() { active?.abort(); active = null; }
export async function request(query = '', { resolvedLocation = null } = {}) {
    cancel(); const controller = new AbortController(); active = controller;
    const sessionId = window.getActiveChatSession?.()?.id;
    window.showThinkingIndicator?.('Getting your location…');
    try {
        // Explicit ask: always reach the browser prompt, even if
        // ambient location is off in Settings or was denied before.
        // Browsers that allow re-prompting ask again; the rest refuse
        // and the retry below carries the settings guidance.
        const supplied = normalizeResolvedLocation(resolvedLocation);
        const value = supplied || await resolveDeviceLocation({ reverseUrl: window.APP_CONFIG?.externalUrls?.nominatimReverse, signal: controller.signal });
        if (!supplied) globalThis.JarvisPermissions?.setPermissionChoice?.('geolocation', true);
        if (active !== controller || (sessionId && window.getActiveChatSession?.()?.id !== sessionId)) return;
        const text = formatLocation(value);
        const host = document.createElement('div'); host.className = 'location-reply';
        for (const line of text.split('\n')) { const paragraph = document.createElement('p'); paragraph.textContent = line; host.append(paragraph); }
        window.addChatMessage?.(host.outerHTML, false, false, { provider: 'device_location', modelUsed: '' });
        // Exact coordinates are shown live only; history/context keep
        // the place name, never the coordinate pair.
        window.saveToHistory?.(query || 'Where am I?', value.place || 'Location shared');
        // Converse asked out loud, so answer out loud (place name
        // only, never coordinates). speakConverseReply no-ops when
        // Converse is not active.
        globalThis.speakConverseReply?.(value.place
            ? `You are in ${value.place}.`
            : 'I found your device location, but I could not name the place.');
    } catch (error) {
        if (controller.signal.aborted || active !== controller) return;
        const text = error?.permissionDenied
            ? error.message
            : error?.code === 1
                ? 'Location is blocked for this site. Tap the site-settings (lock) icon in your browser address bar, allow Location, then retry.'
                : 'Device location is unavailable. Please retry.';
        const host = document.createElement('div'); host.className = 'location-reply'; host.textContent = text;
        const retry = document.createElement('button'); retry.type = 'button'; retry.dataset.locationRetry = ''; retry.textContent = 'Retry location'; host.append(document.createElement('br'), retry);
        window.addChatMessage?.(host.outerHTML, false, false, { provider: 'device_location', modelUsed: '' });
        globalThis.speakConverseReply?.(text);
    } finally { if (active === controller) { active = null; window.hideThinkingIndicator?.(); } }
}
export async function searchLocationSuggestions(query, {
    fetchFn = fetch,
    openMeteoUrl = APP_CONFIG.externalUrls.openMeteoGeocoding,
    nominatimUrl = APP_CONFIG.externalUrls.nominatimSearch,
    signal,
    limit = 6
} = {}) {
    const clean = String(query || '').trim().slice(0, 80);
    if (clean.length < 2 || signal?.aborted) return [];
    const maxItems = Math.max(1, Math.min(8, Number(limit) || 6));
    const seen = new Set();
    const out = [];
    const pushItem = (label, detailParts = []) => {
        const primary = String(label || '').trim();
        if (!primary) return;
        const details = [...new Set(detailParts.map(p => String(p || '').trim()).filter(p => p && p.toLowerCase() !== primary.toLowerCase()))];
        const value = [primary, ...details].join(', ').slice(0, 80);
        const key = value.toLowerCase();
        if (!value || seen.has(key) || out.length >= maxItems) return;
        seen.add(key);
        out.push({ label: primary, detail: details.join(', '), value });
    };
    const fetchJsonWithTimeout = async url => {
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        signal?.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(onAbort, 3500);
        try {
            const res = await fetchFn(url, { signal: controller.signal });
            return res.ok ? await res.json() : null;
        } catch {
            return null;
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
        }
    };
    if (openMeteoUrl && !signal?.aborted) {
        try {
            const url = new URL(openMeteoUrl);
            url.searchParams.set('name', clean);
            url.searchParams.set('count', String(Math.min(10, maxItems + 2)));
            url.searchParams.set('language', 'en');
            url.searchParams.set('format', 'json');
            const data = await fetchJsonWithTimeout(url.toString());
            if (Array.isArray(data?.results)) {
                for (const item of data.results) {
                    pushItem(item?.name, [item?.admin1, item?.country]);
                }
            }
        } catch { /* fall through to Nominatim */ }
    }
    if (!out.length && nominatimUrl && !signal?.aborted) {
        try {
            const url = new URL(nominatimUrl);
            url.searchParams.set('q', clean);
            url.searchParams.set('format', 'jsonv2');
            url.searchParams.set('addressdetails', '1');
            url.searchParams.set('accept-language', 'en');
            url.searchParams.set('limit', String(maxItems));
            const data = await fetchJsonWithTimeout(url.toString());
            if (Array.isArray(data)) {
                for (const item of data) {
                    const addr = item?.address || {};
                    const primary = item?.name || addr.city || addr.town || addr.village || addr.state || addr.country || '';
                    pushItem(primary, [addr.state || addr.county, addr.country]);
                }
            }
        } catch { /* return empty */ }
    }
    return out;
}

export function install() {
    window.addEventListener('pagehide', cancel);
    document.addEventListener('click', event => { if (event.target.closest?.('[data-location-retry]')) void request(); });
}
