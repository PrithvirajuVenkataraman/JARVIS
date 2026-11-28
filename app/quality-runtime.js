import { qualityStore, recordObservation, removeFeedback, removeConversationQuality, routingEvidence, feedbackLengthPreferences, feedbackOrganizationPreferences, reviewPolicy, changePolicy, rollbackPolicy, clearQuality, savePreferencePair, exportDataset, redactQualityText } from './response-quality.js';
import { CATEGORIES, DIMENSIONS, normalizeEvaluation, rankModelOutcomes, rewardSignals } from './quality-policy.js';
import { verifyArithmeticClaims } from '../api/_lib/arithmetic.js';

export const MODE_KEY = 'jarvis_quality_routing_mode';
export const ORGANIZATION_KEY = 'jarvis_quality_organization_enabled';
let currentPolicy;
let preparedHint;

async function refreshHint() {
    const state = await qualityStore.read();
    currentPolicy = state.policy;
    const active = state.policy.mode === 'active';
    preparedHint = active ? { mode: 'active', policy: state.policy, contexts: routingEvidence(state), lengthPreferences: feedbackLengthPreferences(state) } : null;
    if (state.organizationEnabled) preparedHint = { ...preparedHint, organizationPreferences: feedbackOrganizationPreferences(state) };
    localStorage.setItem(MODE_KEY, state.policy.mode);
    localStorage.setItem(ORGANIZATION_KEY, String(state.organizationEnabled));
    window.dispatchEvent(new CustomEvent('jarvis:quality-policy', { detail: { hint } }));
}
export function hint() { return preparedHint; }
export async function load() { await refreshHint(); }
window.addEventListener('focus', () => { if (currentPolicy?.mode !== 'off' || preparedHint) void refreshHint().catch(() => {}); });
window.addEventListener('storage', event => { if (event.key === MODE_KEY || event.key === ORGANIZATION_KEY) void refreshHint().catch(() => {}); });

export function makeRecord(meta, row) {
    const prompt = meta.priorUserPrompt || '';
    const answer = meta.text || '';
    const checks = verifyArithmeticClaims(answer);
    return {
        identity: { conversationId: meta.conversationId, messageId: meta.qualityId, turnId: meta.turnId || meta.qualityId },
        metadata: { ...meta.quality, renderFailed: row?.dataset.renderFailed === 'true',
            checked: checks.checks.length,
            incorrect: checks.checks.filter(check => check.status === 'failed').length },
        prompt, answer
    };
}

export async function rate(record, update) {
    const row = await recordObservation(qualityStore, record.identity, record.metadata, update);
    if (currentPolicy?.mode === 'active' || preparedHint) await refreshHint();
    return row;
}
export async function remove(record) { await removeFeedback(qualityStore, record.identity); await refreshHint(); }
export async function savedRating(conversationId, messageId) {
    const state = await qualityStore.read();
    return state.observations.find(row => row.conversationId === conversationId && row.messageId === messageId)?.rating || 0;
}
export async function deleteConversation(id) { await removeConversationQuality(qualityStore, id); await refreshHint(); }
export async function reset() { await clearQuality(qualityStore); await refreshHint(); }

