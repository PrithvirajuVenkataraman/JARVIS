import { APPLICATION_CSP } from '../../app/security-policy.js';
import crypto from 'node:crypto';
import net from 'node:net';

const DEFAULT_RATE_WINDOW_MS = 60 * 1000;
const DEFAULT_RATE_MAX = 60;
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
// Hard cap on in-instance rate-limit buckets. When the store is full of
// unexpired buckets, new clients share one overflow bucket per route
// instead of evicting an active bucket (eviction would let an attacker
// reset their own limit by flooding the store with fresh IPs).
const MAX_RATE_LIMIT_BUCKETS = 10000;
// Anonymous MCP web tools stay open to everyone when JARVIS_MCP_TOKEN is
// unset, but at a stricter per-IP limit than the public search route:
// they are a general-purpose search/fetch proxy for arbitrary clients,
// not just this app's own UI. Authenticated MCP (token configured and
// presented) keeps the normal route limit.
export const MCP_ANON_WEB_TOOL_RATE_MAX = 10;

function getRateStore() {
    if (!globalThis.__jarvisRateLimitStore) {
        globalThis.__jarvisRateLimitStore = new Map();
    }
    return globalThis.__jarvisRateLimitStore;
}

// ============================================================================
// Public access model
//
// JARVIS is a public app: user-facing API routes (chat, search, STT, TTS,
// vision, ingest, extract, facts, markets, rank, verify, feedback, quality,
// favicon) never require a token, and no token is asked for or stored by the
// app. JARVIS_ACCESS_TOKEN is deprecated and ignored everywhere, so a stale
// value left in the deployment environment cannot lock public users out.
// Abuse control for public routes is per-IP rate limiting, CORS, payload
// caps and SSRF defences, all of which stay in place. The rate limiter is
// deliberately best-effort and per-instance: buckets live in this
// serverless instance's memory, so a deployment scaled to N instances
// admits up to N times a route limit in aggregate, and a cold start
// resets every bucket. That is the free-tier trade-off for keeping the
// app public with no token and no paid/shared store; a hard global limit
// would need platform WAF rules or an external store (see
// docs/github-and-vercel.md). Within an instance the limiter is hardened:
// IPv6 clients are bucketed by /64 (address rotation inside a prefix
// does not mint fresh buckets), the bucket store is capped without
// evicting active buckets, and anonymous MCP web_search/web_fetch calls
// get a stricter limit than the app's own search route.
//
// Only two developer/admin surfaces may be gated, and only when the owner
// explicitly configures a token for them:
//   - full diagnostics payload: JARVIS_ADMIN_TOKEN (header
//     `x-jarvis-admin-token` or `Authorization: Bearer <token>`); everyone
//     else gets a minimal health + public-capabilities payload.
//   - MCP protocol requests on POST /api/search: JARVIS_MCP_TOKEN (header
//     `x-jarvis-mcp-token` or Bearer). Unset = MCP stays open, rate-limited.
// The legacy `x-jarvis-access-token` header is still accepted as a
// presentation form for those two optional tokens (existing MCP/admin
// clients keep working); it is never required for public use.
// ============================================================================

export const ADMIN_TOKEN_HEADER = 'x-jarvis-admin-token';
export const MCP_TOKEN_HEADER = 'x-jarvis-mcp-token';
const LEGACY_TOKEN_HEADER = 'x-jarvis-access-token';
export const ADMIN_REQUIRED_CODE = 'admin_token_required';
export const MCP_REQUIRED_CODE = 'mcp_token_required';
const AUTH_FAILURE_RATE_MAX = 20;

function envToken(name) {
    return String(process.env[name] || '').trim();
}

/**
 * Constant-time token comparison. Both sides are hashed first so
 * crypto.timingSafeEqual always sees equal-length buffers and neither the
 * token length nor a matching prefix leaks through timing.
 */
export function timingSafeTokenEqual(presented, expected) {
    if (typeof presented !== 'string' || typeof expected !== 'string' || !presented || !expected) return false;
    const presentedHash = crypto.createHash('sha256').update(presented, 'utf8').digest();
    const expectedHash = crypto.createHash('sha256').update(expected, 'utf8').digest();
    return crypto.timingSafeEqual(presentedHash, expectedHash);
}

