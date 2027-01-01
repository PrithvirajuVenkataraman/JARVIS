// Explicit preparation uses real received bytes, not simulated progress.
let tinyAsrPreparation = null;
function syncTinyASRPreparation() {
    const state = tinyAsrPreparation;
    if (!state) return;
    const status = document.getElementById('settings-stt-status');
    const button = document.getElementById('settings-stt-prepare');
    const progress = document.getElementById('settings-stt-progress');
    const details = document.getElementById('settings-stt-progress-detail');
    const loader = document.getElementById('settings-stt-loader');
    if (!status || !button || !progress || !loader || !details) return;
    button.disabled = state.busy;
    button.textContent = state.busy ? 'Preparing…' : state.failed ? 'Retry download' : 'Prepare local pack';
    button.classList.toggle('settings-stt-busy', state.busy);
    for (const id of ['settings-stt-engine','settings-stt-language']) {
        const select = document.getElementById(id); if (select) select.disabled = state.busy;
    }
    status.textContent = state.message;
    loader.hidden = !state.busy;
    const event = state.event;
    if (event?.totalBytes > 0 && event.asset !== 'runtime' && event.phase !== 'initializing') {
        const percent = Math.floor(100 * event.loadedBytes / event.totalBytes);
        progress.value = percent;
        details.textContent = percent + '% · ' + (event.loadedBytes / 1048576).toFixed(1) + ' / ' + (event.totalBytes / 1048576).toFixed(1) + ' MB available';
    } else {
        progress.removeAttribute('value'); details.textContent = '';
    }
}
async function prepareTinyASRFromSettings() {
    const api = window.JarvisSpeechEngine;
    if (!api || tinyAsrPreparation?.busy) return;
    const language = api.getSpeechRecognitionPreferences().language;
    tinyAsrPreparation = { busy: true, message: 'Preparing the local speech pack…' };
    syncTinyASRPreparation();
    try {
        const result = await api.prepareTinyASR(language, { onProgress(event) {
            tinyAsrPreparation.event = event;
            tinyAsrPreparation.message = event.phase === 'verifying' ? 'Verifying speech assets…' :
                event.phase === 'initializing' ? 'Initializing local speech recognition…' :
                    event.phase === 'cached' ? 'Checking saved speech assets…' :
                        event.asset === 'runtime' ? 'Downloading the local runtime…' : 'Downloading speech assets…';
            syncTinyASRPreparation();
        } });
        tinyAsrPreparation.message = result.cached ? 'Local pack prepared. Ready for offline use.' : 'Model loaded, but this browser could not save it for offline use.';
    } catch {
        tinyAsrPreparation.failed = true;
        tinyAsrPreparation.message = 'Could not prepare TinyASR. Check your connection and retry.';
    } finally {
        tinyAsrPreparation.busy = false;
        syncTinyASRPreparation();
    }
}
function updateSpeechRecognitionSettings(name,value) {
    const api = window.JarvisSpeechEngine;
    if (!api || tinyAsrPreparation?.busy) return;
    tinyAsrPreparation = null;
    const prefs = api.setSpeechRecognitionPreference(name,value);
    const status = document.getElementById('settings-stt-status');
    const button = document.getElementById('settings-stt-prepare');
    if (button) button.textContent = 'Prepare local pack';
    if (status) status.textContent = prefs.prepared ? 'This language pack was previously prepared.' : 'Prepare a language pack to use local speech recognition.';
}
function automaticRegionLabel() {
    const region = window.JarvisLocation?.getRoutingRegion?.();
    return [region?.state, region?.country].filter(Boolean).join(', ');
}

function automaticRegionPlaceholder() {
    const label = automaticRegionLabel();
    return label ? `Automatic (${label})` : 'Automatic';
}

function isLocationSettingEnabled() {
    try {
        return window.JarvisPermissions?.getPermissionChoices?.()?.geolocation !== false;
    } catch {
        return true;
    }
}

function syncLocationSettingsUi(root = document, { detecting = false } = {}) {
    const toggle = root.getElementById ? root.getElementById('settings-location-toggle') : document.getElementById('settings-location-toggle');
    const details = root.getElementById ? root.getElementById('settings-location-details') : document.getElementById('settings-location-details');
    const status = root.getElementById ? root.getElementById('settings-location-current') : document.getElementById('settings-location-current');
    const manualToggle = root.getElementById ? root.getElementById('settings-location-manual-toggle') : document.getElementById('settings-location-manual-toggle');
    const manualWrap = root.getElementById ? root.getElementById('settings-location-manual-wrap') : document.getElementById('settings-location-manual-wrap');
    const input = root.getElementById ? root.getElementById('settings-geographic-preference') : document.getElementById('settings-geographic-preference');
    if (input) input.placeholder = automaticRegionPlaceholder();
    const enabled = isLocationSettingEnabled();
    const manualValue = String(localStorage.getItem('jarvis_geographic_preference') || '').trim();
    const detected = automaticRegionLabel();
    if (toggle) {
        toggle.checked = enabled;
        toggle.setAttribute('aria-checked', String(enabled));
    }
    if (details) details.hidden = !enabled;
    const showManual = Boolean(manualToggle?.checked || manualValue);
    if (manualToggle && manualValue) manualToggle.checked = true;
    if (manualWrap) manualWrap.hidden = !enabled || !showManual;
    if (status) {
        if (!enabled) status.textContent = 'Location is off.';
        else if (manualValue) status.textContent = `Current location: ${manualValue}`;
        else if (detected) status.textContent = `Current location: ${detected}`;
        else if (detecting) status.textContent = 'Detecting your location…';
        else status.textContent = 'Not detected yet. Allow Location in your browser or enter manually.';
    }
}

const locationSuggestionCache = new Map();

function bindLocationAutocomplete(modal) {
    const input = modal.querySelector('#settings-geographic-preference');
    const list = modal.querySelector('#settings-location-suggestions');
    const manualToggle = modal.querySelector('#settings-location-manual-toggle');
    if (!input || !list || input.dataset.autocompleteBound === '1') return;
    input.dataset.autocompleteBound = '1';

    let timer = null;
    let controller = null;
    let activeIndex = -1;
    let items = [];

    const closeList = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        controller?.abort();
        controller = null;
        items = [];
        activeIndex = -1;
        list.replaceChildren();
        list.hidden = true;
        input.setAttribute('aria-expanded', 'false');
        input.removeAttribute('aria-activedescendant');
    };

    const acceptSuggestion = item => {
        if (!item?.value) return;
        const val = String(item.value).trim().slice(0, 80);
        input.value = val;
        if (val) localStorage.setItem('jarvis_geographic_preference', val);
        else localStorage.removeItem('jarvis_geographic_preference');
        closeList();
        syncLocationSettingsUi(document);
    };

    const updateHighlight = () => {
        const buttons = list.querySelectorAll('.settings-location-suggestion');
        buttons.forEach((btn, idx) => {
            const isActive = idx === activeIndex;
            btn.classList.toggle('is-active', isActive);
            btn.setAttribute('aria-selected', String(isActive));
            if (isActive) {
                input.setAttribute('aria-activedescendant', btn.id);
                btn.scrollIntoView?.({ block: 'nearest' });
            }
        });
        if (activeIndex < 0) input.removeAttribute('aria-activedescendant');
    };

    const renderList = suggestions => {
        list.replaceChildren();
        items = Array.isArray(suggestions) ? suggestions : [];
        activeIndex = -1;
        if (!items.length) {
            list.hidden = true;
            input.setAttribute('aria-expanded', 'false');
            input.removeAttribute('aria-activedescendant');
            return;
        }
        items.forEach((item, idx) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.id = `settings-location-option-${idx}`;
            btn.className = 'settings-location-suggestion';
            btn.setAttribute('role', 'option');
            btn.setAttribute('aria-selected', 'false');
            const primary = document.createElement('span');
            primary.className = 'settings-location-suggestion-label';
            primary.textContent = item.label || item.value;
            btn.appendChild(primary);
            if (item.detail) {
                const detail = document.createElement('span');
                detail.className = 'settings-location-suggestion-detail';
                detail.textContent = item.detail;
                btn.appendChild(detail);
            }
            btn.addEventListener('pointerdown', event => { event.preventDefault(); });
            btn.addEventListener('click', () => acceptSuggestion(item));
            list.appendChild(btn);
        });
        list.hidden = false;
        input.setAttribute('aria-expanded', 'true');
    };

    const fetchSuggestions = raw => {
        const query = String(raw || '').trim();
        if (query.length < 2) { closeList(); return; }
        const cacheKey = query.toLowerCase(); // Realtime policy: suggestions fetched live.
        controller?.abort();
        const reqController = new AbortController();
        controller = reqController;
        const lookup = window.JarvisLocation?.searchLocationSuggestions;
        if (typeof lookup !== 'function') return;
        Promise.resolve(lookup(query, { signal: reqController.signal, limit: 6 })).then(results => {
            if (controller !== reqController || reqController.signal.aborted || !input.isConnected) return;
            const listData = Array.isArray(results) ? results : [];
            if (input.value.trim().toLowerCase() === cacheKey) renderList(listData);
        }).catch(() => {});
    };

    input.addEventListener('input', () => {
        if (timer) clearTimeout(timer);
        const current = input.value;
        if (current.trim().length < 2) { closeList(); return; }
        timer = setTimeout(() => { timer = null; fetchSuggestions(current); }, 200);
    });

    input.addEventListener('keydown', event => {
        if (list.hidden || !items.length) return;
        if (event.key === 'ArrowDown') {
            event.preventDefault();
            activeIndex = (activeIndex + 1) % items.length;
            updateHighlight();
        } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            activeIndex = activeIndex <= 0 ? items.length - 1 : activeIndex - 1;
            updateHighlight();
        } else if (event.key === 'Enter' && activeIndex >= 0 && items[activeIndex]) {
            event.preventDefault();
            event.stopPropagation();
            acceptSuggestion(items[activeIndex]);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeList();
        }
    });

    input.addEventListener('blur', () => {
        setTimeout(() => {
            if (!list.contains(document.activeElement)) closeList();
        }, 120);
    });

    manualToggle?.addEventListener('change', () => {
        if (!manualToggle.checked) closeList();
    });
}

