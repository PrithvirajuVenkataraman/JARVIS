import { test, expect } from '@playwright/test';

test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
        localStorage.setItem('jarvis_permission_intro_v1', 'true');
        Object.defineProperty(navigator, 'userAgent', { configurable: true, value: localStorage.getItem('__test_shared_mic') ? 'Chrome/135.0' : 'JARVIS recognition fixture' });
        window.__recognitions = []; window.__recorders = []; window.__micRequests = 0;
        class Recognition {
            constructor() { window.__recognitions.push(this); }
            start(track) { this.track = track; this.onstart?.(); }
            stop() { this.stopped = true; }
            abort() { this.onend?.(); }
            emit(text, isFinal = true) {
                this.results ||= [];
                const index = this.results.at(-1)?.isFinal ? this.results.length : Math.max(0, this.results.length - 1);
                const result = [{ transcript: text }]; result.isFinal = isFinal; this.results[index] = result;
                this.onresult?.({ resultIndex: index, results: this.results });
            }
        }
        window.SpeechRecognition = window.webkitSpeechRecognition = localStorage.getItem('__test_recorder_only') === 'true' ? undefined : Recognition;
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => {
            window.__micRequests++;
            if (window.__fixtureAudio) return window.__fixtureAudio.destination.stream;
            const track = Object.assign(new EventTarget(), { enabled: true, readyState: 'live', stop() { this.readyState = 'ended'; } });
            window.__lastTrack = track;
            return { active: true, getTracks: () => [track], getAudioTracks: () => [track] };
        } } });
        window.MediaRecorder = class {
            static isTypeSupported(type) { return type === 'audio/webm'; }
            constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm'; window.__recorders.push(this); }
            start() { this.state = 'recording'; }
            stop() { this.state = 'inactive'; queueMicrotask(() => { this.ondataavailable?.({ data: new Blob(['test audio'], { type: this.mimeType }) }); this.onstop?.(); }); }
        };
    });
    await page.route('https://**/*', route => route.abort());
    await page.goto('/'); await page.waitForFunction(() => window.__jarvisModernReady);
});

const finish = page => page.getByRole('button', { name: 'Stop recording and keep text' }).click();

test('desktop Think stays functional as an aligned 44-pixel icon control', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const think = page.getByRole('button', { name: 'Deep Reasoning (Think)' });
    await expect(think).toHaveAttribute('title', 'Think');
    await expect(think).toHaveText('');
    await expect(think.locator('svg')).toBeVisible();
    const metrics = await page.evaluate(() => ['composer-think-btn', 'voice-to-text-btn', 'send-message-btn'].map(id => {
        const { width, height, y, x } = document.getElementById(id).getBoundingClientRect();
        return { width, height, cy: y + height / 2, x };
    }));
    for (const control of metrics) {
        expect(control.width).toBeGreaterThanOrEqual(44);
        expect(control.height).toBeGreaterThanOrEqual(44);
        expect(Math.abs(control.cy - metrics[0].cy)).toBeLessThan(2);
    }
    expect(metrics[2].x - metrics[1].x - metrics[1].width).toBeLessThanOrEqual(4);
    const input = page.locator('#text-input');
    await expect(input).toHaveAttribute('placeholder', 'Ask Jarvis...');
    await think.click();
    await expect(think).toHaveAttribute('aria-pressed', 'true');
    await expect(input).toHaveAttribute('placeholder', 'Ask Jarvis...');
    await expect(page.locator('.composer-mode-chip-think')).toHaveCount(0);
    const thinkGlow = await page.evaluate(() => {
        const btn = document.getElementById('composer-think-btn');
        const svg = btn.querySelector('svg');
        return { bg: getComputedStyle(btn).backgroundColor, filter: getComputedStyle(svg).filter };
    });
    await expect(think).toHaveCSS('background-color', /^rgba\(\d+,\s*\d+,\s*\d+,\s*0\)$/);
    expect(thinkGlow.filter).toContain('drop-shadow');
    const request = page.waitForRequest(req => req.url().endsWith('/api/chat-groq') && req.postDataJSON()?.stream === true);
    await input.fill('Explain a worked example of Gaussian elimination.');
    await input.press('Enter');
    expect((await request).postDataJSON().forceReasoning).toBe(true);
    await expect(page.locator('#request-status')).toHaveText('Response finished.');
    await expect(input).toHaveAttribute('placeholder', 'Ask Jarvis...');
    await expect(page.locator('.composer-mode-chip-think')).toHaveCount(0);
});

test('a browser audio track drives the shared native meter and cancellation releases it', async ({ page }, info) => {
    const hasAudioGraph = await page.evaluate(() => Boolean((globalThis.AudioContext || globalThis.webkitAudioContext)?.prototype.createMediaStreamDestination));
    test.skip(!hasAudioGraph, 'This browser build does not expose the Web Audio stream fixture APIs.');
    const transcriptions = [];
    page.on('request', req => { if (req.url().endsWith('/api/stt')) transcriptions.push(req); });
    await page.evaluate(() => localStorage.setItem('__test_shared_mic', 'true'));
    await page.reload(); await page.waitForFunction(() => window.__jarvisModernReady);
    await page.evaluate(() => document.getElementById('voice-to-text-btn').addEventListener('click', () => {
        const AudioContext = globalThis.AudioContext || globalThis.webkitAudioContext;
        const context = new AudioContext();
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        const destination = context.createMediaStreamDestination();
        oscillator.frequency.value = 205;
        gain.gain.value = 0;
        oscillator.connect(gain).connect(destination);
        oscillator.start();
        void context.resume();
        window.__fixtureAudio = { context, destination, gain };
    }, { once: true, capture: true }));
    const path = page.locator('#voice-recording-waveform');
    const baseline = 'M0 20H320';
    const bars = () => path.evaluate(el => Array.from(el.getAttribute('d').matchAll(/M[\d.]+ ([\d.]+)V([\d.]+)/g), m => m.slice(1).map(Number)));
    const streak = async () => Math.max(0, ...(await bars()).map(([start]) => 20 - start));
    const setGain = value => page.evaluate(value => { window.__fixtureAudio.gain.gain.value = value; }, value);
    await page.locator('#text-input').fill('Typed draft');
    const before = await page.locator('#input-bar-inner').boundingBox();
    await page.locator('#voice-to-text-btn').click();
    await expect(page.getByRole('group', { name: 'Voice typing' })).toBeVisible();
    await expect(page.locator('#text-input')).toBeHidden();
    await expect(page.locator('#voice-bar-timer')).toHaveText(/^00:0\d$/);
    await expect(path).toHaveAttribute('d', baseline);
    await expect.poll(() => page.evaluate(() => window.__recognitions[0]?.track === window.__fixtureAudio?.destination.stream.getAudioTracks()[0])).toBe(true);
    await setGain(.025); await expect.poll(streak).toBeGreaterThan(1);
    const quiet = await streak();
    await setGain(.10); await expect.poll(streak).toBeGreaterThan(quiet + 2);
    const normal = await streak();
    await setGain(.60); await expect.poll(streak).toBeGreaterThan(normal + 2);
    expect(await streak()).toBeLessThanOrEqual(16);
    expect((await bars()).every(([start, end]) => Math.abs(start + end - 40) < .01)).toBe(true);
    await info.attach('dictation-speaking', { body: await page.getByRole('group', { name: 'Voice typing' }).screenshot(), contentType: 'image/png' });
    await setGain(0); await expect(path).toHaveAttribute('d', baseline);
    const silentFrames = await path.evaluate(async element => {
        const frames = [];
        for (let i = 0; i < 8; i++) {
            await new Promise(resolve => requestAnimationFrame(resolve));
            frames.push(element.getAttribute('d'));
        }
        return frames;
    });
    expect(new Set(silentFrames)).toEqual(new Set([baseline]));
    const confirm = page.getByRole('button', { name: 'Stop recording and keep text' });
    await expect(confirm).toBeEnabled();
    const barSend = page.getByRole('button', { name: 'Send dictation' });
    await expect(barSend).toBeEnabled();
    await expect(barSend).toHaveCSS('background-color', 'rgb(56, 189, 248)');
    await expect(barSend.locator('path').first()).toHaveCSS('stroke', 'rgb(8, 47, 73)');
    await setGain(.05); await expect.poll(streak).toBeGreaterThan(1);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(path).toHaveAttribute('d', baseline);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expect.poll(streak).toBeGreaterThan(1);
    await expect(page.locator('#input-bar-inner')).toBeHidden();
    await page.evaluate(() => window.__recognitions[0].emit('Discard this clip.', true));
    await page.getByRole('button', { name: 'Delete recording' }).click();
    await expect(page.locator('#text-input')).toHaveValue('Typed draft');
    expect(await page.evaluate(() => ({ requests: window.__micRequests, track: window.__fixtureAudio.destination.stream.getAudioTracks()[0].readyState }))).toEqual({ requests: 1, track: 'ended' });
    expect(transcriptions).toHaveLength(0);
    await page.evaluate(() => window.__fixtureAudio.context.close());
});

