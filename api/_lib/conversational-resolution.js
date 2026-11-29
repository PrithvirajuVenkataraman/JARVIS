import { randomUUID } from 'node:crypto';
import { normalizeClarification } from '../../app/conversational-clarification.js';
import { scanDlp } from '../../app/dlp-engine.js';
import { getDomainTrustDelta, isScraperOrContentFarm } from './domain-trust-registry.js';
import { computeEvidenceGroundingScore } from './entity-verifier.js';
import { searchDuckDuckGoHtml } from './free-live/providers.js';
import { inspectInputSafety } from './safety-guard.js';

const terms = text => (String(text || '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || []);
const includesLabel = (text, label) => {
    const labelTerms = terms(label);
    const contentTerms = new Set(terms(text));
    return labelTerms.length > 0 && labelTerms.every(term => contentTerms.has(term));
};

export async function buildClarification({ route, original, pending, history = [], webAllowed, signal, retainAttachments }, lookup = searchDuckDuckGoHtml) {
    const labels = (route?.clarificationOptions || []).filter(label =>
        inspectInputSafety(label, { channel: 'chat' }).safe && scanDlp(label).decision === 'ALLOW');
    const supplied = history.filter(item => item.role === 'user').map(item => item.text || item.content || '');
    const supportingText = [original, ...supplied];
    const signalForLookup = AbortSignal.any([AbortSignal.timeout(1600), ...(signal ? [signal] : [])]);
    const candidates = labels.length ? (await Promise.all(labels.map(async (label, index) => {
        const id = `option-${index + 1}`;
        if (supportingText.some(text => includesLabel(text, label))) return { id, label, score: 2 };
        if (!webAllowed) return null;
        try {
            const results = await lookup(label, { limit: 4, timeoutMs: 1400, signal: signalForLookup });
            const matches = results.filter(item => !isScraperOrContentFarm(item.domain, item.url) && includesLabel(item.title, label))
                .map(item => ({ item, score: getDomainTrustDelta(item.domain, item.url) + computeEvidenceGroundingScore(label, [{ text: item.title }]).score }))
                .sort((a, b) => b.score - a.score);
            const match = matches[0];
            if (!match) return null;
            const title = match.item.title.trim();
            const detail = terms(title).join(' ') !== terms(label).join(' ') && scanDlp(title).decision === 'ALLOW' ? title : '';
            return { id, label, detail, score: match.score };
        } catch { return null; }
    }))).filter(Boolean).sort((a, b) => b.score - a.score) : pending?.candidates || [];
    return normalizeClarification({
        id: randomUUID(), original: pending?.original || original, intent: pending?.intent || route?.intent,
        question: route?.clarification || 'What detail would identify the subject you mean?', candidates,
        retainAttachments: pending?.retainAttachments || retainAttachments, createdAt: Date.now()
    });
}

export function interpretClarification(pending, route, explicitChoice) {
    if (!pending) return null;
    const choice = pending.candidates.find(item => item.id === explicitChoice);
    if (choice) return { action: 'select', candidate: choice };
    if (explicitChoice === 'none') return { action: 'reject' };
    if (route?.source !== 'llm_router' || !route.interpretation) return { action: 'refine' };
    if (route.interpretation.action === 'select') {
        const candidate = pending.candidates.find(item => item.id === route.interpretation.candidateId);
        return candidate ? { action: 'select', candidate } : { action: 'refine' };
    }
    return { action: route.interpretation.action };
}

export function reconstructClarification(pending, result, confirmation, routingQuery) {
    return `${pending.original}\n\nThe user supplied a clarification for the original request. Finish the original task and honor its constraints. Clarification data: ${JSON.stringify({
        selected: result.candidate?.label || undefined,
        confirmation: result.candidate ? undefined : confirmation,
        interpretedSubject: result.candidate ? undefined : routingQuery
    })}`;
}
