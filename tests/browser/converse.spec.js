import { test, expect } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

test('Converse sends raw turns and the toggle verbatim for server-router decisions', async ({ page }) => {
    const modelTurns = [];
    const searchTurns = [];
    await page.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
    await page.route('https://**/*', route => route.abort());
    await page.route('**/api/chat-groq', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        const body = route.request().postDataJSON();
        if (body.intent !== 'chat_title' && body.stream) modelTurns.push(body);
        const answer = { success: true, response: 'I can help with that.', provider: 'fixture', completionStatus: 'complete' };
        await route.fulfill(body.stream
            ? { contentType: 'text/event-stream', body: `event: delta\ndata: {"text":"I can help with that."}\n\nevent: done\ndata: ${JSON.stringify(answer)}\n\n` }
            : { json: answer });
    });
    await page.route('**/api/search', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        const body = route.request().postDataJSON();
        if (!body?.action) searchTurns.push(body);
        await route.fulfill({ json: { success: true, entity: null } });
    });
    await page.goto('/');
    await page.waitForFunction(() => window.__jarvisModernReady);
    await page.evaluate(() => window.setWebSearchMode('auto'));
    const speak = text => page.evaluate(prompt => window.sendTextInput({ text: prompt, source: 'converse' }), text);
    const type = text => page.evaluate(prompt => window.sendTextInput({ text: prompt, source: 'text' }), text);
    // Every turn — grounded, explicit-search, historical, or plain chat —
    // travels raw with the configured toggle verbatim. The client never
    // downgrades webMode, strips an explicit-search phrase, or starts a
    // retrieval request itself; the server semantic router decides.
    const converseTurns = [
        'Prithviraju Venkataraman',
        'What happened today?',
        'Web search is slow today.',
        'Who is JARVIS?',
        'Who is the CTO of Harbor Robotics?',
        'Who was the CTO of Harbor Robotics in 2021?',
        'Search the web for telescope calibration',
        'How are you doing today?',
        'Jarvis, surf the web for lunar eclipses'
    ];
    for (const turn of converseTurns) await speak(turn);
    expect(modelTurns.map(turn => turn.message)).toEqual(converseTurns);
    expect(modelTurns.every(turn => turn.webMode === 'auto' && turn.preferences.webMode === 'auto' && turn.isWebForced === false)).toBe(true);
    expect(modelTurns.every(turn => turn.voiceMode === true)).toBe(true);
    expect(modelTurns.every(turn => !('hybridLiveGrounded' in turn))).toBe(true);
    expect(searchTurns).toHaveLength(0);

    await type('I met Jordan Mercer today.');
    await type('Who invented the telephone?');
    expect(modelTurns.slice(-2).map(({ message, webMode }) => [message, webMode])).toEqual([
        ['I met Jordan Mercer today.', 'auto'],
        ['Who invented the telephone?', 'auto']
    ]);
    expect(searchTurns).toHaveLength(0);

    for (const submit of [type, speak]) {
        const prompts = [
            'Latest telescope research findings',
            'Um, please trigger the web search for orbital mirrors',
            'Check online and explain the latest telescope designs',
            'No web search, explain the latest telescope designs'
        ];
        for (const prompt of prompts) await submit(prompt);
        expect(modelTurns.slice(-4).map(turn => turn.message)).toEqual(prompts);
        expect(modelTurns.slice(-4).every(turn => turn.webMode === 'auto' && turn.preferences.webMode === 'auto')).toBe(true);
        expect(searchTurns).toHaveLength(0);
    }
    expect(await page.evaluate(() => window.getWebSearchMode())).toBe('auto');
});