for (const { name, viewport, hasTouch } of [
    { name: 'phone', viewport: { width: 320, height: 640 }, hasTouch: true },
    { name: 'tablet', viewport: { width: 820, height: 1180 }, hasTouch: true },
    { name: 'desktop', viewport: { width: 1440, height: 900 }, hasTouch: false }
]) {
    test.describe(`dictation waveform on ${name}`, () => {
        test.use({ viewport, hasTouch });
        test('moves continuously between the recording controls and settles on silence', async ({ page }, info) => {
            await page.evaluate(() => localStorage.setItem('__test_recorder_only', 'true'));
            await page.addInitScript(() => {
                window.__waveformLevel = 0;
                const node = () => ({ connect() {}, disconnect() {} });
                window.AudioContext = class {
                    state = 'running';
                    destination = {};
                    createMediaStreamSource() { return node(); }
                    createGain() { return { ...node(), gain: { value: 0 } }; }
                    createAnalyser() {
                        return { ...node(), fftSize: 2048, getFloatTimeDomainData(samples) {
                            const envelope = window.__waveformLevel * (0.66 + 0.33 * Math.sin(performance.now() / 67));
                            for (let i = 0; i < samples.length; i++) samples[i] = envelope * Math.sin(i * 0.125);
                        } };
                    }
                    async close() { this.state = 'closed'; }
                };
            });
            await page.reload();
            await page.waitForFunction(() => window.__jarvisModernReady);
            const mic = page.locator('#voice-to-text-btn');
            if (hasTouch) await mic.tap(); else await mic.click();
            const group = page.getByRole('group', { name: 'Voice typing' });
            const wave = group.locator('.voice-bar-waveform');
            const path = wave.locator('#voice-recording-waveform');
            const cancel = group.getByRole('button', { name: 'Delete recording' });
            const confirm = group.getByRole('button', { name: 'Stop recording and keep text' });
            const baseline = 'M0 20H320';
            await expect.poll(() => page.evaluate(() => window.__recorders.length)).toBe(1);
            await expect(path).toHaveAttribute('d', baseline);
            await expect(path).toHaveCSS('opacity', '0');
            const [left, middle, right] = await Promise.all([cancel.boundingBox(), wave.boundingBox(), confirm.boundingBox()]);
            expect(middle.width).toBeGreaterThan(60);
            expect(left.width).toBeGreaterThanOrEqual(44);
            expect(right.width).toBeGreaterThanOrEqual(44);
            expect(left.x + left.width).toBeLessThan(middle.x);
            expect(middle.x + middle.width).toBeLessThan(right.x);
            const timerBox = await group.locator('#voice-bar-timer').boundingBox();
            expect(left.x + left.width).toBeLessThan(timerBox.x);
            expect(timerBox.x + timerBox.width).toBeLessThan(middle.x);
            await expect(group.locator('.voice-bar-waveform-rail')).toHaveCSS('stroke-dasharray', /0\.1px, 7px|0\.1, 7/);
            await page.evaluate(() => { window.__waveformLevel = 0.2; });
            await expect(path).toHaveAttribute('d', /V/);
            const frames = await path.evaluate(async element => {
                const samples = [];
                for (let frame = 0; frame < 12; frame++) {
                    await new Promise(resolve => requestAnimationFrame(resolve));
                    samples.push(element.getAttribute('d'));
                }
                return samples;
            });
            expect(new Set(frames).size).toBeGreaterThan(4);
            await group.screenshot({ path: info.outputPath(`dictation-waveform-${name}.png`) });
            await page.evaluate(() => { window.__waveformLevel = 0; });
            await expect(path).toHaveAttribute('d', baseline);
            await cancel.click();
            await expect(group).toBeHidden();
        });
    });
}

test('recording controls and composer restoration play their entrance transitions', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => {
        window.dictationTransitions = [];
        document.querySelector('#input-bar-container').addEventListener('animationend', event => {
            if (event.animationName === 'voice-bar-enter') window.dictationTransitions.push(event.target.className);
        });
    });
    const input = page.locator('#text-input');
    await input.fill('Keep this draft');
    await page.locator('#voice-to-text-btn').click();
    await expect.poll(() => page.evaluate(() => window.dictationTransitions.some(name => name.includes('voice-recording-bar')))).toBe(true);
    await expect(input).toBeHidden();
    await page.getByRole('button', { name: 'Delete recording' }).click();
    await expect(page.getByRole('group', { name: 'Voice typing' })).toBeHidden();
    await expect(input).toHaveValue('Keep this draft');
    await expect(input).toBeFocused();
});

test('without Web Audio the static indicator works and disconnection releases the draft', async ({ page }) => {
    await page.evaluate(() => localStorage.setItem('__test_recorder_only', 'true'));
    await page.addInitScript(() => { window.AudioContext = window.webkitAudioContext = undefined; });
    await page.reload(); await page.waitForFunction(() => window.__jarvisModernReady);
    const input = page.locator('#text-input');
    await input.fill('Keep this draft.');
    await page.locator('#voice-to-text-btn').click();
    await expect(page.getByRole('button', { name: 'Stop recording and keep text' })).toBeEnabled();
    await expect(page.locator('#voice-recording-waveform')).toHaveAttribute('d', 'M0 20H320');
    await expect(page.locator('.voice-bar-waveform')).toBeVisible();
    await expect(page.locator('#voice-bar-placeholder')).toHaveText('Listening…');
    await expect(page.locator('#speech-input-status')).toHaveText('');
    await expect(input).toHaveAttribute('placeholder', 'Ask Jarvis...');
    await page.evaluate(() => {
        window.__lastTrack.readyState = 'ended';
        window.__lastTrack.dispatchEvent(new Event('ended'));
    });
    await expect(page.getByRole('group', { name: 'Voice typing' })).toBeHidden();
    await expect(page.locator('#speech-input-status')).toContainText('Microphone disconnected');
    await expect(input).toHaveValue('Keep this draft.');
    await expect(input).toBeEditable();
});

test('native dictation preserves the typed prefix and final words after Stop without auto-sending', async ({ page }) => {
    const calls = []; page.on('request', request => { if (request.url().endsWith('/api/chat-groq')) calls.push(request); });
    const prefix = 'keep f(x) [1, 2], ill and ID:';
    const input = page.locator('#text-input'), mic = page.locator('#voice-to-text-btn');
    await input.fill(prefix); await mic.click();
    await expect(mic).toHaveAttribute('aria-pressed', 'true');
    await expect(input).toBeHidden(); await expect(page.getByRole('button', { name: 'Stop recording and keep text' })).toBeEnabled();
    const micGlow = await page.evaluate(() => {
        const btn = document.getElementById('voice-to-text-btn');
        const icon = btn.querySelector('.vtt-mic-icon');
        return { bg: getComputedStyle(btn).backgroundColor, filter: getComputedStyle(icon).filter };
    });
    await expect(mic).toHaveCSS('background-color', /^rgba\(\d+,\s*\d+,\s*\d+,\s*0\)$/);
    expect(micGlow.filter).toContain('drop-shadow');
    await page.evaluate(() => window.__recognitions.at(-1).emit('um hello', false));
    await expect(input).toHaveValue(`${prefix} Hello`);
    await expect(page.locator('#voice-bar-interim')).toHaveText('Hello');
    await finish(page); await expect(mic).toHaveAttribute('aria-pressed', 'false');
    await page.evaluate(() => { const rec = window.__recognitions.at(-1); rec.emit('hello there', true); rec.onend?.(); });
    await expect(input).toHaveValue(`${prefix} Hello there`);
    expect(calls).toHaveLength(0); await expect(page.locator('.chat-row')).toHaveCount(0);
    expect(await page.evaluate(() => window.__recognitions.at(-1).lang)).toBe('en-US');
});

test('voice typing recovers after a missing end, keeps the draft and accepts the next recording', async ({ page }) => {
    const input = page.locator('#text-input');
    const mic = page.locator('#voice-to-text-btn');
    await input.fill('Draft:');
    await mic.click();
    await page.evaluate(() => {
        const rec = window.__recognitions.at(-1);
        rec.emit('first phrase', false);
        rec.onerror({ error: 'aborted' });
    });
    await expect.poll(() => page.evaluate(() => window.__recognitions.length)).toBe(2);
    await page.evaluate(() => window.__recognitions.at(-1).emit('second phrase', false));
    await finish(page);
    await page.evaluate(() => {
        const rec = window.__recognitions.at(-1);
        rec.onresult({ resultIndex: 0, results: [] });
        rec.onend();
    });
    await expect(input).toHaveValue(/^Draft: First phrase second phrase$/iu);
    await mic.click();
    await page.evaluate(() => window.__recognitions.at(-1).emit('another clip'));
    await finish(page);
    await page.evaluate(() => window.__recognitions.at(-1).onend());
    await expect(input).toHaveValue(/^Draft: First phrase second phrase another clip$/iu);
    await expect(mic).toHaveAttribute('aria-busy', 'false');
    await expect(page.locator('.chat-row')).toHaveCount(0);
});

test('manual edits cancel a pending native final result', async ({ page }) => {
    const input = page.locator('#text-input'), mic = page.locator('#voice-to-text-btn');
    await mic.click(); await page.evaluate(() => window.__recognitions.at(-1).emit('temporary words', false));
    await finish(page); await input.fill('My edited text');
    await page.evaluate(() => { const rec = window.__recognitions.at(-1); rec.emit('obsolete final words', true); rec.onend?.(); });
    await expect(input).toHaveValue('My edited text');
});

test('denied microphone permission leaves an honest status and permits a single-click retry', async ({ page }) => {
    const mic = page.locator('#voice-to-text-btn');
    await mic.click(); await page.evaluate(() => window.__recognitions.at(-1).onerror({ error: 'not-allowed' }));
    await expect(mic).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#speech-input-status')).toContainText('permission was denied');
    expect(await page.evaluate(() => window.__micRequests)).toBe(0);
    await mic.click(); await expect(mic).toHaveAttribute('aria-pressed', 'true');
    expect(await page.evaluate(() => window.__recognitions.length)).toBe(2);
    await page.evaluate(() => window.JarvisSpeechInput.stop({ disableConverse: true, cancelled: true }));
});

