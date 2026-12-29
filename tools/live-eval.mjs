#!/usr/bin/env node
/**
 * Standalone live golden-eval benchmark for JARVIS (not wired into PR CI or prod).
 *
 * Usage:
 *   node tools/live-eval.mjs
 *   node tools/live-eval.mjs --base-url https://jarvisjr.vercel.app --only india_news,vision_ocr
 *   JARVIS_BASE_URL=http://localhost:3000 node tools/live-eval.mjs --json
 */
import { deflateSync } from 'node:zlib';

const DEFAULT_BASE_URL = 'https://jarvisjr.vercel.app';
const DEFAULT_TIMEOUT_MS = 55_000;

function parseArgs(argv) {
    const opts = {
        baseUrl: process.env.JARVIS_BASE_URL || DEFAULT_BASE_URL,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        only: null,
        json: false
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--base-url' && argv[i + 1]) {
            opts.baseUrl = argv[++i];
        } else if (arg === '--timeout-ms' && argv[i + 1]) {
            const n = Number(argv[++i]);
            if (Number.isFinite(n) && n > 0) opts.timeoutMs = n;
        } else if (arg === '--only' && argv[i + 1]) {
            opts.only = new Set(argv[++i].split(',').map(s => s.trim()).filter(Boolean));
        } else if (arg === '--json') {
            opts.json = true;
        }
    }
    opts.baseUrl = String(opts.baseUrl).replace(/\/+$/, '');
    return opts;
}

// 5x7 bitmap glyphs for synthetic OCR probe ("JARVIS 42")
const GLYPHS = {
    J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
    A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
    R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
    V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
    I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
    S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
    '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
    '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
    ' ': ['000', '000', '000', '000', '000', '000', '000']
};

function crc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        crc ^= buf[i];
        for (let b = 0; b < 8; b++) {
            crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
        }
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createSyntheticTextPngBase64(text = 'JARVIS 42', scale = 4, pad = 16) {
    const glyphRows = 7;
    const cols = [];
    for (const ch of text) {
        const g = GLYPHS[ch] || GLYPHS[' '];
        for (let c = 0; c < g[0].length; c++) {
            cols.push(g.map(row => row[c] === '1'));
        }
        cols.push(new Array(glyphRows).fill(false));
    }
    const width = pad * 2 + cols.length * scale;
    const height = pad * 2 + glyphRows * scale;
    const stride = width * 3 + 1;
    const raw = Buffer.alloc(stride * height, 255);
    for (let y = 0; y < height; y++) {
        raw[y * stride] = 0; // filter byte: None
    }
    for (let cx = 0; cx < cols.length; cx++) {
        for (let cy = 0; cy < glyphRows; cy++) {
            if (!cols[cx][cy]) continue;
            for (let sy = 0; sy < scale; sy++) {
                const py = pad + cy * scale + sy;
                for (let sx = 0; sx < scale; sx++) {
                    const px = pad + cx * scale + sx;
                    const off = py * stride + 1 + px * 3;
                    raw[off] = 17;
                    raw[off + 1] = 24;
                    raw[off + 2] = 39;
                }
            }
        }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    const png = Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', deflateSync(raw)),
        pngChunk('IEND', Buffer.alloc(0))
    ]);
    return png.toString('base64');
}

function parseSseEvents(rawText) {
    const events = [];
    const blocks = String(rawText || '').split(/\r?\n\r?\n/);
    for (const block of blocks) {
        if (!block.trim() || block.startsWith(':')) continue;
        let event = 'message';
        const dataLines = [];
        for (const line of block.split(/\r?\n/)) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (!dataLines.length) continue;
        const dataRaw = dataLines.join('\n');
        try {
            events.push({ event, data: JSON.parse(dataRaw) });
        } catch {
            events.push({ event, data: dataRaw });
        }
    }
    return events;
}

