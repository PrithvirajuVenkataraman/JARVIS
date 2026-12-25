/**
 * Public-access regression tests.
 *
 * JARVIS is for everyone: user-facing routes never require a token, a stale
 * JARVIS_ACCESS_TOKEN in the environment is ignored, and the app never asks
 * for or stores one. Only full diagnostics (JARVIS_ADMIN_TOKEN) and MCP
 * (JARVIS_MCP_TOKEN) may be gated, and only when those tokens are configured.
 * Per-IP rate limits, CORS, payload caps and favicon SSRF hardening stay.
 */
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
    applyApiSecurity,
    getGateStatus,
    isMcpRequestBody,
    timingSafeTokenEqual
} from '../api/_lib/security.js';
import diagnosticsHandler from '../api/diagnostics.js';
import faviconHandler, { validateFaviconDomain, fetchUpstreamFavicon } from '../api/_lib/favicon.js';
import searchHandler from '../api/search.js';

const STALE_TOKEN = 'stale-owner-token-that-must-be-ignored';
const ADMIN_TOKEN = 'admin-token-for-full-diagnostics';
const MCP_TOKEN = 'mcp-token-for-developer-clients';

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

const ENV_NAMES = ['JARVIS_ACCESS_TOKEN', 'JARVIS_ADMIN_TOKEN', 'JARVIS_MCP_TOKEN'];
const savedEnv = {};
beforeEach(() => {
    for (const name of ENV_NAMES) {
        savedEnv[name] = process.env[name];
        delete process.env[name];
    }
});
afterEach(() => {
    for (const name of ENV_NAMES) {
        if (savedEnv[name] === undefined) delete process.env[name];
        else process.env[name] = savedEnv[name];
    }
});

test('public routes need no token, even with a stale JARVIS_ACCESS_TOKEN set', () => {
    process.env.JARVIS_ACCESS_TOKEN = STALE_TOKEN;
    for (const headers of [{}, { 'x-jarvis-access-token': 'wrong' }, { authorization: 'Bearer wrong' }]) {
        const { res, result } = guard(mockReq({ headers }));
        assert.equal(result.handled, false);
        assert.equal(result.access.public, true);
        assert.equal(result.access.required, false);
        assert.equal(res.headers['x-jarvis-access-required'], undefined);
    }
});

test('public route files do not opt into any token gate', () => {
    // Chat/search/STT/TTS/vision/ingest/extract/facts/markets/rank/verify/
    // feedback/quality/favicon must stay public; only search may gate the
    // MCP-shaped subset, and diagnostics only reports admin status.
    const publicFiles = [
        'api/chat-groq.js', 'api/stt.js', 'api/tts.js', 'api/vision.js',
        'api/ingest-attachment.js', 'api/_lib/crawl4ai-client.js',
        'api/_lib/current-facts.js', 'api/_lib/markets.js',
        'api/_lib/rank-texts.js', 'api/_lib/verify.js',
        'api/_lib/feedback-handler.js', 'api/_lib/quality-evaluation.js',
        'api/_lib/favicon.js'
    ];
    for (const file of publicFiles) {
        const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
        assert.doesNotMatch(source, /gate:\s*'(mcp|admin)/, file);
        assert.doesNotMatch(source, /JARVIS_ACCESS_TOKEN/, file);
    }
    const searchSource = fs.readFileSync(new URL('../api/search.js', import.meta.url), 'utf8');
    assert.match(searchSource, /gate: isMcpRequestBody\(req\.body\) \? 'mcp' : 'public'/);
});

test('OPTIONS preflight and HEAD never require a token', () => {
    process.env.JARVIS_MCP_TOKEN = MCP_TOKEN;
    for (const method of ['OPTIONS', 'HEAD']) {
        const res = mockRes();
        const result = applyApiSecurity(mockReq({ method }), res, { methods: ['POST'], routeKey: 'preflight', gate: 'mcp' });
        assert.equal(result.handled, true);
        assert.equal(res.statusCode, 200);
    }
});

test('MCP is open when JARVIS_MCP_TOKEN is unset, stale access token ignored', async () => {
    process.env.JARVIS_ACCESS_TOKEN = STALE_TOKEN;
    const res = mockRes();
    await searchHandler(mockReq({
        url: '/api/search',
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }
    }), res);
    assert.equal(res.statusCode, 200);
    assert.ok(Array.isArray(res.body.result.tools));
    assert.ok(res.body.result.tools.length > 0);
});

