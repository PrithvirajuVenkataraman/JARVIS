import { classifyQueryIntent, classifySemanticWebRoute } from './intent-separator.js';
import { isSettledHistoricalExplainerQuery, parseCurrentOfficeholderQuery } from '../../app/frontend-routing.js';
import { hasPresupposedPastParticipant } from './llm-router.js';
import { currentRequestSignal } from './request-lifecycle.js';
import { isStrictSourceOnlyRequest } from './source-policy.js';
import { validateClaimBindings } from './claim-validator.js';
import { wantsRecentSearchNews, searchPublicationTime, explicitYearScope, recentWindowCutoff, isSubjectNews, sourceMentionsSubject, namedSubjectEntities } from './live-search-answer.js';
import { isMathematicalOrQuantitativeQuery } from './vision-routing.js';
import { wantsModelReleaseTable, buildModelReleaseTable } from './evidence-presentation.js';
import { sanitizeSourceText, hasRawMarkup } from './snippet-sanitizer.js';
export { isStrictSourceOnlyRequest };

// Select the evidence contract before generation, rather than trusting the
// model's confidence after it has already published an answer.
export function isHybridLiveAndReasoningQuery(message = '', { grounded = false, webMode = '', isWebForced = false } = {}) {
    if (grounded) return false;
    const raw = String(message || '').trim();
    if (!raw || /^\/verify\b/i.test(raw) || /^verify\s+this\s*:/i.test(raw)) return false;
    // Source-only phrasing is strict evidence policy, never hybrid (P1-03).
    if (isStrictSourceOnlyRequest(raw)) return false;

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

export function answerEvidencePolicy({ message = '', intent = 'chat', route = {}, webMode = '', grounded = false, internal = false, referenceStatus = '', hybridLiveGrounded = false, precomputedRoute = null, officeCareer = false, strictNoFallback = false, sourceOnly = false } = {}) {
    if (grounded) return { mode: 'supplied_material', required: false };
    if (internal || intent === 'chat_title') return { mode: 'conversation', required: false };
    // Pure self-contained mathematics should never be pushed through web
    // scraping by router jitter (freshness/verification/evidence flags) unless
    // the user explicitly forced search, requested strict sources, or asked a
    // question involving live/mutable/real-world facts.
    const isPureMathBypass = webMode !== 'force'
        && !strictNoFallback
        && !sourceOnly
        && !officeCareer
        && !isStrictSourceOnlyRequest(message, { precomputedRoute })
        && precomputedRoute?.userDirective !== 'explicit_search'
        && !precomputedRoute?.businessFactRequest?.isNamedBusinessFactRequest
        && !precomputedRoute?.historicalAttribution
        && isMathematicalOrQuantitativeQuery(message)
        && !/\b(?:latest|current|currently|today|recent|recently|news|price|prices|stock|gdp|population|inflation|rate|rates|exchange|weather|score|record|winner|office|president|ceo|202[5-9]|verify|fact[- ]?check|source|sources|citation|citations|who|when|where)\b/i.test(String(message || ''));
    if (isPureMathBypass) {
        return { mode: 'model_knowledge', required: false };
    }
    // Router-first: with a semantic-router decision, evidence derives
    // solely from that decision plus hard constraints (web toggle/force,
    // explicit strict flags). No keyword pre-check may upgrade or
    // downgrade it.
    if (precomputedRoute?.source === 'llm_router') {
        const routerSourceOnly = sourceOnly === true || strictNoFallback === true
            || precomputedRoute.sourceOnly === true
            || ['source_only', 'verified_only'].includes(precomputedRoute.evidence?.sourcePolicy);
        if (routerSourceOnly) {
            return webMode === 'off'
                ? { mode: 'evidence_unavailable', required: true, strict: true }
                : { mode: 'retrieved_passages', required: true, strict: true, semanticBucket: 'LIVE_ONLY' };
        }
        if (hybridLiveGrounded) return { mode: 'hybrid_grounded_llm', required: false, hybrid: true };
        const evidence = precomputedRoute.evidence || {};
        const required = evidence.required === true || precomputedRoute.evidenceRequired === true;
        if (webMode === 'off') {
            return required || precomputedRoute.retrievalRequired
                ? { mode: 'evidence_unavailable', required: true }
                : { mode: 'model_knowledge', required: false };
        }
        if (precomputedRoute.strategy === 'hybrid_live_llm' || evidence.mode === 'hybrid_grounded') {
            return { mode: 'hybrid_grounded_llm', required: false, hybrid: true };
        }
        if (required || precomputedRoute.retrievalRequired || webMode === 'force'
            || precomputedRoute.strategy === 'live_web' || evidence.mode === 'retrieved_passages') {
            return { mode: 'retrieved_passages', required: true };
        }
        return { mode: 'model_knowledge', required: false };
    }
    // No router decision (router down / bypassed): legacy keyword policy.
    if (isStrictSourceOnlyRequest(message, { strictNoFallback, sourceOnly, precomputedRoute })) {
        return webMode === 'off'
            ? { mode: 'evidence_unavailable', required: true, strict: true }
            : { mode: 'retrieved_passages', required: true, strict: true, semanticBucket: 'LIVE_ONLY' };
    }
    if (hybridLiveGrounded) return { mode: 'hybrid_grounded_llm', required: false, hybrid: true };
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

export async function factualAnswer(message, { context = [], preferences = {}, signal = currentRequestSignal(), customGroqKey, customGeminiKey, unavailable = false, onEvent, precomputedRoute = null, originalTask, timeZone, userLocation = null, skipCache = false, forceLive = false, strictNoFallback = false, timeoutMs } = {}, research) {
    if (unavailable) return { success: true, response: 'I can’t verify that with Web search turned off. Enable Web search or attach a reliable source.', sources: [], facts: [], verified: false, sourceBased: false, answerStatus: 'unavailable', retryable: false, provenance: 'no_sources', verificationScope: 'none', provider: 'evidence_policy' };
    const run = research || (await import('../search.js')).runWebResearch;
    // Web Force is an explicit source-required contract: empty retrieval
    // stays fail-closed and must not spend generation quota on unsupported
    // model knowledge. Auto-mode live routes may degrade to the labelled
    // model-knowledge fallback in the research engine.
    // Forced web mode still allows rescuing direct passages/headlines from
    // verified retrieved sources (zero model memory) when extraction is empty.
    const explicitStrict = strictNoFallback === true
        || isStrictSourceOnlyRequest(message, { precomputedRoute });
    const effectiveStrictNoFallback = explicitStrict
        || preferences?.webMode === 'force'
        || preferences?.isWebForced === true;
    const boundedTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
        ? Math.min(45000, Math.max(1000, Math.floor(Number(timeoutMs))))
        : undefined;
    const result = await run(message, { context, preferences, selectedModel: preferences.selectedModel, customGroqKey, customGeminiKey, signal, onEvent, precomputedRoute, originalTask, timeZone, userLocation, skipCache, forceLive, strictNoFallback: effectiveStrictNoFallback, allowSourcePassageRescue: !explicitStrict, maxModelCalls: 4, ...(boundedTimeoutMs ? { timeoutMs: boundedTimeoutMs } : {}) });
    return { ...result, response: result.content, intent: 'factual_answer', provider: 'public_sources', sourceBased: Boolean(result.facts?.length), verificationScope: 'retrieved_passages', modelUsed: result.research?.modelAttempts?.findLast(attempt => attempt.outcome === 'success')?.model };
}


/**
 * Hybrid-path citation policy (P1-03): the same strict source/date/
 * citation rules as the research path. For "latest/recent" requests and
 * tables, every checkable claim (table row, bullet, sentence cluster)
 * must carry an inline citation to a source that supports it, and for
 * latest requests that source must have a published date within the
 * recency window. Uncited or stale-cited table rows/bullets are
 * filtered out; failing prose is labelled, never presented as verified.
 */
export function enforceHybridCitationPolicy(text, { message = '', sources = [], now = Date.now(), entities = [] } = {}) {
    const body = String(text || '');
    // Resolved subjects are the relevance anchor: acronym-namesake
    // sources cannot support (or extractively become) the answer.
    const list = (Array.isArray(sources) ? sources : []).filter(s => s && (s.id ?? s.sourceId) != null)
        .filter(s => !namedSubjectEntities(entities).length || sourceMentionsSubject(s, entities, message));
    const recent = wantsRecentSearchNews(message);
    const hasTableRows = /^\s*\|.*\|\s*$/m.test(body);
    if ((!body.trim() || !list.length) && !wantsModelReleaseTable(message)) {
        return { text: body, ok: true, removed: 0, labelled: false, reasons: [] };
    }
    const yearScope = recent ? explicitYearScope(message, now) : null;
    const cutoff = recent ? recentWindowCutoff(message, list.map(s => searchPublicationTime(s, now)), now) : null;
    const freshIds = recent
        ? list.filter(s => { const t = searchPublicationTime(s); return t && t <= now
            && (yearScope ? new Date(t).getUTCFullYear() === yearScope && (!cutoff || t >= cutoff) : !cutoff || t >= cutoff); })
            .map(s => Number(s.id ?? s.sourceId))
        : null;
    if (wantsModelReleaseTable(message)) {
        const modelTable = buildModelReleaseTable(body, list, {
            freshIds, yearScope, cutoff, now
        });
        const trimmedBody = body.trim();
        const isDraftRefusal = /^(?:I could not verify|No qualifying search results|I cannot verify|Based on the (?:provided |retrieved |available )?sources?(?:\s*\[\d+(?:,\s*\d+)*\])?,?\s+(?:there is no|no (?:information|evidence|data)))/i.test(trimmedBody)
            || (!/\|.+\|/.test(trimmedBody) && /\b(?:no (?:verifiable|qualifying) (?:information|sources|evidence)|could not find any (?:information|sources|evidence))\b/i.test(trimmedBody));
        const hasGroundedDraft = list.length > 0 && /\[\d+\]/.test(trimmedBody) && !isDraftRefusal;
        if (modelTable.count > 0) {
            return { text: modelTable.text, ok: true, removed: 0, labelled: false, reasons: [] };
        }
        if (hasGroundedDraft) {
            const note = '\n\n*Exact release dates are shown only where explicitly stated by a cited source.*';
            return { text: /exact release dates are shown only/i.test(body) ? body : `${body.trim()}${note}`, ok: true, removed: 0, labelled: false, reasons: [] };
        }
        return {
            text: modelTable.text, ok: false, removed: 0, labelled: true,
            reasons: [{ type: 'missing_model_release_evidence' }]
        };
    }
    const facts = list.map(s => ({
        sourceId: Number(s.id ?? s.sourceId),
        value: `${s.title || ''} ${s.extract || s.fullArticleText || s.snippet || s.description || s.text || ''}`,
        quote: ''
    }));
    const validate = candidate => validateClaimBindings(candidate, facts, message, {
        sources: list, requireCitations: recent || hasTableRows, freshSourceIds: freshIds
    });
    const initial = validate(body);
    if (initial.ok) return { text: body, ok: true, removed: 0, labelled: false, reasons: [] };

    // Filter failing table rows / bullets; keep everything else.
    const lines = body.split('\n');
    let removed = 0;
    let sawTableHeader = false;
    const kept = lines.filter(line => {
        const trimmed = line.trim();
        const isTableRow = /^\|.*\|$/.test(trimmed);
        const isSeparator = /^\|?[\s:|-]+\|?$/.test(trimmed) && trimmed.includes('-');
        if (isSeparator) { sawTableHeader = true; return true; }
        if (isTableRow && !sawTableHeader) return true; // header labels
        if (isTableRow || /^(?:[-*•+]|\d+[.)])\s+/.test(trimmed)) {
            // A lone row would be read as a table header; give it one.
            const candidate = isTableRow ? `| Claim |\n|---|\n${line}` : line;
            if (!validate(candidate).ok) { removed += 1; return false; }
        }
        return true;
    });
    if (removed > 0) {
        const filtered = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
        const separatorIndex = kept.findIndex(line => /^\|?[\s:|-]+\|?$/.test(line.trim()) && line.includes('-'));
        const dataRowsLeft = separatorIndex >= 0
            ? kept.slice(separatorIndex + 1).some(line => /^\s*\|.*\|\s*$/.test(line))
            : kept.some(line => /^\s*\|.*\|\s*$/.test(line));
        if (filtered && validate(filtered).ok && (!hasTableRows || dataRowsLeft)) {
            return {
                text: `${filtered}\n\n*${removed} row${removed === 1 ? '' : 's'} without a fresh supporting citation ${removed === 1 ? 'was' : 'were'} omitted.*`,
                ok: false, removed, labelled: true, reasons: initial.reasons
            };
        }
        if (filtered && !hasTableRows && validate(filtered).ok) {
            return { text: filtered, ok: false, removed, labelled: true, reasons: initial.reasons };
        }
    }
    // Decider: drop the specific unsupported sentences, keep verified
    // ones. Never ship a blanket unverified disclaimer over the answer.
    const keptSentences = [];
    let dropped = removed;
    for (const line of kept) {
        const trimmed = line.trim();
        if (!trimmed || /^#{1,6}\s/.test(trimmed) || /^\|/.test(trimmed)) { keptSentences.push(line); continue; }
        const sentences = trimmed.match(/[^.!?]+(?:[.!?]+|$)/g) || [trimmed];
        const passing = sentences.map(x => x.trim()).filter(x => x && validate(x).ok);
        dropped += sentences.filter(x => x.trim()).length - passing.length;
        if (passing.length) keptSentences.push(passing.join(' '));
    }
    const decided = keptSentences.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    const questionTokens = new Set(String(message).toLowerCase().split(/[^\p{L}\d]+/u).filter(Boolean));
    const tokens = [...new Set(initial.reasons.map(r => r.token).filter(Boolean)
        .filter(token => !questionTokens.has(String(token).toLowerCase())))].slice(0, 4);
    const decidedContent = decided.replace(/^#{1,6}.*$/gm, '').replace(/^\|.*\|$/gm, '');
    const decidedDataRows = decided.split('\n').filter(line => /^\s*\|.*\|\s*$/.test(line)).length > 2;
    if (decided && validate(decided).ok && /[\p{L}\d]/u.test(decidedContent) && (!hasTableRows || decidedDataRows)) {
        return {
            text: `${decided}\n\n*${dropped} claim${dropped === 1 ? '' : 's'} the sources did not support ${dropped === 1 ? 'was' : 'were'} omitted.*`,
            ok: false, removed: dropped, labelled: true, reasons: initial.reasons
        };
    }
    // Nothing in the draft survived: fall back to extractive,
    // source-backed lines rather than a bare refusal when qualifying
    // sources exist. Each line must pass the same validation.
    const cleanExtractive = value => sanitizeSourceText(String(value || '')
        .replace(/\|[^\n]*\|/g, ' ')
        .replace(/\|/g, ' ')
        .replace(/\[[^\]]+\]\([^)]+\)/g, ' ')
        .replace(/[#*_`>]/g, ''));
    const firstSentence = value => {
        const clean = cleanExtractive(value);
        const sentence = clean.match(/^.{40,220}?[.!?](?=\s|$)/)?.[0] || clean.slice(0, 200).replace(/\s+\S*$/, '');
        return sentence.trim();
    };
    const extractiveRows = list
        .filter(s => !freshIds || freshIds.includes(Number(s.id ?? s.sourceId)))
        .map(s => {
            const id = Number(s.id ?? s.sourceId);
            const title = cleanExtractive(s.title).slice(0, 140);
            const detail = firstSentence(s.snippet || s.description || '');
            const date = cleanExtractive(s.dateLabel || s.date || '').slice(0, 40);
            return { id, title, detail, date };
        })
        .filter(row => row.title && !hasRawMarkup(`${row.title} ${row.detail}`) && validate(`- **${row.title}** ${row.detail} [${row.id}]`).ok)
        .slice(0, 6);
    if (extractiveRows.length) {
        const wantsTable = /\b(?:table|tabular|columns?)\b/iu.test(message) || hasTableRows;
        const body = wantsTable
            ? ['| Source | Date | What the source reports |', '|---|---|---|',
                ...extractiveRows.map(row => `| ${row.title} [${row.id}] | ${row.date || 'Not stated'} | ${row.detail || row.title} |`)].join('\n')
            : isSubjectNews(message, entities)
                ? extractiveRows.map(row => `${row.detail || row.title} [${row.id}]`).join(' ')
                : extractiveRows.map(row => `- **${row.title}**${row.detail ? ` ${row.detail}` : ''} [${row.id}]`).join('\n');
        return {
            text: `I could not verify a clean answer table from the draft, so here is what the qualifying sources themselves report:\n\n${body}`,
            ok: false, removed: dropped, labelled: true, reasons: initial.reasons
        };
    }
    return {
        text: tokens.length
            ? `I couldn't verify ${tokens.join(', ')} from the sources I found, so I won't state it as fact.`
            : "I couldn't verify that from the sources I found, so I won't state it as fact.",
        ok: false, removed: dropped, labelled: true, reasons: initial.reasons
    };
}
