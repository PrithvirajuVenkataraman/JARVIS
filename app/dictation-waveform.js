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
            const targetNoise = Math.min(0.02, Math.max(MIN_NOISE, rms));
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
        const clamped = Math.max(0, Math.min(1, Number(level) || 0));
        levels.copyWithin(0, 1);
        levels[BARS - 1] = clamped > 0 ? clamped : levels[BARS - 1] * 0.65;
        let maxHeight = 0;
        let path = BASELINE;
        for (let bar = 0; bar < BARS; bar++) {
            const amp = clamped > 0 ? levels[bar] : (levels[bar] *= 0.78);
            const height = Math.min(16, 16 * amp);
            if (height > maxHeight) maxHeight = height;
            if (height < 0.75) continue;
            const x = ((bar + 1) * 320 / (BARS + 1)).toFixed(1);
            path += 'M' + x + ' ' + (20 - height).toFixed(1) + 'V' + (20 + height).toFixed(1);
        }
        if (maxHeight < 0.75) {
            levels.fill(0);
            return BASELINE;
        }
        return path;
    };
}

export function createDictationWaveform(path) {
    const motion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
    const waveformPath = createWaveformPath();
    let stopMeter = null;
    let stream = null;
    let pulseTimer = null;
    let pulseLevel = 0;
    let lastRenderedPath = BASELINE;

    function drawLevel(level) {
        if (!path) return;
        const next = waveformPath(level);
        if (next !== lastRenderedPath) {
            path.setAttribute('d', next);
            lastRenderedPath = next;
        }
    }

    function stopPulse() {
        if (pulseTimer) {
            clearInterval(pulseTimer);
            pulseTimer = null;
        }
        pulseLevel = 0;
    }

    function pulse(activity = 0.55) {
        if (!path || stopMeter || motion?.matches) return;
        pulseLevel = Math.max(pulseLevel, Math.min(1, Number(activity) || 0.45));
        if (pulseTimer) return;
        pulseTimer = setInterval(() => {
            if (stopMeter || !path || motion?.matches) { stopPulse(); resetBaseline(); return; }
            drawLevel(pulseLevel);
            pulseLevel *= 0.72;
            if (pulseLevel < 0.02) {
                pulseLevel = 0;
                drawLevel(0);
                stopPulse();
            }
        }, 40);
    }

    function resetBaseline() {
        waveformPath(0);
        lastRenderedPath = BASELINE;
        path?.setAttribute('d', BASELINE);
    }

    function syncMotion() {
        if (motion?.matches) {
            stopPulse();
            stopMeter?.();
            stopMeter = null;
            resetBaseline();
        } else if (stream && !stopMeter) {
            attach(stream);
        }
    }

    function stop() {
        stopPulse();
        stopMeter?.();
        stopMeter = null;
        stream = null;
        motion?.removeEventListener?.('change', syncMotion);
        resetBaseline();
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
        let ctx, source, analyser, silentSink, frame;
        let disposed = false;
        let startedLoop = false;
        const stopGraph = () => {
            if (disposed) return;
            disposed = true;
            if (frame !== undefined) globalThis.cancelAnimationFrame(frame);
            ctx?.removeEventListener?.('statechange', syncLoop);
            try { source?.disconnect(); } catch { /* Node may have been disconnected by the browser. */ }
            try { analyser?.disconnect(); } catch { /* Same cleanup applies to incomplete graphs. */ }
            try { silentSink?.disconnect(); } catch { /* Same cleanup applies to sink gain node. */ }
            if (ctx && ctx.state !== 'closed') void ctx.close().catch(() => {});
            lastRenderedPath = BASELINE;
            path.setAttribute('d', BASELINE);
        };
        stopMeter = stopGraph;
        let syncLoop = () => {};
        try {
            ctx = new AudioContext();
            source = ctx.createMediaStreamSource(input);
            analyser = ctx.createAnalyser();
            analyser.fftSize = 1024;
            source.connect(analyser);
            // Zero-gain sink keeps WebKit/Chromium pulling the analyser graph without audible feedback.
            if (typeof ctx.createGain === 'function' && ctx.destination) {
                silentSink = ctx.createGain();
                silentSink.gain.value = 0;
                analyser.connect(silentSink);
                silentSink.connect(ctx.destination);
            }
            const samples = new Float32Array(analyser.fftSize);
            let byteSamples = null;
            const envelope = createWaveformEnvelope();
            const minFrameMs = 32;
            let last = -Infinity;
            const draw = time => {
                if (disposed) return;
                frame = requestAnimationFrame(draw);
                if (time - last < minFrameMs) return;
                if (typeof analyser.getFloatTimeDomainData === 'function') {
                    try { analyser.getFloatTimeDomainData(samples); } catch { stopGraph(); return; }
                } else if (typeof analyser.getByteTimeDomainData === 'function') {
                    byteSamples ||= new Uint8Array(analyser.fftSize);
                    try { analyser.getByteTimeDomainData(byteSamples); } catch { stopGraph(); return; }
                    for (let i = 0; i < byteSamples.length; i++) samples[i] = (byteSamples[i] - 128) / 128;
                } else {
                    stopGraph();
                    return;
                }
                const elapsed = last === -Infinity ? 33 : (time - last);
                const { level } = envelope(samples, elapsed);
                last = time;
                drawLevel(level);
            };
            syncLoop = () => {
                if (!disposed && !startedLoop && ctx.state === 'running') {
                    startedLoop = true;
                    frame = requestAnimationFrame(draw);
                }
            };
            ctx.addEventListener?.('statechange', syncLoop);
            if (ctx.state === 'running') syncLoop();
            else void ctx.resume().then(syncLoop).catch(() => {});
        } catch { stopGraph(); }
    }

    return { start, stop, pulse };
}