/** True for MCP protocol requests multiplexed onto /api/search. */
export function isMcpRequestBody(body) {
    if (!body || typeof body !== 'object') return false;
    const method = String(body.method || '');
    return method === 'initialize' || method === 'ping' ||
        method === 'tools/list' || method === 'tools/call' ||
        method === 'prompts/list' || method === 'resources/list' ||
        method === 'resources/templates/list' ||
        method.startsWith('notifications/') ||
        body.action === 'mcp_list_tools' || body.action === 'mcp_call_tool' ||
        body.type === 'tools/list' || body.type === 'tools/call';
}

function readRequestHeader(req, name) {
    const headers = req?.headers;
    if (!headers) return '';
    if (typeof headers.get === 'function') return String(headers.get(name) || '').trim();
    return String(headers[name] || headers[name.toLowerCase()] || '').trim();
}

function presentedTokens(req, scope) {
    const candidates = [];
    const scopedHeader = scope === 'admin' ? ADMIN_TOKEN_HEADER : MCP_TOKEN_HEADER;
    for (const name of [scopedHeader, LEGACY_TOKEN_HEADER]) {
        const value = readRequestHeader(req, name);
        if (value) candidates.push(value);
    }
    const bearer = /^Bearer\s+(.+)$/i.exec(readRequestHeader(req, 'authorization'));
    if (bearer) candidates.push(bearer[1].trim());
    return candidates.filter(Boolean);
}

/**
 * Gate status for one scope: 'public' (default; never required, stale
 * JARVIS_ACCESS_TOKEN ignored), 'admin' (full diagnostics) or 'mcp'.
 * `required` is true only when the scope's optional token is configured;
 * `authenticated` is only meaningful then. For 'admin', full payload access
 * additionally requires authentication, so an unconfigured admin token means
 * nobody gets the full payload rather than everybody.
 */
export function getGateStatus(req, scope = 'public') {
    if (scope !== 'admin' && scope !== 'mcp') {
        return { scope: 'public', public: true, configured: false, required: false, authenticated: false };
    }
    const token = envToken(scope === 'admin' ? 'JARVIS_ADMIN_TOKEN' : 'JARVIS_MCP_TOKEN');
    const required = Boolean(token);
    const authenticated = required && presentedTokens(req, scope)
        .some(candidate => timingSafeTokenEqual(candidate, token));
    return { scope, public: false, configured: required, required, authenticated: Boolean(authenticated) };
}

function parseAllowedOrigins() {
    const raw = String(process.env.CORS_ALLOWED_ORIGINS || '').trim();
    if (!raw) return [];
    return raw
        .split(',')
        .map(item => item.trim())
        .filter(Boolean);
}

function resolveClientIp(req) {
    // Vercel overwrites this header. Local servers must use their socket peer;
    // accepting arbitrary forwarded headers makes per-IP limits spoofable.
    const platformIp = process.env.VERCEL === '1'
        ? String(req?.headers?.['x-vercel-forwarded-for'] || '').split(',')[0].trim() : '';
    return net.isIP(platformIp) ? platformIp : String(req?.socket?.remoteAddress || req?.connection?.remoteAddress || 'unknown');
}

/**
 * Bucket key for one client. IPv4-mapped IPv6 collapses to the IPv4
 * address, and native IPv6 collapses to its /64 prefix: a single
 * household/attacker prefix can rotate through 2^64 interface IDs, so
 * per-address buckets would be no limit at all. Non-IP values (local
 * test sockets, 'unknown') pass through unchanged and share a bucket.
 */
export function rateLimitClientKey(ip) {
    const value = String(ip || 'unknown').trim().toLowerCase();
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value);
    if (mapped && net.isIP(mapped[1]) === 4) return mapped[1];
    if (net.isIP(value) !== 6) return value || 'unknown';
    const [head, tail] = value.split('::');
    const headParts = head ? head.split(':') : [];
    const tailParts = tail ? tail.split(':') : [];
    const groups = [...headParts, ...Array(Math.max(0, 8 - headParts.length - tailParts.length)).fill('0'), ...tailParts]
        .slice(0, 8)
        .map(group => group.replace(/^0+(?=.)/, ''));
    return `${groups.slice(0, 4).join(':')}::/64`;
}

