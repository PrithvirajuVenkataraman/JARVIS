/**
 * Browser-local Personal Knowledge Vault.
 * Stores user-owned notes/snippets strictly in IndexedDB (jarvis_database_v1 kv_store)
 * with zero server upload. Exports/restores cleanly inside AES-256-GCM workspace backups.
 */
import { workspaceDb } from './workspace-durability.js';

export const VAULT_KV_KEY = 'personal_knowledge_vault_v1';
export const MAX_VAULT_NOTES = 200;
export const MAX_VAULT_TITLE_CHARS = 160;
export const MAX_VAULT_NOTE_CHARS = 50_000;
export const MAX_VAULT_TOTAL_CHARS = 2_000_000;

function makeNoteId() {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
        return `vault_${globalThis.crypto.randomUUID()}`;
    }
    return `vault_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function normalizeVaultNote(input = {}) {
    if (!input || typeof input !== 'object') return null;
    const content = String(input.content || '').trim().slice(0, MAX_VAULT_NOTE_CHARS);
    if (!content) return null;
    const rawTitle = String(input.title || '').trim();
    const title = (rawTitle || content.split(/\r?\n/)[0].slice(0, 64) || 'Untitled note').slice(0, MAX_VAULT_TITLE_CHARS);
    const tags = Array.isArray(input.tags)
        ? [...new Set(input.tags.map(t => String(t || '').trim().toLowerCase().slice(0, 32)).filter(Boolean))].slice(0, 10)
        : [];
    const updatedAt = Number.isFinite(Number(input.updatedAt)) && Number(input.updatedAt) > 0
        ? Math.floor(Number(input.updatedAt))
        : Date.now();
    const id = String(input.id || '').trim().slice(0, 120) || makeNoteId();
    return { id, title, content, tags, updatedAt };
}

export function enforceVaultBounds(notes = []) {
    const valid = (Array.isArray(notes) ? notes : []).map(normalizeVaultNote).filter(Boolean);
    valid.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const kept = [];
    let totalChars = 0;
    for (const note of valid) {
        if (kept.length >= MAX_VAULT_NOTES) break;
        const size = note.title.length + note.content.length;
        if (totalChars + size > MAX_VAULT_TOTAL_CHARS) continue;
        kept.push(note);
        totalChars += size;
    }
    return kept;
}

export function mergeVaultNotesLww(localNotes = [], incomingNotes = []) {
    const byId = new Map();
    for (const raw of [...(Array.isArray(localNotes) ? localNotes : []), ...(Array.isArray(incomingNotes) ? incomingNotes : [])]) {
        const note = normalizeVaultNote(raw);
        if (!note) continue;
        const prev = byId.get(note.id);
        if (!prev || note.updatedAt >= prev.updatedAt) {
            byId.set(note.id, note);
        }
    }
    return enforceVaultBounds(Array.from(byId.values()));
}

function tokenize(text = '') {
    return String(text || '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
        .split(/\s+/)
        .filter(tok => tok.length >= 2);
}

export function searchVaultNotes(notes = [], query = '', { limit = 5, maxChars = 4000 } = {}) {
    const terms = [...new Set(tokenize(query))];
    if (!terms.length) return [];
    const scored = [];
    for (const raw of (Array.isArray(notes) ? notes : [])) {
        const note = normalizeVaultNote(raw);
        if (!note) continue;
        const titleLower = note.title.toLowerCase();
        const tagsLower = note.tags.join(' ');
        const bodyLower = note.content.toLowerCase();
        let score = 0;
        for (const term of terms) {
            if (titleLower.includes(term)) score += 4;
            if (tagsLower.includes(term)) score += 3;
            if (bodyLower.includes(term)) {
                score += 1;
                const occ = bodyLower.split(term).length - 1;
                score += Math.min(3, occ * 0.4);
            }
        }
        if (score > 0) scored.push({ note, score });
    }
    scored.sort((a, b) => b.score - a.score || (b.note.updatedAt - a.note.updatedAt));
    const results = [];
    let used = 0;
    for (const { note, score } of scored.slice(0, Math.max(1, limit))) {
        const remain = maxChars - used;
        if (remain <= 80) break;
        const snippet = note.content.length > remain ? `${note.content.slice(0, remain - 3)}...` : note.content;
        results.push({ id: note.id, title: note.title, tags: note.tags, snippet, score: Math.round(score * 100) / 100 });
        used += snippet.length;
    }
    return results;
}

export function formatVaultContext(matches = []) {
    const list = Array.isArray(matches) ? matches.filter(m => m && m.snippet) : [];
    if (!list.length) return '';
    return [
        'LOCAL PERSONAL VAULT NOTES (user-owned, on-device):',
        ...list.map((m, idx) => `[Vault ${idx + 1}: ${m.title}]\n${m.snippet}`)
    ].join('\n\n');
}

export class PersonalKnowledgeVault {
    constructor(db = workspaceDb) {
        this.db = db;
        this.notes = [];
        this.loaded = false;
    }

    async load() {
        try {
            const raw = await this.db?.getKv?.(VAULT_KV_KEY);
            if (raw) {
                const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
                this.notes = enforceVaultBounds(Array.isArray(parsed) ? parsed : []);
            }
        } catch (_) {
            this.notes = [];
        }
        this.loaded = true;
        return this.notes;
    }

    async save() {
        this.notes = enforceVaultBounds(this.notes);
        try {
            await this.db?.putKv?.(VAULT_KV_KEY, JSON.stringify(this.notes));
            return true;
        } catch (_) {
            return false;
        }
    }

    getAll() {
        return this.notes.slice();
    }

    async add(input = {}) {
        if (!this.loaded) await this.load();
        const note = normalizeVaultNote({ ...input, updatedAt: Date.now() });
        if (!note) throw new Error('Note content is required.');
        this.notes = enforceVaultBounds([note, ...this.notes.filter(n => n.id !== note.id)]);
        await this.save();
        return note;
    }

    async remove(id) {
        if (!this.loaded) await this.load();
        const target = String(id || '');
        const before = this.notes.length;
        this.notes = this.notes.filter(n => n.id !== target);
        if (this.notes.length !== before) await this.save();
        return this.notes.length !== before;
    }

    async replaceAll(incoming = []) {
        this.notes = enforceVaultBounds(incoming);
        this.loaded = true;
        await this.save();
        return this.notes.slice();
    }

    async merge(incoming = []) {
        if (!this.loaded) await this.load();
        this.notes = mergeVaultNotesLww(this.notes, incoming);
        await this.save();
        return this.notes.slice();
    }

    async clear() {
        this.notes = [];
        this.loaded = true;
        await this.save();
        return true;
    }

    search(query, opts = {}) {
        return searchVaultNotes(this.notes, query, opts);
    }
}

export const knowledgeVault = new PersonalKnowledgeVault();
