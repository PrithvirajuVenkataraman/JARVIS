// Shared by the server orchestrator and its browser client. Keep below Vercel's 60s limit.
export const RESEARCH_LIMITS = Object.freeze({
    TOTAL_MS: 45000,
    RETRIEVAL_MS: 30000,
    SYNTHESIS_MS: 15000,
    FINAL_RESERVE_MS: 15000,
    INITIAL_GENERATION_MIN_REMAINING_MS: 30000,
    MAX_GENERATIONS: 2,
    MAX_ATTEMPTS_PER_GENERATION: 2,
    CLIENT_GRACE_MS: 3000,
    PROVIDER_MS: 3500,
    PAGE_MS: 3500,
    PLAN_MS: 1800,
    MAX_ROUNDS: 3,
    MAX_QUERIES: 6,
    MAX_PAGES: 10,
    MAX_SOURCES: 8,
    // Hard cap on sources returned/persisted with an answer. Server and
    // client must agree so citation [9]+ never loses its source on
    // save/restore (P1-06); cited sources are kept first within the cap.
    MAX_ANSWER_SOURCES: 24,
    MAX_CONCURRENCY: 3,
    MAX_MODEL_CALLS: 4
});

export const REMOTE_RESEARCH_TIMEOUT_MS = RESEARCH_LIMITS.TOTAL_MS + RESEARCH_LIMITS.CLIENT_GRACE_MS;
// The request owns its deadline. Give it time to settle before the UI watchdog intervenes.
export const REMOTE_RESEARCH_WATCHDOG_MS = REMOTE_RESEARCH_TIMEOUT_MS + RESEARCH_LIMITS.CLIENT_GRACE_MS;

export function researchTimeoutSignal(timeoutMs, parentSignal) {
    const controller = new AbortController();
    const abort = () => controller.abort(parentSignal?.reason);
    if (parentSignal?.aborted) abort();
    else parentSignal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(new DOMException('Research deadline reached', 'TimeoutError')), Math.max(1, timeoutMs));
    return {
        signal: controller.signal,
        abort: () => controller.abort(),
        dispose() { clearTimeout(timer); parentSignal?.removeEventListener('abort', abort); }
    };
}
