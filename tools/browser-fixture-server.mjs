import { APPLICATION_CSP, SANDBOX_CSP } from '../app/security-policy.js';
import { MODEL_FILES } from '../app/recall-model.js';
// Deterministic browser-test backend. This file is never deployed as an API route.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
const directory = resolve('dist');
const vite = process.env.JARVIS_BROWSER_DEV === '1'
    ? await import('vite').then(({ createServer }) => createServer({ server: { middlewareMode: true, hmr: false } }))
    : null;
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css', '.json': 'application/json', '.woff2': 'font/woff2', '.png': 'image/png', '.svg': 'image/svg+xml' };
const capabilities = Object.fromEntries(['chat', 'search', 'vision', 'images', 'byok'].map(name => [name, { available: name !== 'byok', reasonCode: name === 'byok' ? 'persistent_keypair_required' : 'available' }]));
let failWorkerUpdate = false;
let originAvailable = true;
async function handleFixtureRequest(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/__test/origin-availability' && req.method === 'POST') {
        originAvailable = url.searchParams.get('online') === 'true';
        res.writeHead(204); return res.end();
    }
    if (!originAvailable) { req.socket.destroy(); return; }
    res.setHeader('Content-Security-Policy', url.pathname === '/code-sandbox.html' ? SANDBOX_CSP : APPLICATION_CSP);
    if (url.pathname === '/__test/recall-model.js') {
        res.writeHead(200, { 'content-type': 'text/javascript' });
        return res.end(await readFile(resolve('app/recall-model.js')));
    }
    const recallAsset = url.pathname.startsWith('/__test/recall-assets/') && url.pathname.slice('/__test/recall-assets/'.length);
    if (recallAsset && Object.hasOwn(MODEL_FILES, recallAsset)) {
        const bytes = await readFile(resolve('scratch/recall-test-model', recallAsset)).catch(() => null);
        if (!bytes) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'content-type': mime[extname(recallAsset)] || 'application/octet-stream' });
        return res.end(bytes);
    }
    if (url.pathname === '/__test/fail-worker-update') { failWorkerUpdate = true; res.writeHead(204); return res.end(); }
    if (url.pathname === '/sw.js' && failWorkerUpdate) {
        failWorkerUpdate = false;
        const worker = (await readFile(resolve(directory, 'sw.js'), 'utf8'))
            .replace(/const CACHE_NAME = .*?;/, "const CACHE_NAME = 'jarvis-cache-failed-fixture';")
            .replace(/const STATIC_ASSETS = \[[\s\S]*?\];/, "const STATIC_ASSETS = ['/missing-required-asset.js'];");
        res.writeHead(200, { 'content-type': 'text/javascript', 'service-worker-allowed': '/', 'cache-control': 'no-store' }); return res.end(worker);
    }
    if (url.pathname === '/api/diagnostics') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, diagnostics: { capabilities, model: { groqConfigured: true, byokSupported: false }, retrieval: { liveSearchEnabled: true } } }));
    }
    if (url.pathname === '/api/chat-groq') {
        if (req.method === 'HEAD') { res.writeHead(200); return res.end(); }
        let raw = ''; for await (const chunk of req) raw += chunk;
        let body; try { body = JSON.parse(raw); } catch { body = {}; }
        if (!body.stream) {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ success: true, response: 'Integral Substitution', intent: 'chat' }));
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        const send = (event, value) => { if (!res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`); };
        send('meta', { requestId: 'browser-fixture' });
        // The real server's semantic router decides self-location and
        // replies needsDeviceLocation with no answer text; the client
        // then renders the device location itself. Mirror that one
        // router decision for the deterministic fixture prompt.
        if (/^\s*where am i\??\s*$/i.test(body.message)) {
            send('done', { success: true, response: '', spokenSummary: '', needsDeviceLocation: true, intent: 'self_location', provider: 'device_location', modelUsed: '', completionStatus: 'complete' });
            res.end();
            return;
        }
        if (/frame sampling fixture/i.test(body.message)) {
            const pieces = ['## Motion fixture\n\nWorld', ' War and com', 'merce.\n\n- First point\n',
                '  - Nested point\n\n', '  1. Numbered detail\n\n', '> A block quote.\n\n',
                '| Label | Value |\n| --- | --- |\n', '| Angle | 45 |\n\n', '$$\\frac{1}{', '2}$$\n\n',
                '```js\nconst value = ', '2;\n```\n\n', 'Inline $x^2$', ' stays mounted.\n\n', 'A final line 🌍.'];
            const timer = setInterval(() => {
                if (index < pieces.length) { send('delta', { text: pieces[index++] }); return; }
                clearInterval(timer);
                send('done', { response: pieces.join(''), completionStatus: 'complete', provider: 'fixture', modelUsed: 'fixture' });
                res.end();
            }, 72);
            let index = 0;
            res.on('close', () => clearInterval(timer));
            return;
        }
        const text = /stop fixture/i.test(body.message) ? 'A partial answer that can be stopped.' : String.raw`Use the substitution $t=\arctan x$. Then $dx/(1+x^2)=dt$.

$$I=\int_0^{\pi/4}\ln(1+\tan t)\,dt=\frac{\pi\ln 2}{8}.$$

The exact answer is $\frac{\pi\ln 2}{8}$.`;
        send('delta', { text: text.slice(0, 24) });
        const timer = setTimeout(() => {
            send('delta', { text: text.slice(24) });
            send('done', { success: true, response: text, intent: 'chat', provider: 'fixture', modelUsed: 'fixture' });
            res.end();
        }, /stop fixture/i.test(body.message) ? 5000 : 150);
        res.on('close', () => clearTimeout(timer));
        return;
    }
    if (url.pathname === '/api/favicon') {
        const domain = String(url.searchParams.get('domain') || 'S').replace(/^www\./i, '');
        const letter = (domain.charAt(0) || 'S').replace(/[^a-z0-9]/i, '').toUpperCase() || 'S';
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="16" fill="#0284c7"/><text x="50%" y="54%" font-family="system-ui,sans-serif" font-size="18" font-weight="700" fill="#ffffff" dominant-baseline="central" text-anchor="middle">${letter}</text></svg>`;
        res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=60' });
        return res.end(svg);
    }
    if (url.pathname.startsWith('/api/')) { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"success":false,"error":{"code":"fixture_unavailable"}}'); }
    if (vite && url.pathname === '/converse-vad-worklet.js') {
        const contents = await readFile(resolve('app/converse-vad-worklet.js'));
        res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' });
        return res.end(contents);
    }
    if (vite) return vite.middlewares(req, res, () => { res.writeHead(404); res.end(); });
    const path = resolve(directory, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    if (!path.startsWith(directory + sep)) { res.writeHead(403); return res.end(); }
    try {
        const contents = await readFile(path);
        const compress = /\.(?:js|mjs|css|html)$/.test(path) && /gzip/.test(req.headers['accept-encoding'] || '');
        res.writeHead(200, { 'content-type': mime[extname(path)] || 'application/octet-stream', ...(compress ? { 'content-encoding': 'gzip', vary: 'Accept-Encoding' } : {}) });
        res.end(compress ? gzipSync(contents) : contents);
    } catch { res.writeHead(404); res.end(); }
}

const server = http.createServer((req, res) => {
    handleFixtureRequest(req, res).catch(error => {
        // Stop and navigation can cancel a streamed POST while its body is still arriving.
        if (req.aborted && ['ECONNRESET', 'ERR_STREAM_PREMATURE_CLOSE', 'ABORT_ERR'].includes(error?.code)) return;
        console.error('[browser-fixture] Request failed:', error);
        if (res.destroyed || res.writableEnded) return;
        if (res.headersSent) { res.destroy(); return; }
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: { code: 'fixture_request_failed' } }));
    });
});
server.listen(vite ? 4174 : 4173, '127.0.0.1');
