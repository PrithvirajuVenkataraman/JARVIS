/**
 * Access-gate regression tests (items 1 + 9):
 * opt-in JARVIS_ACCESS_TOKEN gate, JARVIS_MCP_TOKEN for MCP only,
 * diagnostics minimal-vs-full, favicon SSRF/rate-limit hardening,
 * routeKey rate-limit bucket fix, and frontend token attach/prompt logic.
 */
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
    applyApiSecurity,
    getAccessGateStatus,
    isMcpRequestBody,
    timingSafeTokenEqual
} from '../api/_lib/security.js';
import diagnosticsHandler from '../api/diagnostics.js';
import faviconHandler, { validateFaviconDomain, fetchUpstreamFavicon } from '../api/_lib/favicon.js';
import searchHandler from '../api/search.js';
import chatHandler from '../api/chat-groq.js';
import sttHandler from '../api/stt.js';
import ttsHandler from '../api/tts.js';
import {
    createAccessTokenClient,
    isAccessRequiredPayload,
    isApiRequestUrl,
    withAccessTokenHeaders,
    ACCESS_TOKEN_STORAGE_KEY
} from '../app/access-token.js';

const OWNER_TOKEN = 'owner-token-for-tests-0123456789';
const MCP_TOKEN = 'mcp-token-for-tests-0123456789';

let ipCounter = 0;
function nextIp() {
    ipCounter += 1;
    return `203.0.113.${(ipCounter % 250) + 1}-${ipCounter}`;
}

function mockReq({ method = 'POST', url = '/api/chat-groq', headers = {}, body = {}, ip = nextIp() } = {}) {
    return {
        method,
        url,
        headers: { 'content-type': 'application/json', ...headers },
        body,
        query: {},
        socket: { remoteAddress: ip }
    };
}

function mockRes() {
    return {
        headers: {},
        statusCode: 0,
        body: null,
        setHeader(name, value) { this.headers[String(name).toLowerCase()] = String(value); },
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
        send(payload) { this.body = payload; return this; },
        end() { return this; }
    };
}

function guard(req, options = {}) {
    const res = mockRes();
    const result = applyApiSecurity(req, res, { methods: ['POST'], routeKey: `test-${nextIp()}`, ...options });
    return { res, result };
}

const savedEnv = {};
beforeEach(() => {
    for (const name of ['JARVIS_ACCESS_TOKEN', 'JARVIS_MCP_TOKEN']) {
        savedEnv[name] = process.env[name];
        delete process.env[name];
    }
});
afterEach(() => {
    for (const name of ['JARVIS_ACCESS_TOKEN', 'JARVIS_MCP_TOKEN']) {
        if (savedEnv[name] === undefined) delete process.env[name];
        else process.env[name] = savedEnv[name];
    }
});

test('token unset: routes stay open and status warns unprotected', () => {
    const { res, result } = guard(mockReq());
    assert.equal(result.handled, false);
    assert.equal(result.access.required, false);
    assert.equal(result.access.unprotected, true);
    assert.match(result.access.warning, /JARVIS_ACCESS_TOKEN is not set/);
    assert.equal(res.headers['x-jarvis-access-required'], '0');
});

test('token set: missing or wrong token is 401 access_required', () => {
    process.env.JARVIS_ACCESS_TOKEN = OWNER_TOKEN;
    for (const headers of [{}, { 'x-jarvis-access-token': 'wrong' }, { authorization: 'Bearer wrong' }]) {
        const { res, result } = guard(mockReq({ headers }));
        assert.equal(result.handled, true);
        assert.equal(res.statusCode, 401);
        assert.equal(res.body.success, false);
        assert.equal(res.body.error.code, 'access_required');
        assert.deepEqual(res.body.access, { required: true, authenticated: false });
        assert.equal(res.headers['x-jarvis-access-required'], '1');
        assert.match(res.headers['www-authenticate'], /Bearer/);
    }
});

test('token set: correct header and Bearer token pass', () => {
    process.env.JARVIS_ACCESS_TOKEN = OWNER_TOKEN;
    for (const headers of [
        { 'x-jarvis-access-token': OWNER_TOKEN },
        { authorization: `Bearer ${OWNER_TOKEN}` },
        { authorization: `bearer ${OWNER_TOKEN}` }
    ]) {
        const { result } = guard(mockReq({ headers }));
        assert.equal(result.handled, false);
        assert.equal(result.access.authenticated, true);
    }
});

