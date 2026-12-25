import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeUserQuery, preserveComposerText } from '../app/query-normalizer.js';
import { createWhisperRecorder } from '../app/speech-input.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 10));

test('composer text preserves newlines, code indentation and lists; search form still collapses', () => {
    const code = 'Fix this:\n\n```js\nfunction add(a, b) {\n    return a +\n        b;\n}\n```\n\n- first\n  - nested\n- second';
    assert.equal(preserveComposerText(code), code);
    assert.equal(preserveComposerText('line one\r\nline two\rline three'), 'line one\nline two\nline three');
    assert.equal(preserveComposerText('\n\n  indented first line\n\tsecond\n\n'), '  indented first line\n\tsecond');
    assert.equal(preserveComposerText('  single line  '), 'single line');
    assert.equal(preserveComposerText(null), '');
    assert.equal(preserveComposerText('   '), '');
    // The collapsed form remains available for search/router use only.
    assert.equal(normalizeUserQuery(code), 'Fix this: ```js function add(a, b) { return a + b; } ``` - first - nested - second');
});

test('send path submits preserved text and DLP block commits nothing', () => {
    const source = readFileSync(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
    const send = source.slice(source.indexOf('async function sendTextInput'));
    assert.match(send, /const text = preserveComposerText\(rawTextInput\);/);
    assert.doesNotMatch(send.slice(0, 2000), /const text = normalizeUserQuery\(rawTextInput\);/);

    const dlpBlock = send.indexOf("dlpCheckResult.decision === 'BLOCK'");
    const commitFingerprint = send.indexOf('lastSubmissionFingerprint = fingerprint;');
    const takeAttachments = send.indexOf('takePendingForSend');
    assert.ok(dlpBlock > 0 && commitFingerprint > dlpBlock,
        'duplicate fingerprint is recorded only after the DLP check passes, so an immediate retry is not a duplicate');
    assert.ok(takeAttachments > dlpBlock,
        'attachments are taken only after the DLP check passes, so a blocked send keeps them in the composer');

    const guard = send.slice(send.indexOf('(now - lastSubmissionTimestamp) < 800'), dlpBlock);
    assert.doesNotMatch(guard, /input\.value = '';/,
        'rapid duplicate guard must not erase the composer draft');
});

test('whisper stop during segment rollover stops the mic and starts no new segment', async () => {
    const names = ['navigator', 'window', 'MediaRecorder', 'FileReader'];
    const saved = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    const recordings = [];
    class Recorder {
        static isTypeSupported(type) { return type === 'audio/webm'; }
        constructor(stream) {
            this.stream = stream;
            this.mimeType = 'audio/webm';
            this.state = 'inactive';
            this.pendingStop = null;
            recordings.push(this);
        }
        start() { this.state = 'recording'; }
        stop() {
            // Real MediaRecorder: state flips to inactive synchronously,
            // onstop fires later. That gap is the rollover race window.
            this.state = 'inactive';
            this.pendingStop = () => {
                this.ondataavailable?.({ data: new Blob(['recorded audio segment']) });
                this.onstop?.();
            };
        }
        flushStop() { const pending = this.pendingStop; this.pendingStop = null; pending?.(); }
    }
    class Reader {
        readAsDataURL() {
            queueMicrotask(() => { this.result = 'data:audio/webm;base64,YXVkaW8='; this.onloadend?.(); });
        }
    }
    const track = { enabled: true, readyState: 'live', stop() { this.readyState = 'ended'; } };
    const stream = { active: true, getTracks: () => [track], getAudioTracks: () => [track] };
    for (const [name, value] of Object.entries({
        navigator: { mediaDevices: { getUserMedia: async () => stream } },
        window: {}, MediaRecorder: Recorder, FileReader: Reader
    })) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

    const finals = [];
    const errors = [];
    const recorder = createWhisperRecorder({
        segmentBytes: 1024,
        fetch: async () => Response.json({ success: true, text: 'Words before stop.' }),
        onTranscribed: text => finals.push(text),
        onError: error => errors.push(error)
    });
    try {
        await recorder.start();
        assert.equal(recordings.length, 1);
        // Cross the segment size threshold: rollover stops the recorder,
        // but its onstop has not fired yet.
        recordings[0].ondataavailable({ data: new Blob(['x'.repeat(2048)]) });
        assert.equal(recordings[0].state, 'inactive');
        // User presses Stop inside the rollover window.
        recorder.stop();
        recordings[0].flushStop();
        await tick();
        await tick();
        assert.equal(recordings.length, 1, 'no new segment recorder was started after Stop');
        assert.equal(recorder.isRecording(), false);
        assert.equal(track.readyState, 'ended', 'microphone stream was released');
        assert.deepEqual(finals, ['Words before stop.']);
        assert.deepEqual(errors, []);
        // A second Stop during/after processing delivers nothing twice.
        recorder.stop();
        await tick();
        assert.deepEqual(finals, ['Words before stop.']);
    } finally {
        recorder.cancel();
        for (const [name, descriptor] of saved) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor);
            else delete globalThis[name];
        }
    }
});