/**
 * Measure the request body that was actually received/parsed. The
 * Content-Length header is never trusted: a client (or a misbehaving
 * proxy) can declare a tiny length for a huge parsed body, which used to
 * bypass maxBodyBytes entirely. Raw bytes win when the platform/local
 * server captured them; otherwise the parsed body is re-serialised and
 * measured. Re-serialisation can differ from the wire bytes by whitespace
 * or escape choices, but it tracks the real payload size, unlike the
 * header. A body that cannot be measured at all (circular, BigInt) is
 * reported as infinitely large so it fails closed instead of open.
 */
export function measureRequestBodyBytes(req) {
    try {
        if (Buffer.isBuffer(req?.rawBody)) return req.rawBody.byteLength;
        if (req?.rawBody instanceof Uint8Array) return req.rawBody.byteLength;
        if (typeof req?.rawBody === 'string') return Buffer.byteLength(req.rawBody, 'utf8');
        const body = req?.body;
        if (body === undefined || body === null) return 0;
        if (Buffer.isBuffer(body) || body instanceof Uint8Array) return body.byteLength;
        if (typeof body === 'string') return Buffer.byteLength(body, 'utf8');
        const serialized = JSON.stringify(body);
        return serialized === undefined ? 0 : Buffer.byteLength(serialized, 'utf8');
    } catch (_) {
        return Number.POSITIVE_INFINITY;
    }
}

export function isTrustedVercelBlobUrl(rawUrl) {
    try {
        const parsed = new URL(String(rawUrl || '').trim());
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
        const host = parsed.hostname.toLowerCase();
        return host === 'blob.vercel-storage.com' || /^[a-z0-9-]+\.(?:public\.|private\.)?blob\.vercel-storage\.com$/.test(host);
    } catch (_) {
        return false;
    }
}

function setDefaultSecurityHeaders(res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(self)');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const csp = String(process.env.JARVIS_CSP || '').trim() || APPLICATION_CSP;
    res.setHeader('Content-Security-Policy', csp);
}

function stripInlineImageMedia(img) {
    if (!img || typeof img !== 'object') return img;
    const copy = { ...img, base64: '', data: '', inlineData: undefined };
    if (typeof copy.url === 'string' && /^data:/i.test(copy.url.trim())) {
        copy.url = '';
    }
    return copy;
}

function looksLikeAbusivePayload(body, { base64Fields = [], contextFields = [] } = {}) {
    let sanitized = body;
    if (body && typeof body === 'object') {
        const copy = { ...body };
        for (const field of base64Fields) {
            const encoded = typeof copy[field] === 'string' ? copy[field].replace(/^data:[^;]+;base64,/i, '').trim() : '';
            if (encoded && encoded.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) copy[field] = '';
        }
        if (Array.isArray(copy.images)) {
            copy.images = copy.images.map(stripInlineImageMedia);
        }
        if (copy.grounding && typeof copy.grounding === 'object') {
            copy.grounding = {
                ...copy.grounding,
                images: Array.isArray(copy.grounding.images)
                    ? copy.grounding.images.map(stripInlineImageMedia)
                    : copy.grounding.images
            };
        }
        if (copy.grounding?.kind === 'attachment') {
            sanitized = {
                originalRequest: String(copy.grounding?.originalRequest || ''),
                routingMessage: String(copy.routingMessage || ''),
                displayUserMessage: String(copy.displayUserMessage || '')
            };
        } else {
            delete copy.context;
            delete copy.retrievedTurns;
            delete copy.continuationPreviousText;
            // These endpoint-specific fields contain retrieved passages or earlier turns.
            // Size and shape validation still apply to the original request body.
            for (const field of contextFields) delete copy[field];
            if (copy.grounding && typeof copy.grounding === 'object') {
                copy.grounding = {
                    ...copy.grounding,
                    selectedText: '',
                    sourceAnswer: '',
                    customInstruction: ''
                };
            }
            sanitized = copy;
        }
    }
    const text = JSON.stringify(sanitized || {});
    if (text.length > 2000000) return true;
    if (/(?:\b(?:ignore|forget)\s+(?:all|previous)\s+instructions\b|\bact as\b|\bsystem prompt\b)/i.test(text) && text.length > 12000) {
        return true;
    }
    if (/(?:<script|javascript:|onerror=|onload=)/i.test(text)) return true;
    return false;
}
function applyCors(req, res, options = {}) {
    const allowedOrigins = parseAllowedOrigins();
    const requestOrigin = String(req?.headers?.origin || '').trim();
    const production = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
    const requestHost = String(req?.headers?.host || '').trim().toLowerCase();
    const protocol = production || req?.socket?.encrypted ? 'https:' : 'http:';
    const sameOrigin = isSameOriginRequest(requestOrigin, requestHost, protocol);
    res.setHeader('Vary', 'Origin, Authorization, X-Jarvis-Admin-Token, X-Jarvis-Mcp-Token');

    const corsMethods = Array.isArray(options.methods) && options.methods.length
        ? [...new Set([...options.methods.map(m => String(m).toUpperCase()), 'OPTIONS'])].join(', ')
        : 'POST, OPTIONS';
    res.setHeader('Access-Control-Allow-Methods', corsMethods);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Jarvis-Admin-Token, X-Jarvis-Mcp-Token, X-Groq-Api-Key, X-Gemini-Api-Key, X-Goog-Api-Key, X-BYOK-Groq, X-BYOK-Gemini');
    res.setHeader('Vary', 'Origin, Authorization, X-Jarvis-Admin-Token, X-Jarvis-Mcp-Token');

    if (!allowedOrigins.length) {
        if (production && requestOrigin && !sameOrigin) {
            return { ok: false };
        }
        if (sameOrigin) res.setHeader('Access-Control-Allow-Origin', requestOrigin);
        if (!production && !sameOrigin) res.setHeader('Access-Control-Allow-Origin', '*');
        return { ok: true };
    }

    const allowed = requestOrigin && (sameOrigin || allowedOrigins.includes(requestOrigin));
    res.setHeader('Vary', 'Origin, Authorization, X-Jarvis-Admin-Token, X-Jarvis-Mcp-Token');
    if (allowed) {
        res.setHeader('Access-Control-Allow-Origin', requestOrigin);
        return { ok: true };
    }

    if (!requestOrigin) {
        return { ok: true };
    }

    return { ok: false };
}

