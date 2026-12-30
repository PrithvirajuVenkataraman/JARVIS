import { chunkText, selectDocumentText } from './text-chunks.js';
import { hasCredentials } from './text-safety.js';
import { cacheOperation, saveSource } from './context-source-cache.js';
function checkCredentials(text) { return !hasCredentials(text); }
self.onmessage = async ({ data }) => {
    const { id, operation, payload } = data;
    try {
        let result;
        if (operation === 'check') result = checkCredentials(payload.text);
        else if (operation === 'document') {
            const text = await payload.file.text();
            if (!checkCredentials(text)) throw Object.assign(new Error('This document contains credentials. Remove them before sending.'), { code: 'document_credentials' });
            const source = { id: payload.sessionId + ':' + payload.id, sessionId: payload.sessionId, name: payload.name, text, updatedAt: Date.now() };
            let saved = true; try { await saveSource(source); } catch { saved = false; }
            const selected = selectDocumentText(text, payload.query);
            result = { text: selected.text, partial: selected.partial, coverage: selected.coverage, saved };
        } else if (operation === 'sources') {
            const rows = await cacheOperation('sources', 'getAll', IDBKeyRange.bound(payload.sessionId + ':', payload.sessionId + ':\uffff')) || [];
            result = rows.filter(row => row.sessionId === payload.sessionId).map(row => ({ ...row, text: selectDocumentText(row.text, payload.query, 12000).text }));
        } else if (operation === 'chunks') result = chunkText(payload.text);
        else throw new Error('Unknown context operation');
        self.postMessage({ id, result });
    } catch (error) { self.postMessage({ id, error: String(error.message || 'Context unavailable'), code: error.code }); }
};