test('voice typing falls back to transcription when native recognition never starts', async ({ page }) => {
    await page.evaluate(() => { window.SpeechRecognition.prototype.start = function () {}; });
    await page.route('**/api/stt', route => route.fulfill({ json: { success: true, text: 'Speech captured by the recorder.' } }));
    await page.locator('#voice-to-text-btn').click();
    await expect.poll(() => page.evaluate(() => window.__recorders.length), { timeout: 8000 }).toBe(1);
    await finish(page);
    await expect(page.locator('#text-input')).toHaveValue('Speech captured by the recorder.');
    expect(await page.evaluate(() => window.__micRequests)).toBe(1);
});

test('fallback recording releases the mic and writes the transcript only after completion', async ({ page }) => {
    const requests = []; let release;
    const pending = new Promise(resolve => { release = resolve; });
    await page.route('**/api/stt', async route => { requests.push(route.request().postDataJSON()); await pending; await route.fulfill({ json: { success: true, text: 'whisper recognized voice full stop' } }).catch(() => {}); });
    const mic = page.locator('#voice-to-text-btn'), input = page.locator('#text-input');
    await input.fill('Typed prefix:'); await mic.click();
    await page.evaluate(() => window.__recognitions.at(-1).onerror({ error: 'network' }));
    await expect.poll(() => page.evaluate(() => window.__recorders.length)).toBe(1);
    expect(await page.evaluate(() => window.JarvisSpeechInput.getState().mode)).toBe('dictation');
    await finish(page); await expect.poll(() => requests.length).toBe(1);
    await expect(page.locator('#speech-input-status')).toHaveText('Transcribing voice...');
    expect(await page.evaluate(() => window.__lastTrack.readyState)).toBe('ended');
    expect(requests[0].mimeType).toBe('audio/webm'); expect(requests[0].audioBase64).toBeTruthy();
    release(); await expect(input).toHaveValue('Typed prefix: Whisper recognized voice.');
    await expect(page.locator('.chat-row')).toHaveCount(0);
});

test('typing while a fallback transcript is pending preserves the edit and ignores the stale response', async ({ page }) => {
    let release, finished; const pending = new Promise(resolve => { release = resolve; }), done = new Promise(resolve => { finished = resolve; });
    let calls = 0;
    await page.route('**/api/stt', async route => { calls++; await pending; try { await route.fulfill({ json: { success: true, text: 'Obsolete transcript.' } }); } catch {} finally { finished(); } });
    const mic = page.locator('#voice-to-text-btn'), input = page.locator('#text-input');
    await mic.click(); await page.evaluate(() => window.__recognitions.at(-1).onerror({ error: 'network' }));
    await expect.poll(() => page.evaluate(() => window.__recorders.length)).toBe(1);
    await finish(page); await expect.poll(() => calls).toBe(1);
    await page.evaluate(v => { const el=document.getElementById('text-input'); el.value=v; el.dispatchEvent(new Event('input',{bubbles:true})); }, 'Keep this new draft'); release(); await done;
    await expect(input).toHaveValue('Keep this new draft');
    expect(await page.evaluate(() => window.JarvisSpeechInput.getState().transcribing)).toBe(false);
});

test('recognized Unicode is retained without claiming a different recognition language', async ({ page }) => {
    await page.locator('#voice-to-text-btn').click();
    await page.evaluate(() => window.__recognitions.at(-1).emit('வணக்கம் நண்பரே', true));
    await expect(page.locator('#text-input')).toHaveValue('வணக்கம் நண்பரே');
    expect(await page.evaluate(() => window.__recognitions.at(-1).lang)).toBe('en-US');
    await page.evaluate(() => window.JarvisSpeechInput.stop({ disableConverse: true, cancelled: true }));
});

test('Escape and leaving the page cancel capture without sending final recorder chunks', async ({ page }) => {
    const requests = []; page.on('request', request => { if (request.url().endsWith('/api/stt')) requests.push(request); });
    const mic = page.locator('#voice-to-text-btn');
    await mic.click(); await page.keyboard.press('Escape');
    await expect(mic).toHaveAttribute('aria-pressed', 'false');
    await mic.click(); await page.evaluate(() => window.__recognitions.at(-1).onerror({ error: 'network' }));
    await expect.poll(() => page.evaluate(() => window.__recorders.length)).toBe(1);
    await page.evaluate(() => dispatchEvent(new Event('pagehide')));
    await expect(mic).toHaveAttribute('aria-pressed', 'false');
    expect(await page.evaluate(() => window.__lastTrack.readyState)).toBe('ended');
    expect(requests).toHaveLength(0);
});

test('rapid Stop and restart preserves late native final words without duplicating the draft', async ({ page }) => {
    const input = page.locator('#text-input'), mic = page.locator('#voice-to-text-btn');
    await input.fill('Keep this:'); await mic.click();
    await page.evaluate(() => window.__recognitions[0].emit('first', false));
    const stop = await page.evaluate(async () => {
        const start = performance.now(); await window.toggleVoiceToText();
        return { elapsed: performance.now() - start, pressed: document.getElementById('voice-to-text-btn').getAttribute('aria-pressed') };
    });
    expect(stop.elapsed).toBeLessThan(100); expect(stop.pressed).toBe('false');
    await mic.click(); await expect(input).toHaveValue('Keep this: First');
    await page.evaluate(() => { window.__recognitions[0].emit('first thought.', true); window.__recognitions[0].onend?.(); });
    await expect.poll(() => page.evaluate(() => window.__recognitions.length)).toBe(2);
    await page.evaluate(() => window.__recognitions[1].emit('second thought.', true));
    await expect(input).toHaveValue('Keep this: First thought. Second thought.');
    await finish(page); await page.evaluate(() => window.__recognitions[1].onend?.());
    await expect(page.locator('.chat-row')).toHaveCount(0);
});

test('Stop retains the unfinished tail when no final recognition result arrives', async ({ page }) => {
    const input = page.locator('#text-input'), mic = page.locator('#voice-to-text-btn');
    await mic.click();
    await page.evaluate(() => { const rec = window.__recognitions[0]; rec.emit('First thought.', true); rec.emit('second thought', false); });
    await expect(input).toHaveValue('First thought. Second thought');
    await finish(page); await expect(mic).toHaveAttribute('aria-busy', 'false');
    await expect(input).toHaveValue('First thought. Second thought');
});

test('an older Whisper response inserts before newer native words and never replaces them', async ({ page }) => {
    let release; const pending = new Promise(resolve => { release = resolve; }); let calls = 0;
    await page.route('**/api/stt', async route => { calls++; await pending; await route.fulfill({ json: { success: true, text: 'First thought.' } }).catch(() => {}); });
    const input = page.locator('#text-input'), mic = page.locator('#voice-to-text-btn');
    await input.fill('Keep this:'); await mic.click();
    await page.evaluate(() => window.__recognitions[0].onerror({ error: 'network' }));
    await expect.poll(() => page.evaluate(() => window.__recorders.length)).toBe(1);
    await finish(page); await expect.poll(() => calls).toBe(1);
    await mic.click(); await page.evaluate(() => window.__recognitions.at(-1).emit('second thought.', true));
    await expect(input).toHaveValue('Keep this: Second thought.');
    release(); await expect(input).toHaveValue('Keep this: First thought. Second thought.');
    await expect(mic).toHaveAttribute('aria-pressed', 'true');
    await page.evaluate(() => window.JarvisSpeechInput.stop({ cancelled: true }));
});

test('recorder-only browsers retain both recordings when their transcripts finish in reverse order', async ({ page }) => {
    await page.evaluate(() => localStorage.setItem('__test_recorder_only', 'true'));
    await page.reload(); await page.waitForFunction(() => window.__jarvisModernReady);
    const requests = [], release = [];
    await page.route('**/api/stt', async route => {
        const index = requests.length; requests.push(route.request());
        await new Promise(resolve => { release[index] = resolve; });
        await route.fulfill({ json: { success: true, text: index === 0 ? 'First thought.' : 'Second thought.' } }).catch(() => {});
    });
    const input = page.locator('#text-input'), mic = page.locator('#voice-to-text-btn');
    await input.fill('Draft:');
    await mic.click(); await finish(page); await expect.poll(() => requests.length).toBe(1);
    await mic.click(); await finish(page); await expect.poll(() => requests.length).toBe(2);
    release[1](); await expect(input).toHaveValue('Draft: Second thought.');
    release[0](); await expect(input).toHaveValue('Draft: First thought. Second thought.');
    await expect(mic).toHaveAttribute('aria-busy', 'false');
    expect(await page.evaluate(() => window.JarvisSpeechInput.getState().pendingCount)).toBe(0);
});

test('a failed older clip reports its error without switching off the current microphone', async ({ page }) => {
    let release, calls = 0; const pending = new Promise(resolve => { release = resolve; });
    await page.route('**/api/stt', async route => { calls++; await pending; await route.fulfill({ status: 503, json: { success: false, fallbackToBrowser: true } }).catch(() => {}); });
    const mic = page.locator('#voice-to-text-btn'), input = page.locator('#text-input');
    await mic.click(); await page.evaluate(() => window.__recognitions[0].onerror({ error: 'network' }));
    await expect.poll(() => page.evaluate(() => window.__recorders.length)).toBe(1);
    await finish(page); await expect.poll(() => calls).toBe(1); await mic.click();
    await page.evaluate(() => window.__recognitions.at(-1).emit('Keep recording.', true));
    release(); await expect(page.locator('#speech-input-status')).toContainText('temporarily unavailable');
    await expect(mic).toHaveAttribute('aria-pressed', 'true'); await expect(input).toHaveValue('Keep recording.');
    await page.evaluate(() => window.JarvisSpeechInput.stop({ cancelled: true }));
});

