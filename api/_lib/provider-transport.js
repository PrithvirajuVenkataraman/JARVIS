import { answerInferenceMode, tokenBudgetManager, estimateGenerationInput, TokenBudgetError, getTokenBudgetConfig } from './token-budget.js';
import { classifyProviderFailure, failureMessage } from './provider-failure.js';
import { classifyCompletion } from '../../app/response-completion.js';
import { createSseDecoder } from '../../app/sse-decoder.js';
import { readStreamChunk, releaseStreamReader } from '../../app/stream-reader.js';

export function generationRequest(input, init = {}) {
    let url, body;
    try { url = new URL(String(input)); body = typeof init.body === 'string' ? JSON.parse(init.body) : null; } catch { return null; }
    if (!body || String(init.method || 'GET').toUpperCase() !== 'POST') return null;
    if (url.hostname === 'api.groq.com' && url.pathname === '/openai/v1/chat/completions') {
        return { provider: 'groq', model: body.model, body, credential: new Headers(init.headers).get('Authorization')?.replace(/^Bearer\s+/i, '') || '' };
    }
    if (url.hostname === 'generativelanguage.googleapis.com' && /:(?:streamGenerateContent|generateContent)$/.test(url.pathname)) {
        return { provider: 'gemini', model: decodeURIComponent(/\/models\/([^:]+):/.exec(url.pathname)?.[1] || ''), body, credential: new Headers(init.headers).get('x-goog-api-key') || '' };
    }
    return null;
}

export function normalizeUsage(provider, payload) {
    const usage = payload?.usage || payload?.x_groq?.usage || payload?.usageMetadata;
    if (!usage) return null;
    if (provider === 'groq' && (usage.prompt_tokens ?? usage.input_tokens) === undefined) return null;
    if (provider === 'groq' && (usage.completion_tokens ?? usage.output_tokens) === undefined) return null;
    if (provider === 'gemini' && usage.promptTokenCount === undefined) return null;
    if (provider === 'groq') {
        const inputTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0);
        const reasoningTokens = Number(usage.completion_tokens_details?.reasoning_tokens ?? usage.output_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens ?? 0);
        // Groq's reasoning detail is a subset of completion_tokens; do not add it twice.
        const outputTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? 0);
        const cachedInputTokens = Math.min(inputTokens, Number(usage.prompt_tokens_details?.cached_tokens || 0));
        const result = { inputTokens, outputTokens, reasoningTokens, totalTokens: Number(usage.total_tokens ?? inputTokens + outputTokens), ...(cachedInputTokens ? { cachedInputTokens, quotaInputTokens: inputTokens - cachedInputTokens } : {}) };
        return Object.values(result).every(value => Number.isFinite(value) && value >= 0) ? result : null;
    }
    const inputTokens = Number(usage.promptTokenCount || 0) + Number(usage.toolUsePromptTokenCount || 0), reasoningTokens = Number(usage.thoughtsTokenCount || 0);
    const outputTokens = Math.max(Number(usage.candidatesTokenCount || 0) + reasoningTokens, Number(usage.totalTokenCount || 0) - inputTokens);
    const cachedInputTokens = Math.min(inputTokens, Number(usage.cachedContentTokenCount || 0));
    const result = { inputTokens, outputTokens, reasoningTokens, totalTokens: Number(usage.totalTokenCount || inputTokens + outputTokens), ...(cachedInputTokens > 0 ? { cachedInputTokens, quotaInputTokens: Math.max(0, inputTokens - cachedInputTokens) } : {}) };
    return Object.values(result).every(value => Number.isFinite(value) && value >= 0) ? result : null;
}