function analyzeAnswer(text) {
    const body = String(text || '');
    const words = body.trim() ? body.trim().split(/\s+/).length : 0;
    const lines = body.split(/\r?\n/);
    const bulletLines = lines.filter(l => /^\s*(?:[-*]|\d+[.)])\s+/.test(l));
    const boldHeadlines = bulletLines.filter(l => /^\s*(?:[-*]|\d+[.)])\s+\*\*[^*]{4,}\*\*/.test(l)).length;
    let maxBulletCites = 0;
    for (const line of bulletLines) {
        const cites = line.match(/\[\d+\]/g) || [];
        if (cites.length > maxBulletCites) maxBulletCites = cites.length;
    }
    const hasEmDash = body.includes('\u2014');
    const isUnavailable = /\b(?:answer (?:service )?is (?:temporarily )?unavailable|an answer was unavailable|could not verify the background details from the qualifying search results|research request was interrupted before enough evidence)/i.test(body);
    return {
        words,
        bullets: bulletLines.length,
        boldHeadlines,
        maxBulletCites,
        hasEmDash,
        isUnavailable
    };
}

function buildProbes(ocrPngBase64) {
    return [
        {
            id: 'india_news',
            endpoint: '/api/search',
            body: { query: 'Latest India news today', stream: true },
            check: (r) => {
                const issues = [];
                if (r.isUnavailable) issues.push('unavailable');
                if (r.bullets < 5) issues.push(`bullets<5 (${r.bullets})`);
                if (r.boldHeadlines < 5) issues.push(`boldHeadlines<5 (${r.boldHeadlines})`);
                if (r.maxBulletCites > 1) issues.push(`maxBulletCites>1 (${r.maxBulletCites})`);
                if (r.hasEmDash) issues.push('em_dash');
                return issues;
            }
        },
        {
            id: 'broad_topic',
            endpoint: '/api/search',
            body: { query: 'Give me some latest updates on agricultural microbiology', stream: true },
            check: (r) => {
                const issues = [];
                if (r.isUnavailable) issues.push('unavailable');
                if (r.words < 60 && r.bullets < 3) issues.push(`thin (${r.words}w/${r.bullets}b)`);
                if (r.hasEmDash) issues.push('em_dash');
                return issues;
            }
        },
        {
            id: 'person_bio_news',
            endpoint: '/api/search',
            body: { query: 'Who is Sundar Pichai and what is his latest news', stream: true },
            check: (r) => {
                const issues = [];
                if (r.isUnavailable) issues.push('unavailable');
                if (r.words < 60 && r.bullets < 3) issues.push(`thin (${r.words}w/${r.bullets}b)`);
                if (!/google|alphabet/i.test(r.text)) issues.push('missing_role_fact');
                if (r.hasEmDash) issues.push('em_dash');
                return issues;
            }
        },
        {
            id: 'space_missions',
            endpoint: '/api/search',
            body: { query: 'Latest space missions and rocket launches', stream: true },
            check: (r) => {
                const issues = [];
                if (r.isUnavailable) issues.push('unavailable');
                if (r.words < 50 && r.bullets < 2) issues.push(`thin (${r.words}w/${r.bullets}b)`);
                if (/complete catalog of/i.test(r.text)) issues.push('catalog_boilerplate');
                if (r.hasEmDash) issues.push('em_dash');
                return issues;
            }
        },
        {
            id: 'tickets_hours',
            endpoint: '/api/search',
            body: { query: 'Taj Mahal opening closing time and ticket price', stream: true },
            check: (r) => {
                const issues = [];
                if (r.isUnavailable) issues.push('unavailable');
                if (r.words < 40) issues.push(`thin (${r.words}w)`);
                if (/pick a date to see/i.test(r.text)) issues.push('widget_boilerplate');
                if (r.hasEmDash) issues.push('em_dash');
                return issues;
            }
        },
        {
            id: 'famous_food',
            endpoint: '/api/search',
            body: { query: 'Famous food at Vidyarthi Bhavan Bengaluru', stream: true },
            check: (r) => {
                const issues = [];
                if (r.isUnavailable) issues.push('unavailable');
                if (r.words < 35) issues.push(`thin (${r.words}w)`);
                if (!/dosa/i.test(r.text)) issues.push('missing_signature_dish');
                if (r.hasEmDash) issues.push('em_dash');
                return issues;
            }
        },
        {
            id: 'ev_comparison',
            endpoint: '/api/search',
            body: { query: 'Compare Mahindra BE 6 vs Tata Curvv EV specs and price', stream: true },
            check: (r) => {
                const issues = [];
                if (r.isUnavailable) issues.push('unavailable');
                if (r.words < 60) issues.push(`thin (${r.words}w)`);
                if (!/be\s*6/i.test(r.text)) issues.push('missing_subject_a');
                if (!/curvv/i.test(r.text)) issues.push('missing_subject_b');
                if (r.hasEmDash) issues.push('em_dash');
                return issues;
            }
        },
        {
            id: 'birth_death',
            endpoint: '/api/search',
            body: { query: 'APJ Abdul Kalam birth and death date', stream: true },
            check: (r) => {
                const issues = [];
                if (r.isUnavailable) issues.push('unavailable');
                if (!/1931/.test(r.text)) issues.push('missing_birth_year');
                if (!/2015/.test(r.text)) issues.push('missing_death_year');
                if (r.hasEmDash) issues.push('em_dash');
                return issues;
            }
        },
        {
            id: 'vision_ocr',
            endpoint: '/api/vision',
            body: {
                task: 'ocr',
                prompt: 'Extract all text from this image.',
                mimeType: 'image/png',
                imageBase64: ocrPngBase64
            },
            check: (r) => {
                const issues = [];
                if (r.isUnavailable) issues.push('unavailable');
                if (!r.text.trim()) issues.push('empty_ocr');
                if (!/jarvis|42/i.test(r.text)) issues.push('ocr_missed_text');
                return issues;
            }
        },
        {
            id: 'chat_ocr',
            endpoint: '/api/chat-groq',
            body: {
                message: 'Extract all text from this image.',
                images: [{ base64: ocrPngBase64, mimeType: 'image/png', name: 'probe.png' }]
            },
            check: (r) => {
                const issues = [];
                if (r.isUnavailable) issues.push('unavailable');
                if (!r.text.trim()) issues.push('empty_ocr');
                if (!/jarvis|42/i.test(r.text)) issues.push('ocr_missed_text');
                if (r.hasEmDash) issues.push('em_dash');
                return issues;
            }
        }
    ];
}

