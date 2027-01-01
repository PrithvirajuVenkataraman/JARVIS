import { clearRoutingRegion, detectRoutingRegion } from './location-controller.js';

// Just-in-time permissions. The browser is the only authority for
// microphone and camera: JARVIS never shows its own upfront setup, never
// asks for more than the one permission a feature needs, and never keeps
// an app-level "off" that would stop a later feature tap from reaching
// the browser prompt again. Location keeps one app-level choice because
// it also governs ambient personalization (coarse routing region); that
// choice only suppresses ambient use, never an explicit location ask.
const PREF_KEY = 'jarvis_permission_preferences_v1';
const LEGACY_INTRO_KEY = 'jarvis_permission_intro_v1';
const names = ['geolocation', 'microphone', 'camera'];
const labels = { geolocation: 'Location', microphone: 'Microphone', camera: 'Camera' };
const descriptions = {
    geolocation: 'Local weather, places and directions',
    microphone: 'Voice typing and Converse',
    camera: 'Camera capture for visual questions'
};
const PERMISSION_QUERY_TIMEOUT_MS = 250;
let installed = false;

async function queryBrowserPermission(nav, name) {
    if (!nav?.permissions?.query) return 'prompt';
    try {
        const res = await Promise.race([
            nav.permissions.query({ name }),
            new Promise(resolve => setTimeout(() => resolve({ state: 'prompt' }), PERMISSION_QUERY_TIMEOUT_MS))
        ]);
        return String(res?.state || 'prompt').toLowerCase();
    } catch {
        return 'prompt';
    }
}

function storedLocationChoice() {
    try {
        const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(PREF_KEY) : null;
        if (!raw) return true;
        return JSON.parse(raw)?.geolocation !== false;
    } catch {
        return true;
    }
}

// Microphone/camera are always reported as allowed-to-ask: whether they
// are actually granted is the browser's decision, made when the feature
// runs. A legacy stored "off" for them is ignored (and migrated away in
// install) so saying no once can never block a later Converse, dictation
// or camera tap from prompting again.
export function getPermissionChoices() {
    return { microphone: true, camera: true, geolocation: storedLocationChoice() };
}

function clearDeviceLocation() {
    globalThis.__jarvisLastResolvedLocation = null;
    globalThis.__jarvisActiveTurnUserLocation = null;
    clearRoutingRegion();
}

export function setPermissionChoice(name, allowed) {
    if (name !== 'geolocation') return getPermissionChoices();
    if (!allowed) clearDeviceLocation();
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem(PREF_KEY, JSON.stringify({ geolocation: Boolean(allowed) }));
        }
    } catch { /* storage optional */ }
    return getPermissionChoices();
}

function isAvailable(nav, name) {
    return name === 'geolocation' ? Boolean(nav?.geolocation) : Boolean(nav?.mediaDevices?.getUserMedia);
}

// `explicit` marks a direct user ask for the feature (tap or question).
// Only ambient/personalization use honours the app-level location choice;
// an explicit ask always reaches the browser, which prompts or refuses.
export async function getEffectivePermission(name, nav = globalThis.navigator, { explicit = false } = {}) {
    if (!names.includes(name)) return { allowed: false, state: 'unavailable' };
    if (name === 'geolocation' && !explicit && !storedLocationChoice()) {
        return { allowed: false, state: 'disabled_by_user' };
    }
    if (!isAvailable(nav, name)) return { allowed: false, state: 'unavailable' };
    const state = await queryBrowserPermission(nav, name);
    if (state === 'denied') return { allowed: false, state: 'denied' };
    return { allowed: true, state };
}

export async function permissionStates(nav = navigator) {
    const entries = await Promise.all(names.map(async name => {
        if (!isAvailable(nav, name)) return [name, 'unavailable'];
        if (name === 'geolocation' && !storedLocationChoice()) return [name, 'off'];
        return [name, await queryBrowserPermission(nav, name)];
    }));
    return Object.fromEntries(entries);
}

export function deniedGuidance(name) {
    const label = labels[name] || 'This permission';
    return `${label} is blocked for this site. Tap the site-settings (lock) icon in your browser address bar, allow ${label}, then try again.`;
}

