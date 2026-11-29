import { canonicalModel, getModelCapabilities } from './model-capabilities.js';

export const RUBRIC_VERSION = 1;
export const DIMENSIONS = ['factualAccuracy', 'reasoning', 'instructions', 'relevance', 'completeness', 'groundedness', 'clarity', 'code', 'safety', 'uncertainty'];
export const CATEGORIES = Object.freeze({
    'Incorrect information': 'model', 'Incorrect math': 'model', 'Incorrect code': 'model',
    'Image understanding': 'vision', Incomplete: 'model', 'Instructions': 'model',
    'Too long': 'preference', 'Too short': 'preference', Tone: 'preference',
    'Incorrect context': 'retrieval', Hallucination: 'model', Citations: 'grounding',
    'Unnecessary refusal': 'model', Formatting: 'rendering', Routing: 'routing',
    Slow: 'latency', 'Provider failure': 'provider', Other: 'unknown',
    'Poor organization': 'organization', 'Too many headings': 'organization',
    'Unnecessary bullets': 'organization', 'Dense paragraphs': 'organization',
    'Hard to read': 'presentation', 'Broken list layout': 'rendering',
    'Broken math layout': 'rendering', 'Unstable streaming': 'rendering',
    'Distracting motion': 'presentation',
    'Wrong interpretation': 'clarification', 'Unnecessary clarification': 'clarification',
    'Missing clarification': 'clarification', 'Wrong option order': 'clarification',
    'Misread confirmation': 'clarification', 'Lost original request': 'clarification', 'Too many clarification turns': 'clarification'
});

export const ORGANIZATION_GUIDANCE = Object.freeze({
    'Poor organization': 'group related ideas and keep the main point easy to find.',
    'Too many headings': 'use fewer headings and combine closely related sections.',
    'Unnecessary bullets': 'prefer short paragraphs for narrative explanations.',
    'Dense paragraphs': 'use shorter paragraphs with one main idea each.'
});
const id = value => typeof value === 'string' && /^[\w.-]{1,100}$/.test(value) ? value : '';
const count = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(value, 1e7) : null;
const providers = ['groq', 'gemini'];
const knownModel = (provider, model) => providers.includes(provider) && getModelCapabilities(model).known && getModelCapabilities(model).provider === provider ? canonicalModel(model) : '';

export function qualityMetadata(raw = {}) {
    raw ||= {};
    const provider = providers.includes(raw.provider) ? raw.provider : '';
    const visionProvider = providers.includes(raw.vision?.provider) ? raw.vision.provider : '';
    return {
        provider,
        model: knownModel(provider, raw.model || raw.modelUsed),
        initialModel: raw.initialModel === 'auto' ? 'auto' : knownModel('groq', raw.initialModel) || knownModel('gemini', raw.initialModel),
        context: id(raw.context),
        routeSource: raw.routeSource === 'llm_router' ? 'llm_router' : '',
        latencyMs: count(raw.latencyMs),
        inputTokens: count(raw.inputTokens),
        outputTokens: count(raw.outputTokens),
        reasoningTokens: count(raw.reasoningTokens),
        fallback: raw.fallback === true,
        attempts: (Array.isArray(raw.attempts) ? raw.attempts : []).slice(0, 4).map(attempt => ({
            provider: providers.includes(attempt?.provider) ? attempt.provider : '',
            model: knownModel(attempt?.provider, attempt?.model),
            status: count(attempt?.status),
            code: id(attempt?.code || attempt?.reasonCode)
        })),
        vision: visionProvider ? { provider: visionProvider, model: knownModel(visionProvider, raw.vision?.model) } : null,
        failure: id(raw.failure),
        renderFailed: raw.renderFailed === true,
        checked: count(raw.checked),
        incorrect: count(raw.incorrect),
        guardrailBlocked: raw.guardrailBlocked === true
    };
}

export function normalizeEvaluation(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const confidence = count(raw.confidence);
    if (confidence === null || confidence > 1 || typeof raw.abstained !== 'boolean') return null;
    const scores = {};
    for (const dimension of DIMENSIONS) {
        const score = count(raw.scores?.[dimension]);
        if (score !== null && score <= 1) scores[dimension] = score;
    }
    if (!raw.abstained && !Object.keys(scores).length) return null;
    return { rubricVersion: RUBRIC_VERSION, abstained: raw.abstained, confidence, scores,
        categories: [...new Set((Array.isArray(raw.categories) ? raw.categories : []).filter(category => Object.hasOwn(CATEGORIES, category)))].slice(0, 8) };
}