test('editing the draft cancels both an old upload and the new native capture', async ({ page }) => {
    let release, calls = 0; const pending = new Promise(resolve => { release = resolve; });
    await page.route('**/api/stt', async route => { calls++; await pending; await route.fulfill({ json: { success: true, text: 'Obsolete first thought.' } }).catch(() => {}); });
    const mic = page.locator('#voice-to-text-btn'), input = page.locator('#text-input');
    await mic.click(); await page.evaluate(() => window.__recognitions[0].onerror({ error: 'network' }));
    await expect.poll(() => page.evaluate(() => window.__recorders.length)).toBe(1);
    await finish(page); await expect.poll(() => calls).toBe(1); await mic.click();
    await page.evaluate(() => window.__recognitions.at(-1).emit('Temporary words.', true));
    await input.evaluate(element => { element.value = 'My edited draft'; element.dispatchEvent(new Event('input', { bubbles: true })); }); release();
    await page.evaluate(() => window.__recognitions.at(-1).emit('Obsolete final words.', true));
    await expect(input).toHaveValue('My edited draft'); await expect(mic).toHaveAttribute('aria-pressed', 'false');
    expect(await page.evaluate(() => window.JarvisSpeechInput.getState().pendingCount)).toBe(0);
});

test('sending typed text while transcription is pending cannot leak the late transcript into the next draft', async ({ page }) => {
    let release, calls = 0; const pending = new Promise(resolve => { release = resolve; });
    await page.route('**/api/stt', async route => { calls++; await pending; await route.fulfill({ json: { success: true, text: 'Obsolete recording.' } }).catch(() => {}); });
    const mic = page.locator('#voice-to-text-btn'), input = page.locator('#text-input');
    await mic.click(); await page.evaluate(() => window.__recognitions[0].onerror({ error: 'network' }));
    await expect.poll(() => page.evaluate(() => window.__recorders.length)).toBe(1);
    await finish(page); await expect.poll(() => calls).toBe(1);
    await page.evaluate(v => { const el=document.getElementById('text-input'); el.value=v; el.dispatchEvent(new Event('input',{bubbles:true})); }, 'Explain how to use substitution to evaluate integrals');
    await page.evaluate(() => document.getElementById('send-message-btn').click()); await expect(page.locator('.assistant-message-text')).toHaveCount(1);
    await input.fill('Fresh unsent draft'); release();
    await expect(input).toHaveValue('Fresh unsent draft');
    expect(await page.evaluate(() => window.JarvisSpeechInput.getState().pendingCount)).toBe(0);
});

test('New chat cancels pending dictation rather than inserting it into the new conversation', async ({ page }) => {
    let release, calls = 0; const pending = new Promise(resolve => { release = resolve; });
    await page.route('**/api/stt', async route => { calls++; await pending; await route.fulfill({ json: { success: true, text: 'Words from the previous chat.' } }).catch(() => {}); });
    const mic = page.locator('#voice-to-text-btn'), input = page.locator('#text-input');
    await mic.click(); await page.evaluate(() => window.__recognitions[0].onerror({ error: 'network' }));
    await expect.poll(() => page.evaluate(() => window.__recorders.length)).toBe(1);
    await finish(page); await expect.poll(() => calls).toBe(1);
    await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
    await page.getByRole('button', { name: 'New chat', exact: true }).click(); release();
    await expect(input).toHaveValue(''); await expect(page.locator('.chat-row')).toHaveCount(0);
    expect(await page.evaluate(() => window.JarvisSpeechInput.getState().pendingCount)).toBe(0);
});

test.describe('touch dictation', () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
    test('phone taps stop and resume dictation while preserving an editable draft', async ({ page }) => {
        const input = page.locator('#text-input'), mic = page.locator('#voice-to-text-btn');
        await mic.tap(); await page.evaluate(() => window.__recognitions[0].emit('First thought.', true));
        await expect(input).toBeHidden(); await page.getByRole('button', { name: 'Stop recording and keep text' }).tap();
        await page.evaluate(() => window.__recognitions[0].onend?.());
        await mic.tap(); await page.evaluate(() => window.__recognitions.at(-1).emit('Second thought.', true));
        await expect(input).toHaveValue('First thought. Second thought.');
        await page.getByRole('button', { name: 'Stop recording and keep text' }).tap(); await page.evaluate(() => window.__recognitions.at(-1).onend?.());
        await expect(mic).toHaveAttribute('aria-pressed', 'false');
        await expect(input).toBeEditable();
    });
});

test('Send waits for the complete voice draft and sends it exactly once', async ({ page }) => {
    let release, calls = 0; const pending = new Promise(resolve => { release = resolve; });
    await page.route('**/api/stt', async route => { calls++; await pending; await route.fulfill({ json: { success: true, text: 'Also include error handling.' } }).catch(() => {}); });
    const sent = [];
    page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/api/chat-groq')) sent.push(request.postDataJSON()); });
    const input = page.locator('#text-input'), mic = page.locator('#voice-to-text-btn');
    await mic.click();
    await page.evaluate(() => { const rec = window.__recognitions[0]; rec.emit('Explain how to write a parser.', true); rec.onerror({ error: 'network' }); });
    await expect.poll(() => page.evaluate(() => window.__recorders.length)).toBe(1);
    await finish(page); await expect.poll(() => calls).toBe(1);
    await page.locator('#send-message-btn').click();
    await expect(page.locator('#send-message-btn')).toBeDisabled();
    await input.press('Enter'); expect(sent).toHaveLength(0);
    release(); await expect.poll(() => sent.filter(body => body.stream).length).toBe(1);
    expect(sent.find(body => body.stream).message).toBe('Explain how to write a parser. Also include error handling.');
    await expect(input).toHaveValue('');
});

test('editing while Send waits cancels that submission and preserves the corrected draft', async ({ page }) => {
    let release, calls = 0; const pending = new Promise(resolve => { release = resolve; });
    await page.route('**/api/stt', async route => { calls++; await pending; await route.fulfill({ json: { success: true, text: 'Obsolete words.' } }).catch(() => {}); });
    const sent = []; page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/api/chat-groq')) sent.push(request); });
    const input = page.locator('#text-input'), mic = page.locator('#voice-to-text-btn');
    await input.fill('Keep this draft:'); await mic.click();
    await page.evaluate(() => window.__recognitions[0].onerror({ error: 'network' }));
    await expect.poll(() => page.evaluate(() => window.__recorders.length)).toBe(1);
    await finish(page); await expect.poll(() => calls).toBe(1); await page.locator('#send-message-btn').click();
    await page.evaluate(v => { const el=document.getElementById('text-input'); el.value=v; el.dispatchEvent(new Event('input',{bubbles:true})); }, 'My corrected unsent draft'); release();
    await expect(input).toHaveValue('My corrected unsent draft');
    await expect(page.locator('#send-message-btn')).toBeEnabled();
    expect(sent).toHaveLength(0);
});



async function installRealAudioConverseDriver(page, sttResponses = []) {
    test.skip(!await page.evaluate(() => Boolean((globalThis.AudioContext || globalThis.webkitAudioContext)?.prototype.createMediaStreamDestination)),
        'This browser build does not expose the Web Audio stream fixture APIs.');
    let sttIdx = 0;
    const sttPayloads = [];
    await page.route('**/api/stt', async route => {
        const body = route.request().postDataJSON();
        sttPayloads.push(body);
        const text = sttResponses[Math.min(sttIdx++, Math.max(0, sttResponses.length - 1))] || 'converse voice turn';
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ success: true, text, language: 'en', latencyMs: 12 })
        });
    });
    await page.evaluate(() => {
        const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
        const origGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        const driverCtx = new Ctx();
        const dest = driverCtx.createMediaStreamDestination();
        // Low ambient floor so AudioWorklet stays alive cleanly
        const keepAliveGain = driverCtx.createGain();
        keepAliveGain.gain.value = 0.0001;
        const keepOsc = driverCtx.createOscillator();
        keepOsc.frequency.value = 120;
        keepOsc.connect(keepAliveGain).connect(dest);
        keepOsc.start();
        const silentSink = driverCtx.createGain();
        silentSink.gain.value = 0;
        keepAliveGain.connect(silentSink).connect(driverCtx.destination);
        document.addEventListener('pointerdown', () => { void driverCtx.resume(); }, { capture: true });
        window.__fixtureAudio = { context: driverCtx, destination: dest };
        window.__converseDriver = {
            ctx: driverCtx,
            dest,
            async playSpeech(durationMs = 450, amplitude = 0.32) {
                if (driverCtx.state === 'suspended') await driverCtx.resume();
                const length = Math.round(driverCtx.sampleRate * (durationMs / 1000));
                const buf = driverCtx.createBuffer(1, length, driverCtx.sampleRate);
                const ch = buf.getChannelData(0);
                for (let i = 0; i < length; i++) {
                    const t = i / driverCtx.sampleRate;
                    const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 4.1 * t);
                    const f0 = 140 + 16 * Math.sin(2 * Math.PI * 1.5 * t);
                    ch[i] = amplitude * env * (0.55 * Math.sin(2 * Math.PI * f0 * t) + 0.3 * Math.sin(2 * Math.PI * f0 * 3.1 * t) + 0.15 * Math.sin(i * 1.7));
                }
                const src = driverCtx.createBufferSource();
                src.buffer = buf;
                src.connect(dest);
                src.start();
            }
        };
        navigator.mediaDevices.getUserMedia = async (...args) => {
            window.__micRequests += 1;
            if (window.__converseDriver) return window.__converseDriver.dest.stream;
            return origGetUserMedia(...args);
        };
    });
    return sttPayloads;
}