test('MCP token gates MCP only when configured; public routes stay open', async () => {
    process.env.JARVIS_ACCESS_TOKEN = STALE_TOKEN;
    process.env.JARVIS_MCP_TOKEN = MCP_TOKEN;
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

    const missing = mockRes();
    await searchHandler(mockReq({ url: '/api/search', body }), missing);
    assert.equal(missing.statusCode, 401);
    assert.equal(missing.body.error.code, 'mcp_token_required');

    for (const headers of [
        { authorization: `Bearer ${MCP_TOKEN}` },
        { 'x-jarvis-mcp-token': MCP_TOKEN },
        { 'x-jarvis-access-token': MCP_TOKEN } // legacy presentation header
    ]) {
        const ok = mockRes();
        await searchHandler(mockReq({ url: '/api/search', body, headers }), ok);
        assert.equal(ok.statusCode, 200, JSON.stringify(headers));
    }

    // The stale owner token does not unlock MCP, and the MCP token is not
    // needed (or consulted) for public routes.
    const stale = mockRes();
    await searchHandler(mockReq({ url: '/api/search', body, headers: { authorization: `Bearer ${STALE_TOKEN}` } }), stale);
    assert.equal(stale.statusCode, 401);
    assert.equal(guard(mockReq()).result.handled, false);
    assert.equal(guard(mockReq(), { gate: 'mcp' }).result.handled, true);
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
    assert.equal(timingSafeTokenEqual(ADMIN_TOKEN, ADMIN_TOKEN), true);
    assert.equal(timingSafeTokenEqual('wrong', ADMIN_TOKEN), false);
    assert.equal(timingSafeTokenEqual(`${ADMIN_TOKEN}x`, ADMIN_TOKEN), false);
    assert.equal(timingSafeTokenEqual('', ADMIN_TOKEN), false);
    assert.equal(timingSafeTokenEqual(ADMIN_TOKEN, ''), false);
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
    assert.ok(second.headers['retry-after']);
    assert.match(second.body.error.message, /wait about \d+ seconds?/);
    assert.equal(second.body.retryAfterSeconds, Number(second.headers['retry-after']));
    // A different bucket for the same IP is unaffected.
    const other = mockRes();
    assert.equal(applyApiSecurity(mockReq({ ip }), other, { methods: ['POST'], routeKey: 'other-bucket', rateLimit: { max: 1 } }).handled, false);
    const diagnosticsSource = fs.readFileSync(new URL('../api/diagnostics.js', import.meta.url), 'utf8');
    assert.match(diagnosticsSource, /routeKey: 'diagnostics'/);
    assert.doesNotMatch(diagnosticsSource, /rateLimit: \{ key:/);
});

test('diagnostics: public health + capability subset, no token, no warnings', async () => {
    process.env.JARVIS_ACCESS_TOKEN = STALE_TOKEN;
    const res = mockRes();
    await diagnosticsHandler(mockReq({ method: 'GET', url: '/api/diagnostics', headers: {} }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.health, 'ok');
    assert.deepEqual(res.body.access, { public: true, adminConfigured: false, adminAuthenticated: false });
    // App-needed public subset is present...
    assert.ok(res.body.diagnostics.capabilities);
    assert.ok('byokPublicKey' in res.body.diagnostics.model);
    assert.equal(typeof res.body.diagnostics.retrieval.liveSearchEnabled, 'boolean');
    // ...but admin detail is not, and nothing warns about being unprotected.
    assert.equal(res.body.diagnostics.tokenBudget, undefined);
    assert.equal(res.body.diagnostics.costControls, undefined);
    assert.equal(res.body.diagnostics.integrations, undefined);
    assert.equal(res.body.diagnostics.retrieval.exaConfigured, undefined);
    assert.doesNotMatch(JSON.stringify(res.body), /unprotected|access_required|JARVIS_ACCESS_TOKEN/);
});

test('diagnostics: full payload only with JARVIS_ADMIN_TOKEN', async () => {
    process.env.JARVIS_ADMIN_TOKEN = ADMIN_TOKEN;
    process.env.JARVIS_ACCESS_TOKEN = STALE_TOKEN;
    for (const headers of [{}, { 'x-jarvis-admin-token': 'wrong' }, { authorization: `Bearer ${STALE_TOKEN}` }]) {
        const res = mockRes();
        await diagnosticsHandler(mockReq({ method: 'GET', url: '/api/diagnostics', headers }), res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.access.adminConfigured, true);
        assert.equal(res.body.access.adminAuthenticated, false);
        assert.equal(res.body.diagnostics.tokenBudget, undefined);
        assert.ok(res.body.diagnostics.capabilities);
    }
    for (const headers of [
        { 'x-jarvis-admin-token': ADMIN_TOKEN },
        { authorization: `Bearer ${ADMIN_TOKEN}` }
    ]) {
        const res = mockRes();
        await diagnosticsHandler(mockReq({ method: 'GET', url: '/api/diagnostics', headers }), res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.access.adminAuthenticated, true);
        assert.ok(res.body.diagnostics.capabilities);
        assert.ok(res.body.diagnostics.tokenBudget);
        assert.ok(res.body.diagnostics.costControls);
    }
});

test('getGateStatus: public scope ignores env, admin/mcp report without leaking', () => {
    process.env.JARVIS_ACCESS_TOKEN = STALE_TOKEN;
    process.env.JARVIS_ADMIN_TOKEN = ADMIN_TOKEN;
    assert.deepEqual(getGateStatus(mockReq()), { scope: 'public', public: true, configured: false, required: false, authenticated: false });
    const admin = getGateStatus(mockReq(), 'admin');
    assert.equal(admin.configured, true);
    assert.equal(admin.authenticated, false);
    assert.doesNotMatch(JSON.stringify(admin), new RegExp(ADMIN_TOKEN));
    const mcp = getGateStatus(mockReq(), 'mcp');
    assert.equal(mcp.configured, false);
    assert.equal(mcp.required, false);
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

test('favicon: public with no token, even with stale JARVIS_ACCESS_TOKEN set', async () => {
    process.env.JARVIS_ACCESS_TOKEN = STALE_TOKEN;
    const res = mockRes();
    await faviconHandler(mockReq({ method: 'GET', url: '/api/favicon?domain=public.example.com', headers: {} }), res, { fetchFn: pngFetch() });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'image/png');
    assert.equal(res.headers['cache-control'], 'no-store', 'realtime policy: favicon never cached');
    assert.ok(res.headers['x-ratelimit-limit']);
});

test('favicon: private domain rejected with 400, rate limit returns friendly 429', async () => {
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
    assert.match(last.body.error.message, /wait about \d+ seconds?/);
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
// Frontend: no token prompt, storage or attachment anywhere
// ---------------------------------------------------------------------------

test('frontend: access-token module, prompt, settings card and wiring are gone', () => {
    assert.equal(fs.existsSync(new URL('../app/access-token.js', import.meta.url)), false);
    const read = file => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    for (const file of [
        'app/bootstrap.js', 'app/api-client.js', 'app/attachments.js',
        'app/legacy-runtime.js', 'app/features/settings-runtime.js'
    ]) {
        const source = read(file);
        assert.doesNotMatch(source, /JarvisAccessToken|access-token-input|installAccessToken|access_required/, file);
        assert.doesNotMatch(source, /JARVIS_ACCESS_TOKEN/, file);
    }
    // Bootstrap only cleans up a token saved by older versions.
    assert.match(read('app/bootstrap.js'), /localStorage\.removeItem\('jarvis_access_token'\)/);
    assert.doesNotMatch(read('app/attachments.js'), /jarvis_access_token/);
    // Friendly shared-limit message instead of a token prompt on 429.
    assert.match(read('app/api-client.js'), /shared free limits/);
});

test('batch5: body cap measures the actual body, never Content-Length', () => {
    // A tiny declared length must not hide a huge parsed body.
    const lying = mockRes();
    const big = applyApiSecurity(mockReq({
        headers: { 'content-length': '2' },
        body: { query: 'x'.repeat(5000) }
    }), lying, { methods: ['POST'], routeKey: `body-lie-${nextIp()}`, maxBodyBytes: 1024 });
    assert.equal(big.handled, true);
    assert.equal(lying.statusCode, 413);
    assert.equal(lying.body.error.code, 'request_too_large');
    // A huge declared length must not reject a small actual body either.
    const honest = mockRes();
    const small = applyApiSecurity(mockReq({
        headers: { 'content-length': '99999999' },
        body: { query: 'hi' }
    }), honest, { methods: ['POST'], routeKey: `body-honest-${nextIp()}`, maxBodyBytes: 1024 });
    assert.equal(small.handled, false);
});

test('batch5: IPv6 clients share a /64 rate-limit bucket', () => {
    const routeKey = `v6-${nextIp()}`;
    const first = mockRes();
    assert.equal(applyApiSecurity(mockReq({ ip: '2001:db8:1:2::1' }), first,
        { methods: ['POST'], routeKey, rateLimit: { max: 1 } }).handled, false);
    // Rotating the interface ID inside the same /64 mints no fresh bucket.
    const rotated = mockRes();
    assert.equal(applyApiSecurity(mockReq({ ip: '2001:db8:1:2:ffff::99' }), rotated,
        { methods: ['POST'], routeKey, rateLimit: { max: 1 } }).handled, true);
    assert.equal(rotated.statusCode, 429);
    // A different /64 is a different client.
    const other = mockRes();
    assert.equal(applyApiSecurity(mockReq({ ip: '2001:db8:1:3::1' }), other,
        { methods: ['POST'], routeKey, rateLimit: { max: 1 } }).handled, false);
});

test('batch5: anonymous MCP web_search stays open but stricter; authenticated keeps normal limit', async () => {
    const ip = `198.51.100.${(ipCounter % 200) + 1}-anon-mcp`;
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'web_search', arguments: {} } };
    let last;
    for (let i = 0; i < 11; i++) {
        last = mockRes();
        await searchHandler(mockReq({ url: '/api/search', body, ip }), last);
        if (i < 10) assert.notEqual(last.statusCode, 429, `anon call ${i + 1} must stay open`);
    }
    assert.equal(last.statusCode, 429);
    assert.equal(last.body.error.code, 'rate_limited');

    process.env.JARVIS_MCP_TOKEN = MCP_TOKEN;
    const authIp = `198.51.100.${(ipCounter % 200) + 1}-auth-mcp`;
    for (let i = 0; i < 11; i++) {
        last = mockRes();
        await searchHandler(mockReq({
            url: '/api/search', body, ip: authIp,
            headers: { authorization: `Bearer ${MCP_TOKEN}` }
        }), last);
        assert.notEqual(last.statusCode, 429, `authenticated call ${i + 1} uses the normal limit`);
    }
});

test('batch5: Gemini keys travel in x-goog-api-key header, never the URL query', async () => {
    const fsPromises = await import('node:fs/promises');
    const files = [
        'api/search.js', 'api/chat-groq.js', 'api/vision.js', 'api/tts.js',
        'api/_lib/attachment-ingest.js', 'api/_lib/media-verifier.js',
        'api/_lib/prompt-cache.js', 'api/_lib/query-rewriter.js',
        'api/_lib/research-model.js', 'api/_lib/vision-extract.js',
        'api/_lib/llm-router.js', 'api/_lib/provider-transport.js'
    ];
    for (const file of files) {
        const source = await fsPromises.readFile(new URL(`../${file}`, import.meta.url), 'utf8');
        assert.doesNotMatch(source, /[?&]key=/, `${file} must not put a key in a URL query`);
        if (file !== 'api/_lib/provider-transport.js') {
            assert.match(source, /x-goog-api-key/, `${file} sends the Gemini key as a header`);
        }
    }
    const { generationRequest } = await import('../api/_lib/provider-transport.js');
    const fromHeader = generationRequest(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent',
        { method: 'POST', headers: { 'x-goog-api-key': 'header-key' }, body: '{}' }
    );
    assert.equal(fromHeader.credential, 'header-key');
    const fromQuery = generationRequest(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent?key=query-key',
        { method: 'POST', headers: {}, body: '{}' }
    );
    assert.equal(fromQuery.credential, '', 'query-string keys are no longer read');
});

test('batch5: search query plaintext never reaches telemetry/cache logs or reports', async () => {
    const { createSearchTelemetryTracker, queryFingerprint } = await import('../api/_lib/search-telemetry.js');
    const { getSearchResponseCache, setSearchResponseCache, clearSearchResponseCache } =
        await import('../api/_lib/search-response-cache.js');
    const secretQuery = 'my private medical question xyzzy';
    const tracker = createSearchTelemetryTracker(secretQuery, { observability: true });
    tracker.startProvider('duckduckgo');
    tracker.finishProvider('duckduckgo', { resultCount: 1, status: 200 });
    assert.doesNotMatch(JSON.stringify(tracker.getReport()), /xyzzy|medical/);
    assert.match(queryFingerprint(secretQuery), /^q#[0-9a-f]{12} len=\d+$/);

    clearSearchResponseCache();
    const lines = [];
    const originalLog = console.log;
    console.log = (...args) => lines.push(args.join(' '));
    try {
        tracker.logReport();
        getSearchResponseCache('batch5-key', secretQuery, { responseCache: true });
        setSearchResponseCache('batch5-key', { results: [] }, { responseCache: true });
        getSearchResponseCache('batch5-key', secretQuery, { responseCache: true });
    } finally {
        console.log = originalLog;
        clearSearchResponseCache();
    }
    assert.ok(lines.length >= 1, 'telemetry report logged; cache emits no logs because it is disabled');
    assert.doesNotMatch(lines.join('\n'), /xyzzy|medical/);
});
