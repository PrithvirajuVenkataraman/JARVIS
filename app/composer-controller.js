import { COMPLETION_NOTICES } from './response-completion.js';

export function isCompositionEvent(event) { return Boolean(event?.isComposing || event?.keyCode === 229); }

export function installComposerAccessibility() {
    const status = document.createElement('div');
    status.id = 'request-status';
    status.className = 'sr-only';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('aria-atomic', 'true');
    document.body.append(status);
    const announce = text => { status.textContent = text; };
    const send = window.sendTextInput;
    const stop = window.stopActiveGeneration;
    let sequence = 0;
    let active = null;
    let sawAnswer = false;
    let completionStatus = '';
    window.addEventListener('jarvis:response-completion', event => {
        if (active !== null) completionStatus = event.detail?.status;
    });
    if (typeof send === 'function') window.sendTextInput = async (...args) => {
        if (window.JarvisSpeechInput?.getState?.()?.submissionPending) {
            return await send(...args);
        }
        const id = ++sequence;
        active = id; sawAnswer = false; completionStatus = '';
        window.JarvisPerformance.startTurn(id);
        announce('Sending message.');
        try { return await send(...args); }
        catch (error) {
            if (active === id && !completionStatus) completionStatus = 'interrupted';
            throw error;
        }
        finally {
            if (active === id) {
                const stage = completionStatus === 'partial' ? 'answer-partial'
                    : completionStatus === 'cancelled' ? 'cancelled'
                        : completionStatus && completionStatus !== 'complete' ? 'answer-failed' : 'answer-complete';
                window.JarvisPerformance.markTurn(id, stage);
                announce(COMPLETION_NOTICES[completionStatus] || 'Response finished.'); active = null;
                window.JarvisPersistence.flush();
            }
        }
    };
    if (typeof stop === 'function') window.stopActiveGeneration = (...args) => {
        if (active !== null) window.JarvisPerformance.markTurn(active, 'cancelled');
        active = null;
        announce('Response stopped.');
        return stop(...args);
    };
    new MutationObserver(records => {
        if (active === null || sawAnswer) return;
        if (records.some(record => record.target instanceof Element && record.target.closest('.assistant-message-text'))) {
            sawAnswer = true;
            window.JarvisPerformance.markTurn(active, 'first-visible-answer');
        }
    }).observe(document.getElementById('chat-container') || document.getElementById('chat-messages') || document.body, { subtree: true, childList: true });
}