async function longPressArcReactor(page) {
    await page.evaluate(() => {
        const btn = document.getElementById('send-message-btn');
        btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, button: 0, pointerId: 7 }));
    });
    await page.waitForTimeout(800);
    await page.evaluate(() => {
        const btn = document.getElementById('send-message-btn');
        btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, isPrimary: true, button: 0, pointerId: 7 }));
        btn.click();
    });
}

test('primary action button morphs between Converse and Send on typing and runs reactor-press voice turns', async ({ page }) => {
    const sendBtn = page.locator('#send-message-btn');
    const input = page.locator('#text-input');
    const liveBar = page.locator('#voice-recording-bar');

    await expect(sendBtn).toBeEnabled();
    await expect(sendBtn).toHaveAttribute('data-mode', 'converse');
    await expect(sendBtn).toHaveAttribute('aria-label', 'Use Voice mode');
    await expect(liveBar).toBeHidden();

    // Typing morphs Converse -> Send automatically
    await input.fill('Draft message');
    await expect(sendBtn).toHaveAttribute('data-mode', 'send');
    await expect(sendBtn).toHaveAttribute('aria-label', 'Send message');
    await expect(sendBtn).toHaveClass(/is-send-ready/);

    // Clearing text morphs Send -> Converse automatically
    await input.fill('');
    await expect(sendBtn).toHaveAttribute('data-mode', 'converse');
    await expect(sendBtn).toHaveAttribute('aria-label', 'Use Voice mode');
    await expect(sendBtn).toBeEnabled();

    const phrases = ['hello converse mode', 'ask a second converse question', 'ask a third converse question'];
    const sttPayloads = await installRealAudioConverseDriver(page, phrases);

    // Clicking Converse when empty starts Voice mode; no upper window,
    // the composer itself transforms.
    await sendBtn.click();
    await expect(sendBtn).toHaveAttribute('aria-label', /long-press to end voice mode/);
    await expect(sendBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(liveBar).toBeHidden();
    await expect(page.locator('#input-bar-inner')).toHaveClass(/is-converse-mode/);
    await expect(page.locator('#converse-arc-reactor')).toHaveCount(0);
    await expect(sendBtn.locator('.arc-reactor-icon')).toBeVisible();
    await expect(page.locator('#speech-input-status')).toHaveText('');
    await expect(input).toHaveAttribute('placeholder', 'Ask Jarvis...');
    await expect(sendBtn).toHaveClass(/is-converse-active/);
    expect(await page.evaluate(() => getComputedStyle(document.getElementById('send-message-btn'), '::before').animationName)).toBe('converse-btn-blink');
    await expect.poll(() => page.evaluate(() => Boolean(window.JarvisSpeechInput?.getState?.().listening))).toBe(true);

    // Typing during Converse does not morph reactor; long-press exits.
    await expect(input).toBeVisible();
    await input.fill('Quick typed note');
    await expect(sendBtn).toHaveAttribute('data-mode', 'converse');
    await expect(sendBtn).toHaveAttribute('aria-label', /long-press to end voice mode/);
    await expect(sendBtn).toHaveClass(/is-converse-active/);
    await input.fill('');
    await expect(sendBtn).toHaveAttribute('data-mode', 'converse');
    await expect(sendBtn).toHaveClass(/is-converse-active/);

    // Emitting speech sends voiceMode: true on the chat stream and keeps Converse enabled afterward
    await page.evaluate(() => {
        window.__spokenTexts = [];
        const synth = window.speechSynthesis;
        if (synth) {
            synth.speak = u => {
                window.__spokenTexts.push(u.text);
                u.onstart?.({ type: 'start' });
                setTimeout(() => u.onend?.({ type: 'end' }), 35);
            };
        }
    });

    for (let i = 0; i < phrases.length; i++) {
        const streamReqPromise = page.waitForRequest(req => req.url().endsWith('/api/chat-groq') && req.postDataJSON()?.stream === true);
        // Allow the 420ms post-TTS echo suppression window to expire before speaking the next turn
        if (i > 0) await page.waitForTimeout(460);
        await page.evaluate(() => window.__converseDriver.playSpeech(420, 0.35));
        await expect.poll(() => page.evaluate(() => Boolean(
            window.JarvisSpeechInput?.getState?.().hasHeldTranscript))).toBe(true);
        expect(await page.locator('.chat-row[data-role="user"]').count()).toBe(i);
        await sendBtn.click();

        const streamReq = await streamReqPromise;
        expect(streamReq.postDataJSON().voiceMode).toBe(true);
        expect(sttPayloads.length).toBeGreaterThanOrEqual(i + 1);
        expect(sttPayloads[i].mimeType).toBe('audio/wav');
        await expect(page.locator('#request-status')).toHaveText('Response finished.');
        await expect.poll(() => page.evaluate(() => window.__spokenTexts.some(t => t.trim().length > 0))).toBe(true);
        await expect.poll(() => page.evaluate(() => {
            const s = window.JarvisSpeechInput?.getState?.();
            return Boolean(s?.converseEnabled && s?.listening && !s?.processing);
        })).toBe(true);
    }
    expect(await page.evaluate(() => window.__micRequests)).toBe(1);
    expect(await page.evaluate(() => window.__recognitions.length)).toBe(0);

    // Adjacent mic mutes/unmutes in Converse, glowing red while muted;
    // the rightmost button keeps blinking either way.
    const micBtn = page.locator('#voice-to-text-btn');
    await micBtn.click();
    await expect(micBtn).toHaveClass(/is-converse-muted/);
    await expect(micBtn).toHaveAttribute('aria-label', 'Unmute microphone');
    await expect(liveBar).toBeHidden();
    expect(await page.evaluate(() => getComputedStyle(document.getElementById('send-message-btn'), '::before').animationName)).toBe('converse-btn-blink');
    await micBtn.click();
    await expect(micBtn).not.toHaveClass(/is-converse-muted/);
    await expect(micBtn).toHaveAttribute('aria-label', 'Mute microphone');

    // Long-press reactor exits Converse; following click is suppressed.
    await longPressArcReactor(page);
    await expect(liveBar).toBeHidden();
    await expect(page.locator('#input-bar-inner')).not.toHaveClass(/is-converse-mode/);
    await expect(micBtn).toHaveAttribute('aria-label', 'Voice typing (Dictation)');
    await expect(sendBtn).toHaveAttribute('data-mode', 'converse');
    await expect(sendBtn).toHaveAttribute('aria-label', 'Use Voice mode');
    await expect(sendBtn).toHaveAttribute('aria-pressed', 'false');
});

test('Converse pauses mic during TTS, recovers quickly when TTS stalls, and completes Turn 2', async ({ page }) => {
    await installRealAudioConverseDriver(page, ['first question with silent tts', 'second turn after watchdog recovery']);
    const sendBtn = page.locator('#send-message-btn');
    await sendBtn.click();
    await expect(sendBtn).toHaveClass(/is-converse-active/);
    await expect.poll(() => page.evaluate(() => Boolean(window.JarvisSpeechInput?.getState?.().listening))).toBe(true);

    // First turn uses a silently hung TTS (never fires onstart/onend; speaking remains false)
    await page.evaluate(() => {
        window.__ttsCalls = 0;
        if (window.speechSynthesis) {
            window.speechSynthesis.speak = () => {
                window.__ttsCalls += 1;
            };
        }
    });

    const req1Promise = page.waitForRequest(req => req.url().endsWith('/api/chat-groq') && req.postDataJSON()?.stream === true);
    await page.evaluate(() => window.__converseDriver.playSpeech(420, 0.35));
    await expect.poll(() => page.evaluate(() => Boolean(
        window.JarvisSpeechInput?.getState?.().hasHeldTranscript))).toBe(true);
    await sendBtn.click();
    await req1Promise;
    await expect(page.locator('#request-status')).toHaveText('Response finished.');
    await expect.poll(() => page.evaluate(() => window.__ttsCalls)).toBeGreaterThan(0);

    // 1.8s onstart watchdog must auto-rearm Turn 2 cleanly (well under old 10s segment stall)
    await expect.poll(async () => page.evaluate(() => {
        const s = window.JarvisSpeechInput?.getState?.();
        return Boolean(s?.converseEnabled && s?.listening && !s?.processing);
    }), { timeout: 4500 }).toBe(true);

    // Allow the 420ms post-TTS echo suppression window to expire before speaking Turn 2
    await page.waitForTimeout(460);

    // Now Turn 2 speech must submit and receive a normal response
    const req2Promise = page.waitForRequest(req => req.url().endsWith('/api/chat-groq') && req.postDataJSON()?.stream === true);
    await page.evaluate(() => window.__converseDriver.playSpeech(420, 0.35));
    await expect.poll(() => page.evaluate(() => Boolean(
        window.JarvisSpeechInput?.getState?.().hasHeldTranscript))).toBe(true);
    await sendBtn.click();
    const req2 = await req2Promise;
    expect(req2.postDataJSON().voiceMode).toBe(true);
    await expect(page.locator('#request-status')).toHaveText('Response finished.');
    await longPressArcReactor(page);
});

test('live web search renders animated circular source logos continuously and holds T-1s after text starts before expanding', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => {
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : (input?.url || '');
            if (url.endsWith('/api/chat-groq') && String(init?.method || 'GET').toUpperCase() === 'POST') {
                const enc = new TextEncoder();
                const stream = new ReadableStream({
                    async start(controller) {
                        const sendEvent = (event, data) => {
                            controller.enqueue(enc.encode('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'));
                        };
                        sendEvent('meta', { provider: 'groq', modelUsed: 'test-model' });
                        const advance = event => new Promise(resolve => window.addEventListener(event, resolve, { once: true }));
                        sendEvent('status', { state: 'SEARCHING', label: 'SEARCHING' });
                        await advance('test:chat-reading');
                        await new Promise(r => setTimeout(r, 250));
                        sendEvent('status', {
                            state: 'SEARCHING',
                            stage: 'reading',
                            label: 'Reading relevant source pages…',
                            readingUrls: [
                                { title: 'Reuters Brief', domain: 'reuters.com', url: 'https://www.reuters.com/world/test' },
                                { title: 'BBC Coverage', domain: 'bbc.com', url: 'https://www.bbc.com/news/test' }
                            ]
                        });
                        await advance('test:chat-sources');
                        sendEvent('sources', {
                            sources: [
                                { id: 1, domain: 'example.com', title: 'Example Reference One', url: 'https://example.com/1' },
                                { id: 2, domain: 'wikipedia.org', title: 'Wikipedia Article Two', url: 'https://en.wikipedia.org/wiki/Test' },
                                { id: 3, domain: 'mozilla.org', title: 'MDN Docs Three', url: 'https://developer.mozilla.org/en-US/' }
                            ]
                        });
                        await new Promise(r => setTimeout(r, 250));
                        sendEvent('delta', { text: 'Live search answer begins streaming smoothly. ' });
                        await advance('test:chat-finish');
                        sendEvent('delta', { text: 'Expanded cards should now be visible.' });
                        sendEvent('done', {
                            response: 'Live search answer begins streaming smoothly. Expanded cards should now be visible.',
                            sources: [
                                { id: 1, domain: 'example.com', title: 'Example Reference One', url: 'https://example.com/1' },
                                { id: 2, domain: 'wikipedia.org', title: 'Wikipedia Article Two', url: 'https://en.wikipedia.org/wiki/Test' },
                                { id: 3, domain: 'mozilla.org', title: 'MDN Docs Three', url: 'https://developer.mozilla.org/en-US/' }
                            ]
                        });
                        controller.close();
                    }
                });
                return new Response(stream, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' }
                });
            }
            return origFetch(input, init);
        };
    });

    await page.evaluate(() => {
        window.__sourceTiming = { textAt: null, cardsAt: null, logosAtText: false };
        const check = () => {
            const timing = window.__sourceTiming;
            const text = document.querySelector('.assistant-message-text')?.textContent || '';
            if (timing.textAt === null && text.includes('Live search answer begins')) {
                timing.textAt = performance.now();
                timing.logosAtText = Boolean(document.querySelector('.research-source-logos-strip.is-animating'))
                    && document.querySelectorAll('.research-source-card').length === 0;
            }
            if (timing.cardsAt === null && document.querySelectorAll('.research-source-card').length > 0) {
                timing.cardsAt = performance.now();
            }
            if (timing.textAt !== null && timing.cardsAt !== null) observer.disconnect();
        };
        const observer = new MutationObserver(check);
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        check();
    });
    await page.locator('#text-input').fill('Explain JavaScript async generators');
    await page.locator('#text-input').press('Enter');

    // Stage 1a: no invented source icons before discovery
    await expect(page.locator('.research-dossier-bar.is-logos-only').first()).toBeVisible();
    await expect(page.locator('.research-source-logo-orb')).toHaveCount(0);
    await expect(page.locator('.research-source-card')).toHaveCount(0);

    // Stage 1b: As soon as readingUrls stream in during SEARCHING, real domain favicon logos appear before sources/done arrive
    await page.evaluate(() => window.dispatchEvent(new Event('test:chat-reading'))); await expect(page.locator('.research-source-logo-orb img.research-source-logo-img[src*="domain=reuters.com"]').first()).toBeVisible({ timeout: 2000 });
    await expect(page.locator('.research-source-logo-orb img.research-source-logo-img[src*="domain=bbc.com"]').first()).toBeVisible();
    await expect(page.locator('.research-source-logos-strip.is-orbiting')).toBeVisible();
    expect(await page.locator('.research-source-logo-orb').first().evaluate(el => getComputedStyle(el).animationName)).toContain('researchLogoOrbit');
    await expect(page.locator('.research-source-card')).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new Event('test:chat-sources')));
    await expect(page.locator('.research-source-card')).toHaveCount(0);

    // Stage 2/3: Record the transition in-page instead of racing Playwright
    // assertions against the 1s hold on a loaded CI runner. The observer
    // proves logos were shown when text started and cards only expanded
    // after the hold; the stream stays open until the test releases it.
    await expect(page.locator('.assistant-message-text').first()).toContainText('Live search answer begins');
    await expect(page.locator('.research-status-pulse')).toHaveCount(0);
    await expect(page.locator('.research-status-header').first()).toContainText('3 Sources Consulted');
    await expect(page.locator('.research-source-card')).toHaveCount(3, { timeout: 3000 });
    await expect(page.locator('.research-source-logos-strip')).toHaveCount(0);
    const timing = await page.evaluate(() => window.__sourceTiming);
    expect(timing.logosAtText).toBe(true);
    expect(timing.textAt).not.toBeNull();
    expect(timing.cardsAt).not.toBeNull();
    expect(timing.cardsAt - timing.textAt).toBeGreaterThanOrEqual(850);
    await page.evaluate(() => window.dispatchEvent(new Event('test:chat-finish')));
    await expect(page.locator('#request-status')).toHaveText('Response finished.');
});

