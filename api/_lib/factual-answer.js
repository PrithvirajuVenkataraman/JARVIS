import { classifyQueryIntent, classifySemanticWebRoute } from './intent-separator.js';
import { isSettledHistoricalExplainerQuery, parseCurrentOfficeholderQuery } from '../../app/frontend-routing.js';
import { hasPresupposedPastParticipant } from './llm-router.js';
import { currentRequestSignal } from './request-lifecycle.js';

// Select the evidence contract before generation, rather than trusting the
// model's confidence after it has already published an answer.
export function isHybridLiveAndReasoningQuery(message = '', { grounded = false, webMode = '', isWebForced = false } = {}) {
    if (grounded) return false;
    const raw = String(message || '').trim();
    if (!raw || /^\/verify\b/i.test(raw) || /^verify\s+this\s*:/i.test(raw)) return false;

    const asksPureVerification = /\b(?:fact[- ]?check|is (?:that|this|it) true|are you sure|made (?:that|it) up|hallucinat\w*)\b/i.test(raw);
    if (asksPureVerification) return false;

    const hasGenerativeOrAnalyticalTask =
        /\b(?:write|draft|compose|create|build|implement|code|refactor|debug|fix|optimize|convert|translate|format|design|architect|plan|itinerary|schedule|roadmap|checklist|email|letter|post|essay|script|function|class|component|module|api|sql|regex|formula|calculate|compute|estimate|simulate|recommend|suggest|advise|compare\s+and\s+recommend|pros?\s+and\s+cons|table|spreadsheet|quiz|study\s+guide|strategy|workflow)\b/i.test(raw)
        || /```/.test(raw);

    const explicitLiveKeywords = /\b(?:search|look\s+up|find\s+online|latest|current|currently|today|recent|recently|news|price|prices|rate|rates|weather|forecast|release\s+notes?|changelog|version\s+\d|breaking\s+changes?|deprecat\w*|202[5-9])\b/i.test(raw);
    const isCreativeCompositionOnly = /^(?:write|draft|compose|create)\s+(?:a\s+|an\s+|me\s+a\s+|me\s+an\s+)?(?:[a-z]+\s+){0,2}(?:poem|story|haiku|joke|fictional|tale|dialogue|monologue)\b/i.test(raw) && !explicitLiveKeywords && !isWebForced && webMode !== 'force';
    if (isCreativeCompositionOnly) return false;

    const hasLiveOrExternalNeed = isWebForced
        || webMode === 'force'
        || explicitLiveKeywords
        || classifyQueryIntent(raw).requiresLiveGrounding;

    return Boolean(hasGenerativeOrAnalyticalTask && hasLiveOrExternalNeed);
}

export function answerEvidencePolicy({ message = '', intent = 'chat', route = {}, webMode = '', grounded = false, internal = false, referenceStatus = '', hybridLiveGrounded = false, precomputedRoute = null, officeCareer = false } = {}) {
    if (grounded) return { mode: 'supplied_material', required: false };
    if (hybridLiveGrounded) return { mode: 'hybrid_grounded_llm', required: false, hybrid: true };
    if (internal || intent === 'chat_title') return { mode: 'conversation', required: false };
    // Settled historical/overview explainers are model knowledge in Auto;
    // explicit source-only/verify cues are excluded inside the helper, and
    // Force mode still retrieves.
    if (webMode !== 'force' && isSettledHistoricalExplainerQuery(message)) {
        return { mode: 'model_knowledge', required: false, semanticBucket: 'NO_SEARCH' };
    }
    if (officeCareer || parseCurrentOfficeholderQuery(message)) {
        return webMode === 'off' ? { mode: 'evidence_unavailable', required: true }
            : { mode: 'retrieved_passages', required: true, semanticBucket: 'LIVE_ONLY' };
    }
    if (precomputedRoute?.historicalAttribution || (precomputedRoute?.answerScope !== 'creative' &&
        !/^(?:write|draft|imagine|invent|compose)\b/i.test(message) && hasPresupposedPastParticipant(message))) {
        return { mode: webMode === 'off' ? 'evidence_unavailable' : 'retrieved_passages', required: true };
    }
    const forced = webMode === 'force';
    if (['ambiguous', 'missing'].includes(referenceStatus) && !forced) return { mode: 'conversation', required: false };
    if (precomputedRoute?.source === 'llm_router') {
        if (webMode === 'off' && (precomputedRoute.evidenceRequired || precomputedRoute.retrievalRequired)) {
            return { mode: 'evidence_unavailable', required: true };
        }
        if (webMode === 'off') return { mode: 'model_knowledge', required: false };
        if (precomputedRoute.strategy === 'hybrid_live_llm') {
            return { mode: 'hybrid_grounded_llm', required: false, hybrid: true };
        }
        if (precomputedRoute.retrievalRequired || forced || precomputedRoute.strategy === 'live_web') {
            return { mode: 'retrieved_passages', required: true };
        }
        return { mode: 'model_knowledge', required: false };
    }
    const classification = classifyQueryIntent(message);
    const opinion = /\b(?:what do you think|your (?:opinion|take|assessment)|how do you feel|would you rather)\b/i.test(message);
    const creative = /^(?:write|draft|rewrite|translate|imagine|compose|create|generate|draw)\b/i.test(message);
    const hybrid = isHybridLiveAndReasoningQuery(message, { grounded, webMode, isWebForced: forced });
    if (hybrid) return { mode: 'hybrid_grounded_llm', required: false, hybrid: true };
    const specificFacts = /\b(?:biograph(?:y|ies)|born|birthplace|net worth|owns?|owned|ownership|production (?:house|company)|business(?:es)?|founded|founder|awards?|achievements?|filmography|discography)\b/i.test(message);
    const explicitCheck = /\b(?:fact[- ]?check|verify|is (?:that|this|it) true|are you sure|made (?:that|it) up|hallucinat\w*|sources?|citations?)\b/i.test(message);
    const temporal = /\b(?:current|currently|latest|today|recent|incumbent|right now|as of)\b/i.test(message);
    if (!forced && !specificFacts && !explicitCheck && !temporal && ['fast_simple', 'casual_chat'].includes(intent)) return { mode: 'model_knowledge', required: false };
    // When web search is explicitly OFF, let Normal LLM answer general/encyclopedic queries from model knowledge;
    // only block on explicit verification challenges or strictly real-time incumbent/current-state lookups.
    if (webMode === 'off' && !forced && !explicitCheck && !temporal) return { mode: 'model_knowledge', required: false };
    const semanticRoute = webMode === 'auto'
        ? classifySemanticWebRoute(message, { webMode, isWebForced: forced })
        : null;
    if (semanticRoute && !creative && !opinion) {
        if (semanticRoute.bucket === 'LIVE_ONLY') {
            return { mode: 'retrieved_passages', required: true, semanticBucket: 'LIVE_ONLY' };
        }
        if (!explicitCheck && semanticRoute.bucket === 'PARALLEL_HYBRID') {
            return { mode: 'hybrid_grounded_llm', required: false, hybrid: true, semanticBucket: 'PARALLEL_HYBRID' };
        }
        if (!explicitCheck && semanticRoute.bucket === 'NO_SEARCH' && !temporal) {
            return { mode: 'model_knowledge', required: false };
        }
    }
    const required = !hybrid && (forced ? (!opinion && !creative) : (!creative && !opinion && (explicitCheck || temporal || (webMode !== 'off' && (specificFacts || classification.requiresLiveGrounding || ['search', 'live_first', 'direct_then_live_if_needed'].includes(route.strategy))))));
    return { mode: required ? (webMode === 'off' ? 'evidence_unavailable' : 'retrieved_passages') : 'model_knowledge', required };
}

export async function factualAnswer(message, { context = [], preferences = {}, signal = currentRequestSignal(), customGroqKey, customGeminiKey, unavailable = false, onEvent, precomputedRoute = null, originalTask, timeZone, userLocation = null, skipCache = false, forceLive = false, strictNoFallback = false } = {}, research) {
    if (unavailable) return { success: true, response: 'I can’t verify that with Web search turned off. Enable Web search or attach a reliable source.', sources: [], facts: [], verified: false, sourceBased: false, answerStatus: 'unavailable', provenance: 'no_sources', verificationScope: 'none', provider: 'evidence_policy' };
    const run = research || (await import('../search.js')).runWebResearch;
    // Web Force is an explicit source-required contract: empty retrieval
    // stays fail-closed and must not spend generation quota on unsupported
    // model knowledge. Auto-mode live routes may degrade to the labelled
    // model-knowledge fallback in the research engine.
    const effectiveStrictNoFallback = strictNoFallback === true
        || preferences?.webMode === 'force'
        || preferences?.isWebForced === true;
    const result = await run(message, { context, preferences, selectedModel: preferences.selectedModel, customGroqKey, customGeminiKey, signal, onEvent, precomputedRoute, originalTask, timeZone, userLocation, skipCache, forceLive, strictNoFallback: effectiveStrictNoFallback, maxModelCalls: 4 });
    return { ...result, response: result.content, intent: 'factual_answer', provider: 'public_sources', sourceBased: Boolean(result.facts?.length), verificationScope: 'retrieved_passages', modelUsed: result.research?.modelAttempts?.findLast(attempt => attempt.outcome === 'success')?.model };
}
