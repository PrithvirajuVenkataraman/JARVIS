// Bluesky AT Protocol search client (free, public network; zero paid tier).
// Unauthenticated app.bsky.feed.searchPosts returns HTTP 403 due to upstream
// scraping controls, so this client uses optional free App Password credentials
// (BSKY_IDENTIFIER + BSKY_APP_PASSWORD) and cleanly no-ops when unset.

const BSKY_SESSION_URL = 'https://bsky.social/xrpc/com.atproto.server.createSession';
const BSKY_SEARCH_URL = 'https://bsky.social/xrpc/app.bsky.feed.searchPosts';
const SESSION_TTL_MS = 50 * 60 * 1000;
const AUTH_COOLDOWN_MS = 5 * 60 * 1000;

let cachedSession = null;
let authCooldownUntil = 0;

export function clearBlueskySessionCache() {
    cachedSession = null;
    authCooldownUntil = 0;
}

export function isBlueskyEnabled() {
    const flag = String(process.env.BSKY_DISABLED || '').trim().toLowerCase();
    return !['1', 'true', 'yes', 'on'].includes(flag);
}

export function getBlueskyCredentials() {
    const identifier = String(process.env.BSKY_IDENTIFIER || '').trim();
    const password = String(process.env.BSKY_APP_PASSWORD || '').trim();
    return identifier && password ? { identifier, password } : null;
}

export function isBlueskyConfigured() {
    return isBlueskyEnabled() && Boolean(getBlueskyCredentials());
}

function buildPostUrl(post = {}) {
    const handle = String(post?.author?.handle || '').trim();
    const uri = String(post?.uri || '').trim();
    const rkey = uri.split('/').pop() || '';
    if (!handle || !rkey) return '';
    return `https://bsky.app/profile/${encodeURIComponent(handle)}/post/${encodeURIComponent(rkey)}`;
}

async function getAccessJwt(creds, signal, timeoutMs) {
    if (cachedSession && Date.now() < cachedSession.expiresAt) {
        return cachedSession.jwt;
    }
    if (Date.now() < authCooldownUntil) return '';
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 2500));
    try {
        const res = await fetch(BSKY_SESSION_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ identifier: creds.identifier, password: creds.password }),
            signal: controller.signal
        });
        if (!res.ok) {
            authCooldownUntil = Date.now() + AUTH_COOLDOWN_MS;
            return '';
        }
        const data = await res.json();
        const jwt = String(data?.accessJwt || '').trim();
        if (!jwt) {
            authCooldownUntil = Date.now() + AUTH_COOLDOWN_MS;
            return '';
        }
        cachedSession = { jwt, expiresAt: Date.now() + SESSION_TTL_MS };
        return jwt;
    } catch {
        return '';
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}

export function normalizeBlueskyPosts(posts = [], query = '', limit = 6) {
    const results = [];
    for (const post of Array.isArray(posts) ? posts : []) {
        if (results.length >= limit) break;
        const url = buildPostUrl(post);
        const text = String(post?.record?.text || '').replace(/\s+/g, ' ').trim();
        if (!url || text.length < 20) continue;
        const handle = String(post?.author?.handle || '').trim();
        const displayName = String(post?.author?.displayName || handle).trim();
        const createdAt = String(post?.record?.createdAt || post?.indexedAt || '').trim();
        const parsedMs = createdAt ? Date.parse(createdAt) : NaN;
        const dateStr = Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString() : '';
        results.push({
            title: `${displayName} (@${handle}) on Bluesky`,
            description: text.slice(0, 420),
            snippet: text.slice(0, 420),
            url,
            domain: 'bsky.app',
            source: 'Bluesky',
            sourceType: 'social_discussion',
            evidenceLevel: 'social_post',
            trusted: false,
            date: dateStr,
            publishedDate: dateStr,
            publishedMs: Number.isFinite(parsedMs) ? parsedMs : 0,
            dateOrigin: dateStr ? 'published' : undefined,
            freshness: dateStr || 'live_social',
            qualitySignals: ['bluesky_public_api', 'social_discussion'],
            query
        });
    }
    return results;
}

export async function searchBlueskyPosts(query, options = {}) {
    const cleanQuery = String(query || '').trim();
    if (!cleanQuery || options.signal?.aborted) return [];
    const creds = getBlueskyCredentials();
    if (!isBlueskyEnabled() || !creds) return [];
    const limit = Math.max(1, Math.min(10, Number(options.limit) || 6));
    const timeoutMs = Math.max(600, Math.min(3500, Number(options.timeoutMs) || 2600));
    const sort = options.dateFilter ? 'latest' : 'top';
    const jwt = await getAccessJwt(creds, options.signal, timeoutMs);
    if (!jwt || options.signal?.aborted) {
        options.onDiagnostic?.({ provider: 'bluesky', reason: 'auth_unavailable' });
        return [];
    }
    const url = new URL(BSKY_SEARCH_URL);
    url.searchParams.set('q', cleanQuery);
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('sort', sort);
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url.toString(), {
            headers: {
                Accept: 'application/json',
                Authorization: `Bearer ${jwt}`
            },
            signal: controller.signal
        });
        if (res.status === 401) {
            cachedSession = null;
            options.onDiagnostic?.({ provider: 'bluesky', reason: 'http_401' });
            return [];
        }
        if (!res.ok) {
            options.onDiagnostic?.({ provider: 'bluesky', reason: `http_${res.status}` });
            return [];
        }
        const data = await res.json();
        return normalizeBlueskyPosts(data?.posts, cleanQuery, limit);
    } catch {
        options.onDiagnostic?.({ provider: 'bluesky', reason: options.signal?.aborted ? 'timeout' : 'provider_error' });
        return [];
    } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
    }
}