test('bounded live research renders animated circular source logos through SEARCHING and holds T-1s before expanding', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => {
        const origFetch = window.fetch.bind(window);
        const advance = event => new Promise(resolve => window.addEventListener(event, resolve, { once: true }));
        window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : (input?.url || '');
            if (url.endsWith('/api/search')) window.__boundedSearchHits = (window.__boundedSearchHits || 0) + 1;
            if (url.endsWith('/api/chat-groq') && String(init?.method || 'GET').toUpperCase() === 'POST' && JSON.parse(init?.body || '{}').stream) {
                const enc = new TextEncoder();
                const sources = [
                    { id: 1, domain: 'example.com', title: 'Caching Standard Spec', url: 'https://example.com/cache' },
                    { id: 2, domain: 'web.dev', title: 'HTTP Caching Guide', url: 'https://web.dev/http-cache' }
                ];
                const stream = new ReadableStream({
                    async start(controller) {
                        const sendEvent = (event, data) => {
                            controller.enqueue(enc.encode('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'));
                        };
                        sendEvent('meta', { provider: 'fixture', modelUsed: 'fixture' });
                        sendEvent('status', { state: 'SEARCHING', stage: 'searching', label: 'Searching…' });
                        await advance('test:research-reading');
                        sendEvent('status', {
                            state: 'SEARCHING',
                            stage: 'reading',
                            label: 'Reading live sources…',
                            readingUrls: [
                                { title: 'MDN Caching', domain: 'developer.mozilla.org', url: 'https://developer.mozilla.org/cache' },
                                { title: 'Web Dev Cache', domain: 'web.dev', url: 'https://web.dev/http-cache' }
                            ]
                        });
                        await advance('test:research-sources');
                        sendEvent('sources', { sources, provenance: 'web_grounded' });
                        sendEvent('status', { state: 'SEARCHING', stage: 'synthesizing', label: 'Synthesizing…' });
                        await advance('test:research-token');
                        // Server contract is delta { text }: the first delta
                        // must retire Synthesizing and start the 1s consulted
                        // logo hold, not expand the cards immediately.
                        sendEvent('delta', { text: 'Bounded research synthesis ' });
                        await advance('test:research-finish');
                        sendEvent('delta', { text: 'with verified sources.' });
                        sendEvent('done', {
                            response: 'Bounded research synthesis with verified sources [1][2].',
                            sources,
                            provenance: 'web_grounded',
                            answerStatus: 'complete',
                            verified: true
                        });
                        controller.close();
                    }
                });
                return new Response(stream, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' }
                });
            }
            return origFetch(input, init);
        };
    });

    await page.evaluate(() => {
        window.__boundedTiming = { consultedAt: null, cardsAt: null, cardsAtConsulted: null, logosAtConsulted: false };
        const check = () => {
            const timing = window.__boundedTiming;
            const header = document.querySelector('.research-status-header')?.textContent || '';
            if (timing.consultedAt === null && header.includes('2 Sources Consulted')) {
                timing.consultedAt = performance.now();
                timing.cardsAtConsulted = document.querySelectorAll('.research-source-card').length;
                timing.logosAtConsulted = Boolean(document.querySelector('.research-source-logos-strip.is-animating'));
            }
            if (timing.cardsAt === null && document.querySelectorAll('.research-source-card').length > 0) {
                timing.cardsAt = performance.now();
            }
            if (timing.consultedAt !== null && timing.cardsAt !== null) observer.disconnect();
        };
        const observer = new MutationObserver(check);
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        check();
    });
    await page.evaluate(() => window.setWebSearchMode?.('force'));
    await page.locator('#text-input').fill('What is the current weather in Tokyo');
    await page.locator('#text-input').press('Enter');

    await expect(page.locator('.research-dossier-bar.is-logos-only').first()).toBeVisible();
    await expect(page.locator('.research-status-header').first()).toContainText('Searching…');
    await expect(page.locator('.research-source-logo-orb')).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new Event('test:research-reading')));
    await expect(page.locator('.research-status-header').first()).toContainText('Reading live sources…');
    await expect(page.locator('.research-source-logo-orb img.research-source-logo-img[src*="domain=developer.mozilla.org"]').first()).toBeVisible({ timeout: 2000 });
    await expect(page.locator('.research-source-card')).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new Event('test:research-sources')));
    await expect(page.locator('.research-status-header').first()).toContainText('Synthesizing…');
    await expect(page.locator('.research-source-card')).toHaveCount(0);

    // First token: Synthesizing disappears, consulted logos hold for 1s
    // (recorded in-page so a loaded runner cannot race the assertions),
    // then the cards expand while the stream is still open.
    await page.evaluate(() => window.dispatchEvent(new Event('test:research-token')));
    await expect(page.locator('.research-status-header').first()).toContainText('2 Sources Consulted');
    await expect(page.locator('.research-status-pulse')).toHaveCount(0);
    await expect(page.locator('.research-source-card')).toHaveCount(2, { timeout: 3000 });
    await expect(page.locator('.research-source-logos-strip')).toHaveCount(0);
    const timing = await page.evaluate(() => window.__boundedTiming);
    expect(timing.consultedAt).not.toBeNull();
    expect(timing.cardsAt).not.toBeNull();
    expect(timing.cardsAtConsulted).toBe(0);
    expect(timing.logosAtConsulted).toBe(true);
    expect(timing.cardsAt - timing.consultedAt).toBeGreaterThanOrEqual(850);

    await page.evaluate(() => window.dispatchEvent(new Event('test:research-finish')));
    await expect(page.locator('.assistant-message-text').first()).toContainText('Bounded research synthesis');
    await expect(page.locator('.research-source-card')).toHaveCount(2);
    expect(await page.evaluate(() => window.__jarvisResearchStatusActive)).toBe(false);
    const sourcesBelowAnswer = await page.evaluate(() => {
        const text = document.querySelector('.assistant-message-text');
        const bar = document.querySelector('.research-dossier-bar');
        return Boolean(text && bar && (text.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING));
    });
    expect(sourcesBelowAnswer).toBe(true);
    expect(await page.evaluate(() => window.__boundedSearchHits || 0)).toBe(0);
});

