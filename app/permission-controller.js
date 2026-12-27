import { clearRoutingRegion, detectRoutingRegion } from './location-controller.js';

const SEEN_KEY = 'jarvis_permission_intro_v1';
const PREF_KEY = 'jarvis_permission_preferences_v1';
const names = ['geolocation', 'microphone', 'camera'];
const labels = { geolocation: 'Location', microphone: 'Microphone', camera: 'Camera' };
const PERMISSION_QUERY_TIMEOUT_MS = 250;
let generation = 0;
let installed = false;
let requestingLocation = false;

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

export function getPermissionChoices() {
    const defaults = { microphone: true, camera: true, geolocation: true };
    try {
        const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(PREF_KEY) : null;
        if (!raw) return defaults;
        const parsed = JSON.parse(raw);
        for (const name of names) {
            if (typeof parsed?.[name] === 'boolean') defaults[name] = parsed[name];
        }
    } catch { /* fallback to defaults */ }
    return defaults;
}

function clearDeviceLocation() {
    globalThis.__jarvisLastResolvedLocation = null;
    globalThis.__jarvisActiveTurnUserLocation = null;
    clearRoutingRegion();
}

export function setPermissionChoice(name, allowed) {
    if (!names.includes(name)) return;
    const current = getPermissionChoices();
    current[name] = Boolean(allowed);
    if (name === 'geolocation' && !allowed) clearDeviceLocation();
    try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(PREF_KEY, JSON.stringify(current));
    } catch { /* storage optional */ }
    return current;
}

export async function getEffectivePermission(name, nav = globalThis.navigator) {
    if (!names.includes(name)) return { allowed: false, state: 'unavailable' };
    const choices = getPermissionChoices();
    if (choices[name] === false) {
        return { allowed: false, state: 'disabled_by_user' };
    }
    const available = name === 'geolocation' ? Boolean(nav?.geolocation) : Boolean(nav?.mediaDevices?.getUserMedia);
    if (!available) return { allowed: false, state: 'unavailable' };
    const state = await queryBrowserPermission(nav, name);
    if (state === 'denied') return { allowed: false, state: 'denied' };
    return { allowed: true, state };
}

export async function permissionStates(nav = navigator) {
    const choices = getPermissionChoices();
    const entries = await Promise.all(names.map(async name => {
        if (choices[name] === false) return [name, 'denied'];
        if (name === 'geolocation' ? !nav.geolocation : !nav.mediaDevices?.getUserMedia) return [name, 'unavailable'];
        return [name, await queryBrowserPermission(nav, name)];
    }));
    return Object.fromEntries(entries);
}

export async function requestPermissions({ nav = navigator, onState = () => {}, active = () => true, allowed = null, initialStates = null } = {}) {
    const states = initialStates ? { ...initialStates } : await permissionStates(nav);

    const promptOne = async name => {
        if (!active()) return;
        if (allowed && allowed[name] === false) {
            setPermissionChoice(name, false);
            states[name] = 'denied';
            onState(name, 'denied');
            return;
        }
        if (allowed && allowed[name] === true) {
            setPermissionChoice(name, true);
        }
        if (states[name] === 'unavailable' || states[name] === 'granted') {
            if (installed && name === 'geolocation' && states[name] === 'granted') void detectRoutingRegion({ nav });
            onState(name, states[name]);
            return;
        }
        if (states[name] === 'denied' && !allowed?.[name]) {
            onState(name, states[name]);
            return;
        }
        onState(name, 'waiting');
        try {
            if (name === 'geolocation') {
                requestingLocation = true;
                const pos = await new Promise((resolve, reject) => nav.geolocation.getCurrentPosition(resolve, reject, { timeout: 15000, maximumAge: 0}));
                const lat = pos?.coords?.latitude === null || pos?.coords?.latitude === undefined ? NaN : Number(pos.coords.latitude);
                const lon = pos?.coords?.longitude === null || pos?.coords?.longitude === undefined ? NaN : Number(pos.coords.longitude);
                if (active() && getPermissionChoices().geolocation && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
                    globalThis.__jarvisLastResolvedLocation = {
                        latitude: lat,
                        longitude: lon,
                        accuracy: Number(pos?.coords?.accuracy) || null,
                        approximate: false,
                        source: 'browser_geolocation',
                        updatedAt: Date.now()
                    };
                    if (installed) void detectRoutingRegion({ nav, position: pos });
                }
            } else {
                const stream = await nav.mediaDevices.getUserMedia(name === 'microphone' ? { audio: true } : { video: true });
                // Also release a stream that resolves after the setup was dismissed.
                for (const track of stream.getTracks()) track.stop();
            }
            states[name] = 'granted';
        } catch (error) {
            states[name] = error?.name === 'NotAllowedError' || error?.code === 1 ? 'denied' : 'unavailable';
            if (name === 'geolocation' && error?.code !== 1) {
                const polled = await queryBrowserPermission(nav, name);
                states[name] = polled === 'granted' ? 'granted' : 'unavailable';
            }
        } finally {
            if (name === 'geolocation') requestingLocation = false;
        }
        if (active()) onState(name, states[name]);
    };

    // Initiate Location and Microphone within the initial click gesture before optional Camera.
    await Promise.all([promptOne('geolocation'), promptOne('microphone')]);
    if (active()) {
        await promptOne('camera');
    }
    return states;
}