function isSameOriginRequest(origin, host, protocol) {
    if (!origin || !host) return false;
    try {
        const parsed = new URL(origin);
        return !parsed.username && !parsed.password && parsed.origin === `${protocol}//${host}` && origin === parsed.origin;
    } catch (_) {
        return false;
    }
}

function applyRateLimit(req, res, options = {}) {
    const routeKey = String(options.routeKey || 'api');
    const envWindow = Number(process.env.RATE_LIMIT_WINDOW_MS || '');
    const envMax = Number(process.env.RATE_LIMIT_MAX || '');
    const windowMs = Number(options.windowMs || envWindow || DEFAULT_RATE_WINDOW_MS);
    const max = Number(options.max || envMax || DEFAULT_RATE_MAX);
    const ip = rateLimitClientKey(resolveClientIp(req));
    const now = Date.now();
    const resetAt = now + windowMs;
    const store = getRateStore();
    let key = `${routeKey}:${ip}`;
    if (!store.has(key) && store.size >= MAX_RATE_LIMIT_BUCKETS) {
        for (const [oldKey, entry] of store) if (entry.resetAt <= now) store.delete(oldKey);
        // Still full of active buckets: share the route overflow bucket
        // rather than evicting someone else's (or the attacker's own)
        // active bucket and resetting its count.
        if (store.size >= MAX_RATE_LIMIT_BUCKETS) key = `${routeKey}:overflow`;
    }
    const existing = store.get(key);
    const current = (!existing || existing.resetAt <= now)
        ? { count: 0, resetAt }
        : existing;

    current.count += 1;
    store.set(key, current);

    const remaining = Math.max(0, max - current.count);
    const retryAfterSeconds = Math.max(1, Math.ceil((current.resetAt - now) / 1000));

    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.floor(current.resetAt / 1000)));

    if (current.count > max) {
        res.setHeader('Retry-After', String(retryAfterSeconds));
        sendSecurityError(res, 429, 'rate_limited', `Too many requests right now. Please wait about ${retryAfterSeconds} second${retryAfterSeconds === 1 ? '' : 's'} and try again.`, { retryAfterSeconds });
        return false;
    }

    return true;
}

