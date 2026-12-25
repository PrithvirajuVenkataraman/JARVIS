/**
 * Content-Addressable Browser Document Cache (SHA-256 + IndexedDB with LRU quota bounds).
 * Eliminates duplicate parsing and redundant API/Blob uploads across attachments and sessions.
 */

const DB_NAME = 'jarvis_document_cache_v1';
const STORE_NAME = 'documents';
const DB_VERSION = 1;

const memoryFallbackStore = new Map();

function hasIndexedDb() {
    return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

async function openCacheDb() {
    if (!hasIndexedDb()) return null;
    return await new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
                const store = db.createObjectStore(STORE_NAME, { keyPath: 'hash' });
                store.createIndex('lastAccessedAt', 'lastAccessedAt', { unique: false });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('Failed to open document cache IndexedDB'));
    });
}

function bytesToHex(uint8) {
    let hex = '';
    for (let i = 0; i < uint8.length; i += 1) {
        hex += uint8[i].toString(16).padStart(2, '0');
    }
    return hex;
}

export async function computeFileSha256(fileOrBytes) {
    let buffer;
    if (fileOrBytes instanceof ArrayBuffer) {
        buffer = fileOrBytes;
    } else if (ArrayBuffer.isView(fileOrBytes)) {
        buffer = fileOrBytes.buffer.slice(fileOrBytes.byteOffset, fileOrBytes.byteOffset + fileOrBytes.byteLength);
    } else if (fileOrBytes && typeof fileOrBytes.arrayBuffer === 'function') {
        buffer = await fileOrBytes.arrayBuffer();
    } else {
        throw new TypeError('computeFileSha256 expected a File, Blob, ArrayBuffer, or TypedArray.');
    }

    if (globalThis.crypto?.subtle?.digest) {
        const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
        return bytesToHex(new Uint8Array(digest));
    }

    // Non-browser fallback (Node environments without global crypto.subtle if ever called)
    try {
        const { createHash } = await import('node:crypto');
        return createHash('sha256').update(new Uint8Array(buffer)).digest('hex');
    } catch (err) {
        throw new Error('SHA-256 digest unavailable in current runtime.', { cause: err });
    }
}

export async function getCachedDocument() {
    return null; // Realtime policy: documents are extracted fresh every upload.
}

function estimateRecordBytes(record) {
    const textBytes = String(record?.extractedText || '').length * 2;
    const sectionBytes = Array.isArray(record?.sections)
        ? record.sections.reduce((sum, s) => sum + String(s?.text || '').length * 2, 0)
        : 0;
    const imageBytes = Array.isArray(record?.extractedImages)
        ? record.extractedImages.reduce((sum, img) => sum + String(img?.base64 || '').length, 0)
        : 0;
    return textBytes + Math.min(textBytes, sectionBytes) + imageBytes;
}

export async function putCachedDocument() {
    return null; // Realtime policy: extracted document text is not stored for reuse.
}

export async function deleteCachedDocument(hash) {
    const key = String(hash || '').trim();
    if (!key) return false;
    memoryFallbackStore.delete(key);
    const db = await openCacheDb().catch(() => null);
    if (!db) return true;
    try {
        await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).delete(key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        return true;
    } finally {
        db.close();
    }
}

export async function clearDocumentCache() {
    memoryFallbackStore.clear();
    const db = await openCacheDb().catch(() => null);
    if (!db) return true;
    try {
        await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        return true;
    } finally {
        db.close();
    }
}

export async function getDocumentCacheStats() {
    const db = await openCacheDb().catch(() => null);
    if (!db) {
        let bytes = 0;
        for (const item of memoryFallbackStore.values()) bytes += estimateRecordBytes(item);
        return { count: memoryFallbackStore.size, bytes };
    }
    try {
        const entries = await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const req = tx.objectStore(STORE_NAME).getAll();
            req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
            req.onerror = () => reject(req.error);
        });
        const bytes = entries.reduce((sum, item) => sum + estimateRecordBytes(item), 0);
        return { count: entries.length, bytes };
    } finally {
        db.close();
    }
}
