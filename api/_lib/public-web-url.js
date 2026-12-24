import net from 'node:net';
import { lookup as dnsLookup } from 'node:dns';
import undici, { Agent } from 'undici';

const ipv6Global = new net.BlockList();
ipv6Global.addSubnet('2000::', 3, 'ipv6');
const ipv6Reserved = new net.BlockList();
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) ipv6Reserved.addSubnet(address, prefix, 'ipv6');

export function isPublicAddress(address) {
    if (net.isIP(address) === 4) {
        const [a, b, c] = address.split('.').map(Number);
        return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
            a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 ||
            a === 192 && (b === 168 || b === 0 && (c === 0 || c === 2)) ||
            a === 100 && b >= 64 && b <= 127 ||
            a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) ||
            a === 203 && b === 0 && c === 113);
    }
    return net.isIP(address) === 6 && ipv6Global.check(address, 'ipv6') && !ipv6Reserved.check(address, 'ipv6');
}

export function isPublicWebUrl(value) {
    try {
        const url = new URL(value);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return false;
        const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
        if (!host || /(?:^|\.)(?:localhost|local|internal|invalid)$/.test(host)) return false;
        return net.isIP(host) ? isPublicAddress(host) : host.includes('.');
    } catch { return false; }
}

// Return the exact vetted DNS answers to the socket, avoiding a second lookup.
export function createPublicLookup(lookup = dnsLookup) {
    return (hostname, options, callback) => {
        lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
            if (error) return callback(error);
            if (!addresses?.length || addresses.some(row => !isPublicAddress(row.address))) {
                return callback(Object.assign(new Error('Private network destinations are blocked.'), { code: 'ERR_PRIVATE_ADDRESS' }));
            }
            const family = Number(options?.family) || 0;
            const usable = addresses.filter(row => !family || row.family === family);
            if (!usable.length) return callback(Object.assign(new Error('No public address for this address family.'), { code: 'ENOTFOUND' }));
            if (options?.all) callback(null, usable);
            else callback(null, usable[0].address, usable[0].family);
        });
    };
}

/**
 * Pair a DNS-pinning undici Agent with a fetch implementation that can
 * actually dispatch through it. The undici package Agent is not guaranteed
 * dispatch-compatible with Node's built-in fetch (different undici majors),
 * and passing an incompatible dispatcher makes every request fail with
 * "agent.dispatch is not a function". Prefer undici's own fetch; if that is
 * unavailable, fall back to plain global fetch without a dispatcher rather
 * than failing the request outright.
 */
const nativeFetch = globalThis.fetch;

