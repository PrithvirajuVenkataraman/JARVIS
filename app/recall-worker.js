import { chunkText, rankChunks, selectDocumentText } from './text-chunks.js';
import { hasCredentials } from './text-safety.js';
import { cacheOperation, saveSource } from './recall-cache.js';
import { MODEL_ID, MODEL_REVISION, verifiedModelFetch } from './recall-model.js';
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import wasmModuleUrl from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url';

let extractor, loading;
const vectors = new Map();
let inference = Promise.resolve();
const digestCache = new Map();
async function hashText(text) {
    if (digestCache.has(text)) return digestCache.get(text);
    let hex;
    if (globalThis.crypto?.subtle?.digest) {
        const bytes = new TextEncoder().encode(text);
        hex = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), x => x.toString(16).padStart(2, '0')).join('');
    } else {
        // Fallback hash when crypto.subtle is unavailable (e.g., non-HTTPS local LAN dev)
        let h1 = 0x811c9dc5;
        let h2 = 0x9e3779b1;
        for (let i = 0; i < text.length; i++) {
            const c = text.charCodeAt(i);
            h1 = Math.imul(h1 ^ c, 0x01000193);
            h2 = Math.imul(h2 ^ c, 0x85ebca6b);
        }
        hex = `fnv_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
    }
    digestCache.set(text, hex);
    if (digestCache.size > 4096) digestCache.delete(digestCache.keys().next().value);
    return hex;
}
const status = state => self.postMessage({ status: state });
const mostlyEnglish = text => {
    const letters = String(text).match(/\p{L}/gu) || [];
    return letters.length > 0 && (String(text).match(/[a-z]/gi) || []).length / letters.length >= 0.8;
};
async function initialize() {
    if (!loading) loading = (async () => {
        status('loading');
        const { pipeline, env } = await import('@huggingface/transformers');
        env.allowLocalModels = false; env.useBrowserCache = false; env.useCustomCache = false; env.useWasmCache = false;
        env.fetch = verifiedModelFetch;
        env.backends.onnx.wasm.numThreads = 1;
        env.backends.onnx.wasm.proxy = false;
        env.backends.onnx.wasm.wasmPaths = { wasm: wasmUrl, mjs: wasmModuleUrl };
        extractor = await pipeline('feature-extraction', MODEL_ID, { revision: MODEL_REVISION, dtype: 'q8', device: 'wasm' });
        status('ready'); return true;
    })().catch(error => { loading = null; status('unavailable'); throw error; });
    return loading;
}
function checkCredentials(text) { return !hasCredentials(text); }
async function embed(text) {
    if (!extractor) return null;
    const hash = await hashText(text);
    const id = MODEL_REVISION + ':' + hash;
    if (vectors.has(id)) return vectors.get(id);
    let vector;
    try { vector = (await cacheOperation('vectors', 'get', id))?.vector; } catch { /* Memory fallback. */ }
    if (!vector) {
        // A single WASM session is shared by sidebar lookups and chat context.
        const task = inference.then(() => extractor(text, { pooling: 'mean', normalize: true, truncation: true, max_length: 256 }));
        inference = task.then(() => {}, () => {});
        vector = Float32Array.from((await task).data);
        try { await cacheOperation('vectors', 'put', { id, vector }); } catch { /* Optional cache. */ }
    }
    vectors.set(id, vector);
    if (vectors.size > 4096) vectors.delete(vectors.keys().next().value);
    return vector;
}
let indexing = 0;
let paused = false;
async function indexRecords(records) {
    const token = ++indexing;
    for (const record of records.slice(-4096).reverse()) {
        if (token !== indexing || !extractor || paused) return;
        if (!mostlyEnglish(record.text)) continue;
        await embed(record.text); await new Promise(resolve => setTimeout(resolve, 0));
    }
    await trimVectors();
}
async function trimVectors() {
    const saved = await cacheOperation('vectors', 'getAllKeys').catch(() => []) || [];
    for (const key of saved.slice(0, Math.max(0, saved.length - 4096))) await cacheOperation('vectors', 'delete', key).catch(() => {});
}

async function loadCachedVector(id) {
    if (vectors.has(id)) return vectors.get(id);
    try {
        const cached = (await cacheOperation('vectors', 'get', id))?.vector;
        if (cached) {
            vectors.set(id, cached);
            if (vectors.size > 4096) vectors.delete(vectors.keys().next().value);
            return cached;
        }
    } catch { /* Memory-only fallback when IndexedDB is unavailable. */ }
    return null;
}

async function rankWithSemantic(records, queryText) {
    const ranked = rankChunks(records, queryText);
    if (!extractor || !mostlyEnglish(queryText)) return ranked;
    const query = await embed(queryText), hits = [];
    if (!query) return ranked;
    const rankedByScore = new Map(ranked.map((row, idx) => [row.id, idx]));
    const prioritized = [...records].sort((a, b) => (rankedByScore.get(a.id) ?? 9999) - (rankedByScore.get(b.id) ?? 9999));
    let inlineComputed = 0;
    for (const record of prioritized) {
        if (!mostlyEnglish(record.text)) continue;
        const hash = await hashText(record.text);
        const id = MODEL_REVISION + ':' + hash;
        let vector = await loadCachedVector(id);
        if (!vector && inlineComputed < 8) {
            vector = await embed(record.text);
            inlineComputed++;
        }
        if (!vector) continue;
        const similarity = query.reduce((sum, value, i) => sum + value * vector[i], 0);
        if (similarity >= 0.36) hits.push({ ...record, similarity });
    }
    hits.sort((a, b) => b.similarity - a.similarity);
    const scores = new Map();
    for (const list of [ranked.filter(row => row.score > 0), hits]) list.forEach((item, rank) => scores.set(item.id, (scores.get(item.id) || 0) + 1 / (60 + rank)));
    return records.map(record => ({ ...record, score: scores.get(record.id) || 0 })).sort((a, b) => b.score - a.score);
}

let currentHistory;
async function searchHistory(id, { records, sessionIds, query }) {
    currentHistory = id;
    const active = () => currentHistory === id && !paused;
    const visible = new Set(sessionIds);
    const hits = new Map();
    const terms = query.toLowerCase().trim();
    const queryVector = mostlyEnglish(query) ? await embed(query) : null;
    let lastUpdate = 0;
    const snapshot = () => [...hits.values()].sort((a, b) => b.score - a.score);
    async function consider(record) {
        const text = record.text.trim();
        if (!text || !visible.has(record.sessionId) || !checkCredentials(text)) return;
        const exact = text.toLowerCase().indexOf(terms);
        let score = exact >= 0 || record.name?.toLowerCase().includes(terms) ? 1 : 0;
        if (!score && queryVector && mostlyEnglish(text)) {
            const vector = await embed(text);
            score = queryVector.reduce((sum, value, i) => sum + value * vector[i], 0);
        }
        if (!active() || score < 0.36 || score <= (hits.get(record.sessionId)?.score || 0)) return;
        const start = Math.max(0, exact - 60);
        hits.set(record.sessionId, { sessionId: record.sessionId, messageId: record.messageId, score,
            snippet: (record.name ? record.name + ' · ' : '') + text.slice(start, start + 160) });
        if (Date.now() - lastUpdate > 300) {
            self.postMessage({ id, progress: snapshot() });
            lastUpdate = Date.now();
        }
    }
    // Read individual files instead of cloning the entire document cache into RAM.
    const keys = await cacheOperation('sources', 'getAllKeys').catch(() => []) || [];
    let remaining = 4096;
    for (let i = 0; active() && remaining > 0 && (i < records.length || i < keys.length); i++) {
        if (records[i]) { await consider(records[i]); remaining--; }
        if (keys[i] && active()) {
            const source = await cacheOperation('sources', 'get', keys[i]).catch(() => null);
            if (!source || !visible.has(source.sessionId)) continue;
            const excerpts = selectDocumentText(source.text, query, 12000);
            for (const chunk of chunkText(excerpts.text, 900)) {
                if (!active() || remaining-- <= 0) break;
                await consider({ sessionId: source.sessionId, name: source.name, text: chunk.text.slice(0, 900) });
            }
        }
        if (i % 8 === 0) await new Promise(resolve => setTimeout(resolve, 0));
    }
    void trimVectors();
    return snapshot();
}

self.onmessage = async ({ data }) => {
    const { id, operation, payload } = data;
    try {
        let result;
        if (operation === 'cancelHistory') { if (currentHistory === id) currentHistory = null; return; }
        if (operation === 'initialize') result = await initialize();
        else if (operation === 'history') result = await searchHistory(id, payload);
        else if (operation === 'pause') { paused = Boolean(payload.hidden); if (paused) indexing++; result = true; }
        else if (operation === 'check') result = checkCredentials(payload.text);
        else if (operation === 'document') {
            const text = await payload.file.text();
            if (!checkCredentials(text)) throw Object.assign(new Error('This document contains credentials. Remove them before sending.'), { code: 'document_credentials' });
            const source = { id: payload.sessionId + ':' + payload.id, sessionId: payload.sessionId, name: payload.name, text, updatedAt: Date.now() };
            let saved = true; try { await saveSource(source); } catch { saved = false; }
            const selected = selectDocumentText(text, payload.query);
            result = { text: selected.text, partial: selected.partial, coverage: selected.coverage, saved };
        } else if (operation === 'search') {
            const records = payload.records;
            const ranked = await rankWithSemantic(records, payload.query);
            const documents = [], documentRecords = [];
            if (extractor && payload.sessionId) {
                const rows = await cacheOperation('sources', 'getAll', IDBKeyRange.bound(payload.sessionId + ':', payload.sessionId + ':\uffff')).catch(() => []) || [];
                for (const source of rankChunks(rows.sort((a, b) => b.updatedAt - a.updatedAt).map(row => ({ ...row, text: row.name + '\n' + row.text })), payload.query).slice(0, 4)) {
                    // Larger files retain lightweight retrieval, avoiding excess model memory.
                    if (source.text.length > 2 * 1024 * 1024) continue;
                    const chunks = chunkText(source.text, 2400);
                    const selected = await rankWithSemantic(chunks, payload.query);
                    documents.push({ ...source, text: selectDocumentText(source.text, payload.query, 12000, selected).text });
                    documentRecords.push(...chunks);
                }
            }
            result = { records: ranked, documents };
            if (extractor) void indexRecords([...records, ...documentRecords]).catch(() => {});
        } else if (operation === 'sources') {
            const rows = await cacheOperation('sources', 'getAll', IDBKeyRange.bound(payload.sessionId + ':', payload.sessionId + ':\uffff')) || [];
            result = rows.filter(row => row.sessionId === payload.sessionId).map(row => ({ ...row, text: selectDocumentText(row.text, payload.query, 12000).text }));
        } else if (operation === 'chunks') result = chunkText(payload.text);
        else throw new Error('Unknown context operation');
        self.postMessage({ id, result });
    } catch (error) { self.postMessage({ id, error: String(error.message || 'Context unavailable'), code: error.code }); }
};
