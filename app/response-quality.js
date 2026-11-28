import { workspaceDb } from './workspace-durability.js';
import { scanDlp } from './dlp-engine.js';
import { BASE_POLICY, CATEGORIES, ORGANIZATION_GUIDANCE, checkPolicy, qualityMetadata, rewardSignals, normalizeEvaluation, rankModelOutcomes } from './quality-policy.js';

const KEY = 'response-quality-v1';
const fresh = () => ({ version: 1, observations: [], examples: [], policy: { ...BASE_POLICY, mode: 'off' }, snapshots: [], rollbackCount: 0, consent: false, organizationEnabled: false });

function dataFrom(value) {
    try {
        const parsed = JSON.parse(value);
        return parsed?.version === 1 ? { ...fresh(), ...parsed } : fresh();
    } catch { return fresh(); }
}

/** Reuse workspace storage and serialize read/modify/write across browser tabs. */
export function createQualityStore(database = workspaceDb) {
    return {
        async read() { return dataFrom(await database.getKv(KEY)); },
        async change(change) {
            const db = await database.open();
            if (!db) throw new Error('Local quality storage is unavailable.');
            return new Promise((resolve, reject) => {
                const tx = db.transaction(database.kvStore, 'readwrite');
                const records = tx.objectStore(database.kvStore);
                const request = records.get(KEY);
                let result;
                tx.oncomplete = () => resolve(result);
                tx.onabort = () => reject(new Error('Local quality changes could not be saved.'));
                request.onsuccess = () => {
                    try {
                        const state = dataFrom(request.result?.value);
                        result = change(state);
                        records.put({ key: KEY, value: JSON.stringify(state), updatedAt: Date.now() });
                    } catch (error) { reject(error); tx.abort(); }
                };
            });
        }
    };
}

export const qualityStore = createQualityStore();

function selectedObservation(rows, identity) {
    return rows.find(row => row.conversationId === identity.conversationId && row.messageId === identity.messageId);
}
function validateIdentity(identity) {
    for (const key of ['conversationId', 'messageId', 'turnId']) {
        if (typeof identity[key] !== 'string' || !/^[\w.-]{1,100}$/.test(identity[key])) throw new Error('This answer has no persistent feedback identity.');
    }
    return { conversationId: identity.conversationId, messageId: identity.messageId, turnId: identity.turnId };
}

export function redactQualityText(value, limit = 8000) {
    const input = typeof value === 'string' ? value : '';
    if (input.length > limit || /<\/?(?:think|analysis|system)>|\b(?:BEGIN PRIVATE KEY|system prompt:)/i.test(input)) return '';
    const result = scanDlp(input, { maskPii: true });
    return result.decision === 'BLOCK' ? '' : result.sanitizedText;
}

export function recordObservation(store, identity, metadata, update = {}) {
    identity = validateIdentity(identity);
    const evaluation = Object.hasOwn(update, 'evaluation') ? normalizeEvaluation(update.evaluation) : undefined;
    const comment = Object.hasOwn(update, 'comment') ? redactQualityText(update.comment, 500) : undefined;
    if (comment === '' && update.comment?.trim()) throw new Error('Remove sensitive information from the comment.');
    return store.change(state => {
        let row = selectedObservation(state.observations, identity);
        if (!row) {
            row = { ...identity, id: crypto.randomUUID(), at: Date.now(), rating: 0, categories: [], meta: qualityMetadata(metadata) };
            state.observations.push(row);
        }
        // The responding model belongs to the recorded answer, including after reload or regeneration.
        if ([-1, 0, 1].includes(update.rating)) {
            row.rating = update.rating;
            if (update.rating !== -1) { row.categories = []; delete row.comment; }
        }
        if (Array.isArray(update.categories)) row.categories = [...new Set(update.categories.filter(category => Object.hasOwn(CATEGORIES, category)))].slice(0, 8);
        if (comment !== undefined) { if (comment) row.comment = comment; else delete row.comment; }
        if (evaluation) {
            row.evaluation = evaluation;
            const judge = qualityMetadata(update.judge);
            row.evaluationJudge = judge.model ? { provider: judge.provider, model: judge.model } : null;
        }
        if (update.regenerated === true) row.regenerated = true;
        row.updatedAt = Date.now();
        if (state.observations.length > 500) state.observations.splice(0, state.observations.length - 500);
        return row;
    });
}