test('OPTIONS preflight and HEAD never require a token', () => {
    process.env.JARVIS_ACCESS_TOKEN = OWNER_TOKEN;
    for (const method of ['OPTIONS', 'HEAD']) {
        const res = mockRes();
        const result = applyApiSecurity(mockReq({ method }), res, { methods: ['POST'], routeKey: 'preflight' });
        assert.equal(result.handled, true);
        assert.equal(res.statusCode, 200);
        assert.match(res.headers['access-control-allow-headers'], /X-Jarvis-Access-Token/);
        assert.match(res.headers['access-control-allow-headers'], /Authorization/);
    }
});

test('MCP token works for MCP requests only', () => {
    process.env.JARVIS_ACCESS_TOKEN = OWNER_TOKEN;
    process.env.JARVIS_MCP_TOKEN = MCP_TOKEN;
    const mcpHeaders = { authorization: `Bearer ${MCP_TOKEN}` };
    // MCP request: MCP token accepted, owner token also accepted.
    assert.equal(guard(mockReq({ headers: mcpHeaders }), { allowMcpToken: true }).result.handled, false);
    assert.equal(guard(mockReq({ headers: { 'x-jarvis-access-token': OWNER_TOKEN } }), { allowMcpToken: true }).result.handled, false);
    // Non-MCP route: MCP token rejected.
    const rejected = guard(mockReq({ headers: mcpHeaders }), { allowMcpToken: false });
    assert.equal(rejected.res.statusCode, 401);
    assert.equal(rejected.res.body.error.code, 'access_required');
});

test('MCP token set alone gates MCP requests but leaves other routes open', () => {
    process.env.JARVIS_MCP_TOKEN = MCP_TOKEN;
    assert.equal(guard(mockReq()).result.handled, false);
    const missing = guard(mockReq(), { allowMcpToken: true });
    assert.equal(missing.res.statusCode, 401);
    assert.equal(guard(mockReq({ headers: { 'x-jarvis-access-token': MCP_TOKEN } }), { allowMcpToken: true }).result.handled, false);
});

test('isMcpRequestBody recognises MCP shapes only', () => {
    assert.equal(isMcpRequestBody({ method: 'tools/list' }), true);
    assert.equal(isMcpRequestBody({ method: 'tools/call' }), true);
    assert.equal(isMcpRequestBody({ action: 'mcp_call_tool' }), true);
    assert.equal(isMcpRequestBody({ type: 'tools/list' }), true);
    assert.equal(isMcpRequestBody({ query: 'hello' }), false);
    assert.equal(isMcpRequestBody(null), false);
});

test('timing-safe comparison handles equal, different and different-length tokens', () => {
    assert.equal(timingSafeTokenEqual(OWNER_TOKEN, OWNER_TOKEN), true);
    assert.equal(timingSafeTokenEqual('wrong', OWNER_TOKEN), false);
    assert.equal(timingSafeTokenEqual(`${OWNER_TOKEN}x`, OWNER_TOKEN), false);
    assert.equal(timingSafeTokenEqual('', OWNER_TOKEN), false);
    assert.equal(timingSafeTokenEqual(OWNER_TOKEN, ''), false);
    const source = fs.readFileSync(new URL('../api/_lib/security.js', import.meta.url), 'utf8');
    assert.match(source, /crypto\.timingSafeEqual/);
});