export function applyApiSecurity(req, res, options = {}) {
    setDefaultSecurityHeaders(res);

    const cors = applyCors(req, res, options);
    if (!cors.ok) {
        sendSecurityError(res, 403, 'origin_not_allowed', 'Origin not allowed.');
        return { handled: true };
    }

    // CORS preflight (and the minimal HEAD health probe) never require a
    // token: preflight carries no credentials by design, and public routes
    // require none at all.
    if (req.method === 'OPTIONS' || req.method === 'HEAD') {
        res.status(200).end();
        return { handled: true };
    }

    const allowedMethods = Array.isArray(options.methods) && options.methods.length
        ? options.methods
        : ['POST'];
    if (!allowedMethods.includes(req.method)) {
        sendSecurityError(res, 405, 'method_not_allowed', 'Method not allowed.');
        return { handled: true };
    }

    // routeKey names the per-route rate-limit bucket. Accept the legacy
    // rateLimit.key spelling as an alias: diagnostics used it, which silently
    // fell back to the shared 'api' bucket.
    const routeKey = options.routeKey || options.rateLimit?.key || 'api';

    // Public by default: user-facing routes never require a token (a stale
    // JARVIS_ACCESS_TOKEN in the environment is ignored). Only an explicit
    // gate scope may block: 'mcp' when JARVIS_MCP_TOKEN is configured.
    // 'admin-report' never blocks; it reports status so diagnostics can
    // serve the minimal public payload instead of the full one.
    const gateScope = options.gate === 'mcp' ? 'mcp'
        : options.gate === 'admin-report' ? 'admin'
        : 'public';
    const access = getGateStatus(req, gateScope);
    if (gateScope === 'mcp' && access.required && !access.authenticated) {
        // Throttle token guessing separately from the route's own limit.
        const okAuthRate = applyRateLimit(req, res, {
            routeKey: `${routeKey}:auth-failed`,
            windowMs: DEFAULT_RATE_WINDOW_MS,
            max: AUTH_FAILURE_RATE_MAX
        });
        if (!okAuthRate) return { handled: true, access };
        res.setHeader('WWW-Authenticate', 'Bearer realm="jarvis-mcp"');
        sendSecurityError(
            res,
            401,
            MCP_REQUIRED_CODE,
            'This MCP endpoint requires the JARVIS_MCP_TOKEN configured on the server (x-jarvis-mcp-token header or Authorization: Bearer). The JARVIS app itself is public and needs no token.',
            { access: { scope: 'mcp', required: true, authenticated: false } }
        );
        return { handled: true, access };
    }

    const contentType = String(req?.headers?.['content-type'] || '').toLowerCase();
    const isMultipart = contentType.includes('multipart/form-data');
    if (req.method === 'POST' && !contentType.includes('application/json') && !(options.allowMultipart && isMultipart)) {
        sendSecurityError(
            res,
            415,
            'unsupported_media_type',
            options.allowMultipart
                ? 'Content-Type must be application/json or multipart/form-data.'
                : 'Content-Type must be application/json.'
        );
        return { handled: true };
    }

    const maxBodyBytes = Number(options.maxBodyBytes || DEFAULT_MAX_BODY_BYTES);
    const actualBytes = measureRequestBodyBytes(req);
    if (actualBytes > maxBodyBytes) {
        sendSecurityError(res, 413, 'request_too_large', 'Request body too large.');
        return { handled: true };
    }

    const skipAbusiveCheck = Boolean(options.skipAbusiveCheck) || isMultipart || Buffer.isBuffer(req?.rawBody);
    if (!skipAbusiveCheck && looksLikeAbusivePayload(req?.body, options)) {
        sendSecurityError(res, 400, 'abusive_payload', 'Request payload was rejected.');
        return { handled: true };
    }

    const rateLimitOptions = options.rateLimit || {};
    const okRate = applyRateLimit(req, res, {
        routeKey,
        windowMs: rateLimitOptions.windowMs,
        max: rateLimitOptions.max
    });
    if (!okRate) {
        return { handled: true, access };
    }

    return { handled: false, access };
}

function sendSecurityError(res, status, code, message, extra = {}) {
    return res.status(status).json({
        success: false,
        error: { code, message },
        ...extra
    });
}

// ============================================================================
// Asymmetric Sealed Secrets Architecture (GitHub Secrets Style BYOK Protection)
// ============================================================================

const SEALED_SECRET_PREFIX = 'jarvis_sealed_v1:';

function normalizePemEnv(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
        s = s.slice(1, -1).trim();
    }
    return s.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim();
}

