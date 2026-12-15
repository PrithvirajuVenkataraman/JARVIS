/**
 * Zero-DB Compressed Read-Only Share Links (?s=...)
 * Uses standard Web Streams (deflate-raw) + URL-safe base64 when available,
 * with clean uncompressed UTF-8 fallback.
 */

const SHARE_VERSION = 1;
const MAX_MESSAGES = 30;
const MAX_MESSAGE_CHARS = 3500;
const MAX_URL_LENGTH = 8000;

function bytesToBase64Url(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(str) {
    const padded = String(str || '').replace(/-/g, '+').replace(/_/g, '/') +
        '='.repeat((4 - (String(str || '').length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

async function compressBytes(inputBytes) {
    if (typeof CompressionStream !== 'function') {
        return { mode: 'r', bytes: inputBytes };
    }
    try {
        const cs = new CompressionStream('deflate-raw');
        const arrayBufferPromise = new Response(cs.readable).arrayBuffer();
        const writer = cs.writable.getWriter();
        void writer.write(inputBytes).then(() => writer.close()).catch(() => {});
        const buf = await arrayBufferPromise;
        return { mode: 'z', bytes: new Uint8Array(buf) };
    } catch {
        return { mode: 'r', bytes: inputBytes };
    }
}

async function decompressBytes(mode, inputBytes) {
    if (mode === 'r') return inputBytes;
    if (mode !== 'z' || typeof DecompressionStream !== 'function') {
        throw new Error('Compressed share link is not supported in this browser.');
    }
    const ds = new DecompressionStream('deflate-raw');
    const arrayBufferPromise = new Response(ds.readable).arrayBuffer();
    const writer = ds.writable.getWriter();
    void writer.write(inputBytes).then(() => writer.close()).catch(() => {});
    const buf = await arrayBufferPromise;
    return new Uint8Array(buf);
}

export function normalizeShareSession(session = {}) {
    const title = String(session?.title || 'JARVIS Shared Chat').replace(/\s+/g, ' ').trim().slice(0, 120) || 'JARVIS Shared Chat';
    const rawMessages = Array.isArray(session?.messages) ? session.messages : [];
    const messages = [];
    for (const item of rawMessages) {
        const role = item?.role === 'user' || item?.isUser ? 'user' : 'assistant';
        const text = String(item?.text || item?.content || '').trim().slice(0, MAX_MESSAGE_CHARS);
        if (!text) continue;
        const entry = { r: role === 'user' ? 1 : 0, t: text };
        if (role === 'assistant' && item?.modelUsed) {
            entry.m = String(item.modelUsed).slice(0, 60);
        }
        messages.push(entry);
        if (messages.length >= MAX_MESSAGES) break;
    }
    return { v: SHARE_VERSION, title, messages };
}

export async function encodeSharePayload(session = {}) {
    const payload = normalizeShareSession(session);
    if (!payload.messages.length) return '';
    const jsonBytes = new TextEncoder().encode(JSON.stringify(payload));
    const { mode, bytes } = await compressBytes(jsonBytes);
    return `${mode}.${bytesToBase64Url(bytes)}`;
}

export async function decodeSharePayload(token = '') {
    const raw = String(token || '').trim();
    if (!raw || raw.length > MAX_URL_LENGTH) return null;
    const dotIdx = raw.indexOf('.');
    if (dotIdx !== 1) return null;
    const mode = raw[0];
    const encoded = raw.slice(2);
    if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;

    try {
        const rawBytes = base64UrlToBytes(encoded);
        const plainBytes = await decompressBytes(mode, rawBytes);
        const parsed = JSON.parse(new TextDecoder().decode(plainBytes));
        if (!parsed || parsed.v !== SHARE_VERSION || !Array.isArray(parsed.messages)) return null;
        const messages = parsed.messages
            .slice(0, MAX_MESSAGES)
            .map(entry => ({
                role: entry?.r === 1 ? 'user' : 'assistant',
                text: String(entry?.t || '').slice(0, MAX_MESSAGE_CHARS),
                modelUsed: entry?.m ? String(entry.m).slice(0, 60) : ''
            }))
            .filter(m => m.text.trim().length > 0);
        if (!messages.length) return null;
        return {
            version: SHARE_VERSION,
            title: String(parsed.title || 'Shared Chat').slice(0, 120) || 'Shared Chat',
            messages
        };
    } catch {
        return null;
    }
}

export async function buildShareUrl(session = {}, origin = '') {
    const encoded = await encodeSharePayload(session);
    if (!encoded) return { url: '', token: '', tooLong: false };
    const base = String(origin || (typeof window !== 'undefined' ? window.location.origin : '') || 'https://jarvis.local').replace(/\/$/, '');
    const url = `${base}/?s=${encoded}`;
    if (url.length > MAX_URL_LENGTH) {
        return { url: '', token: encoded, tooLong: true };
    }
    return { url, token: encoded, tooLong: false };
}

export function extractShareTokenFromUrl(href = '') {
    try {
        const url = new URL(href || (typeof window !== 'undefined' ? window.location.href : 'https://jarvis.local/'));
        const param = url.searchParams.get('s');
        if (param && param.trim()) return param.trim();
        if (url.hash && url.hash.startsWith('#s=')) return decodeURIComponent(url.hash.slice(3)).trim();
    } catch { /* ignore malformed URL */ }
    return '';
}
