import test from 'node:test';
import assert from 'node:assert/strict';
import {
    PersonalKnowledgeVault,
    normalizeVaultNote,
    mergeVaultNotesLww,
    searchVaultNotes,
    formatVaultContext
} from '../app/knowledge-vault.js';
import {
    createWorkspaceBackup,
    parseWorkspaceBackup
} from '../app/workspace-durability.js';

function createMemoryDb() {
    const store = new Map();
    return {
        async getKv(k) { return store.has(k) ? store.get(k) : null; },
        async putKv(k, v) { store.set(k, v); return true; }
    };
}

test('PersonalKnowledgeVault persists notes on-device, searches locally, and merges via LWW', async () => {
    const db = createMemoryDb();
    const vault = new PersonalKnowledgeVault(db);
    await vault.load();
    assert.equal(vault.getAll().length, 0);

    const n1 = await vault.add({ title: 'API Architecture', content: 'We migrated analytics to DuckDB and keep backups encrypted with AES-256-GCM.', tags: ['backend', 'db'] });
    await vault.add({ title: 'Travel Checklist', content: 'Passport, power adapter, offline maps.', tags: ['personal'] });
    assert.equal(vault.getAll().length, 2);

    const matches = vault.search('DuckDB encrypted');
    assert.equal(matches.length, 1);
    assert.equal(matches[0].id, n1.id);
    assert.match(formatVaultContext(matches), /LOCAL PERSONAL VAULT NOTES/);

    // Reload from mock IndexedDB kv_store
    const reloaded = new PersonalKnowledgeVault(db);
    await reloaded.load();
    assert.equal(reloaded.getAll().length, 2);

    // LWW merge updates older copy and preserves newer note
    const merged = mergeVaultNotesLww(
        [normalizeVaultNote({ id: 'n_1', title: 'Old', content: 'old body', updatedAt: 100 })],
        [
            normalizeVaultNote({ id: 'n_1', title: 'New', content: 'new body', updatedAt: 200 }),
            normalizeVaultNote({ id: 'n_2', title: 'Extra', content: 'extra body', updatedAt: 150 })
        ]
    );
    assert.equal(merged.length, 2);
    assert.equal(merged.find(n => n.id === 'n_1').title, 'New');

    await reloaded.remove(n1.id);
    assert.equal(reloaded.getAll().length, 1);
});

test('encrypted workspace backup round-trips vaultNotes and remains compatible with legacy backups', async () => {
    const archive = await createWorkspaceBackup({
        sessions: [{ id: 's1', title: 'Test Chat', messages: [] }],
        memories: [{ text: 'Prefers concise answers' }],
        learnedRules: [{ directive: 'No em dashes' }],
        vaultNotes: [{ id: 'v1', title: 'Private Note', content: 'Local only secret plan', updatedAt: 12345 }]
    }, { encrypt: true, passphrase: 'strong-passphrase-123' });

    assert.equal(archive.includes('Local only secret plan'), false, 'Encrypted backup must not expose plaintext vault note');

    const restored = await parseWorkspaceBackup(archive, 'strong-passphrase-123');
    assert.equal(restored.ok, true);
    assert.equal(restored.summary.vaultNoteCount, 1);
    assert.equal(restored.payload.vaultNotes[0].title, 'Private Note');
    assert.equal(restored.payload.vaultNotes[0].content, 'Local only secret plan');

    // Legacy backup without vaultNotes still parses cleanly
    const legacyJson = JSON.stringify({
        format: 'jarvis-workspace-backup',
        schemaVersion: 1,
        encrypted: false,
        payload: { sessions: [], memories: [], learnedRules: [] }
    });
    const legacyParsed = await parseWorkspaceBackup(legacyJson);
    assert.equal(legacyParsed.ok, true);
    assert.deepEqual(legacyParsed.payload.vaultNotes, []);
    assert.equal(legacyParsed.summary.vaultNoteCount, 0);
});
