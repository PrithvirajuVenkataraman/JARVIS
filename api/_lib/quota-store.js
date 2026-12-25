// A compare-and-set transaction keeps reservations atomic across server instances.
// Only opaque bucket IDs, numeric counters and expiry times are stored. No prompts or credentials.
import { getKvConfig } from './distributed-cache.js';
const CAS = "if (redis.call('GET',KEYS[1]) or '') ~= ARGV[1] then return 0 end redis.call('SET',KEYS[1],ARGV[2],'PX',ARGV[3]) return 1";

export function createMemoryQuotaStore({ maxEntries = 2000 } = {}) {
    const records = new Map();
    const cap = Math.max(1, Math.floor(Number(maxEntries) || 2000));
    // Evictable only when nothing is in flight (no live reservation
    // lease). Evicting an idle entry resets that bucket's counters,
    // which under fill pressure beats refusing every new bucket: a
    // BYOK-key fill used to DoS platform keys because the old code
    // only evicted >48h-old entries and then threw.
    const evictable = (entry, now) => !Object.values(entry?.active || {})
        .some(reservation => Number(reservation?.leaseUntil || 0) > now);
    return {
        mode: 'instance',
        async read(key) { return structuredClone(records.get(key) || {}); },
        async transact(key, operation) {
            // The operation runs synchronously before yielding, including the capacity check and reservation.
            if (!records.has(key) && records.size >= cap) {
                const now = Date.now();
                // LRU order (transact refreshes recency below):
                // prefer long-expired idle entries, else oldest idle.
                // Frequently used platform/integration buckets stay
                // recent and are not the eviction victims.
                let victim = null;
                for (const [candidateKey, entry] of records) {
                    if (!evictable(entry, now)) continue;
                    if ((entry.updatedAt || 0) < now - 172800000) { victim = candidateKey; break; }
                    victim ??= candidateKey;
                }
                if (victim === null) {
                    throw Object.assign(new Error('Quota coordinator capacity is exhausted.'), { code: 'quota_coordination_unavailable' });
                }
                records.delete(victim);
            }
            const { state, value } = operation(structuredClone(records.get(key) || {}));
            records.delete(key);
            records.set(key, state);
            return value;
        },
        clear() { records.clear(); }
    };
}

export function createRedisQuotaStore({ url, token, fetch: fetchFn = (...args) => globalThis.fetch(...args), timeoutMs = 800, maxConflicts = 6 }) {
    async function command(body) {
        try {
            const response = await fetchFn(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
            if (!response.ok) throw new Error('quota_store_unavailable');
            // Byte-bounded: a quota record is small; never buffer an
            // unbounded store response.
            const MAX_QUOTA_RESPONSE_BYTES = 1024 * 1024;
            let payload;
            if (response.body?.getReader) {
                const reader = response.body.getReader();
                const chunks = [];
                let size = 0;
                try {
                    while (true) {
                        const chunk = await reader.read();
                        if (chunk.done) break;
                        size += chunk.value.byteLength;
                        if (size > MAX_QUOTA_RESPONSE_BYTES) {
                            try { await reader.cancel(); } catch { /* ignored */ }
                            throw new Error('quota_store_unavailable');
                        }
                        chunks.push(chunk.value);
                    }
                } finally {
                    try { reader.releaseLock(); } catch { /* ignored */ }
                }
                const bytes = new Uint8Array(size);
                let offset = 0;
                for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
                payload = JSON.parse(new TextDecoder().decode(bytes));
            } else {
                payload = await response.json();
            }
            if (payload.error) throw new Error('quota_store_unavailable');
            return payload.result;
        } catch { throw Object.assign(new Error('Shared quota coordination is unavailable.'), { code: 'quota_coordination_unavailable' }); }
    }
    return {
        mode: 'shared',
        async read(key) { const raw = await command(['GET', `jarvis:quota:v1:${key}`]); return raw ? JSON.parse(raw) : {}; },
        async transact(key, operation) {
            const redisKey = `jarvis:quota:v1:${key}`;
            for (let attempt = 0; attempt < maxConflicts; attempt++) {
                const raw = await command(['GET', redisKey]);
                const { state, value } = operation(raw ? JSON.parse(raw) : {});
                if (await command(['EVAL', CAS, '1', redisKey, raw || '', JSON.stringify(state), '172800000'])) return value;
            }
            throw Object.assign(new Error('Shared quota reservation is busy.'), { code: 'quota_coordination_unavailable' });
        }
    };
}

const memory = createMemoryQuotaStore();
let shared;
export function configuredQuotaStore() {
    if (process.env.JARVIS_QUOTA_COORDINATION !== 'redis') return memory;
    const { url, token } = getKvConfig();
    if (!url || !token) throw Object.assign(new Error('Shared quota coordination needs its configured store.'), { code: 'quota_coordination_unavailable' });
    if (!shared || shared.url !== url || shared.token !== token) shared = { url, token, store: createRedisQuotaStore({ url, token }) };
    return shared.store;
}
export function clearMemoryQuotas() { memory.clear(); }
