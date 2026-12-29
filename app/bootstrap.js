import { formatBytes } from './file-format.js';
import * as JarvisTrustedUI from './trusted-ui.js';
import { staticActions } from './static-ui-actions.js';
globalThis.JarvisTrustedUI = JarvisTrustedUI;
JarvisTrustedUI.installTrustedUI(staticActions);
import { lazyModule } from './lazy-features.js';
import * as JarvisMarkupSecurity from './markup-security.js';
globalThis.JarvisMarkupSecurity = JarvisMarkupSecurity;
JarvisMarkupSecurity.installAssistantActions();
import { createConversationEngine } from './context-engine.js?v=2.4.1';
import { ApiError, postJson, prepareRequestPayload, serializeRequestPayload, isPayloadTooLarge, PAYLOAD_TOO_LARGE_MESSAGE } from './api-client.js?v=2.4.2';

// Expose JarvisApi immediately so downstream modules always have access
globalThis.JarvisApi = Object.freeze({ ApiError, postJson, prepareRequestPayload, serializeRequestPayload, isPayloadTooLarge, PAYLOAD_TOO_LARGE_MESSAGE });
// JARVIS is public: no access token is asked for, stored or attached.
// Clean up any token saved by older versions so nothing lingers on device.
try {
    localStorage.removeItem('jarvis_access_token');
    document.cookie = 'jarvis_access_token=; Max-Age=0; Path=/; SameSite=Lax';
} catch (_) { /* storage unavailable: nothing to clean */ }
import { createApplicationState } from './state.js?v=2.4.1';
import { createSafeStorage } from './storage.js?v=2.4.1';
import { installSpeechInputUI } from './speech-input.js?v=2.5.1';
import { voiceTelemetry } from './voice-telemetry.js';
// Defined before the legacy runtime loads: it reads
// JarvisConverseState.createTurnTelemetry / createConverseStateTracker,
// which were previously undefined globals. The sanitizer in
// voice-telemetry.js guarantees no transcript/coords/audio are stored.
globalThis.JarvisVoiceTelemetry = voiceTelemetry;
globalThis.JarvisConverseState = Object.freeze({
    createTurnTelemetry: voiceTelemetry.createTurnTelemetry,
    createConverseStateTracker: voiceTelemetry.createConverseStateTracker,
    record: voiceTelemetry.record,
    exportDiagnostics: voiceTelemetry.exportDiagnostics
});
import * as JarvisFrontendRouting from './frontend-routing.js?v=2.4.4';
import * as JarvisFailurePolicy from './failure-policy.js?v=2.4.1';
import * as JarvisPlaceGrounding from './place-grounding.js?v=2.4.1';
import * as JarvisObservability from './observability.js?v=2.4.1';
import * as JarvisSessionRecovery from './session-recovery.js?v=2.4.1';
import * as JarvisSourceTransparency from './source-transparency.js?v=2.4.1';
import * as JarvisContextCopilotUi from './context-copilot-ui.js?v=2.4.1';
import * as JarvisMemoryQuality from './memory-quality.js?v=2.4.2';
const JarvisAttachments = lazyModule(() => import('./attachments.js'), {
    formatBytes,
    getPendingAttachments: () => [], hasPendingAttachments: () => false, clearPendingAttachments: () => {},
    getActiveSessionImages: () => [], clearActiveSessionImages: () => {}, takePendingForSend: () => [],
    buildChatAttachmentMeta: () => [], renderAttachmentTray: () => {}, setAttachmentTrayReading: () => {},
    cancelAttachment: () => false, retryAttachment: () => null, clearDocumentCacheStorage: async () => {},
    getDocumentStorageStats: async () => ({ count: 0, bytes: 0 })
});
import * as JarvisAgentWorkflows from './agent-workflows.js?v=2.4.2';
import JarvisDataVerification from './data-tracking-verification.js?v=2.4.1';
import * as JarvisToolDispatcher from './tool-dispatcher.js?v=2.4.1';
import { highlightCode, normalizeLang } from './code-highlighter.js?v=2.4.1';
import { renderMathInText, formatLatexExpression, scanResponseSyntax } from './math-renderer.js';
import * as JarvisMarkdownRenderer from './markdown-renderer.js?v=2.5.1';
import * as JarvisPythonWasm from './python-wasm-runner.js';
import * as JarvisInteractiveIllustrations from './interactive-illustrations.js?v=2.4.1';
import * as JarvisMermaidDiagrams from './mermaid-diagrams.js?v=1.0.0';
import * as JarvisShareLinks from './share-links.js?v=1.0.0';
import * as JarvisAgentOrchestrator from './agent-orchestrator.js?v=2.4.1';
import * as JarvisLocationSuite from './location-suite.js?v=2.4.3';

