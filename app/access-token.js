// Opt-in owner access token (client side).
//
// When the server has JARVIS_ACCESS_TOKEN set, API routes answer
// 401 { error: { code: 'access_required' } } until the same token is
// presented. This module:
//   - stores the token the owner enters in localStorage
//     ('jarvis_access_token'; the sealed-BYOK pattern does not apply here
//     because the server compares the raw token and sealing needs the
//     optional BYOK keypair, so only enter it on a trusted device),
//   - mirrors it into a SameSite=Lax cookie so favicon <img> loads (which
//     cannot attach headers) can authenticate to the favicon proxy,
//   - installs a fetch interceptor that attaches the token header to every
//     same-origin /api/ request (chat, search, STT/TTS, diagnostics,
//     legacy-runtime and speech fetches alike), and
//   - on an access_required response, prompts once (concurrent failures
//     share one prompt, cancelling suppresses further prompts), stores the
//     entered token and retries the original request exactly once.

export const ACCESS_TOKEN_STORAGE_KEY = 'jarvis_access_token';
export const ACCESS_TOKEN_HEADER = 'x-jarvis-access-token';
export const ACCESS_TOKEN_COOKIE = 'jarvis_access_token';
export const ACCESS_REQUIRED_CODE = 'access_required';

function defaultStorage() {
    try { return globalThis.localStorage || null; } catch { return null; }
}

export function getStoredAccessToken(storage = defaultStorage()) {
    try { return String(storage?.getItem(ACCESS_TOKEN_STORAGE_KEY) || '').trim(); } catch { return ''; }
}

function syncAccessCookie(token, documentRef = globalThis.document, locationRef = globalThis.location) {
    if (!documentRef) return;
    try {
        const secure = locationRef?.protocol === 'https:' ? '; Secure' : '';
        documentRef.cookie = token
            ? `${ACCESS_TOKEN_COOKIE}=${encodeURIComponent(token)}; Path=/; SameSite=Lax; Max-Age=31536000${secure}`
            : `${ACCESS_TOKEN_COOKIE}=; Path=/; SameSite=Lax; Max-Age=0${secure}`;
    } catch { /* cookies unavailable: header auth still works */ }
}

export function setStoredAccessToken(token, { storage = defaultStorage(), documentRef, locationRef } = {}) {
    const clean = String(token || '').trim();
    try {
        if (clean) storage?.setItem(ACCESS_TOKEN_STORAGE_KEY, clean);
        else storage?.removeItem(ACCESS_TOKEN_STORAGE_KEY);
    } catch { /* storage unavailable */ }
    syncAccessCookie(clean, documentRef, locationRef);
    return clean;
}

export function clearStoredAccessToken(options = {}) {
    return setStoredAccessToken('', options);
}

/** True for same-origin API URLs the access token should be attached to. */
export function isApiRequestUrl(url, origin = globalThis.location?.origin || '') {
    const raw = String(url || '');
    if (!raw) return false;
    try {
        const parsed = new URL(raw, origin || 'http://jarvis.local');
        if (origin && parsed.origin !== origin) return false;
        return parsed.pathname.startsWith('/api/') || parsed.pathname === '/favicon' || parsed.pathname === '/favicons';
    } catch {
        return raw.startsWith('/api/');
    }
}

function isDiagnosticsUrl(url, origin) {
    try {
        const parsed = new URL(String(url || ''), origin || 'http://jarvis.local');
        return parsed.pathname === '/api/diagnostics' && !parsed.searchParams.has('__route');
    } catch {
        return false;
    }
}

/** Return fetch init with the access-token header attached (input untouched). */
export function withAccessTokenHeaders(input, init = {}, token = '') {
    const clean = String(token || '').trim();
    if (!clean) return init;
    const headers = new Headers(init?.headers || (input && typeof input === 'object' ? input.headers : undefined) || {});
    if (!headers.has(ACCESS_TOKEN_HEADER)) headers.set(ACCESS_TOKEN_HEADER, clean);
    return { ...init, headers };
}