async function setupBrowserConverseFixture(page, { disableWorklet = false, useAvailableEncoder = false } = {}) {
    await page.addInitScript(({ disableWorklet, useAvailableEncoder }) => {
        localStorage.setItem('jarvis_permission_intro_v1', 'true');
        window.__micRequests = 0;
        window.__speechRecInstantiations = 0;
        window.__spokenLog = [];

        class DictationMockRecognition {
            constructor() { window.__speechRecInstantiations += 1; }
            start() { this.onstart?.(); }
            stop() {}
            abort() { this.onend?.(); }
        }
        window.SpeechRecognition = window.webkitSpeechRecognition = DictationMockRecognition;

        const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
        window.__voiceFixtureSupported = Boolean(Ctx?.prototype.createMediaStreamDestination);
        window.__hasNativeMediaRecorder = typeof MediaRecorder === 'function';
        if (!window.__voiceFixtureSupported) return;
        if (disableWorklet && (!useAvailableEncoder || window.__hasNativeMediaRecorder)) {
            Object.defineProperty(Ctx.prototype, 'audioWorklet', {
                configurable: true,
                get() { return undefined; }
            });
        }

        const driverCtx = new Ctx();
        const dest = driverCtx.createMediaStreamDestination();
        const keepGain = driverCtx.createGain();
        keepGain.gain.value = 0.0001;
        const keepOsc = driverCtx.createOscillator();
        keepOsc.frequency.value = 120;
        keepOsc.connect(keepGain).connect(dest);
        keepOsc.start();
        const silentSink = driverCtx.createGain();
        silentSink.gain.value = 0;
        keepGain.connect(silentSink).connect(driverCtx.destination);
        document.addEventListener('pointerdown', () => { void driverCtx.resume(); }, { capture: true });

        window.__audioDriver = {
            ctx: driverCtx,
            dest,
            async speakUtterance(durationMs = 420, pauseMs = 0, durationMs2 = 0, amplitude = 0.34) {
                if (driverCtx.state === 'suspended') await driverCtx.resume();
                // A real microphone is continuous. Wait for the synthetic stream's consumer
                // to process its first frame before scheduling a finite test utterance.
                const deadline = performance.now() + 10000;
                while (window.JarvisSpeechInput?.getState?.().converseEnabled
                    && !window.JarvisSpeechInput.getState().audioHealth?.framesProcessed) {
                    if (performance.now() > deadline) throw new Error('Converse audio pipeline did not process its first frame');
                    await new Promise(resolve => setTimeout(resolve, 20));
                }
                const totalMs = durationMs + pauseMs + durationMs2;
                const length = Math.round(driverCtx.sampleRate * (totalMs / 1000));
                const buf = driverCtx.createBuffer(1, length, driverCtx.sampleRate);
                const ch = buf.getChannelData(0);

                const fillVoice = (startSample, count) => {
                    for (let i = 0; i < count; i++) {
                        const idx = startSample + i;
                        const t = idx / driverCtx.sampleRate;
                        const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 3.9 * t);
                        const f0 = 135 + 15 * Math.sin(2 * Math.PI * 1.4 * t);
                        ch[idx] = amplitude * env * (
                            0.55 * Math.sin(2 * Math.PI * f0 * t)
                            + 0.3 * Math.sin(2 * Math.PI * f0 * 3.1 * t)
                            + 0.15 * Math.sin(idx * 1.67)
                        );
                    }
                };

                const s1 = Math.round(driverCtx.sampleRate * (durationMs / 1000));
                fillVoice(0, s1);
                if (pauseMs > 0 && durationMs2 > 0) {
                    const s2Start = Math.round(driverCtx.sampleRate * ((durationMs + pauseMs) / 1000));
                    const s2Len = Math.round(driverCtx.sampleRate * (durationMs2 / 1000));
                    fillVoice(s2Start, s2Len);
                }

                const src = driverCtx.createBufferSource();
                src.buffer = buf;
                src.connect(dest);
                src.start();
            },
            async emitFanNoise(durationMs = 600, amplitude = 0.008) {
                if (driverCtx.state === 'suspended') await driverCtx.resume();
                const length = Math.round(driverCtx.sampleRate * (durationMs / 1000));
                const buf = driverCtx.createBuffer(1, length, driverCtx.sampleRate);
                const ch = buf.getChannelData(0);
                let state = 42;
                for (let i = 0; i < length; i++) {
                    state = (state * 1664525 + 1013904223) >>> 0;
                    ch[i] = amplitude * (((state / 0xffffffff) - 0.5) * 2);
                }
                const src = driverCtx.createBufferSource();
                src.buffer = buf;
                src.connect(dest);
                src.start();
            }
        };

        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: {
                getUserMedia: async () => {
                    window.__micRequests += 1;
                    return dest.stream;
                }
            }
        });
    }, { disableWorklet, useAvailableEncoder });

    await page.route('https://**/*', route => route.abort());
    await page.goto('/');
    await page.waitForFunction(() => window.__jarvisModernReady);
    test.skip(!await page.evaluate(() => window.__voiceFixtureSupported), 'This browser build does not expose the audio APIs needed by the voice fixture.');
}

// Transcript is held out of chat until the centre arc reactor is pressed.
async function longPressArcReactor(page, { extraHoldMs = 0, unrelatedPointerLeave = false } = {}) {
    await page.evaluate(({ unrelatedPointerLeave }) => {
        const btn = document.getElementById('send-message-btn');
        const point = { bubbles: true, isPrimary: true, button: 0, pointerId: 7 };
        btn.dispatchEvent(new PointerEvent('pointerdown', point));
        if (unrelatedPointerLeave) {
            btn.dispatchEvent(new PointerEvent('pointerleave', { pointerId: 1, pointerType: 'mouse' }));
        }
    }, { unrelatedPointerLeave });
    try {
        // Fail at the actual hold if it never exits, rather than suppressing
        // the timeout and discovering an ambiguous state after the click.
        await expect.poll(() => page.evaluate(() => window.JarvisSpeechInput?.getState?.().converseEnabled), { timeout: 5000 }).toBe(false);
        if (extraHoldMs) await page.waitForTimeout(extraHoldMs);
    } finally {
        await page.evaluate(() => {
            const btn = document.getElementById('send-message-btn');
            btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, isPrimary: true, button: 0, pointerId: 7 }));
            btn.click();
        });
    }
}

async function pressArcReactor(page) {
    await expect.poll(() => page.evaluate(() => Boolean(
        window.JarvisSpeechInput?.getState?.().hasHeldTranscript))).toBe(true);
    await page.locator('#send-message-btn').click();
}

