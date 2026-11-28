// A compare-and-set transaction keeps reservations atomic across server instances.
// Only opaque bucket IDs, numeric counters and expiry times are stored. No prompts or credentials.
import { getKvConfig } from './distributed-cache.js';
const CAS = "if (redis.call('GET',KEYS[1]) or '') ~= ARGV[1] then return 0 end redis.call('SET',KEYS[1],ARGV[2],'PX',ARGV[3]) return 1";

export function createMemoryQuotaStore() {
    const records = new Map();
    return {
        mode: 'instance',
        async read(key) { return structuredClone(records.get(key) || {}); },
        async transact(key, operation) {
            // The operation runs synchronously before yielding, including the capacity check and reservation.
            if (!records.has(key) && records.size >= 2000) {
                const expired = [...records].find(([, entry]) => !Object.keys(entry.active || {}).length && (entry.updatedAt || 0) < Date.now() - 172800000);
                if (expired) records.delete(expired[0]);
                else throw Object.assign(new Error('Quota coordinator capacity is exhausted.'), { code: 'quota_coordination_unavailable' });
            }
            const { state, value } = operation(structuredClone(records.get(key) || {}));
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
            const payload = await response.json();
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
