import { REMOTE_RESEARCH_TIMEOUT_MS, researchTimeoutSignal } from './research-contract.mjs';
import { createSseDecoder } from '../sse-decoder.js';
import { releaseStreamReader } from '../stream-reader.js';

export async function streamResearchRequest(endpoint, payload, { signal, onEvent, timeoutMs } = {}) {
    const scope = researchTimeoutSignal(timeoutMs || REMOTE_RESEARCH_TIMEOUT_MS, signal);
    let reader;
    const cancel = () => { reader?.cancel().catch(() => {}); };
    scope.signal.addEventListener('abort', cancel, { once: true });
    try {
        const response = await fetch(endpoint, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
            signal: scope.signal, body: JSON.stringify({ ...payload, stream: true })
        });
        if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) {
            const data = await response.json().catch(() => null);
            throw new Error(data?.error?.message || `Live research failed (${response.status})`);
        }
        reader = response.body.getReader();
        let final = null;
        const parser = createSseDecoder(({ event, data: raw }) => {
            if (final || scope.signal.aborted) return;
            let data;
            try { data = JSON.parse(raw); } catch { throw new Error('The research stream returned invalid data.'); }
            if (event === 'done') final = data;
            if (!scope.signal.aborted) onEvent?.(event, data);
        });
        while (!scope.signal.aborted && !final) {
            const { value, done } = await reader.read();
            if (done) break;
            parser.push(value);
        }
        parser.finish();
        if (scope.signal.aborted) throw new Error('The research request was cancelled or exceeded its deadline.');
        if (!final) throw new Error('The research connection ended before completion.');
        return final;
    } finally {
        scope.signal.removeEventListener('abort', cancel);
        releaseStreamReader(reader);
        scope.dispose();
    }
}