export function removeFeedback(store, identity) {
    return store.change(state => {
        const row = selectedObservation(state.observations, identity);
        if (row) { row.rating = 0; row.categories = []; delete row.comment; }
        state.examples = state.examples.filter(example => example.feedbackId !== row?.id);
    });
}

export function removeConversationQuality(store, conversationId) {
    return store.change(state => {
        state.observations = state.observations.filter(row => row.conversationId !== conversationId);
        state.examples = state.examples.filter(row => row.conversationId !== conversationId);
    });
}

export function routingEvidence(state, now = Date.now()) {
    const contexts = Object.create(null);
    for (const row of state.observations) {
        const { contributors } = rewardSignals(row, state.policy);
        if (!contributors.length) continue;
        const models = contexts[row.meta.context] ||= new Map();
        const model = models.get(row.meta.model) || { model: row.meta.model, alpha: 1, beta: 1, pulls: 0 };
        const decay = Math.pow(0.5, Math.max(0, now - row.at) / (30 * 86400000));
        if (decay < 0.25) continue;
        model.pulls++;
        for (const signal of contributors) {
            model.alpha += signal.score * signal.weight * decay;
            model.beta += (1 - signal.score) * signal.weight * decay;
        }
        models.set(row.meta.model, model);
    }
    return Object.fromEntries(Object.entries(contexts).slice(0, 24).map(([context, models]) => [context, [...models.values()].sort((a, b) => b.pulls - a.pulls).slice(0, 8)]));
}

export function feedbackLengthPreferences(state, now = Date.now()) {
    const totals = new Map();
    for (const row of state.observations) {
        if (row.rating !== -1 || !row.meta.routeSource || !row.meta.context || row.meta.failure || row.meta.guardrailBlocked || now - row.at > 30 * 86400000) continue;
        if (row.categories.length !== 1 || !['Too long', 'Too short'].includes(row.categories[0])) continue;
        const counts = totals.get(row.meta.context) || { shorter: 0, fuller: 0 };
        counts[row.categories[0] === 'Too long' ? 'shorter' : 'fuller']++;
        totals.set(row.meta.context, counts);
    }
    return Object.fromEntries([...totals].filter(([, count]) => Math.abs(count.shorter - count.fuller) >= 3).slice(0, 24)
        .map(([context, count]) => [context, count.shorter > count.fuller ? 'shorter' : 'fuller']));
}

export function feedbackOrganizationPreferences(state, now = Date.now()) {
    const contexts = new Map();
    for (const row of state.observations) {
        const [category] = row.categories;
        const meta = row.meta;
        if (row.rating !== -1 || row.categories.length !== 1 || !Object.hasOwn(ORGANIZATION_GUIDANCE, category) ||
            !meta.routeSource || !meta.context || meta.failure || meta.guardrailBlocked || meta.renderFailed ||
            now - row.at > 30 * 86400000) continue;
        const votes = contexts.get(meta.context) || new Map();
        votes.set(category, (votes.get(category) || 0) + 1);
        contexts.set(meta.context, votes);
    }
    return Object.fromEntries([...contexts].flatMap(([context, votes]) => {
        const ranked = [...votes].sort((a, b) => b[1] - a[1]);
        const [[category, count], [, runnerUp = 0] = []] = ranked;
        return count - runnerUp >= 3 ? [[context, category]] : [];
    }).slice(0, 24));
}

export function reviewPolicy(state, candidate = state.policy) {
    const observations = [...state.observations].sort((a, b) => a.at - b.at);
    const split = Math.floor(observations.length * .75);
    const history = { ...state, observations: observations.slice(0, split) };
    const baseline = routingEvidence({ ...history, policy: BASE_POLICY });
    const proposed = routingEvidence({ ...history, policy: candidate });
    const heldOut = routingEvidence({ ...state, policy: BASE_POLICY, observations: observations.slice(split) });
    return Object.entries(proposed).flatMap(([context, models]) => {
        const candidateModel = rankModelOutcomes(models, 0)[0];
        const baselineModel = rankModelOutcomes(baseline[context] || [], 0)[0];
        if (!candidateModel || !baselineModel) return [];
        const observations = heldOut[context] || [];
        const candidateHoldout = observations.find(row => row.model === candidateModel.model);
        const baselineHoldout = observations.find(row => row.model === baselineModel.model);
        const scored = row => row ? { samples: row.pulls, mean: row.alpha / (row.alpha + row.beta) } : null;
        return [{ context, candidate: candidateModel.model, baseline: baselineModel.model, candidateHoldout: scored(candidateHoldout), baselineHoldout: scored(baselineHoldout) }];
    });
}

