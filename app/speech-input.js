import { serializeRequestPayload, isPayloadTooLarge } from './request-payload.js';
import { createDictationController, createDictationDraft } from './dictation-session.js';
import { createDictationWaveform } from './dictation-waveform.js';

/**
 * Unified Enterprise Voice-to-Text (VTT / Dictation) Controller.
 * Primary STT: Native Browser Web Speech API (SpeechRecognition / webkitSpeechRecognition).
 * Fallback STT: Serverless MediaRecorder -> /api/stt (Whisper Large).
 * Features: Interim results, spoken punctuation, acronym capitalization and managed audio lifecycles.
 */

export function evaluateTurnCompleteness(transcript = '', options = {}) {
    const text = String(transcript || '').trim();
    const config = {
        completeTimeoutMs: options.completeTimeoutMs || 800,
        normalTimeoutMs: options.normalTimeoutMs || 1200,
        incompleteTimeoutMs: options.incompleteTimeoutMs || 1800,
        ...options
    };

    if (!text) {
        return {
            isComplete: false,
            trailingConnector: false,
            recommendedTimeoutMs: config.normalTimeoutMs,
            reason: 'empty_transcript'
        };
    }

    if (/[.?!]\s*$/.test(text)) {
        return {
            isComplete: true,
            trailingConnector: false,
            recommendedTimeoutMs: config.completeTimeoutMs,
            reason: 'terminal_punctuation'
        };
    }

    // Dynamic grammatical boundary evaluation without hardcoded word dictionaries:
    // Utterances without terminal punctuation that end on short grammatical particles (<=4 chars)
    // or short introductory clauses (<4 words) represent open boundaries (trailing connector).
    const tokens = text.split(/\s+/).filter(Boolean);
    const lastWord = (tokens.at(-1) || '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    const isTrailingConnector = tokens.length < 4 || (lastWord.length <= 4 && !/[.?!]$/.test(text));

    if (isTrailingConnector) {
        return {
            isComplete: false,
            trailingConnector: true,
            recommendedTimeoutMs: config.incompleteTimeoutMs,
            reason: 'trailing_connector'
        };
    }


    return {
        isComplete: false,
        trailingConnector: false,
        recommendedTimeoutMs: config.normalTimeoutMs,
        reason: 'standard_pause'
    };
}

const ERROR_MESSAGES = {
    'not-allowed': 'Microphone permission was denied. Allow microphone access in your browser settings.',
    'service-not-allowed': 'Speech recognition is blocked by browser policy. Language support depends on your browser and device; try English or another language.',
    'audio-capture': 'No working microphone was found.',
    network: 'Speech recognition could not reach the recognition service. Language support depends on your browser and device; try English or another language.',
    'no-speech': 'No speech was detected. If this repeats, try English or another language.'
};

export function cleanSpeechFillers(text = '') {
    let s = String(text || '').replace(/^[ \t]+|[ \t]+$/g, '');
    if (!s.trim()) return '';

    // Only discard acoustic annotations, never equations or parenthetical content.
    s = s.replace(/(?:\[|\(|\*)\s*(?:noise|cough(?:ing)?|applause|silence|blank[_\s]audio|inaudible|unintelligible|music|laughter)\s*(?:\]|\)|\*)/gi, ' ');

    // Strip leading punctuation, ellipsis, or dots resulting from acoustic coughs or hesitation
    s = s.replace(/^[\s.·…\-–—]+/, '').trimStart();

    // Discard noise artifacts, ellipsis, dots, or symbols that have no alphanumeric speech
    if (!s.trim() || !/[\p{L}\p{N}]/u.test(s)) return '';

    // Discard common dead-silence Whisper / STT hallucinations
    s = s.replace(/^(?:thank\s+you\s+for\s+watching|thanks\s+for\s+watching|subtitles\s+by\s+[^\n]+|amara\.org|silence|blank[_\s]audio)[\.\s]*$/gi, '');
    if (!s.trim() || !/[\p{L}\p{N}]/u.test(s)) return '';

    // 0. Spoken Punctuation & Line Breaks (Enterprise Dictation)
    s = s.replace(/\b(?:new line|newline)\b/gi, '\n');
    s = s.replace(/\b(?:new paragraph)\b/gi, '\n\n');
    s = s.replace(/\b(?:full stop|period)\b/gi, '.');
    s = s.replace(/\b(?:comma)\b/gi, ',');
    s = s.replace(/\b(?:question mark)\b/gi, '?');
    s = s.replace(/\b(?:exclamation mark|exclamation point)\b/gi, '!');
    s = s.replace(/\b(?:colon)\b(?!\s*\d)/gi, ':');
    s = s.replace(/\b(?:semicolon)\b/gi, ';');
    s = s.replace(/\b(?:hyphen|dash)\b/gi, '-');

    // 1. Remove verbal fillers & hesitations (e.g. "um", "uh", "umm", "uhh", "uhm", "er", "erm", "ah", "ahh", "hmm", "hm", "mhm", "uh-huh")
    s = s.replace(/\b(?:uh-huh|uh-oh)\b/gi, '');
    s = s.replace(/\b(?:um+|uh+|er+|ah+|erm+|hmm+|hm+|uhm+|uhh+|aah+|mhm)\b/gi, '');

    // 2. Remove filler phrases when surrounded by boundaries or at start/end
    s = s.replace(/\b(?:you know what i mean|you know what im saying|you know what i'm saying)\b/gi, '');
    s = s.replace(/\b(?:or something like that|and stuff like that|and all that)\b/gi, '');
    // 'you know' should not be removed if preceded by 'do/did/does/will/if/as' or followed by question words
    s = s.replace(/(?<!\b(?:do|did|does|dont|don't|will|would|could|should|if|as)\s+)\b(?:you know)\b(?!\s+(?:if|that|what|who|when|where|why|how|which|whether|about|\?))/gi, '');

    // 'sort of' / 'kind of' should NOT be removed if preceded by what/which/this/that/a/an/any
    s = s.replace(/(?<!\b(?:what|which|this|that|a|an|any|every|some)\s+)\b(?:sort of|kind of)\b/gi, '');
    s = s.replace(/\b(?:i mean)\b/gi, '');

    s = s.replace(/^(?:like|basically|literally|actually)[,\s]+/gi, '');
    // 'like' is only a filler if not preceded by pronouns/verbs (I, you, we, etc.) and not followed by objects (that, this, it, etc.)
    s = s.replace(/(?<!\b(?:i|you|we|they|he|she|it|who|would|could|should|do|does|did|dont|don't|looks?|sounds?|feels?|is|was|are|were|something|anything|nothing|more|just)\s+)\b(?:like)\b(?!\s+(?:that|this|these|those|it|to|a|an|the|me|you|us|them|him|her))/gi, '');
    s = s.replace(/[,\s]+(?:basically|literally|actually)[,\s]+/gi, ' ');
    s = s.replace(/[,\s]+(?:basically|literally|actually)$/gi, '');

    // 3. Remove speech stutter / immediate duplicate words & phrases (e.g. "the the", "I like that i like that")
    for (let pass = 0; pass < 2; pass++) {
        s = s.replace(/\b([a-zA-Z0-9'’]+(?:\s+[a-zA-Z0-9'’]+){0,6})[,\s]+\1\b/gi, '$1');
    }
    s = s.replace(/^[ \t,;:—\-]+/, '');

    // 4. Auto-correct common speech-to-text contractions, pronouns & slips
    const autoCorrectMap = [
        [/\bi\b/g, 'I'],
        [/\bi'm\b/gi, "I'm"],
        [/\bi'll\b/gi, "I'll"],
        [/\bi'd\b/gi, "I'd"],
        [/\bi've\b/gi, "I've"],
        [/\bim\b/gi, "I'm"],
        [/\bive\b/gi, "I've"],
        [/\bdont\b/gi, "don't"],
        [/\bcant\b/gi, "can't"],
        [/\bwont\b/gi, "won't"],
        [/\bdidnt\b/gi, "didn't"],
        [/\bdoesnt\b/gi, "doesn't"],
        [/\bisnt\b/gi, "isn't"],
        [/\barent\b/gi, "aren't"],
        [/\bwasnt\b/gi, "wasn't"],
        [/\bwerent\b/gi, "weren't"],
        [/\bhavent\b/gi, "haven't"],
        [/\bhasnt\b/gi, "hasn't"],
        [/\bhadnt\b/gi, "hadn't"],
        [/\bcouldnt\b/gi, "couldn't"],
        [/\bshouldnt\b/gi, "shouldn't"],
        [/\bwouldnt\b/gi, "wouldn't"],
        [/\bwhats\b/gi, "what's"],
        [/\bhows\b/gi, "how's"],
        [/\bwheres\b/gi, "where's"],
        [/\bwhos\b/gi, "who's"],
        [/\bthats\b/gi, "that's"],
        [/\btheres\b/gi, "there's"],
        [/\bheres\b/gi, "here's"],
        [/\blets\b/gi, "let's"]
    ];

    for (const [pattern, replacement] of autoCorrectMap) {
        s = s.replace(pattern, replacement);
    }

    // 5. Enterprise Acronym Capitalization
    const acronyms = ['AI', 'API', 'UI', 'UX', 'URL', 'HTML', 'CSS', 'JSON', 'SQL', 'AWS', 'GCP', 'CEO', 'CTO', 'CFO', 'GPS', 'PDF', 'OS', 'SDK', 'LLM', 'TTS', 'STT', 'VTT', 'REST', 'GraphQL', 'ID'];
    for (const acr of acronyms) {
        s = s.replace(new RegExp(`\\b${acr}\\b`, 'gi'), acr);
    }

    // 6. Clean punctuation spacing (e.g. "word , next" -> "word, next")
    s = s.replace(/,\s*,+/g, ',');
    s = s.replace(/[,;:]\s*([.?!])/g, '$1');
    s = s.replace(/[ \t]+([,.:;?!])/g, '$1');
    s = s.replace(/([,.:;?!])(?=[^\s\d\n])/g, '$1 ');
    s = s.replace(/\s*-\s*/g, '-');
    s = s.replace(/[ \t]*\n[ \t]*/g, '\n');
    s = s.replace(/\n{3,}/g, '\n\n');

    // 7. Sentence capitalization (at start of string, or after terminal punctuation / newline / colon)
    s = s.replace(/(^\s*|[.!?:\n]\s*)([a-z])/g, (_, prefix, letter) => prefix + letter.toUpperCase());

    // 8. Clean excessive horizontal whitespace, preserving intentional leading newlines for multi-turn dictation
    s = s.replace(/[ \t]{2,}/g, ' ');
    s = s.replace(/^[ \t]+|[ \t]+$/g, '');
    s = s.replace(/\n+$/, '');

    // 9. Pure noise / acoustic punctuation suppression:
    // If no alphanumeric word tokens remain, discard completely as acoustic noise/silence
    if (!/[\p{L}\p{N}]/u.test(s)) {
        return '';
    }

    return s;
}

function normalizeVttWord(word) {
    return String(word || '').toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

export function mergeTranscriptSegment(base = '', incoming = '') {
    const b = String(base || '').replace(/[ \t]+$/g, '');
    const rawInc = String(incoming || '').replace(/[ \t]+$/g, '');
    if (rawInc.startsWith('\n')) return `${b}${rawInc}`;
    const inc = rawInc.trim();
    if (!inc) return b;
    if (!b) return inc;

    const bWords = b.trim().split(/\s+/);
    const incWords = inc.split(/\s+/);
    const bNorm = bWords.map(normalizeVttWord);
    const incNorm = incWords.map(normalizeVttWord);

    if (bNorm.length > 0 && incNorm.length >= bNorm.length && bNorm.every((w, idx) => w && w === incNorm[idx])) {
        const tail = incWords.slice(bWords.length).join(' ');
        return tail ? `${b} ${tail}` : b;
    }
    // Ignore shorter duplicate cumulative prefixes re-emitted by mobile WebSpeech APIs.
    if (incNorm.length > 0 && bNorm.length >= incNorm.length && incNorm.every((w, idx) => w && w === bNorm[idx])) {
        return b;
    }

    const maxOverlap = Math.min(bNorm.length, incNorm.length);
    for (let k = maxOverlap; k >= 1; k--) {
        let matched = true;
        for (let j = 0; j < k; j++) {
            const left = bNorm[bNorm.length - k + j];
            const right = incNorm[j];
            if (!left || left !== right) {
                matched = false;
                break;
            }
        }
        if (matched) {
            const tail = incWords.slice(k).join(' ');
            return tail ? `${b} ${tail}` : b;
        }
    }

    return `${b} ${inc}`.replace(/^[ \t]+|[ \t]+$/g, '');
}

export function cleanPostStopTranscript(text = '') {
    let s = cleanSpeechFillers(text);
    if (!s) return '';
    s = s.replace(/\b([\p{L}\p{N}']+(?:\s+[\p{L}\p{N}']+){1,24})\b(?:\s*[,.;!?]?\s+)\1\b/giu, '$1');
    return cleanSpeechFillers(s);
}

export function isGenuineSpeech(text = '') {
    if (!text || typeof text !== 'string') return false;
    const cleaned = cleanSpeechFillers(text);
    return Boolean(cleaned && /[\p{L}\p{N}]/u.test(cleaned));
}

export function normalizeVoiceInputLanguage(language = '') {
    return 'en-US';
}

export function detectSpokenLanguage(text = '') {
    return 'en-US';
}

export function detectLanguageSwitchCommand(text = '') {
    return null;
}

/**
 * Creates a clean MediaRecorder audio recorder that sends audio chunks to /api/stt.
 */
function acquireMicrophone() {
    return navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });
}

function supportsRecognitionTrack() {
    // The overload is optional, so start.length cannot tell whether a browser
    // would ignore the track and open its own microphone instead.
    const ua = globalThis.navigator?.userAgent || '';
    const version = Number(/\bChrome\/(\d+)/.exec(ua)?.[1]);
    return version >= 135 && !/Android|iPhone|iPad|iPod/.test(ua) && Boolean(globalThis.navigator?.mediaDevices?.getUserMedia);
}

export function createWhisperRecorder(options = {}) {
    let mediaStream = null;
    let mediaRecorder = null;
    let isRecording = false;
    let starting = false;
    let captureId = 0;
    let transcription = null;
    let keepStreamOnStop = false;
    let discardOnStop = false;
    let audioCtx = null;
    let analyser = null;
    let sourceNode = null;
    let silenceTimer = null;
    let fallbackCaptureTimer = null;
    let speechDetected = false;
    let volumeMonitorInterval = null;

    const onTranscribed = options.onTranscribed || (() => {});
    const onError = options.onError || (() => {});
    const onState = options.onState || (() => {});

    function releaseStreamTracks() {
        if (volumeMonitorInterval) {
            clearInterval(volumeMonitorInterval);
            volumeMonitorInterval = null;
        }
        if (silenceTimer) {
            clearTimeout(silenceTimer);
            silenceTimer = null;
        }
        if (audioCtx) {
            try { audioCtx.close(); } catch (_) {}
            audioCtx = null;
            analyser = null;
        }
        if (mediaStream) {
            try {
                mediaStream.getTracks().forEach(t => t.stop());
            } catch (_) {}
            mediaStream = null;
            options.onCaptureStream?.(null);
        }
    }

    function isSupported() {
        return Boolean(typeof navigator !== 'undefined' && navigator?.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined');
    }

    function ensureAudioContext() {
        const AudioContextClass = typeof window !== 'undefined' ? (window.AudioContext || window.webkitAudioContext) : null;
        if (!AudioContextClass) return null;
        if (!audioCtx || audioCtx.state === 'closed') {
            audioCtx = new AudioContextClass();
        }
        if (audioCtx.state === 'suspended') {
            void audioCtx.resume().catch(() => {});
        }
        return audioCtx;
    }

    function scheduleSuspendedFallback() {
        if (fallbackCaptureTimer) clearTimeout(fallbackCaptureTimer);
        if (typeof options.shouldAutoStopOnSilence !== 'function' || !options.shouldAutoStopOnSilence()) return;
        fallbackCaptureTimer = setTimeout(() => {
            fallbackCaptureTimer = null;
            if (!isRecording || !mediaRecorder || mediaRecorder.state !== 'recording') return;
            if (!audioCtx || audioCtx.state !== 'running') {
                keepStreamOnStop = true;
                try { mediaRecorder.stop(); } catch (_) {}
            }
        }, 4200);
    }

    function setupAudioAnalyser(stream) {
        try {
            const ctx = ensureAudioContext();
            if (!ctx) {
                scheduleSuspendedFallback();
                return;
            }
            if (sourceNode) {
                try { sourceNode.disconnect(); } catch (_) {}
                sourceNode = null;
            }
            if (analyser) {
                try { analyser.disconnect(); } catch (_) {}
                analyser = null;
            }
            analyser = ctx.createAnalyser();
            analyser.fftSize = 256;
            sourceNode = ctx.createMediaStreamSource(stream);
            sourceNode.connect(analyser);
            if (ctx.state !== 'running') {
                scheduleSuspendedFallback();
            }

            const buffer = new Uint8Array(analyser.frequencyBinCount || 128);
            const timeBuffer = typeof analyser.getByteTimeDomainData === 'function'
                ? new Uint8Array(analyser.fftSize || 256)
                : null;
            let noiseFloor = 1.2;
            const startedMonitorAt = Date.now();
            speechDetected = false;

            volumeMonitorInterval = setInterval(() => {
                if (!isRecording || !analyser) return;
                analyser.getByteFrequencyData(buffer);
                let freqSum = 0;
                for (let i = 0; i < buffer.length; i++) freqSum += buffer[i];
                const avgVolume = freqSum / Math.max(1, buffer.length);

                let rmsLevel = 0;
                if (timeBuffer && typeof analyser.getByteTimeDomainData === 'function') {
                    analyser.getByteTimeDomainData(timeBuffer);
                    let sqSum = 0;
                    for (let i = 0; i < timeBuffer.length; i++) {
                        const centered = (timeBuffer[i] - 128) / 128;
                        sqSum += centered * centered;
                    }
                    rmsLevel = Math.sqrt(sqSum / Math.max(1, timeBuffer.length)) * 100;
                    if (!speechDetected && rmsLevel > 0.05) {
                        noiseFloor = Math.min(8, Math.max(0.8, noiseFloor * 0.92 + rmsLevel * 0.08));
                    }
                }

                const isSpeech = avgVolume > 14 || rmsLevel > Math.max(2.2, noiseFloor * 1.9);
                const isQuiet = avgVolume <= 8 && (!timeBuffer || rmsLevel <= Math.max(1.3, noiseFloor * 1.25));

                if (isSpeech) {
                    if (fallbackCaptureTimer) {
                        clearTimeout(fallbackCaptureTimer);
                        fallbackCaptureTimer = null;
                    }
                    if (!speechDetected) options.onSpeechDetected?.();
                    if ((globalThis.speechSynthesis?.speaking && !globalThis.__isConverseGreetingSpeaking) || globalThis.isConverseSpeechActive?.()) {
                        try { globalThis.speechSynthesis?.cancel?.(); } catch (_) {}
                        globalThis.stopConverseSpeech?.('barge_in');
                        globalThis.stopActiveGeneration?.('barge_in');
                    }
                    speechDetected = true;
                    if (silenceTimer) {
                        clearTimeout(silenceTimer);
                        silenceTimer = null;
                    }
                } else if (speechDetected && isQuiet) {
                    // Speech was occurring, now silence detected -> natural pause
                    if (typeof options.shouldAutoStopOnSilence === 'function' && !options.shouldAutoStopOnSilence()) {
                        return;
                    }
                    if (!silenceTimer) {
                        silenceTimer = setTimeout(() => {
                            silenceTimer = null;
                            speechDetected = false;
                            if (isRecording && mediaRecorder && mediaRecorder.state === 'recording') {
                                keepStreamOnStop = true;
                                try { mediaRecorder.stop(); } catch (_) {}
                            }
                        }, 850);
                    }
                } else if (!speechDetected && typeof options.shouldAutoStopOnSilence === 'function' && options.shouldAutoStopOnSilence() && (Date.now() - startedMonitorAt) > 25000) {
                    // Reset idle Converse Whisper buffer every 25s so it never exceeds Vercel's 4 MB upload budget
                    keepStreamOnStop = true;
                    discardOnStop = true;
                    try { mediaRecorder?.stop?.(); } catch (_) {}
                }
            }, 60);
        } catch (_) {}
    }

    async function start(language = 'en-US', existingStream = null) {
        if (isRecording || starting) return true;
        if (!isSupported()) {
            existingStream?.getTracks().forEach(track => track.stop());
            onError({ code: 'unsupported' });
            return false;
        }

        const id = ++captureId;
        starting = true;
        transcription?.abort();
        transcription = null;
        keepStreamOnStop = false;
        discardOnStop = false;
        const audioChunks = [];
        try {
            if (options.monitorConverse !== false) ensureAudioContext();
            if (existingStream) mediaStream = existingStream;
            const hasLiveTracks = mediaStream && mediaStream.active && mediaStream.getAudioTracks().some(t => t.readyState === 'live' && !t.muted);
            if (hasLiveTracks) {
                mediaStream.getAudioTracks().forEach(t => { t.enabled = true; });
            } else {
                if (mediaStream && !existingStream) releaseStreamTracks();
                const acquired = await acquireMicrophone();
                if (id !== captureId) { acquired.getTracks().forEach(track => track.stop()); mediaStream = null; return false; }
                mediaStream = acquired;
            }

            if (options.monitorConverse !== false) setupAudioAnalyser(mediaStream);

            const mimeTypes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/wav'];
            const chosenMime = mimeTypes.find(t => typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(t)) || '';

            const recorder = chosenMime ? new MediaRecorder(mediaStream, { mimeType: chosenMime }) : new MediaRecorder(mediaStream);
            mediaRecorder = recorder;
            recorder.onerror = event => {
                if (id !== captureId) return;
                cancel();
                onError({ code: 'recorder_error', error: event.error });
            };
            recorder.ondataavailable = event => {
                if (id === captureId && event.data && event.data.size > 0) {
                    audioChunks.push(event.data);
                }
            };

            recorder.onstop = async () => {
                if (id !== captureId) return;
                isRecording = false;
                onState({ recording: false, processing: true });
                if (volumeMonitorInterval) {
                    clearInterval(volumeMonitorInterval);
                    volumeMonitorInterval = null;
                }
                if (silenceTimer) {
                    clearTimeout(silenceTimer);
                    silenceTimer = null;
                }
                if (fallbackCaptureTimer) {
                    clearTimeout(fallbackCaptureTimer);
                    fallbackCaptureTimer = null;
                }
                if (sourceNode) {
                    try { sourceNode.disconnect(); } catch (_) {}
                    sourceNode = null;
                }
                if (analyser) {
                    try { analyser.disconnect(); } catch (_) {}
                    analyser = null;
                }
                if (!keepStreamOnStop) releaseStreamTracks();
                if (discardOnStop) {
                    discardOnStop = false;
                    audioChunks.length = 0;
                    onState({ recording: false, processing: false });
                    options.onIdleRollover?.();
                    return;
                }
                if (audioChunks.length === 0) {
                    onState({ recording: false, processing: false });
                    options.onIdleRollover?.();
                    return;
                }

                const mime = recorder.mimeType || audioChunks[0]?.type || 'audio/webm';
                const audioBlob = new Blob(audioChunks, { type: mime });
                audioChunks.length = 0;
                const requestController = new AbortController();
                transcription = requestController;

                try {
                    const reader = new FileReader();
                    reader.onloadend = async () => {
                        if (id !== captureId || requestController.signal.aborted) return;
                        try {
                            const base64Audio = reader.result?.split(',')[1];
                            if (!base64Audio) {
                                onState({ recording: false, processing: false });
                                return;
                            }
                            const res = await fetch('/api/stt', {
                                method: 'POST',
                                signal: AbortSignal.any([requestController.signal, AbortSignal.timeout(Math.max(1, Number(options.transcriptionTimeoutMs) || 20000))]),
                                headers: { 'Content-Type': 'application/json' },
                                body: serializeRequestPayload({
                                    audioBase64: base64Audio,
                                    mimeType: mime,
                                    language: language || options.language || 'en-US',
                                    model: options.model || 'whisper-large-v3-turbo'
                                })
                            });
                            const data = await res.json();
                            if (id !== captureId || requestController.signal.aborted) return;
                            onState({ recording: false, processing: false });
                            if (res.ok && data?.success && data.text) {
                                onTranscribed(data.text);
                            } else if (data?.fallbackToBrowser) {
                                onError({ code: 'fallback_to_browser', error: data.error });
                            } else {
                                onError({ code: (res.status === 415 || data?.error?.code === 'unsupported_audio') ? 'unsupported_format' : 'transcription_empty', error: data?.error });
                            }
                        } catch (err) {
                            if (id !== captureId || requestController.signal.aborted) return;
                            onState({ recording: false, processing: false });
                            onError({ code: isPayloadTooLarge(err) ? 'audio_too_large' : err?.name === 'TimeoutError' ? 'transcription_timeout' : 'stt_network_error', error: err });
                        } finally {
                            if (transcription === requestController) transcription = null;
                        }
                    };
                    reader.onerror = () => {
                        if (id !== captureId || requestController.signal.aborted) return;
                        transcription = null;
                        onState({ recording: false, processing: false });
                        onError({ code: 'stt_network_error' });
                    };
                    reader.readAsDataURL(audioBlob);
                } catch (err) {
                    onState({ recording: false, processing: false });
                    onError({ code: 'stt_network_error', error: err });
                }
            };

            mediaRecorder.start();
            isRecording = true;
            options.onCaptureStream?.(mediaStream);
            onState({ recording: true, processing: false });
            return true;
        } catch (err) {
            if (id !== captureId) return false;
            isRecording = false;
            releaseStreamTracks();
            onError({ code: err?.name === 'NotFoundError' || err?.name === 'NotReadableError' ? 'microphone_unavailable'
                : err?.name === 'NotSupportedError' ? 'unsupported_format' : 'mic_permission_error', error: err });
            return false;
        } finally {
            if (id === captureId) starting = false;
        }
    }

    function stop(options = {}) {
        if (starting && !isRecording) { cancel(); return; }
        const keepStream = options.keepStream === true;
        keepStreamOnStop = keepStream;
        if (volumeMonitorInterval) {
            clearInterval(volumeMonitorInterval);
            volumeMonitorInterval = null;
        }
        if (silenceTimer) {
            clearTimeout(silenceTimer);
            silenceTimer = null;
        }
        if (mediaRecorder && mediaRecorder.state !== 'inactive') {
            try { mediaRecorder.stop(); } catch (err) { isRecording = false; releaseStreamTracks(); onState({ recording: false, processing: false }); onError({ code: 'stt_network_error', error: err }); return; }
        }
        if (mediaStream) {
            if (keepStream) {
                try {
                    mediaStream.getAudioTracks().forEach(t => { t.enabled = false; });
                } catch (_) {}
            } else {
                releaseStreamTracks();
            }
        }
        isRecording = false;
    }

    function cancel() {
        captureId++;
        starting = false;
        transcription?.abort();
        transcription = null;
        if (volumeMonitorInterval) {
            clearInterval(volumeMonitorInterval);
            volumeMonitorInterval = null;
        }
        if (silenceTimer) {
            clearTimeout(silenceTimer);
            silenceTimer = null;
        }
        if (fallbackCaptureTimer) {
            clearTimeout(fallbackCaptureTimer);
            fallbackCaptureTimer = null;
        }
        if (mediaRecorder && mediaRecorder.state !== 'inactive') {
            try { mediaRecorder.stop(); } catch {}
        }
        releaseStreamTracks();
        isRecording = false;
        onState({ recording: false, processing: false });
    }

    return {
        start,
        stop,
        cancel,
        isSupported,
        isRecording: () => isRecording
    };
}

/**
 * Creates the complete Speech & Converse Controller combining native SpeechRecognition + Whisper STT.
 */
export function createSpeechInputController(options = {}) {
    const Recognition = options.Recognition === undefined
        ? (globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition || null)
        : options.Recognition;
    const dictation = createDictationController({
        ...options, Recognition, createRecorder: createWhisperRecorder, acquireMicrophone,
        shareRecognitionTrack: options.shareRecognitionTrack ?? supportsRecognitionTrack(),
        formatTranscript: cleanPostStopTranscript, normalizeLanguage: normalizeVoiceInputLanguage,
        mergeTranscript: mergeTranscriptSegment
    });
    // Keep the existing, disabled Converse API compatible without sharing dictation state.
    let converse = null;
    let converseActive = false;
    const current = () => converseActive ? converse : dictation;
    function isMicBlockedSync() {
        const choices = globalThis.JarvisPermissions?.getPermissionChoices?.();
        if (choices && choices.microphone === false) {
            options.onError?.('Microphone access is off. Enable Microphone in Settings > Permissions or your browser settings.');
            return true;
        }
        return false;
    }
    async function ensureMicPermission() {
        if (isMicBlockedSync()) return false;
        if (!globalThis.JarvisPermissions?.getEffectivePermission) return true;
        const perm = await globalThis.JarvisPermissions.getEffectivePermission('microphone').catch(() => null);
        if (perm && !perm.allowed && (perm.state === 'disabled_by_user' || perm.state === 'denied')) {
            options.onError?.('Microphone access is off. Enable Microphone in Settings > Permissions or your browser settings.');
            return false;
        }
        return true;
    }
    const controller = {
        getState: () => current().getState(),
        cancelDictation: () => dictation.cancelActive(),
        setLanguage: value => current().setLanguage(value),
        toggleDictation(settings) {
            if (converseActive) { converse.stop({ disableConverse: true, cancelled: true }); converseActive = false; }
            if (dictation.getState().mode !== 'dictation' && isMicBlockedSync()) return Promise.resolve(false);
            return dictation.toggleDictation(settings);
        },
        start(settings = {}) {
            if (settings.converse || converseActive) {
                return (async () => {
                    if (!(await ensureMicPermission())) return false;
                    dictation.stop({ cancelled: true });
                    converse ||= createLegacyConverseController(options);
                    converseActive = true;
                    const started = await converse.start({ ...settings, converse: true });
                    if (!started && !converse.getState().converseEnabled) converseActive = false;
                    return started;
                })();
            }
            if (isMicBlockedSync()) return Promise.resolve(false);
            return dictation.start();
        },
        async toggleConverse() {
            if (converseActive) { converse.stop({ disableConverse: true }); converseActive = false; return false; }
            return await controller.start({ converse: true });
        },
        stop(settings = {}) {
            current().stop(settings);
            if (settings.disableConverse) converseActive = false;
        },
        setProcessing: value => current().setProcessing(value),
        prepareSubmit: () => converseActive ? Promise.resolve(true) : dictation.prepareSubmit(),
        pauseForSpeech: () => converseActive ? converse.pauseForSpeech?.() : false,
        resumeListening: opts => converseActive ? converse.resumeListening(opts) : false,
        _callbacks: { onInterim: options.onInterim || (() => {}), onFinal: options.onFinal || (() => {}), onState: options.onState || (() => {}), onError: options.onError || (() => {}) }
    };
    return controller;
}

function createLegacyConverseController(options = {}) {
    const Recognition = options.Recognition || (typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null);
    const callbacks = {
        onInterim: options.onInterim || (() => {}),
        onFinal: options.onFinal || (() => {}),
        onState: options.onState || (() => {}),
        onError: options.onError || (() => {})
    };

    let mode = 'idle'; // 'idle' | 'dictation' | 'converse'
    let converseEnabled = false;
    let processing = false;
    let language = normalizeVoiceInputLanguage(options.language || 'en-US');
    let browserRecognition = null;
    let finishingRecognition = null;
    let fallbackMode = false;
    let processingTimer = null;
    let restartTimer = null;
    let adaptiveTurnTimer = null;
    let dictationSilenceTimer = null;
    let dictationInactivityTimer = null;
    const dictationSilenceMs = options.dictationSilenceTimeoutMs || 3000;
    const dictationInactivityMs = options.dictationInactivityTimeoutMs || 8000;
    const postStopCleanupMs = Number.isFinite(Number(options.postStopCleanupMs))
        ? Math.max(0, Number(options.postStopCleanupMs))
        : ((typeof process !== 'undefined' && process.versions?.node) ? 0 : 1200);
    let accumulatedTranscript = '';
    let lastLiveCandidate = '';
    let lastEmittedFinal = '';
    let explicitlyStopped = false;
    let converseMuted = false;
    let consecutiveAbortErrors = 0;
    let startThrowRetries = 0;
    let whisperTransientRetries = 0;
    let quickEndCount = 0;
    let recognitionStartedAt = 0;
    let recognitionVersion = 0;
    let converseTurnEpoch = 0;
    let lastEmittedAt = 0;
    let lastResumeAt = 0;
    let transcribing = false;
    let whisperTranscribing = false;
    let postStopTimer = null;

    function finalizePostStopCleanup() {
        if (postStopTimer) {
            clearTimeout(postStopTimer);
            postStopTimer = null;
        }
        if (finishingRecognition) {
            finishingRecognition.onresult = null;
            finishingRecognition.onend = null;
            finishingRecognition = null;
        }
        const rawPending = accumulatedTranscript || lastLiveCandidate;
        accumulatedTranscript = '';
        lastLiveCandidate = '';
        transcribing = false;
        const cleanedFinal = cleanPostStopTranscript(rawPending);
        if (cleanedFinal) {
            lastEmittedFinal = cleanedFinal;
            callbacks.onFinal(cleanedFinal, {
                autoSubmit: false,
                source: 'vtt',
                transcriptFinal: true,
                interrupt: false
            });
        } else {
            lastEmittedFinal = '';
        }
        emitState();
    }

    const whisperRecorder = createWhisperRecorder({
        onSpeechDetected() {
            if (dictationInactivityTimer) clearTimeout(dictationInactivityTimer);
            dictationInactivityTimer = null;
        },
        shouldAutoStopOnSilence() {
            return Boolean(converseEnabled);
        },
        onIdleRollover() {
            if (converseEnabled && !explicitlyStopped && !converseMuted && !processing && !globalThis.isConverseSpeechActive?.()) {
                if (restartTimer) clearTimeout(restartTimer);
                restartTimer = setTimeout(() => {
                    if (converseEnabled && !explicitlyStopped && !converseMuted && !processing && !globalThis.isConverseSpeechActive?.()) {
                        void whisperRecorder.start(language);
                    }
                }, 80);
            }
        },
        onTranscribed(text) {
            const clean = cleanPostStopTranscript(text);
            const now = Date.now();
            if (!clean || (clean === lastEmittedFinal && (now - lastEmittedAt) < 1500)) {
                if (converseEnabled && !explicitlyStopped && !converseMuted && !processing && !globalThis.isConverseSpeechActive?.()) {
                    if (restartTimer) clearTimeout(restartTimer);
                    restartTimer = setTimeout(() => {
                        if (converseEnabled && !explicitlyStopped && !converseMuted && !processing && !globalThis.isConverseSpeechActive?.()) {
                            resumeListening();
                        }
                    }, 250);
                }
                return;
            }
            whisperTransientRetries = 0;
            lastEmittedFinal = clean;
            lastEmittedAt = now;
            callbacks.onFinal(clean, {
                autoSubmit: converseEnabled && mode === 'converse',
                source: converseEnabled && mode === 'converse' ? 'converse' : 'vtt',
                transcriptFinal: true
            });
        },
        onError(err) {
            const message = err.code === 'mic_permission_error' ? ERROR_MESSAGES['not-allowed']
                : err.code === 'transcription_empty' ? 'No speech could be transcribed. Please try again.'
                : err.code === 'audio_too_large' ? 'This recording is too large. Please record a shorter clip.'
                : err.code === 'transcription_timeout' ? 'Voice transcription timed out. Please try again.'
                : err.code === 'unsupported' ? 'Voice input is unavailable in this browser.'
                : 'Voice transcription is temporarily unavailable. Please try again or type your message.';
            if (converseEnabled && !explicitlyStopped && err.code === 'transcription_empty') {
                if (restartTimer) clearTimeout(restartTimer);
                restartTimer = setTimeout(() => {
                    if (converseEnabled && !explicitlyStopped && !converseMuted && !processing && !globalThis.isConverseSpeechActive?.()) {
                        resumeListening();
                    }
                }, 350);
                return;
            }
            if (converseEnabled && !explicitlyStopped && ['stt_network_error', 'transcription_timeout'].includes(err.code) && whisperTransientRetries < 2) {
                whisperTransientRetries++;
                if (restartTimer) clearTimeout(restartTimer);
                restartTimer = setTimeout(() => {
                    if (converseEnabled && !explicitlyStopped && !converseMuted && !processing && !globalThis.isConverseSpeechActive?.()) {
                        resumeListening();
                    }
                }, 500 * whisperTransientRetries);
                return;
            }
            stop({ disableConverse: true, cancelled: true });
            callbacks.onError(message);
        },
        onState(state) {
            transcribing = Boolean(state.processing);
            whisperTranscribing = Boolean(state.processing);
            if (state.processing && !state.recording && mode === 'dictation') mode = 'idle';
            emitState();
        }
    });

    function initBrowserRecognition() {
        if (!Recognition) return null;
        try {
            const r = new Recognition();
            const version = ++recognitionVersion;
            r.continuous = true;
            r.interimResults = true;
            r.lang = language || 'en-US';
            r.maxAlternatives = 1;

            r.onresult = event => {
                if (version !== recognitionVersion || (converseEnabled && processing)) return;
                consecutiveAbortErrors = 0;
                quickEndCount = 0;
                if (globalThis.__isConverseGreetingSpeaking) {
                    globalThis.__isConverseGreetingSpeaking = false;
                    try { globalThis.speechSynthesis?.cancel?.(); } catch (_) {}
                }
                const rawSynthSpeaking = Boolean(globalThis.speechSynthesis?.speaking) && !globalThis.__jarvisWarmupSpeaking && !globalThis.__jarvisWarmupStuck;
                const isSpeaking = Boolean(
                    rawSynthSpeaking ||
                    globalThis.isConverseSpeechActive?.()
                );

                let currentInterim = '';
                let currentFinal = '';
                for (let i = event.resultIndex; i < event.results.length; i++) {
                    const res = event.results[i];
                    if (res.isFinal) {
                        currentFinal += res[0].transcript + ' ';
                    } else {
                        currentInterim += res[0].transcript;
                    }
                }

                const candidateText = (currentFinal || currentInterim).trim().toLowerCase();
                const activeSpoken = (typeof globalThis.getActiveSpokenText === 'function' ? globalThis.getActiveSpokenText() : '').toLowerCase();

                // Acoustic Echo Guard: If speech synthesis is active and the incoming words match the active spoken text,
                // ignore it to prevent speaker-to-mic feedback loops.
                if (isSpeaking && activeSpoken && candidateText) {
                    const candWords = candidateText.replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(w => w.length > 1);
                    if (candWords.length > 0) {
                        const matchingWords = candWords.filter(w => activeSpoken.includes(w));
                        const echoRatio = matchingWords.length / candWords.length;
                        if (echoRatio >= 0.70) {
                            return;
                        }
                    }
                }

                if (isSpeaking || processing) {
                    if (globalThis.speechSynthesis?.speaking) {
                        try { globalThis.speechSynthesis.cancel(); } catch (_) {}
                    }
                    globalThis.stopConverseSpeech?.('barge_in');
                    globalThis.stopActiveGeneration?.('converse_interruption');
                    processing = false;
                    if (adaptiveTurnTimer) {
                        clearTimeout(adaptiveTurnTimer);
                        adaptiveTurnTimer = null;
                    }
                }

                const isFinishing = finishingRecognition === r;

                if (currentFinal) {
                    const cleanChunk = cleanSpeechFillers(currentFinal);
                    if (cleanChunk) {
                        accumulatedTranscript = mergeTranscriptSegment(accumulatedTranscript, cleanChunk);
                    }
                }

                const liveCandidate = currentInterim
                    ? mergeTranscriptSegment(accumulatedTranscript, currentInterim.trim())
                    : accumulatedTranscript;
                lastLiveCandidate = liveCandidate;
                const cleanedInterim = cleanSpeechFillers(liveCandidate);

                if (cleanedInterim && !isFinishing) {
                    callbacks.onInterim(cleanedInterim, getState());
                }

                if (adaptiveTurnTimer) {
                    clearTimeout(adaptiveTurnTimer);
                    adaptiveTurnTimer = null;
                }
                if (!converseEnabled && mode === 'dictation') {
                    if (dictationInactivityTimer) {
                        clearTimeout(dictationInactivityTimer);
                        dictationInactivityTimer = null;
                    }
                    if (dictationSilenceTimer) {
                        clearTimeout(dictationSilenceTimer);
                        dictationSilenceTimer = null;
                    }
                }

                const evalResult = evaluateTurnCompleteness(liveCandidate, {
                    completeTimeoutMs: options.completeTimeoutMs || (converseEnabled ? 450 : 800),
                    normalTimeoutMs: options.normalTimeoutMs || (converseEnabled ? 650 : 1200),
                    incompleteTimeoutMs: options.incompleteTimeoutMs || (converseEnabled ? 1100 : 1800)
                });

                if (currentFinal && !converseEnabled && mode === 'dictation' && !options.adaptiveDictation) {
                    const cleanedFinal = cleanSpeechFillers(accumulatedTranscript || currentFinal);
                    if (cleanedFinal && cleanedFinal !== lastEmittedFinal) {
                        lastEmittedFinal = cleanedFinal;
                        callbacks.onFinal(cleanedFinal, {
                            autoSubmit: false,
                            source: 'vtt',
                            transcriptFinal: true,
                            interrupt: false
                        });
                    }
                    // Auto-stop on silence: after user finishes speaking, if no new speech arrives within
                    // dictationSilenceMs (default 3000ms), auto-close recognition so microphone doesn't stay
                    // active in background listening to ambient room audio.
                    dictationSilenceTimer = setTimeout(() => {
                        if (mode === 'dictation' && !explicitlyStopped) {
                            stop();
                        }
                    }, dictationSilenceMs);
                    return;
                }

                if (!converseEnabled && mode === 'dictation') {
                    // Interim silence fallback: if user paused mid-sentence and stopped speaking
                    dictationSilenceTimer = setTimeout(() => {
                        if (mode === 'dictation' && !explicitlyStopped) {
                            stop();
                        }
                    }, dictationSilenceMs + 2000);
                }

                if (converseEnabled) {
                    const turnEpoch = converseTurnEpoch;
                    adaptiveTurnTimer = setTimeout(() => {
                        if (turnEpoch !== converseTurnEpoch || explicitlyStopped || processing || converseMuted) return;
                        const targetText = accumulatedTranscript || liveCandidate;
                        const cleanedFinal = cleanSpeechFillers(targetText);
                        accumulatedTranscript = '';
                        lastLiveCandidate = '';
                        quickEndCount = 0;
                        const now = Date.now();
                        if (cleanedFinal && !(cleanedFinal === lastEmittedFinal && (now - lastEmittedAt) < 1500)) {
                            lastEmittedFinal = cleanedFinal;
                            lastEmittedAt = now;
                            callbacks.onFinal(cleanedFinal, {
                                autoSubmit: true,
                                source: 'converse',
                                transcriptFinal: true,
                                interrupt: false
                            });
                        }
                    }, evalResult.recommendedTimeoutMs);
                }
            };

            r.onstart = () => {
                if (version !== recognitionVersion) return;
                consecutiveAbortErrors = 0;
                startThrowRetries = 0;
            };

            r.onerror = event => {
                if (explicitlyStopped || processing || converseMuted || version !== recognitionVersion) return;
                if (event.error === 'no-speech') return;
                if (event.error === 'not-allowed') {
                    stop({ disableConverse: true, cancelled: true });
                    callbacks.onError(ERROR_MESSAGES[event.error]);
                    return;
                }
                const withinResumeWindow = (Date.now() - lastResumeAt) < 3000;
                if (converseEnabled && (event.error === 'aborted' || (event.error === 'network' && consecutiveAbortErrors < 2) || (event.error === 'audio-capture' && (withinResumeWindow || consecutiveAbortErrors < 2)))) {
                    consecutiveAbortErrors++;
                    const retryBudget = withinResumeWindow ? 3 : 2;
                    if (consecutiveAbortErrors < retryBudget && !globalThis.isConverseSpeechActive?.()) {
                        if (browserRecognition === r) browserRecognition = null;
                        if (restartTimer) clearTimeout(restartTimer);
                        restartTimer = setTimeout(() => {
                            if (!explicitlyStopped && !converseMuted && converseEnabled && !processing && !globalThis.isConverseSpeechActive?.()) {
                                startBrowserRecognition();
                            }
                        }, 240 * consecutiveAbortErrors);
                        emitState();
                        return;
                    }
                }
                if ((converseEnabled || mode === 'dictation') && !fallbackMode && whisperRecorder.isSupported()) {
                    fallbackMode = true;
                    recognitionVersion++;
                    r.onend = null;
                    r.onresult = null;
                    r.onerror = null;
                    browserRecognition = null;
                    try { r.abort?.(); } catch (_) {}
                    void whisperRecorder.start(language);
                    return;
                }
                if (event.error === 'audio-capture') {
                    stop({ disableConverse: true, cancelled: true });
                    callbacks.onError(ERROR_MESSAGES[event.error]);
                    return;
                }
                const msg = ERROR_MESSAGES[event.error] || `Recognition error: ${event.error}`;
                stop({ disableConverse: true, cancelled: true });
                callbacks.onError(msg);
            };

            r.onend = () => {
                if (finishingRecognition === r) finishingRecognition = null;
                if (version !== recognitionVersion) return;
                if (explicitlyStopped || converseMuted || (!converseEnabled && mode !== 'dictation')) {
                    browserRecognition = null;
                    emitState();
                    return;
                }

                if (converseEnabled && !processing && !globalThis.isConverseSpeechActive?.()) {
                    const elapsed = recognitionStartedAt ? (Date.now() - recognitionStartedAt) : 1000;
                    const hasSpokenInSession = Boolean((accumulatedTranscript || lastLiveCandidate || '').trim());
                    quickEndCount = (!hasSpokenInSession && elapsed < 400) ? (quickEndCount + 1) : 0;
                    if (browserRecognition === r) browserRecognition = null;
                    if (quickEndCount >= 4) {
                        quickEndCount = 0;
                        if (whisperRecorder.isSupported() && !fallbackMode) {
                            fallbackMode = true;
                            void whisperRecorder.start(language);
                            emitState();
                            return;
                        }
                        stop({ disableConverse: true, cancelled: true });
                        callbacks.onError('Speech recognition ended unexpectedly. Check microphone or speech settings.');
                        return;
                    }
                    if (restartTimer) clearTimeout(restartTimer);
                    restartTimer = setTimeout(() => {
                        if (!explicitlyStopped && !converseMuted && converseEnabled && !processing && !globalThis.isConverseSpeechActive?.()) {
                            startBrowserRecognition();
                        }
                    }, 150);
                    emitState();
                } else {
                    if (browserRecognition === r) browserRecognition = null;
                    if (mode === 'dictation') {
                        mode = 'idle';
                    }
                    emitState();
                }
            };

            return r;
        } catch {
            return null;
        }
    }

    function startBrowserRecognition() {
        if (explicitlyStopped && !converseEnabled && mode !== 'dictation') return;
        if (finishingRecognition) {
            finishingRecognition.onresult = null;
            finishingRecognition.onend = null;
            try { finishingRecognition.abort?.(); } catch (_) {}
            finishingRecognition = null;
        }
        if (browserRecognition) {
            browserRecognition.onend = null;
            browserRecognition.onresult = null;
            browserRecognition.onerror = null;
            try { browserRecognition.abort(); } catch (_) {}
            browserRecognition = null;
        }
        browserRecognition = initBrowserRecognition();
        if (browserRecognition) {
            try {
                recognitionStartedAt = Date.now();
                browserRecognition.start();
            } catch (err) {
                const isAlreadyStarted = String(err?.message || '').toLowerCase().includes('already started');
                if (isAlreadyStarted) {
                    return;
                }
                browserRecognition = null;
                if (converseEnabled && !explicitlyStopped && !converseMuted && !processing && !globalThis.isConverseSpeechActive?.() && startThrowRetries < 2) {
                    startThrowRetries++;
                    if (restartTimer) clearTimeout(restartTimer);
                    restartTimer = setTimeout(() => {
                        if (converseEnabled && !explicitlyStopped && !converseMuted && !processing && !globalThis.isConverseSpeechActive?.()) {
                            startBrowserRecognition();
                        }
                    }, 180 * startThrowRetries);
                    emitState();
                    return;
                }
                if (whisperRecorder.isSupported() && !fallbackMode) {
                    fallbackMode = true;
                    whisperRecorder.start(language);
                } else {
                    callbacks.onError(mode === 'converse' ? 'Microphone access is needed for Converse Mode.' : 'Microphone access is needed for voice typing.');
                }
            }
        }
    }

    function getState() {
        return {
            supported: whisperRecorder.isSupported() || Boolean(Recognition),
            mode,
            converseEnabled,
            muted: converseMuted,
            listening: whisperRecorder.isRecording() || Boolean(browserRecognition),
            processing: processing || transcribing,
            transcribing,
            transcriptionPhase: whisperTranscribing ? 'transcribing' : transcribing ? 'cleanup' : 'idle',
            finishing: Boolean(finishingRecognition),
            interruptible: converseEnabled && processing,
            language
        };
    }

    function emitState() {
        const state = getState();
        callbacks.onState(state);
    }

    function setLanguage(lang) {
        language = normalizeVoiceInputLanguage(lang);
        if (browserRecognition) browserRecognition.lang = language;
        emitState();
        return language;
    }

    async function toggleDictation(options = {}) {
        if (typeof window !== 'undefined' && window.isSecureContext === false && window.location?.hostname !== 'localhost' && window.location?.hostname !== '127.0.0.1') {
            callbacks.onError('Microphone access requires HTTPS or localhost.');
            return false;
        }
        if (mode !== 'dictation' && globalThis.JarvisPermissions?.getEffectivePermission) {
            const perm = await globalThis.JarvisPermissions.getEffectivePermission('microphone').catch(() => null);
            if (perm && !perm.allowed && (perm.state === 'disabled_by_user' || perm.state === 'denied')) {
                callbacks.onError(ERROR_MESSAGES['not-allowed']);
                return false;
            }
        }
        if (postStopTimer) finalizePostStopCleanup();
        if (mode === 'dictation') {
            stop(options);
            return false;
        }
        stop();
        explicitlyStopped = false;
        accumulatedTranscript = '';
        lastLiveCandidate = '';
        lastEmittedFinal = '';
        mode = 'dictation';
        converseEnabled = false;

        if (dictationSilenceTimer) {
            clearTimeout(dictationSilenceTimer);
            dictationSilenceTimer = null;
        }
        if (dictationInactivityTimer) {
            clearTimeout(dictationInactivityTimer);
            dictationInactivityTimer = null;
        }
        dictationInactivityTimer = setTimeout(() => {
            if (mode === 'dictation' && !explicitlyStopped && !accumulatedTranscript && !lastLiveCandidate) {
                stop();
            }
        }, dictationInactivityMs);

        if (Recognition) {
            fallbackMode = false;
            startBrowserRecognition();
        } else {
            const started = await whisperRecorder.start(language);
            if (!started) return false;
        }
        emitState();
        return true;
    }

    async function start(options = {}) {
        if (typeof window !== 'undefined' && window.isSecureContext === false && window.location?.hostname !== 'localhost' && window.location?.hostname !== '127.0.0.1') {
            callbacks.onError('Microphone access requires HTTPS or localhost.');
            return false;
        }
        if (globalThis.JarvisPermissions?.getEffectivePermission) {
            const perm = await globalThis.JarvisPermissions.getEffectivePermission('microphone').catch(() => null);
            if (perm && !perm.allowed && (perm.state === 'disabled_by_user' || perm.state === 'denied')) {
                converseEnabled = false;
                converseMuted = false;
                mode = 'idle';
                emitState();
                callbacks.onError(ERROR_MESSAGES['not-allowed']);
                return false;
            }
        }
        if (postStopTimer) finalizePostStopCleanup();
        converseTurnEpoch++;
        explicitlyStopped = false;
        converseMuted = false;
        consecutiveAbortErrors = 0;
        quickEndCount = 0;
        accumulatedTranscript = '';
        lastLiveCandidate = '';
        lastEmittedFinal = '';
        if (converseEnabled || options.converse) {
            mode = 'converse';
            converseEnabled = true;
        } else if (mode === 'idle') {
            mode = 'dictation';
        }

        // Primary STT: Browser-provided streaming recognition (may use a remote service).
        // Fallback STT: Serverless MediaRecorder -> /api/stt (Whisper)
        if (Recognition) {
            fallbackMode = false;
            startBrowserRecognition();
        } else if (whisperRecorder.isSupported()) {
            fallbackMode = true;
            const started = await whisperRecorder.start(language);
            if (!started) {
                converseEnabled = false;
                converseMuted = false;
                mode = 'idle';
                emitState();
                return false;
            }
        } else {
            callbacks.onError('Voice input is unavailable on this device.');
            return false;
        }
        if (globalThis.JarvisInteractionState) {
            globalThis.JarvisInteractionState.transition?.('LISTENING', {
                metadata: { mode }
            });
        }
        emitState();
        return true;
    }

    async function toggleConverse() {
        if (converseEnabled) {
            stop({ disableConverse: true });
            return false;
        }
        return await start({ converse: true });
    }

    function setProcessing(isProc) {
        const nextProcessing = Boolean(isProc);
        if (nextProcessing === processing) return;
        if (adaptiveTurnTimer) {
            clearTimeout(adaptiveTurnTimer);
            adaptiveTurnTimer = null;
        }
        if (dictationSilenceTimer) {
            clearTimeout(dictationSilenceTimer);
            dictationSilenceTimer = null;
        }
        if (dictationInactivityTimer) {
            clearTimeout(dictationInactivityTimer);
            dictationInactivityTimer = null;
        }
        accumulatedTranscript = '';
        if (processingTimer) {
            clearTimeout(processingTimer);
            processingTimer = null;
        }
        if (restartTimer) {
            clearTimeout(restartTimer);
            restartTimer = null;
        }
        processing = nextProcessing;
        if (processing) {
            converseTurnEpoch++;
            lastEmittedFinal = '';
            lastEmittedAt = 0;
            if (globalThis.JarvisInteractionState) {
                globalThis.JarvisInteractionState.transition?.('TRANSCRIBING');
            }
            // Auto-release processing lock after 20s safety threshold to prevent permanent DOM locking
            processingTimer = setTimeout(() => {
                setProcessing(false);
            }, 20000);
            whisperRecorder.stop({ keepStream: true });
            if (browserRecognition) {
                recognitionVersion++;
                const rec = browserRecognition;
                browserRecognition = null;
                rec.onresult = null;
                rec.onerror = null;
                rec.onend = null;
                try { rec.stop(); } catch {}
            }
        } else if (converseEnabled && !explicitlyStopped && !converseMuted) {
            if (restartTimer) clearTimeout(restartTimer);
            restartTimer = setTimeout(() => {
                if (converseEnabled && !explicitlyStopped && !converseMuted && !processing && !globalThis.isConverseSpeechActive?.()) {
                    if (Recognition && !fallbackMode) {
                        if (!browserRecognition) startBrowserRecognition();
                    } else {
                        if (!whisperRecorder.isRecording()) void whisperRecorder.start(language);
                    }
                }
            }, 200);
        }
        if (typeof document !== 'undefined' && document.body) {
            document.body.classList.toggle('is-processing', processing);
        }
        emitState();
    }

    function pauseForSpeech() {
        if (!converseEnabled || explicitlyStopped) return false;
        if (restartTimer) {
            clearTimeout(restartTimer);
            restartTimer = null;
        }
        if (adaptiveTurnTimer) {
            clearTimeout(adaptiveTurnTimer);
            adaptiveTurnTimer = null;
        }
        recognitionVersion++;
        whisperRecorder.stop({ keepStream: true });
        if (browserRecognition) {
            const rec = browserRecognition;
            browserRecognition = null;
            rec.onresult = null;
            rec.onerror = null;
            rec.onend = null;
            try { rec.stop(); } catch (_) {}
        }
        emitState();
        return true;
    }

    function resumeListening(resumeOptions = {}) {
        if (!converseEnabled) return false;
        if (resumeOptions?.unmute) {
            converseMuted = false;
            explicitlyStopped = false;
        }
        if (explicitlyStopped || converseMuted) return false;
        converseTurnEpoch++;
        quickEndCount = 0;
        consecutiveAbortErrors = 0;
        startThrowRetries = 0;
        whisperTransientRetries = 0;
        lastEmittedFinal = '';
        lastEmittedAt = 0;
        lastResumeAt = Date.now();
        if (!resumeOptions?.preserveProcessing) {
            processing = false;
        }
        if (adaptiveTurnTimer) {
            clearTimeout(adaptiveTurnTimer);
            adaptiveTurnTimer = null;
        }
        accumulatedTranscript = '';
        lastLiveCandidate = '';
        if (processingTimer) {
            clearTimeout(processingTimer);
            processingTimer = null;
        }
        if (restartTimer) {
            clearTimeout(restartTimer);
            restartTimer = null;
        }
        if (typeof document !== 'undefined' && document.body) {
            document.body.classList.toggle('is-processing', processing);
        }
        if (!processing && !globalThis.isConverseSpeechActive?.()) {
            if (Recognition && !fallbackMode) {
                const recentlyStarted = Boolean(browserRecognition) && recognitionStartedAt && (Date.now() - recognitionStartedAt) < 500;
                if (!recentlyStarted || resumeOptions?.forceRestart) {
                    startBrowserRecognition();
                }
            } else if (!whisperRecorder.isRecording()) {
                void whisperRecorder.start(language);
            }
        }
        emitState();
        return true;
    }

    function stop(options = {}) {
        const cancelled = Boolean(options.cancelled || options.disableConverse || options.releaseStream);
        const finishNative = !cancelled && mode === 'dictation' && Boolean(browserRecognition);
        const rawCleanupDelay = Number(options.postStopCleanupMs);
        const cleanupDelayMs = Number.isFinite(rawCleanupDelay) ? Math.max(0, rawCleanupDelay) : postStopCleanupMs;
        const hasPendingSpeech = Boolean((accumulatedTranscript || lastLiveCandidate || '').trim());
        const shouldDelayCleanup = !cancelled && !options.immediate && !fallbackMode && mode === 'dictation' && cleanupDelayMs > 0 && (hasPendingSpeech || finishNative);
        converseTurnEpoch++;
        if (cancelled) recognitionVersion++;
        if (postStopTimer) {
            clearTimeout(postStopTimer);
            postStopTimer = null;
        }
        if (cancelled && finishingRecognition) {
            finishingRecognition.onresult = null;
            finishingRecognition.onend = null;
            try { finishingRecognition.abort?.(); } catch (_) {}
            finishingRecognition = null;
        }
        explicitlyStopped = true;
        if (adaptiveTurnTimer) {
            clearTimeout(adaptiveTurnTimer);
            adaptiveTurnTimer = null;
        }
        if (dictationSilenceTimer) {
            clearTimeout(dictationSilenceTimer);
            dictationSilenceTimer = null;
        }
        if (dictationInactivityTimer) {
            clearTimeout(dictationInactivityTimer);
            dictationInactivityTimer = null;
        }
        if (!cancelled && !shouldDelayCleanup && mode === 'dictation' && (accumulatedTranscript || lastLiveCandidate)) {
            const pendingText = cleanPostStopTranscript(accumulatedTranscript || lastLiveCandidate);
            if (pendingText && pendingText !== lastEmittedFinal) {
                lastEmittedFinal = pendingText;
                callbacks.onFinal(pendingText, {
                    autoSubmit: false,
                    source: 'vtt',
                    transcriptFinal: true,
                    interrupt: false
                });
            }
        }
        if (!finishNative && !shouldDelayCleanup) {
            accumulatedTranscript = '';
            lastLiveCandidate = '';
            lastEmittedFinal = '';
        }
        if (processingTimer) {
            clearTimeout(processingTimer);
            processingTimer = null;
        }
        if (restartTimer) {
            clearTimeout(restartTimer);
            restartTimer = null;
        }
        const isMuteOnly = Boolean(options.mute && converseEnabled && !options.disableConverse);
        if (isMuteOnly) {
            converseMuted = true;
        } else if (processing) {
            processing = false;
            if (typeof document !== 'undefined' && document.body) {
                document.body.classList.toggle('is-processing', false);
            }
        }
        if (cancelled) {
            transcribing = false;
        }
        if (options.disableConverse) {
            converseEnabled = false;
            converseMuted = false;
            mode = 'idle';
        } else if (mode === 'dictation') {
            mode = 'idle';
        }

        if (globalThis.JarvisInteractionState) {
            const current = globalThis.JarvisInteractionState.getState?.();
            if (current === 'LISTENING' || current === 'TRANSCRIBING') {
                globalThis.JarvisInteractionState.transition?.(options.cancelled ? 'CANCELLED' : (shouldDelayCleanup ? 'TRANSCRIBING' : 'IDLE'));
            }
        }

        const keepStream = options.keepStream === true && !options.disableConverse;
        if (cancelled) whisperRecorder.cancel();
        else whisperRecorder.stop({ keepStream });

        if (browserRecognition) {
            const rec = browserRecognition;
            browserRecognition = null;
            if (finishNative) finishingRecognition = rec;
            try { if (cancelled && rec.abort) rec.abort(); else rec.stop(); } catch { finishingRecognition = null; }
        }
        if (shouldDelayCleanup) {
            transcribing = true;
            emitState();
            postStopTimer = setTimeout(() => {
                finalizePostStopCleanup();
            }, cleanupDelayMs);
            return;
        }
        emitState();
    }

    return {
        getState,
        setLanguage,
        start,
        toggleDictation,
        toggleConverse,
        setProcessing,
        pauseForSpeech,
        resumeListening,
        stop,
        _callbacks: callbacks
    };
}

/**
 * Ensures SpeechSynthesis permission/support is verified before speaking.
 * @returns {Promise<void>} Resolves when speech synthesis is ready.
 */
function ensureSpeechSynthesisPermission() {
    return new Promise((resolve, reject) => {
        if (!globalThis.speechSynthesis) {
            return reject(new Error('SpeechSynthesis not supported in this browser.'));
        }
        resolve();
    });
}

/**
 * Checks microphone permission using standard Permissions API when available.
 * @returns {Promise<boolean>} Resolves to true if access is allowed or unprompted.
 */
async function ensureMicrophonePermission() {
    if (typeof navigator !== 'undefined' && navigator.permissions && typeof navigator.permissions.query === 'function') {
        try {
            const status = await navigator.permissions.query({ name: 'microphone' });
            if (status.state === 'denied') {
                showErrorToast('Microphone access is denied. Please allow microphone in browser settings.');
                return false;
            }
        } catch (_) {}
    }
    return true;
}

/**
 * Shows a lightweight error toast message in the UI.
 * @param {string} message - The error text to display.
 */
function showErrorToast(message) {
    try {
        if (typeof document === 'undefined' || typeof document.createElement !== 'function' || !document.body) {
            return;
        }
        const toast = document.createElement('div');
        toast.setAttribute('role', 'alert');
        toast.className = 'error-toast';
        toast.textContent = message;
        document.body.appendChild(toast);
        // Auto-remove after configured duration (falls back to 2400 ms)
        const duration = globalThis?.config?.toastDurationMs || 2400;
        setTimeout(() => {
            try { toast.remove(); } catch (_) {}
        }, duration);
    } catch (e) {
        console.error('[Converse] Failed to show error toast:', e);
    }
}

/**
 * Attaches the speech input controller to DOM UI elements.
 */
export function installSpeechInputUI(options = {}) {
    const input = document.getElementById('text-input');
    const vttButton = document.getElementById('voice-to-text-btn');
    const status = document.getElementById('speech-input-status');
    const composerShell = document.getElementById('input-bar-inner');
    const sendBtn = document.getElementById('send-message-btn');
    const controls = document.getElementById('dictation-controls');
    const cancelButton = document.getElementById('dictation-cancel');
    const confirmButton = document.getElementById('dictation-confirm');
    if (!input || !vttButton) return null;

    const visualizer = createDictationWaveform(document.getElementById('dictation-waveform'));
    let hasControllerStream = false;
    let monitorStream = null;
    let monitorRequested = false;
    let wasDictationUiActive = false;
    async function ensureWaveformMonitor() {
        if (hasControllerStream || monitorStream || monitorRequested) return;
        const gum = navigator?.mediaDevices?.getUserMedia;
        if (typeof gum !== 'function') return;
        monitorRequested = true;
        try {
            const stream = await gum.call(navigator.mediaDevices, {
                audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
            });
            const stateNow = controller?.getState?.();
            if (!stateNow || stateNow.mode !== 'dictation' || hasControllerStream) {
                stream.getTracks?.().forEach(t => t.stop());
                return;
            }
            monitorStream = stream;
            visualizer.start(stream);
        } catch (_) {
            // Browser or OS blocked parallel mic stream; onInterim pulse fallback handles bar motion.
        } finally {
            monitorRequested = false;
        }
    }
    function stopWaveformMonitor() {
        if (monitorStream) {
            try { monitorStream.getTracks?.().forEach(t => t.stop()); } catch (_) {}
            monitorStream = null;
        }
        hasControllerStream = false;
        visualizer.stop();
    }
    const draftControls = composerShell?.querySelectorAll?.('.composer-leading, .composer-entry, .composer-trailing') || [];
    const Recognition = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
    const dictationDraft = createDictationDraft();
    dictationDraft.reset(input.value || '');
    let writingTranscript = false;
    let recordingUi = false;

    input.addEventListener('input', event => {
        if (writingTranscript) return;
        delete input.dataset.inputSource;
        const currentVal = input.value;
        const state = controller?.getState?.();
        if (state?.mode === 'dictation' || state?.transcribing || state?.finishing || state?.submissionPending) {
            controller.stop({ disableConverse: true, cancelled: true });
            input.value = currentVal;
        }
        dictationDraft.reset(currentVal);
    });

    globalThis.resetSpeechInputCommittedText = () => {
        const state = controller.getState?.() || {};
        if (!state.converseEnabled && (state.mode === 'dictation' || state.listening || state.transcribing || state.finishing)) {
            controller.stop({ cancelled: true });
        }
        dictationDraft.reset(input.value || '');
    };

    function setStatusText(message = '') {
        if (!status) return;
        status.classList.remove('speech-listening-status');
        if (status.textContent !== message) status.textContent = message;
    }

    function notifyDraft() {
        if (!input.dispatchEvent) return;
        writingTranscript = true;
        try { input.dispatchEvent(new Event('input', { bubbles: true })); }
        finally { writingTranscript = false; }
    }

    function showRecording(active, ready) {
        if (!controls) return;
        controls.hidden = !active;
        if (confirmButton) confirmButton.disabled = !ready;
        if (active) composerShell?.classList.add('dictation-has-recorded');
        composerShell?.classList.toggle('is-dictating', active);
        if (recordingUi === active) return;
        for (const element of draftControls) element.inert = active;
        recordingUi = active;
        if (active) (ready ? confirmButton : cancelButton)?.focus?.();
        else {
            input.focus?.({ preventScroll: true });
            globalThis.autoResizeComposerTextarea?.();
        }
    }

    const controller = createSpeechInputController({
        Recognition,
        language: 'en-US',
        onSessionStart({ sessionId }) { dictationDraft.begin(sessionId, input.value); },
        onCaptureStream(stream) { if (stream) { hasControllerStream = true; if (monitorStream && monitorStream !== stream) { try { monitorStream.getTracks?.().forEach(t => t.stop()); } catch (_) {} monitorStream = null; } visualizer.start(stream); } else { stopWaveformMonitor(); } },
        onCancel(ids) {
            const value = dictationDraft.discard(ids, input.value);
            if (value !== input.value) { input.value = value; notifyDraft(); }
        },
        onInterim(text, state) {
            const isConverse = Boolean(state?.converseEnabled);
            const cleaned = cleanSpeechFillers(text);

            if (!isConverse) {
                // VTT Dictation: words stream directly into the chatbox (input textarea), NOT on the chat window
                if (!hasControllerStream && !monitorStream) visualizer.pulse?.(0.6);
                const fullText = dictationDraft.update(state.sessionId, cleaned, input.value);
                if (fullText === null) return;
                input.value = fullText;
                delete input.dataset.inputSource;
                if (!recordingUi) {
                    options.onComposerChanged?.();
                    globalThis.autoResizeComposerTextarea?.();
                }
            } else {
                globalThis.updateLiveSpeechTranscriptionOnScreen?.(cleaned, true, 'converse');
                globalThis.updateLiveConverseOverlay?.('listening', cleaned, true);
            }
        },
        async onFinal(text, event) {
            const cleaned = cleanPostStopTranscript(text);
            const isConverse = Boolean(event?.converseEnabled || event?.source === 'converse');

            // Strictly clear any live speech rows on the chat window
            globalThis.clearLiveSpeechTranscriptionOnScreen?.();

            if (!cleaned && isConverse) {
                // If user spoke nothing or random noise was captured, leave prompt window clean
                return;
            }

            if (isConverse && typeof options.onSubmit === 'function' && event?.autoSubmit !== false) {
                if (!String(input?.value || '').trim()) {
                    input.value = '';
                    delete input.dataset.inputSource;
                    options.onComposerChanged?.();
                    globalThis.handleComposerInput?.();
                }
                await options.onSubmit({
                    text: cleaned,
                    source: 'converse',
                    preserveTranscript: true,
                    interrupt: false
                });
            } else {
                // Enterprise VTT Dictation: Words appear in the chatbox, NOT on the chat window!
                const fullText = dictationDraft.update(event?.sessionId, cleaned, input.value, Boolean(event?.settled));
                if (fullText === null) return;
                input.value = fullText;
                delete input.dataset.inputSource;
                if (recordingUi && !event?.settled) return;

                try {
                    if (typeof input.dispatchEvent === 'function') {
                        const ev = typeof Event === 'function' ? new Event('input', { bubbles: true }) : { type: 'input', bubbles: true };
                        writingTranscript = true;
                        try { input.dispatchEvent(ev); } finally { writingTranscript = false; }
                    }
                } catch (_) {}

                options.onComposerChanged?.();
                globalThis.handleComposerInput?.();
                globalThis.autoResizeComposerTextarea?.();
                globalThis.toggleSendButton?.();

                if (controller.getState().mode === 'idle') {
                    try {
                        input.focus();
                        if (typeof input.setSelectionRange === 'function') {
                            input.setSelectionRange(input.value.length, input.value.length);
                        }
                    } catch (_) {}
                }
            }
        },
        onState(state) {
            if (!state.listening) {
                if (input && state.mode === 'idle' && wasDictationUiActive) {
                    try {
                        input.focus();
                        if (typeof input.setSelectionRange === 'function') {
                            input.setSelectionRange(input.value.length, input.value.length);
                        }
                    } catch (_) {}
                }
                if (!state.processing) {
                    globalThis.clearLiveSpeechTranscriptionOnScreen?.();
                }
            }
            const isListening = Boolean(state.listening);
            const isProcessing = Boolean(state.processing);
            const isCleaningUp = Boolean(state.transcribing) && !isListening;
            const isDictation = state.mode === 'dictation' && (isListening || state.starting);
            const isConverse = Boolean(state.converseEnabled);
            showRecording(isDictation, isListening);
            if (isDictation) { wasDictationUiActive = true; if (!hasControllerStream && !monitorStream) void ensureWaveformMonitor(); } else { stopWaveformMonitor(); if (state.mode === 'idle' && !isCleaningUp) wasDictationUiActive = false; }

            vttButton.classList.toggle('is-listening', isDictation);
            vttButton.classList.toggle('is-processing', isCleaningUp);
            vttButton.setAttribute('aria-pressed', isDictation ? 'true' : 'false');
            vttButton.setAttribute('aria-busy', isCleaningUp ? 'true' : 'false');

            if (sendBtn && !isConverse) { sendBtn.classList.remove('is-converse-active'); }
            globalThis.toggleSendButton?.();

            if (composerShell) {
                // Dictation edits the normal composer. These overlay classes hide/disable it.
                composerShell.classList.toggle('is-voice-active', isConverse && isListening);
                composerShell.classList.toggle('is-processing', isConverse && (isCleaningUp || (isListening && isProcessing)));
            }

            if (status) {
                if (!state.supported) {
                    setStatusText('Voice input unavailable in this browser.');
                } else {
                    setStatusText(state.transcribing ? (state.transcriptionPhase === 'cleanup' ? 'Cleaning up transcript...' : 'Transcribing voice...') : '');
                }
            }

            const overlayState = isConverse ? (globalThis.isConverseSpeechActive?.() ? 'speaking' : (isProcessing ? 'thinking' : (state.muted ? 'muted' : 'listening'))) : 'idle';
            globalThis.updateLiveConverseOverlay?.(overlayState);
            options.onStateChanged?.(state);
            globalThis.updateComposerPlaceholder?.();
        },
        onError(message) {
            globalThis.clearLiveSpeechTranscriptionOnScreen?.();
            const stillDictating = controller.getState().mode === 'dictation';
            vttButton.classList.toggle('is-listening', stillDictating);
            vttButton.setAttribute('aria-pressed', stillDictating ? 'true' : 'false');
            if (composerShell && !stillDictating) {
                composerShell.classList.remove('is-voice-active', 'is-processing');
            }
            setStatusText(message);
            showErrorToast(message);
            options.onError?.(message);
        }
    });

    let lastHandledEvent = null;
    globalThis.toggleVoiceToText = async (event) => {
        if (event) {
            if (event === lastHandledEvent) {
                event.stopImmediatePropagation?.();
                return false;
            }
            lastHandledEvent = event;
            event.stopImmediatePropagation?.();
        }
        const isCurrentlyDictating = controller.getState().mode === 'dictation';
        if (isCurrentlyDictating) {
            // Second press: user stops dictation (ChatGPT style)
            const res = await controller.toggleDictation();
            if (input && !controller.getState().transcribing) {
                try {
                    input.focus();
                    if (typeof input.setSelectionRange === 'function') {
                        input.setSelectionRange(input.value.length, input.value.length);
                    }
                    if (typeof input.dispatchEvent === 'function') {
                        const ev = typeof Event === 'function' ? new Event('input', { bubbles: true }) : { type: 'input', bubbles: true };
                        writingTranscript = true;
                        try { input.dispatchEvent(ev); } finally { writingTranscript = false; }
                    }
                } catch (_) {}
                options.onComposerChanged?.();
                globalThis.handleComposerInput?.();
                globalThis.autoResizeComposerTextarea?.();
                globalThis.toggleSendButton?.();
            }
            return res;
        } else {
            // First press: user starts dictation
            return controller.toggleDictation();
        }
    };

    globalThis.toggleConverseMode = () => controller.toggleConverse();

    globalThis.__installedToggleVoiceToText = globalThis.toggleVoiceToText;
    globalThis.JarvisSpeechInput = controller;
    // toggleConverse is exposed directly on controller
    globalThis.JarvisSpeechInput.resetCommittedText = globalThis.resetSpeechInputCommittedText;
    globalThis.syncVttUiState = () => controller.getState();
    globalThis.setVoiceInputLanguage = language => controller.setLanguage(language);
    confirmButton?.addEventListener('click', () => controller.stop());
    cancelButton?.addEventListener('click', () => controller.cancelDictation());

    // VTT button toggles dictation (Voice-to-Text)
    const hasInlineOnclick = typeof vttButton?.getAttribute === 'function' && Boolean(vttButton.getAttribute('onclick'));
    if (!hasInlineOnclick && typeof vttButton?.addEventListener === 'function') {
        vttButton.addEventListener('click', globalThis.toggleVoiceToText);
    }
    globalThis.addEventListener?.('jarvis:assistant-processing', event => {
        const state = controller.getState?.() || {};
        if (!event.detail?.active) {
            controller.setProcessing(false);
        } else if (state.listening || state.converseEnabled) {
            controller.setProcessing(true);
        }
    });
    globalThis.addEventListener?.('jarvis:interaction-state', event => {
        const next = event.detail?.state;
        if (['IDLE', 'INTERRUPTED', 'CANCELLED', 'ERROR'].includes(next)) {
            if (controller.getState().processing) {
                controller.setProcessing(false);
            }
        }
    });
    globalThis.addEventListener?.('pagehide', () => controller.stop({ disableConverse: true, cancelled: true }));
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('keydown', event => {
            const state = controller.getState();
            if (event.key === 'Escape' && (state.mode === 'dictation' || state.converseEnabled || state.transcribing || state.finishing)) {
                if (state.mode === 'dictation') controller.cancelDictation();
                else controller.stop({ disableConverse: true });
            }
        });
    }

    return controller;
}