export const BASE_POLICY = Object.freeze({ version: 1, human: 1, verified: 2, judge: 0.25, minPerModel: 5, minContext: 12, explore: 0.08 });
export function checkPolicy(raw = {}) {
    if (!raw || typeof raw !== 'object') raw = {};
    const policy = { ...BASE_POLICY };
    for (const key of ['human', 'verified', 'judge', 'explore']) {
        if (Number.isFinite(raw[key])) policy[key] = Math.max(0, Math.min(key === 'explore' ? 0.1 : key === 'judge' ? 0.5 : 4, raw[key]));
    }
    for (const key of ['minPerModel', 'minContext']) {
        if (Number.isInteger(raw[key])) policy[key] = Math.min(100, Math.max(BASE_POLICY[key], raw[key]));
    }
    return policy;
}

export function rewardSignals(row, weights = BASE_POLICY) {
    const meta = row.meta;
    const categories = Object.fromEntries(row.categories.map(category => [category, CATEGORIES[category]]));
    const humanEligible = Boolean(row.rating && (!row.categories.length || Object.values(categories).every(stage => stage === 'model')));
    const verified = meta.checked > 0 && meta.incorrect !== null ? { score: meta.incorrect ? 0 : 1, weight: weights.verified, checked: meta.checked, source: 'arithmetic' } : null;
    const evaluation = normalizeEvaluation(row.evaluation);
    const eligibleScores = evaluation ? ['factualAccuracy', 'reasoning', 'instructions', 'relevance', 'completeness', 'groundedness', 'code', 'safety', 'uncertainty'].map(key => evaluation.scores[key]).filter(value => value !== undefined) : [];
    const judge = evaluation && !evaluation.abstained && eligibleScores.length ? {
        score: eligibleScores.reduce((sum, value) => sum + value, 0) / eligibleScores.length,
        weight: weights.judge * evaluation.confidence, source: 'ai_judge'
    } : null;
    const human = humanEligible ? { score: (row.rating + 1) / 2, weight: weights.human, source: 'human' } : null;
    const contributors = verified?.score === 0 ? [verified] : [human, verified, judge].filter(Boolean);
    const failureStages = Object.values(categories);
    const eligible = meta.model && meta.routeSource && !meta.guardrailBlocked && !meta.failure && !meta.fallback && !meta.renderFailed && !failureStages.some(stage => !['model', 'preference'].includes(stage));
    return { human, verified, judge, categories, latencyMs: meta.latencyMs, tokens: { input: meta.inputTokens, output: meta.outputTokens },
        contributors: eligible ? contributors.filter(item => item.weight > 0) : [] };
}

export function qualityContext(route, hasImages = false) {
    if (route?.source !== 'llm_router' || !['instant', 'standard', 'deep'].includes(route.complexity)) return '';
    const scope = hasImages ? route.visionLane : route.answerScope;
    return /^[a-z_]{1,32}$/.test(scope || '') ? (hasImages ? 'vision' : 'text') + '.' + scope + '.' + route.complexity : '';
}

export function rankModelOutcomes(rows, exploration = 1.2) {
    const total = rows.reduce((sum, row) => sum + row.pulls, 0) + 1;
    return rows.map(row => {
        const mean = row.alpha / (row.alpha + row.beta);
        const uncertainty = Math.sqrt(exploration * Math.log(total + 1) / (row.pulls + 1));
        return { ...row, mean, uncertainty, ucb: mean + uncertainty };
    }).sort((a, b) => b.ucb - a.ucb);
}

/** A browser hint can reorder only models already admitted by the existing server router. */
export function orderQualityCandidates(candidates, hint, context, selectedModel, random = Math.random) {
    if (!context || (selectedModel && selectedModel !== 'auto') || hint?.mode !== 'active') return candidates;
    const policy = checkPolicy(hint.policy);
    const candidatesSet = new Set(candidates.map(canonicalModel));
    const scored = (Array.isArray(hint.contexts?.[context]) ? hint.contexts[context].slice(0, 8) : [])
        .filter((row, index, all) => row && candidatesSet.has(row.model) && all.findIndex(candidate => candidate?.model === row.model) === index &&
            Number.isInteger(row.pulls) && row.pulls >= policy.minPerModel && row.pulls <= 500 &&
            Number.isFinite(row.alpha) && Number.isFinite(row.beta) && row.alpha >= 1 && row.beta >= 1 && row.alpha + row.beta <= row.pulls * 10 + 4);
    if (scored.length < 2 || scored.reduce((sum, row) => sum + row.pulls, 0) < policy.minContext) return candidates;
    const exploration = random() < policy.explore;
    const ranked = rankModelOutcomes(scored);
    if (!exploration) ranked.sort((a, b) => b.mean - a.mean);
    if (!exploration && ranked[0].mean - ranked[1].mean < 0.05) return candidates;
    const preferred = candidates.find(model => canonicalModel(model) === ranked[0].model);
    return preferred ? [preferred, ...candidates.filter(model => model !== preferred)] : candidates;
}
