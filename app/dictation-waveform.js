const BASELINE = 'M0 20H320';
const BARS = 40;
const BAR_INTERVAL_MS = 24;
const MIN_NOISE = 0.001;

export function createWaveformEnvelope() {
    let noise = MIN_NOISE;
    let level = 0;
    let peakGain = 0.11;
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
        const excess = Math.max(0, rms - noise);
        if (speaking && excess > peakGain) {
            peakGain += (Math.min(0.36, excess) - peakGain) * (1 - Math.exp(-dt / 60));
        } else {
            peakGain += (0.11 - peakGain) * (1 - Math.exp(-dt / 2200));
        }
        peakGain = Math.max(0.11, Math.min(0.36, peakGain));
        const target = speaking ? Math.min(1, Math.sqrt(excess / peakGain)) : 0;
        level += (target - level) * (1 - Math.exp(-dt / (target > level ? 32 : 125)));
        if (level < 0.015) level = 0;
        return { mean, level };
    };
}

export function createWaveformPath() {
    const levels = new Float32Array(BARS);
    let head = 0;
    let phase = 0;
    let previous = 0;
    return (level, elapsedMs = 1000 / 60) => {
        const clamped = Math.max(0, Math.min(1, Number(level) || 0));
        const elapsed = Math.min(BARS * BAR_INTERVAL_MS, Math.max(1, elapsedMs));
        for (let offset = BAR_INTERVAL_MS - phase; offset <= elapsed; offset += BAR_INTERVAL_MS) {
            head = (head + 1) % BARS;
            levels[head] = previous + (clamped - previous) * offset / elapsed;
        }
        phase = (phase + elapsed) % BAR_INTERVAL_MS;
        previous = clamped;

        let path = '';
        for (let bar = 0; bar < BARS; bar++) {
            const distance = BARS - 1 - bar;
            const index = (head + bar + 1) % BARS;
            const sample = levels[index];
            const amplitude = distance ? sample + (levels[(index + 1) % BARS] - sample) * phase / BAR_INTERVAL_MS : clamped;
            // Centre-weighted (Muse-style): middle bars carry the level,
            // edges stay short so the row reads as one voice, not a fence.
            const centreDistance = Math.abs(bar - (BARS - 1) / 2) / ((BARS - 1) / 2);
            const taper = 0.32 + 0.68 * Math.exp(-2.4 * centreDistance * centreDistance);
            const height = 16 * amplitude * taper;
            if (height < 0.55) continue;
            const x = ((bar + 1) * 320 / (BARS + 1)).toFixed(1);
            path += `M${x} ${(20 - height).toFixed(1)}V${(20 + height).toFixed(1)}`;
        }
        return path || BASELINE;
    };
}

export function createDictationWaveform(path) {
    const motion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
    let waveformPath = createWaveformPath();
    let stopMeter = null;
    let meterRunning = false;
    let stream = null;
    let pulseFrame = null;
    let pulseLevel = 0;
    let levelHeld = false;
    let lastRenderedPath = BASELINE;

    function drawLevel(level, elapsedMs) {
        const next = waveformPath(level, elapsedMs);
        if (next !== lastRenderedPath) {
            path.setAttribute('d', next);
            lastRenderedPath = next;
        }
        return next !== BASELINE;
    }

    function stopPulse() {
        if (pulseFrame !== null) {
            globalThis.cancelAnimationFrame?.(pulseFrame);
            pulseFrame = null;
        }
        pulseLevel = 0;
        levelHeld = false;
    }

    // One level loop serves both fallbacks: pulse() is a decaying blip per
    // interim result (iPhone native recognition exposes no stream), while
    // setLevel() holds the latest externally measured level (Converse
    // audio_level RMS) until a newer sample replaces it. A stream analyser,
    // when running, always wins over both.
    function runLevelLoop() {
        if (pulseFrame !== null) return;
        let last;
        const animate = time => {
            const elapsed = last === undefined ? 1000 / 60 : time - last;
            last = time;
            const active = drawLevel(pulseLevel, elapsed);
            if (!levelHeld) {
                pulseLevel *= Math.exp(-elapsed / 120);
                if (pulseLevel < 0.02) pulseLevel = 0;
            }
            pulseFrame = active || pulseLevel > 0 ? globalThis.requestAnimationFrame(animate) : null;
        };
        pulseFrame = globalThis.requestAnimationFrame(animate);
    }

    function pulse(activity = 0.55) {
        if (!path || meterRunning || motion?.matches || !globalThis.requestAnimationFrame) return;
        levelHeld = false;
        pulseLevel = Math.max(pulseLevel, Math.min(1, Number(activity) || 0.45));
        runLevelLoop();
    }

    function setLevel(level = 0) {
        if (!path || meterRunning || motion?.matches || !globalThis.requestAnimationFrame) return;
        levelHeld = true;
        pulseLevel = Math.max(0, Math.min(1, Number(level) || 0));
        runLevelLoop();
    }

    function resetBaseline() {
        waveformPath = createWaveformPath();
        if (lastRenderedPath !== BASELINE) path?.setAttribute('d', BASELINE);
        lastRenderedPath = BASELINE;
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
            // A stub/partial AudioContext must never throw out of cleanup:
            // that once propagated into recorder start as a fake
            // microphone-permission error.
            try { if (ctx && ctx.state !== 'closed') void ctx.close?.()?.catch?.(() => {}); } catch { /* Already closed. */ }
            meterRunning = false;
            if (stopMeter === stopGraph) stopMeter = null;
            resetBaseline();
        };
        stopMeter = stopGraph;
        let syncLoop = () => {};
        try {
            ctx = new AudioContext();
            source = ctx.createMediaStreamSource(input);
            analyser = ctx.createAnalyser();
            analyser.fftSize = 2048;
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
            const minFrameMs = 12;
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
                const elapsed = last === -Infinity ? 1000 / 60 : (time - last);
                const { level } = envelope(samples, elapsed);
                last = time;
                drawLevel(level, elapsed);
            };
            syncLoop = () => {
                if (!disposed && !startedLoop && ctx.state === 'running') {
                    startedLoop = true;
                    meterRunning = true;
                    stopPulse();
                    frame = requestAnimationFrame(draw);
                }
            };
            ctx.addEventListener?.('statechange', syncLoop);
            if (ctx.state === 'running') syncLoop();
            else void ctx.resume?.()?.then?.(syncLoop)?.catch?.(() => {});
        } catch { stopGraph(); }
    }

    return { start, stop, pulse, setLevel };
}