test('rateLimit.key alias names its own bucket (routeKey bug)', () => {
    const ip = nextIp();
    const first = mockRes();
    assert.equal(applyApiSecurity(mockReq({ ip }), first, { methods: ['POST'], rateLimit: { key: 'alias-bucket', max: 1 } }).handled, false);
    const second = mockRes();
    const limited = applyApiSecurity(mockReq({ ip }), second, { methods: ['POST'], rateLimit: { key: 'alias-bucket', max: 1 } });
    assert.equal(limited.handled, true);
    assert.equal(second.statusCode, 429);
    assert.equal(second.body.error.code, 'rate_limited');
    // A different bucket for the same IP is unaffected.
    const other = mockRes();
    assert.equal(applyApiSecurity(mockReq({ ip }), other, { methods: ['POST'], routeKey: 'other-bucket', rateLimit: { max: 1 } }).handled, false);
    const diagnosticsSource = fs.readFileSync(new URL('../api/diagnostics.js', import.meta.url), 'utf8');
    assert.match(diagnosticsSource, /routeKey: 'diagnostics'/);
    assert.doesNotMatch(diagnosticsSource, /rateLimit: \{ key:/);
});

test('diagnostics: full + unprotected warning when token unset', async () => {
    const res = mockRes();
    await diagnosticsHandler(mockReq({ method: 'GET', url: '/api/diagnostics', headers: {} }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.access.unprotected, true);
    assert.match(res.body.access.warning, /unprotected/);
    assert.ok(res.body.diagnostics.capabilities);
    assert.equal(res.body.diagnostics.access.unprotected, true);
});

test('diagnostics: minimal health only when unauthenticated, full when authenticated', async () => {
    process.env.JARVIS_ACCESS_TOKEN = OWNER_TOKEN;
    for (const headers of [{}, { 'x-jarvis-access-token': 'wrong' }]) {
        const res = mockRes();
        await diagnosticsHandler(mockReq({ method: 'GET', url: '/api/diagnostics', headers }), res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.health, 'ok');
        assert.deepEqual(res.body.access, { required: true, authenticated: false, code: 'access_required' });
        assert.equal(res.body.diagnostics.capabilities, undefined);
        assert.equal(res.body.diagnostics.model, undefined);
        assert.equal(res.body.diagnostics.tokenBudget, undefined);
        assert.doesNotMatch(JSON.stringify(res.body), /Configured|byokPublicKey/);
    }
    const res = mockRes();
    await diagnosticsHandler(mockReq({ method: 'GET', url: '/api/diagnostics', headers: { authorization: `Bearer ${OWNER_TOKEN}` } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.access.authenticated, true);
    assert.equal(res.body.access.unprotected, false);
    assert.ok(res.body.diagnostics.capabilities);
});

test('quota routes reject unauthenticated requests when token set (chat/search/STT/TTS wiring)', async () => {
    process.env.JARVIS_ACCESS_TOKEN = OWNER_TOKEN;
    process.env.JARVIS_MCP_TOKEN = MCP_TOKEN;
    const cases = [
        [chatHandler, '/api/chat-groq', { message: 'hi' }],
        [searchHandler, '/api/search', { query: 'hi' }],
        [sttHandler, '/api/stt', { audioBase64: 'eA==' }],
        [ttsHandler, '/api/tts', { text: 'hi' }]
    ];
    for (const [handler, url, body] of cases) {
        const res = mockRes();
        await handler(mockReq({ url, body }), res);
        assert.equal(res.statusCode, 401, url);
        assert.equal(res.body.error.code, 'access_required', url);
        // The MCP token must not unlock non-MCP routes.
        const mcpRes = mockRes();
        await handler(mockReq({ url, body, headers: { authorization: `Bearer ${MCP_TOKEN}` } }), mcpRes);
        assert.equal(mcpRes.statusCode, 401, `${url} with MCP token`);
    }
});

test('MCP tools/list on /api/search accepts MCP token, rejects missing token', async () => {
    process.env.JARVIS_ACCESS_TOKEN = OWNER_TOKEN;
    process.env.JARVIS_MCP_TOKEN = MCP_TOKEN;
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    const missing = mockRes();
    await searchHandler(mockReq({ url: '/api/search', body }), missing);
    assert.equal(missing.statusCode, 401);
    assert.equal(missing.body.error.code, 'access_required');

    const ok = mockRes();
    await searchHandler(mockReq({ url: '/api/search', body, headers: { authorization: `Bearer ${MCP_TOKEN}` } }), ok);
    assert.equal(ok.statusCode, 200);
    assert.ok(Array.isArray(ok.body.result.tools));
    assert.ok(ok.body.result.tools.length > 0);
});

test('favicon domain validation rejects private/SSRF targets', () => {
    for (const bad of [
        '127.0.0.1', '10.0.0.5', '192.168.1.1', '172.16.0.1', '169.254.169.254',
        '::1', '[::1]', 'localhost', 'foo.localhost', 'svc.internal', 'host.local',
        'user@example.com', 'example.com:8080', 'example.com/path', 'example.com?x=1',
        'http://127.0.0.1', 'not a domain', '-bad-.com', 'example'
    ]) {
        assert.equal(validateFaviconDomain(bad), null, bad);
    }
    assert.equal(validateFaviconDomain('example.com'), 'example.com');
    assert.equal(validateFaviconDomain('www.Example.COM'), 'example.com');
    assert.equal(validateFaviconDomain('https://sub.example.co.uk'), 'sub.example.co.uk');
    assert.equal(validateFaviconDomain(''), '');
});

function pngFetch() {
    return async () => new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'content-type': 'image/png' }
    });
}

test('favicon: gated when token set, header and cookie presentation pass', async () => {
    process.env.JARVIS_ACCESS_TOKEN = OWNER_TOKEN;
    const unauthenticated = mockRes();
    await faviconHandler(mockReq({ method: 'GET', url: '/api/favicon?domain=gate-a.example.com', headers: {} }), unauthenticated, { fetchFn: pngFetch() });
    assert.equal(unauthenticated.statusCode, 401);
    assert.equal(unauthenticated.body.error.code, 'access_required');

    const byHeader = mockRes();
    await faviconHandler(mockReq({ method: 'GET', url: '/api/favicon?domain=gate-b.example.com', headers: { 'x-jarvis-access-token': OWNER_TOKEN } }), byHeader, { fetchFn: pngFetch() });
    assert.equal(byHeader.statusCode, 200);
    assert.equal(byHeader.headers['content-type'], 'image/png');
    assert.match(byHeader.headers['cache-control'], /^private/);
    assert.ok(byHeader.headers['x-ratelimit-limit']);

    const byCookie = mockRes();
    await faviconHandler(mockReq({ method: 'GET', url: '/api/favicon?domain=gate-c.example.com', headers: { cookie: `jarvis_access_token=${encodeURIComponent(OWNER_TOKEN)}` } }), byCookie, { fetchFn: pngFetch() });
    assert.equal(byCookie.statusCode, 200);
    assert.equal(byCookie.headers['content-type'], 'image/png');
});

test('favicon: private domain rejected with 400, rate limit returns 429 shape', async () => {
    const bad = mockRes();
    await faviconHandler(mockReq({ method: 'GET', url: '/api/favicon?domain=169.254.169.254', headers: {} }), bad, { fetchFn: pngFetch() });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.body.error.code, 'invalid_domain');

    const ip = nextIp();
    let last = null;
    for (let i = 0; i < 3; i++) {
        last = mockRes();
        await faviconHandler(mockReq({ method: 'GET', url: `/api/favicon?domain=rate-${i}.example.com`, headers: {}, ip }), last, { fetchFn: pngFetch(), rateLimitMax: 2 });
    }
    assert.equal(last.statusCode, 429);
    assert.equal(last.body.error.code, 'rate_limited');
    assert.ok(last.headers['retry-after']);
});