test('bounded live research NO_SOURCES renders its label, clears the pulse and flag', async ({ page }) => {
    await page.evaluate(() => {
        const origFetch = window.fetch.bind(window);
        const advance = event => new Promise(resolve => window.addEventListener(event, resolve, { once: true }));
        window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : (input?.url || '');
            if (url.endsWith('/api/search')) window.__noSourcesSearchHits = (window.__noSourcesSearchHits || 0) + 1;
            if (url.endsWith('/api/chat-groq') && String(init?.method || 'GET').toUpperCase() === 'POST' && JSON.parse(init?.body || '{}').stream) {
                const enc = new TextEncoder();
                const stream = new ReadableStream({
                    async start(controller) {
                        const sendEvent = (event, data) => {
                            controller.enqueue(enc.encode('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'));
                        };
                        sendEvent('meta', { provider: 'fixture', modelUsed: 'fixture' });
                        sendEvent('status', { state: 'SEARCHING', stage: 'searching', label: 'Searching…' });
                        await advance('test:research-no-sources');
                        sendEvent('sources', { sources: [], provenance: 'no_sources' });
                        sendEvent('done', {
                            response: 'Live web search did not return usable evidence for this question.',
                            sources: [],
                            provenance: 'no_sources',
                            answerStatus: 'unavailable',
                            verified: false
                        });
                        controller.close();
                    }
                });
                return new Response(stream, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' }
                });
            }
            return origFetch(input, init);
        };
    });
    await page.evaluate(() => window.setWebSearchMode?.('force'));
    await page.locator('#text-input').fill('What is the current weather in Tokyo');
    await page.locator('#text-input').press('Enter');
    await expect(page.locator('.research-status-header').first()).toContainText('Searching…');
    await page.evaluate(() => window.dispatchEvent(new Event('test:research-no-sources')));
    await expect(page.locator('.assistant-message-text').first()).toContainText('did not return usable evidence');
    await expect(page.locator('.research-status-header').first()).toContainText('No live sources found');
    await expect(page.locator('.research-status-pulse')).toHaveCount(0);
    await expect(page.locator('.research-source-card')).toHaveCount(0);
    expect(await page.evaluate(() => window.__jarvisResearchStatusActive)).toBe(false);
    expect(await page.evaluate(() => window.__noSourcesSearchHits || 0)).toBe(0);
});

test('Think mode streams interactive Chain of Thought card, finishes with toggleable Thought summary, and persists across restore', async ({ page }) => {
    await page.evaluate(() => {
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : (input?.url || '');
            if (url.endsWith('/api/chat-groq') && String(init?.method || 'GET').toUpperCase() === 'POST') {
                const body = JSON.parse(init?.body || '{}');
                const enc = new TextEncoder();
                const stream = new ReadableStream({
                    async start(controller) {
                        const sendEvent = (event, data) => {
                            controller.enqueue(enc.encode('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'));
                        };
                        sendEvent('meta', { provider: 'groq', modelUsed: 'openai/gpt-oss-120b', forceReasoning: Boolean(body.forceReasoning) });
                        sendEvent('thinking', { text: 'Step 1: Decompose problem variables.\n' });
                        await new Promise(r => setTimeout(r, 120));
                        sendEvent('thinking', { text: 'Step 2: Verify edge cases and constraints.' });
                        await new Promise(r => setTimeout(r, 120));
                        sendEvent('delta', { text: 'Final verified answer.' });
                        sendEvent('done', {
                            response: 'Final verified answer.',
                            provider: 'groq',
                            modelUsed: 'openai/gpt-oss-120b'
                        });
                        controller.close();
                    }
                });
                return new Response(stream, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' }
                });
            }
            return origFetch(input, init);
        };
    });

    await page.getByRole('button', { name: 'Deep Reasoning (Think)' }).click();
    await page.locator('#text-input').fill('What is 2 plus 2');
    await page.locator('#text-input').press('Enter');

    const thinkingCard = page.locator('.thinking-process-card').first();
    await expect(thinkingCard).toBeVisible();
    await expect(thinkingCard.locator('.thinking-raw-content')).toContainText('Step 1: Decompose problem variables.');

    await expect(page.locator('#request-status')).toHaveText('Response finished.');
    await expect(thinkingCard).toHaveClass(/is-finished/);
    await expect(thinkingCard.locator('.thinking-timer')).toContainText('Thought for');

    // Toggle open & confirm Chain of Thought text is readable
    await thinkingCard.locator('.thinking-header').click();
    await expect(thinkingCard).toHaveClass(/is-expanded/);
    await expect(thinkingCard.locator('.thinking-raw-content')).toContainText('Step 2: Verify edge cases and constraints.');

    // Persist + reload session -> Chain of Thought remains attached
    const sessionId = await page.evaluate(() => {
        window.JarvisPersistence?.flush?.();
        return window.getActiveChatSession().id;
    });
    await page.reload();
    await page.waitForFunction(() => window.__jarvisModernReady === true);
    await page.evaluate(id => window.restoreChatSession(id), sessionId);
    await expect(page.locator('.thinking-process-card .thinking-raw-content').first()).toContainText('Step 1: Decompose problem variables.');
});

test('Converse supports unlimited consecutive voice turns including repeated phrases across 6 turns', async ({ page }) => {
    test.setTimeout(60000);
    const turns = [
        'converse turn one hello',
        'converse turn two follow up',
        'tell me more about that',
        'tell me more about that',
        'converse turn five question',
        'converse turn six wrap up'
    ];
    await installRealAudioConverseDriver(page, turns);
    const sendBtn = page.locator('#send-message-btn');
    await sendBtn.click();
    await expect(sendBtn).toHaveClass(/is-converse-active/);
    await expect.poll(() => page.evaluate(() => Boolean(window.JarvisSpeechInput?.getState?.().listening))).toBe(true);

    await page.evaluate(() => {
        window.__unlimitedTurnsSpoken = 0;
        if (window.speechSynthesis) {
            window.speechSynthesis.speak = u => {
                window.__unlimitedTurnsSpoken += 1;
                u.onstart?.({ type: 'start' });
                setTimeout(() => u.onend?.({ type: 'end' }), 25);
            };
        }
    });

    for (let i = 0; i < turns.length; i++) {
        const reqPromise = page.waitForRequest(req => req.url().endsWith('/api/chat-groq') && req.postDataJSON()?.stream === true);
        // Allow the 420ms post-TTS echo suppression window to expire before speaking the next turn
        if (i > 0) await page.waitForTimeout(460);
        await page.evaluate(() => window.__converseDriver.playSpeech(420, 0.35));
        await expect.poll(() => page.evaluate(() => Boolean(
            window.JarvisSpeechInput?.getState?.().hasHeldTranscript))).toBe(true);
        expect(await page.locator('.chat-row[data-role="user"]').count()).toBe(i);
        await sendBtn.click();
        const req = await reqPromise;
        expect(req.postDataJSON().voiceMode).toBe(true);
        await expect(page.locator('#request-status')).toHaveText('Response finished.');
        await expect.poll(() => page.evaluate(expected => window.__unlimitedTurnsSpoken >= expected, i + 1)).toBe(true);
        await expect.poll(() => page.evaluate(() => {
            const s = window.JarvisSpeechInput?.getState?.();
            return Boolean(s?.converseEnabled && s?.listening && !s?.processing);
        })).toBe(true);
    }

    expect(await page.evaluate(() => window.__micRequests)).toBe(1);
    expect(await page.locator('.chat-row[data-role="user"]').count()).toBe(6);
    await longPressArcReactor(page);
    await expect(sendBtn).not.toHaveClass(/is-converse-active/);
});