// The server owns research timing and evidence IDs. The client renders its events and honours cancellation.
export async function executeRemoteResearch(controller, options, helpers) {
    const { query, userText, context = [], researchStreamFn, uiCallbacks = {}, assistantMessageId } = options;
    const { states, provenanceModes, normalizeSources } = helpers;
    const start = performance.now();
    controller.telemetry.t_start = start;
    controller.transition(states.SEARCHING, {}, uiCallbacks);
    let settled = false;
    let deadlineTimer;
    return new Promise(resolve => {
        const readSources = records => {
            const seen = new Set();
            return (Array.isArray(records) ? records : []).flatMap(source => {
                if (!source || !Number.isInteger(source.id) || seen.has(source.id)) return [];
                try {
                    const item = normalizeSources([source], query, 1)[0];
                    if (!item) return [];
                    seen.add(source.id);
                    return [{ ...item, id: source.id }];
                } catch { return []; }
            });
        };
        const finish = (result = {}) => {
            if (settled || controller.isTerminal) return;
            if (!result || typeof result !== 'object') result = {};
            settled = true;
            clearTimeout(deadlineTimer);
            if (Array.isArray(result.sources)) controller.sources = readSources(result.sources);
            const sources = controller.sources;
            controller.provenance = result.provenance || provenanceModes.NO_SOURCES;
            controller.telemetry.t_completed = performance.now();
            controller.telemetry.totalDurationMs = Math.round(controller.telemetry.t_completed - start);
            controller.telemetry.sourcesCount = sources.length;
            const streamedFallback = typeof controller.streamedText === 'string' ? controller.streamedText.trim() : '';
            const content = (typeof result.content === 'string' ? result.content.trim() : '') || streamedFallback;
            const validStatuses = ['complete', 'partial', 'unavailable', 'clarification'];
            const resolvedStatus = validStatuses.includes(result.answerStatus) ? result.answerStatus : '';
            const answerStatus = content && resolvedStatus
                ? resolvedStatus
                : content && streamedFallback
                    ? 'partial'
                    : controller.provenance === 'clarification' ? 'clarification' : 'unavailable';
            const final = {
                ...result, answerStatus,
                verified: answerStatus === 'complete' && result.verified === true && sources.length > 0,
                success: answerStatus === 'complete' || answerStatus === 'partial',
                content: content || 'Live research did not return a supported answer. Please try again.',
                sources, turnId: controller.turnId, assistantMessageId,
                entity: result.entity || controller.entity || null,
                notableWorks: result.notableWorks || controller.notableWorks || [],
                telemetry: { ...controller.telemetry, research: result.research }
            };
            // Render the terminal no-sources label before COMPLETE: the
            // remote path otherwise jumped straight to COMPLETE, so the
            // searching pulse was never replaced or cleaned up.
            if (controller.provenance === provenanceModes.NO_SOURCES && sources.length === 0 && states.NO_SOURCES) {
                controller.transition(states.NO_SOURCES, { provenance: controller.provenance }, uiCallbacks);
            }
            controller.transition(states.COMPLETE, {}, uiCallbacks);
            controller._resolveExecution = null;
            try { uiCallbacks.onComplete?.(final); } catch { /* UI callbacks cannot reopen a completed request. */ }
            resolve(final);
        };
        controller._resolveExecution = result => { if (!settled) { settled = true; clearTimeout(deadlineTimer); resolve(result); } };
        if (!String(query || '').trim()) { finish({ success: false, provenance: provenanceModes.NO_SOURCES, sources: [] }); return; }
        const totalTimeoutMs = options.timeoutMs || REMOTE_RESEARCH_TIMEOUT_MS;
        deadlineTimer = setTimeout(() => {
            finish({ answerStatus: controller.streamedText.trim() ? 'partial' : 'unavailable', verified: false,
                content: controller.streamedText.trim() || 'Live research exceeded its deadline. Please try again.',
                provenance: controller.sources.length ? provenanceModes.WEB_GROUNDED : provenanceModes.NO_SOURCES });
            controller.searchAbortController.abort('research_deadline');
        }, totalTimeoutMs);
        controller.timers?.push(deadlineTimer);
        // One automatic retry when live research ends unavailable or in
        // error with enough of the original deadline left. A preserved
        // partial answer is never retried away; quota/policy/credential
        // failures stay terminal. Sources from the first attempt are
        // restored if the retry produces none.
        let attempts = 0;
        let preservedSources = [];
        const remainingMs = () => totalTimeoutMs - (performance.now() - start);
        const retryableResult = result => {
            if (attempts >= 2 || settled || controller.isTerminal
                || controller.searchAbortController.signal.aborted) return false;
            if (remainingMs() < 8000) return false;
            const code = String(result?.code || result?.error?.code || result?.failureCode || '').toLowerCase();
            if (['quota_exhausted', 'rate_limited', 'missing_credentials', 'dlp_violation',
                'safety', 'context_exceeded', 'request_too_large'].includes(code)) return false;
            if (result?.clarification) return false;
            // Structured signal only: honest unavailable evidence
            // (no sources / insufficient coverage) is terminal here;
            // the server marks transient failures retryable:true.
            return result?.retryable === true;
        };
        const finishOrRetry = result => {
            if (settled || controller.isTerminal) return;
            const normalized = result && typeof result === 'object' ? result : {};
            if (retryableResult(normalized)) {
                preservedSources = Array.isArray(normalized.sources) && normalized.sources.length
                    ? readSources(normalized.sources) : controller.sources;
                controller.telemetry.researchRetry = attempts;
                controller.streamedText = '';
                controller.sources = [];
                controller.transition(states.SEARCHING, { retry: true }, uiCallbacks);
                setTimeout(runAttempt, 600);
                return;
            }
            if ((!Array.isArray(normalized.sources) || !normalized.sources.length) && preservedSources.length
                && String(normalized.answerStatus || '').toLowerCase() === 'unavailable') {
                finish({ ...normalized, sources: preservedSources });
                return;
            }
            finish(normalized);
        };
        const runAttempt = () => {
            if (settled || controller.isTerminal) return;
            attempts += 1;
            const attemptId = attempts;
            let handled = false;
            const settleAttempt = result => {
                if (handled || attemptId !== attempts) return;
                handled = true;
                finishOrRetry(result);
            };
            (async () => researchStreamFn({
                query, userText, context, signal: controller.searchAbortController.signal,
                skipCache: true,
                forceLive: true,
                timeoutMs: Math.max(1000, Math.min(REMOTE_RESEARCH_TIMEOUT_MS, remainingMs())),
                onEvent: (event, data) => {
                    if (settled || controller.isTerminal || attemptId !== attempts) return;
                    if (event === 'status') {
                        if (controller.streamedText) return;
                        const nextState = data.status === 'synthesizing'
                            ? states.SOURCE_GROUNDED_SYNTHESIS
                            : data.status === 'reading'
                                ? (states.READING || states.SEARCHING)
                                : states.SEARCHING;
                        controller.transition(nextState, { ...data }, uiCallbacks);
                    } else if (event === 'entity') {
                        if (data?.entity) {
                            controller.entity = data.entity;
                            controller.notableWorks = data.notableWorks || [];
                            uiCallbacks.onEntityResolved?.({ entity: data.entity, notableWorks: data.notableWorks || [], assistantMessageId });
                        }
                    } else if (event === 'sources') {
                        controller.sources = readSources(data.sources);
                        if (data.entity) {
                            controller.entity = data.entity;
                            controller.notableWorks = data.notableWorks || [];
                        }
                        controller.telemetry.t_sources_rendered = performance.now();
                        uiCallbacks.onSourcesValidated?.({ sources: controller.sources, entity: controller.entity, notableWorks: controller.notableWorks, turnId: controller.turnId, assistantMessageId, provenance: controller.sources.length ? provenanceModes.WEB_GROUNDED : provenanceModes.NO_SOURCES });
                    } else if (event === 'token') {
                        const tokenText = String(data?.token ?? data?.delta ?? data?.text ?? '');
                        if (!tokenText) return;
                        controller.streamedText += tokenText;
                        if (!controller.telemetry.t_first_token) controller.telemetry.t_first_token = performance.now();
                        uiCallbacks.onToken?.({ token: tokenText, streamedText: controller.streamedText, sources: controller.sources, turnId: controller.turnId });
                    } else if (event === 'error') {
                        const preservedText = typeof controller.streamedText === 'string' ? controller.streamedText.trim() : '';
                        controller.telemetry.searchError = String(data?.message || data?.error?.message || 'Live research failed.');
                        settleAttempt({
                            success: Boolean(preservedText),
                            answerStatus: preservedText ? 'partial' : 'unavailable',
                            verified: false,
                            code: data?.code || data?.error?.code || 'service_error',
                            retryable: !preservedText && ['service_error', 'timeout', 'network_error', 'provider_error', 'incomplete_response'].includes(String(data?.code || data?.error?.code || 'service_error').toLowerCase()),
                            failureReason: controller.telemetry.searchError,
                            content: preservedText || 'Live research could not finish. Please try again.',
                            sources: controller.sources,
                            provenance: preservedText && controller.sources?.length ? provenanceModes.WEB_GROUNDED : provenanceModes.NO_SOURCES
                        });
                    } else if (event === 'done') settleAttempt(data);
                }
            }))().then(result => settleAttempt(result)).catch(error => {
                if (controller.isTerminal || settled || handled) return;
                controller.telemetry.searchError = error.message;
                const preservedText = typeof controller.streamedText === 'string' ? controller.streamedText.trim() : '';
                const hasPreserved = Boolean(preservedText);
                settleAttempt({
                    success: hasPreserved,
                    answerStatus: hasPreserved ? 'partial' : 'unavailable',
                    verified: false,
                    code: error?.code || 'service_error',
                    retryable: !hasPreserved && ['service_error', 'timeout', 'network_error', 'provider_error', 'incomplete_response'].includes(String(error?.code || 'service_error').toLowerCase()),
                    failureReason: error.message,
                    content: preservedText || 'Live research could not finish. Please try again.',
                    sources: controller.sources,
                    provenance: hasPreserved && controller.sources?.length ? provenanceModes.WEB_GROUNDED : provenanceModes.NO_SOURCES
                });
            });
        };
        runAttempt();
    });
}