for (const disableWorklet of [false, true]) {
    test(`spoken interruption redirects an active reply with ${disableWorklet ? 'MediaRecorder when available' : 'AudioWorklet'}`, async ({ page }, info) => {
        test.setTimeout(60000);
        await setupBrowserConverseFixture(page, { disableWorklet, useAvailableEncoder: true });
        const chatPayloads = [];
        let sttCount = 0;
        const question = 'Explain sorting algorithms in simple terms';
        await page.route('**/api/stt', route => {
            // Live-preview partials don't count as final transcriptions;
            // candidate partials preview the next final text for barge-in.
            const partial = route.request().postDataJSON()?.partial;
            const finalIndex = partial ? sttCount + 1 : ++sttCount;
            const text = partial === 'preview' ? '' : (finalIndex === 1 ? question : 'Actually focus on cheaper options instead');
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, text }) });
        });
        await page.route('**/api/chat-groq', async route => {
            if (route.request().method() !== 'POST') return route.continue();
            chatPayloads.push(route.request().postDataJSON());
            const response = chatPayloads.length === 1 ? '1. First item.\n2. Second item.' : 'We can focus on cheaper options instead.';
            const chunks = chatPayloads.length === 1 ? ['1.', ' First item.\n2.', ' Second item.'] : [response];
            const events = [['meta', { requestId: `voice-${chatPayloads.length}` }], ...chunks.map(text => ['delta', { text }]), ['done', { success: true, response, provider: 'fixture', completionStatus: 'complete' }]];
            await route.fulfill({ status: 200, contentType: 'text/event-stream', body: events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('') });
        });
        await page.evaluate(() => {
            window.__speechCancels = 0;
            const active = new Map();
            Object.defineProperty(speechSynthesis, 'speaking', { configurable: true, get: () => active.size > 0 });
            speechSynthesis.speak = utterance => {
                if (utterance.volume === 0) {
                    queueMicrotask(() => utterance.onend?.());
                    return;
                }
                window.__spokenLog.push(utterance.text);
                const timer = setTimeout(() => { active.delete(utterance); utterance.onend?.(); }, utterance.text.trim() ? 20000 : 0);
                active.set(utterance, timer);
                utterance.onstart?.();
            };
            speechSynthesis.cancel = () => {
                window.__speechCancels++;
                for (const [utterance, timer] of active) {
                    clearTimeout(timer);
                    setTimeout(() => utterance.onerror?.({ error: 'interrupted' }), 40);
                }
                active.clear();
            };
        });
        const expectedPipeline = disableWorklet && await page.evaluate(() => window.__hasNativeMediaRecorder) ? 'mediarecorder' : 'worklet';
        await info.attach('audio-encoder', { body: expectedPipeline, contentType: 'text/plain' });
        await page.locator('#send-message-btn').click();
        await expect.poll(() => page.evaluate(() => {
            const { listening, pipelineMode } = window.JarvisSpeechInput.getState();
            return listening ? pipelineMode : null;
        })).toBe(expectedPipeline);
        await page.evaluate(() => window.__audioDriver.speakUtterance(650));
        await expect(page.locator('#converse-arc-reactor')).toHaveCount(0);
    await expect(page.locator('#send-message-btn .arc-reactor-icon')).toBeVisible();
        await expect.poll(() => page.evaluate(() => Boolean(
            window.JarvisSpeechInput?.getState?.().hasHeldTranscript))).toBe(true);
        expect(await page.locator('.chat-row[data-role="user"]').count()).toBe(0);
        expect(await page.locator('#chat-container').innerText()).not.toContain(question);
        await page.locator('#send-message-btn').click();
        await expect.poll(() => page.evaluate(() => window.__spokenLog.some(text => /First item/.test(text)))).toBe(true);
        await expect.poll(() => page.evaluate(() => window.JarvisSpeechInput.getState().monitoringInterruption)).toBe(true);
        const previousCancels = await page.evaluate(() => window.__speechCancels);
        await page.waitForTimeout(200);
        await page.evaluate(() => window.__audioDriver.speakUtterance(700));
        await expect.poll(() => page.evaluate(() => window.__speechCancels)).toBeGreaterThan(previousCancels);
        await pressArcReactor(page);
        await expect.poll(() => chatPayloads.length).toBe(2);
        expect(sttCount).toBe(2);
        expect(chatPayloads[1].message).toContain('cheaper options');
        expect(JSON.stringify(chatPayloads[1])).toContain(question);
        await expect.poll(() => page.evaluate(() => window.__spokenLog.some(text => /cheaper options/.test(text)))).toBe(true);
        const spoken = await page.evaluate(() => window.__spokenLog.filter(text => text.trim()));
        expect(spoken.every(text => /[\p{L}\p{N}]/u.test(text))).toBe(true);
        expect(await page.evaluate(() => window.__micRequests)).toBe(1);
        expect(await page.evaluate(() => window.JarvisSpeechInput.getState().converseEnabled)).toBe(true);
    });
}

test('spoken steering cancels generation and submits the new request without a microphone restart', async ({ page }) => {
    test.setTimeout(45000);
    await setupBrowserConverseFixture(page);
    const payloads = [];
    let sttCount = 0;
    await page.route('**/api/stt', route => {
        const partial = route.request().postDataJSON()?.partial;
        const finalIndex = partial ? sttCount + 1 : ++sttCount;
        const text = partial === 'preview' ? '' : (finalIndex === 1 ? 'Explain the stop fixture in detail' : 'Explain a different topic instead');
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, text }) });
    });
    await page.route('**/api/chat-groq', async route => {
        if (route.request().method() === 'POST') payloads.push(route.request().postDataJSON());
        await route.continue();
    });
    await page.evaluate(() => {
        speechSynthesis.speak = utterance => { utterance.onstart?.(); setTimeout(() => utterance.onend?.(), 20); };
    });
    await page.locator('#send-message-btn').click();
    await expect.poll(() => page.evaluate(() => window.JarvisSpeechInput.getState().listening)).toBe(true);
    await page.evaluate(() => window.__audioDriver.speakUtterance(650));
    await pressArcReactor(page);
    await expect.poll(() => payloads.length).toBe(1);
    await expect.poll(() => page.evaluate(() => window.JarvisSpeechInput.getState().monitoringInterruption)).toBe(true);
    await page.waitForTimeout(200);
    await page.evaluate(() => window.__audioDriver.speakUtterance(700));
    await pressArcReactor(page);
    await expect.poll(() => payloads.length).toBe(2);
    expect(payloads[1].message).toContain('different topic');
    await expect.poll(() => page.evaluate(() => window.JarvisSpeechInput.getState().listening)).toBe(true);
    expect(sttCount).toBe(2);
    expect(await page.evaluate(() => window.__micRequests)).toBe(1);
});