function configureBody(request, plan, profile = {}) {
    const body = request.body;
    if (request.provider === 'groq') {
        delete body.max_tokens;
        if (plan.completionTokens) body.max_completion_tokens = plan.completionTokens;
        else delete body.max_completion_tokens;
        if (body.stream) body.stream_options = { ...body.stream_options, include_usage: true };
        if (plan.reasoningMode === 'effort' && plan.reasoningEffort) body.reasoning_effort = plan.reasoningEffort === 'none' && !plan.canDisableReasoning ? 'low' : plan.reasoningEffort;
        else delete body.reasoning_effort;
        return;
    }
    const config = body.generationConfig ||= {};
    const wantThoughts = (profile.purpose === 'answer' || profile.purpose === undefined) && profile.suppressThoughts !== true;
    if (plan.native) {
        if (plan.completionTokens) config.maxOutputTokens = plan.completionTokens;
        else delete config.maxOutputTokens;
        delete config.thinkingConfig;
        if (plan.reasoningMode === 'gemma_level') {
            config.thinkingConfig = {
                thinkingLevel: plan.reasoningEffort === 'high' ? 'high' : 'minimal',
                ...(wantThoughts && plan.reasoningEffort === 'high' ? { includeThoughts: true } : {})
            };
        } else if (plan.reasoningMode === 'level') {
            delete config.topK;
            if (plan.reasoningEffort) config.thinkingConfig = { thinkingLevel: 'HIGH', ...(wantThoughts ? { includeThoughts: true } : {}) };
        } else if (plan.reasoningMode === 'budget' && plan.reasoningEffort) {
            config.thinkingConfig = { thinkingBudget: -1, ...(wantThoughts ? { includeThoughts: true } : {}) };
        }
        return;
    }
    config.maxOutputTokens = plan.completionTokens;
    if (plan.reasoningMode === 'gemma_level') {
        config.thinkingConfig = {
            thinkingLevel: plan.reasoningEffort === 'high' ? 'high' : 'minimal',
            ...(wantThoughts && plan.reasoningEffort === 'high' ? { includeThoughts: true } : {})
        };
    } else if (plan.reasoningMode === 'level') {
        delete config.topK;
        const level = plan.reasoningEffort === 'high' && plan.reasoningTokens >= 512 ? 'HIGH' : plan.canDisableReasoning ? 'MINIMAL' : 'LOW';
        config.thinkingConfig = {
            thinkingLevel: level,
            ...(wantThoughts && level !== 'MINIMAL' ? { includeThoughts: true } : {})
        };
    } else if (plan.reasoningMode === 'budget') {
        config.thinkingConfig = {
            thinkingBudget: plan.reasoningTokens,
            ...(wantThoughts && plan.reasoningTokens > 0 ? { includeThoughts: true } : {})
        };
    } else delete config.thinkingConfig;
}

function safeError(category, status = 503, { local = false, retryAt, dimension, limit } = {}) {
    return Response.json({ error: { code: category, message: failureMessage(category) }, budget: { category, retryAt, dimension, limit } }, {
        status, headers: { 'x-jarvis-error-category': category, ...(local ? { 'x-jarvis-local-rejection': 'true' } : {}), ...(retryAt ? { 'retry-after': String(Math.max(1, Math.ceil((retryAt - Date.now()) / 1000))) } : {}) }
    });
}

export const MAX_PROVIDER_JSON_BYTES = 8 * 1024 * 1024;
export const MAX_PROVIDER_ERROR_BYTES = 8192;

/**
 * Byte-bounded provider body read. response.json()/text() buffer an
 * unbounded upstream body before any slice can apply; a hostile or
 * broken provider could exhaust the function memory. Reads at most
 * maxBytes, cancels the reader past the cap, and honours abort.
 */
