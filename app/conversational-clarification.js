const atom = (value, max) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';
const identifier = value => typeof value === 'string' && /^[\w-]{1,100}$/.test(value) ? value : '';

export function normalizeClarification(value) {
    const id = identifier(value?.id);
    const question = atom(value?.question, 280);
    const original = typeof value?.original === 'string' ? value.original.slice(0, 250000) : '';
    if (!id || !question || !original.trim()) return null;
    const candidates = [];
    for (const raw of Array.isArray(value.candidates) ? value.candidates.slice(0, 3) : []) {
        const key = identifier(raw?.id), label = atom(raw?.label, 100);
        if (key && key !== 'none' && label && !candidates.some(item => item.id === key || item.label === label)) {
            candidates.push({ id: key, label, detail: atom(raw.detail, 160) });
        }
    }
    return { id, question, original, intent: atom(value.intent, 80), candidates, createdAt: Number(value.createdAt) || 0,
        retainAttachments: value.retainAttachments === true };
}

export function clarificationFromHistory(messages) {
    const latest = Array.isArray(messages) ? messages.findLast(item => item.role === 'assistant') : null;
    return normalizeClarification(latest?.clarification);
}

export function clarificationMetadata(item) {
    const clarification = normalizeClarification(item?.clarification);
    const result = item?.clarificationResolution;
    const resolution = identifier(result?.id) && ['resolved', 'abandoned'].includes(result?.status) ? {
        id: result.id, status: result.status, candidateId: identifier(result.candidateId) || undefined, resolvedAt: Number(result.resolvedAt) || 0
    } : null;
    return { ...(clarification ? { clarification } : {}), ...(resolution ? { clarificationResolution: resolution } : {}) };
}

export function clarificationResponse(record) {
    const literal = value => value.replace(/[\\`*_{}\[\]()<>]/g, '\\$&');
    const options = record.candidates.map((option, index) => `${index + 1}. ${literal(option.label)}${option.detail ? ` (${literal(option.detail)})` : ''}`);
    return options.length ? `${record.question}\n\n${options.join('\n')}` : record.question;
}

export function clarificationCandidates(value) {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.slice(0, 3).map(item => atom(item?.label || item, 100)).filter(Boolean))];
}

export function renderClarificationActions(row, raw, onChoose) {
    const record = normalizeClarification(raw);
    if (!row || !record?.candidates.length) return;
    row.querySelector('.clarification-actions')?.remove();
    const group = document.createElement('div');
    group.className = 'clarification-actions';
    group.dataset.clarificationId = record.id;
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', 'Clarification options');
    for (const item of [...record.candidates, { id: 'none', label: 'Neither of these' }]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = item.label;
        if (item.detail) {
            const detail = document.createElement('span');
            detail.className = 'clarification-option-detail';
            detail.textContent = item.detail;
            button.append(detail);
        }
        button.addEventListener('click', () => onChoose(record.id, item));
        group.append(button);
    }
    row.querySelector('.assistant-message-text')?.after(group);
    const list = row.querySelector('.assistant-message-text ol');
    if (list?.children.length === record.candidates.length && [...list.children].every((item, i) => {
        const { label, detail } = record.candidates[i];
        return item.textContent.trim() === (detail ? `${label} (${detail})` : label);
    })) list.hidden = true;
}