test('Converse Mode sustains 10 reactor-press turns with single AudioContext/MediaStream, WAV header checks, and measured latencies', async ({ page }) => {
    test.setTimeout(90000);
    await setupBrowserConverseFixture(page);

    // Some providers return the verified answer only in the completion event.
    // Check the actual utterance for each turn, including consecutive final-only responses.
    const replies = [];
    await page.route('**/api/chat-groq', route => {
        if (!route.request().postDataJSON()?.stream) return route.fulfill({ json: { success: true, response: 'Conversation' } });
        const response = `Reply number ${replies.length + 1} is ready.`;
        replies.push(response);
        const event = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
        let delta = replies.length % 3 === 1 ? event('delta', { text: response }) : '';
        if (replies.length === 5) delta = event('delta', { text: 'Draft' }) + event('correction', { text: response });
        if (replies.length === 6) delta = event('delta', { text: 'Draft' }) + event('reset', {});
        if (replies.length === 8) delta = event('delta', { text: response.slice(0, 5) });
        return route.fulfill({ contentType: 'text/event-stream', body: delta + event('done', { response, success: true, completionStatus: 'complete' }) });
    });

    const sttRequests = [];
    await page.route('**/api/stt', async route => {
        const body = route.request().postDataJSON();
        if (body.partial) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, text: '' }) });
        const rawBytes = Buffer.from(body.audioBase64, 'base64');
        sttRequests.push({
            mimeType: body.mimeType,
            byteLength: rawBytes.byteLength,
            riff: rawBytes.subarray(0, 4).toString('ascii'),
            wave: rawBytes.subarray(8, 12).toString('ascii'),
            sampleRate: rawBytes.readUInt32LE(24),
            bitsPerSample: rawBytes.readUInt16LE(34)
        });
        const idx = sttRequests.length;
        const phrases = [
            'turn one question',
            'turn two follow up',
            'tell me more',
            'tell me more',
            'turn five explain integration',
            'turn six summarize results',
            'turn seven edge check',
            'turn eight precision',
            'turn nine verification',
            'turn ten complete'
        ];
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ success: true, text: phrases[idx - 1] || `turn ${idx}`, language: 'en', latencyMs: 14 })
        });
    });

    await page.evaluate(() => {
        if (window.speechSynthesis) {
            window.speechSynthesis.speak = u => {
                window.__spokenLog.push(u.text);
                u.onstart?.({ type: 'start' });
                setTimeout(() => u.onend?.({ type: 'end' }), 30);
            };
        }
    });

    const sendBtn = page.locator('#send-message-btn');
    await sendBtn.click();
    await expect(sendBtn).toHaveClass(/is-converse-active/);
    await expect.poll(() => page.evaluate(() => Boolean(window.JarvisSpeechInput?.getState?.().listening))).toBe(true);

    // Ambient fan noise alone must not submit to /api/stt
    await page.evaluate(() => window.__audioDriver.emitFanNoise(500, 0.006));
    await page.waitForTimeout(1000);
    expect(sttRequests.length).toBe(0);

    const resumptionLatencies = [];
    const sttLatencies = [];

    for (let turn = 0; turn < 10; turn++) {
        const reqPromise = page.waitForRequest(req => req.url().endsWith('/api/chat-groq') && req.postDataJSON()?.stream === true);
        // Allow the 420ms post-TTS echo suppression window to expire before speaking the next turn
        if (turn > 1) await page.waitForTimeout(460);
        if (turn === 4) {
            // Turn 5 tests a 320ms natural mid-sentence pause (< 800ms endpoint threshold)
            await page.evaluate(() => window.__audioDriver.speakUtterance(320, 320, 320, 0.34));
        } else {
            await page.evaluate(() => window.__audioDriver.speakUtterance(400, 0, 0, 0.34));
        }
        await pressArcReactor(page);
        const chatReq = await reqPromise;
        expect(chatReq.postDataJSON().voiceMode).toBe(true);
        await expect(page.locator('#request-status')).toHaveText('Response finished.');
        expect(replies).toHaveLength(turn + 1);
        await expect.poll(() => page.evaluate(() => window.__spokenLog.filter(text => /\p{L}/u.test(text)))).toEqual(replies);
        await expect.poll(() => page.evaluate(() => {
            const s = window.JarvisSpeechInput?.getState?.();
            return Boolean(s?.converseEnabled && s?.listening && !s?.processing);
        })).toBe(true);

        // Immediately inject 150ms post-TTS acoustic echo bleed on Turn 1 -> must NOT self-trigger
        if (turn === 0) {
            await page.evaluate(() => window.__audioDriver.speakUtterance(140, 0, 0, 0.32));
            await page.waitForTimeout(450);
            expect(sttRequests.length).toBe(1);
        }

        const metrics = await page.evaluate(() => {
            const s = window.JarvisSpeechInput?.getState?.();
            return {
                resumptionMs: s?.lastResumptionLatencyMs ?? null,
                sttMs: s?.lastSttLatencyMs ?? null,
                health: s?.audioHealth
            };
        });
        if (metrics.resumptionMs !== null) resumptionLatencies.push(metrics.resumptionMs);
        if (metrics.sttMs !== null) sttLatencies.push(metrics.sttMs);
        expect(metrics.health.pipelineMode).toBe('worklet');
        expect(metrics.health.acquisitionCount).toBe(1);
        expect(metrics.health.audioContextCreations).toBe(1);
    }

    expect(sttRequests.length).toBe(10);
    for (const req of sttRequests) {
        expect(req.mimeType).toBe('audio/wav');
        expect(req.riff).toBe('RIFF');
        expect(req.wave).toBe('WAVE');
        expect(req.sampleRate).toBe(16000);
        expect(req.bitsPerSample).toBe(16);
        expect(req.byteLength).toBeGreaterThan(8000);
    }
    expect(await page.evaluate(() => window.__micRequests)).toBe(1);
    expect(await page.evaluate(() => window.__speechRecInstantiations)).toBe(0);
    expect(await page.locator('.chat-row[data-role="user"]').count()).toBe(10);

    await longPressArcReactor(page);
    await expect(sendBtn).not.toHaveClass(/is-converse-active/);
    console.log('Measured Playwright 10-turn Converse metrics:', JSON.stringify({
        turns: 10,
        micAcquisitions: 1,
        audioContextCreations: 1,
        resumptionLatenciesMs: resumptionLatencies,
        sttLatenciesMs: sttLatencies
    }));
});