window.addEventListener('jarvis:routing-region', () => {
    syncLocationSettingsUi(document);
});

function showHelpModal() {
            document.getElementById('help-modal')?.remove();
            window.__helpModalReturnFocus = document.activeElement;
            window.__currentSettingsView = 'main';
            currentSettingsView = 'main';
            const modal = document.createElement('div');
            modal.id = 'help-modal';
            modal.className = 'fixed inset-0 bg-black/80 z-[100] flex items-center justify-center p-3 sm:p-4 md:p-6';
            modal.style.zIndex = '100';
            modal.tabIndex = -1;
            modal.setAttribute('role', 'dialog');
            modal.setAttribute('aria-modal', 'true');
            modal.setAttribute('aria-labelledby', 'help-modal-title');

            const modalOpenedAt = Date.now();
            let isBackdropPointerDown = false;
            modal.addEventListener('pointerdown', (e) => {
                isBackdropPointerDown = (e.target === modal);
            });
            modal.addEventListener('click', async (e) => {
                if (e.target === modal && isBackdropPointerDown && (Date.now() - modalOpenedAt > 250)) {
                    if (window.__currentSettingsView === 'byok' && typeof saveByokKeys === 'function') {
                        await saveByokKeys(false);
                    }
                    // Custom instructions go through closeHelpModal's discard
                    // confirmation; backdrop must never silently save them.
                    closeHelpModal();
                }
                isBackdropPointerDown = false;
            });

            const currentSelectedModel = (typeof getSelectedModel === 'function' ? getSelectedModel() : 'auto') || 'auto';
            const currentPrompt = (typeof customSystemPrompt === 'string' ? customSystemPrompt : (window.customSystemPrompt || ''));
            const charCount = currentPrompt.length;
            const isPersonalized = typeof isPersonalizationEnabled === 'function' ? isPersonalizationEnabled() : true;
            const hasCustom = Boolean(currentPrompt && currentPrompt.trim().length > 0);
            const hasByok = Boolean(
                (localStorage.getItem('jarvis_byok_groq_sealed') || localStorage.getItem('jarvis_byok_groq') || localStorage.getItem('groq_api_key')) ||
                (localStorage.getItem('jarvis_byok_gemini_sealed') || localStorage.getItem('jarvis_byok_gemini') || localStorage.getItem('gemini_api_key'))
            );

            const sttPrefs = window.JarvisSpeechEngine?.getSpeechRecognitionPreferences?.() || {mode:'auto',language:'auto',prepared:false};
            const sttLanguages = window.JarvisSpeechEngine?.getSpeechRecognitionLanguages?.() || [{code:'auto',label:'Auto-detect'}];
            const voicePrefs = (typeof getVoicePreferences === 'function' ? getVoicePreferences() : { voiceURI: '', rate: 1.0, pauseSensitivity: 'balanced', soundEffects: true, nearFieldMode: 'balanced' });
            modal.innerHTML = `
                <div class="help-modal-enhanced">
                    <!-- Main Settings View -->
                    <div id="settings-view-main" class="settings-view-panel active">
                        <!-- Modal Header -->
                        <div class="help-modal-header">
                            <div aria-hidden="true"></div>
                            <div class="help-modal-title-block">
                                <h2 id="help-modal-title" class="settings-modal-heading">Settings</h2>
                            </div>
                            <button type="button" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { closeHelpModal() })} class="help-modal-ok-btn" aria-label="Close settings" style="background:#ffffff!important;color:#000000!important;-webkit-text-fill-color:#000000!important;font-weight:750!important;">
                                Done
                            </button>
                        </div>

                        <!-- Scrollable Modal Body -->
                        <div class="help-modal-body custom-scrollbar">

                            <!-- Section 0: AI MODEL & ROUTING -->
                            <div class="settings-section-label">AI model &amp; limits</div>
                            <div class="settings-group-card">
                                <!-- Model Selector Row -->
                                <div class="settings-row">
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-cyan" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                                <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/>
                                            </svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <label id="settings-model-label" for="model-selector" class="settings-row-title cursor-pointer">Default AI Model</label>
                                            <p class="settings-row-desc">Automatically picks the best available model for each question</p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right">
                                        <select id="model-selector" class="settings-select" ${window.JarvisTrustedUI.bindUiEvent("change", function(event) { setSelectedModel(this.value) })} aria-labelledby="settings-model-label">
                                            ${(window.APP_CONFIG || APP_CONFIG).models.filter(model => model.selectable !== false).map(model =>
                                                `<option value="${escapeHtml(model.id)}" ${currentSelectedModel === model.id ? 'selected' : ''}>${escapeHtml(model.label)}</option>`).join('')}
                                        </select>
                                    </div>
                                </div>

                                <!-- Personal API Keys Row -->
                                <button type="button" class="settings-row settings-row-interactive" id="settings-row-byok" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { switchSettingsView('byok') })} aria-label="Personal API Keys">
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-amber" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                                <circle cx="7.5" cy="15.5" r="4.5"/>
                                                <path d="m21 3-9.5 9.5"/>
                                                <path d="m15.5 7.5 3 3"/>
                                            </svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <h3 class="settings-row-title">Personal API Keys</h3>
                                            <p class="settings-row-desc">Pick your own free Groq or Gemini keys if you want higher daily limits</p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right">
                                        <span id="byok-status-badge" class="settings-row-status ${hasByok ? 'configured' : ''}">${hasByok ? 'Using custom key' : 'Built-in'}</span>
                                        <svg class="settings-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                            <path d="M9 18l6-6-6-6"/>
                                        </svg>
                                    </div>
                                </button>
                            </div>

                            <!-- Section: VOICE & AUDIO -->
                            <div class="settings-section-label">Voice &amp; audio</div>
                            <div class="settings-group-card">
                                <div class="settings-row">
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-cyan" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                                <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
                                                <path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>
                                                <path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path>
                                            </svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <label id="settings-voice-label" for="settings-voice-select" class="settings-row-title cursor-pointer">Spoken Voice</label>
                                            <p class="settings-row-desc">Pick the voice used for Read Aloud and Voice mode</p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right settings-voice-select-wrap">
                                        <select id="settings-voice-select" class="settings-select" ${window.JarvisTrustedUI.bindUiEvent("change", function(event) { window.setVoicePreference?.('voiceURI', this.value) })} aria-labelledby="settings-voice-label">
                                            <option value="">Auto (Recommended)</option>
                                        </select>
                                        <button type="button" id="btn-preview-voice" class="settings-chip-btn" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { window.previewSelectedVoice?.() })}>Preview</button>
                                    </div>
                                </div>

                                <div class="settings-row">
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-emerald" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"></rect><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3"></path></svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <label for="settings-stt-engine" class="settings-row-title cursor-pointer">Speech Recognition</label>
                                            <p class="settings-row-desc">Automatic uses prepared local models when available. TinyASR never uploads audio. Browser recognition applies to dictation; Converse uses Whisper unless TinyASR is selected or prepared in Automatic.</p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right">
                                        <select id="settings-stt-engine" class="settings-select" ${window.JarvisTrustedUI.bindUiEvent("change", function(event) { updateSpeechRecognitionSettings('mode', this.value); })}>
                                            <option value="auto" ${sttPrefs.mode === 'auto' ? 'selected' : ''}>Automatic (Recommended)</option>
                                            <option value="local" ${sttPrefs.mode === 'local' ? 'selected' : ''}>TinyASR (Local only)</option>
                                            <option value="whisper" ${sttPrefs.mode === 'whisper' ? 'selected' : ''}>Groq Whisper</option>
                                            <option value="browser" ${sttPrefs.mode === 'browser' ? 'selected' : ''}>Browser recognition</option>
                                        </select>
                                    </div>
                                </div>
                                <div class="settings-row">
                                    <div class="settings-row-left">
                                        <div class="settings-row-text">
                                            <label for="settings-stt-language" class="settings-row-title cursor-pointer">Speech Language</label>
                                            <p class="settings-row-desc">Choose a language or let TinyLID detect it. Auto-detect prepares English first; prepare other language packs individually before using them offline. Changes apply to the next recording.</p>
                                            <p id="settings-stt-status" class="settings-row-desc" role="status" aria-live="polite">${sttPrefs.prepared ? 'This language pack was previously prepared.' : 'Prepare a language pack to use local speech recognition.'}</p>
                                            <div id="settings-stt-loader" class="settings-stt-loader" hidden><progress id="settings-stt-progress" max="100" aria-label="Speech pack preparation progress"></progress><p id="settings-stt-progress-detail" class="settings-row-desc"></p></div>
                                        </div>
                                    </div>
                                    <div class="settings-row-right settings-voice-select-wrap">
                                        <select id="settings-stt-language" class="settings-select" ${window.JarvisTrustedUI.bindUiEvent("change", function(event) { updateSpeechRecognitionSettings('language', this.value); })}>
                                            ${sttLanguages.map(({code,label}) => `<option value="${code}" ${sttPrefs.language === code ? 'selected' : ''}>${label}</option>`).join('')}
                                        </select>
                                        <button type="button" id="settings-stt-prepare" class="settings-chip-btn" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { void prepareTinyASRFromSettings(); })}>Prepare local pack</button>
                                    </div>
                                </div>

                                <div class="settings-row">
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-purple" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                                <circle cx="12" cy="12" r="10"></circle>
                                                <polyline points="12 6 12 12 16 14"></polyline>
                                            </svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <label id="settings-voice-rate-label" for="settings-voice-rate" class="settings-row-title cursor-pointer">Speaking Speed</label>
                                            <p class="settings-row-desc">Adjust how fast JARVIS speaks replies</p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right">
                                        <select id="settings-voice-rate" class="settings-select" ${window.JarvisTrustedUI.bindUiEvent("change", function(event) { window.setVoicePreference?.('rate', this.value) })} aria-labelledby="settings-voice-rate-label">
                                            <option value="0.85" ${Math.abs(voicePrefs.rate - 0.85) < 0.05 ? 'selected' : ''}>0.85x (Slower)</option>
                                            <option value="1" ${Math.abs(voicePrefs.rate - 1.0) < 0.05 ? 'selected' : ''}>1.0x (Normal)</option>
                                            <option value="1.15" ${Math.abs(voicePrefs.rate - 1.15) < 0.05 ? 'selected' : ''}>1.15x</option>
                                            <option value="1.3" ${Math.abs(voicePrefs.rate - 1.3) < 0.05 ? 'selected' : ''}>1.3x (Faster)</option>
                                            <option value="1.5" ${Math.abs(voicePrefs.rate - 1.5) < 0.05 ? 'selected' : ''}>1.5x</option>
                                        </select>
                                    </div>
                                </div>

                                <div class="settings-row">
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-emerald" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                                <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"></path>
                                                <path d="M19 10v2a7 7 0 0 1-14 0v-2"></path>
                                                <line x1="12" y1="19" x2="12" y2="22"></line>
                                            </svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <label id="settings-converse-pause-label" for="settings-converse-pause" class="settings-row-title cursor-pointer">Voice Pause Timing</label>
                                            <p class="settings-row-desc">How long a pause ends a speech segment (reactor press sends)</p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right">
                                        <select id="settings-converse-pause" class="settings-select" ${window.JarvisTrustedUI.bindUiEvent("change", function(event) { window.setVoicePreference?.('pauseSensitivity', this.value) })} aria-labelledby="settings-converse-pause-label">
                                            <option value="fast" ${voicePrefs.pauseSensitivity === 'fast' ? 'selected' : ''}>Fast (0.9s)</option>
                                            <option value="balanced" ${voicePrefs.pauseSensitivity === 'balanced' ? 'selected' : ''}>Balanced (1.8s)</option>
                                            <option value="patient" ${voicePrefs.pauseSensitivity === 'patient' ? 'selected' : ''}>Patient (2.4s)</option>
                                        </select>
                                    </div>
                                </div>

                                <div class="settings-row">
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-emerald" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                                <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"></path>
                                                <path d="M19 10v2a7 7 0 0 1-14 0v-2"></path>
                                                <line x1="12" y1="19" x2="12" y2="22"></line>
                                            </svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <label id="settings-near-field-label" for="settings-near-field" class="settings-row-title cursor-pointer">Background Voices</label>
                                            <p class="settings-row-desc">Ignore TV and far-away voices in Voice mode</p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right">
                                        <select id="settings-near-field" class="settings-select" ${window.JarvisTrustedUI.bindUiEvent("change", function(event) { window.setVoicePreference?.('nearFieldMode', this.value) })} aria-labelledby="settings-near-field-label">
                                            <option value="balanced" ${(voicePrefs.nearFieldMode || 'balanced') === 'balanced' ? 'selected' : ''}>Balanced</option>
                                            <option value="strict" ${voicePrefs.nearFieldMode === 'strict' ? 'selected' : ''}>Strict</option>
                                            <option value="off" ${voicePrefs.nearFieldMode === 'off' ? 'selected' : ''}>Off</option>
                                        </select>
                                    </div>
                                </div>

                                <div class="settings-row settings-row-clickable" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { if(!event.target.closest('.settings-switch') && !event.target.closest('label')){ document.getElementById('settings-sound-effects-toggle')?.click(); } })}>
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-amber" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                                <path d="M9 18V5l12-2v13"></path>
                                                <circle cx="6" cy="18" r="3"></circle>
                                                <circle cx="18" cy="16" r="3"></circle>
                                            </svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <label id="settings-sound-effects-label" for="settings-sound-effects-toggle" class="settings-row-title cursor-pointer">Sound Chimes</label>
                                            <p class="settings-row-desc">Play a soft chime when Voice mode starts or stops</p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right">
                                        <label class="settings-switch">
                                            <input
                                                type="checkbox"
                                                id="settings-sound-effects-toggle"
                                                class="settings-switch-input"
                                                role="switch"
                                                aria-labelledby="settings-sound-effects-label"
                                                aria-checked="${voicePrefs.soundEffects ? 'true' : 'false'}"
                                                ${voicePrefs.soundEffects ? 'checked' : ''}
                                                ${window.JarvisTrustedUI.bindUiEvent("keydown", function(event) { if(event.key==='Enter'){event.preventDefault();this.click();} })}
                                                ${window.JarvisTrustedUI.bindUiEvent("change", function(event) { window.setVoicePreference?.('soundEffects', this.checked); this.setAttribute('aria-checked', String(this.checked)); })}>
                                            <span class="settings-switch-slider" aria-hidden="true"></span>
                                        </label>
                                    </div>
                                </div>
                            </div>

                            <!-- Section 1: PERSONALIZATION & BEHAVIOR -->
                            <div class="settings-section-label">Personalization &amp; behavior</div>
                            <div class="settings-group-card">
                                <!-- Custom Instructions Row -->
                                <button type="button" class="settings-row settings-row-interactive" id="settings-row-custom-instructions" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { switchSettingsView('custom_instructions') })} aria-label="Custom Instructions">
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-cyan" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                                <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/>
                                            </svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <h3 class="settings-row-title">Custom Instructions</h3>
                                            <p class="settings-row-desc">Tell JARVIS your preferred tone, detail level, or answer style.</p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right">
                                        <span id="custom-instructions-status" class="settings-row-status ${hasCustom ? 'configured' : ''}">${hasCustom ? 'Configured' : 'Default'}</span>
                                        <svg class="settings-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                            <path d="M9 18l6-6-6-6"/>
                                        </svg>
                                    </div>
                                </button>

                                <!-- Personalized Experience Row -->
                                <div class="settings-row settings-row-clickable" id="settings-row-personalization" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { if(!event.target.closest('.settings-switch') && !event.target.closest('label')){ document.getElementById('settings-personalization-toggle')?.click(); } })}>
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-purple" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                                <path d="M12 2a4 4 0 0 1 4 4c0 1.95-1.4 3.58-3.25 3.93L12 18l-3-3"/>
                                                <path d="M9.5 2a4 4 0 0 0-4 4c0 1.95 1.4 3.58 3.25 3.93"/>
                                                <path d="M17 14a5 5 0 0 1 3.5 8.5H3.5A5 5 0 0 1 7 14"/>
                                            </svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <label id="settings-personalization-label" for="settings-personalization-toggle" class="settings-row-title cursor-pointer">Personalized Experience</label>
                                            <p class="settings-row-desc">Save useful details for future chats. Turn off to pause learning and memory use.</p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right">
                                        <label class="settings-switch">
                                            <input
                                                type="checkbox"
                                                id="settings-personalization-toggle"
                                                class="settings-switch-input"
                                                role="switch"
                                                aria-labelledby="settings-personalization-label"
                                                aria-checked="${isPersonalized ? 'true' : 'false'}"
                                                ${isPersonalized ? 'checked' : ''}
                                                ${window.JarvisTrustedUI.bindUiEvent("keydown", function(event) { if(event.key==='Enter'){event.preventDefault();this.click();} })}
                                                ${window.JarvisTrustedUI.bindUiEvent("change", function(event) { handlePersonalizationToggleChange(this) })}>
                                            <span class="settings-switch-slider" aria-hidden="true"></span>
                                        </label>
                                    </div>
                                </div>

                                <div class="settings-row settings-location-block" id="settings-row-location">
                                    <div class="settings-row-main">
                                        <div class="settings-row-left">
                                            <div class="settings-icon-badge settings-icon-cyan" aria-hidden="true">
                                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                                    <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/>
                                                    <circle cx="12" cy="10" r="3"/>
                                                </svg>
                                            </div>
                                            <div class="settings-row-text">
                                                <label id="settings-location-label" for="settings-location-toggle" class="settings-row-title cursor-pointer">Location</label>
                                                <p class="settings-row-desc">Turn on to get personalized experience based on your location.</p>
                                            </div>
                                        </div>
                                        <div class="settings-row-right">
                                            <label class="settings-switch">
                                                <input
                                                    type="checkbox"
                                                    id="settings-location-toggle"
                                                    class="settings-switch-input"
                                                    role="switch"
                                                    aria-labelledby="settings-location-label"
                                                    aria-checked="${isLocationSettingEnabled() ? 'true' : 'false'}"
                                                    ${isLocationSettingEnabled() ? 'checked' : ''}
                                                    ${window.JarvisTrustedUI.bindUiEvent("keydown", function(event) { if(event.key==='Enter'){event.preventDefault();this.click();} })}
                                                    ${window.JarvisTrustedUI.bindUiEvent("change", function() {
                                                        const on = Boolean(this.checked);
                                                        window.JarvisPermissions?.setPermissionChoice?.('geolocation', on);
                                                        syncLocationSettingsUi(document, { detecting: on && !automaticRegionLabel() });
                                                        if (on && !automaticRegionLabel()) {
                                                            Promise.resolve(window.JarvisLocation?.detectRoutingRegion?.()).finally(() => syncLocationSettingsUi(document));
                                                        }
                                                    })}>
                                                <span class="settings-switch-slider" aria-hidden="true"></span>
                                            </label>
                                        </div>
                                    </div>
                                    <div id="settings-location-details" class="settings-location-details" ${isLocationSettingEnabled() ? '' : 'hidden'}>
                                        <div class="settings-location-status-line">
                                            <span id="settings-location-current" class="settings-row-desc settings-row-meta" role="status"></span>
                                            <label class="settings-location-manual-check">
                                                <input
                                                    type="checkbox"
                                                    id="settings-location-manual-toggle"
                                                    ${(localStorage.getItem('jarvis_geographic_preference') || '').trim() ? 'checked' : ''}
                                                    ${window.JarvisTrustedUI.bindUiEvent("change", function() {
                                                        const wrap = document.getElementById('settings-location-manual-wrap');
                                                        const inp = document.getElementById('settings-geographic-preference');
                                                        if (this.checked) {
                                                            if (wrap) wrap.hidden = false;
                                                            inp?.focus?.({ preventScroll: true });
                                                        } else {
                                                            localStorage.removeItem('jarvis_geographic_preference');
                                                            if (inp) inp.value = '';
                                                            if (wrap) wrap.hidden = true;
                                                            syncLocationSettingsUi(document);
                                                        }
                                                    })}>
                                                <span>Enter manually</span>
                                            </label>
                                        </div>
                                        <div id="settings-location-manual-wrap" class="settings-location-manual-wrap" ${(localStorage.getItem('jarvis_geographic_preference') || '').trim() ? '' : 'hidden'}>
                                            <input id="settings-geographic-preference" class="settings-location-input" maxlength="80" autocomplete="off"
                                                role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="settings-location-suggestions"
                                                aria-label="Manual location"
                                                placeholder="${escapeHtml(automaticRegionPlaceholder())}"
                                                value="${escapeHtml(localStorage.getItem('jarvis_geographic_preference') || '')}"
                                                ${window.JarvisTrustedUI.bindUiEvent('input', function() {
                                                    const val = this.value.trim().slice(0, 80);
                                                    if (val) localStorage.setItem('jarvis_geographic_preference', val);
                                                    else localStorage.removeItem('jarvis_geographic_preference');
                                                    syncLocationSettingsUi(document);
                                                })}
                                                ${window.JarvisTrustedUI.bindUiEvent('change', function() {
                                                    const val = this.value.trim().slice(0, 80);
                                                    if (val) localStorage.setItem('jarvis_geographic_preference', val);
                                                    else localStorage.removeItem('jarvis_geographic_preference');
                                                    syncLocationSettingsUi(document);
                                                })}>
                                            <div id="settings-location-suggestions" class="settings-location-suggestions" role="listbox" aria-label="Location suggestions" hidden></div>
                                        </div>
                                    </div>
                                </div>
                                <!-- Saved Memories Row -->
                                <div class="settings-row">
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-purple" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                                <circle cx="12" cy="12" r="3"/>
                                                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>
                                            </svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <h3 class="settings-row-title">Saved Memories</h3>
                                            <p class="settings-row-desc">View, edit, or delete facts JARVIS remembers about you</p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right">
                                        <button type="button" class="settings-action-btn" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { closeHelpModal(); showMemoryManager(); })}>
                                            <span>Manage</span>
                                        </button>
                                    </div>
                                </div>
                            </div>

                            <!-- Section 2: TOOLS & ARCHIVES -->
                            <div class="settings-section-label">Tools &amp; archives</div>
                            <div class="settings-group-card">
                                <!-- Export Conversation Row -->
                                <div class="settings-row" style="flex-wrap: wrap; gap: 10px;">
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-emerald" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                                                <polyline points="7 10 12 15 17 10"/>
                                                <line x1="12" y1="15" x2="12" y2="3"/>
                                            </svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <h3 class="settings-row-title">Export Conversation</h3>
                                            <p class="settings-row-desc">Download this conversation in your preferred format</p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right settings-export-buttons">
                                        <button type="button" id="settings-export-trigger" class="settings-action-btn settings-export-trigger" aria-haspopup="menu" aria-expanded="false" aria-controls="settings-export-menu" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { toggleSettingsExportMenu(this) })}>
                                            <span>Export</span>
                                            <svg class="settings-export-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
                                        </button>
                                        <div id="settings-export-menu" class="settings-export-menu hidden" role="menu" aria-label="Export conversation formats" hidden>
                                            <button type="button" role="menuitem" class="settings-export-format-item" data-export-format="pdf" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { exportCurrentChat('pdf'); toggleSettingsExportMenu(null, false) })}>
                                                <span>PDF Document</span>
                                                <span class="settings-export-ext">.pdf</span>
                                            </button>
                                            <button type="button" role="menuitem" class="settings-export-format-item" data-export-format="docx" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { exportCurrentChat('docx'); toggleSettingsExportMenu(null, false) })}>
                                                <span>Word Document</span>
                                                <span class="settings-export-ext">.doc</span>
                                            </button>
                                            <button type="button" role="menuitem" class="settings-export-format-item" data-export-format="markdown" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { exportCurrentChat('markdown'); toggleSettingsExportMenu(null, false) })}>
                                                <span>Markdown</span>
                                                <span class="settings-export-ext">.md</span>
                                            </button>
                                            <button type="button" role="menuitem" class="settings-export-format-item" data-export-format="txt" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { exportCurrentChat('txt'); toggleSettingsExportMenu(null, false) })}>
                                                <span>Plain Text</span>
                                                <span class="settings-export-ext">.txt</span>
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            </div>

                            <!-- Section 3: SAFETY & DATA -->
                            <div class="settings-section-label">Safety &amp; data</div>
                            <div class="settings-group-card">
                                <!-- Privacy & Safety Row -->
                                <button type="button" class="settings-row settings-row-interactive" id="settings-row-compliance" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { switchSettingsView('compliance') })} aria-label="Privacy and Safety">
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-cyan" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
                                            </svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <h3 class="settings-row-title">Privacy &amp; Safety</h3>
                                            <p class="settings-row-desc">Hide private details automatically and check activity</p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right">
                                        <svg class="settings-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                            <path d="M9 18l6-6-6-6"/>
                                        </svg>
                                    </div>
                                </button>

                                <!-- Storage & Backups Row -->
                                <button type="button" class="settings-row settings-row-interactive" id="settings-row-workspace-durability" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { switchSettingsView('workspace_durability') })} aria-label="Storage and Backups">
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-emerald" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                                <ellipse cx="12" cy="5" rx="9" ry="3"/>
                                                <path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/>
                                                <path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/>
                                            </svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <h3 class="settings-row-title">Storage &amp; Backups</h3>
                                            <p class="settings-row-desc">Back up your chats or transfer them to another device</p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right">
                                        <svg class="settings-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                            <path d="M9 18l6-6-6-6"/>
                                        </svg>
                                    </div>
                                </button>

                                <!-- Saved Chats & History Row: same chevron-row rhythm
                                     as Privacy & Safety and Storage & Backups above it.
                                     Counts sit quietly in the subtitle; the destructive
                                     action lives in the detail view, not as a pill here. -->
                                <button type="button" class="settings-row settings-row-interactive settings-saved-chats-row" id="settings-row-saved-chats" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { switchSettingsView('saved_chats') })} aria-label="Saved Chats and History">
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-saved-chats-icon" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                                                <path d="M3 12a9 9 0 1 0 3-6.7L3 8"/>
                                                <path d="M3 3v5h5"/>
                                                <path d="M12 7v5l3 2"/>
                                            </svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <h3 class="settings-row-title">Saved Chats &amp; History</h3>
                                            <p class="settings-row-desc">
                                                <span>Kept privately in this browser only</span>
                                                <span id="privacy-data-summary" class="settings-saved-chats-counts">${typeof buildPrivacyDataSummaryHtml === 'function' ? buildPrivacyDataSummaryHtml() : ''}</span>
                                            </p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right">
                                        <svg class="settings-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                            <path d="M9 18l6-6-6-6"/>
                                        </svg>
                                    </div>
                                </button>
                            </div>

                            <!-- Section 4: ABOUT -->
                            <div class="settings-section-label">About</div>
                            <div class="settings-group-card">
                                <button type="button" class="settings-row settings-row-interactive" id="settings-row-architecture-info" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { switchSettingsView('architecture_info') })} aria-label="About JARVIS">
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-cyan" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                                <circle cx="12" cy="12" r="10"/>
                                                <line x1="12" y1="16" x2="12" y2="12"/>
                                                <line x1="12" y1="8" x2="12.01" y2="8"/>
                                            </svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <h3 class="settings-row-title">About JARVIS</h3>
                                            <p class="settings-row-desc">How models, search, and privacy work.</p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right">
                                        <svg class="settings-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                            <path d="M9 18l6-6-6-6"/>
                                        </svg>
                                    </div>
                                </button>

                                <!-- FAQ & Help Row -->
                                <button type="button" class="settings-row settings-row-interactive" id="settings-row-faq" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { switchSettingsView('faq') })} aria-label="FAQ and Help">
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-cyan" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                                <circle cx="12" cy="12" r="10"/>
                                                <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/>
                                                <line x1="12" y1="17" x2="12.01" y2="17"/>
                                            </svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <h3 class="settings-row-title">FAQ</h3>
                                            <p class="settings-row-desc">Common questions about search, voice, files, and privacy.</p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right">
                                        <svg class="settings-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                            <path d="M9 18l6-6-6-6"/>
                                        </svg>
                                    </div>
                                </button>
                            </div>
                        </div>
                    </div>

                    <!-- Sub-View: Custom Instructions -->
                    <div id="settings-view-custom-instructions" class="settings-view-panel settings-subview-panel">
                        <!-- Sub-view Header -->
                        <div class="help-modal-header">
                            <button type="button" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { switchSettingsView('main') })} class="help-modal-back-btn settings-subview-back-btn" aria-label="Back to settings">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                    <path d="M19 12H5"></path>
                                    <path d="M12 19l-7-7 7-7"></path>
                                </svg>
                                <span class="settings-back-label">Settings</span>
                            </button>
                            <div class="help-modal-title-block">
                                <h2 id="custom-instructions-subview-title" class="settings-modal-heading">Custom Instructions</h2>
                            </div>
                            <button type="button" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { saveCustomInstructionsAndReturn() })} class="help-modal-ok-btn" aria-label="Save and return" style="background:#ffffff!important;color:#000000!important;-webkit-text-fill-color:#000000!important;font-weight:750!important;">
                                Done
                            </button>
                        </div>

                        <!-- Sub-view Body -->
                        <div class="help-modal-body custom-scrollbar">
                            <p class="settings-subview-desc">What would you like JARVIS to know about you to provide better responses? These instructions shape JARVIS's tone, reasoning depth, and formatting across all conversations.</p>

                            <!-- Quick Persona Preset Chips -->
                            <div class="settings-presets-container">
                                <span class="settings-presets-label">Quick Presets:</span>
                                <div class="settings-presets-pills">
                                    <button type="button" class="settings-preset-chip" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { applyPresetPrompt('concise') })}>Concise</button>
                                    <button type="button" class="settings-preset-chip" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { applyPresetPrompt('teacher') })}>Socratic</button>
                                    <button type="button" class="settings-preset-chip" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { applyPresetPrompt('coder') })}>Senior Dev</button>
                                    <button type="button" class="settings-preset-chip" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { applyPresetPrompt('academic') })}>Academic</button>
                                </div>
                            </div>

                            <!-- Textarea & live count & Clear button -->
                            <div class="settings-textarea-wrapper">
                                <textarea
                                    id="custom-system-prompt-input"
                                    class="custom-system-prompt-input"
                                    rows="6"
                                    maxlength="1200"
                                    ${window.JarvisTrustedUI.bindUiEvent("input", function(event) { handleCustomPromptInput(this) })}
                                    placeholder="e.g. Reply like ChatGPT. Be concise, structured, direct, and avoid conversational filler.">${escapeHtml(currentPrompt)}</textarea>
                                <div class="settings-textarea-footer">
                                    <button type="button" class="settings-ghost-btn" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { clearCustomInstructionsInput() })} title="Clear custom instructions">
                                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                                            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
                                            <path d="M3 3v5h5"/>
                                        </svg>
                                        <span>Clear</span>
                                    </button>
                                    <span id="custom-prompt-char-count" class="settings-char-count">${charCount} / 1200</span>
                                </div>
                            </div>
                        </div>
                    </div>

                    <!-- Sub-View: Privacy & Safety -->
                    <div id="settings-view-compliance" class="settings-view-panel settings-subview-panel" style="display:none;">
                        <div class="help-modal-header">
                            <button type="button" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { switchSettingsView('main') })} class="help-modal-back-btn settings-subview-back-btn" aria-label="Back to settings">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                    <path d="M19 12H5"></path>
                                    <path d="M12 19l-7-7 7-7"></path>
                                </svg>
                                <span class="settings-back-label">Settings</span>
                            </button>
                            <div class="help-modal-title-block">
                                <h2 class="settings-modal-heading">Privacy &amp; Safety</h2>
                            </div>
                            <button type="button" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { closeHelpModal() })} class="help-modal-ok-btn" aria-label="Close settings" style="background:#ffffff!important;color:#000000!important;-webkit-text-fill-color:#000000!important;font-weight:750!important;">
                                Done
                            </button>
                        </div>

                        <div class="help-modal-body custom-scrollbar">
                            <div class="compliance-policy-row flex items-center justify-between gap-3 p-3 rounded-xl bg-white/[0.04] border border-white/10 mb-4">
                                <div>
                                    <div class="text-xs font-semibold text-neutral-300">Protection Mode</div>
                                    <p class="text-[11px] text-neutral-400 mt-0.5">Checks messages on your device before they are sent.</p>
                                </div>
                                <span id="compliance-policy-badge" class="compliance-badge personal">Personal</span>
                            </div>

                            <div class="settings-section-label">Automatic protection</div>
                            <div class="settings-group-card mb-4">
                                <div class="settings-row" title="Always active for your safety">
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-rose" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <h3 class="settings-row-title">Block Passwords &amp; Keys</h3>
                                            <p class="settings-row-desc">Stops accidental sharing of passwords, sign-in codes, and private keys</p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right">
                                        <label class="settings-switch opacity-60 cursor-not-allowed">
                                            <input type="checkbox" class="settings-switch-input" checked disabled>
                                            <span class="settings-switch-slider"></span>
                                        </label>
                                    </div>
                                </div>

                                <div class="settings-row settings-row-clickable" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { if(!event.target.closest('.settings-switch') && !event.target.closest('label')){ document.getElementById('compliance-pii-masking-toggle')?.click(); } })}>
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-cyan" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <label for="compliance-pii-masking-toggle" class="settings-row-title cursor-pointer">Hide Personal Details</label>
                                            <p class="settings-row-desc">Replaces card numbers, national IDs, and emails with safe placeholders</p>
                                        </div>
                                    </div>
                                    <div class="settings-row-right">
                                        <label class="settings-switch">
                                            <input type="checkbox" id="compliance-pii-masking-toggle" class="settings-switch-input" ${window.JarvisTrustedUI.bindUiEvent("change", function(event) { handlePiiMaskingToggle(this) })}>
                                            <span class="settings-switch-slider"></span>
                                        </label>
                                    </div>
                                </div>
                            </div>

                            <div class="settings-section-label">Activity &amp; troubleshooting</div>
                            <div class="settings-group-card mb-4">
                                <div class="settings-row">
                                    <div class="settings-row-left">
                                        <div class="settings-icon-badge settings-icon-purple" aria-hidden="true">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>
                                        </div>
                                        <div class="settings-row-text">
                                            <h3 class="settings-row-title">System Status</h3>
                                            <p class="settings-row-desc" id="compliance-telemetry-status">
                                                <span class="compliance-status-dot neutral"></span> Checking status...
                                            </p>
                                        </div>
                                    </div>
                                </div>

                                <div class="p-3">
                                    <div class="compliance-diagnostics-header flex items-center justify-between gap-3 mb-2">
                                        <div>
                                            <div class="text-xs font-semibold text-neutral-200">Recent Safety Checks</div>
                                            <div class="text-[11px] text-neutral-400">Up to 100 recent safety checks and voice timings (no transcript) kept on this device</div>
                                        </div>
                                        <div class="flex items-center gap-2">
                                            <button id="btn-export-diagnostics" type="button" class="settings-chip-btn" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { exportComplianceDiagnostics() })}>Download Log</button>
                                            <button id="btn-export-voice-diagnostics" type="button" class="settings-chip-btn" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { exportVoiceDiagnostics() })}>Voice Timings</button>
                                            <button id="btn-copy-voice-diagnostics" type="button" class="settings-chip-btn" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { copyVoiceDiagnostics() })}>Copy Voice</button>
                                            <button id="btn-clear-diagnostics" type="button" class="settings-danger-btn" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { clearComplianceDiagnosticsLog() })}>Clear</button>
                                        </div>
                                    </div>
                                    <div id="compliance-audit-list" class="max-h-48 overflow-y-auto space-y-1 pr-1 custom-scrollbar">
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>

                    <!-- Sub-View: Personal API Keys -->
                    <div id="settings-view-byok" class="settings-view-panel settings-subview-panel" style="display:none;">
                        <div class="help-modal-header">
                            <button type="button" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { switchSettingsView('main') })} class="help-modal-back-btn settings-subview-back-btn" aria-label="Back to settings">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                    <path d="M19 12H5"></path>
                                    <path d="M12 19l-7-7 7-7"></path>
                                </svg>
                                <span class="settings-back-label">Settings</span>
                            </button>
                            <div class="help-modal-title-block">
                                <h2 class="settings-modal-heading">Personal API Keys</h2>
                            </div>
                            <button type="button" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { saveByokKeysAndReturn() })} class="help-modal-ok-btn" aria-label="Save and return" style="background:#ffffff!important;color:#000000!important;-webkit-text-fill-color:#000000!important;font-weight:750!important;">
                                Save
                            </button>
                        </div>

                        <div class="help-modal-body custom-scrollbar">
                            <p class="settings-subview-desc">
                                Add your own free Groq or Google Gemini keys so you are not slowed down during busy hours. Your keys stay encrypted on your device and remain hidden after saving.
                            </p>

                            <div class="flex items-center justify-between p-3 rounded-xl bg-white/[0.04] border border-white/10 mb-4">
                                <div>
                                    <div class="text-xs font-semibold text-neutral-300">Current Access</div>
                                    <div class="text-[11px] text-neutral-400">Your personal keys are used before shared limits.</div>
                                </div>
                                <span id="byok-tier-badge" class="compliance-badge personal">Built-in Shared Limits</span>
                            </div>

                            <!-- Groq Key Card -->
                            <div class="settings-group-card mb-4" style="padding:14px;">
                                <div class="flex items-center justify-between mb-2">
                                    <label for="byok-groq-input" class="text-xs font-semibold text-neutral-200 flex items-center gap-2">
                                        <span>Groq API Key</span>
                                        <span class="text-[10px] text-sky-400 font-mono">gsk_...</span>
                                    </label>
                                    <div class="flex items-center gap-2">
                                        <span id="byok-groq-badge" class="compliance-badge personal" style="font-size:10px;">Built-in</span>
                                        <a href="https://console.groq.com/keys" target="_blank" rel="noopener noreferrer" class="text-[11px] text-sky-400 hover:underline inline-flex items-center gap-1">
                                            <span>Get Free Key</span>
                                            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
                                        </a>
                                    </div>
                                </div>
                                <div class="relative flex items-center">
                                    <input
                                        type="password"
                                        id="byok-groq-input"
                                        class="w-full bg-neutral-900/90 text-neutral-100 text-xs font-mono rounded-lg px-3 py-2.5 border border-white/10 focus:border-sky-500/60 focus:outline-none pr-10"
                                        placeholder="gsk_..."
                                        autocomplete="off"
                                        spellcheck="false"
                                    />
                                    <div class="absolute right-2.5 text-neutral-400 p-1 flex items-center" title="Hidden after saving">
                                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                            <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
                                            <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
                                        </svg>
                                    </div>
                                </div>
                                <p class="text-[11px] text-neutral-400 mt-1.5">Used for fast chat replies and deeper reasoning models.</p>
                            </div>

                            <!-- Google Gemini Key Card -->
                            <div class="settings-group-card mb-4" style="padding:14px;">
                                <div class="flex items-center justify-between mb-2">
                                    <label for="byok-gemini-input" class="text-xs font-semibold text-neutral-200 flex items-center gap-2">
                                        <span>Google Gemini API Key</span>
                                        <span class="text-[10px] text-purple-400 font-mono">AIzaSy...</span>
                                    </label>
                                    <div class="flex items-center gap-2">
                                        <span id="byok-gemini-badge" class="compliance-badge personal" style="font-size:10px;">Built-in</span>
                                        <a href="https://aistudio.google.com/app/apikey" target="_blank" rel="noopener noreferrer" class="text-[11px] text-purple-400 hover:underline inline-flex items-center gap-1">
                                            <span>Get Free Key</span>
                                            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
                                        </a>
                                    </div>
                                </div>
                                <div class="relative flex items-center">
                                    <input
                                        type="password"
                                        id="byok-gemini-input"
                                        class="w-full bg-neutral-900/90 text-neutral-100 text-xs font-mono rounded-lg px-3 py-2.5 border border-white/10 focus:border-purple-500/60 focus:outline-none pr-10"
                                        placeholder="AIzaSy..."
                                        autocomplete="off"
                                        spellcheck="false"
                                    />
                                    <div class="absolute right-2.5 text-neutral-400 p-1 flex items-center" title="Hidden after saving">
                                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                            <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
                                            <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
                                        </svg>
                                    </div>
                                </div>
                                <p class="text-[11px] text-neutral-400 mt-1.5">Used for reading photos, screenshots, and Gemini models.</p>
                            </div>

                            <div class="p-3 rounded-xl bg-sky-500/10 border border-sky-500/20 mb-4 flex items-start gap-2.5">
                                <svg class="text-sky-400 shrink-0 mt-0.5" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
                                </svg>
                                <div class="text-[11px] text-sky-200/90 leading-relaxed">
                                    <strong class="text-sky-300">Private Key Storage:</strong>
                                    Keys are encrypted before saving in your browser and are never displayed back in the box. Only enter your personal keys on devices you trust.
                                </div>
                            </div>

                            <div class="flex items-center justify-between pt-2">
                                <button type="button" class="settings-danger-btn" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { clearByokKeys() })}>
                                    <span>Remove Personal Keys</span>
                                </button>
                                <button type="button" class="settings-action-btn" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { saveByokKeysAndReturn() })}>
                                    <span>Save Keys</span>
                                </button>
                            </div>
                        </div>
                    </div>

                    <!-- Sub-View: About JARVIS -->
                    <div id="settings-view-architecture-info" class="settings-view-panel settings-subview-panel" style="display:none;">
                        <div class="help-modal-header">
                            <button type="button" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { switchSettingsView('main') })} class="help-modal-back-btn settings-subview-back-btn" aria-label="Back to settings">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                    <path d="M19 12H5"></path>
                                    <path d="M12 19l-7-7 7-7"></path>
                                </svg>
                                <span class="settings-back-label">Settings</span>
                            </button>
                            <div class="help-modal-title-block">
                                <h2 class="settings-modal-heading">About JARVIS</h2>
                            </div>
                            <button type="button" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { closeHelpModal() })} class="help-modal-ok-btn" aria-label="Close settings" style="background:#ffffff!important;color:#000000!important;-webkit-text-fill-color:#000000!important;font-weight:750!important;">
                                Done
                            </button>
                        </div>

                        <div class="help-modal-body custom-scrollbar">
                            <p class="settings-subview-desc">
                                An overview of how JARVIS handles speed, privacy, live web search, and AI model choices.
                            </p>

                            <div class="settings-group-card mb-4" style="padding:14px;">
                                <div class="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                                    <h4 class="text-xs font-semibold text-neutral-100 flex items-center gap-2 min-w-0 flex-1">
                                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#f59e0b" stroke-width="2"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>
                                        <span>1. Fast Responses &amp; Wake-Up Time</span>
                                    </h4>
                                </div>
                                <p class="text-[11px] text-neutral-300 leading-relaxed mt-1">
                                    If JARVIS has been idle for several minutes, the first message may take 1 to 3 extra seconds while the service wakes up. Follow-up replies stream right away.
                                </p>
                            </div>

                            <div class="settings-group-card mb-4" style="padding:14px;">
                                <div class="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                                    <h4 class="text-xs font-semibold text-neutral-100 flex items-center gap-2 min-w-0 flex-1">
                                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="m16 10-4 4-2-2"/></svg>
                                        <span>2. Shared Limits &amp; Personal Keys</span>
                                    </h4>
                                </div>
                                <p class="text-[11px] text-neutral-300 leading-relaxed mt-1">
                                    Built-in access shares daily limits across users. If traffic is heavy, you can add your own free Groq or Google Gemini keys under <strong>Personal API Keys</strong>.
                                </p>
                            </div>

                            <div class="settings-group-card mb-4" style="padding:14px;">
                                <div class="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                                    <h4 class="text-xs font-semibold text-neutral-100 flex items-center gap-2 min-w-0 flex-1">
                                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
                                        <span>3. Private Browser Storage</span>
                                    </h4>
                                </div>
                                <p class="text-[11px] text-neutral-300 leading-relaxed mt-1">
                                    Your conversations, uploaded files, and saved memories stay inside your own browser on this device rather than a remote account database. Use <strong>Storage &amp; Backups</strong> anytime to save or move your history.
                                </p>
                            </div>

                            <div class="settings-group-card mb-4" style="padding:14px;">
                                <div class="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                                    <h4 class="text-xs font-semibold text-neutral-100 flex items-center gap-2 min-w-0 flex-1">
                                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#a855f7" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
                                        <span>4. Live Web Search</span>
                                    </h4>
                                </div>
                                <p class="text-[11px] text-neutral-300 leading-relaxed mt-1">
                                    When live facts are needed, JARVIS searches current web pages and includes source links so you can double-check the answer.
                                </p>
                            </div>

                            <section class="settings-group-card settings-routing-card mb-4" aria-labelledby="settings-routing-title">
                                <h4 id="settings-routing-title">Model selection</h4>
                                <p>Automatic picks the best available model based on your question, attachments, and daily availability.</p>
                                <dl class="settings-routing-details">
                                    <div><dt>Selected model</dt><dd>${escapeHtml(currentSelectedModel === 'auto' ? 'Automatic' : currentSelectedModel)}</dd></div>
                                    <div><dt>Availability</dt><dd>Depends on built-in or personal key limits</dd></div>
                                    <div><dt>Voice</dt><dd>Uses browser speech &amp; microphone permissions</dd></div>
                                </dl>
                            </section>

                            <div class="settings-group-card mb-2" style="padding:14px;">
                                <div class="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                                    <h4 class="text-xs font-semibold text-neutral-100 flex items-center gap-2 min-w-0 flex-1">
                                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#ef4444" stroke-width="2"><path d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"/></svg>
                                        <span>5. Responsible Use</span>
                                    </h4>
                                </div>
                                <p class="text-[11px] text-neutral-300 leading-relaxed mt-1">
                                    AI can make mistakes and cannot replace a licensed doctor, lawyer, or emergency service. Always verify important medical, legal, or financial details.
                                </p>
                            </div>
                        </div>
                    </div>

                    <!-- Sub-View 5: Storage & Backups -->
                    <div id="settings-view-workspace-durability" class="settings-view-panel" style="display:none;">
                        <div class="help-modal-header">
                            <button type="button" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { switchSettingsView('main') })} class="help-modal-back-btn settings-subview-back-btn" aria-label="Back to Settings">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                    <path d="M19 12H5"></path>
                                    <path d="M12 19l-7-7 7-7"></path>
                                </svg>
                                <span class="settings-back-label">Settings</span>
                            </button>
                            <div class="help-modal-title-block">
                                <h2 class="settings-modal-heading">Storage &amp; Backups</h2>
                            </div>
                            <button type="button" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { closeHelpModal() })} class="help-modal-ok-btn" aria-label="Close settings" style="background:#ffffff!important;color:#000000!important;-webkit-text-fill-color:#000000!important;font-weight:750!important;">
                                Done
                            </button>
                        </div>
                        <div class="help-modal-body custom-scrollbar storage-backup-body">
                            <section class="settings-group-card storage-summary" aria-labelledby="storage-summary-title">
                                <div class="storage-card-heading">
                                    <h3 id="storage-summary-title">On this device</h3>
                                    <span id="durability-persist-badge" class="storage-status">Standard storage</span>
                                </div>
                                <div id="durability-health-stats" class="storage-stats" role="status" aria-live="polite">Checking storage...</div>
                                <div class="storage-meter" role="progressbar" aria-label="Browser storage used" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
                                    <div id="durability-quota-bar" style="width:0%"></div>
                                </div>
                                <div class="storage-summary-actions">
                                    <button type="button" id="btn-request-persistent-storage" class="settings-chip-btn" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { requestWorkspacePersistentStorage() })}>Protect saved data</button>
                                    <button type="button" class="settings-chip-btn storage-refresh" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { renderWorkspaceDurabilityView() })}>Refresh</button>
                                    <span id="durability-active-tabs-badge" class="storage-tab-count">1 tab open</span>
                                </div>
                                <p class="storage-note">Browser protection helps keep saved data. A downloaded backup gives you a separate copy.</p>
                            </section>
                            <div class="storage-backup-grid">
                                <section class="settings-group-card storage-backup-card" aria-labelledby="storage-download-title">
                                    <div class="storage-card-heading"><h3 id="storage-download-title">Download a backup</h3></div>
                                    <p class="storage-card-description">Save your chats, memories and preferences in one file.</p>
                                    <label class="storage-checkbox" for="backup-encrypt-toggle">
                                        <input type="checkbox" id="backup-encrypt-toggle" checked aria-controls="backup-passphrase-row" ${window.JarvisTrustedUI.bindUiEvent("change", function(event) { toggleBackupPassphraseField() })}>
                                        <span>Protect with a password</span>
                                    </label>
                                    <div id="backup-passphrase-row" class="storage-field-group">
                                        <label for="backup-export-passphrase">Password <span>(at least 4 characters)</span></label>
                                        <input type="password" id="backup-export-passphrase" class="storage-field" placeholder="Create a backup password" autocomplete="new-password" minlength="4">
                                    </div>
                                    <p class="storage-note">Personal API keys are not included.</p>
                                    <button type="button" id="btn-download-workspace-backup" class="settings-chip-btn storage-primary-action" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { downloadEncryptedWorkspaceBackup() })}>Download backup</button>
                                </section>
                                <section class="settings-group-card storage-backup-card" aria-labelledby="storage-restore-title">
                                    <div class="storage-card-heading"><h3 id="storage-restore-title">Restore a backup</h3></div>
                                    <p class="storage-card-description">Bring back a saved backup from this or another device.</p>
                                    <div class="storage-field-group">
                                        <label for="backup-restore-file">Backup file</label>
                                        <input type="file" id="backup-restore-file" class="storage-file-field" accept=".json,application/json" aria-describedby="backup-file-hint">
                                        <span id="backup-file-hint" class="storage-note">Choose a .jarvis.json file.</span>
                                    </div>
                                    <div class="storage-field-group">
                                        <label for="backup-restore-passphrase">Password <span>(if protected)</span></label>
                                        <input type="password" id="backup-restore-passphrase" class="storage-field" placeholder="Enter the backup password" autocomplete="off">
                                    </div>
                                    <fieldset class="storage-restore-options">
                                        <legend>Restore method</legend>
                                        <label><input type="radio" name="backup-restore-mode" value="merge" checked><span>Add missing data</span></label>
                                        <label><input type="radio" name="backup-restore-mode" value="replace"><span>Replace current data</span></label>
                                        <p class="storage-replace-warning">Replaces the chats, memories and preferences on this device.</p>
                                    </fieldset>
                                    <button type="button" id="btn-restore-workspace-backup" class="settings-chip-btn storage-primary-action" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { restoreWorkspaceBackupFromFile() })}>Restore backup</button>
                                    <div id="backup-restore-status" class="storage-note" role="status" aria-live="polite"></div>
                                </section>
                            </div>
                            <section class="settings-group-card storage-backup-card" aria-labelledby="personal-vault-title" style="margin-top:12px;">
                                <div class="storage-card-heading"><h3 id="personal-vault-title">Personal vault</h3></div>
                                <p class="storage-card-description">Save private notes directly on this device. They stay in your browser and are included in encrypted backups.</p>
                                <div class="storage-field-group">
                                    <label for="vault-note-title">Title <span>(optional)</span></label>
                                    <input type="text" id="vault-note-title" class="storage-field" maxlength="160" placeholder="e.g. Project architecture notes">
                                </div>
                                <div class="storage-field-group">
                                    <label for="vault-note-content">Private note</label>
                                    <textarea id="vault-note-content" class="storage-field" rows="3" maxlength="50000" placeholder="Stored only in this browser until you export a backup"></textarea>
                                </div>
                                <div class="storage-summary-actions">
                                    <button type="button" id="btn-add-vault-note" class="settings-chip-btn storage-primary-action" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { addKnowledgeVaultNote() })}>Save to vault</button>
                                    <button type="button" class="settings-chip-btn storage-refresh" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { renderKnowledgeVaultList() })}>Refresh</button>
                                    <span id="knowledge-vault-count" class="storage-tab-count">0 notes</span>
                                </div>
                                <div id="knowledge-vault-list" style="margin-top:8px;"></div>
                            </section>
                        </div>
                    </div>


                    <!-- Sub-View: Saved Chats & History -->
                    <div id="settings-view-saved-chats" class="settings-view-panel settings-subview-panel" style="display:none;">
                        <div class="help-modal-header">
                            <button type="button" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { switchSettingsView('main') })} class="help-modal-back-btn settings-subview-back-btn" aria-label="Back to Settings">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                    <path d="M19 12H5"></path>
                                    <path d="M12 19l-7-7 7-7"></path>
                                </svg>
                                <span class="settings-back-label">Settings</span>
                            </button>
                            <div class="help-modal-title-block">
                                <h2 class="settings-modal-heading">Saved Chats &amp; History</h2>
                            </div>
                            <button type="button" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { closeHelpModal() })} class="help-modal-ok-btn" aria-label="Close settings" style="background:#ffffff!important;color:#000000!important;-webkit-text-fill-color:#000000!important;font-weight:750!important;">
                                Done
                            </button>
                        </div>
                        <div class="help-modal-body custom-scrollbar">
                            <p class="settings-subview-desc">Saved chats and memories stay private in this browser only.</p>

                            <div class="settings-section-label">On this device</div>
                            <div class="settings-group-card">
                                <div class="settings-row settings-saved-chats-detail-row">
                                    <div class="settings-row-text">
                                        <h3 class="settings-row-title">Memory items</h3>
                                        <p class="settings-row-desc">Saved details JARVIS can recall</p>
                                    </div>
                                    <div class="settings-row-right">
                                        <span id="saved-chats-memory-count" class="settings-saved-chats-value">0</span>
                                    </div>
                                </div>
                                <div class="settings-row settings-saved-chats-detail-row">
                                    <div class="settings-row-text">
                                        <h3 class="settings-row-title">Chat records</h3>
                                        <p class="settings-row-desc">Conversations saved in this browser</p>
                                    </div>
                                    <div class="settings-row-right">
                                        <span id="saved-chats-history-count" class="settings-saved-chats-value">0</span>
                                    </div>
                                </div>
                            </div>

                            <div class="settings-section-label">Remove data</div>
                            <div class="settings-group-card">
                                <button type="button" class="settings-row settings-row-interactive settings-remove-data-row" aria-label="Remove saved data" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { promptClearAllDataConfirmation() })}>
                                    <div class="settings-row-text">
                                        <span class="settings-row-title settings-remove-data-title">Remove Data</span>
                                        <p class="settings-row-desc">Choose chats, memories, preferences, or search data to remove</p>
                                    </div>
                                    <div class="settings-row-right">
                                        <svg class="settings-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                            <path d="M9 18l6-6-6-6"/>
                                        </svg>
                                    </div>
                                </button>
                            </div>
                        </div>
                    </div>

                    <!-- Sub-View 6: FAQ -->
                    <div id="settings-view-faq" class="settings-view-panel settings-subview-panel" style="display:none;">
                        <div class="help-modal-header">
                            <button type="button" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { switchSettingsView('main') })} class="help-modal-back-btn settings-subview-back-btn" aria-label="Back to Settings">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                    <path d="M19 12H5"></path>
                                    <path d="M12 19l-7-7 7-7"></path>
                                </svg>
                                <span class="settings-back-label">Settings</span>
                            </button>
                            <div class="help-modal-title-block">
                                <h2 class="settings-modal-heading">FAQ</h2>
                            </div>
                            <button type="button" ${window.JarvisTrustedUI.bindUiEvent("click", function(event) { closeHelpModal() })} class="help-modal-ok-btn" aria-label="Close settings" style="background:#ffffff!important;color:#000000!important;-webkit-text-fill-color:#000000!important;font-weight:750!important;">
                                Done
                            </button>
                        </div>
                        <div class="help-modal-body custom-scrollbar">
                            <p class="settings-subview-desc">
                                Quick answers about web search, voice mode, files, and privacy.
                            </p>

                            <details class="settings-group-card mb-3" style="padding:14px;" open>
                                <summary class="text-xs font-semibold text-neutral-100 cursor-pointer">How does Live Web Search find fresh information?</summary>
                                <p class="text-[11px] text-neutral-300 leading-relaxed mt-2">
                                    When Web Search is on, JARVIS checks live news and trusted public pages across the internet for up-to-date answers and shows clickable source links so you can inspect them directly.
                                </p>
                            </details>

                            <details class="settings-group-card mb-3" style="padding:14px;">
                                <summary class="text-xs font-semibold text-neutral-100 cursor-pointer">When does JARVIS look up who holds a role?</summary>
                                <p class="text-[11px] text-neutral-300 leading-relaxed mt-2">
                                    In Auto mode, current leadership questions use live sources, even if you leave out the word “current.” Include the company or jurisdiction if it is unclear. For questions about a past year, JARVIS keeps that time period. Ask for a web search when you want sources for a historical answer.
                                </p>
                            </details>

                            <details class="settings-group-card mb-3" style="padding:14px;">
                                <summary class="text-xs font-semibold text-neutral-100 cursor-pointer">What happens if shared daily limits run out?</summary>
                                <p class="text-[11px] text-neutral-300 leading-relaxed mt-2">
                                    You can add your own free Groq or Google Gemini key anytime under <strong>Personal API Keys</strong> in Settings to continue without shared limits.
                                </p>
                            </details>

                            <details class="settings-group-card mb-3" style="padding:14px;">
                                <summary class="text-xs font-semibold text-neutral-100 cursor-pointer">What does the Think button do?</summary>
                                <p class="text-[11px] text-neutral-300 leading-relaxed mt-2">
                                    Tapping the lightbulb icon next to the message box turns on deeper step-by-step reasoning for complex math, coding, or multi-step questions.
                                </p>
                            </details>

                            <details class="settings-group-card mb-3" style="padding:14px;">
                                <summary class="text-xs font-semibold text-neutral-100 cursor-pointer">Where are my chats, files, and memories kept?</summary>
                                <p class="text-[11px] text-neutral-300 leading-relaxed mt-2">
                                    Your saved chats, files and memories are stored in this browser on this device. To answer a question, JARVIS sends your message and relevant context to its AI services. When personalization is on, that context can include enabled saved memories. Use <strong>Export Conversation</strong> for one chat, or <strong>Storage &amp; Backups</strong> to download a copy of your chats, memories and preferences.
                                </p>
                            </details>

                            <details class="settings-group-card mb-3" style="padding:14px;">
                                <summary class="text-xs font-semibold text-neutral-100 cursor-pointer">How does Personalized Experience work?</summary>
                                <p class="text-[11px] text-neutral-300 leading-relaxed mt-2">
                                    When <strong>Personalized Experience</strong> is on, JARVIS can save useful facts and preferences you share, such as your name, preferred tools or reply style. Relevant enabled memories help tailor future replies. For example, say &quot;Remember that I prefer concise answers.&quot; Check what was saved under <strong>Saved Memories</strong>, where you can edit, disable or delete individual items, or export your memories. Memories stay in this browser; use a backup to move them to another device.
                                </p>
                            </details>
                            <details class="settings-group-card mb-3" style="padding:14px;">
                                <summary class="text-xs font-semibold text-neutral-100 cursor-pointer">What happens when I turn personalization off?</summary>
                                <p class="text-[11px] text-neutral-300 leading-relaxed mt-2">
                                    Turning it off pauses new memory learning and stops saved memories and learned preferences from being applied to new requests. Existing memories are kept, so turning it back on lets JARVIS use enabled items again. Messages already in the current chat and your <strong>Custom Instructions</strong> still apply. To remove a saved item permanently, delete it in <strong>Saved Memories</strong>. Requests already sent cannot be recalled.
                                </p>
                            </details>

                            <details class="settings-group-card mb-3" style="padding:14px;">
                                <summary class="text-xs font-semibold text-neutral-100 cursor-pointer">How do external sources and location work?</summary>
                                <p class="text-[11px] text-neutral-300 leading-relaxed mt-2">
                                    JARVIS can look up public statistics, studies and official documentation. It uses the place you ask about first, followed by relevant chat context and your preferred region. When you allow Location, JARVIS can detect a default country and region for relevant lookups. Ask JARVIS to search the web to use sources for that request. Music theory calculations run locally.
                                </p>
                            </details>
                            <details class="settings-group-card mb-2" style="padding:14px;">
                                <summary class="text-xs font-semibold text-neutral-100 cursor-pointer">What files can I upload?</summary>
                                <p class="text-[11px] text-neutral-300 leading-relaxed mt-2">
                                    You can upload standard photos, iPhone photos, camera RAW pictures, PDFs, Word documents, spreadsheets, and text files.
                                </p>
                            </details>
                        </div>
                    </div>
                </div>
            `;

            (document.querySelector('#app-root') || document.querySelector('.page-shell'))?.setAttribute('aria-hidden', 'true');
            document.body.appendChild(modal);
            try { window.JarvisSettings?.mount(modal); } catch (err) { console.error('[Settings] mount failed:', err); }
            try { if (typeof refreshPrivacyDataSummary === 'function') refreshPrivacyDataSummary(); } catch (err) { console.error('[Settings] privacy summary failed:', err); }
            try { if (typeof initModelSelector === 'function') initModelSelector(); } catch (err) { console.error('[Settings] model selector failed:', err); }
            try { if (typeof populateSettingsVoiceSelect === 'function') populateSettingsVoiceSelect(); } catch (err) { console.error('[Settings] voice list failed:', err); }
            syncTinyASRPreparation();
            try { syncLocationSettingsUi(modal); } catch (err) { console.error('[Settings] location ui failed:', err); }
            try { bindLocationAutocomplete(modal); } catch (err) { console.error('[Settings] location autocomplete failed:', err); }

            const customInput = modal.querySelector('#custom-system-prompt-input');
            if (customInput) {
                customInput.addEventListener('paste', () => {
                    setTimeout(() => {
                        handleCustomPromptInput(customInput);
                    }, 0);
                });
            }

            const initialFocusTarget = modal.querySelector('.help-modal-ok-btn') || modal;
            initialFocusTarget.focus({ preventScroll: true });
            modal.addEventListener('keydown', trapModalFocus);
        }
        window.showHelpModal = showHelpModal;
