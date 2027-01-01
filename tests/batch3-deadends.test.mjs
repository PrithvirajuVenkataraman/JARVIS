import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { publicCompletion, isRetryableTerminalPayload } from '../app/response-completion.js';
import { hybridSearchConversations } from '../app/conversation-search.js';
import { cloneDurableSession, WorkspaceIndexedDB } from '../app/workspace-durability.js';
import { resolveRouterProviders } from '../api/_lib/llm-router.js';
import { readAppSource } from './read-app-source.mjs';

const legacy = readFileSync(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
const chatApi = readFileSync(new URL('../api/chat-groq.js', import.meta.url), 'utf8');

test('terminal classification: unavailable answer outranks complete transport', () => {
    assert.equal(publicCompletion({ completionStatus: 'complete', answerStatus: 'unavailable' }), 'unavailable');
    assert.equal(publicCompletion({ completionStatus: 'complete', provenance: 'labeled_model_fallback' }), 'partial');
    assert.equal(publicCompletion({ answerStatus: 'unavailable', provenance: 'labeled_model_fallback' }), 'partial');
    assert.equal(publicCompletion({ completionStatus: 'complete', answerStatus: 'complete' }), 'complete');
    assert.equal(publicCompletion({ completionStatus: 'output_limit', answerStatus: 'complete' }), 'output_limit');
    // Deliberate provenance stays terminal even with a stray retryable flag.
    assert.equal(isRetryableTerminalPayload({ answerStatus: 'unavailable', retryable: true, provenance: 'evidence_policy' }), false);
    assert.equal(isRetryableTerminalPayload({ answerStatus: 'unavailable', retryable: true, provenance: 'web_grounded' }), true);
    assert.equal(isRetryableTerminalPayload({ answerStatus: 'unavailable', provenance: 'no_sources', response: 'No qualifying search results.' }), false);
});

test('SmartSearch nonsense gate: recent pinned chat is not a match', () => {
    const sessions = [{
        id: 's1', title: 'Kubernetes notes', pinned: true, updatedAt: new Date().toISOString(),
        messages: [{ role: 'user', text: 'How do pods restart?' }, { role: 'assistant', text: 'Via the kubelet.' }]
    }];
    assert.deepEqual(hybridSearchConversations(sessions, 'zxqw vbnm asdf'), []);
    assert.deepEqual(hybridSearchConversations(sessions, 'a'), []);
    assert.equal(hybridSearchConversations(sessions, 'Kubernetes').length, 1);
});

test('restore clone preserves message id, model, provider and thought', () => {
    const clone = cloneDurableSession({
        id: 'c1', title: 'T', messages: [{
            id: 'msg_1_assistant', role: 'assistant', text: 'hi', turnId: 't1',
            modelUsed: 'gemini-3.8-flash', provider: 'gemini', thought: 'thinking'
        }]
    });
    assert.equal(clone.messages[0].id, 'msg_1_assistant');
    assert.equal(clone.messages[0].modelUsed, 'gemini-3.8-flash');
    assert.equal(clone.messages[0].provider, 'gemini');
    assert.equal(clone.messages[0].thought, 'thinking');
});

test('router sweep: alternate model per provider, interleaved', () => {
    const names = ['GROQ_API_KEYS', 'GROQ_API_KEY', 'GROQ_KEY', 'GROQ_API_KEY_SECONDARY',
        'GROQ_API_KEY_FALLBACK', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
        'JARVIS_ROUTER_GROQ_MODEL', 'JARVIS_ROUTER_GEMINI_MODEL'];
    const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
    try {
        for (const name of names) delete process.env[name];
        process.env.GROQ_API_KEY = 'groq-one';
        process.env.GEMINI_API_KEY = 'gemini-one';
        const providers = resolveRouterProviders({});
        assert.deepEqual(providers.map(p => `${p.name}:${p.model}`), [
            'groq:openai/gpt-oss-20b', 'gemini:gemini-3.5-flash-lite',
            'groq:openai/gpt-oss-120b', 'gemini:gemini-3.6-flash'
        ]);
    } finally {
        for (const name of names) {
            if (saved[name] === undefined) delete process.env[name];
            else process.env[name] = saved[name];
        }
    }
    assert.match(readFileSync(new URL('../api/_lib/llm-router.js', import.meta.url), 'utf8'),
        /allowRouterAttempts\(effectiveProviders\.length \+ 1\)/);
});

test('recovery is not excluded for voice, image or non-stream turns', () => {
    const retry = legacy.slice(legacy.indexOf('const retryStreamOnce'), legacy.indexOf('const isDeepReasoningRequested'));
    assert.doesNotMatch(retry, /voiceMode === true/);
    assert.doesNotMatch(retry, /requestPayload\.images/);
    assert.doesNotMatch(retry, /requestOptions\?\.stream !== true/);
    assert.match(legacy, /ttsHeldForRecovery/);
    assert.match(legacy, /holdSpeechForRecovery/);
});

test('auto-escalation stage statuses are not swallowed after first delta', () => {
    assert.match(legacy, /options\.autoEscalationActive = true/);
    assert.match(legacy, /!isAutoEscalation && !options\.autoEscalationActive/);
});

test('sweep interleaves providers, reserves global budget, rechecks deadline', () => {
    assert.match(chatApi, /generationAttemptsRemaining\(\)/);
    assert.match(chatApi, /providerLimits\[provider\] = before \+ 1/);
    assert.match(chatApi, /streamProviderLimits\[provider\] = 1/);
    assert.doesNotMatch(chatApi, /providerLimits\.gemini = hasGemini \? 12/);
    assert.doesNotMatch(chatApi, /if \(hasImages \|\| userSelectedModel\) return false/);
    assert.match(chatApi, /liveRag\.ragText && liveRag\.sources\?\.length \? 'web_grounded'/);
});

test('data: corrupt backup, identical-only dedupe, legacy RemoveData keys awaited IDB', () => {
    assert.match(legacy, /jarvis_chat_sessions_corrupt_backup_v1/);
    assert.match(legacy, /msgs\.map\(m => \[m\?\.role \|\| '', String\(m\?\.text \|\| ''\), String\(m\?\.turnId \|\| ''\)\]\)/);
    assert.match(legacy, /LEGACY_KEYS = \['groq_api_key', 'gemini_api_key'\]/);
    assert.match(legacy, /await window\.JarvisWorkspaceDurability\?\.workspaceDb\?\.clearAllSessions/);
    assert.match(legacy, /JarvisPersistence\?\.cancel\?\.\(\)/);
    // identical consecutive messages with distinct turns are kept
    assert.match(legacy, /lastMsg\.text === cleanText && !effectiveTurnId/);
    // restore passes stable id and model survives normalize/compact
    assert.match(legacy, /messageId: item\.id \|\| ''/);
    assert.ok((legacy.match(/modelUsed: String\(item\.modelUsed\)/g) || []).length >= 2);
    assert.ok(readAppSource().includes('function restoreChatSession('));
});

test('clearAllSessions also clears tombstones', async () => {
    const cleared = [];
    const db = new WorkspaceIndexedDB();
    db.open = async () => ({
        objectStoreNames: { contains: () => true },
        transaction: () => ({
            objectStore: name => ({
                clear: () => cleared.push(`${name}:clear`),
                delete: key => cleared.push(`${name}:delete:${key}`)
            }),
            set oncomplete(fn) { fn(); }
        })
    });
    assert.equal(await db.clearAllSessions(), true);
    assert.deepEqual(cleared, ['sessions:clear', 'kv_store:delete:session_tombstones']);
});