// Ask the browser for exactly one permission. Call this only from the
// feature's own user gesture. When the browser state is "denied" the
// call is still made: browsers that allow re-prompting show their prompt
// again, browsers that do not refuse immediately, and the caller then
// shows deniedGuidance instead of a fake retry loop.
export async function requestPermission(name, { nav = navigator } = {}) {
    if (!names.includes(name) || !isAvailable(nav, name)) return 'unavailable';
    try {
        if (name === 'geolocation') {
            const pos = await new Promise((resolve, reject) => nav.geolocation.getCurrentPosition(resolve, reject, { timeout: 15000, maximumAge: 0 }));
            const lat = pos?.coords?.latitude === null || pos?.coords?.latitude === undefined ? NaN : Number(pos.coords.latitude);
            const lon = pos?.coords?.longitude === null || pos?.coords?.longitude === undefined ? NaN : Number(pos.coords.longitude);
            if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
                globalThis.__jarvisLastResolvedLocation = {
                    latitude: lat,
                    longitude: lon,
                    accuracy: Number(pos?.coords?.accuracy) || null,
                    approximate: false,
                    source: 'browser_geolocation',
                    updatedAt: Date.now()
                };
            }
            // A fresh grant is the newest explicit choice: ambient
            // location use follows it until turned off in Settings.
            setPermissionChoice('geolocation', true);
            if (installed) void detectRoutingRegion({ nav, position: pos });
        } else {
            const stream = await nav.mediaDevices.getUserMedia(name === 'microphone' ? { audio: true } : { video: true });
            for (const track of stream.getTracks()) track.stop();
        }
        return 'granted';
    } catch (error) {
        if (error?.name === 'NotAllowedError' || error?.code === 1) return 'denied';
        if (name === 'geolocation') {
            const polled = await queryBrowserPermission(nav, name);
            return polled === 'granted' ? 'granted' : 'unavailable';
        }
        return 'unavailable';
    }
}

export function close() { document.getElementById('device-permissions-modal')?.remove(); }

// Settings entry point only; never shown at startup. A plain status list:
// each row asks the browser for that one permission when tapped, and a
// blocked row explains where the browser keeps the real switch.
export async function show() {
    if (document.getElementById('device-permissions-modal')) return;
    const states = await permissionStates();
    const modal = document.createElement('div');
    modal.id = 'device-permissions-modal'; modal.className = 'permissions-modal-backdrop';
    modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-labelledby', 'permission-title');
    modal.innerHTML = `<section class="permissions-modal-panel"><button type="button" class="permission-close" data-dialog-close aria-label="Close">×</button>
        <h2 id="permission-title" tabindex="-1" data-dialog-initial-focus>Device permissions</h2><p>Your browser asks only when you use a feature, such as Converse, the camera or local weather. You can also allow one here.</p>
        <div class="permission-rows">${names.map(name => `<div class="permission-row"><div><strong>${labels[name]}</strong><span>${descriptions[name]}</span></div><div class="permission-row-controls"><span data-permission="${name}"></span><button type="button" class="permission-ask" data-permission-ask="${name}" hidden></button></div></div>`).join('')}</div>
        <p class="permission-result" role="status" aria-live="polite"></p></section>`;
    const update = (name, state) => {
        states[name] = state;
        const element = modal.querySelector(`[data-permission="${name}"]`);
        if (element) {
            element.textContent = ({ granted: 'Allowed', denied: 'Blocked', waiting: 'Waiting for browser', unavailable: 'Unavailable', prompt: 'Not asked yet', off: 'Off' })[state] || 'Not asked yet';
        }
        const ask = modal.querySelector(`[data-permission-ask="${name}"]`);
        if (ask) {
            ask.hidden = !(state === 'prompt' || state === 'denied' || state === 'off');
            ask.textContent = state === 'off' ? 'Turn on' : state === 'denied' ? 'Try again' : 'Allow';
            ask.setAttribute('aria-label', `${ask.textContent} ${labels[name]}`);
        }
    };
    for (const name of names) update(name, states[name]);
    for (const name of names) {
        modal.querySelector(`[data-permission-ask="${name}"]`)?.addEventListener('click', async event => {
            const button = event.currentTarget;
            button.disabled = true;
            update(name, 'waiting');
            const result = await requestPermission(name);
            button.disabled = false;
            update(name, result);
            modal.querySelector('.permission-result').textContent = result === 'denied'
                ? deniedGuidance(name)
                : result === 'granted' ? `${labels[name]} allowed.` : '';
        });
    }
    modal.querySelector('[data-dialog-close]').onclick = close;
    modal.addEventListener('click', event => { if (event.target === modal) close(); });
    modal.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); close(); } });
    document.body.append(modal); modal.querySelector('#permission-title').focus({ preventScroll: true });
}

function migrateLegacyPreferences() {
    try {
        localStorage.removeItem(LEGACY_INTRO_KEY);
        const raw = localStorage.getItem(PREF_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (parsed && ('microphone' in parsed || 'camera' in parsed)) {
            localStorage.setItem(PREF_KEY, JSON.stringify({ geolocation: parsed.geolocation !== false }));
        }
    } catch { /* storage optional */ }
}

export function install() {
    if (installed) return;
    installed = true;
    migrateLegacyPreferences();
    window.addEventListener('pagehide', close);
    // Ambient region detection only ever uses an already-granted
    // permission; it never prompts. The first prompt happens on the
    // feature gesture that needs location.
    void Promise.resolve().then(() => navigator.permissions?.query({ name: 'geolocation' })).then(status => {
        if (!status) return;
        const update = (changed = false) => {
            if (status.state === 'granted' && storedLocationChoice()) {
                void detectRoutingRegion();
            } else if (changed || status.state === 'denied') clearDeviceLocation();
        };
        status.addEventListener?.('change', () => update(true));
        update();
    }).catch(() => {});
    window.addEventListener('storage', event => {
        if (event.key === PREF_KEY && !storedLocationChoice()) clearDeviceLocation();
    });
}