test('favicon upstream fetch blocks private redirects, non-images and oversize bodies', async () => {
    const redirectPrivate = async () => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/admin' } });
    assert.equal(await fetchUpstreamFavicon('example.com', { fetchFn: redirectPrivate }), null);

    const redirectHttp = async () => new Response(null, { status: 302, headers: { location: 'http://example.com/icon.png' } });
    assert.equal(await fetchUpstreamFavicon('example.com', { fetchFn: redirectHttp }), null);

    const html = async () => new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    assert.equal(await fetchUpstreamFavicon('example.com', { fetchFn: html }), null);

    const oversize = async () => new Response(Buffer.alloc(2048), { status: 200, headers: { 'content-type': 'image/png' } });
    assert.equal(await fetchUpstreamFavicon('example.com', { fetchFn: oversize, maxBytes: 1024 }), null);

    const ok = await fetchUpstreamFavicon('example.com', { fetchFn: pngFetch() });
    assert.equal(ok.contentType, 'image/png');
    assert.ok(ok.body.byteLength > 0);
});

// ---------------------------------------------------------------------------
// Frontend helpers
// ---------------------------------------------------------------------------

function fakeStorage() {
    const map = new Map();
    return {
        getItem: key => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => map.set(key, String(value)),
        removeItem: key => map.delete(key),
        map
    };
}