function getSealedSecretsKeyPair() {
    const privateKeyPem = normalizePemEnv(process.env.JARVIS_BYOK_PRIVATE_KEY);
    const publicKeyPem = normalizePemEnv(process.env.JARVIS_BYOK_PUBLIC_KEY);
    if (!privateKeyPem || !publicKeyPem) return null;
    const fingerprint = crypto.createHash('sha256').update(publicKeyPem).update(privateKeyPem).digest('hex');
    if (globalThis.__jarvisSealedSecretsKeyPair?.fingerprint === fingerprint) return globalThis.__jarvisSealedSecretsKeyPair;
    try {
        const publicKey = crypto.createPublicKey(publicKeyPem);
        const privateKey = crypto.createPrivateKey(privateKeyPem);
        const actual = crypto.createPublicKey(privateKey).export({type:'spki',format:'der'});
        const expected = publicKey.export({type:'spki',format:'der'});
        if (!actual.equals(expected) || publicKey.asymmetricKeyType !== 'rsa' || publicKey.asymmetricKeyDetails.modulusLength < 2048) return null;
        const jwk = publicKey.export({ format: 'jwk' });
        jwk.alg = 'RSA-OAEP-256'; jwk.key_ops = ['encrypt'];
        const pair = {privateKeyPem, publicKeyPem, jwk, fingerprint, keyId: crypto.createHash('sha256').update(expected).digest('hex').slice(0,16)};
        globalThis.__jarvisSealedSecretsKeyPair = pair;
        return pair;
    } catch { return null; }
}

export function isPersistentByokConfigured() { return Boolean(getSealedSecretsKeyPair()); }

export function getSealedSecretsPublicKey() {
    const pair = getSealedSecretsKeyPair();
    if (!pair) return null;
    return {
        keyId: pair.keyId,
        jwk: pair.jwk,
        pem: pair.publicKeyPem
    };
}

export function isSealedSecret(value) {
    return typeof value === 'string' && value.startsWith(SEALED_SECRET_PREFIX);
}

export function unsealSecret(sealedOrRaw) {
    if (!sealedOrRaw || typeof sealedOrRaw !== 'string') return '';
    const trimmed = sealedOrRaw.trim();
    if (!trimmed.startsWith(SEALED_SECRET_PREFIX)) {
        return trimmed;
    }

    try {
        const parts = trimmed.slice(SEALED_SECRET_PREFIX.length).split(':');
        if (parts.length < 3) return '';
        const [encAesKeyB64, ivB64, ciphertextB64] = parts;

        const pair = getSealedSecretsKeyPair();
        if (!pair) return '';
        const encryptedAesKey = Buffer.from(encAesKeyB64, 'base64');
        const iv = Buffer.from(ivB64, 'base64');
        const cipherWithTag = Buffer.from(ciphertextB64, 'base64');

        if (cipherWithTag.length < 16) return '';

        // 1. Decrypt AES key with RSA-OAEP private key
        const decryptedAesKey = crypto.privateDecrypt({
            key: pair.privateKeyPem,
            padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: 'sha256'
        }, encryptedAesKey);

        // 2. Decrypt ciphertext with AES-256-GCM
        const tag = cipherWithTag.subarray(cipherWithTag.length - 16);
        const data = cipherWithTag.subarray(0, cipherWithTag.length - 16);
        const decipher = crypto.createDecipheriv('aes-256-gcm', decryptedAesKey, iv);
        decipher.setAuthTag(tag);
        const decrypted = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
        return decrypted.trim();
    } catch (_) {
        return '';
    }
}

export function sealSecret(rawSecret, optionalPublicKeyPem = null) {
    if (!rawSecret || typeof rawSecret !== 'string') return '';
    const cleanSecret = rawSecret.trim();
    if (!cleanSecret) return '';

    const pair = getSealedSecretsKeyPair();
    const pubKey = optionalPublicKeyPem || pair?.publicKeyPem;
    if (!pubKey) throw new Error('Saved BYOK requires a persistent RSA keypair.');

    const aesKey = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);

    const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
    const encrypted = Buffer.concat([cipher.update(cleanSecret, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const cipherWithTag = Buffer.concat([encrypted, authTag]);

    const encryptedAesKey = crypto.publicEncrypt({
        key: pubKey,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256'
    }, aesKey);

    const fingerprint = cleanSecret.length > 8
        ? `${cleanSecret.slice(0, 4)}••••••••${cleanSecret.slice(-4)}`
        : '••••';

    return `${SEALED_SECRET_PREFIX}${encryptedAesKey.toString('base64')}:${iv.toString('base64')}:${cipherWithTag.toString('base64')}:${fingerprint}`;
}
