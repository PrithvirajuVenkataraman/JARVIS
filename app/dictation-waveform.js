const BASELINE = 'M0 20H320';
const BARS = 52;
const MIN_NOISE = 0.001;

export function createWaveformEnvelope() {
    let noise = MIN_NOISE;
    let level = 0;
    let speaking = false;
    let previousRms = 0;
    let steadyMs = 0;

    return (samples, elapsedMs) => {
        let mean = 0;
        for (const sample of samples) mean += sample;
        mean /= samples.length;
        let energy = 0;
        for (let i = 0; i < samples.length; i++) energy += (samples[i] - mean) ** 2;
        const rms = Math.sqrt(energy / samples.length);
        const dt = Math.min(80, Math.max(1, elapsedMs));
        const threshold = speaking ? Math.max(0.003, noise * 1.5) : Math.max(0.004, noise * 2.2);
        speaking = rms > threshold;
        const steadyLowNoise = rms < 0.007 && Math.abs(rms - previousRms) < 0.0005;
        steadyMs = steadyLowNoise ? steadyMs + dt : 0;
        previousRms = rms;
        if (!speaking || steadyMs >= 160) {
            const targetNoise = Math.min(0.035, Math.max(MIN_NOISE, rms));
            const calibration = steadyLowNoise && targetNoise > noise ? 130 : 330;
            noise += (targetNoise - noise) * (1 - Math.exp(-dt / calibration));
        }
        const target = speaking ? Math.min(1, Math.sqrt(Math.max(0, rms - noise) / 0.16)) : 0;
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

    function syncMotion() {
        stopMeter?.();
        stopMeter = null;
        if (!motion?.matches) attach(stream);
    }

    function stop() {
        stopMeter?.();
        stopMeter = null;
        stream = null;
        motion?.removeEventListener?.('change', syncMotion);
        path?.setAttribute('d', BASELINE);
    }

    function start(input) {
        if (input === stream) return;
        stop();
        stream = input;
        if (!input || !path) return;
        motion?.addEventListener?.('change', syncMotion);
        syncMotion();
    }

    function attach(input) {
        const AudioContext = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!input || !path || !AudioContext || !globalThis.requestAnimationFrame) return;
        let ctx, source, analyser, frame;
        let disposed = false;
        const stopGraph = () => {
            if (disposed) return;
            disposed = true;
            if (frame !== undefined) globalThis.cancelAnimationFrame(frame);
            try { source?.disconnect(); } catch { /* Node may have been disconnected by the browser. */ }
            try { analyser?.disconnect(); } catch { /* Same cleanup applies to incomplete graphs. */ }
            if (ctx && ctx.state !== 'closed') void ctx.close().catch(() => {});
            path.setAttribute('d', BASELINE);
        };
        stopMeter = stopGraph;
        try {
            ctx = new AudioContext();
            source = ctx.createMediaStreamSource(input);
            analyser = ctx.createAnalyser();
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
            if (ctx.state === 'running') frame = requestAnimationFrame(draw);
            else void ctx.resume().then(() => {
                if (!disposed && ctx.state === 'running') frame = requestAnimationFrame(draw);
            }).catch(stopGraph);
        } catch { stopGraph(); }
    }

    return { start, stop };
}