function jsonResponse(status, payload) {
    return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

test('frontend: isApiRequestUrl scopes token attachment to same-origin /api/', () => {
    const origin = 'https://jarvis.example';
    assert.equal(isApiRequestUrl('/api/chat-groq', origin), true);
    assert.equal(isApiRequestUrl('https://jarvis.example/api/search', origin), true);
    assert.equal(isApiRequestUrl('/api/favicon?domain=example.com', origin), true);
    assert.equal(isApiRequestUrl('https://evil.example/api/chat-groq', origin), false);
    assert.equal(isApiRequestUrl('https://api.example.com/data', origin), false);
    assert.equal(isApiRequestUrl('/styles.css', origin), false);
});

test('frontend: withAccessTokenHeaders attaches without mutating caller headers', () => {
    const init = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
    const next = withAccessTokenHeaders('/api/chat-groq', init, OWNER_TOKEN);
    assert.equal(new Headers(next.headers).get('x-jarvis-access-token'), OWNER_TOKEN);
    assert.equal(init.headers['x-jarvis-access-token'], undefined);
    assert.equal(withAccessTokenHeaders('/api/chat-groq', init, ''), init);
});

test('frontend: isAccessRequiredPayload recognises 401 and diagnostics-minimal', () => {
    assert.equal(isAccessRequiredPayload(401, { error: { code: 'access_required' } }), true);
    assert.equal(isAccessRequiredPayload(401, { error: { code: 'other' } }), false);
    assert.equal(isAccessRequiredPayload(200, { access: { required: true, authenticated: false } }), true);
    assert.equal(isAccessRequiredPayload(200, { access: { required: true, authenticated: true } }), false);
    assert.equal(isAccessRequiredPayload(200, { access: { unprotected: true } }), false);
});

test('frontend: interceptor attaches stored token only to API requests', async () => {
    const storage = fakeStorage();
    storage.setItem(ACCESS_TOKEN_STORAGE_KEY, OWNER_TOKEN);
    const seen = [];
    const client = createAccessTokenClient({ storage, origin: 'https://jarvis.example', documentRef: null, locationRef: null });
    const fetchFn = client.wrapFetch(async (url, init) => {
        seen.push([String(url), new Headers(init?.headers).get('x-jarvis-access-token')]);
        return jsonResponse(200, { ok: true });
    });
    await fetchFn('/api/chat-groq', { method: 'POST', headers: {}, body: '{}' });
    await fetchFn('https://evil.example/api/chat-groq', { method: 'POST' });
    await fetchFn('/api/diagnostics');
    assert.deepEqual(seen, [
        ['/api/chat-groq', OWNER_TOKEN],
        ['https://evil.example/api/chat-groq', null],
        ['/api/diagnostics', OWNER_TOKEN]
    ]);
});

test('frontend: 401 prompts once, stores token + cookie, retries once', async () => {
    const storage = fakeStorage();
    const cookies = [];
    const documentRef = {};
    Object.defineProperty(documentRef, 'cookie', { set: value => cookies.push(value), get: () => '' });
    let prompts = 0;
    let calls = 0;
    const client = createAccessTokenClient({
        storage,
        origin: 'https://jarvis.example',
        documentRef,
        locationRef: { protocol: 'https:', origin: 'https://jarvis.example' },
        promptFn: () => { prompts += 1; return OWNER_TOKEN; },
        notifyFn: () => {}
    });
    const fetchFn = client.wrapFetch(async (url, init) => {
        calls += 1;
        return new Headers(init?.headers).get('x-jarvis-access-token') === OWNER_TOKEN
            ? jsonResponse(200, { ok: true })
            : jsonResponse(401, { success: false, error: { code: 'access_required' } });
    });
    const response = await fetchFn('/api/search', { method: 'POST', headers: {}, body: '{}' });
    assert.equal(response.status, 200);
    assert.equal(prompts, 1);
    assert.equal(calls, 2);
    assert.equal(storage.getItem(ACCESS_TOKEN_STORAGE_KEY), OWNER_TOKEN);
    assert.match(cookies.at(-1), /jarvis_access_token=/);
    assert.match(cookies.at(-1), /SameSite=Lax/);
    assert.match(cookies.at(-1), /Secure/);
});

test('frontend: concurrent 401s share a single prompt', async () => {
    const storage = fakeStorage();
    let prompts = 0;
    const client = createAccessTokenClient({
        storage,
        origin: 'https://jarvis.example',
        documentRef: null,
        locationRef: null,
        promptFn: () => { prompts += 1; return OWNER_TOKEN; },
        notifyFn: () => {}
    });
    const fetchFn = client.wrapFetch(async (url, init) => (
        new Headers(init?.headers).get('x-jarvis-access-token') === OWNER_TOKEN
            ? jsonResponse(200, { ok: true })
            : jsonResponse(401, { success: false, error: { code: 'access_required' } })
    ));
    const [a, b] = await Promise.all([
        fetchFn('/api/chat-groq', { method: 'POST', body: '{}' }),
        fetchFn('/api/tts', { method: 'POST', body: '{}' })
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(prompts, 1);
});

test('frontend: cancelling the prompt suppresses re-prompting', async () => {
    const storage = fakeStorage();
    let prompts = 0;
    const client = createAccessTokenClient({
        storage,
        origin: 'https://jarvis.example',
        documentRef: null,
        locationRef: null,
        promptFn: () => { prompts += 1; return null; },
        notifyFn: () => {}
    });
    const fetchFn = client.wrapFetch(async () => jsonResponse(401, { success: false, error: { code: 'access_required' } }));
    assert.equal((await fetchFn('/api/chat-groq', { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await fetchFn('/api/chat-groq', { method: 'POST', body: '{}' })).status, 401);
    assert.equal(prompts, 1);
    assert.equal(storage.getItem(ACCESS_TOKEN_STORAGE_KEY), null);
});

test('frontend: wrong token notifies clearly and does not loop', async () => {
    const storage = fakeStorage();
    const notices = [];
    let calls = 0;
    const client = createAccessTokenClient({
        storage,
        origin: 'https://jarvis.example',
        documentRef: null,
        locationRef: null,
        promptFn: () => 'wrong-token',
        notifyFn: message => notices.push(message)
    });
    const fetchFn = client.wrapFetch(async () => {
        calls += 1;
        return jsonResponse(401, { success: false, error: { code: 'access_required' } });
    });
    const response = await fetchFn('/api/chat-groq', { method: 'POST', body: '{}' });
    assert.equal(response.status, 401);
    assert.equal(calls, 2);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /rejected/);
    assert.match(notices[0], /Settings/);
});

test('frontend: diagnostics minimal payload prompts once and retries for full payload', async () => {
    const storage = fakeStorage();
    let prompts = 0;
    const client = createAccessTokenClient({
        storage,
        origin: 'https://jarvis.example',
        documentRef: null,
        locationRef: null,
        promptFn: () => { prompts += 1; return OWNER_TOKEN; },
        notifyFn: () => {}
    });
    const fetchFn = client.wrapFetch(async (url, init) => (
        new Headers(init?.headers).get('x-jarvis-access-token') === OWNER_TOKEN
            ? jsonResponse(200, { ok: true, access: { required: true, authenticated: true }, diagnostics: { capabilities: {} } })
            : jsonResponse(200, { ok: true, health: 'ok', access: { required: true, authenticated: false, code: 'access_required' } })
    ));
    const response = await fetchFn('/api/diagnostics');
    const payload = await response.json();
    assert.equal(payload.access.authenticated, true);
    assert.equal(prompts, 1);
    assert.equal(client.state.serverAccess.authenticated, true);
});

test('getAccessGateStatus reports configured/unprotected without leaking tokens', () => {
    process.env.JARVIS_ACCESS_TOKEN = OWNER_TOKEN;
    const status = getAccessGateStatus(mockReq());
    assert.equal(status.configured, true);
    assert.equal(status.required, true);
    assert.equal(status.authenticated, false);
    assert.doesNotMatch(JSON.stringify(status), new RegExp(OWNER_TOKEN));
});
