/**
 * Favicon proxy endpoint.
 * Fetches favicons from Google's S2 service for a validated public domain.
 * If unavailable, gracefully returns an SVG monogram with 200 OK
 * so the browser never logs 404 errors in the console.
 *
 * Security: same opt-in access gate + rate limit as every other API route
 * (cookie presentation allowed because <img src> cannot attach headers),
 * strict public-hostname validation (no private/loopback/link-local IPs,
 * no localhost/internal names, no credentials/ports), and an SSRF-safe
 * upstream fetch: HTTPS only, every redirect hop re-validated as a public
 * URL, DNS answers pinned to public addresses, timeout + size cap, and an
 * image content-type allowlist.
 */
import { applyApiSecurity } from './security.js';
import { isPublicWebUrl, resolvePublicFetch } from './public-web-url.js';

const faviconCache = new Map();
const MAX_CACHE = 500;
const UPSTREAM_TIMEOUT_MS = 1500;
const MAX_FAVICON_BYTES = 64 * 1024;
const MAX_REDIRECTS = 3;
const IMAGE_CONTENT_TYPES = new Set([
    'image/png', 'image/jpeg', 'image/gif', 'image/webp',
    'image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon', 'image/avif'
]);

function generateMonogramSvg(domain = '') {
    const cleanDomain = String(domain || '').replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('/')[0].split(':')[0];
    const letter = ((cleanDomain.match(/[a-z0-9]/i)?.[0]) || 'S').toUpperCase();
    let hash = 0;
    for (let i = 0; i < cleanDomain.length; i++) {
        hash = (hash << 5) - hash + cleanDomain.charCodeAt(i);
        hash |= 0;
    }
    const hue = Math.abs(hash) % 360;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="hsl(${hue}, 60%, 38%)"/><text x="50%" y="54%" font-family="system-ui, -apple-system, sans-serif" font-size="18" font-weight="700" fill="#ffffff" dominant-baseline="central" text-anchor="middle">${letter}</text></svg>`;
}

/**
 * Validate a caller-supplied favicon domain. Returns the normalised public
 * hostname, '' for an empty value (caller serves a generic monogram), or
 * null when the value is not a public hostname (private IP, localhost,
 * credentials, port, path tricks, non-hostname characters, ...).
 */
export function validateFaviconDomain(rawDomain) {
    let domain = String(rawDomain || '').trim().toLowerCase();
    if (!domain) return '';
    domain = domain.replace(/^https?:\/\//i, '');
    // Anything beyond a bare hostname is rejected rather than silently
    // truncated: paths, ports, userinfo, queries and fragments have no
    // legitimate place in a favicon domain.
    if (/[\s/@:?#[\]\\]/.test(domain)) return null;
    domain = domain.replace(/^www\./, '').replace(/\.$/, '');
    if (!domain || domain.length > 253) return null;
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(domain)) return null;
    // Reuse the shared public-URL policy: rejects private/loopback/
    // link-local/reserved IPs and localhost/.local/.internal names.
    if (!isPublicWebUrl(`https://${domain}/`)) return null;
    return domain;
}

async function readBodyCapped(response, maxBytes) {
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) return null;
    const reader = response.body?.getReader?.();
    if (!reader) {
        const buffer = Buffer.from(await response.arrayBuffer());
        return buffer.byteLength <= maxBytes ? buffer : null;
    }
    const chunks = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
            await reader.cancel().catch(() => {});
            return null;
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks);
}

/**
 * Fetch the upstream favicon with SSRF protections. Returns
 * { contentType, body } or null (caller falls back to a monogram).
 * `fetchFn` is injectable for tests; production uses the DNS-pinning
 * public fetch from public-web-url.js.
 */
export async function fetchUpstreamFavicon(domain, { fetchFn = null, timeoutMs = UPSTREAM_TIMEOUT_MS, maxBytes = MAX_FAVICON_BYTES } = {}) {
    let target = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const { fetchFn: publicFetch, dispatcher } = resolvePublicFetch(fetchFn || globalThis.fetch, timeoutMs);
    try {
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            if (!isPublicWebUrl(target) || new URL(target).protocol !== 'https:') return null;
            const upstream = await publicFetch(target, {
                signal: controller.signal,
                redirect: 'manual',
                headers: { accept: 'image/*' },
                ...(dispatcher ? { dispatcher } : {})
            });
            if (upstream.status >= 300 && upstream.status < 400) {
                const location = upstream.headers.get('location');
                await upstream.body?.cancel?.().catch(() => {});
                if (!location) return null;
                target = new URL(location, target).toString();
                continue;
            }
            if (!upstream.ok) {
                await upstream.body?.cancel?.().catch(() => {});
                return null;
            }
            const contentType = String(upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
            if (!IMAGE_CONTENT_TYPES.has(contentType)) {
                await upstream.body?.cancel?.().catch(() => {});
                return null;
            }
            const body = await readBodyCapped(upstream, maxBytes);
            if (!body || body.byteLength === 0) return null;
            return { contentType, body };
        }
        return null;
    } catch {
        return null;
    } finally {
        clearTimeout(timeout);
        if (dispatcher) await dispatcher.destroy().catch(() => {});
    }
}

function sendFavicon(res, { contentType, body }, access) {
    res.setHeader('Content-Type', contentType);
    // A gated deployment must not let shared caches serve the icon to
    // unauthenticated callers; unprotected deployments keep public caching.
    res.setHeader('Cache-Control', access?.required ? 'private, max-age=86400' : 'public, max-age=86400');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.status(200).send(body);
}

export default async function faviconHandler(req, res, deps = {}) {
    const guard = applyApiSecurity(req, res, {
        methods: ['GET'],
        routeKey: 'favicon',
        rateLimit: { max: deps.rateLimitMax || 120, windowMs: 60 * 1000 },
        skipAbusiveCheck: true,
        // <img src> cannot attach the access-token header, so the app-set
        // SameSite=Lax cookie is accepted for this GET-only route.
        allowAccessCookie: true
    });
    if (guard.handled) return;
    const access = guard.access;

    let parsedUrl = null;
    try { parsedUrl = new URL(req.url || '/', 'http://localhost'); } catch (_) {}
    const rawDomain = parsedUrl?.searchParams?.get('domain') || req.query?.domain || '';
    const domain = validateFaviconDomain(rawDomain);

    if (domain === null) {
        return res.status(400).json({
            success: false,
            error: { code: 'invalid_domain', message: 'A public domain is required.' }
        });
    }

    if (!domain) {
        return sendFavicon(res, { contentType: 'image/svg+xml', body: generateMonogramSvg('web') }, access);
    }

    if (faviconCache.has(domain)) {
        return sendFavicon(res, faviconCache.get(domain), access);
    }

    const upstream = await fetchUpstreamFavicon(domain, { fetchFn: deps.fetchFn || null });
    const result = upstream || { contentType: 'image/svg+xml', body: generateMonogramSvg(domain) };
    if (faviconCache.size >= MAX_CACHE) {
        faviconCache.delete(faviconCache.keys().next().value);
    }
    faviconCache.set(domain, result);
    return sendFavicon(res, result, access);
}