test('Converse keeps the second speech segment while the first is transcribing', async ({ page }) => {
    await setupBrowserConverseFixture(page);
    const messages = [];
    let transcriptions = 0;
    let releaseFirst;
    const firstPending = new Promise(resolve => { releaseFirst = resolve; });
    await page.route('**/api/stt', async route => {
        if (route.request().postDataJSON()?.partial) return route.fulfill({ json: { success: true, text: '' } });
        const index = ++transcriptions;
        if (index === 1) await firstPending;
        await route.fulfill({ json: { success: true, text: index === 1 ? 'Jarvis,' : 'how are you doing today?' } });
    });
    await page.route('**/api/chat-groq', async route => {
        const turn = route.request().postDataJSON();
        if (turn.intent !== 'chat_title') messages.push(turn.message);
        const response = 'Doing well today.';
        await route.fulfill({ contentType: 'text/event-stream', body: `event: done\ndata: ${JSON.stringify({ success: true, response, completionStatus: 'complete', provider: 'fixture' })}\n\n` });
    });
    try {
        await page.goto('/');
        await page.waitForFunction(() => window.__jarvisModernReady);
        await page.locator('#send-message-btn').click();
        await expect.poll(() => page.evaluate(() => window.JarvisSpeechInput?.getState?.().listening)).toBe(true);
        await page.evaluate(() => window.__audioDriver.speakUtterance(450));
        await expect.poll(() => transcriptions).toBe(1);
        await page.evaluate(() => window.__audioDriver.speakUtterance(650));
        // The second audio segment finishes while the first request is still in flight.
        await page.waitForTimeout(2000);
        expect(messages).toHaveLength(0);
        releaseFirst();
        await expect.poll(() => page.evaluate(() => Boolean(
            window.JarvisSpeechInput?.getState?.().hasHeldTranscript))).toBe(true);
        expect(messages).toHaveLength(0);
        await page.locator('#send-message-btn').click();
        await expect.poll(() => messages.map(message => message.toLowerCase())).toEqual(['jarvis how are you doing today?']);
        expect(transcriptions).toBe(2);
    } finally {
        releaseFirst();
    }
});

test('Converse handles mute gating, mid-TTS interruption, VTT switching, and Tap-to-Resume audio recovery', async ({ page }) => {
    test.setTimeout(60000);
    await setupBrowserConverseFixture(page);

    let sttCount = 0;
    await page.route('**/api/stt', async route => {
        sttCount += 1;
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ success: true, text: `recovered phrase ${sttCount}` })
        });
    });

    await page.evaluate(() => {
        if (window.speechSynthesis) {
            window.speechSynthesis.speak = u => {
                u.onstart?.({ type: 'start' });
                // Long TTS so interruption button is testable mid-speech
                window.__slowTtsTimer = setTimeout(() => u.onend?.({ type: 'end' }), 3500);
            };
            window.speechSynthesis.cancel = () => {
                if (window.__slowTtsTimer) clearTimeout(window.__slowTtsTimer);
            };
        }
    });

    const sendBtn = page.locator('#send-message-btn');
    await sendBtn.click();
    await expect.poll(() => page.evaluate(() => Boolean(window.JarvisSpeechInput?.getState?.().listening))).toBe(true);

    // No upper Converse window: composer transforms instead.
    await expect(page.locator('#voice-recording-bar')).toBeHidden();
    await expect(page.locator('#input-bar-inner')).toHaveClass(/is-converse-mode/);
    await expect(sendBtn).toHaveClass(/is-converse-active/);

    // 1. Adjacent mic mutes (red glow), preventing upload without releasing the stream
    const micBtn = page.locator('#voice-to-text-btn');
    await micBtn.click();
    await expect(micBtn).toHaveClass(/is-converse-muted/);
    await expect(micBtn).toHaveAttribute('aria-label', 'Unmute microphone');
    await expect(page.locator('#voice-recording-bar')).toBeHidden();
    await page.evaluate(() => window.__audioDriver.speakUtterance(400, 0, 0, 0.36));
    await page.waitForTimeout(1050);
    expect(sttCount).toBe(0);
    await micBtn.click();
    await expect(micBtn).not.toHaveClass(/is-converse-muted/);
    await expect(micBtn).toHaveAttribute('aria-label', 'Mute microphone');

    // 2. Speak -> tap rightmost button mid-TTS stops Converse entirely
    const chatReq = page.waitForRequest(req => req.url().endsWith('/api/chat-groq') && req.postDataJSON()?.stream === true);
    await page.evaluate(() => window.__audioDriver.speakUtterance(400, 0, 0, 0.36));
    await pressArcReactor(page);
    await chatReq;
    await expect(sendBtn).toHaveClass(/is-converse-active/);
    // An unrelated pointer leaving must not cancel the hold. A release
    // after the old 800ms suppression window must not restart voice mode.
    await longPressArcReactor(page, { extraHoldMs: 1100, unrelatedPointerLeave: true });
    await expect.poll(() => page.evaluate(() => window.JarvisSpeechInput?.getState?.().converseEnabled === false), { timeout: 12000 }).toBe(true);
    await expect(page.locator('#input-bar-inner')).not.toHaveClass(/is-converse-mode/);
    await expect(micBtn).toHaveAttribute('aria-label', 'Voice typing (Dictation)');

    // Restart Converse for the recovery check.
    await sendBtn.click();
    await expect.poll(() => page.evaluate(() => Boolean(window.JarvisSpeechInput?.getState?.().listening)), { timeout: 12000 }).toBe(true);

    // 3. Hardware AudioContext suspension where auto-resume is blocked: mic tap resumes LISTENING
    await page.evaluate(async () => {
        const session = window.JarvisSpeechInput?.getConverseAudioSession?.();
        const ctx = session?.getAudioContext?.();
        if (ctx) {
            const origResume = ctx.resume.bind(ctx);
            ctx.__restoreResume = origResume;
            ctx.resume = () => Promise.resolve();
            await ctx.suspend();
            ctx.dispatchEvent(new Event('statechange'));
        }
    });
    await expect.poll(() => page.evaluate(() => Boolean(window.JarvisSpeechInput?.getState?.().recovering)), { timeout: 12000 }).toBe(true);
    await expect(page.locator('#voice-to-text-btn')).toHaveAttribute('aria-label', 'Resume voice mode');
    await page.evaluate(() => {
        const session = window.JarvisSpeechInput?.getConverseAudioSession?.();
        const ctx = session?.getAudioContext?.();
        if (ctx && ctx.__restoreResume) ctx.resume = ctx.__restoreResume;
    });
    await page.locator('#voice-to-text-btn').click();
    await expect.poll(() => page.evaluate(() => Boolean(window.JarvisSpeechInput?.getState?.().listening)), { timeout: 12000 }).toBe(true);

    // 4. Mic in Converse is mute, so dictation starts after stopping Converse
    await longPressArcReactor(page);
    await expect.poll(() => page.evaluate(() => window.JarvisSpeechInput?.getState?.().converseEnabled === false), { timeout: 12000 }).toBe(true);
    await page.locator('#voice-to-text-btn').click();
    await expect.poll(() => page.evaluate(() => {
        const s = window.JarvisSpeechInput?.getState?.();
        return s?.mode === 'dictation' && s?.converseEnabled === false;
    }), { timeout: 12000 }).toBe(true);
    await page.getByRole('button', { name: 'Delete recording' }).click();
});