import { selfImprovingMemory } from './self-improving-memory.js?v=2.4.3';
import * as JarvisLiveResearch from './bounded-live-research.js?v=2.4.2';
import * as JarvisQueryNormalizer from './query-normalizer.js?v=2.4.1';
import * as JarvisUnifiedMemory from './unified-memory.js?v=2.4.3';
import * as JarvisDocumentExporter from './document-exporter.js?v=2.4.1';
import * as JarvisDlpGateway from './dlp-gateway.js?v=2.4.1';
import * as JarvisDlpEngine from './dlp-engine.js?v=2.4.1';
import * as JarvisConversationSearch from './conversation-search.js?v=2.4.1';
import * as JarvisWorkspaceDurability from './workspace-durability.js?v=2.4.1';
import * as JarvisKnowledgeVault from './knowledge-vault.js?v=2.4.1';
import * as JarvisPersonPhotos from './person-photos.js?v=2.4.2';

import { createInteractionStateMachine, InteractionState } from './interaction-state.js?v=2.4.1';

const engine = createConversationEngine({
    maxTurns: 50,
    maxTurnHistory: 200,
    maxContextChars: 64000,
    maxThreads: 8
});

globalThis.InteractionState = InteractionState;
globalThis.JarvisInteractionState = createInteractionStateMachine();
globalThis.JarvisConversation = engine;
globalThis.JarvisState = createApplicationState();
globalThis.JarvisStorage = createSafeStorage();
globalThis.JarvisFrontendRouting = Object.freeze({ ...JarvisFrontendRouting });
globalThis.JarvisFailurePolicy = Object.freeze({ ...JarvisFailurePolicy });
globalThis.JarvisPlaceGrounding = Object.freeze({ ...JarvisPlaceGrounding });
globalThis.JarvisObservability = Object.freeze({ ...JarvisObservability });
globalThis.JarvisSessionRecovery = Object.freeze({ ...JarvisSessionRecovery });
globalThis.JarvisSourceTransparency = Object.freeze({ ...JarvisSourceTransparency });
globalThis.JarvisContextCopilotUi = Object.freeze({ ...JarvisContextCopilotUi });
globalThis.JarvisMemoryQuality = Object.freeze({ ...JarvisMemoryQuality });
globalThis.JarvisAttachments = JarvisAttachments;
globalThis.JarvisAgentWorkflows = Object.freeze({ ...JarvisAgentWorkflows });
globalThis.JarvisDataVerification = Object.freeze({ ...JarvisDataVerification });
globalThis.JarvisToolDispatcher = Object.freeze({ ...JarvisToolDispatcher });
globalThis.JarvisCodeHighlighter = Object.freeze({ highlightCode, normalizeLang });
globalThis.JarvisMathRenderer = Object.freeze({ renderMathInText, formatLatexExpression, scanResponseSyntax });
globalThis.JarvisMarkdownRenderer = Object.freeze({ ...JarvisMarkdownRenderer });
globalThis.JarvisPythonWasm = Object.freeze({ ...JarvisPythonWasm });
globalThis.JarvisInteractiveIllustrations = Object.freeze({ ...JarvisInteractiveIllustrations });
globalThis.JarvisMermaidDiagrams = Object.freeze({ ...JarvisMermaidDiagrams });
globalThis.JarvisShareLinks = Object.freeze({ ...JarvisShareLinks });
globalThis.JarvisAgentOrchestrator = Object.freeze({ ...JarvisAgentOrchestrator });
globalThis.JarvisLocationSuite = Object.freeze({ ...JarvisLocationSuite });

