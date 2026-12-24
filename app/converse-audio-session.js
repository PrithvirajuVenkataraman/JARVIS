import {
    CONVERSE_VAD_DEFAULTS,
    createMediaRecorderFallback,
    encodePcm16ToWav,
    validateSpeechSegment
} from './converse-audio-pipeline.js?v=2.4.5';

/**
 * Dedicated Persistent Audio Session Manager for JARVIS Converse Mode.
 * Owns a single long-lived MediaStream, AudioContext, and AudioWorklet (or MediaRecorder fallback)
 * across all turns until Converse Mode is disabled or the page unloads.
 */
export function createConverseAudioSession(options = {}) {
    const workletUrl = options.workletUrl || '/converse-vad-worklet.js?v=2.4.5';
    const acquireMicrophone = options.acquireMicrophone || (async () => {
        try {
            return await navigator.mediaDevices.getUserMedia({
                audio: {
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true
                }
            });
        } catch (err) {
            const name = err?.name || '';
            if (name === 'OverconstrainedError' || name === 'NotSupportedError' || name === 'ConstraintNotSatisfiedError') {
                return await navigator.mediaDevices.getUserMedia({ audio: true });
            }
            throw err;
        }
    });

    const vadConfig = { ...CONVERSE_VAD_DEFAULTS, ...(options.vad || {}) };
    const onSpeechStart = options.onSpeechStart || (() => {});
    const onSpeechTentative = options.onSpeechTentative || (() => {});
    const onSpeechTentativeCancelled = options.onSpeechTentativeCancelled || (() => {});
    const onSpeechCandidate = options.onSpeechCandidate || (() => {});
    const onSpeechCandidateRejected = options.onSpeechCandidateRejected || (() => {});
    const onSpeechSegment = options.onSpeechSegment || (() => {});
    const onSpeechRejected = options.onSpeechRejected || (() => {});
    const onTelemetry = options.onTelemetry || (() => {});
    const onRecoveryRequired = options.onRecoveryRequired || (() => {});
    const onRecovered = options.onRecovered || (() => {});
    const onStreamChanged = options.onStreamChanged || (() => {});
    const onOffline = options.onOffline || (() => {});
    const onUtteranceSnapshot = options.onUtteranceSnapshot || (() => {});
    const onOnline = options.onOnline || (() => {});

    let active = false;
    let sessionToken = 0;
    let audioContext = null;
    let mediaStream = null;
    let sourceNode = null;
    let analyserNode = null;
    let workletNode = null;
    let silentSinkNode = null;
    let recorderFallback = null;
    let pipelineMode = 'none'; // 'worklet' | 'mediarecorder' | 'none'
    let gateOpen = false;
    let interruptible = false;
    let bargeIn = false;
    let previousAudioSessionType = null;
    let audioSessionConfigured = false;

    let trackCleanupFns = [];
    let contextCleanupFns = [];
    let globalCleanupFns = [];
    let recoveryAttempts = 0;
    let workletStallRecoveries = 0;
    let workletDisabled = false;
    let recoveryInFlight = null;
    let recoverySeq = 0;
    let lastTelemetryAt = 0;
    let framesProcessed = 0;
    let stallTimer = null;

    // Lifecycle counters for observability and multi-turn reuse verification
    let acquisitionCount = 0;
    let audioContextCreations = 0;
    let activeStreamId = null;

    function getAudioContextConstructor() {
        return options.AudioContext
            || (typeof window !== 'undefined' ? (window.AudioContext || window.webkitAudioContext) : null)
            || (typeof globalThis !== 'undefined' ? (globalThis.AudioContext || globalThis.webkitAudioContext) : null);
    }

    function configurePlatformAudioSession() {
        try {
            const nav = options.navigatorRef || (typeof navigator !== 'undefined' ? navigator : null);
            if (nav?.audioSession && 'type' in nav.audioSession) {
                if (!audioSessionConfigured) {
                    previousAudioSessionType = nav.audioSession.type || 'auto';
                    audioSessionConfigured = true;
                }
                if (nav.audioSession.type !== 'play-and-record') {
                    nav.audioSession.type = 'play-and-record';
                }
            }
        } catch { /* ignored */ }
    }

    function restorePlatformAudioSession() {
        if (!audioSessionConfigured) return;
        try {
            const nav = options.navigatorRef || (typeof navigator !== 'undefined' ? navigator : null);
            if (nav?.audioSession && 'type' in nav.audioSession) {
                nav.audioSession.type = previousAudioSessionType || 'auto';
            }
        } catch { /* ignored */ }
        audioSessionConfigured = false;
        previousAudioSessionType = null;
    }

    function ensureAudioContextFromGesture() {
        const Ctor = getAudioContextConstructor();
        if (!Ctor) return null;
        if (!audioContext || audioContext.state === 'closed') {
            clearContextListeners();
            audioContext = new Ctor({ latencyHint: 'interactive' });
            audioContextCreations += 1;
            bindAudioContextListeners(audioContext);
        }
        if (audioContext.state === 'suspended' || audioContext.state === 'interrupted') {
            try {
                const res = audioContext.resume?.();
                if (res && typeof res.catch === 'function') res.catch(() => {});
            } catch { /* ignored */ }
        }
        return audioContext;
    }

    function clearTrackListeners() {
        while (trackCleanupFns.length) {
            try { trackCleanupFns.pop()(); } catch { /* ignored */ }
        }
    }

    function clearContextListeners() {
        while (contextCleanupFns.length) {
            try { contextCleanupFns.pop()(); } catch { /* ignored */ }
        }
    }

    function clearGlobalListeners() {
        while (globalCleanupFns.length) {
            try { globalCleanupFns.pop()(); } catch { /* ignored */ }
        }
    }

    function stopStallMonitor() {
        if (stallTimer) {
            clearInterval(stallTimer);
            stallTimer = null;
        }
    }

    function startStallMonitor() {
        stopStallMonitor();
        const stallThresholdMs = Number(options.frameStallMs ?? 3000);
        if (stallThresholdMs <= 0) return;
        stallTimer = setInterval(() => {
            if (!active || !gateOpen || pipelineMode !== 'worklet') return;
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
            if (!audioContext || audioContext.state !== 'running') return;
            if (lastTelemetryAt > 0 && Date.now() - lastTelemetryAt > stallThresholdMs) {
                void handleHealthIssue('worklet_stalled');
            }
        }, Math.max(800, Math.round(stallThresholdMs / 2)));
        if (typeof stallTimer.unref === 'function') stallTimer.unref();
    }

    function bindAudioContextListeners(ctx) {
        if (!ctx || typeof ctx.addEventListener !== 'function') return;
        const onStateChange = () => {
            if (!active || audioContext !== ctx) return;
            if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
                if (typeof document === 'undefined' || document.visibilityState === 'visible') {
                    void handleHealthIssue(`audiocontext_${ctx.state}`);
                }
            }
        };
        ctx.addEventListener('statechange', onStateChange);
        contextCleanupFns.push(() => {
            try { ctx.removeEventListener('statechange', onStateChange); } catch { /* ignored */ }
        });
    }

    function bindStreamAndTrackListeners(stream) {
        clearTrackListeners();
        if (!stream) return;
        const tracks = stream.getAudioTracks ? stream.getAudioTracks() : [];
        try {
            const settings = tracks[0]?.getSettings?.();
            if (settings) {
                onTelemetry({
                    event: 'track_settings',
                    echoCancellation: settings.echoCancellation,
                    noiseSuppression: settings.noiseSuppression,
                    autoGainControl: settings.autoGainControl,
                    sampleRate: settings.sampleRate,
                    channelCount: settings.channelCount
                });
            }
        } catch { /* ignored */ }
        for (const track of tracks) {
            const onEnded = () => {
                if (!active || mediaStream !== stream) return;
                void handleHealthIssue('track_ended');
            };
            let muteCheckTimer = null;
            const onMute = () => {
                if (!active || mediaStream !== stream) return;
                if (track.readyState === 'ended') {
                    void handleHealthIssue('track_ended');
                    return;
                }
                if (muteCheckTimer) clearTimeout(muteCheckTimer);
                muteCheckTimer = setTimeout(() => {
                    muteCheckTimer = null;
                    if (active && mediaStream === stream && gateOpen && !interruptible && track.muted === true) {
                        void handleHealthIssue('track_muted');
                    }
                }, 700);
            };
            const onUnmute = () => {
                if (!active || mediaStream !== stream) return;
                if (gateOpen && audioContext?.state === 'running') {
                    recoveryAttempts = 0;
                    onRecovered({ reason: 'track_unmuted' });
                }
            };
            track.addEventListener?.('ended', onEnded);
            track.addEventListener?.('mute', onMute);
            track.addEventListener?.('unmute', onUnmute);
            trackCleanupFns.push(() => {
                if (muteCheckTimer) { clearTimeout(muteCheckTimer); muteCheckTimer = null; }
                track.removeEventListener?.('ended', onEnded);
                track.removeEventListener?.('mute', onMute);
                track.removeEventListener?.('unmute', onUnmute);
            });
        }
    }

    function bindGlobalLifecycleListeners() {
        clearGlobalListeners();
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            const onVisibility = () => {
                if (!active) return;
                if (document.visibilityState === 'visible') {
                    void verifyAndRepairHealth({ reason: 'visibility_resume', fromVisibility: true });
                }
            };
            document.addEventListener('visibilitychange', onVisibility);
            globalCleanupFns.push(() => document.removeEventListener('visibilitychange', onVisibility));
        }

        const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : null;
        if (md && typeof md.addEventListener === 'function') {
            const onDeviceChange = () => {
                if (!active) return;
                void verifyAndRepairHealth({ reason: 'devicechange' });
            };
            md.addEventListener('devicechange', onDeviceChange);
            globalCleanupFns.push(() => md.removeEventListener('devicechange', onDeviceChange));
        }

        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            const onPageHide = () => {
                teardown('pagehide');
            };
            const onWindowOffline = () => {
                if (active) onOffline();
            };
            const onWindowOnline = () => {
                if (active) onOnline();
            };
            window.addEventListener('pagehide', onPageHide);
            window.addEventListener('beforeunload', onPageHide);
            window.addEventListener('offline', onWindowOffline);
            window.addEventListener('online', onWindowOnline);
            globalCleanupFns.push(() => {
                window.removeEventListener('pagehide', onPageHide);
                window.removeEventListener('beforeunload', onPageHide);
                window.removeEventListener('offline', onWindowOffline);
                window.removeEventListener('online', onWindowOnline);
            });
        }
    }

    function disconnectProcessingNodes() {
        if (recorderFallback) {
            try { recorderFallback.dispose(); } catch { /* ignored */ }
            recorderFallback = null;
        }
        if (workletNode) {
            try { workletNode.port?.postMessage({ type: 'dispose' }); } catch { /* ignored */ }
            try { workletNode.disconnect(); } catch { /* ignored */ }
            workletNode = null;
        }
        if (analyserNode) {
            try { analyserNode.disconnect(); } catch { /* ignored */ }
            analyserNode = null;
        }
        if (sourceNode) {
            try { sourceNode.disconnect(); } catch { /* ignored */ }
            sourceNode = null;
        }
        if (silentSinkNode) {
            try { silentSinkNode.disconnect(); } catch { /* ignored */ }
            silentSinkNode = null;
        }
        pipelineMode = 'none';
    }

    function handleCompletedSegment(segment) {
        if (!active || !gateOpen) return;
        const validation = validateSpeechSegment(segment, vadConfig);
        if (!validation.valid) {
            onSpeechRejected({ reason: validation.reason, durationMs: validation.durationMs });
            return;
        }

        let payloadBlob = segment.blob || null;
        let mimeType = segment.mimeType || 'audio/wav';
        if (segment.pcm16 && !payloadBlob) {
            const encoded = encodePcm16ToWav(segment.pcm16, segment.sampleRate || 16000);
            payloadBlob = encoded.blob;
            mimeType = encoded.mimeType;
            onSpeechSegment({
                blob: payloadBlob,
                wavBytes: encoded.bytes,
                mimeType,
                durationMs: encoded.durationMs,
                voicedMs: validation.voicedMs,
                peak: validation.peak,
                rms: validation.rms,
                voicedRmsP70: segment.voicedRmsP70,
                voicedRmsP90: segment.voicedRmsP90,
                nearFrames: segment.nearFrames,
                candidateState: segment.candidateState,
                userLevelRms: segment.userLevelRms,
                nearFieldMode: segment.nearFieldMode
            });
            return;
        }

        onSpeechSegment({
            blob: payloadBlob,
            mimeType,
            durationMs: validation.durationMs,
            voicedMs: validation.voicedMs,
            voicedRmsP70: segment.voicedRmsP70,
            voicedRmsP90: segment.voicedRmsP90,
            nearFrames: segment.nearFrames,
            candidateState: segment.candidateState,
            userLevelRms: segment.userLevelRms,
            nearFieldMode: segment.nearFieldMode
        });
    }

    async function buildAudioPipeline(stream, ctx, expectedToken) {
        if (!active || expectedToken !== sessionToken) return false;
        disconnectProcessingNodes();

        if (!ctx || typeof ctx.createMediaStreamSource !== 'function') {
            throw new Error('Web Audio API is unavailable for Converse capture.');
        }

        sourceNode = ctx.createMediaStreamSource(stream);
        analyserNode = typeof ctx.createAnalyser === 'function' ? ctx.createAnalyser() : null;
        if (analyserNode) {
            analyserNode.fftSize = 1024;
            analyserNode.smoothingTimeConstant = 0.25;
            sourceNode.connect(analyserNode);
        }

        // Silent zero-gain sink keeps Web Audio graph clocked cleanly in Chrome/Safari without speaker feedback.
        if (typeof ctx.createGain === 'function' && ctx.destination) {
            silentSinkNode = ctx.createGain();
            silentSinkNode.gain.value = 0;
            if (analyserNode) analyserNode.connect(silentSinkNode);
            silentSinkNode.connect(ctx.destination);
        }

        const WorkletCtor = options.AudioWorkletNode
            || (typeof AudioWorkletNode !== 'undefined' ? AudioWorkletNode : null);
        const canTryWorklet = options.forceRecorderFallback !== true
            && !workletDisabled
            && Boolean(ctx.audioWorklet && typeof ctx.audioWorklet.addModule === 'function' && WorkletCtor);

        if (canTryWorklet) {
            try {
                if (!ctx.__jarvisConverseWorkletLoaded) {
                    await ctx.audioWorklet.addModule(workletUrl);
                    ctx.__jarvisConverseWorkletLoaded = true;
                }
                if (!active || expectedToken !== sessionToken) return false;

                workletNode = new WorkletCtor(ctx, 'converse-vad-processor', {
                    numberOfInputs: 1,
                    numberOfOutputs: 1,
                    channelCount: 1,
                    processorOptions: {
                        sourceSampleRate: ctx.sampleRate || 48000,
                        gateOpen,
                        interruptible,
                        ...vadConfig
                    }
                });

                workletNode.port.onmessage = event => {
                    if (!active || expectedToken !== sessionToken) return;
                    const msg = event?.data;
                    if (!msg || typeof msg !== 'object') return;
                    if (msg.type === 'telemetry') {
                        lastTelemetryAt = Date.now();
                        workletStallRecoveries = 0;
                        framesProcessed = msg.framesProcessed || framesProcessed + 1;
                        onTelemetry(msg);
                    } else if (msg.type === 'speech-tentative') {
                        if (gateOpen && (interruptible || bargeIn)) onSpeechTentative(msg);
                    } else if (msg.type === 'speech-tentative-cancelled') {
                        if (gateOpen) onSpeechTentativeCancelled(msg);
                    } else if (msg.type === 'speech-candidate') {
                        if (gateOpen) onSpeechCandidate(msg);
                    } else if (msg.type === 'speech-candidate-rejected') {
                        if (gateOpen) onSpeechCandidateRejected(msg);
                    } else if (msg.type === 'speech-start') {
                        if (gateOpen) onSpeechStart(msg);
                    } else if (msg.type === 'utterance-snapshot') {
                        onUtteranceSnapshot(msg);
                    } else if (msg.type === 'speech-segment') {
                        handleCompletedSegment(msg);
                    } else if (msg.type === 'speech-rejected' || msg.type === 'speech-cancelled') {
                        // A manual flush of a too-short utterance resets the
                        // worklet without a segment; surface it as a rejection
                        // so preview/timer state cannot hang on a dead clip.
                        onSpeechRejected(msg.type === 'speech-cancelled' ? { reason: 'speech_cancelled' } : msg);
                    }
                };

                sourceNode.connect(workletNode);
                if (silentSinkNode) workletNode.connect(silentSinkNode);
                pipelineMode = 'worklet';
                lastTelemetryAt = Date.now();
                startStallMonitor();
                return true;
            } catch (workletErr) {
                console.warn('[ConverseAudioSession] AudioWorklet init failed, using MediaRecorder fallback:', workletErr?.message || workletErr);
                workletDisabled = true;
                if (workletNode) {
                    try { workletNode.disconnect(); } catch { /* ignored */ }
                    workletNode = null;
                }
            }
        }

        recorderFallback = createMediaRecorderFallback({
            ...vadConfig,
            getVadConfig: () => vadConfig,
            stream,
            audioContext: ctx,
            analyserNode,
            MediaRecorder: options.MediaRecorder,
            onSpeechStart: info => {
                if (active && expectedToken === sessionToken && gateOpen) onSpeechStart(info);
            },
            onSpeechTentative: info => {
                if (active && expectedToken === sessionToken && gateOpen && (interruptible || bargeIn)) onSpeechTentative(info);
            },
            onSpeechTentativeCancelled: info => {
                if (active && expectedToken === sessionToken && gateOpen) onSpeechTentativeCancelled(info);
            },
            onSpeechCandidate: info => {
                if (active && expectedToken === sessionToken && gateOpen) onSpeechCandidate(info);
            },
            onSpeechCandidateRejected: info => {
                if (active && expectedToken === sessionToken && gateOpen) onSpeechCandidateRejected(info);
            },
            onSpeechRejected: info => {
                if (active && expectedToken === sessionToken && gateOpen) onSpeechRejected(info);
            },
            onSegment: segment => {
                if (active && expectedToken === sessionToken) handleCompletedSegment(segment);
            },
            onTelemetry: info => {
                if (!active || expectedToken !== sessionToken) return;
                lastTelemetryAt = Date.now();
                framesProcessed += 1;
                onTelemetry(info);
            },
            onError: err => {
                if (active && expectedToken === sessionToken) {
                    void handleHealthIssue(err?.code || 'recorder_error');
                }
            }
        });

        const started = recorderFallback.start();
        if (!started) {
            throw new Error('Neither AudioWorklet nor MediaRecorder fallback is supported in this browser.');
        }
        recorderFallback.setGate(gateOpen, { interruptible });
        pipelineMode = 'mediarecorder';
        lastTelemetryAt = Date.now();
        return true;
    }

    async function handleHealthIssue(reason) {
        if (!active) return false;
        return verifyAndRepairHealth({ reason });
    }

    async function verifyAndRepairHealth({ reason = 'health_check', fromGesture = false, fromVisibility = false } = {}) {
        if (!active) return false;
        if (recoveryInFlight) return recoveryInFlight;

        const tokenAtStart = sessionToken;
        const myRecoverySeq = ++recoverySeq;
        let settled = false;
        const task = (async () => {
            try {
                configurePlatformAudioSession();
                const ctx = audioContext && audioContext.state !== 'closed'
                    ? audioContext
                    : (fromGesture ? ensureAudioContextFromGesture() : null);

                if (!ctx) {
                    onRecoveryRequired({
                        reason: 'audiocontext_unavailable',
                        message: 'Tap to resume voice session.'
                    });
                    return false;
                }

                if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
                    try {
                        await Promise.race([
                            ctx.resume(),
                            new Promise((_, reject) => setTimeout(() => reject(new Error('resume_timeout')), 1200))
                        ]);
                    } catch { /* ignored */ }
                }

                if (!active || tokenAtStart !== sessionToken) return false;

                if (ctx.state !== 'running') {
                    onRecoveryRequired({
                        reason: reason || `audiocontext_${ctx.state}`,
                        message: 'Audio paused by your browser. Tap to Resume voice.'
                    });
                    return false;
                }

                let tracks = mediaStream?.getAudioTracks?.() || [];
                if (mediaStream?.active && tracks.length > 0 && tracks.every(t => t.readyState === 'live' && t.muted === true) && gateOpen && !interruptible) {
                    await new Promise(resolve => setTimeout(resolve, 250));
                    if (!active || tokenAtStart !== sessionToken) return false;
                    tracks = mediaStream?.getAudioTracks?.() || [];
                }
                const hasLiveTrack = Boolean(mediaStream?.active && tracks.some(t => t.readyState === 'live' && t.muted !== true));

                if (!hasLiveTrack) {
                    if (!fromGesture && !fromVisibility && recoveryAttempts >= 2) {
                        onRecoveryRequired({
                            reason: reason || 'microphone_lost',
                            message: 'Microphone disconnected. Tap to Resume voice.'
                        });
                        return false;
                    }
                    recoveryAttempts += 1;
                    try {
                        const freshStream = await acquireMicrophone();
                        if (!active || tokenAtStart !== sessionToken) {
                            freshStream?.getTracks?.().forEach(t => t.stop());
                            return false;
                        }
                        if (mediaStream && mediaStream !== freshStream) {
                            clearTrackListeners();
                            try { mediaStream.getTracks().forEach(t => t.stop()); } catch { /* ignored */ }
                        }
                        mediaStream = freshStream;
                        acquisitionCount += 1;
                        activeStreamId = freshStream.id || `stream_${acquisitionCount}`;
                        bindStreamAndTrackListeners(freshStream);
                        onStreamChanged(freshStream);
                        await buildAudioPipeline(freshStream, ctx, tokenAtStart);
                    } catch (err) {
                        onRecoveryRequired({
                            reason: err?.name || reason || 'mic_reacquire_failed',
                            message: 'Microphone needs attention. Tap to Resume voice.'
                        });
                        return false;
                    }
                }

                if (reason === 'worklet_stalled' && pipelineMode === 'worklet' && !workletDisabled) {
                    workletStallRecoveries += 1;
                    if (workletStallRecoveries >= 2) {
                        workletDisabled = true;
                        await buildAudioPipeline(mediaStream, ctx, tokenAtStart);
                    }
                }
                lastTelemetryAt = Date.now();
                recoveryAttempts = 0;
                if (pipelineMode === 'worklet' && workletNode) {
                    workletNode.port.postMessage({ type: 'gate', open: gateOpen, interruptible, preserveSpeech: true });
                } else if (pipelineMode === 'mediarecorder' && recorderFallback) {
                    if (reason !== 'speech_finished' && reason !== 'post_turn_health') {
                        recorderFallback.setGate(gateOpen, { interruptible });
                    }
                }
                onRecovered({ reason });
                return true;
            } finally {
                settled = true;
                if (recoverySeq === myRecoverySeq) {
                    recoveryInFlight = null;
                }
            }
        })();

        if (!settled) {
            recoveryInFlight = task;
        }
        return task;
    }

    /**
     * Initiates microphone acquisition and AudioContext activation synchronously
     * within the initial user gesture call stack.
     */
    function activateFromGesture(activateOpts = {}) {
        const myToken = ++sessionToken;
        active = true;
        gateOpen = activateOpts.startOpen !== false;
        recoveryAttempts = 0;
        workletStallRecoveries = 0;
        workletDisabled = false;
        framesProcessed = 0;

        configurePlatformAudioSession();
        const ctx = ensureAudioContextFromGesture();
        let micPromise;
        try {
            micPromise = Promise.resolve(acquireMicrophone());
        } catch (syncErr) {
            micPromise = Promise.reject(syncErr);
        }
        bindGlobalLifecycleListeners();

        return (async () => {
            try {
                if (!ctx) {
                    throw Object.assign(new Error('Web Audio API unavailable.'), { name: 'NotSupportedError' });
                }
                const stream = await micPromise;
                if (!active || myToken !== sessionToken) {
                    try { stream?.getTracks?.().forEach(t => t.stop()); } catch { /* ignored */ }
                    return { ok: false, cancelled: true };
                }

                mediaStream = stream;
                acquisitionCount += 1;
                activeStreamId = stream?.id || `stream_${acquisitionCount}`;
                bindStreamAndTrackListeners(stream);
                onStreamChanged(stream);

                if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
                    try { await ctx.resume(); } catch { /* ignored */ }
                }

                await buildAudioPipeline(stream, ctx, myToken);
                if (!active || myToken !== sessionToken) return { ok: false, cancelled: true };

                if (ctx.state !== 'running') {
                    onRecoveryRequired({
                        reason: `audiocontext_${ctx.state}`,
                        message: 'Audio requires activation. Tap to Resume voice.'
                    });
                }

                return {
                    ok: true,
                    mode: pipelineMode,
                    audioContextState: ctx.state,
                    streamId: activeStreamId
                };
            } catch (err) {
                if (active && myToken === sessionToken) {
                    teardown('activation_failed');
                }
                return { ok: false, error: err };
            }
        })();
    }

    function setGate(open, opts = {}) {
        gateOpen = Boolean(open);
        interruptible = gateOpen && opts.interruptible === true;
        bargeIn = gateOpen && (opts.bargeIn === true || opts.bargeIn === 'thinking');
        if (gateOpen) lastTelemetryAt = Date.now();
        const suppressMs = Number(opts.echoSuppressionMs ?? 0);
        if (pipelineMode === 'worklet' && workletNode) {
            try {
                workletNode.port.postMessage({
                    type: 'gate',
                    open: gateOpen,
                    echoSuppressionMs: suppressMs,
                    interruptible,
                    bargeIn,
                    preserveSpeech: opts.preserveSpeech === true
                });
            } catch { /* ignored */ }
        } else if (pipelineMode === 'mediarecorder' && recorderFallback) {
            recorderFallback.setGate(gateOpen, { echoSuppressionMs: suppressMs, interruptible, bargeIn });
        }
    }

    function flushSpeech() {
        if (pipelineMode === 'worklet' && workletNode) {
            try { workletNode.port.postMessage({ type: 'flush' }); } catch { /* ignored */ }
        } else if (pipelineMode === 'mediarecorder' && recorderFallback) {
            recorderFallback.flush();
        }
    }

    function resumeFromGesture() {
        if (!active) return Promise.resolve(false);
        configurePlatformAudioSession();
        ensureAudioContextFromGesture();
        return verifyAndRepairHealth({ reason: 'user_gesture_resume', fromGesture: true });
    }

    function teardown(reason = 'manual') {
        sessionToken += 1;
        active = false;
        gateOpen = false;
        interruptible = false;
        recoveryInFlight = null;
        stopStallMonitor();
        clearTrackListeners();
        clearContextListeners();
        clearGlobalListeners();
        disconnectProcessingNodes();

        if (mediaStream) {
            try { mediaStream.getTracks().forEach(t => t.stop()); } catch { /* ignored */ }
            mediaStream = null;
            activeStreamId = null;
            onStreamChanged(null);
        }

        if (audioContext) {
            try { audioContext.close?.(); } catch { /* ignored */ }
            audioContext = null;
        }

        restorePlatformAudioSession();
        return reason;
    }

    function getHealthSnapshot() {
        const tracks = mediaStream?.getAudioTracks?.() || [];
        const primaryTrack = tracks[0] || null;
        return {
            active,
            gateOpen,
            pipelineMode,
            streamActive: Boolean(mediaStream?.active),
            streamId: activeStreamId,
            trackReadyState: primaryTrack?.readyState || 'none',
            trackMuted: Boolean(primaryTrack?.muted),
            audioContextState: audioContext?.state || 'none',
            acquisitionCount,
            audioContextCreations,
            framesProcessed,
            recoveryAttempts
        };
    }

    function setTtsReference(info = {}) {
        if (pipelineMode === 'mediarecorder' && recorderFallback?.setTtsReference) {
            return recorderFallback.setTtsReference(info);
        }
        if (pipelineMode === 'worklet' && workletNode) {
            try {
                workletNode.port.postMessage({
                    type: 'tts-reference',
                    active: Boolean(info.active),
                    ducked: Boolean(info.ducked),
                    rms: Number.isFinite(info.rms) ? Math.max(0, Math.min(1, Number(info.rms))) : 0
                });
                return true;
            } catch { /* ignored */ }
        }
        return false;
    }

    function updateVadConfig(partial = {}) {
        if (!partial || typeof partial !== 'object') return vadConfig;
        if (Number.isFinite(partial.endOfSpeechSilenceMs)) {
            vadConfig.endOfSpeechSilenceMs = Math.max(300, Math.min(3000, Number(partial.endOfSpeechSilenceMs)));
        }
        if (Number.isFinite(partial.postTtsEchoSuppressionMs)) {
            vadConfig.postTtsEchoSuppressionMs = Math.max(0, Math.min(1000, Number(partial.postTtsEchoSuppressionMs)));
        }
        if (partial.nearFieldMode === 'balanced' || partial.nearFieldMode === 'strict' || partial.nearFieldMode === 'off') {
            vadConfig.nearFieldMode = partial.nearFieldMode;
        }
        if (Number.isFinite(partial.userLevelRms)) {
            vadConfig.userLevelRms = Math.max(0, Math.min(0.35, Number(partial.userLevelRms)));
        }
        if (Number.isFinite(partial.nearFieldMarginBoostDb)) {
            vadConfig.nearFieldMarginBoostDb = Math.max(0, Math.min(12, Number(partial.nearFieldMarginBoostDb)));
        }
        if (pipelineMode === 'worklet' && workletNode) {
            try {
                workletNode.port.postMessage({
                    type: 'config',
                    endOfSpeechSilenceMs: vadConfig.endOfSpeechSilenceMs,
                    postTtsEchoSuppressionMs: vadConfig.postTtsEchoSuppressionMs,
                    nearFieldMode: vadConfig.nearFieldMode,
                    userLevelRms: vadConfig.userLevelRms,
                    nearFieldMarginBoostDb: vadConfig.nearFieldMarginBoostDb
                });
            } catch { /* ignored */ }
        }
        // MediaRecorder fallback reads vadConfig live via getVadConfig.
        return { ...vadConfig };
    }

    function discardCandidate(msg = {}) {
        if (pipelineMode === 'mediarecorder' && recorderFallback?.discardCandidate) {
            return recorderFallback.discardCandidate(msg);
        }
        if (pipelineMode === 'worklet' && workletNode) {
            try {
                workletNode.port.postMessage({
                    type: 'discard-utterance',
                    suppressGateRms: Number(msg.suppressGateRms) || 0,
                    suppressMs: Number(msg.suppressMs) || 15000
                });
                return true;
            } catch { return false; }
        }
        return false;
    }

    function confirmCandidate() {
        if (pipelineMode === 'mediarecorder' && recorderFallback?.confirmCandidate) {
            return recorderFallback.confirmCandidate();
        }
        if (pipelineMode === 'worklet' && workletNode) {
            try {
                workletNode.port.postMessage({ type: 'confirm-candidate' });
                return true;
            } catch { return false; }
        }
        return false;
    }

    function requestUtteranceSnapshot(requestId = 0) {
        if (pipelineMode !== 'worklet' || !workletNode) return false;
        try {
            workletNode.port.postMessage({ type: 'snapshot', requestId });
            return true;
        } catch { return false; }
        // MediaRecorder fallback has no PCM frames to snapshot; the
        // controller shows a Listening bubble and final-only transcript.
    }

    return {
        activateFromGesture,
        setGate,
        setTtsReference,
        discardCandidate,
        confirmCandidate,
        requestUtteranceSnapshot,
        getPipelineMode: () => pipelineMode,
        flushSpeech,
        updateVadConfig,
        verifyAndRepairHealth,
        resumeFromGesture,
        teardown,
        isActive: () => active,
        isGateOpen: () => gateOpen,
        getStream: () => mediaStream,
        getAudioContext: () => audioContext,
        getHealthSnapshot
    };
}
