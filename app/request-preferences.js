import { serializeRequestPayload } from './request-payload.js';

export function installRequestPreferences() {
    const original = window.fetch.bind(window);
    let quality = null;
    const preference = key => { try { return window.localStorage?.getItem(key); } catch { return null; } };
    if (preference('jarvis_quality_routing_mode') === 'active' || preference('jarvis_quality_organization_enabled') === 'true') {
        void window.JarvisQuality?.load().then(async module => { await module.load(); quality = module; }).catch(() => {});
    }
    window.addEventListener?.('jarvis:quality-policy', event => { quality = event.detail; });
    window.fetch = async (input, init) => {
        let body;
        try {
            const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
            if (url.origin === location.origin && /^\/api\/(?:chat-groq|search|vision)$/.test(url.pathname) && typeof init?.body === 'string') {
                body = JSON.parse(init.body);
                if (body && typeof body === 'object' && !Array.isArray(body)) {
                    body.preferences = { ...body.preferences, customSystemPrompt: String(window.customSystemPrompt || '').trim().slice(0, 1200) };
                    const personalizationEnabled = preference('jarvis_personalized_experience') !== 'false' && body.preferences.personalizationEnabled !== false;
                    body.preferences.personalizationEnabled = personalizationEnabled;
                    const region = preference('jarvis_geographic_preference');
                    const locationEnabled = window.JarvisPermissions?.getPermissionChoices?.()?.geolocation !== false;
                    if (personalizationEnabled && locationEnabled && region) body.preferences.geographicPreference = region.trim().slice(0, 80);
                    if (!locationEnabled) delete body.preferences.geographicPreference;
                    if (!personalizationEnabled) {
                        delete body.preferences.geographicPreference;
                        body.preferences.savedMemoryContext = '';
                        body.preferences.learnedDirectives = [];
                        delete body.qualityRouting;
                    } else if (url.pathname === '/api/chat-groq' && !body.grounding && !body.images?.length && body.intent !== 'chat_title' && body.preferences.savedMemoryContext == null) {
                        const memory = window.JarvisUnifiedMemory;
                        if (memory?.isMemoryActive?.() && memory.buildRelevantMemoryPrompt && memory.unifiedMemoryStore) {
                            body.preferences.savedMemoryContext = memory.buildRelevantMemoryPrompt(String(body.routingMessage || body.message || ''), memory.unifiedMemoryStore.getEnabled()).slice(0, 3500);
                        }
                    }
                    if (url.pathname === '/api/chat-groq' && personalizationEnabled) {
                        const evidence = quality?.hint();
                        if (evidence && (!body.preferences.selectedModel || body.preferences.selectedModel === 'auto')) body.qualityRouting = evidence;
                        else if (evidence?.organizationPreferences) body.qualityRouting = { organizationPreferences: evidence.organizationPreferences };
                    }
                    delete body.preferences.deviceRegion;
                    // No keyword/regex gate: an already-detected coarse
                    // region is passed as data on every eligible turn;
                    // the server semantic router decides whether it is
                    // relevant. This never prompts for location.
                    if (url.pathname !== '/api/vision' && body.intent !== 'chat_title' && !body.action
                        && (body.preferences.webMode || body.webMode) !== 'off' && !body.preferences.geographicPreference
                        && locationEnabled) {
                        const detected = await window.JarvisLocation?.waitForRoutingRegion?.(1500);
                        if (detected && locationEnabled) {
                            body.preferences.deviceRegion = detected;
                        }
                    }
                }
            }
        } catch { /* Non-JSON requests retain their original transport behavior. */ }
        if (body && typeof body === 'object' && !Array.isArray(body)) {
            try { init = { ...init, body: serializeRequestPayload(body) }; }
            catch (error) { return Promise.reject(error); }
        }
        return original(input, init);
    };
}
