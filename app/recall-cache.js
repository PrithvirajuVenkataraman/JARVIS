const DATABASE = 'jarvis-context-cache-v1';
let cachedDbPromise = null;

function getSourceCacheBudgetBytes() {
    try {
        const mem = Number(globalThis.navigator?.deviceMemory);
        const ua = String(globalThis.navigator?.userAgent || '');
        const isMobile = /iPhone|iPad|iPod|Android/i.test(ua);
        if ((Number.isFinite(mem) && mem > 0 && mem <= 4) || isMobile) {
            return 16 * 1024 * 1024;
        }
    } catch { /* desktop default */ }
    return 64 * 1024 * 1024;
}

export async function openRecallCache(factory = globalThis.indexedDB) {
    if (!factory) return null;
    if (factory === globalThis.indexedDB && cachedDbPromise) {
        return cachedDbPromise;
    }
    const promise = new Promise((resolve, reject) => {
        const request = factory.open(DATABASE, 1);
        request.onupgradeneeded = () => {
            for (const name of ['sources', 'vectors']) {
                if (!request.result.objectStoreNames.contains(name)) {
                    request.result.createObjectStore(name, { keyPath: 'id' });
                }
            }
        };
        request.onblocked = () => reject(new Error('Storage upgrade blocked by another open tab'));
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const db = request.result;
            db.onclose = () => { if (cachedDbPromise === promise) cachedDbPromise = null; };
            db.onversionchange = () => {
                if (cachedDbPromise === promise) cachedDbPromise = null;
                try { db.close(); } catch { /* ignore */ }
            };
            resolve(db);
        };
    });
    if (factory === globalThis.indexedDB) {
        cachedDbPromise = promise.catch(err => {
            if (cachedDbPromise === promise) cachedDbPromise = null;
            throw err;
        });
        return cachedDbPromise;
    }
    return promise;
}

export async function cacheOperation(store, operation, value) {
    const db = await openRecallCache(); if (!db) return null;
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(store, operation === 'get' || operation === 'getAll' ? 'readonly' : 'readwrite');
            const request = tx.objectStore(store)[operation](value); let result;
            request.onsuccess = () => { result = request.result; };
            tx.oncomplete = () => resolve(result);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new Error('Storage transaction cancelled'));
        });
    } catch (err) {
        if (err?.name === 'InvalidStateError') cachedDbPromise = null;
        throw err;
    }
}

export async function saveSource(source) {
    const budget = getSourceCacheBudgetBytes();
    if (source.text.length * 2 > budget) throw new Error('Source exceeds the local cache budget');
    await cacheOperation('sources', 'put', source);
    const rows = await cacheOperation('sources', 'getAll') || [];
    let bytes = rows.reduce((sum, row) => sum + row.text.length * 2, 0);
    for (const row of rows.sort((a, b) => a.updatedAt - b.updatedAt)) {
        if (bytes <= budget) break;
        if (row.id === source.id) continue;
        await cacheOperation('sources', 'delete', row.id); bytes -= row.text.length * 2;
    }
}
