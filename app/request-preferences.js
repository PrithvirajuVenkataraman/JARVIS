import { serializeRequestPayload } from './request-payload.js';

export function installRequestPreferences() {
    const original = window.fetch.bind(window);
    let quality = null;
    const preference = key => { try { return window.localStorage?.getItem(key); } catch { return null; } };
    if (preference('jarvis_quality_routing_mode') === 'active') void window.JarvisQuality?.load().then(module => { quality = module; }).catch(() => {});
    window.addEventListener?.('jarvis:quality-policy', event => { quality = event.detail; });
    window.fetch = (input, init) => {
        let body;
        try {
            const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
            if (url.origin === location.origin && /^\/api\/(?:chat-groq|search|vision)$/.test(url.pathname) && typeof init?.body === 'string') {
                body = JSON.parse(init.body);
                if (body && typeof body === 'object' && !Array.isArray(body)) {
                    body.preferences = { ...body.preferences, customSystemPrompt: String(window.customSystemPrompt || '').trim().slice(0, 1200) };
                    if (url.pathname === '/api/chat-groq' && (!body.preferences.selectedModel || body.preferences.selectedModel === 'auto')) {
                        const evidence = quality?.hint();
                        if (evidence && preference('jarvis_personalized_experience') !== 'false') body.qualityRouting = evidence;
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
