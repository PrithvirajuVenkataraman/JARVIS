const BASELINE = 'M0 20H320';
const BARS = 52;
const MIN_NOISE = 0.0005;
const MAX_NOISE = 0.008;

export function createWaveformEnvelope() {
    let noise = MIN_NOISE;
    let level = 0;
    let speaking = false;
    let previousRms = 0;
    let steadyMs = 0;

    return (samples, elapsedMs) => {
        if (!samples?.length) return { mean: 0, level };
        let mean = 0;
        for (const sample of samples) mean += sample;
        mean /= samples.length;
        let energy = 0;
        for (let i = 0; i < samples.length; i++) energy += (samples[i] - mean) ** 2;
        const rms = Math.sqrt(energy / samples.length);
        const dt = Math.min(80, Math.max(1, elapsedMs));
        const threshold = Math.min(0.009, speaking ? Math.max(0.002, noise * 1.35) : Math.max(0.0025, noise * 1.8));
        speaking = rms > threshold;
        const steadyLowNoise = rms < 0.007 && Math.abs(rms - previousRms) < 0.0005;
        steadyMs = steadyLowNoise ? steadyMs + dt : 0;
        previousRms = rms;
        if (!speaking || steadyMs >= 160) {
            const targetNoise = Math.min(MAX_NOISE, Math.max(MIN_NOISE, rms));
            const calibration = steadyLowNoise && targetNoise > noise ? 130 : 330;
            noise += (targetNoise - noise) * (1 - Math.exp(-dt / calibration));
        }
        const target = speaking ? Math.min(1, Math.sqrt(Math.max(0, rms - noise) / 0.08)) : 0;
        level += (target - level) * (1 - Math.exp(-dt / (target > level ? 14 : 95)));
        if (level < 0.015) level = 0;
        return { mean, level };
    };
}

export function createWaveformPath() {
    const levels = new Float32Array(BARS);
    return level => {
        if (!level) {
            levels.fill(0);
            return BASELINE;
        }
        levels.copyWithin(0, 1);
        levels[BARS - 1] = level;
        let path = BASELINE;
        for (let bar = 0; bar < BARS; bar++) {
            const recent = (bar + 1) / BARS;
            const height = Math.min(16, 16 * (level * recent + Math.min(level, levels[bar]) * (1 - recent)));
            if (height < .75) continue;
            const x = ((bar + 1) * 320 / (BARS + 1)).toFixed(1);
            path += 'M' + x + ' ' + (20 - height).toFixed(1) + 'V' + (20 + height).toFixed(1);
        }
        return path;
    };
}

export function createDictationWaveform(path) {
    const motion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
    let stopMeter = null;
    let stream = null;
    let audioContext = null;
    let resumePromise = null;

    function prepare() {
        const AudioContext = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!path || !AudioContext) return false;
        try {
            if (!audioContext || audioContext.state === 'closed') {
                audioContext = new AudioContext();
                resumePromise = null;
            }
            // Call this directly from the microphone button's click handler.
            // Some mobile browsers reject AudioContext.resume() after getUserMedia resolves.
            if (audioContext.state !== 'running') {
                resumePromise = audioContext.resume().catch(() => false);
            }
            return true;
        } catch {
            return false;
        }
    }

    function stop() {
        stopMeter?.();
        stopMeter = null;
        stream = null;
        motion?.removeEventListener?.('change', syncMotion);
        const context = audioContext;
        audioContext = null;
        resumePromise = null;
        if (context && context.state !== 'closed') void context.close().catch(() => {});
        path?.setAttribute('d', BASELINE);
    }

    function syncMotion() {
        stopMeter?.();
        stopMeter = null;
        if (!motion?.matches) attach(stream);
    }

    function start(input) {
        if (input === stream) return;
        stopMeter?.();
        stopMeter = null;
        stream = input;
        if (!input || !path) {
            path?.setAttribute('d', BASELINE);
            return;
        }
        motion?.addEventListener?.('change', syncMotion);
        if (!audioContext) prepare();
        syncMotion();
    }

    function attach(input) {
        const context = audioContext;
        if (!input || !path || !context || !globalThis.requestAnimationFrame) return;
        let source, analyser, frame;
        let disposed = false;
        const stopGraph = () => {
            if (disposed) return;
            disposed = true;
            if (frame !== undefined) globalThis.cancelAnimationFrame(frame);
            try { source?.disconnect(); } catch { /* The browser may have disconnected this node already. */ }
            try { analyser?.disconnect(); } catch { /* Ignore cleanup of an incomplete graph. */ }
            path.setAttribute('d', BASELINE);
        };
        stopMeter = stopGraph;

        const begin = () => {
            if (disposed || stream !== input || audioContext !== context || context.state !== 'running') return;
            try {
                source = context.createMediaStreamSource(input);
                analyser = context.createAnalyser();
                analyser.fftSize = 1024;
                source.connect(analyser);
                const samples = new Float32Array(analyser.fftSize);
                const envelope = createWaveformEnvelope();
                const waveformPath = createWaveformPath();
                let last = -Infinity;
                let previousPath = BASELINE;
                const draw = time => {
                    if (disposed) return;
                    frame = requestAnimationFrame(draw);
                    if (time - last < 32) return;
                    try { analyser.getFloatTimeDomainData(samples); } catch { stopGraph(); return; }
                    const { level } = envelope(samples, time - last);
                    last = time;
                    const next = waveformPath(level);
                    if (next !== previousPath) path.setAttribute('d', next);
                    previousPath = next;
                };
                frame = requestAnimationFrame(draw);
            } catch {
                stopGraph();
            }
        };

        if (context.state === 'running') {
            begin();
        } else {
            const resume = resumePromise || context.resume();
            resumePromise = resume;
            void resume.then(begin).catch(stopGraph);
        }
    }

    return { prepare, start, stop };
}
