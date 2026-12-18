import { randomUUID } from 'node:crypto';
import { normalizeClarification } from '../../app/conversational-clarification.js';
import { scanDlp } from '../../app/dlp-engine.js';
import { getDomainTrustDelta, isScraperOrContentFarm } from './domain-trust-registry.js';
import { computeEvidenceGroundingScore } from './entity-verifier.js';
import { searchDuckDuckGoHtml } from './free-live/providers.js';
import { isPublicWebUrl } from './public-web-url.js';
import { inspectInputSafety, isBlockedSafetyDomain } from './safety-guard.js';
import { isUsefulClarification } from '../../app/reply-style.js';

const normalizedPhrase = text => (String(text || '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || []).join(' ');
const containsPhrase = (text, phrase) => Boolean(phrase) && ` ${text} `.includes(` ${phrase} `);

export async function buildClarification({ route, original, pending, history = [], webAllowed, signal, retainAttachments }, lookup = searchDuckDuckGoHtml) {
    const proposed = route?.clarificationOptions || [];
    const labels = proposed.filter(label =>
        inspectInputSafety(label, { channel: 'chat' }).safe && scanDlp(label).decision === 'ALLOW');
    const supplied = history.filter(item => item.role === 'user').map(item => item.text || item.content || '');
    const supportingText = [original, pending?.original, ...supplied].map(normalizedPhrase);
    const contextualQuery = pending?.original ? `${pending.original.slice(0, 3000)}\n${original.slice(0, 1000)}` : original.slice(0, 4000);
    const signalForLookup = AbortSignal.any([AbortSignal.timeout(1600), ...(signal ? [signal] : [])]);
    const candidates = labels.length ? (await Promise.all(labels.map(async (label, index) => {
        const id = `option-${index + 1}`;
        const phrase = normalizedPhrase(label);
        if (!phrase) return null;
        if (supportingText.some(text => containsPhrase(text, phrase))) return { id, label, evidenceOrder: 0, score: 0 };
        if (!webAllowed) return null;
        try {
            const results = await lookup(label, { limit: 4, timeoutMs: 1400, signal: signalForLookup });
            const matches = [];
            for (const item of results) {
                if (!containsPhrase(normalizedPhrase(item.title), phrase) || !isPublicWebUrl(item.url) || isBlockedSafetyDomain(item.url)) continue;
                const domain = new URL(item.url).hostname;
                if (isScraperOrContentFarm(domain, item.url)) continue;
                const similarity = computeEvidenceGroundingScore(contextualQuery, [{ text: item.title }]).score;
                matches.push({ item, score: getDomainTrustDelta(domain, item.url) + similarity });
            }
            matches.sort((a, b) => b.score - a.score);
            const match = matches[0];
            if (!match) return null;
            const title = match.item.title.trim();
            const detail = normalizedPhrase(title) !== phrase && scanDlp(title).decision === 'ALLOW' ? title : '';
            return { id, label, detail, evidenceOrder: 1, score: match.score };
        } catch { return null; }
    }))).filter(Boolean).sort((a, b) => a.evidenceOrder - b.evidenceOrder || b.score - a.score) : pending?.candidates || [];
    const proposedQuestion = scanDlp(route?.clarification || '', { redactCredentials: true }).sanitizedText;
    const unverifiedMention = proposed.some(label => containsPhrase(normalizedPhrase(proposedQuestion), normalizedPhrase(label)) &&
        !candidates.some(candidate => candidate.label === label));
    const needsSafeQuestion = unverifiedMention || (proposed.length > 0 && candidates.length === 0);
    const fallbackQuestion = candidates.length ? 'Which option matches what you mean?' : 'What detail would identify the subject you mean?';
    return normalizeClarification({
        id: randomUUID(), original: pending?.original || original, intent: pending?.intent || route?.intent,
        question: needsSafeQuestion || !isUsefulClarification(proposedQuestion, original) ? fallbackQuestion : proposedQuestion, candidates,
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