globalThis.JarvisSelfImprovingMemory = selfImprovingMemory;
globalThis.JarvisLiveResearch = { ...JarvisLiveResearch, ...(globalThis.JarvisLiveResearch || {}) };
globalThis.JarvisQueryNormalizer = Object.freeze({ ...JarvisQueryNormalizer });
globalThis.normalizeUserQuery = JarvisQueryNormalizer.normalizeUserQuery;
globalThis.preserveComposerText = JarvisQueryNormalizer.preserveComposerText;
globalThis.hasSearchableContent = JarvisQueryNormalizer.hasSearchableContent;
globalThis.JarvisUnifiedMemory = JarvisUnifiedMemory;
globalThis.JarvisDocumentExporter = JarvisDocumentExporter;
globalThis.JarvisDlp = Object.freeze({ ...JarvisDlpGateway, ...JarvisDlpEngine });
globalThis.JarvisConversationSearch = Object.freeze({ ...JarvisConversationSearch });
globalThis.JarvisWorkspaceDurability = Object.freeze({ ...JarvisWorkspaceDurability });
globalThis.JarvisKnowledgeVault = Object.freeze({ ...JarvisKnowledgeVault });
globalThis.JarvisPersonPhotos = Object.freeze({ ...JarvisPersonPhotos });
try {
    JarvisWorkspaceDurability.workspaceTabSync?.start();
    JarvisInteractiveIllustrations.installInteractiveIllustrationObserver?.();
    JarvisMermaidDiagrams.installMermaidDiagramObserver?.();
    JarvisPersonPhotos.install?.();
} catch (_) {}
try {
    JarvisUnifiedMemory.unifiedMemoryStore?.init();
} catch (_) {}
selfImprovingMemory.init().catch(() => {});

function initializeSpeechInput() {
    if (globalThis.__jarvisSpeechInputInstalled) return;
    const controller = installSpeechInputUI({
        onComposerChanged() {
            globalThis.handleComposerInput?.();
        },
        onStateChanged() {
            globalThis.toggleSendButton?.();
        },
        async onSubmit(submission) {
            return globalThis.sendTextInput?.(submission);
        },
        // Dictation bar send: final text is already in the composer;
        // run the normal typed-send path exactly once.
        onSendRequested() {
            return globalThis.sendTextInput?.();
        },
        onError(message) {
            globalThis.showTemporaryMessage?.(message);
        },
        onTelemetry(info) {
            // Local ring-buffer telemetry (endpoint/STT/preview/gate/barge).
            // Sanitized to timings/counts/labels only; console output is
            // behind the jarvis_voice_debug flag to keep the console quiet.
            try { voiceTelemetry.record(info); } catch { /* never break voice */ }
        }
    });
    if (controller) {
        globalThis.__jarvisSpeechInputInstalled = true;
    }
}

globalThis.initializeSpeechInput = initializeSpeechInput;

if (typeof document !== 'undefined') {
    if (globalThis.__jarvisAppReady || document.readyState !== 'loading') {
        initializeSpeechInput();
    } else {
        globalThis.addEventListener?.('jarvis:app-ready', initializeSpeechInput, { once: true });
        document.addEventListener?.('DOMContentLoaded', initializeSpeechInput, { once: true });
    }
    if (typeof window !== 'undefined') {
        window.addEventListener?.('load', initializeSpeechInput, { once: true });
    }
} else {
    initializeSpeechInput();
}

globalThis.dispatchEvent(new CustomEvent('jarvis:modules-ready'));
