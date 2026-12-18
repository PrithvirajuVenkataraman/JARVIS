import { scanDlp } from '../../app/dlp-engine.js';

export function redactModelText(value) {
    const result = scanDlp(typeof value === 'string' ? value : '', { maskPii: true, redactCredentials: true });
    return result.decision === 'BLOCK' ? '' : result.sanitizedText;
}

export function sanitizeModelHistory(history, limit = 200) {
    return (Array.isArray(history) ? history : []).slice(-limit).filter(Boolean).flatMap(turn => {
        const makeTurn = (role, value) => ({ role, text: redactModelText(value).slice(0, 6000),
            ...(turn.entityKind === 'person' ? { entityKind: 'person' } : {}) });
        if (turn.role || turn.content || turn.text) {
            const role = turn.role === 'assistant' || (!turn.role && (turn.ai || turn.assistant) && !turn.user) ? 'assistant' : 'user';
            return [makeTurn(role, turn.content || turn.text || turn.user || turn.ai || turn.assistant)];
        }
        return [makeTurn('user', turn.user), makeTurn('assistant', turn.ai || turn.assistant)];
    }).filter(turn => turn.text).slice(-limit);
}