export async function readBoundedProviderBytes(response, signal, maxBytes = MAX_PROVIDER_JSON_BYTES, { truncate = false } = {}) {
    const declared = Number(response.headers?.get?.('content-length'));
    if (!truncate && Number.isFinite(declared) && declared > maxBytes) {
        try { await response.body?.cancel?.(); } catch { /* ignored */ }
        throw Object.assign(new Error('Provider response exceeds the supported size.'), { code: 'provider_body_too_large' });
    }
    if (!response.body?.getReader) {
        // Non-standard fetch doubles without a stream: fall back to
        // text() but still enforce the cap on what was returned.
        let text = typeof response.text === 'function' ? await response.text() : '';
        if (!text && typeof response.json === 'function') {
            // Doubles may carry the payload only on json() with an
            // empty text(); a real empty body makes json() throw.
            try { text = JSON.stringify(await response.json()); } catch { text = ''; }
        }
        const bytes = new TextEncoder().encode(String(text || ''));
        if (truncate) return bytes.slice(0, maxBytes);
        if (bytes.byteLength > maxBytes) {
            throw Object.assign(new Error('Provider response exceeds the supported size.'), { code: 'provider_body_too_large' });
        }
        return bytes;
    }
    const reader = response.body.getReader();
    const abort = () => { void reader.cancel().catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    const chunks = [];
    let size = 0;
    try {
        while (!signal?.aborted) {
            const chunk = await reader.read();
            if (chunk.done) break;
            if (size + chunk.value.byteLength > maxBytes) {
                if (!truncate) {
                    try { await reader.cancel(); } catch { /* ignored */ }
                    throw Object.assign(new Error('Provider response exceeds the supported size.'), { code: 'provider_body_too_large' });
                }
                chunks.push(chunk.value.slice(0, maxBytes - size));
                size = maxBytes;
                try { await reader.cancel(); } catch { /* ignored */ }
                break;
            }
            size += chunk.value.byteLength;
            chunks.push(chunk.value);
        }
        if (signal?.aborted) throw signal.reason || new Error('aborted');
        const out = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
        return out;
    } finally { releaseStreamReader(reader); signal?.removeEventListener('abort', abort); }
}

export async function readBoundedProviderJson(response, signal, maxBytes = MAX_PROVIDER_JSON_BYTES) {
    const bytes = await readBoundedProviderBytes(response, signal, maxBytes);
    return JSON.parse(new TextDecoder().decode(bytes));
}

async function readError(response, signal) {
    if (!response.body) return {};
    try {
        const bytes = await readBoundedProviderBytes(response, signal, MAX_PROVIDER_ERROR_BYTES, { truncate: true });
        const text = new TextDecoder().decode(bytes);
        try { return JSON.parse(text); } catch { return text; }
    } catch (error) {
        if (signal?.aborted) throw error;
        // Oversized/unreadable error body: classify from status and
        // headers alone rather than buffering it.
        return {};
    }
}

function finishReason(payload) {
    return payload?.choices?.[0]?.finish_reason || payload?.candidates?.[0]?.finishReason || (payload?.promptFeedback?.blockReason ? 'SAFETY' : '');
}
function abortable(task, signal) {
    return new Promise((resolve, reject) => {
        const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
        if (signal.aborted) { Promise.resolve(task).catch(() => {}); abort(); return; }
        signal.addEventListener('abort', abort, { once: true });
        Promise.resolve(task).then(value => { signal.removeEventListener('abort', abort); resolve(value); }, error => { signal.removeEventListener('abort', abort); reject(error); });
    });
}
function decodedHeaders(response) {
    const headers = new Headers(response.headers);
    headers.delete('content-length'); headers.delete('content-encoding');
    return headers;
}

export async function fetchWithTokenBudget(input, init = {}, context = {}, rawFetch = (...args) => globalThis.fetch(...args), manager = tokenBudgetManager) {
    const request = generationRequest(input, init);
    if (!request) return rawFetch(input, init);
    const profile = { ...context.profile, ...init.jarvisBudget };
    if (profile.purpose === 'answer') profile.inferenceMode ??= answerInferenceMode() === 'maximum' ? 'maximum' : 'managed';
    else if (profile.purpose) profile.inferenceMode = 'managed';
    profile.responseRequirements = { ...context.profile?.responseRequirements, ...init.jarvisBudget?.responseRequirements };
    const deadlineAt = Math.min(context.deadlineAt || Date.now() + 52000, profile.deadlineAt || Infinity);
    const signal = AbortSignal.any([...(init.signal ? [init.signal] : []), AbortSignal.timeout(Math.max(1, deadlineAt - Date.now()))]);
    const safeUpdate = async task => { try { return await task(); } catch { context.onDiagnostic?.({ event: 'quota_update_unavailable', provider: request.provider }); } };
    const attempt = fields => context.onAttempt?.({ provider: request.provider, model: request.model, purpose: profile.purpose || 'answer', ...fields });
    let correction = 0;
    while (correction <= 1) {
        let receipt, sent = false;
        try {
            signal.throwIfAborted();
            const estimate = estimateGenerationInput(request.provider, request.body, getTokenBudgetConfig().mediaEstimates);
            receipt = await manager.reserve({ ...request, inputTokens: Math.max(estimate.tokens, Number(profile.estimatedInputTokens) || 0), inputClass: estimate.mediaTokens ? 'media' : 'text', requestedMaxTokens: request.body.max_completion_tokens || request.body.max_tokens || request.body.generationConfig?.maxOutputTokens, profile, deadlineAt });
            configureBody(request, receipt.plan, profile);
            const wireInit = { ...init }; delete wireInit.jarvisBudget;
            signal.throwIfAborted();
            if (correction === 0) context.beforeDispatch?.();
            sent = true;
            attempt({ status: 'dispatched', inferenceMode: receipt.plan.native ? 'native' : receipt.plan.maximum ? 'maximum' : 'managed', inputTokens: receipt.plan.inputTokens, completionTokens: receipt.plan.completionTokens,
                reasoningTokens: receipt.plan.reasoningTokens, availableQuota: receipt.plan.availableQuota });
            const response = await abortable(rawFetch(input, { ...wireInit, signal, body: JSON.stringify(request.body) }), signal);
            const headers = new Headers(response.headers);
            await safeUpdate(() => manager.observe(receipt, headers));
            if (!response.ok) {
                const body = await readError(response, signal);
                const failure = classifyProviderFailure({ status: response.status, body, headers: response.headers });
                await safeUpdate(() => manager.settle(receipt, { failure }));
                attempt({ status: 'failed', reason: failure.category, retryAt: failure.retryAt });
                context.onOutcome?.({ provider: request.provider, model: request.model, purpose: profile.purpose || 'answer', failure: failure.category });
                if (request.provider === 'gemini' && request.body.cachedContent && (failure.cachedContentExpired || failure.status === 404) && correction === 0 && profile.inlineSystemInstruction) {
                    delete request.body.cachedContent;
                    request.body.system_instruction = profile.inlineSystemInstruction;
                    profile.onCacheInvalidated?.();
                    correction++;
                    continue;
                }
                if (failure.category === 'request_too_large' && failure.limit && correction === 0 && request.provider === 'groq') {
                    if (receipt.plan.native || receipt.plan.maximum) {
                        const capacity = (failure.remaining ?? failure.limit) - receipt.plan.inputTokens;
                        if (capacity <= 0 || capacity >= (receipt.plan.completionTokens ?? Infinity)) return safeError(failure.category, response.status, failure);
                        profile.observedCompletionLimit = capacity;
                    }
                    correction++;
                    continue;
                }
                return safeError(failure.category, response.status, failure);
            }
            const structured = Boolean(request.body.response_format || request.body.generationConfig?.responseMimeType === 'application/json');
            if (!/text\/event-stream/i.test(headers.get('content-type') || '') && (headers.has('content-type') || (!request.body.stream && !String(input).includes(':streamGenerateContent')))) {
                let data;
                try { data = await abortable(readBoundedProviderJson(response, signal), signal); } catch (error) {
                    if (signal.aborted) throw error;
                    await safeUpdate(() => manager.settle(receipt));
                    attempt({ status: 'failed', reason: 'incomplete_response' });
                    return safeError('incomplete_response', 502);
                }
                const reason = finishReason(data), usage = normalizeUsage(request.provider, data);
                const completionStatus = classifyCompletion({ finishReason: reason, requireTerminal: false });
                const truncated = ['output_limit', 'interrupted'].includes(completionStatus);
                await safeUpdate(() => manager.settle(receipt, { usage, finishReason: reason, truncated }));
                attempt({ status: 'finished', completionStatus });
                context.onOutcome?.({ provider: request.provider, model: request.model, purpose: profile.purpose || 'answer', usage, truncated, finishReason: reason, completionStatus, structured });
                // Extraction callers that merge/disclose partials (OCR page
                // batches) opt in with allowIncompleteDraft; other
                // extraction still discards a truncated response.
                if (truncated && !profile.allowIncompleteDraft && (structured || profile.purpose === 'extraction')) return safeError('incomplete_response', 502);
                return Response.json(data, { status: response.status, headers: decodedHeaders(response) });
            }
            const reader = response.body.getReader();
            let usage = null, reason = '', done = false, completed = false, released = false, cancelled = false, streamFailure, finishedAt = 0;
            const release = () => { if (!released) { releaseStreamReader(reader); released = true; } };
            const parser = createSseDecoder(({ data }) => {
                if (data === '[DONE]') { done = true; return; }
                try {
                    const payload = JSON.parse(data);
                    usage = normalizeUsage(request.provider, payload) || usage;
                    reason = finishReason(payload) || reason;
                    if (reason && !finishedAt) finishedAt = Date.now();
                    if (payload.error) streamFailure = classifyProviderFailure({ status: Number(payload.error.code) || 0, body: payload });
                } catch { streamFailure ||= { category: 'incomplete_response' }; }
            });
            const complete = async failure => {
                if (completed) return; completed = true;
                failure = streamFailure || failure;
                signal.removeEventListener('abort', abortReader);
                const completionStatus = classifyCompletion({ finishReason: reason, failure: failure?.category, terminal: done });
                const truncated = ['output_limit', 'interrupted', 'timeout'].includes(completionStatus);
                await safeUpdate(() => manager.settle(receipt, { usage, failure, finishReason: reason, truncated }));
                attempt({ status: 'finished', ...(failure?.category ? { reason: failure.category } : {}), completionStatus });
                context.onOutcome?.({ provider: request.provider, model: request.model, purpose: profile.purpose || 'answer', usage, truncated, finishReason: reason, completionStatus, structured, failure: failure?.category });
            };
            const abortReader = () => { void reader.cancel(signal.reason).catch(() => {}); void complete(classifyProviderFailure({ error: signal.reason })); };
            signal.addEventListener('abort', abortReader, { once: true });
            if (signal.aborted) abortReader();
            const body = new ReadableStream({
                async pull(controller) {
                    try {
                        const chunk = await readStreamChunk(reader, finishedAt);
                        if (cancelled) return;
                        signal.throwIfAborted();
                        if (!chunk) { await complete(); release(); controller.close(); return; }
                        if (chunk.done) { parser.finish(); await complete(); release(); controller.close(); return; }
                        parser.push(chunk.value);
                        controller.enqueue(chunk.value);
                        if (done || (reason && usage) || streamFailure) { await complete(); release(); controller.close(); }
                    } catch (error) {
                        release();
                        await complete(classifyProviderFailure({ error: signal.aborted ? signal.reason : error }));
                        if (!cancelled) controller.error(error);
                    }
                },
                async cancel() {
                    cancelled = true;
                    release();
                    await complete(done || reason ? undefined : { category: 'cancelled' });
                }
            });
            return new Response(body, { status: response.status, headers: decodedHeaders(response) });
        } catch (error) {
            const failure = error instanceof TokenBudgetError || error?.code === 'quota_coordination_unavailable'
                ? { category: error.code, retryAt: error.retryAt }
                : classifyProviderFailure({ error: signal.aborted ? signal.reason : error });
            await safeUpdate(() => manager.settle(receipt, { failure, sent }));
            attempt({ status: sent ? 'failed' : 'excluded', reason: failure.category, retryAt: failure.retryAt,
                ...(error instanceof TokenBudgetError && error.availableQuota ? { availableQuota: error.availableQuota } : {}) });
            if (!sent && context.isAttemptLimit?.(error)) throw error;
            const status = error.status || failure.status || (failure.category === 'authentication_failed' ? 401 : ['rate_limited', 'quota_exhausted', 'token_quota_exhausted', 'insufficient_completion_capacity'].includes(failure.category) ? 429 : failure.category === 'context_exceeded' ? 413 : failure.category === 'timeout' || failure.category === 'deadline_exceeded' ? 504 : 503);
            context.onOutcome?.({ provider: request.provider, model: request.model, purpose: profile.purpose || 'answer', failure: failure.category });
            return safeError(failure.category, status, { local: !sent, retryAt: failure.retryAt });
        }
    }
}
