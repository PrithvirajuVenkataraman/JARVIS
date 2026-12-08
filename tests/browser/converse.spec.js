import { test, expect } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

async function setupBrowserConverseFixture(page, { disableWorklet = false } = {}) {
    await page.addInitScript(({ disableWorklet }) => {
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

        if (disableWorklet && typeof AudioContext !== 'undefined') {
            Object.defineProperty(AudioContext.prototype, 'audioWorklet', {
                configurable: true,
                get() { return undefined; }
            });
        }

        const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
        const driverCtx = new Ctx();
        const dest = driverCtx.createMediaStreamDestination();
        const keepGain = driverCtx.createGain();
        keepGain.gain.value = 0.0001;
        const keepOsc = driverCtx.createOscillator();
        keepOsc.frequency.value = 120;
        keepOsc.connect(keepGain).connect(dest);
        keepOsc.start();

        window.__audioDriver = {
            ctx: driverCtx,
            dest,
            async speakUtterance(durationMs = 420, pauseMs = 0, durationMs2 = 0, amplitude = 0.34) {
                if (driverCtx.state === 'suspended') await driverCtx.resume();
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
    }, { disableWorklet });

    await page.route('https://**/*', route => route.abort());
    await page.goto('/');
    await page.waitForFunction(() => window.__jarvisModernReady);
}

test('Converse Mode sustains 10 hands-free turns with single AudioContext/MediaStream, WAV header checks, and measured latencies', async ({ page }) => {
    test.setTimeout(90000);
    await setupBrowserConverseFixture(page);

    const sttRequests = [];
    await page.route('**/api/stt', async route => {
        const body = route.request().postDataJSON();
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
        if (turn === 4) {
            // Turn 5 tests a 320ms natural mid-sentence pause (< 800ms endpoint threshold)
            await page.evaluate(() => window.__audioDriver.speakUtterance(320, 320, 320, 0.34));
        } else {
            await page.evaluate(() => window.__audioDriver.speakUtterance(400, 0, 0, 0.34));
        }
        const chatReq = await reqPromise;
        expect(chatReq.postDataJSON().voiceMode).toBe(true);
        await expect(page.locator('#request-status')).toHaveText('Response finished.');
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

    await sendBtn.click();
    await expect(sendBtn).not.toHaveClass(/is-converse-active/);
    console.log('Measured Playwright 10-turn Converse metrics:', JSON.stringify({
        turns: 10,
        micAcquisitions: 1,
        audioContextCreations: 1,
        resumptionLatenciesMs: resumptionLatencies,
        sttLatenciesMs: sttLatencies
    }));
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

    // 1. Mute prevents speech from uploading without releasing persistent stream
    await page.locator('#converse-live-mic-btn').click();
    await expect(page.locator('#converse-live-state-label')).toHaveText('Muted');
    await page.evaluate(() => window.__audioDriver.speakUtterance(400, 0, 0, 0.36));
    await page.waitForTimeout(1050);
    expect(sttCount).toBe(0);
    await page.locator('#converse-live-mic-btn').click();
    await expect(page.locator('#converse-live-state-label')).toHaveText('');

    // 2. Speak -> interrupt mid-TTS -> returns directly to LISTENING without losing Converse
    const chatReq = page.waitForRequest(req => req.url().endsWith('/api/chat-groq') && req.postDataJSON()?.stream === true);
    await page.evaluate(() => window.__audioDriver.speakUtterance(400, 0, 0, 0.36));
    await chatReq;
    await expect(page.locator('#converse-live-interrupt-btn')).toBeVisible({ timeout: 5000 });
    await page.locator('#converse-live-interrupt-btn').click();
    await expect.poll(() => page.evaluate(() => {
        const s = window.JarvisSpeechInput?.getState?.();
        return Boolean(s?.converseEnabled && s?.listening && !s?.processing);
    })).toBe(true);

    // 3. Hardware AudioContext suspension where auto-resume is blocked shows #converse-live-resume-btn; clicking restores LISTENING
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
    await expect(page.locator('#converse-live-resume-btn')).toBeVisible({ timeout: 4000 });
    await page.evaluate(() => {
        const session = window.JarvisSpeechInput?.getConverseAudioSession?.();
        const ctx = session?.getAudioContext?.();
        if (ctx && ctx.__restoreResume) ctx.resume = ctx.__restoreResume;
    });
    await page.locator('#converse-live-resume-btn').click();
    await expect(page.locator('#converse-live-resume-btn')).toBeHidden();
    await expect.poll(() => page.evaluate(() => Boolean(window.JarvisSpeechInput?.getState?.().listening))).toBe(true);

    // 4. Switching from Converse -> VTT Dictation disables Converse cleanly
    await page.locator('#voice-to-text-btn').click();
    await expect.poll(() => page.evaluate(() => {
        const s = window.JarvisSpeechInput?.getState?.();
        return s?.mode === 'dictation' && s?.converseEnabled === false;
    })).toBe(true);
    await page.getByRole('button', { name: 'Cancel recording' }).click();
});

test('Converse MediaRecorder fallback completes consecutive turns when AudioWorklet is unavailable', async ({ page }) => {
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
    await expect.poll(() => page.evaluate(() => {
        const s = window.JarvisSpeechInput?.getState?.();
        return Boolean(s?.converseEnabled && s?.listening && s?.pipelineMode === 'mediarecorder');
    })).toBe(true);

    for (let i = 0; i < 2; i++) {
        const reqPromise = page.waitForRequest(req => req.url().endsWith('/api/chat-groq') && req.postDataJSON()?.stream === true);
        await page.evaluate(() => window.__audioDriver.speakUtterance(420, 0, 0, 0.38));
        await reqPromise;
        await expect(page.locator('#request-status')).toHaveText('Response finished.');
        await expect.poll(() => page.evaluate(() => {
            const s = window.JarvisSpeechInput?.getState?.();
            return Boolean(s?.converseEnabled && s?.listening && !s?.processing);
        })).toBe(true);
    }

    expect(sttCalls).toBe(2);
    expect(await page.evaluate(() => window.__micRequests)).toBe(1);
    await sendBtn.click();
    await expect(sendBtn).not.toHaveClass(/is-converse-active/);
});

test('Converse voice cues reuse persistent AudioContext without creating secondary contexts and VAD config updates cleanly', async ({ page }) => {
    await setupBrowserConverseFixture(page);

    await page.evaluate(() => {
        const OriginalAudioContext = window.AudioContext;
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

    await sendBtn.click();
    await expect.poll(() => page.evaluate(() => window.JarvisSpeechInput?.getState?.()?.converseEnabled === false)).toBe(true);
    const afterState = await page.evaluate(() => ({
        creates: window.__appAudioCtxCreates,
        closes: window.__appAudioCtxCloses
    }));
    expect(afterState.creates).toBe(1);
    expect(afterState.closes).toBe(1);
});
