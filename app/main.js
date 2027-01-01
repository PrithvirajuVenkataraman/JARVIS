import '@fontsource-variable/inter';
import '@fontsource-variable/inter/wght-italic.css';
import './bootstrap.js';
import legacyUrl from './legacy-runtime.js?url&no-inline';
import settingsUrl from './features/settings-runtime.js?url&no-inline';
import visionUrl from './features/vision-runtime.js?url&no-inline';
import * as JarvisStreamRenderer from './stream-renderer.js';
import * as JarvisChatMotion from './chat-motion.js';
import * as JarvisClarification from './conversational-clarification.js';
import { createResponseStream } from './response-stream.js';
import { createSseDecoder } from './sse-decoder.js';
import { COMPLETION_NOTICES, classifyCompletion, publicCompletion, shouldRecoverEmptyStream, streamRecoveryTimeout, isRetryableTerminalPayload, isUsableRecoveryPayload } from './response-completion.js';
import { CATEGORIES, qualityMetadata } from './quality-policy.js';
import { reportRenderFailure } from './math-renderer.js';
import * as JarvisPersistence from './persistence-controller.js';
import * as JarvisPerformance from './performance-metrics.js';
import { installDialogController } from './dialog-controller.js';
import { installComposerAccessibility } from './composer-controller.js';
import * as JarvisCapabilities from './capabilities.js';
import * as JarvisCodeRunner from './code-runner.js';
import * as JarvisPermissions from './permission-controller.js';
import * as JarvisLocation from './location-controller.js';
import * as JarvisPaste from './paste-controller.js';
import * as JarvisSettings from './settings-controller.js';
import * as JarvisSpeechEngine from './tinyasr-client.js';
import * as JarvisContext from './context-retrieval.js';
import * as JarvisAnswerChecks from './answer-checks.js';
import { installRequestPreferences } from './request-preferences.js';
import * as JarvisSlashCommands from './slash-command-controller.js';
import * as JarvisComposerTools from './composer-tools-controller.js';
import * as JarvisPersonPhotos from './person-photos.js';
import './core-ux.css';
import { modelLogo } from './model-logo.js';

window.JarvisModelLogo = modelLogo;
window.JarvisSpeechEngine = JarvisSpeechEngine;

Object.assign(window, { JarvisStreamRenderer, JarvisPersistence, JarvisPerformance, JarvisCodeRunner, JarvisCapabilities, JarvisPermissions, JarvisLocation, JarvisPaste, JarvisSettings, JarvisContext, JarvisAnswerChecks, JarvisSlashCommands, JarvisComposerTools });
window.JarvisResponseProtocol = { createSseDecoder, publicCompletion, classifyCompletion, shouldRecoverEmptyStream, streamRecoveryTimeout, isRetryableTerminalPayload, isUsableRecoveryPayload, notices: COMPLETION_NOTICES };
window.JarvisChatMotion = JarvisChatMotion;
window.JarvisClarification = JarvisClarification;
const responseStreams = new WeakMap();
let checkedMathFont = false;
function inspectRenderedMath(element) {
    const row = element.closest('.chat-row');
    const math = element.querySelector('.katex');
    if (row) row.dataset.renderFailed = String(Boolean(element.querySelector('.math-source-fallback')));
    if (!math) return;
    const visual = math.querySelector('.katex-html');
    const accessible = math.querySelector('.katex-mathml');
    if (!visual || !accessible || getComputedStyle(accessible).position !== 'absolute' || getComputedStyle(accessible).display === 'none') {
        if (row) row.dataset.renderFailed = 'true';
        reportRenderFailure('assets', 'math_layer_layout');
    }
    for (const block of element.querySelectorAll('.math-display-block')) {
        if (block.scrollWidth <= block.clientWidth) continue;
        block.tabIndex = 0;
        block.setAttribute('role', 'region');
        block.setAttribute('aria-label', 'Scrollable equation');
    }
    if (!checkedMathFont && document.fonts) {
        checkedMathFont = true;
        void document.fonts.load('16px KaTeX_Main').then(fonts => {
            if (!fonts.length) reportRenderFailure('assets', 'math_font_unavailable');
        }).catch(() => reportRenderFailure('assets', 'math_font_failed'));
    }
}
const loadQuality = () => import('./quality-runtime.js');
window.JarvisQuality = { categories: Object.keys(CATEGORIES), metadata: qualityMetadata, load: loadQuality };
window.JarvisRenderResponse = (element, text, render, streaming) => {
    if (!streaming) {
        const existingStream = responseStreams.has(element);
        responseStreams.delete(element);
        if (existingStream) JarvisStreamRenderer.updateResponseBlocks(element, '', render(text));
        else element.innerHTML = render(text);
        inspectRenderedMath(element);
        return;
    }
    let state = responseStreams.get(element);
    if (!state) {
        state = { parser: createResponseStream(), settledCount: 0 };
        responseStreams.set(element, state);
        element.replaceChildren();
    }
    const patch = state.parser.update(text, render);
    if (patch.reset) { element.replaceChildren(); state.settledCount = 0; }
    const motion = matchMedia('(prefers-reduced-motion: no-preference)').matches;
    state.settledCount = JarvisStreamRenderer.updateResponseBlocks(element, patch.stable, patch.active, state.settledCount, motion);
};
const scripts = new Map();
function loadClassic(url) {
    if (!scripts.has(url)) scripts.set(url, new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = url;
        script.onload = resolve;
        script.onerror = () => { scripts.delete(url); reject(new Error('The feature could not load. Please retry.')); };
        document.body.append(script);
    }));
    return scripts.get(url);
}
window.JarvisLazy = { loadClassic: name => loadClassic({ settings: settingsUrl, vision: visionUrl }[name]) };
// Classic compatibility code may register readiness callbacks after the DOM is ready.
const addDocumentListener = document.addEventListener;
document.addEventListener = function (type, listener, options) {
    if (type === 'DOMContentLoaded' && document.readyState !== 'loading') {
        queueMicrotask(() => typeof listener === 'function' ? listener.call(document, new Event(type)) : listener.handleEvent(new Event(type)));
    } else addDocumentListener.call(document, type, listener, options);
};
installDialogController();
JarvisPermissions.install();
try { await loadClassic(legacyUrl); }
finally { document.addEventListener = addDocumentListener; }
JarvisPersistence.installPersistenceLifecycle();
JarvisPerformance.installPerformanceObservers();
installComposerAccessibility();
JarvisComposerTools.install();
window.JarvisPersonPhotos = JarvisPersonPhotos;
JarvisPersonPhotos.install();
JarvisSlashCommands.install();
JarvisCapabilities.installCapabilityVisibility();
installRequestPreferences();
JarvisPaste.install();
JarvisLocation.install();
JarvisContext.install();
if (!import.meta.env.DEV && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).then(registration => registration.update()).catch(() => {
        window.dispatchEvent(new CustomEvent('jarvis:offline-unavailable'));
    });
}
window.__jarvisModernReady = true;