async function runProbe(baseUrl, probe, timeoutMs) {
    const startedAt = Date.now();
    const url = `${baseUrl}${probe.endpoint}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`timeout_${timeoutMs}ms`)), timeoutMs);

    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(probe.body),
            signal: controller.signal
        });
        const contentType = res.headers.get('content-type') || '';
        const raw = await res.text();
        const latencyMs = Date.now() - startedAt;

        let text = '';
        let verified = null;
        let answerStatus = '';
        let sourcesCount = 0;
        let model = '';
        let provider = '';
        let doneSuccess = null;

        if (contentType.includes('text/event-stream')) {
            const events = parseSseEvents(raw);
            let streamed = '';
            let doneData = null;
            for (const ev of events) {
                if ((ev.event === 'token' || ev.event === 'delta') && ev.data && typeof ev.data === 'object') {
                    streamed += String(ev.data.token || ev.data.delta || ev.data.text || '');
                } else if (ev.event === 'done' && ev.data && typeof ev.data === 'object') {
                    doneData = ev.data;
                }
            }
            text = String(doneData?.content || doneData?.response || streamed || '');
            verified = typeof doneData?.verified === 'boolean' ? doneData.verified : null;
            answerStatus = String(doneData?.answerStatus || '');
            sourcesCount = Array.isArray(doneData?.sources) ? doneData.sources.length : 0;
            model = String(doneData?.modelUsed || doneData?.model || '');
            provider = String(doneData?.provider || '');
            doneSuccess = typeof doneData?.success === 'boolean' ? doneData.success : null;
        } else {
            let parsed = null;
            try { parsed = JSON.parse(raw); } catch { parsed = null; }
            text = String(
                parsed?.text ||
                parsed?.response ||
                parsed?.message ||
                parsed?.content ||
                parsed?.extractedText ||
                ''
            );
            model = String(parsed?.modelUsed || parsed?.model || '');
            provider = String(parsed?.provider || '');
            doneSuccess = typeof parsed?.success === 'boolean' ? parsed.success : null;
        }

        const metrics = analyzeAnswer(text);
        const result = {
            id: probe.id,
            endpoint: probe.endpoint,
            status: res.status,
            latencyMs,
            ...metrics,
            sources: sourcesCount,
            verified,
            answerStatus,
            model,
            provider,
            text
        };

        const issues = [];
        if (res.status < 200 || res.status >= 300) issues.push(`http_${res.status}`);
        if (doneSuccess === false && !text) issues.push('done_failed');
        issues.push(...probe.check(result));

        return {
            ...result,
            pass: issues.length === 0,
            issues,
            preview: text.replace(/\s+/g, ' ').trim().slice(0, 120)
        };
    } catch (err) {
        return {
            id: probe.id,
            endpoint: probe.endpoint,
            status: 0,
            latencyMs: Date.now() - startedAt,
            words: 0,
            bullets: 0,
            boldHeadlines: 0,
            maxBulletCites: 0,
            hasEmDash: false,
            isUnavailable: false,
            sources: 0,
            verified: null,
            answerStatus: 'error',
            model: '',
            provider: '',
            pass: false,
            issues: [String(err?.message || err)],
            preview: ''
        };
    } finally {
        clearTimeout(timer);
    }
}

function percentile(values, p) {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx];
}

function printTable(results, baseUrl) {
    console.log(`\nJARVIS Live Eval -> ${baseUrl}\n`);
    const header = [
        'PROBE'.padEnd(16),
        'PASS'.padEnd(5),
        'HTTP'.padEnd(5),
        'LATENCY'.padEnd(9),
        'W/B/BH'.padEnd(11),
        'CITE'.padEnd(5),
        'EM'.padEnd(3),
        'UNAV'.padEnd(5),
        'SRC'.padEnd(4),
        'VER'.padEnd(5),
        'ISSUES'
    ].join(' ');
    console.log(header);
    console.log('-'.repeat(header.length + 18));
    for (const r of results) {
        const line = [
            r.id.padEnd(16),
            (r.pass ? 'PASS' : 'FAIL').padEnd(5),
            String(r.status).padEnd(5),
            `${(r.latencyMs / 1000).toFixed(1)}s`.padEnd(9),
            `${r.words}/${r.bullets}/${r.boldHeadlines}`.padEnd(11),
            String(r.maxBulletCites).padEnd(5),
            (r.hasEmDash ? 'Y' : 'N').padEnd(3),
            (r.isUnavailable ? 'Y' : 'N').padEnd(5),
            String(r.sources).padEnd(4),
            (r.verified === null ? '-' : (r.verified ? 'Y' : 'N')).padEnd(5),
            r.issues.join(', ') || 'ok'
        ].join(' ');
        console.log(line);
    }
    const passed = results.filter(r => r.pass).length;
    const latencies = results.map(r => r.latencyMs);
    const avg = latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : 0;
    console.log('\nSummary:', {
        passed,
        failed: results.length - passed,
        total: results.length,
        avgMs: Math.round(avg),
        p50Ms: percentile(latencies, 50),
        p95Ms: percentile(latencies, 95)
    });
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const ocrPngBase64 = createSyntheticTextPngBase64('JARVIS 42');
    const allProbes = buildProbes(ocrPngBase64);
    const probes = opts.only ? allProbes.filter(p => opts.only.has(p.id)) : allProbes;
    if (!probes.length) {
        console.error('No matching probes selected.');
        process.exit(2);
    }

    const results = [];
    for (const probe of probes) {
        const res = await runProbe(opts.baseUrl, probe, opts.timeoutMs);
        results.push(res);
    }

    if (opts.json) {
        const compact = results.map(({ text: _text, ...rest }) => rest);
        console.log(JSON.stringify({ baseUrl: opts.baseUrl, results: compact }, null, 2));
    } else {
        printTable(results, opts.baseUrl);
    }

    const anyFail = results.some(r => !r.pass || r.isUnavailable);
    process.exit(anyFail ? 1 : 0);
}

main();