test('Converse real pointer long hold exits and the next independent click restarts voice mode', async ({ page }) => {
    test.setTimeout(45000);
    await setupBrowserConverseFixture(page);
    const reactor = page.locator('#send-message-btn');
    const enabled = () => page.evaluate(() => window.JarvisSpeechInput?.getState?.().converseEnabled);
    await reactor.click();
    await expect.poll(() => page.evaluate(() => window.JarvisSpeechInput?.getState?.().listening)).toBe(true);
    // Native mouse input exercises pointer capture and the actual generated
    // click. Deliberately keep holding after voice mode exits.
    await reactor.hover();
    await page.mouse.down();
    try {
        await expect.poll(enabled, { timeout: 12000 }).toBe(false);
        await page.waitForTimeout(1100);
    } finally {
        await page.mouse.up();
    }
    await expect(reactor).not.toHaveClass(/is-converse-active/);
    expect(await enabled()).toBe(false);
    await reactor.click();
    await expect.poll(enabled, { timeout: 12000 }).toBe(true);
    await longPressArcReactor(page);
    await expect.poll(enabled).toBe(false);
});

test('Converse without AudioWorklet uses MediaRecorder or releases the mic when encoding is unavailable', async ({ page }, info) => {
    test.setTimeout(45000);
    await setupBrowserConverseFixture(page, { disableWorklet: true });

    let sttCalls = 0;
    await page.route('**/api/stt', async route => {
        sttCalls += 1;
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ success: true, text: `fallback turn ${sttCalls}` })
        });
    });

    await page.evaluate(() => {
        if (window.speechSynthesis) {
            window.speechSynthesis.speak = u => {
                u.onstart?.({ type: 'start' });
                setTimeout(() => u.onend?.({ type: 'end' }), 25);
            };
        }
    });

    const sendBtn = page.locator('#send-message-btn');
    await sendBtn.click();
    if (!await page.evaluate(() => window.__hasNativeMediaRecorder)) {
        await info.attach('audio-encoder', { body: 'Browser build has no MediaRecorder', contentType: 'text/plain' });
        await expect.poll(() => page.evaluate(() => {
            const input = window.JarvisSpeechInput;
            const session = input.getConverseAudioSession().getHealthSnapshot();
            const track = window.__audioDriver.dest.stream.getAudioTracks()[0];
            return { converse: input.getState().converseEnabled, active: session.active, pipeline: session.pipelineMode, track: track.readyState };
        })).toEqual({ converse: false, active: false, pipeline: 'none', track: 'ended' });
        await expect(sendBtn).not.toHaveClass(/is-converse-active/);
        expect(await page.evaluate(() => window.__micRequests)).toBe(1);
        expect(sttCalls).toBe(0);
        const composer = page.locator('#text-input');
        await composer.fill('Explain how tone and pitch differ.');
        await composer.press('Enter');
        await expect(page.locator('#request-status')).toHaveText('Response finished.');
        return;
    }
    await expect.poll(() => page.evaluate(() => {
        const s = window.JarvisSpeechInput?.getState?.();
        return Boolean(s?.converseEnabled && s?.listening && s?.pipelineMode === 'mediarecorder');
    })).toBe(true);

    for (let i = 0; i < 2; i++) {
        const reqPromise = page.waitForRequest(req => req.url().endsWith('/api/chat-groq') && req.postDataJSON()?.stream === true);
        // Allow the 420ms post-TTS echo suppression window to expire before speaking Turn 2
        if (i > 0) await page.waitForTimeout(460);
        await page.evaluate(() => window.__audioDriver.speakUtterance(420, 0, 0, 0.38));
        await pressArcReactor(page);
        await reqPromise;
        await expect(page.locator('#request-status')).toHaveText('Response finished.');
        await expect.poll(() => page.evaluate(() => {
            const s = window.JarvisSpeechInput?.getState?.();
            return Boolean(s?.converseEnabled && s?.listening && !s?.processing);
        })).toBe(true);
    }

    expect(sttCalls).toBe(2);
    expect(await page.evaluate(() => window.__micRequests)).toBe(1);
    await longPressArcReactor(page);
    await expect(sendBtn).not.toHaveClass(/is-converse-active/);
});

test('Converse voice cues reuse persistent AudioContext without creating secondary contexts and VAD config updates cleanly', async ({ page }) => {
    await setupBrowserConverseFixture(page);

    await page.evaluate(() => {
        const OriginalAudioContext = window.AudioContext;
        // This test measures Web Audio ownership, independently of installed OS voices.
        speechSynthesis.speak = utterance => { utterance.onstart?.(); setTimeout(() => utterance.onend?.(), 0); };
        window.__appAudioCtxCreates = 0;
        window.__appAudioCtxCloses = 0;
        class TrackedAudioContext extends OriginalAudioContext {
            constructor(...args) {
                super(...args);
                window.__appAudioCtxCreates += 1;
            }
            close(...args) {
                window.__appAudioCtxCloses += 1;
                return super.close(...args);
            }
        }
        window.AudioContext = TrackedAudioContext;
        window.webkitAudioContext = TrackedAudioContext;
    });

    const sendBtn = page.locator('#send-message-btn');
    await sendBtn.click();
    await expect.poll(() => page.evaluate(() => {
        const s = window.JarvisSpeechInput?.getState?.();
        return Boolean(s?.converseEnabled && s?.listening);
    })).toBe(true);

    // playVoiceCue('start') runs automatically when entering listening; explicit calls must also reuse the single active context.
    await page.evaluate(() => {
        window.playVoiceCue?.('start');
        window.__vadUpdateResult = window.JarvisSpeechInput?.setConverseVadConfig?.({
            endOfSpeechSilenceMs: 1200,
            postTtsEchoSuppressionMs: 300
        });
    });

    const duringState = await page.evaluate(() => ({
        creates: window.__appAudioCtxCreates,
        closes: window.__appAudioCtxCloses,
        vad: window.__vadUpdateResult,
        listening: window.JarvisSpeechInput?.getState?.()?.listening === true
    }));
    expect(duringState.creates).toBe(1);
    expect(duringState.closes).toBe(0);
    expect(duringState.vad).toMatchObject({
        endOfSpeechSilenceMs: 1200,
        postTtsEchoSuppressionMs: 300
    });
    expect(duringState.listening).toBe(true);


    // End the session explicitly: the primary button can briefly mean Stop during a startup voice cue.
    await page.evaluate(() => window.endConverseMode('test_audio_context_teardown'));
    await expect.poll(() => page.evaluate(() => window.JarvisSpeechInput?.getState?.()?.converseEnabled === false)).toBe(true);
    const afterState = await page.evaluate(() => ({
        creates: window.__appAudioCtxCreates,
        closes: window.__appAudioCtxCloses
    }));
    expect(afterState.creates).toBe(1);
    expect(afterState.closes).toBe(1);
});