test('Web Search Off sends the toggle verbatim and Auto permits an explicit lookup', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const chatRequests = [];
    let searches = 0;
    page.on('request', request => {
        if (request.url().endsWith('/api/search') && !request.postDataJSON()?.action) searches++;
    });
    await page.route('**/api/chat-groq', route => {
        const body = route.request().postDataJSON();
        if (!body?.stream) return route.fulfill({ json: { success: true, response: 'News today' } });
        chatRequests.push(body);
        if (body.webMode === 'off') {
            return route.fulfill({
                contentType: 'text/event-stream',
                body: 'event: done\ndata: {"success":true,"response":"Model-only fixture answer.","completionStatus":"complete"}\n\n'
            });
        }
        const sources = [
            { id: 1, domain: 'reuters.com', title: 'Top News Headlines Today', url: 'https://www.reuters.com/' },
            { id: 2, domain: 'bbc.com', title: 'World Updates Today', url: 'https://www.bbc.com/news' }
        ];
        return route.fulfill({
            contentType: 'text/event-stream',
            body: `event: status\ndata: ${JSON.stringify({ state: 'SEARCHING', stage: 'searching', label: 'Searching…' })}\n\nevent: status\ndata: ${JSON.stringify({ state: 'SEARCHING', stage: 'reading', label: 'Reading live sources…' })}\n\nevent: sources\ndata: ${JSON.stringify({ sources, provenance: 'web_grounded' })}\n\nevent: status\ndata: ${JSON.stringify({ state: 'SEARCHING', stage: 'synthesizing', label: 'Synthesizing…' })}\n\nevent: delta\ndata: ${JSON.stringify({ text: 'Top updates today [1][2].' })}\n\nevent: done\ndata: ${JSON.stringify({ response: 'Top updates today [1][2].', sources, provenance: 'web_grounded', answerStatus: 'complete', verified: true, completionStatus: 'complete' })}\n\n`
        });
    });
    await page.evaluate(() => window.setWebSearchMode('off'));
    await page.locator('#text-input').fill('What is the news today');
    await page.locator('#text-input').press('Enter');
    await expect(page.locator('.assistant-message-text').last()).toContainText('Model-only fixture answer');
    expect(chatRequests.at(-1)?.message).toBe('What is the news today');
    expect(chatRequests.at(-1)?.webMode).toBe('off');
    expect(chatRequests.at(-1)?.preferences.webMode).toBe('off');
    expect(searches).toBe(0);

    await page.evaluate(() => window.setWebSearchMode('auto'));
    await page.locator('#text-input').fill('Search the web for news today');
    await page.locator('#text-input').press('Enter');

    await expect(page.locator('.research-source-card')).toHaveCount(2, { timeout: 5000 });
    await expect(page.locator('.assistant-message-text').last()).toContainText('Top updates today');
    expect(chatRequests.at(-1)?.message).toBe('Search the web for news today');
    expect(chatRequests.at(-1)?.webMode).toBe('auto');
    expect(searches).toBe(0);
});

test('Think mode streams Chain of Thought card for explainer queries and keeps it expanded until stream finishes', async ({ page }) => {
    await page.evaluate(() => {
        window.__capturedChatRequests = [];
        const finishExplainer = new Promise(resolve => { window.__finishThinkExplainer = resolve; });
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : (input?.url || '');
            if (url.endsWith('/api/chat-groq') && String(init?.method || 'GET').toUpperCase() === 'POST') {
                const body = JSON.parse(init?.body || '{}');
                window.__capturedChatRequests.push(body);
                const enc = new TextEncoder();
                const stream = new ReadableStream({
                    async start(controller) {
                        const sendEvent = (event, data) => {
                            controller.enqueue(enc.encode('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'));
                        };
                        sendEvent('meta', { provider: 'gemini', modelUsed: 'gemini-3.6-flash', forceReasoning: Boolean(body.forceReasoning) });
                        sendEvent('thinking', { text: '1. Recall light-dependent reactions and Calvin cycle.' });
                        sendEvent('delta', { text: 'Photosynthesis converts light energy ' });
                        await finishExplainer;
                        sendEvent('delta', { text: 'into chemical energy stored in glucose.' });
                        sendEvent('done', {
                            response: 'Photosynthesis converts light energy into chemical energy stored in glucose.',
                            provider: 'gemini',
                            modelUsed: 'gemini-3.6-flash'
                        });
                        controller.close();
                    }
                });
                return new Response(stream, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' }
                });
            }
            return origFetch(input, init);
        };
    });

    await page.getByRole('button', { name: 'Deep Reasoning (Think)' }).click();
    await page.locator('#text-input').fill('Explain photosynthesis.');
    await page.locator('#text-input').press('Enter');

    const thinkingCard = page.locator('.thinking-process-card').first();
    await expect(thinkingCard).toBeVisible();
    await expect(thinkingCard).toHaveClass(/is-active/);
    await expect(thinkingCard).toHaveClass(/is-expanded/);
    await expect(thinkingCard.locator('.thinking-raw-content')).toContainText('1. Recall light-dependent reactions and Calvin cycle.');

    await page.evaluate(() => window.__finishThinkExplainer());
    await expect(page.locator('#request-status')).toHaveText('Response finished.');
    await expect(thinkingCard).toHaveClass(/is-finished/);
    const reqBody = await page.evaluate(() => window.__capturedChatRequests.find(r => r.intent !== 'chat_title'));
    expect(reqBody?.forceReasoning).toBe(true);
    expect(reqBody?.minimalThinking).toBe(false);
    expect(reqBody?.stream).toBe(true);
});

test('research publisher orbit keeps eight logos in bounds on desktop and mobile, with a reduced-motion layout', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.setViewportSize({ width: 1000, height: 800 });
    await page.evaluate(() => {
        const row = document.createElement('div');
        row.className = 'chat-row';
        row.id = 'orbit-layout-fixture';
        row.dataset.messageId = 'orbit-layout-fixture';
        row.dataset.responseState = 'pending';
        Object.assign(row.style, { position: 'fixed', top: '10px', left: '10px', width: '500px', zIndex: '2000', display: 'block' });
        const bubble = document.createElement('div');
        bubble.className = 'chat-bubble-assistant';
        Object.assign(bubble.style, { width: '100%', maxWidth: 'none' });
        row.append(bubble);
        document.body.append(row);
        const sources = Array.from({ length: 8 }, (_, i) => ({
            id: i + 1, title: 'Publisher ' + (i + 1),
            domain: 'publisher-' + (i + 1) + '.example.org',
            url: 'https://publisher-' + (i + 1) + '.example.org/article'
        }));
        window.renderResearchSourcesBar(row.id, sources, true, { logosOnly: true, phase: 'synthesizing' });
    });
    const strip = page.locator('#orbit-layout-fixture .research-source-logos-strip');
    const logos = strip.locator('.research-source-logo-orb');
    await expect(logos).toHaveCount(8);
    expect(await logos.evaluateAll(nodes => new Set(nodes.map(node => getComputedStyle(node).animationDelay)).size)).toBe(8);
    for (const width of [500, 220, 160]) {
        if (width < 500) await page.setViewportSize({ width: 390, height: 844 });
        const geometry = await strip.evaluate((el, w) => {
            el.closest('.chat-row').style.width = w + 'px';
            const bar = el.closest('.research-dossier-bar');
            const header = bar.querySelector('.research-status-header');
            const nodes = [...el.querySelectorAll('.research-source-logo-orb')];
            const animations = nodes.flatMap(node => node.getAnimations());
            animations.forEach(a => a.pause());
            const overlaps = [];
            let outside = 0;
            let distinct = true;
            for (let i = 0; i < 16; i++) {
                animations.forEach(a => { a.currentTime = 400 * i; });
                const bounds = el.getBoundingClientRect();
                const boxes = nodes.map(node => node.getBoundingClientRect());
                if (new Set(boxes.map(box => Math.round(box.x) + ':' + Math.round(box.y))).size !== 8) distinct = false;
                outside += boxes.filter(box => box.left < bounds.left - 1 || box.right > bounds.right + 1
                    || box.top < bounds.top - 1 || box.bottom > bounds.bottom + 1).length;
                const h = header.getBoundingClientRect();
                overlaps.push(h.right > bounds.left + 1 && h.bottom > bounds.top + 1 && bounds.bottom > h.top + 1);
            }
            return { outside, distinct, overlap: overlaps.some(Boolean), animationCount: animations.length };
        }, width);
        expect(geometry.animationCount).toBe(8);
        expect(geometry.outside, 'orbit overflow at width ' + width).toBe(0);
        expect(geometry.distinct).toBe(true);
        expect(geometry.overlap).toBe(false);
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect.poll(() => logos.evaluateAll(nodes => nodes.every(node => getComputedStyle(node).animationName === 'none'))).toBe(true);
    const reduced = await logos.evaluateAll(nodes => nodes.map(node => {
        const r = node.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    }));
    expect(reduced.every((a, i) => reduced.every((b, j) => i === j || a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top))).toBe(true);
});