function node(tag, text = '') {
    const element = document.createElement(tag);
    element.textContent = text;
    return element;
}
function button(text, action) {
    const element = node('button', text);
    element.type = 'button';
    element.addEventListener('click', action);
    return element;
}
function dialog(title) {
    const element = node('dialog');
    element.className = 'quality-dialog';
    const id = 'quality-title-' + crypto.randomUUID();
    const heading = node('h2', title); heading.id = id;
    element.setAttribute('aria-labelledby', id);
    const prior = document.activeElement;
    element.append(heading, button('Close', () => element.close()));
    element.addEventListener('close', () => { element.remove(); if (prior?.isConnected) prior.focus(); }, { once: true });
    document.body.append(element);
    element.showModal();
    return element;
}
function download(name, body, mime = 'application/json') {
    const url = URL.createObjectURL(new Blob([body], { type: mime }));
    const anchor = node('a');
    anchor.href = url; anchor.download = name; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function openQualityDashboard() {
    const modal = dialog('Response quality');
    const content = node('div'), status = node('p'); status.setAttribute('role', 'status');
    modal.append(content, status);
    const run = fn => async () => {
        try { status.textContent = ''; await fn(); await refreshHint(); await render(); }
        catch (error) { status.textContent = error.message; }
    };
    const render = async () => {
        const state = await qualityStore.read();
        const rows = state.observations, up = rows.filter(row => row.rating > 0).length, down = rows.filter(row => row.rating < 0).length;
        const judged = rows.filter(row => row.evaluation && !row.evaluation.abstained);
        const math = rows.reduce((sum, row) => sum + (row.meta.checked || 0), 0);
        const wrong = rows.reduce((sum, row) => sum + (row.meta.incorrect || 0), 0);
        const stats = node('dl');
        const metric = (label, value) => stats.append(node('dt', label), node('dd', String(value)));
        const mean = values => values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : 'Unavailable';
        metric('Observed responses', rows.length);
        metric('Human ratings', up + ' helpful, ' + down + ' unhelpful');
        metric('Satisfaction among rated answers', up + down ? Math.round(100 * up / (up + down)) + '%' : 'Unavailable');
        metric('Deterministic arithmetic', math ? (math - wrong) + '/' + math + ' supported checks' : 'Unavailable');
        metric('AI evaluations', judged.length + ' scored, ' + rows.filter(row => row.evaluation?.abstained).length + ' abstained');
        metric('AI instruction following', mean(judged.map(row => row.evaluation.scores.instructions).filter(value => value !== undefined).map(value => value * 100)));
        metric('Mean recorded latency (ms)', mean(rows.map(row => row.meta.latencyMs).filter(value => value !== null)));
        metric('Provider-reported output tokens', rows.some(row => row.meta.outputTokens !== null) ? rows.reduce((total, row) => total + (row.meta.outputTokens || 0), 0) : 'Unavailable');
        metric('Fallbacks', rows.filter(row => row.meta.fallback).length + '/' + rows.filter(row => row.meta.provider).length);
        metric('Rendering failures in recorded answers', rows.filter(row => row.meta.renderFailed || row.categories.some(category => CATEGORIES[category] === 'rendering')).length + '/' + rows.length);
        metric('Organization feedback', rows.filter(row => row.categories.some(category => CATEGORIES[category] === 'organization')).length);
        metric('Readability and motion feedback', rows.filter(row => row.categories.some(category => CATEGORIES[category] === 'presentation')).length);
        metric('Policy', 'v' + state.policy.version + ' · ' + state.policy.mode);
        metric('Rollbacks', state.rollbackCount);
        const breakdown = node('ul');
        for (const [context, models] of Object.entries(routingEvidence(state))) {
            for (const model of rankModelOutcomes(models)) breakdown.append(node('li', context + ' · ' + model.model + ' · ' + model.pulls + ' outcomes · uncertainty ' + model.uncertainty.toFixed(2)));
        }
        const history = node('p', 'Saved policies: ' + (state.snapshots.map(policy => 'v' + policy.version + ' ' + policy.mode).join(', ') || 'None'));
        const shadow = node('ul');
        for (const comparison of reviewPolicy(state)) {
            const score = value => value ? Math.round(value.mean * 100) + '% (' + value.samples + ' samples)' : 'Unavailable';
            shadow.append(node('li', comparison.context + ' · candidate ' + comparison.candidate + ' ' + score(comparison.candidateHoldout) + ' · baseline ' + comparison.baseline + ' ' + score(comparison.baselineHoldout)));
        }
        const tuning = node('div'); tuning.className = 'quality-actions';
        const organization = node('input'); organization.type = 'checkbox'; organization.checked = state.organizationEnabled;
        organization.addEventListener('change', run(() => qualityStore.change(value => { value.organizationEnabled = organization.checked; })));
        const organizationLabel = node('label', 'Apply repeated organization preferences '); organizationLabel.append(organization);
        const weightInputs = {};
        for (const field of ['human', 'verified', 'judge', 'explore']) {
            const fieldLabel = node('label', field === 'explore' ? 'Exploration rate' : field + ' weight');
            const input = node('input'); input.type = 'number'; input.min = '0'; input.step = '.01'; input.value = String(state.policy[field]);
            fieldLabel.append(input); tuning.append(fieldLabel); weightInputs[field] = input;
        }
        tuning.append(button('Preview weights in shadow', run(() => changePolicy(qualityStore, 'shadow', Object.fromEntries(Object.entries(weightInputs).map(([key, input]) => [key, input.valueAsNumber]))))));
        const actions = node('div');
        actions.className = 'quality-actions';
        actions.append(button('Disable', run(() => changePolicy(qualityStore, 'off'))),
            button('Shadow', run(() => changePolicy(qualityStore, 'shadow'))),
            button('Activate reviewed policy', run(() => changePolicy(qualityStore, 'active'))),
            button('Roll back', run(() => rollbackPolicy(qualityStore))),
            button('Export metrics', run(() => download('jarvis-quality.json', JSON.stringify({
                version: state.version, policy: state.policy, rollbacks: state.rollbackCount,
                outcomes: rows.map(row => ({ meta: row.meta, rating: row.rating, signals: rewardSignals(row, state.policy) }))
            }, null, 2)))),
            button('Reset quality data', run(async () => { if (confirm('Delete local feedback, policy history and training examples?')) await reset(); })));
        const consent = node('input'); consent.type = 'checkbox'; consent.checked = state.consent;
        consent.addEventListener('change', run(() => qualityStore.change(value => {
            value.consent = consent.checked;
            if (!consent.checked) value.examples = [];
        })));
        const label = node('label', 'Allow explicitly chosen answers in a local training dataset '); label.append(consent);
        const split = node('select'); split.setAttribute('aria-label', 'Dataset split');
        for (const value of ['train', 'validation', 'test']) { const option = node('option', value); option.value = value; split.append(option); }
        const data = node('div', state.examples.length + ' examples ');
        data.className = 'quality-actions';
        data.append(label, split, button('Export JSON', run(() => download('jarvis-' + split.value + '.json', exportDataset(state, 'json', split.value)))),
            button('Export JSONL', run(() => download('jarvis-' + split.value + '.jsonl', exportDataset(state, 'jsonl', split.value), 'application/x-ndjson'))),
            button('Delete dataset', run(() => qualityStore.change(value => { value.examples = []; }))));
        content.replaceChildren(stats, organizationLabel, actions, history, node('h3', 'Model and task evidence'), breakdown, node('h3', 'Shadow review'),
            node('p', 'Held-out scores describe recorded outcomes. Missing samples are unavailable.'), shadow, tuning, node('h3', 'Training dataset'), data);
    };
    await render().catch(error => { status.textContent = error.message; });
}

export async function openAnswerQuality(record) {
    const modal = dialog('Evaluate answer');
    const status = node('p'); status.setAttribute('role', 'status');
    const label = node('label', 'Alternative or corrected answer');
    const alternative = node('textarea'); alternative.maxLength = 8000; alternative.rows = 5;
    label.append(alternative);
    const act = fn => async event => {
        const target = event.currentTarget; target.disabled = true;
        try { await fn(); } catch (error) { status.textContent = error.message; }
        finally { target.disabled = false; }
    };
    const savePair = preferredOriginal => () => savePreferencePair(qualityStore, record.identity, {
        prompt: record.prompt, preferred: preferredOriginal ? record.answer : alternative.value,
        rejected: preferredOriginal ? alternative.value : record.answer, explicitChoice: true
    }).then(() => { status.textContent = 'Preference pair saved on this device.'; });
    modal.append(button('Run arithmetic checks', () => {
        const result = verifyArithmeticClaims(record.answer);
        status.textContent = result.checks.length ? (record.metadata.checked - record.metadata.incorrect) + ' of ' + record.metadata.checked + ' supported arithmetic checks passed.' : 'No supported arithmetic equality found.';
        void rate(record, {}).catch(error => { status.textContent = error.message; });
    }), button('Run optional AI evaluation', act(async () => {
        if (!confirm('Send the visible question and answer to the configured evaluator?')) return;
        const prompt = redactQualityText(record.prompt), answer = redactQualityText(record.answer);
        if (!prompt || !answer) throw new Error('The visible answer cannot be shared safely or exceeds the evaluator limit.');
        const response = await fetch('/api/diagnostics?__route=quality-evaluation', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt, answer, provider: record.metadata.provider, consent: true }) });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error?.message || 'Evaluation unavailable.');
        const evaluation = normalizeEvaluation(result.evaluation);
        if (!evaluation) throw new Error('The evaluator returned an invalid result.');
        if (record.identity.messageId && record.identity.turnId) await rate(record, { evaluation, judge: result.judge });
        status.textContent = evaluation.abstained ? 'Evaluator abstained.' :
            DIMENSIONS.filter(key => key in evaluation.scores).map(key => key + ' ' + Math.round(evaluation.scores[key] * 100) + '%').join(' · ');
        if (result.evidence) status.append(node('span', ' · ' + result.evidence));
    })), label, button('Prefer original and save pair', act(savePair(true))), button('Prefer alternative and save pair', act(savePair(false))), status);
}