export function resolvePublicFetch(fetchFn, timeoutMs) {
    // A caller-supplied fetch (including a test double installed as
    // globalThis.fetch after this module loaded) must be used as-is: swapping
    // in undici.fetch would silently bypass it.
    const dispatcher = new Agent({ connect: { lookup: createPublicLookup() }, headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
    if (fetchFn && fetchFn !== nativeFetch) return { fetchFn, dispatcher };
    if (typeof undici?.fetch === 'function' && typeof dispatcher.dispatch === 'function') {
        return { fetchFn: undici.fetch, dispatcher };
    }
    try { dispatcher.destroy()?.catch?.(() => {}); } catch { /* ignored */ }
    return { fetchFn: globalThis.fetch, dispatcher: null };
}

// Fixed-endpoint APIs and MCP share the same DNS policy as page retrieval.
// Buffer inside the deadline so a slow body cannot outlive the caller's budget.
export async function fetchPublicResource(url, init = {}, options = {}) {
    if (!isPublicWebUrl(url) || new URL(url).protocol !== 'https:') throw new Error('Public HTTPS endpoint required.');
    const timeoutMs = Math.max(1, Math.min(15000, options.timeoutMs || 6000));
    const maxBytes = Math.max(1, Math.min(2_000_000, options.maxBytes || 256000));
    const controller = new AbortController();
    const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
    const { fetchFn, dispatcher } = resolvePublicFetch(options.fetchFn || globalThis.fetch, timeoutMs);
    let abortListener;
    const aborted = new Promise((_, reject) => {
        abortListener = () => reject(signal.reason || new DOMException('Request aborted.', 'AbortError'));
        signal.addEventListener('abort', abortListener, { once: true });
    });
    const timer = setTimeout(() => controller.abort(new DOMException('Integration deadline exceeded.', 'TimeoutError')), timeoutMs);
    let reader;
    try {
        signal.throwIfAborted();
        const headers = new Headers(init.headers);
        for (const key of ['authorization', 'cookie', 'proxy-authorization', 'host']) headers.delete(key);
        const method = String(init.method || 'GET').toUpperCase();
        if (!['GET', 'POST'].includes(method)) throw new Error('Integration method blocked.');
        const response = await Promise.race([fetchFn(url, { ...init, method, headers: Object.fromEntries(headers), signal, redirect: 'error', ...(dispatcher ? { dispatcher } : {}) }), aborted]);
        if (response.status >= 300 && response.status < 400) throw new Error('Integration redirects are blocked.');
        const declared = Number(response.headers.get('content-length'));
        if (declared > maxBytes) throw new Error('Integration response exceeds byte limit.');
        reader = response.body?.getReader();
        const stopReading = options.createBodyObserver?.(response.headers);
        const chunks = []; let size = 0;
        while (reader) {
            const { done, value } = await Promise.race([reader.read(), aborted]);
            if (done) break;
            size += value.byteLength;
            if (size > maxBytes) throw new Error('Integration response exceeds byte limit.');
            chunks.push(value);
            if (stopReading?.(value)) break;
        }
        signal.throwIfAborted();
        const cleanHeaders = new Headers(response.headers);
        cleanHeaders.delete('content-encoding'); cleanHeaders.delete('content-length');
        return new Response([204, 205, 304].includes(response.status) ? null : Buffer.concat(chunks), { status: response.status, headers: cleanHeaders });
    } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', abortListener);
        // Do not await cancellation: an uncooperative mock/peer must not extend the deadline.
        reader?.cancel().catch(() => {});
        if (dispatcher) await dispatcher.destroy();
    }
}

export async function fetchPublicPage(url, init = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('Page deadline exceeded.', 'TimeoutError')), Math.min(10000, init.timeoutMs || 10000));
    const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
    const { fetchFn: pageFetch, dispatcher } = resolvePublicFetch(globalThis.fetch, 10000);
    let target = url;
    try {
        const headers = new Headers(init.headers);
        for (const key of ['authorization', 'cookie', 'proxy-authorization', 'host']) headers.delete(key);
        for (let hop = 0; hop < 5; hop++) {
            if (!isPublicWebUrl(target)) return null;
            signal.throwIfAborted();
            const response = await pageFetch(target, { method: 'GET', headers, signal, ...(dispatcher ? { dispatcher } : {}), redirect: 'manual' });
            if (response.status >= 300 && response.status < 400) {
                const location = response.headers.get('location');
                await response.body?.cancel();
                if (!location) return null;
                target = new URL(location, target).toString();
                continue;
            }
            const type = response.headers.get('content-type') || '';
            if (type && !/^(?:text\/|application\/(?:xhtml\+xml|xml|json))/i.test(type)) { await response.body?.cancel(); return null; }
            const limit = Math.min(2_000_000, init.maxBytes || 2_000_000);
            const chunks = []; let size = 0; let truncated = false;
            const reader = response.body?.getReader();
            try {
                while (reader) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    const available = limit - size;
                    const chunk = value.subarray(0, available);
                    chunks.push(chunk); size += chunk.byteLength;
                    if (value.byteLength > available || size >= limit) {
                        truncated = true; await reader.cancel(); break;
                    }
                }
            } finally { reader?.releaseLock(); }
            signal.throwIfAborted();
            const cleanHeaders = new Headers(response.headers);
            cleanHeaders.delete('content-encoding'); cleanHeaders.delete('content-length');
            return { response: new Response(response.status === 204 || response.status === 304 ? null : Buffer.concat(chunks), { status: response.status, headers: cleanHeaders }), url: target, truncated };
        }
        return null;
    } finally {
        clearTimeout(timer);
        if (dispatcher) await dispatcher.destroy();
    }
}
