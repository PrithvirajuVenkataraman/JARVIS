let capabilities = null;
let retryTimer;
let lastRefreshAt = 0;
let diagnosticsCache = null;
let diagnosticsCacheAt = 0;
let diagnosticsInFlight = null;
const DIAGNOSTICS_CACHE_TTL_MS = 15000;

export async function fetchDiagnosticsCached({ force = false, timeoutMs = 8000 } = {}) {
    if (!force && diagnosticsCache && Date.now() - diagnosticsCacheAt < DIAGNOSTICS_CACHE_TTL_MS) {
        return diagnosticsCache;
    }
    if (!force && diagnosticsInFlight) return diagnosticsInFlight;
    const task = (async () => {
        const response = await fetch('/api/diagnostics', { signal: AbortSignal.timeout(timeoutMs) });
        if (!response.ok) throw new Error('Diagnostics unavailable');
        const data = await response.json();
        diagnosticsCache = data;
        diagnosticsCacheAt = Date.now();
        return data;
    })();
    diagnosticsInFlight = task;
    try {
        return await task;
    } finally {
        if (diagnosticsInFlight === task) diagnosticsInFlight = null;
    }
}
if (typeof window !== 'undefined') {
    window.__jarvisFetchDiagnostics = fetchDiagnosticsCached;
}
const selectors = {
    search: '#web-search-toggle-btn, [data-capability="live_search"], [data-capability="live-search"]',
    vision: '#composer-camera-btn, [data-capability="vision"], [data-capability="document_ocr"]',
    byok: '#settings-row-byok'
};

export function isAvailable(name) { return capabilities?.[name]?.available === true; }
export function getCapability(name) { return capabilities?.[name] || null; }
export function hasLoaded() { return capabilities !== null; }
export function setRuntimeStatus(name, state, reasonCode = state) {
    if (!capabilities?.[name]) return;
    // Busy services remain selectable: availability is configuration, health is
    // temporary. Hiding the entry point made recovery needlessly confusing.
    applyCapabilities({ ...capabilities, [name]: { ...capabilities[name], state, reasonCode } });
}

export function applyCapabilities(value) {
    if (!value || typeof value !== 'object') return;
    const previous = capabilities;
    capabilities = value;
    const sealedKeys = ['jarvis_byok_groq_sealed', 'jarvis_byok_gemini_sealed'].some(key => {
        try { return Boolean(localStorage.getItem(key)); } catch { return false; }
    });
    for (const [name, selector] of Object.entries(selectors)) {
        const available = isAvailable(name) || (name === 'vision' && sealedKeys && isAvailable('byok'));
        for (const element of document.querySelectorAll(selector)) {
            element.hidden = !available;
            element.dataset.capabilityUnavailable = available ? 'false' : 'true';
        }
    }
    if (!isAvailable('search') && (previous?.search?.available || document.getElementById('web-search-toggle-btn')?.dataset.webMode === 'force' || window.getWebSearchMode?.() === 'force')) window.setWebSearchMode?.('off', { persist: false });
    if (JSON.stringify(previous) !== JSON.stringify(value)) window.dispatchEvent(new Event('jarvis:capabilities'));
}

export async function refreshCapabilities() {
    lastRefreshAt = Date.now();
    try {
        const data = await fetchDiagnosticsCached({ timeoutMs: 8000 });
        if (typeof data?.diagnostics?.retrieval?.googleGroundingAvailable === 'boolean') {
            window.__jarvisGoogleGroundingUnavailable = !data.diagnostics.retrieval.googleGroundingAvailable;
            window.JarvisComposerTools?.syncSearchState();
        }
        applyCapabilities(data.diagnostics?.capabilities);
    } catch {
        if (!capabilities) {
            applyCapabilities(Object.fromEntries(['chat', 'search', 'vision', 'byok'].map(name => [
                name,
                { available: name === 'chat' || name === 'search', state: 'unknown', reasonCode: 'status_unavailable' }
            ])));
        }
        clearTimeout(retryTimer);
        if (navigator.onLine && !document.hidden) retryTimer = setTimeout(refreshCapabilities, 60000);
    }
}

export function installCapabilityVisibility() {
    window.addEventListener('online', refreshCapabilities);
    document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - lastRefreshAt > 60000) void refreshCapabilities(); });
    const originalFetch = window.fetch;
    window.fetch = async function (input, init) {
        const response = await originalFetch.call(this, input, init);
        const url = String(typeof input === 'string' ? input : input?.url || '');
        const feature = url.includes('/api/vision') ? 'vision' : url.includes('/api/search') ? 'search' : null;
        if (feature && capabilities && [429, 503].includes(response.status)) {
            setRuntimeStatus(feature, response.status === 429 ? 'busy' : 'unavailable', response.status === 429 ? 'quota_exhausted' : 'temporarily_unavailable');
            clearTimeout(retryTimer);
            retryTimer = setTimeout(refreshCapabilities, Math.max(30000, Math.min(300000, (Number(response.headers.get('Retry-After')) || 60) * 1000)));
        }
        return response;
    };
    let pending = false;
    new MutationObserver(records => {
        if (!capabilities || pending || !records.some(record => record.addedNodes.length)) return;
        pending = true;
        requestAnimationFrame(() => { pending = false; applyCapabilities(capabilities); });
    }).observe(document.body, { childList: true, subtree: true });
    refreshCapabilities();
}