export function changePolicy(store, mode, weights) {
    if (!['off', 'shadow', 'active'].includes(mode)) throw new Error('Unknown routing mode.');
    return store.change(state => {
        const candidate = checkPolicy(weights || state.policy);
        if (mode === 'active') {
            if (state.policy.mode !== 'shadow') throw new Error('Review a shadow policy before activation.');
            const contexts = routingEvidence({ ...state, policy: candidate });
            if (!Object.values(contexts).some(models => models.filter(row => row.pulls >= candidate.minPerModel).length >= 2 && models.reduce((total, model) => total + model.pulls, 0) >= candidate.minContext)) {
                throw new Error('Collect more attributed outcomes across at least two models in the same task context.');
            }
            if (reviewPolicy(state, candidate).some(row => row.candidate !== row.baseline && row.candidateHoldout?.samples >= 2 && row.baselineHoldout?.samples >= 2 && row.candidateHoldout.mean < row.baselineHoldout.mean - .1)) {
                throw new Error('The candidate underperformed the baseline on held-out observations. Review the weights.');
            }
        }
        state.snapshots.push({ ...state.policy, savedAt: Date.now() });
        state.snapshots = state.snapshots.slice(-12);
        state.policy = { ...candidate, version: state.policy.version + 1, mode };
        return state.policy;
    });
}

export function rollbackPolicy(store) {
    return store.change(state => {
        const previous = state.snapshots.pop();
        if (!previous) throw new Error('There is no policy snapshot to restore.');
        state.policy = { ...previous, mode: previous.mode === 'active' ? 'shadow' : previous.mode, version: state.policy.version + 1 };
        state.rollbackCount++;
    });
}
export function clearQuality(store) {
    return store.change(state => Object.assign(state, fresh()));
}

async function fingerprint(text) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
}

export async function savePreferencePair(store, identity, pair) {
    identity = validateIdentity(identity);
    const prompt = redactQualityText(pair.prompt), preferred = redactQualityText(pair.preferred), rejected = redactQualityText(pair.rejected);
    if (!prompt || !preferred || !rejected || preferred.trim() === rejected.trim() || pair.explicitChoice !== true) throw new Error('Provide two distinct, safe responses and explicitly choose the preferred answer.');
    const promptHash = await fingerprint(prompt.trim().replace(/\s+/g, ' ').toLowerCase());
    const hash = await fingerprint(JSON.stringify([promptHash, ...[preferred.trim(), rejected.trim()].sort()]));
    return store.change(state => {
        if (!state.consent) throw new Error('Explicit dataset consent is needed.');
        const row = selectedObservation(state.observations, identity);
        if (!row?.rating) throw new Error('Rate the answer before saving a preference pair.');
        if (state.examples.some(example => example.hash === hash || example.promptHash === promptHash)) throw new Error('This prompt already has a dataset example.');
        if (state.examples.length >= 100) throw new Error('Export or delete existing dataset examples before adding another.');
        const partition = Number.parseInt(promptHash.slice(0, 4), 16) % 10;
        state.examples.push({ version: 1, id: crypto.randomUUID(), conversationId: identity.conversationId, feedbackId: row.id,
            hash, promptHash, split: partition === 0 ? 'test' : partition === 1 ? 'validation' : 'train',
            prompt, preferred, rejected, label: 'human_preference', rubricVersion: 1, meta: row.meta,
            evaluationOfOriginal: row.evaluation || null, at: Date.now() });
    });
}

export function exportDataset(state, format, split) {
    if (!state.consent) throw new Error('Explicit dataset consent is needed.');
    if (!['train', 'validation', 'test'].includes(split)) throw new Error('Choose a dataset split.');
    const rows = state.examples.filter(example => example.split === split).map(({ conversationId: _conversationId, feedbackId: _feedbackId, ...example }) => example);
    return format === 'jsonl' ? rows.map(row => JSON.stringify(row)).join('\n') : JSON.stringify({ version: 1, split, examples: rows }, null, 2);
}