function remember(value = 'true') { try { localStorage.setItem(SEEN_KEY, value); } catch { /* Setup remains optional. */ } }
export function close() { generation++; remember('true'); document.getElementById('startup-permissions-modal')?.remove(); }
export function closeAfterEnable() { generation++; remember('enabled'); document.getElementById('startup-permissions-modal')?.remove(); }

export async function show() {
    if (document.getElementById('startup-permissions-modal')) return;
    const states = await permissionStates();
    const choices = getPermissionChoices();
    const modal = document.createElement('div');
    modal.id = 'startup-permissions-modal'; modal.className = 'permissions-modal-backdrop';
    modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-labelledby', 'permission-title');
    modal.innerHTML = `<section class="permissions-modal-panel"><button type="button" class="permission-close" data-dialog-close aria-label="Close">×</button>
        <h2 id="permission-title" tabindex="-1" data-dialog-initial-focus>Choose what JARVIS can use</h2><p>Turn on only what you want to set up. Your browser will ask for approval next; nothing is allowed yet.</p>
        <div class="permission-rows">${names.map(name => {
            const desc = ({ geolocation: 'Device location & local weather', microphone: 'Voice typing & converse mode', camera: 'Camera capture for visual questions' })[name];
            const isChecked = choices[name] !== false && states[name] !== 'denied';
            return `<div class="permission-row"><div><strong>${labels[name]}</strong><span>${desc}</span></div><div class="permission-row-controls"><span data-permission="${name}"></span><label class="permission-switch"><input type="checkbox" role="switch" data-permission-toggle="${name}" aria-label="Include ${labels[name]} in setup" ${isChecked ? 'checked' : ''}><span class="permission-switch-track" aria-hidden="true"></span></label></div></div>`;
        }).join('')}</div>
        <p class="permission-result" role="status" aria-live="polite"></p><button type="button" class="permission-enable">Enable permissions</button><button type="button" class="permission-later">Not now</button></section>`;
    const update = (name, state) => {
        const element = modal.querySelector(`[data-permission="${name}"]`);
        if (element) {
            element.textContent = ({ granted: 'Allowed', denied: 'Blocked', waiting: 'Awaiting approval', unavailable: 'Unavailable', prompt: 'Not asked yet' })[state] || 'Not asked yet';
        }
        const toggle = modal.querySelector(`[data-permission-toggle="${name}"]`);
        if (toggle && (state === 'granted' || state === 'denied')) {
            toggle.checked = state === 'granted';
        }
    };
    for (const name of names) update(name, states[name]);
    for (const name of names) {
        const toggle = modal.querySelector(`[data-permission-toggle="${name}"]`);
        if (toggle) {
            toggle.addEventListener('change', () => {
                const nextAllowed = Boolean(toggle.checked);
                setPermissionChoice(name, nextAllowed);
                if (!nextAllowed) {
                    update(name, 'denied');
                } else {
                    update(name, states[name] === 'denied' ? 'prompt' : states[name]);
                }
            });
        }
    }
    modal.querySelector('[data-dialog-close]').onclick = close;
    modal.querySelector('.permission-later').onclick = close;
    modal.addEventListener('click', event => { if (event.target === modal) close(); });
    modal.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); close(); } });
    modal.querySelector('.permission-enable').onclick = async event => {
        const id = ++generation; const button = event.currentTarget;
        const selected = Object.fromEntries(names.map(name => [name, Boolean(modal.querySelector(`[data-permission-toggle="${name}"]`)?.checked ?? true)]));
        button.disabled = true; button.textContent = 'Waiting for your browser…';
        const results = await requestPermissions({ onState: update, active: () => generation === id, allowed: selected, initialStates: states });
        if (generation !== id) return;
        remember('enabled');
        const enabledNames = names.filter(name => selected[name]);
        modal.querySelector('.permission-result').textContent = enabledNames.length > 0 && enabledNames.every(name => results[name] === 'granted')
            ? 'Permissions enabled.'
            : 'Setup complete. Features follow your selected permissions and browser settings.';
        button.textContent = 'Done'; button.disabled = false; button.onclick = closeAfterEnable;
        modal.querySelector('.permission-later').hidden = true;
    };
    document.body.append(modal); modal.querySelector('#permission-title').focus({ preventScroll: true });
}

export function install() {
    if (installed) return;
    installed = true;
    window.addEventListener('pagehide', () => { generation++; document.getElementById('startup-permissions-modal')?.remove(); });
    void Promise.resolve().then(() => navigator.permissions?.query({ name: 'geolocation' })).then(status => {
        if (!status) return;
        const update = (changed = false) => {
            if (status.state === 'granted' && getPermissionChoices().geolocation) {
                if (!requestingLocation) void detectRoutingRegion();
            } else if (changed || status.state === 'denied') clearDeviceLocation();
        };
        status.addEventListener?.('change', () => update(true));
        update();
    }).catch(() => {});
    window.addEventListener('storage', event => {
        if (event.key === PREF_KEY && !getPermissionChoices().geolocation) clearDeviceLocation();
    });
    let seen = ''; try { seen = localStorage.getItem(SEEN_KEY) || ''; } catch { /* session only */ }
    if (seen !== 'true') {
        queueMicrotask(async () => {
            const states = await permissionStates();
            const coreGranted = ['geolocation', 'microphone'].every(name => states[name] === 'granted' || states[name] === 'unavailable');
            if (coreGranted) remember(seen === 'enabled' ? 'enabled' : 'true');
            else if (!document.querySelector('[role="dialog"]:not([aria-hidden="true"])')) void show();
        });
    }
}