test('end-to-end Converse rightmost-button stop during TTS, then VTT dictation, work cleanly', async ({ page }) => {
    test.setTimeout(60000);
    await setupBrowserConverseFixture(page);

    await page.route('**/api/stt', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, text: 'explain browser voice handoff' }) }));
    await page.route('**/api/chat-groq', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        const response = 'Testing active Converse speech interruption.';
        await route.fulfill({
            status: 200,
            contentType: 'text/event-stream',
            body: `event: delta\ndata: ${JSON.stringify({ text: response })}\n\nevent: done\ndata: ${JSON.stringify({ success: true, response, provider: 'fixture', completionStatus: 'complete' })}\n\n`
        });
    });

    await page.evaluate(() => {
        const active = new Map();
        window.__speechCancels = 0;
        Object.defineProperty(speechSynthesis, 'speaking', { configurable: true, get: () => active.size > 0 });
        speechSynthesis.cancel = () => {
            window.__speechCancels += 1;
            active.clear();
        };
        speechSynthesis.speak = utterance => {
            active.set(utterance, true);
            setTimeout(() => utterance.onstart?.(), 0);
        };
    });

    // 1. Start Converse Mode and trigger a turn that enters SPEAKING state
    await page.locator('#send-message-btn').click();
    await expect.poll(() => page.evaluate(() => Boolean(window.JarvisSpeechInput?.getState?.().listening))).toBe(true);
    await page.evaluate(() => window.__audioDriver.speakUtterance(650));
    await pressArcReactor(page);

    // No upper window while speaking; rightmost button keeps blinking.
    await expect(page.locator('#voice-recording-bar')).toBeHidden();
    await expect(page.locator('#send-message-btn')).toHaveClass(/is-converse-active/);

    // 2. Tapping reactor halts TTS but stays in Converse; long-press exits.
    await expect.poll(() => page.evaluate(() => window.speechSynthesis.speaking)).toBe(true);
    await page.locator('#send-message-btn').click();
    await expect.poll(() => page.evaluate(() => {
        const s = window.JarvisSpeechInput?.getState?.();
        return Boolean(s?.converseEnabled && !window.isConverseSpeechActive?.());
    })).toBe(true);
    expect(await page.evaluate(() => window.__speechCancels)).toBeGreaterThanOrEqual(1);
    await longPressArcReactor(page);
    await expect.poll(() => page.evaluate(() => window.JarvisSpeechInput?.getState?.().converseEnabled === false)).toBe(true);
    await expect(page.locator('#voice-to-text-btn')).toHaveAttribute('aria-label', 'Voice typing (Dictation)');

    // 3. Mic is dictation again in normal mode and enters VTT cleanly
    await page.locator('#voice-to-text-btn').click();
    await expect.poll(() => page.evaluate(() => {
        const s = window.JarvisSpeechInput?.getState?.();
        return Boolean(s && !s.converseEnabled && s.mode === 'dictation');
    })).toBe(true);
    await expect(page.locator('#voice-recording-bar')).toHaveAttribute('data-mode', 'dictation');
    await expect(page.locator('#voice-recording-bar')).toBeVisible();
    expect(await page.evaluate(() => Boolean(window.isConverseSpeechActive?.()))).toBe(false);

    // Cancel VTT cleanly back to idle
    await page.locator('#voice-bar-delete').click();
    await expect.poll(() => page.evaluate(() => window.JarvisSpeechInput?.getState?.().mode)).toBe('idle');
});


