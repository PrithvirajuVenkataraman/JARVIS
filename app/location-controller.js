import { APP_CONFIG } from './config.js';

let active = null;
let routingRegion = null;
let regionRequest = null;
const aborted = () => new DOMException('Location request cancelled', 'AbortError');

export function getDevicePosition(nav = navigator, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) { reject(aborted()); return; }
        if (!nav.geolocation) { reject(new Error('Device location is unavailable in this browser.')); return; }
        let settled = false;
        const finish = (callback, value) => { if (settled) return; settled = true; signal?.removeEventListener('abort', cancel); callback(value); };
        const cancel = () => finish(reject, aborted());
        signal?.addEventListener('abort', cancel, { once: true });
        nav.geolocation.getCurrentPosition(value => finish(resolve, value), error => finish(reject, error), { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 });
    });
}

function readCoordinates(position) {
    const { latitude, longitude } = position?.coords || {};
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) throw new Error('The device returned an invalid location.');
    return { latitude, longitude };
}

async function reverseAddress({ latitude, longitude }, { fetchFn, reverseUrl, signal, regional = false }) {
    if (!reverseUrl || signal?.aborted) return {};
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

export function formatLocation(value) {
    return `${value.place || 'Location name unavailable.'}\nLatitude ${value.latitude.toFixed(5)}, Longitude ${value.longitude.toFixed(5)}`;
}
export function cancel() { active?.abort(); active = null; }
export async function request(query = '') {
    cancel(); const controller = new AbortController(); active = controller;
    const sessionId = window.getActiveChatSession?.()?.id;
    window.showThinkingIndicator?.('Getting your location…');
    try {
        const perm = await globalThis.JarvisPermissions?.getEffectivePermission?.('geolocation').catch(() => null);
        if (perm && !perm.allowed && perm.state === 'disabled_by_user') {
            const err = new Error('Location access is off. Enable Location in Settings > Permissions or your browser settings and retry.');
            err.code = 1;
            err.permissionDenied = true;
            throw err;
        }
        const value = await resolveDeviceLocation({ reverseUrl: window.APP_CONFIG?.externalUrls?.nominatimReverse, signal: controller.signal });
        if (active !== controller || (sessionId && window.getActiveChatSession?.()?.id !== sessionId)) return;
        const text = formatLocation(value);
        const host = document.createElement('div'); host.className = 'location-reply';
        for (const line of text.split('\n')) { const paragraph = document.createElement('p'); paragraph.textContent = line; host.append(paragraph); }
        window.addChatMessage?.(host.outerHTML, false, false);
        window.saveToHistory?.(query || 'Where am I?', text);
    } catch (error) {
        if (controller.signal.aborted || active !== controller) return;
        const text = error?.permissionDenied
            ? error.message
            : error?.code === 1
                ? 'Location access is blocked. Enable it in your browser settings and retry.'
                : 'Device location is unavailable. Please retry.';
        const host = document.createElement('div'); host.className = 'location-reply'; host.textContent = text;
        const retry = document.createElement('button'); retry.type = 'button'; retry.dataset.locationRetry = ''; retry.textContent = 'Retry location'; host.append(document.createElement('br'), retry);
        window.addChatMessage?.(host.outerHTML, false, false);
    } finally { if (active === controller) { active = null; window.hideThinkingIndicator?.(); } }
}
export function install() {
    window.addEventListener('pagehide', cancel);
    document.addEventListener('click', event => { if (event.target.closest?.('[data-location-retry]')) void request(); });
}