export function isAccessRequiredPayload(status, payload) {
    if (Number(status) === 401) {
        return payload?.error?.code === ACCESS_REQUIRED_CODE || payload?.access?.code === ACCESS_REQUIRED_CODE;
    }
    // Diagnostics answers unauthenticated callers with a minimal health
    // payload instead of a 401; treat that as the same signal.
    return Boolean(payload?.access?.required && !payload?.access?.authenticated);
}

function requestUrlOf(input) {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.toString();
    return String(input?.url || '');
}

function isReusableBody(init) {
    const body = init?.body;
    if (body == null) return true;
    if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) return false;
    return true;
}

export function createAccessTokenClient(options = {}) {
    const storage = options.storage ?? defaultStorage();
    const documentRef = options.documentRef ?? globalThis.document;
    const locationRef = options.locationRef ?? globalThis.location;
    const origin = options.origin ?? locationRef?.origin ?? '';
    const promptFn = options.promptFn || ((message) => globalThis.prompt?.(message) ?? null);
    const notifyFn = options.notifyFn || ((message) => {
        if (typeof globalThis.showTemporaryMessage === 'function') globalThis.showTemporaryMessage(message);
        else globalThis.dispatchEvent?.(new CustomEvent('jarvis:access-token', { detail: { message } }));
    });

    const state = {
        // Last access status learned from diagnostics / 401 responses.
        serverAccess: null,
        promptDismissed: false,
        diagnosticsPrompted: false
    };
    let promptPromise = null;

    const getToken = () => getStoredAccessToken(storage);
    const setToken = (token) => {
        const clean = setStoredAccessToken(token, { storage, documentRef, locationRef });
        if (clean) state.promptDismissed = false;
        return clean;
    };

    function promptForToken({ hadToken }) {
        if (state.promptDismissed) return Promise.resolve('');
        if (!promptPromise) {
            promptPromise = Promise.resolve().then(() => {
                const message = hadToken
                    ? 'The saved JARVIS access token was rejected. Enter the current JARVIS_ACCESS_TOKEN configured on the server (or cancel and update it in Settings → Personal API Keys):'
                    : 'This JARVIS deployment requires an access token. Enter the JARVIS_ACCESS_TOKEN configured on the server:';
                const entered = promptFn(message);
                if (entered == null || !String(entered).trim()) {
                    state.promptDismissed = true;
                    return '';
                }
                return setToken(entered);
            }).finally(() => { promptPromise = null; });
        }
        return promptPromise;
    }

    async function readPayload(response) {
        try { return await response.clone().json(); } catch { return null; }
    }

    /**
     * Wrap a fetch implementation with token attachment + prompt/retry.
     * The wrapped fetch is used for every same-origin /api/ request;
     * everything else passes through untouched.
     */
    function wrapFetch(originalFetch) {
        return async function accessTokenFetch(input, init = {}) {
            const url = requestUrlOf(input);
            if (!isApiRequestUrl(url, origin)) return originalFetch.call(this, input, init);

            const usedToken = getToken();
            const retryInput = (input && typeof input === 'object' && typeof input.clone === 'function')
                ? (() => { try { return input.clone(); } catch { return null; } })()
                : input;
            const send = (token, retry = false) => {
                const source = retry ? retryInput : input;
                if (source && typeof source === 'object' && typeof source.clone === 'function' && token) {
                    try {
                        const headers = new Headers(source.headers || {});
                        if (!headers.has(ACCESS_TOKEN_HEADER)) headers.set(ACCESS_TOKEN_HEADER, token);
                        return originalFetch.call(this, new Request(source, { headers }), init);
                    } catch { /* fall through to plain send */ }
                }
                return originalFetch.call(this, source, withAccessTokenHeaders(source, init, token));
            };

            const response = await send(usedToken);
            const diagnostics = isDiagnosticsUrl(url, origin);
            if (response.status !== 401 && !diagnostics) return response;

            const payload = await readPayload(response);
            if (diagnostics && payload?.access) state.serverAccess = payload.access;
            if (!isAccessRequiredPayload(response.status, payload)) return response;
            state.serverAccess = { required: true, authenticated: false };
            if (!isReusableBody(init) || retryInput == null) return response;
            // The automatic diagnostics check may prompt only once per page
            // load; user-initiated requests may prompt per incident.
            if (diagnostics && response.status !== 401) {
                if (state.diagnosticsPrompted) return response;
                state.diagnosticsPrompted = true;
            }

            // A concurrent request may already have prompted and stored a
            // (different) token: retry with it instead of prompting again.
            let token = getToken();
            if (!token || token === usedToken) {
                token = await promptForToken({ hadToken: Boolean(usedToken) });
                if (!token) return response;
            }

            const retryResponse = await send(token, true);
            if (retryResponse.status === 401 || (diagnostics && isAccessRequiredPayload(retryResponse.status, await readPayload(retryResponse)))) {
                notifyFn('That access token was rejected by the server. Check JARVIS_ACCESS_TOKEN in Vercel, then update it in Settings → Personal API Keys → Access Token.');
            } else if (diagnostics) {
                const retryPayload = await readPayload(retryResponse);
                if (retryPayload?.access) state.serverAccess = retryPayload.access;
            }
            return retryResponse;
        };
    }

    function syncSettingsUi(root = documentRef) {
        if (!root?.getElementById) return;
        const input = root.getElementById('access-token-input');
        const badge = root.getElementById('access-token-badge');
        const status = root.getElementById('access-token-status');
        const hasToken = Boolean(getToken());
        if (input) {
            input.value = '';
            input.placeholder = hasToken ? 'Access token saved on this device. Enter a new one to replace it.' : 'Paste JARVIS_ACCESS_TOKEN value';
        }
        if (badge) {
            badge.textContent = hasToken ? 'Token saved' : 'No token saved';
            badge.className = hasToken ? 'compliance-badge personal' : 'compliance-badge warning';
        }
        if (status) {
            const server = state.serverAccess;
            status.textContent = server?.unprotected
                ? 'Warning: JARVIS_ACCESS_TOKEN is not set on the server, so the API routes are currently unprotected. Set it in Vercel, redeploy, then save the same value here.'
                : server?.required
                    ? (hasToken
                        ? 'The server requires an access token and this device has one saved.'
                        : 'The server requires an access token. Save the JARVIS_ACCESS_TOKEN value here to use this deployment.')
                    : 'If JARVIS_ACCESS_TOKEN is set on the server, save the same value here. Until it is set, the API routes are unprotected.';
        }
    }

    function saveFromSettings(root = documentRef) {
        const input = root?.getElementById?.('access-token-input');
        const value = String(input?.value || '').trim();
        if (!value) {
            notifyFn('Enter the access token first, or use Remove to clear the saved token.');
            return false;
        }
        setToken(value);
        state.diagnosticsPrompted = false;
        syncSettingsUi(root);
        notifyFn('Access token saved on this device.');
        globalThis.JarvisCapabilities?.refreshCapabilities?.();
        return true;
    }

    function clearFromSettings(root = documentRef) {
        clearStoredAccessToken({ storage, documentRef, locationRef });
        syncSettingsUi(root);
        notifyFn('Access token removed from this device.');
        return true;
    }

    return {
        state,
        getToken,
        setToken,
        clearToken: () => clearStoredAccessToken({ storage, documentRef, locationRef }),
        hasToken: () => Boolean(getToken()),
        wrapFetch,
        syncSettingsUi,
        saveFromSettings,
        clearFromSettings
    };
}

let installedClient = null;

/** Install the interceptor on window.fetch (idempotent). */
export function installAccessTokenFetchInterceptor(options = {}) {
    if (installedClient) return installedClient;
    const client = createAccessTokenClient(options);
    installedClient = client;
    // Re-mirror a previously saved token into the favicon cookie.
    const existing = client.getToken();
    if (existing) client.setToken(existing);
    if (typeof globalThis.fetch === 'function') {
        globalThis.fetch = client.wrapFetch(globalThis.fetch.bind(globalThis));
    }
    globalThis.JarvisAccessToken = client;
    return client;
}
