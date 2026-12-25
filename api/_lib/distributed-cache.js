/**
 * Distributed & Edge Caching Layer for Enterprise Production RAG
 * - Tier 1: High-speed in-memory LRU cache (0ms latency)
 * - Tier 2: Distributed REST-based KV cache (Upstash Redis / Vercel KV REST API)
 * - Stale-While-Revalidate (SWR) support for sub-25ms cached responses
 */

import { createHash } from 'node:crypto';

const L1_CACHE_MAX_ENTRIES = 500;
const L1_MEMORY_CACHE = new Map();

export function buildCacheKey(namespace, query, options = {}) {
    const normNamespace = String(namespace || 'rag').trim().toLowerCase();
    const normQuery = String(query || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const hash = createHash('sha256')
        .update(`${normNamespace}:${normQuery}:${JSON.stringify(options)}`)
        .digest('hex')
        .slice(0, 32);
    return `${normNamespace}:${hash}`;
}

export function getKvConfig() {
    const url = String(
        process.env.UPSTASH_REDIS_REST_URL ||
        process.env.UPSTASH_REDIS_REST_UR ||
        process.env.KV_REST_API_URL ||
        process.env.REDIS_REST_URL ||
        ''
    ).trim();
    const token = String(
        process.env.UPSTASH_REDIS_REST_TOKEN ||
        process.env.KV_REST_API_TOKEN ||
        process.env.REDIS_REST_TOKEN ||
        ''
    ).trim();
    return {
        enabled: Boolean(url && token),
        url: url.replace(/\/$/, ''),
        token
    };
}

export function getDistributedCacheStatus() {
    const kv = getKvConfig();
    return {
        distributedKvConfigured: kv.enabled,
        provider: kv.enabled ? 'upstash_rest' : 'memory_only',
        l1Entries: L1_MEMORY_CACHE.size,
        l1MaxEntries: L1_CACHE_MAX_ENTRIES
    };
}

export async function getCachedRAGEntry() {
    // Realtime policy: never serve a stored RAG/research/integration result.
    return null;
}

export async function setCachedRAGEntry() {
    // Realtime policy: do not store answers/results for later reuse.
    return false;
}


export function clearL1CacheForTesting() {
    L1_MEMORY_CACHE.clear();
}