test('Converse preserves interrupted partial reply context and normal-LLM reasoning across mid-reply steering', async ({ page }) => {
    await setupBrowserConverseFixture(page);

    const chatPayloads = [];
    let sttCall = 0;
    const sttScripts = [
        'Explain React state hooks in full detail across a large application.',
        'Actually, uh, I mean switch that to Python decorators instead.'
    ];

    await page.route('**/api/stt', async route => {
        const text = sttScripts[Math.min(sttCall, sttScripts.length - 1)];
        sttCall += 1;
        await route.fulfill({ json: { success: true, text } });
    });

    await page.route('**/api/chat-groq', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        const body = route.request().postDataJSON();
        if (body.intent === 'chat_title') return route.fulfill({ json: { success: true, response: 'Converse Steer' } });
        chatPayloads.push(body);
        const isTurn1 = chatPayloads.length === 1;
        const response = isTurn1
            ? 'React hooks manage local component state starting with useState and side effects with useEffect across multiple render cycles.'
            : 'Python decorators wrap functions cleanly to add behavior like logging or caching without modifying the original function.';
        await route.fulfill({
            status: 200,
            contentType: 'text/event-stream',
            body: `event: delta\ndata: ${JSON.stringify({ text: response })}\n\nevent: done\ndata: ${JSON.stringify({ success: true, response, provider: 'fixture', completionStatus: 'complete' })}\n\n`
        });
    });

    // Mock Web Speech synthesis so Turn 1 stays actively speaking until interrupted
    await page.evaluate(() => {
        const active = new Map();
        Object.defineProperty(speechSynthesis, 'speaking', { configurable: true, get: () => active.size > 0 });
        speechSynthesis.cancel = () => { active.clear(); };
        speechSynthesis.speak = utterance => {
            active.set(utterance, true);
            setTimeout(() => utterance.onstart?.(), 0);
            setTimeout(() => {
                if (!active.has(utterance)) return;
                active.delete(utterance);
                utterance.onend?.();
            }, utterance.text.startsWith('React hooks') ? 5000 : 60);
        };
    });

    await page.locator('#send-message-btn').click();
    await expect.poll(() => page.evaluate(() => Boolean(window.JarvisSpeechInput?.getState?.().listening))).toBe(true);

    // Turn 1: Speak substantive question and enter SPEAKING state
    await page.evaluate(() => window.__audioDriver.speakUtterance(520));
    await pressArcReactor(page);
    await expect(page.locator('#voice-recording-bar')).toBeHidden();
    await expect(page.locator('#send-message-btn')).toHaveClass(/is-converse-active/);
    await expect.poll(() => page.evaluate(() => speechSynthesis.speaking && window.JarvisSpeechInput.getState().monitoringInterruption)).toBe(true);

    // Barge in / steer mid-reply with explicit self-correction cue ('Actually, I mean...')
    await page.waitForTimeout(250);
    await page.evaluate(() => window.__audioDriver.speakUtterance(700, 0, 0, 0.55));
    await pressArcReactor(page);
    await expect.poll(() => chatPayloads.length).toBe(2);

    const turn2 = chatPayloads[1];
    expect(turn2.voiceMode).toBe(true);
    expect(turn2.minimalThinking).not.toBe(true);
    expect(turn2.message).toMatch(/actually/i);
    expect(turn2.message).toMatch(/I mean/i);

    const serializedContext = JSON.stringify({ context: turn2.context || [], structured: turn2.structuredMessages || [] });
    expect(serializedContext).toMatch(/React hooks manage local component state/);
    // Partial reply is kept for steering, but no interruption marker
    // is recorded in history/context (it must never be shown).
    expect(serializedContext).not.toMatch(/Interrupted by user/);

    await expect.poll(() => page.evaluate(() => {
        const s = window.JarvisSpeechInput?.getState?.();
        return Boolean(s?.converseEnabled && s?.listening && !s?.processing);
    })).toBe(true);
});

test('Multi-turn web search preserves follow-up context and Converse speaks cleanly after custom voice fallback', async ({ page }) => {
    await setupBrowserConverseFixture(page);

    const chatRequests = [];
    const searchRequests = [];
    page.on('request', request => {
        if (request.url().endsWith('/api/search') && !request.postDataJSON()?.action) searchRequests.push(request.postDataJSON());
    });
    await page.route('**/api/chat-groq', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        const body = route.request().postDataJSON();
        if (!body.stream || body.intent === 'chat_title') {
            return route.fulfill({ json: { success: true, response: 'Stripe CEO' } });
        }
        chatRequests.push(body);
        const isTurn2 = chatRequests.length >= 2;
        const content = isTurn2
            ? 'Patrick Collison co-founded Stripe with his brother John Collison and lives in San Francisco.'
            : 'Patrick Collison is the CEO of Stripe.';
        const sources = [{ id: 1, title: 'Stripe Profile', url: 'https://example.com/stripe' }];
        const payload = { success: true, response: content, sources, answerStatus: 'complete', verified: true, provenance: 'web_grounded', completionStatus: 'complete' };
        await route.fulfill({
            status: 200,
            contentType: 'text/event-stream',
            body: `event: status\ndata: ${JSON.stringify({ state: 'SEARCHING', stage: 'searching', label: 'Searching…' })}\n\nevent: sources\ndata: ${JSON.stringify({ sources })}\n\nevent: done\ndata: ${JSON.stringify(payload)}\n\n`
        });
    });

    // Simulate a flaky selected voice on the first speak attempt that recovers cleanly via default OS voice
    await page.evaluate(() => {
        window.__spokenVoices = [];
        const injectedVoice = { name: 'Remote Flaky', lang: 'en-US', localService: false };
        window.SpeechSynthesisUtterance = function (text) { this.text = text; this.voice = null; this.lang = 'en-US'; this.rate = 1; this.pitch = 1; this.volume = 1; };
        speechSynthesis.getVoices = () => [injectedVoice];
        speechSynthesis.cancel = () => {};
        speechSynthesis.speak = utterance => {
            window.__spokenVoices.push(utterance.voice ? utterance.voice.name : null);
            if (utterance.voice) {
                setTimeout(() => utterance.onerror?.({ error: 'synthesis-failed' }), 5);
                return;
            }
            window.__spokenLog.push(utterance.text);
            setTimeout(() => utterance.onstart?.(), 0);
            setTimeout(() => utterance.onend?.(), 20);
        };
    });

    await page.evaluate(() => window.setWebSearchMode('force'));

    await page.evaluate(() => window.sendTextInput({ text: 'Who is the CEO of Stripe?', source: 'converse' }));
    await expect.poll(() => chatRequests.length).toBe(1);
    expect(chatRequests[0].webMode).toBe('force');
    expect(chatRequests[0].voiceMode).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__spokenLog.length)).toBeGreaterThanOrEqual(1);

    // Multi-turn follow-up with pronoun reference must still reach the
    // server router with Turn 1 context (not skipped by reference check)
    await page.evaluate(() => window.sendTextInput({ text: 'What about his personal life?', source: 'converse' }));
    await expect.poll(() => chatRequests.length).toBe(2);
    expect(chatRequests[1].message).toBe('What about his personal life?');
    expect(chatRequests[1].webMode).toBe('force');
    expect(JSON.stringify(chatRequests[1].context || [])).toMatch(/Patrick Collison/i);
    await expect.poll(() => page.evaluate(() => window.__spokenLog.some(t => /John Collison|San Francisco/i.test(t)))).toBe(true);
    expect(await page.evaluate(() => window.__spokenVoices.includes(null))).toBe(true);
    expect(searchRequests).toHaveLength(0);
});
