import { serializeRequestPayload, isPayloadTooLarge } from './request-payload.js';
import { getSpeechRecognitionPreferences, tryLocalSpeech, cloudSpeechLanguage } from './tinyasr-client.js';
import { createDictationController, createDictationDraft } from './dictation-session.js?v=2.5.0';
import { createDictationWaveform } from './dictation-waveform.js?v=2.5.0';
import { createVoiceRecordingBar } from './voice-recording-bar.js?v=2.5.0';
import { createConverseController } from './converse-controller.js?v=2.5.1';
import { createConverseTtsPlayer } from './converse-tts-player.js?v=2.5.0';

/**
 * Unified Enterprise Voice-to-Text (VTT / Dictation) Controller.
 * Primary STT: Native Browser Web Speech API (SpeechRecognition / webkitSpeechRecognition).
 * Fallback STT: Serverless MediaRecorder -> /api/stt (Whisper Large).
 * Features: Interim results, spoken punctuation, acronym capitalization and managed audio lifecycles.
 */

// One pause-sensitivity mapping everywhere (fast 0.9s / balanced 1.8s /
// patient 2.4s). The reactor press sends, so silence only ends a segment:
// a small thinking gap must not flip to transcribing or cut the turn.
export function conversePauseMsForSensitivity(sensitivity = 'balanced') {
    if (sensitivity === 'fast') return 900;
    if (sensitivity === 'patient') return 2400;
    return 1800;
}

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

// Spoken punctuation is only punctuation when it is used as punctuation.
// "the period is over", "a comma splice", "a new line of products" and
// "a dash of salt" mention the word itself: a determiner/possessive (or
// a noun modifier like "grace") before it, or a copula right after it,
// marks the literal noun use, so the word is kept. Dictated punctuation
// ("hello period", "hello comma this is...") has neither marker.
const LITERAL_PUNCT_PREV_WORDS = new Set([
    // Demonstratives (this/that) are excluded: they often end the clause
    // being punctuated ("what is this question mark"); literal uses of
    // them ("this comma is misplaced") are caught by the copula after.
    'the', 'a', 'an', 'each', 'every',
    'any', 'no', 'my', 'your', 'his', 'her', 'its', 'our', 'their', 'one',
    'first', 'second', 'third', 'last', 'next', 'grace', 'time', 'trial',
    'waiting', 'notice', 'billing', 'pay', 'school', 'class', 'cooling',
    'probation', 'transition', 'adjustment', 'historical', 'modern'
]);
const LITERAL_PUNCT_NEXT_WORDS = new Set([
    'is', 'was', 'are', 'were', 'seems', 'looks', 'splice', 'pain'
]);

function replaceSpokenPunctuation(text, pattern, replacement) {
    return text.replace(pattern, (match, ...rest) => {
        const offset = rest.at(-2);
        const whole = rest.at(-1);
        const prevWord = (whole.slice(0, offset).match(/([\p{L}\p{N}'’]+)[^\p{L}\p{N}'’]*$/u)?.[1] || '').toLowerCase();
        const nextWord = (whole.slice(offset + match.length).match(/^[^\p{L}\p{N}'’]*([\p{L}\p{N}'’]+)/u)?.[1] || '').toLowerCase();
        if (LITERAL_PUNCT_PREV_WORDS.has(prevWord) || LITERAL_PUNCT_NEXT_WORDS.has(nextWord)) {
            return match;
        }
        return replacement;
    });
}

// Intentional repetition ("No no no", "very very very good", "No, no")
// is emphasis, not a stutter. Shield it behind a placeholder while the
// stutter/phrase dedupe runs, then restore it verbatim. A plain double
// ("the the", "I I") is still deduped as before.
function protectIntentionalRepetition(text) {
    const saved = [];
    const protect = match => {
        saved.push(match);
        return `zxqjarvisrepeat${saved.length - 1}zxq`;
    };
    let out = String(text || '')
        .replace(/\b([\p{L}\p{N}'’]+)(?:[,\s]+\1\b){2,}/giu, protect)
        .replace(/\b(no|yes|yeah|wait|stop|please|never|now|go|help|okay|ok)(,\s+\1\b)+/giu, protect);
    return {
        text: out,
        restore(value) {
            return String(value || '').replace(/zxqjarvisrepeat(\d+)zxq/gi, (match, index) => {
                const original = saved[Number(index)] ?? match;
                // Sentence capitalisation may have capitalised the
                // placeholder; carry that onto the restored words.
                return /^[A-Z]/.test(match) && /^[a-z]/.test(original)
                    ? original.charAt(0).toUpperCase() + original.slice(1)
                    : original;
            });
        }
    };
}

export function cleanSpeechFillers(text = '', options = {}) {
    const preserveSteering = options?.preserveSteering === true;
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

    // 0. Spoken Punctuation & Line Breaks (Enterprise Dictation), keeping
    // literal mentions ("the period is over") as words.
    s = replaceSpokenPunctuation(s, /\b(?:new line|newline)\b/gi, '\n');
    s = replaceSpokenPunctuation(s, /\b(?:new paragraph)\b/gi, '\n\n');
    s = replaceSpokenPunctuation(s, /\b(?:full stop|period)\b/gi, '.');
    s = replaceSpokenPunctuation(s, /\b(?:comma)\b/gi, ',');
    s = replaceSpokenPunctuation(s, /\b(?:question mark)\b/gi, '?');
    s = replaceSpokenPunctuation(s, /\b(?:exclamation mark|exclamation point)\b/gi, '!');
    s = replaceSpokenPunctuation(s, /\b(?:colon)\b(?!\s*\d)/gi, ':');
    s = replaceSpokenPunctuation(s, /\b(?:semicolon)\b/gi, ';');
    s = replaceSpokenPunctuation(s, /\b(?:hyphen|dash)\b/gi, '-');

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
    if (!preserveSteering) {
        s = s.replace(/\b(?:i mean)\b/gi, '');
    }

    const leadingFillers = preserveSteering ? /^(?:like|basically|literally)[,\s]+/gi : /^(?:like|basically|literally|actually)[,\s]+/gi;
    const midFillers = preserveSteering ? /[,\s]+(?:basically|literally)[,\s]+/gi : /[,\s]+(?:basically|literally|actually)[,\s]+/gi;
    const trailingFillers = preserveSteering ? /[,\s]+(?:basically|literally)$/gi : /[,\s]+(?:basically|literally|actually)$/gi;
    s = s.replace(leadingFillers, '');
    // 'like' is only a filler if not preceded by pronouns/verbs (I, you, we, etc.) and not followed by objects (that, this, it, etc.)
    s = s.replace(/(?<!\b(?:i|you|we|they|he|she|it|who|would|could|should|do|does|did|dont|don't|looks?|sounds?|feels?|is|was|are|were|something|anything|nothing|more|just)\s+)\b(?:like)\b(?!\s+(?:that|this|these|those|it|to|a|an|the|me|you|us|them|him|her))/gi, '');
    s = s.replace(midFillers, ' ');
    s = s.replace(trailingFillers, '');

    // 3. Remove speech stutter / immediate duplicate words & phrases (e.g. "the the", "I like that i like that"),
    // shielding intentional repetition ("No no no") from the dedupe.
    const repetition = protectIntentionalRepetition(s);
    s = repetition.text;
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

    // 5. Enterprise Acronym Capitalization (context-aware for words like "rest" vs "REST API")
    const acronyms = ['AI', 'API', 'UI', 'UX', 'URL', 'HTML', 'CSS', 'JSON', 'SQL', 'AWS', 'GCP', 'CEO', 'CTO', 'CFO', 'GPS', 'PDF', 'OS', 'SDK', 'LLM', 'TTS', 'STT', 'VTT', 'GraphQL', 'ID'];
    for (const acr of acronyms) {
        s = s.replace(new RegExp(`(?<!\\w\\.)\\b${acr}\\b(?!\\.[A-Za-z0-9])`, 'gi'), acr);
    }
    s = s.replace(/\brest\b(?=\s+(?:API|APIs|endpoint|endpoints|service|services|client|server|request|requests|call|calls|route|routes|interface|architecture)\b)/gi, 'REST');

    // 6. Clean punctuation spacing (preserving tech/domain dots like Next.js, example.com, api.py)
    s = s.replace(/,\s*,+/g, ',');
    s = s.replace(/[,;:]\s*([.?!])/g, '$1');
    s = s.replace(/[ \t]+([,.:;?!])/g, '$1');
    s = s.replace(/([,;:?!])(?=[^\s\d\n])/g, '$1 ');
    s = s.replace(/\.(?=[^\s\d\n])(?!(?:js|ts|mjs|cjs|jsx|tsx|py|go|rs|java|cpp|css|html|json|yaml|yml|md|sql|sh|com|org|net|io|dev|app|ai|edu|gov|in|uk)\b)/gi, '. ');
    s = s.replace(/\b([A-Za-z]+)\s+-\s+([A-Za-z]+)\b/g, '$1-$2');
    s = s.replace(/[ \t]*\n[ \t]*/g, '\n');
    s = s.replace(/\n{3,}/g, '\n\n');

    // 7. Sentence capitalization (at start of string, or after terminal punctuation / newline / colon)
    s = s.replace(/(^\s*|\n\s*|[.!?:]\s+)([a-z])/g, (_, prefix, letter) => prefix + letter.toUpperCase());

    // 8. Clean excessive horizontal whitespace, preserving intentional leading newlines for multi-turn dictation
    s = s.replace(/[ \t]{2,}/g, ' ');
    s = s.replace(/^[ \t]+|[ \t]+$/g, '');
    s = s.replace(/\n+$/, '');

    // 9. Pure noise / acoustic punctuation suppression:
    // If no alphanumeric word tokens remain, discard completely as acoustic noise/silence
    if (!/[\p{L}\p{N}]/u.test(s)) {
        return '';
    }

    return repetition.restore(s);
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
    // Handle mobile Web Speech revising 1 early word while re-emitting the whole utterance.
    if (!/[.?!]$/.test(b) && bNorm.length >= 4 && incNorm.length >= bNorm.length) {
        let matches = 0;
        for (let idx = 0; idx < bNorm.length; idx++) {
            if (bNorm[idx] && bNorm[idx] === incNorm[idx]) matches++;
        }
        if (matches === bNorm.length - 1) {
            return inc;
        }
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

    // Restart handoff with one revised word in the overlap
    // ("...to the store" -> "to the shop tomorrow"): replace the
    // overlapped span rather than duplicating "to the" or losing "shop".
    for (let k = Math.min(12, maxOverlap); k >= 3; k--) {
        const suffix = bNorm.slice(-k);
        if (!suffix[0] || suffix[0] !== incNorm[0]) continue;
        const matches = suffix.filter((w, j) => w && w === incNorm[j]).length;
        if (matches >= k - 1) {
            return [...bWords.slice(0, -k), ...incWords].join(' ');
        }
    }

    return `${b} ${inc}`.replace(/^[ \t]+|[ \t]+$/g, '');
}

export function cleanPostStopTranscript(text = '', options = {}) {
    let s = cleanSpeechFillers(text, options);
    if (!s) return '';
    const repetition = protectIntentionalRepetition(s);
    s = repetition.text.replace(/\b([\p{L}\p{N}']+(?:\s+[\p{L}\p{N}']+){1,24})\b(?:\s*[,.;!?]?\s+)\1\b/giu, '$1');
    return cleanSpeechFillers(repetition.restore(s), options);
}

export function isGenuineSpeech(text = '') {
    if (!text || typeof text !== 'string') return false;
    const cleaned = cleanSpeechFillers(text);
    return Boolean(cleaned && /[\p{L}\p{N}]/u.test(cleaned));
}

export function normalizeVoiceInputLanguage(_language = '') {
    return 'en-US';
}

export function detectSpokenLanguage(_text = '') {
    return 'en-US';
}

export function detectLanguageSwitchCommand(_text = '') {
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

// Long dictation segmentation: roll the MediaRecorder every ~75s (or at
// the size threshold) and transcribe segments sequentially in order while
// recording continues into the next segment. Segment audio is capped at
// 2.8MB so its base64 form stays under the 4MB JSON request budget
// (3.5MB of audio would encode to ~4.7MB and be rejected).
export const DICTATION_SEGMENT_MS = 75000;
export const DICTATION_SEGMENT_BYTES = Math.floor(2.8 * 1024 * 1024);
export const DICTATION_MAX_TOTAL_BYTES = 50 * 1024 * 1024;

export function shouldSegmentDictation({ elapsedMs = 0, bytes = 0 } = {}, config = {}) {
    const segmentMs = Number(config.segmentMs) || DICTATION_SEGMENT_MS;
    const segmentBytes = Number(config.segmentBytes) || DICTATION_SEGMENT_BYTES;
    return elapsedMs >= segmentMs || bytes >= segmentBytes;
}

/** Sequential segment transcripts are non-overlapping audio: append plainly. */
export function appendSegmentTranscript(completed = '', segment = '') {
    const done = String(completed || '').trim();
    const next = String(segment || '').trim();
    if (!done) return next;
    if (!next) return done;
    if (next.startsWith('\n')) return `${done}${next}`;
    return `${done} ${next}`;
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

    // Segmentation state (reset per capture).
    const segmentMs = Math.max(10, Number(options.segmentMs) || DICTATION_SEGMENT_MS);
    const segmentBytes = Math.max(1024, Number(options.segmentBytes) || DICTATION_SEGMENT_BYTES);
    const maxTotalBytes = Math.max(segmentBytes, Number(options.maxTotalBytes) || DICTATION_MAX_TOTAL_BYTES);
    const maxDurationMs = options.maxDurationMs === null
        ? 0
        : Math.max(0, Number(options.maxDurationMs) || 15 * 60 * 1000);
    let segmentTimer = null;
    let capWarnTimer = null;
    let capTimer = null;
    let segmentIndex = 0;
    let segmentByteCount = 0;
    let totalByteCount = 0;
    let completedText = '';
    let failedSegments = 0;
    let lastSegmentError = null;
    let segmentQueue = Promise.resolve();
    let finalStopRequested = false;
    let rolloverPending = false;
    let finalDeliveryStarted = false;
    let captureLanguage = 'en-US';
    let speechPrefs = options.speechPrefs || getSpeechRecognitionPreferences();
    let sizeCapWarned = false;

    const onTranscribed = options.onTranscribed || (() => {});
    const onError = options.onError || (() => {});
    const onState = options.onState || (() => {});
    const fetchImpl = (...args) => (options.fetch || globalThis.fetch)(...args);

    function clearSegmentTimers() {
        if (segmentTimer) { clearTimeout(segmentTimer); segmentTimer = null; }
        if (capWarnTimer) { clearTimeout(capWarnTimer); capWarnTimer = null; }
        if (capTimer) { clearTimeout(capTimer); capTimer = null; }
    }

    function releaseStreamTracks() {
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

    function requestFinalStop({ keepStream = false, discard = false } = {}) {
        if (discard) discardOnStop = true;
        keepStreamOnStop = keepStream;
        finalStopRequested = true;
        if (segmentTimer) { clearTimeout(segmentTimer); segmentTimer = null; }
        if (mediaRecorder && mediaRecorder.state !== 'inactive') {
            try { mediaRecorder.stop(); } catch (_) { void deliverFinal(captureId); }
        } else if (!isRecording) {
            void deliverFinal(captureId);
        }
    }

    function scheduleSuspendedFallback() {
        if (fallbackCaptureTimer) clearTimeout(fallbackCaptureTimer);
        if (typeof options.shouldAutoStopOnSilence !== 'function' || !options.shouldAutoStopOnSilence()) return;
        fallbackCaptureTimer = setTimeout(() => {
            fallbackCaptureTimer = null;
            if (!isRecording || !mediaRecorder || mediaRecorder.state !== 'recording') return;
            if (!audioCtx || audioCtx.state !== 'running') {
                requestFinalStop({ keepStream: true });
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
                    if (typeof options.shouldAutoStopOnSilence === 'function' && !options.shouldAutoStopOnSilence()) {
                        return;
                    }
                    if (!silenceTimer) {
                        silenceTimer = setTimeout(() => {
                            silenceTimer = null;
                            speechDetected = false;
                            if (isRecording && mediaRecorder && mediaRecorder.state === 'recording') {
                                requestFinalStop({ keepStream: true });
                            }
                        }, 850);
                    }
                } else if (!speechDetected && typeof options.shouldAutoStopOnSilence === 'function' && options.shouldAutoStopOnSilence() && (Date.now() - startedMonitorAt) > 25000) {
                    // Reset idle Converse Whisper buffer every 25s so it never exceeds the upload budget
                    requestFinalStop({ keepStream: true, discard: true });
                }
            }, 60);
        } catch (_) {}
    }

    function readBlobBase64(blob) {
        return new Promise((resolve, reject) => {
            try {
                const reader = new FileReader();
                reader.onloadend = () => resolve(String(reader.result || '').split(',')[1] || '');
                reader.onerror = () => reject(reader.error || new Error('read_failed'));
                reader.readAsDataURL(blob);
            } catch (err) {
                reject(err);
            }
        });
    }

    async function transcribeSegment(blob, mime, id) {
        if (speechPrefs.mode === 'local' || (speechPrefs.mode === 'auto' && speechPrefs.prepared)) {
            const localController = new AbortController();
            transcription = localController;
            const budget = Math.max(1, Number(options.transcriptionTimeoutMs) || 20000);
            let local;
            try {
                local = await tryLocalSpeech(blob, {prefs: speechPrefs, signal: localController.signal,
                    timeoutMs: Math.min(speechPrefs.mode === 'local' ? 16000 : 5000, Math.max(1, budget - 100)),
                    transcribe: options.localTranscriber});
            } finally {
                if (transcription === localController) transcription = null;
            }
            if (id !== captureId || localController.signal.aborted) return {ok:false,code:'cancelled'};
            if (local) return local;
        }
        let base64Audio = '';
        try {
            base64Audio = await readBlobBase64(blob);
        } catch (err) {
            return { ok: false, code: 'stt_network_error', error: err };
        }
        if (!base64Audio) return { ok: false, code: 'transcription_empty' };
        if (id !== captureId) return { ok: false, code: 'cancelled' };

        let body;
        try {
            body = serializeRequestPayload({
                audioBase64: base64Audio,
                mimeType: mime,
                language: cloudSpeechLanguage(speechPrefs, captureLanguage || options.language || 'en-US'),
                model: options.model || 'whisper-large-v3-turbo',
                filterHallucinations: true
            });
        } catch (err) {
            return { ok: false, code: isPayloadTooLarge(err) ? 'audio_too_large' : 'stt_network_error', error: err };
        }

        // One automatic retry for transient failures; a segment that
        // still fails is reported as a partial failure, never silently
        // dropped and never taking completed segments with it.
        for (let attempt = 0; attempt <= 1; attempt++) {
            if (id !== captureId) return { ok: false, code: 'cancelled' };
            const requestController = new AbortController();
            transcription = requestController;
            let timedOut = false;
            const sttTimeoutMs = Math.max(1, Number(options.transcriptionTimeoutMs) || 20000);
            const timeout = setTimeout(() => { timedOut = true; requestController.abort(); }, sttTimeoutMs);
            try {
                const res = await fetchImpl('/api/stt', {
                    method: 'POST',
                    signal: requestController.signal,
                    headers: { 'Content-Type': 'application/json' },
                    body
                });
                const data = await res.json().catch(err => {
                    if (requestController.signal.aborted) throw err;
                    return {};
                });
                if (id !== captureId || requestController.signal.aborted) return { ok: false, code: 'cancelled' };
                if (res.ok && data?.success && typeof data.text === 'string') {
                    return { ok: true, text: data.text };
                }
                const code = res.status === 413 || data?.error?.code === 'request_too_large'
                    ? 'audio_too_large'
                    : data?.fallbackToBrowser
                        ? 'fallback_to_browser'
                        : (res.status === 415 || data?.error?.code === 'unsupported_audio')
                            ? 'unsupported_format'
                            : 'transcription_empty';
                // Retry in the background while recording continues;
                // after Stop, deliver the preserved text + error UX
                // promptly instead of delaying the final result.
                const retryable = attempt === 0 && !finalStopRequested
                    && !data?.fallbackToBrowser
                    && (res.status === 429 || res.status >= 500);
                if (retryable) {
                    await new Promise(resolve => setTimeout(resolve, Math.max(0, Number(options.segmentRetryDelayMs ?? 300))));
                    continue;
                }
                return { ok: false, code, error: data?.error, status: res.status };
            } catch (err) {
                if (id !== captureId || (requestController.signal.aborted && !timedOut)) {
                    return { ok: false, code: 'cancelled' };
                }
                if (attempt === 0 && !finalStopRequested && !isPayloadTooLarge(err)) {
                    await new Promise(resolve => setTimeout(resolve, Math.max(0, Number(options.segmentRetryDelayMs ?? 300))));
                    continue;
                }
                return {
                    ok: false,
                    code: timedOut ? 'transcription_timeout' : isPayloadTooLarge(err) ? 'audio_too_large' : 'stt_network_error',
                    error: err
                };
            } finally {
                clearTimeout(timeout);
                if (transcription === requestController) transcription = null;
            }
        }
        return { ok: false, code: 'transcription_empty' };
    }

    function enqueueSegment(blob, mime, id, index) {
        // Sequential chain: segments append strictly in recording order
        // even if a later segment would have finished first.
        segmentQueue = segmentQueue.then(async () => {
            if (id !== captureId) return;
            const result = await transcribeSegment(blob, mime, id);
            if (id !== captureId || result.code === 'cancelled') return;
            if (result.ok) {
                if (result.text.trim()) {
                    completedText = appendSegmentTranscript(completedText, result.text);
                    options.onPartialTranscript?.(completedText, {
                        segmentIndex: index,
                        segmentCount: index + 1,
                        failedSegments
                    });
                }
                // Empty segment = silence between segments; skip it.
            } else {
                failedSegments += 1;
                lastSegmentError = result;
                options.onSegmentError?.({
                    ...result,
                    segmentIndex: index,
                    partialText: completedText,
                    failedSegments
                });
            }
        }).catch(() => { /* queue must never reject into the voice flow */ });
        return segmentQueue;
    }

    async function deliverFinal(id) {
        // One capture delivers exactly one final result, even if Stop is
        // pressed again while segments are still transcribing.
        if (id !== captureId || finalDeliveryStarted) return;
        finalDeliveryStarted = true;
        await segmentQueue;
        if (id !== captureId) return;
        clearSegmentTimers();
        isRecording = false;
        onState({ recording: false, processing: false });
        if (completedText.trim()) {
            if (failedSegments > 0) {
                onError({
                    code: 'segment_failed',
                    partialText: completedText,
                    failedSegments,
                    error: lastSegmentError?.error
                });
            } else {
                onTranscribed(completedText);
            }
        } else if (lastSegmentError) {
            onError(lastSegmentError);
        } else {
            onError({ code: 'transcription_empty' });
        }
    }

    function rolloverSegment() {
        if (!isRecording || rolloverPending || finalStopRequested) return;
        if (!mediaRecorder || mediaRecorder.state === 'inactive') return;
        rolloverPending = true;
        if (segmentTimer) { clearTimeout(segmentTimer); segmentTimer = null; }
        try { mediaRecorder.stop(); } catch (_) { rolloverPending = false; }
    }

    function startSegmentRecorder(id, mimeTypes) {
        const chosenMime = mimeTypes.find(t => typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(t)) || '';
        const recorder = chosenMime ? new MediaRecorder(mediaStream, { mimeType: chosenMime }) : new MediaRecorder(mediaStream);
        mediaRecorder = recorder;
        const chunks = [];
        segmentByteCount = 0;
        const segmentStartedAt = Date.now();
        recorder.onerror = event => {
            if (id !== captureId || mediaRecorder !== recorder) return;
            const partialText = completedText;
            cancel();
            onError({ code: 'recorder_error', error: event.error, partialText });
        };
        recorder.ondataavailable = event => {
            if (id !== captureId || mediaRecorder !== recorder) return;
            if (!event.data || event.data.size === 0) return;
            chunks.push(event.data);
            segmentByteCount += event.data.size;
            totalByteCount += event.data.size;
            if (!sizeCapWarned && totalByteCount >= maxTotalBytes * 0.8) {
                sizeCapWarned = true;
                options.onCapWarning?.('This dictation is approaching its size limit. Your words so far are saved.');
            }
            if (totalByteCount >= maxTotalBytes && !finalStopRequested) {
                options.onCapReached?.('Dictation stopped at its size limit. Your words are saved — tap the microphone to continue.');
                requestFinalStop({ keepStream: keepStreamOnStop });
                return;
            }
            if (shouldSegmentDictation(
                { elapsedMs: Date.now() - segmentStartedAt, bytes: segmentByteCount },
                { segmentMs, segmentBytes }
            )) {
                rolloverSegment();
            }
        };
        recorder.onstop = () => {
            if (id !== captureId || mediaRecorder !== recorder) return;
            // A recorder that stops on its own (not our rollover, not a
            // requested final stop) ends the clip: transcribe as final.
            if (!rolloverPending && !finalStopRequested && !discardOnStop) {
                finalStopRequested = true;
            }
            if (segmentTimer) { clearTimeout(segmentTimer); segmentTimer = null; }
            const mime = recorder.mimeType || chunks[0]?.type || 'audio/webm';
            const blob = chunks.length ? new Blob(chunks, { type: mime }) : null;
            chunks.length = 0;

            if (discardOnStop) {
                discardOnStop = false;
                finalStopRequested = false;
                rolloverPending = false;
                isRecording = false;
                completedText = '';
                failedSegments = 0;
                lastSegmentError = null;
                onState({ recording: false, processing: false });
                options.onIdleRollover?.();
                return;
            }

            if (blob && (blob.size > 0 || segmentByteCount > 0)) {
                enqueueSegment(blob, mime, id, segmentIndex);
                segmentIndex += 1;
            }

            if (finalStopRequested) {
                isRecording = false;
                onState({ recording: false, processing: true });
                if (volumeMonitorInterval) {
                    clearInterval(volumeMonitorInterval);
                    volumeMonitorInterval = null;
                }
                if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null; }
                if (fallbackCaptureTimer) { clearTimeout(fallbackCaptureTimer); fallbackCaptureTimer = null; }
                if (sourceNode) {
                    try { sourceNode.disconnect(); } catch (_) {}
                    sourceNode = null;
                }
                if (analyser) {
                    try { analyser.disconnect(); } catch (_) {}
                    analyser = null;
                }
                if (keepStreamOnStop) {
                    try { mediaStream?.getAudioTracks().forEach(t => { t.enabled = false; }); } catch (_) {}
                } else {
                    releaseStreamTracks();
                }
                void deliverFinal(id);
                return;
            }

            // Rollover: keep recording on the same stream while the
            // finished segment transcribes in the sequential queue.
            rolloverPending = false;
            try {
                startSegmentRecorder(id, mimeTypes);
                isRecording = true;
                onState({ recording: true, processing: false });
            } catch (err) {
                isRecording = false;
                onState({ recording: false, processing: true });
                if (!keepStreamOnStop) releaseStreamTracks();
                lastSegmentError = lastSegmentError || { code: 'recorder_error', error: err };
                void deliverFinal(id);
            }
        };
        try {
            recorder.start(500);
        } catch {
            recorder.start();
        }
        segmentTimer = setTimeout(rolloverSegment, segmentMs);
        segmentTimer?.unref?.();
        return recorder;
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
        finalStopRequested = false;
        rolloverPending = false;
        finalDeliveryStarted = false;
        segmentIndex = 0;
        segmentByteCount = 0;
        totalByteCount = 0;
        completedText = '';
        failedSegments = 0;
        lastSegmentError = null;
        segmentQueue = Promise.resolve();
        sizeCapWarned = false;
        captureLanguage = language || options.language || 'en-US';
        speechPrefs = options.speechPrefs || getSpeechRecognitionPreferences();
        try {
            if (options.monitorConverse !== false) ensureAudioContext();
            if (existingStream) mediaStream = existingStream;
            const hasLiveTracks = mediaStream && mediaStream.active && mediaStream.getAudioTracks().some(t => t.readyState === 'live' && !t.muted);
            if (hasLiveTracks) {
                mediaStream.getAudioTracks().forEach(t => { t.enabled = true; });
            } else {
                if (mediaStream) releaseStreamTracks();
                const acquired = await acquireMicrophone();
                if (id !== captureId) { acquired.getTracks().forEach(track => track.stop()); mediaStream = null; return false; }
                mediaStream = acquired;
            }

            if (options.monitorConverse !== false) setupAudioAnalyser(mediaStream);

            const mimeTypes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/wav'];
            startSegmentRecorder(id, mimeTypes);
            isRecording = true;
            if (maxDurationMs > 0) {
                const warnBeforeMs = Math.min(60000, Math.floor(maxDurationMs / 2));
                if (warnBeforeMs > 0) {
                    capWarnTimer = setTimeout(() => {
                        if (id !== captureId || !isRecording) return;
                        options.onCapWarning?.('Dictation will stop at its time limit soon. Your words so far are saved.');
                    }, maxDurationMs - warnBeforeMs);
                    capWarnTimer?.unref?.();
                }
                capTimer = setTimeout(() => {
                    if (id !== captureId || !isRecording) return;
                    options.onCapReached?.('Dictation stopped at its time limit. Your words are saved — tap the microphone to continue.');
                    requestFinalStop({ keepStream: keepStreamOnStop });
                }, maxDurationMs);
                capTimer?.unref?.();
            }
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

    function stop(stopOptions = {}) {
        if (starting && !isRecording) { cancel(); return; }
        keepStreamOnStop = stopOptions.keepStream === true;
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
        // Record the final-stop intent BEFORE inspecting the recorder:
        // during a segment rollover the recorder is already 'inactive'
        // (stop() transitions synchronously) while its onstop is still
        // pending. Setting the flag only for an active recorder let that
        // onstop treat the rollover as routine and start a new segment,
        // resuming the microphone after the user pressed Stop. With the
        // flag set, the pending onstop takes the final-stop path instead:
        // it enqueues the finished segment, releases/disables the stream
        // and delivers the transcript, and no new segment starts.
        finalStopRequested = true;
        if (segmentTimer) { clearTimeout(segmentTimer); segmentTimer = null; }
        if (mediaRecorder && mediaRecorder.state !== 'inactive') {
            try {
                mediaRecorder.stop();
            } catch (err) {
                isRecording = false;
                releaseStreamTracks();
                onState({ recording: false, processing: false });
                onError({ code: 'stt_network_error', error: err, partialText: completedText });
            }
        } else if (!rolloverPending && !isRecording && segmentIndex > 0) {
            void deliverFinal(captureId);
        }
        isRecording = false;
    }

    function cancel() {
        captureId++;
        starting = false;
        isRecording = false;
        finalStopRequested = false;
        rolloverPending = false;
        clearSegmentTimers();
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
        onState({ recording: false, processing: false });
    }

    return {
        start,
        stop,
        cancel,
        isSupported,
        isRecording: () => isRecording,
        getSegmentState: () => ({
            segmentCount: segmentIndex,
            completedText,
            failedSegments,
            totalByteCount
        })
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
    function readSavedPauseMs() {
        try {
            const raw = globalThis.localStorage?.getItem('jarvis_voice_prefs_v1');
            const parsed = raw ? JSON.parse(raw) : null;
            return conversePauseMsForSensitivity(parsed?.pauseSensitivity);
        } catch { /* fallback to default */ }
        return conversePauseMsForSensitivity('balanced');
    }
    function readSavedNearFieldMode() {
        try {
            const raw = globalThis.localStorage?.getItem('jarvis_voice_prefs_v1');
            const parsed = raw ? JSON.parse(raw) : null;
            return parsed?.nearFieldMode === 'strict' || parsed?.nearFieldMode === 'off'
                ? parsed.nearFieldMode : 'balanced';
        } catch { return 'balanced'; }
    }
    function getConverseController() {
        converse ||= createConverseController({
            ...options,
            vad: { ...(options.vad || {}), endOfSpeechSilenceMs: readSavedPauseMs(), nearFieldMode: options.vad?.nearFieldMode || readSavedNearFieldMode() },
            cleanTranscript: text => cleanPostStopTranscript(text, { preserveSteering: true }),
            evaluateTurnCompleteness,
            isGenuineSpeech,
            normalizeLanguage: normalizeVoiceInputLanguage,
            onTelemetry(info) {
                options.onTelemetry?.(info);
                if (info?.event === 'audio_level') options.onAudioLevel?.(info);
            }
        });
        return converse;
    }
    const controller = {
        getState: () => current().getState(),
        cancelDictation: sessionId => dictation.cancelActive(sessionId ?? null),
        setLanguage: value => current().setLanguage(value),
        toggleDictation(settings) {
            if (converseActive) { globalThis.stopConverseSpeech?.('dictation_started'); converse?.stop({ disableConverse: true, cancelled: true }); converseActive = false; }
            if (dictation.getState().mode !== 'dictation' && isMicBlockedSync()) return Promise.resolve(false);
            return dictation.toggleDictation(settings);
        },
        start(settings = {}) {
            if (settings.converse || converseActive) {
                if (isMicBlockedSync()) return Promise.resolve(false);
                dictation.stop({ cancelled: true });
                const activeConverse = getConverseController();
                converseActive = true;
                const startPromise = activeConverse.start({ ...settings, converse: true });
                if (!globalThis.JarvisPermissions?.getPermissionChoices && globalThis.JarvisPermissions?.getEffectivePermission) {
                    void globalThis.JarvisPermissions.getEffectivePermission('microphone').then(perm => {
                        if (perm && !perm.allowed && (perm.state === 'disabled_by_user' || perm.state === 'denied')) {
                            activeConverse.stop({ disableConverse: true, cancelled: true, reason: perm.state });
                            converseActive = false;
                            options.onError?.('Microphone access is off. Enable Microphone in Settings > Permissions or your browser settings.');
                        }
                    }).catch(() => {});
                }
                return Promise.resolve(startPromise).then(started => {
                    if (!started && !activeConverse.getState().converseEnabled) converseActive = false;
                    return started;
                });
            }
            if (isMicBlockedSync()) return Promise.resolve(false);
            return dictation.start();
        },
        async toggleConverse() {
            if (converseActive) {
                converse?.stop({ disableConverse: true, cancelled: true });
                converseActive = false;
                return false;
            }
            return controller.start({ converse: true });
        },
        stop(settings = {}) {
            current().stop(settings);
            if (settings.disableConverse || settings.cancelled || settings.releaseStream) {
                if (converseActive && !converse?.getState().converseEnabled) converseActive = false;
                else if (settings.disableConverse) converseActive = false;
            }
        },
        setProcessing: value => current().setProcessing(value),
        prepareSubmit: () => converseActive ? Promise.resolve(true) : dictation.prepareSubmit(),
        pauseForSpeech: () => converseActive ? converse?.pauseForSpeech?.() : false,
        noteSpeechPlaybackStarted: () => converseActive ? (converse?.noteSpeechPlaybackStarted?.() ?? false) : false,
        noteSpeechPlaybackEnded: () => converseActive ? (converse?.noteSpeechPlaybackEnded?.() ?? false) : false,
        resumeListening: opts => converseActive ? converse?.resumeListening?.(opts) : false,
        resumeFromGesture: () => converseActive ? (converse?.resumeFromGesture?.() ?? Promise.resolve(false)) : Promise.resolve(false),
        getConverseAudioSession: () => converse?.getAudioSession?.() || null,
        setConverseVadConfig: partial => converse?.setVadConfig?.(partial) || null,
        setTtsReference: info => converseActive ? (converse?.setTtsReference?.(info) ?? false) : false,
        discardUtterance: () => converseActive ? (converse?.discardUtterance?.() ?? false) : false,
        endpointNow: () => converseActive ? (converse?.endpointNow?.() ?? false) : false,
        _callbacks: { onInterim: options.onInterim || (() => {}), onFinal: options.onFinal || (() => {}), onState: options.onState || (() => {}), onError: options.onError || (() => {}) }
    };
    return controller;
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

// The legacy primary click handler consumes this flag. Keep it set for the
// whole gesture, not for a timer measured from the instant voice mode ends.
export function installConverseLongPress(button, { isActive, endMode }) {
    if (!button?.addEventListener) return;
    const holdMs = 650;
    let gesture = null;
    let timer = null;

    function clearGesture() {
        if (timer !== null) clearTimeout(timer);
        timer = null;
        gesture = null;
    }
    function finishHold(current) {
        if (gesture !== current || current.completed || !isActive()) return;
        current.completed = true;
        globalThis.__jarvisConverseLongPressSuppressUntil = Infinity;
        endMode();
    }
    function matches(event) {
        return gesture !== null && event.pointerId === gesture.pointerId;
    }

    button.addEventListener('pointerdown', event => {
        if (event.isPrimary === false || event.button !== 0) return;
        if (gesture && !matches(event)) return;
        clearGesture();
        // A new press is intentional even if the previous release produced
        // no click (for example, when the UI moved as voice mode ended).
        globalThis.__jarvisConverseLongPressSuppressUntil = 0;
        if (!isActive()) return;
        const current = {
            pointerId: event.pointerId,
            x: Number(event.clientX || 0),
            y: Number(event.clientY || 0),
            startedAt: event.timeStamp,
            completed: false
        };
        gesture = current;
        // Real pointer capture keeps this gesture attached to the button
        // while the composer moves or the reactor changes visual state.
        // Synthetic events and old browsers may not allow capture.
        try { button.setPointerCapture?.(event.pointerId); } catch (_) {}
        timer = setTimeout(() => {
            timer = null;
            finishHold(current);
        }, holdMs);
        timer?.unref?.();
    });
    button.addEventListener('pointermove', event => {
        if (!matches(event) || gesture.completed) return;
        if (Math.hypot(Number(event.clientX || 0) - gesture.x, Number(event.clientY || 0) - gesture.y) > 12) {
            // A drag is not a tap or a long press. Pointer capture can make
            // the release target the button even when the pointer left it.
            globalThis.__jarvisConverseLongPressSuppressUntil = Infinity;
            clearGesture();
        }
    });
    button.addEventListener('pointerup', event => {
        if (!matches(event)) return;
        const current = gesture;
        // If the event loop delayed the timer, honor a completed hold on
        // release using event timestamps rather than the wall-clock delay.
        if (!current.completed && event.timeStamp - current.startedAt >= holdMs) finishHold(current);
        clearGesture();
    });
    button.addEventListener('pointerleave', event => {
        if (matches(event) && !button.hasPointerCapture?.(event.pointerId)) clearGesture();
    });
    for (const type of ['pointercancel', 'lostpointercapture']) {
        button.addEventListener(type, event => { if (matches(event)) clearGesture(); });
    }
    button.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') globalThis.__jarvisConverseLongPressSuppressUntil = 0;
    });
    button.addEventListener('contextmenu', event => {
        if (isActive() || gesture?.completed) event.preventDefault?.();
    });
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
    if (!input || !vttButton) return null;

    const visualizer = createDictationWaveform(document.getElementById('voice-recording-waveform'));
    let wasDictationUiActive = false;
    function stopWaveformMonitor() {
        visualizer.stop();
    }
    const Recognition = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
    const dictationDraft = createDictationDraft({
        // Wholesale replace discovered by begin()/update() (programmatic
        // composer replacement with no 'input' event) must cancel the
        // sessions themselves, not just their draft slots.
        onCancelled(ids) { for (const id of ids) controller?.cancelDictation(id); }
    });
    dictationDraft.reset(input.value || '');
    let writingTranscript = false;

    // Shared recording-bar presentation state. The controllers own the
    // recording; this layer mirrors transcript/timer/phase into the bar.
    // Bar transcript is per dictation session: an older clip finishing
    // while a newer one records must not overwrite the newer clip's bar
    // text (composer ordering is dictationDraft's job, separately).
    const dictationBarBySession = new Map();
    let lastDictationSessionId = null;
    const dictationBarText = sessionId => dictationBarBySession.get(sessionId)
        || { settled: '', interim: '' };
    const displayedDictationSessionId = (state = {}) => state.activeSessionId
        ?? state.pendingSessionIds?.[0] ?? state.sessionId ?? null;
    let typedWhileTranscribing = false;
    let dictationFrozenMs = null;
    let dictationFrozenFor = null;
    let dictationSendInFlight = false;
    let errorView = null;
    let errorTimer = null;
    let transientBarLabel = '';
    let transientTimer = null;
    // Terminal errors arrive just after the settling state hides the bar;
    // remember the last shown view so the error phase can replace it.
    let lastBarView = null;

    const voiceBar = createVoiceRecordingBar({
        root: document.getElementById('voice-recording-bar'),
        transcript: document.getElementById('voice-bar-transcript'),
        settled: document.getElementById('voice-bar-settled'),
        interim: document.getElementById('voice-bar-interim'),
        placeholder: document.getElementById('voice-bar-placeholder'),
        stateLabel: document.getElementById('voice-bar-state-label'),
        timer: document.getElementById('voice-bar-timer'),
        deleteButton: document.getElementById('voice-bar-delete'),
        stopButton: document.getElementById('voice-bar-stop'),
        sendButton: document.getElementById('voice-bar-send'),
        claimFocusFrom: composerShell,
        onDelete: () => handleBarDelete(),
        onStop: () => handleBarStop(),
        onSend: () => handleBarSend()
    });

    // Restore composer focus only when focus is unowned (body), already
    // in the composer, or still inside the voice bar. Never steal it
    // from a modal/sidebar/other field, and never yank the cursor to the
    // end while the user is typing in the composer.
    function focusComposerIfUnowned() {
        const active = document.activeElement || null;
        const barRoot = document.getElementById('voice-recording-bar');
        const inside = ancestor => Boolean(active && ancestor
            && (active === ancestor || ancestor.contains?.(active)));
        if (active && active !== document.body && active !== input
            && !inside(composerShell) && !inside(barRoot)) return false;
        try {
            if (active !== input) input.focus();
            // Bar-hide may have just restored focus to the composer; only
            // a user who actually typed during transcription keeps their
            // cursor position instead of jumping to the end.
            if (!(active === input && typedWhileTranscribing)
                && typeof input.setSelectionRange === 'function') {
                input.setSelectionRange(input.value.length, input.value.length);
            }
            typedWhileTranscribing = false;
        } catch (_) { return false; }
        return true;
    }

    input.addEventListener('input', event => {
        if (writingTranscript) return;
        delete input.dataset.inputSource;
        const currentVal = input.value;
        const state = controller?.getState?.();
        if (!state?.converseEnabled && state?.mode === 'dictation') {
            // Composer is hidden while recording, so this is a stray edit:
            // cancel the live clip. An older clip still transcribing
            // alongside it keeps its pending words unless the edit
            // wholesale-replaced the draft, which cancels it too.
            controller.cancelDictation(state.activeSessionId ?? state.sessionId);
            input.value = currentVal;
            for (const id of dictationDraft.noteExternalEdit(currentVal)) {
                controller.cancelDictation(id);
            }
            input.value = currentVal;
            syncVoiceBar(controller.getState());
            return;
        }
        if (!state?.converseEnabled
            && (state?.transcribing || state?.finishing || state?.submissionPending)) {
            // Appending typed words while a transcript settles must not
            // cancel it: they become an external-edit slot and the
            // pending transcript lands alongside them. A wholesale
            // replace means the user took over the draft, so the
            // pending clip is cancelled and never appends late words.
            typedWhileTranscribing = true;
            for (const id of dictationDraft.noteExternalEdit(currentVal)) {
                controller.cancelDictation(id);
            }
            input.value = currentVal;
            return;
        }
        dictationDraft.reset(currentVal);
    });

    globalThis.resetSpeechInputCommittedText = () => {
        const state = controller.getState?.() || {};
        if (!state.converseEnabled && (state.mode === 'dictation' || state.listening || state.transcribing || state.finishing)) {
            controller.stop({ cancelled: true });
        }
        dictationDraft.reset(input.value || '');
        dictationBarBySession.clear();
        syncVoiceBar(controller.getState?.() || {});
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

    function clearErrorView() {
        errorView = null;
        transientBarLabel = '';
        if (errorTimer) { clearTimeout(errorTimer); errorTimer = null; }
        if (transientTimer) { clearTimeout(transientTimer); transientTimer = null; }
    }

    function scheduleErrorDismiss() {
        if (errorTimer) clearTimeout(errorTimer);
        errorTimer = setTimeout(() => {
            errorTimer = null;
            errorView = null;
            syncVoiceBar(controller?.getState?.() || {});
        }, 2600);
        errorTimer?.unref?.();
    }

    function showTransientBarLabel(label) {
        transientBarLabel = label;
        if (transientTimer) clearTimeout(transientTimer);
        transientTimer = setTimeout(() => {
            transientTimer = null;
            transientBarLabel = '';
            syncVoiceBar(controller?.getState?.() || {});
        }, 2600);
        transientTimer?.unref?.();
    }

    function updateVoiceBar(view) {
        const wasDictating = Boolean(document.body?.classList?.contains('jarvis-dictating'));
        const dictating = view.mode === 'dictation' && ['starting','recording'].includes(view.phase);
        document.body?.classList?.toggle('jarvis-dictating', dictating);
        lastBarView = { mode: view.mode, at: Date.now(), startedAt: view.startedAt || 0, frozenMs: view.frozenMs ?? null };
        voiceBar.update(view);
        if (wasDictating && !dictating) {
            // Composer was display:none while recording, so interim resizes
            // measured nothing and collapsed it to one clipped line. Now
            // that it is visible again (transcribing), size it for real.
            globalThis.autoResizeComposerTextarea?.();
        }
    }

    function hideVoiceBar({ preserveConverse: _preserveConverse = false } = {}) {
        document.body?.classList?.remove('jarvis-dictating');
        if (!voiceBar?.isVisible()) {
            return;
        }
        voiceBar.hide();
        stopWaveformMonitor();
        dictationBarBySession.clear();
        dictationFrozenMs = null;
        dictationFrozenFor = null;
        globalThis.autoResizeComposerTextarea?.();
    }

    // Converse has no upper window: the composer itself transforms.
    // Rightmost button is the arc reactor; tap sends/stops reply,
    // long-press exits (legacy primary handler + long-press below); the adjacent mic becomes the
    // mute/unmute toggle, glowing red while muted. Normal mode keeps
    // the mic as voice-to-text dictation, unchanged.
    function syncArcReactor(state = {}) {
        if (!sendBtn) return;
        const active = Boolean(state.converseEnabled);
        if (!active) { delete sendBtn.dataset.reactorState; return; }
        const speaking = Boolean(globalThis.isConverseSpeechActive?.());
        const held = Boolean(state.hasHeldTranscript || state.hasPendingFragment);
        // Segment transcription after a pause is still listening: never
        // surface a transcribing state/label for it.
        const reactorState = state.recovering ? 'recovering'
            : state.muted ? 'muted'
            : speaking ? 'speaking'
            : state.processing && !state.transcribing ? 'thinking'
            : held || state.utteranceActive || state.transcribing ? 'held'
            : 'listening';
        sendBtn.dataset.reactorState = reactorState;
        const label = reactorState === 'speaking' || reactorState === 'thinking'
            ? 'Stop reply (long-press to end voice mode)'
            : reactorState === 'held' ? 'Send voice message (long-press to end voice mode)'
            : reactorState === 'muted' ? 'Microphone muted (long-press to end voice mode)'
            : reactorState === 'recovering' ? 'Voice mode recovering (long-press to end voice mode)'
            : 'Speak, then press to send (long-press to end voice mode)';
        sendBtn.setAttribute('aria-label', label);
        sendBtn.title = label;
    }

    let lastConverseAnnouncement = '';
    function syncConverseComposer(state = {}) {
        const announcement = !state.converseEnabled ? '' : state.recovering ? 'Voice mode paused. Tap microphone to resume.'
            : state.muted ? 'Microphone muted.' : state.processing ? 'JARVIS is thinking.' : state.speaking ? 'JARVIS is speaking.' : 'Listening.';
        if (status && announcement !== lastConverseAnnouncement) { lastConverseAnnouncement = announcement; status.textContent = announcement; }
        const active = Boolean(state.converseEnabled);
        const muted = Boolean(active && state.muted);
        composerShell?.classList?.toggle('is-converse-mode', active);
        composerShell?.classList?.toggle('is-voice-active', active && Boolean(state.listening));
        composerShell?.classList?.toggle('is-processing', active && Boolean(state.processing));
        vttButton.classList.toggle('is-converse-mic', active);
        vttButton.classList.toggle('is-converse-muted', muted);
        if (active) {
            vttButton.classList.remove('is-listening', 'is-processing');
            const label = state.recovering ? 'Resume voice mode'
                : muted ? 'Unmute microphone' : 'Mute microphone';
            vttButton.setAttribute('aria-label', label);
            vttButton.setAttribute('title', label);
            vttButton.setAttribute('aria-pressed', muted ? 'true' : 'false');
            vttButton.setAttribute('aria-busy', 'false');
        } else if (!vttButton.classList.contains('is-converse-mic')) {
            vttButton.setAttribute('aria-label', 'Voice typing (Dictation)');
            vttButton.setAttribute('title', 'Voice typing (Dictation)');
        }
        if (sendBtn) {
            sendBtn.classList.toggle('is-converse-active', active);
            sendBtn.classList.remove('is-converse-muted');
            if (active) {
                sendBtn.classList.add('is-converse-ready');
                sendBtn.classList.remove('is-send-ready', 'composer-send-stop');
                sendBtn.disabled = false;
                sendBtn.setAttribute('aria-pressed', 'true');
            }
        }
        syncArcReactor(state);
        return active;
    }

    function toggleConverseMic() {
        const state = controller?.getState?.() || {};
        if (!state.converseEnabled) return false;
        if (state.recovering) {
            // No upper resume pill anymore: the mic tap is the gesture
            // that resumes a suspended audio session.
            globalThis.unlockConverseSpeechFromGesture?.();
            void controller.resumeFromGesture?.();
            return true;
        }
        if (state.muted) {
            const resumed = controller.resumeListening?.({ unmute: true, preserveProcessing: state.processing });
            if (!resumed) void controller.start?.({ converse: true });
        } else {
            controller.stop({ keepStream: true, mute: true });
        }
        syncConverseComposer(controller.getState?.() || {});
        globalThis.updateLiveConverseOverlay?.(controller.getState?.()?.muted ? 'muted'
            : controller.getState?.()?.processing ? 'thinking' : 'listening');
        globalThis.toggleSendButton?.();
        return true;
    }

    // Derive the bar view from controller state. The bar is dictation
    // only: it shows while recording and while its transcript settles,
    // replacing the composer (Muse-style). Converse never shows it —
    // the composer transforms, the arc reactor sits in the rightmost button, and the
    // transcript is held out of chat until the reactor press.
    function syncVoiceBar(state = {}) {
        if (!voiceBar) return;
        if (errorView && !state.converseEnabled && state.mode !== 'dictation'
            && !state.transcribing && !state.finishing) {
            updateVoiceBar({
                mode: errorView.mode, phase: 'error',
                settled: errorView.settled, interim: '',
                placeholder: errorView.message,
                startedAt: 0, frozenMs: errorView.frozenMs,
                canSend: false, hasUtterance: true,
                returnFocusTo: input
            });
            return;
        }
        if (state.converseEnabled) {
            if (errorView) { clearTimeout(errorTimer); errorTimer = null; errorView = null; }
            if (state.processing && !state.transcribing) {
            }
            hideVoiceBar({ preserveConverse: true });
            syncConverseComposer(state);
            return;
        }
        const dictationActive = state.mode === 'dictation';
        const settling = Boolean(state.transcribing || state.finishing || state.submissionPending);
        if (dictationActive || settling) {
            if (errorView) { clearTimeout(errorTimer); errorTimer = null; errorView = null; }
            const phase = dictationActive
                ? (state.starting && !state.listening ? 'starting' : 'recording')
                : 'transcribing';
            const displayedId = displayedDictationSessionId(state);
            const barText = dictationBarText(displayedId);
            if (phase !== 'transcribing') {
                dictationFrozenMs = null;
                dictationFrozenFor = null;
            } else if (dictationFrozenFor !== displayedId) {
                dictationFrozenFor = displayedId;
                dictationFrozenMs = state.startedAt
                    ? Math.max(0, Date.now() - state.startedAt) : 0;
            }
            const hasText = Boolean(input.value.trim() || barText.settled.trim() || barText.interim.trim());
            updateVoiceBar({
                mode: 'dictation', phase,
                settled: barText.settled, interim: barText.interim,
                // Recorder/Whisper fallback has no interim text: say so
                // honestly instead of inventing words.
                placeholder: barText.settled || barText.interim || phase === 'transcribing' ? '' : 'Listening…',
                stateLabel: transientBarLabel || undefined,
                startedAt: phase === 'transcribing' ? 0 : state.startedAt,
                frozenMs: phase === 'transcribing' ? dictationFrozenMs : null,
                canSend: phase === 'recording' && !dictationSendInFlight && hasText,
                returnFocusTo: input
            });
            return;
        }
        hideVoiceBar();
    }

    function handleBarDelete() {
        const state = controller?.getState?.() || {};
        if (errorView && !state.converseEnabled && state.mode !== 'dictation'
            && !state.transcribing && !state.finishing) {
            clearErrorView();
            hideVoiceBar();
            return;
        }
        if (state.converseEnabled) return;
        // Delete only the clip the bar is showing; an overlapping clip
        // recording/transcribing alongside it survives.
        const displayedId = displayedDictationSessionId(state);
        dictationBarBySession.delete(displayedId);
        controller.cancelDictation(displayedId);
        syncVoiceBar(controller.getState());
    }

    function handleBarStop() {
        if (controller?.getState?.()?.converseEnabled) return;
        controller.stop();
        syncVoiceBar(controller.getState());
    }

    async function sendDictationFromBar() {
        if (dictationSendInFlight) return;
        if (!input.value.trim()
            && ![...dictationBarBySession.values()].some(t => t.settled.trim() || t.interim.trim())) return;
        dictationSendInFlight = true;
        syncVoiceBar(controller.getState());
        try {
            // Wait for the final transcript to land in the composer, then
            // hand the finished draft to the normal send path exactly once.
            const ready = await controller.prepareSubmit();
            if (!ready || !input.value.trim()) return;
            const send = typeof options.onSendRequested === 'function'
                ? options.onSendRequested
                : globalThis.sendTextInput;
            await send?.();
        } finally {
            dictationSendInFlight = false;
            syncVoiceBar(controller?.getState?.() || {});
        }
    }

    function handleBarSend() {
        if (controller?.getState?.()?.converseEnabled) return;
        void sendDictationFromBar();
    }

    // A short press still uses the normal composer action. Track the long
    // press by pointer identity so layout shifts and other pointers cannot
    // cancel it, and suppress its click until the next independent gesture.
    installConverseLongPress(sendBtn, {
        isActive: () => Boolean(controller?.getState?.()?.converseEnabled),
        endMode: () => {
            if (typeof globalThis.endConverseMode === 'function') globalThis.endConverseMode('manual');
            else controller.stop({ disableConverse: true, releaseStream: true, cancelled: true });
        }
    });

    const controller = createSpeechInputController({
        Recognition,
        language: 'en-US',
        createAudioSession: options.createAudioSession,
        fetch: options.fetch,
        stateMachine: options.stateMachine,
        previewCooldownMs: options.previewCooldownMs,
        previewEnabled: options.previewEnabled,
        onSessionStart({ sessionId }) {
            // New clip gets its own bar text; overlapping older clips keep
            // theirs. A send already in flight stays in flight.
            dictationBarBySession.set(sessionId, { settled: '', interim: '' });
            lastDictationSessionId = sessionId;
            typedWhileTranscribing = false;
            dictationFrozenMs = null;
            dictationFrozenFor = null;
            clearErrorView();
            dictationDraft.begin(sessionId, input.value);
        },
        onCaptureStream(stream) {
            // Dictation meters its capture stream directly; Converse is
            // driven by audio_level RMS so no second analyser competes
            // with the VAD worklet / recorder fallback. Metering is
            // decorative: it must never throw into capture start.
            try {
                if (stream && !controller?.getState?.()?.converseEnabled) visualizer.start(stream);
                else if (!stream) stopWaveformMonitor();
                else visualizer.stop();
            } catch (_) { /* Waveform only. */ }
        },
        onCancel(ids) {
            for (const id of ids || []) dictationBarBySession.delete(id);
            const value = dictationDraft.discard(ids, input.value);
            if (value !== input.value) { input.value = value; notifyDraft(); }
        },
        onInterim(text, state) {
            const isConverse = Boolean(state?.converseEnabled);
            const cleaned = cleanSpeechFillers(text, { preserveSteering: isConverse });

            if (!isConverse) {
                // VTT Dictation: words stream into the recording bar only;
                // the composer is hidden until dictation ends.
                visualizer.pulse(0.6);
                const fullText = dictationDraft.update(state.sessionId, cleaned, input.value);
                if (fullText === null) return;
                const prev = dictationBarText(state.sessionId);
                if (prev.settled && cleaned.startsWith(prev.settled)) {
                    dictationBarBySession.set(state.sessionId, {
                        settled: prev.settled,
                        interim: cleaned.slice(prev.settled.length).trimStart()
                    });
                } else {
                    // Recognition revised settled words: show the whole
                    // cumulative transcript as interim rather than doubling.
                    dictationBarBySession.set(state.sessionId, { settled: '', interim: cleaned });
                }
                input.value = fullText;
                delete input.dataset.inputSource;
                options.onComposerChanged?.();
                globalThis.autoResizeComposerTextarea?.();
                syncVoiceBar(state);
            } else {
                // Held transcript: never rendered in chat (or anywhere)
                // before the reactor press sends it. Clear any stale
                // live row from an older build/session.
                globalThis.clearLiveSpeechTranscriptionOnScreen?.();
                syncVoiceBar(state);
            }
        },
        async onFinal(text, event) {
            const isConverse = Boolean(event?.converseEnabled || event?.source === 'converse');
            const cleaned = cleanPostStopTranscript(text, { preserveSteering: isConverse });

            // Strictly clear any live speech rows on the chat window
            globalThis.clearLiveSpeechTranscriptionOnScreen?.();

            if (!cleaned && isConverse) {
                // If user spoke nothing or random noise was captured, leave prompt window clean
                return;
            }

            if (isConverse) {
                syncVoiceBar(controller.getState());
                syncConverseComposer(controller.getState());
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
                    interrupt: false,
                    converseSessionId: event?.sessionId,
                    converseTurnToken: event?.turnToken,
                    voiceTelemetry: event?.voiceTelemetry || null
                });
            } else {
                // Enterprise VTT Dictation: Words appear in the chatbox, NOT on the chat window!
                const fullText = dictationDraft.update(event?.sessionId, cleaned, input.value, Boolean(event?.settled));
                if (fullText === null) return;
                dictationBarBySession.set(event?.sessionId, { settled: cleaned, interim: '' });
                input.value = fullText;
                delete input.dataset.inputSource;
                const displayedId = displayedDictationSessionId(controller.getState());
                if (voiceBar?.isVisible() && voiceBar.getMode() === 'dictation'
                    && !event?.settled && event?.sessionId === displayedId) {
                    syncVoiceBar(controller.getState());
                    return;
                }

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

                syncVoiceBar(controller.getState());
                if (controller.getState().mode === 'idle' && !controller.getState().transcribing) {
                    focusComposerIfUnowned();
                }
            }
        },
        onState(state) {
            const isListening = Boolean(state.listening);
            const isProcessing = Boolean(state.processing);
            const isCleaningUp = Boolean(state.transcribing) && !isListening;
            const isDictation = state.mode === 'dictation' && (isListening || state.starting);
            const isConverse = Boolean(state.converseEnabled);
            syncVoiceBar(state);
            if ((isDictation || isCleaningUp) && !isConverse) {
                wasDictationUiActive = true;
            } else if (state.mode === 'idle' && !isConverse) {
                if (wasDictationUiActive && input && !errorView) focusComposerIfUnowned();
                wasDictationUiActive = false;
            }
            if (!isListening && !isProcessing && !state.utteranceActive) {
                globalThis.clearLiveSpeechTranscriptionOnScreen?.();
            }

            if (!isConverse) {
                vttButton.classList.toggle('is-listening', isDictation);
                vttButton.classList.toggle('is-processing', isCleaningUp);
                vttButton.setAttribute('aria-pressed', isDictation ? 'true' : 'false');
                vttButton.setAttribute('aria-busy', isCleaningUp ? 'true' : 'false');
            }
            syncConverseComposer(state);
            globalThis.toggleSendButton?.();

            if (status) {
                if (!state.supported) {
                    setStatusText('Voice input unavailable in this browser.');
                } else {
                    setStatusText(!isConverse && state.transcribing ? (state.transcriptionPhase === 'cleanup' ? 'Cleaning up transcript...' : 'Transcribing voice...') : '');
                }
            }

            // Same precedence everywhere: recovering > muted > speaking
            // > thinking > initializing > listening, so muted-while-
            // speaking still glows red on the composer mic.
            const overlayState = isConverse
                ? (state.recovering
                    ? 'recovering'
                    : (state.muted
                        ? 'muted'
                        : (globalThis.isConverseSpeechActive?.()
                            ? 'speaking'
                            : (isProcessing
                                ? 'thinking'
                                : (state.state === 'INITIALIZING' ? 'initializing' : 'listening')))))
                : 'idle';
            globalThis.updateLiveConverseOverlay?.(overlayState);
            options.onStateChanged?.(state);
            globalThis.updateComposerPlaceholder?.();
        },
        onError(message, info) {
            globalThis.clearLiveSpeechTranscriptionOnScreen?.();
            const state = controller.getState();
            const stillDictating = state.mode === 'dictation';
            vttButton.classList.toggle('is-listening', stillDictating);
            vttButton.setAttribute('aria-pressed', stillDictating ? 'true' : 'false');
            if (composerShell && !stillDictating) {
                composerShell.classList.remove('is-voice-active', 'is-processing');
            }
            if (state.converseEnabled) {
                // Session survives (e.g. one failed turn). No upper
                // window to label: toast + status below carry it, and
                // the composer controls stay as they are.
                syncVoiceBar(state);
            } else if (voiceBar?.isVisible() || (lastBarView && Date.now() - lastBarView.at < 1500)) {
                errorView = {
                    mode: voiceBar?.isVisible() ? voiceBar.getMode() : lastBarView.mode,
                    message,
                    settled: dictationBarText(info?.sessionId ?? lastDictationSessionId).settled,
                    frozenMs: voiceBar?.isVisible()
                        ? voiceBar.getElapsedMs()
                        : (lastBarView.frozenMs ?? (lastBarView.startedAt ? Math.max(0, Date.now() - lastBarView.startedAt) : 0))
                };
                scheduleErrorDismiss();
                syncVoiceBar(state);
            }
            setStatusText(message);
            showErrorToast(message);
            options.onError?.(message);
        },
        onNotice(message) {
            // Cap warning/reached: dictation bar label + status + toast,
            // without tearing down the bar or losing saved words. In
            // Converse there is no bar, so status + toast carry it.
            if (!controller.getState?.()?.converseEnabled) showTransientBarLabel(message);
            setStatusText(message);
            showErrorToast(message);
            syncVoiceBar(controller.getState());
            options.onNotice?.(message);
        }
    });

    if (!globalThis.JarvisConverseTts) {
        globalThis.JarvisConverseTts = createConverseTtsPlayer({
            getAudioContext: () => controller.getConverseAudioSession?.()?.getAudioContext?.() || null,
            onTtsReference: info => controller.setTtsReference?.(info),
            onStateChange: info => {
                // Belt and braces for the stuck-gate bug: when neural
                // playback drains, ensure listening resumes even if the
                // legacy onEnd resume was rejected a tick too early
                // (controller retries bounded times).
                if (info?.playing) return;
                const state = controller.getState?.() || {};
                if (!state.converseEnabled || state.muted || state.recovering) return;
                if (globalThis.JarvisInteractionState?.getState?.() !== 'SPEAKING') return;
                controller.resumeListening?.({ afterSpeech: true, reason: 'tts_player_idle' });
            }
        });
    }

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
        if (controller.getState().converseEnabled) {
            // Adjacent mic in Converse = mute/unmute (red glow when
            // muted), never dictation: dictation is unchanged in
            // normal mode, and starting it must not kill Converse.
            return toggleConverseMic();
        }
        const isCurrentlyDictating = controller.getState().mode === 'dictation';
        if (isCurrentlyDictating) {
            // Second press: user stops dictation (ChatGPT style)
            const res = await controller.toggleDictation();
            if (input && !controller.getState().transcribing) {
                try {
                    focusComposerIfUnowned();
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
    globalThis.toggleConverseMic = toggleConverseMic;
    controller.toggleConverseMic = toggleConverseMic;
    // Legacy converse chrome calls this after TTS-driven transitions
    // that fire no controller state change, so the transformed
    // composer (and hidden dictation bar) re-derives from state.
    globalThis.syncVoiceRecordingBar = () => {
        const state = controller.getState?.() || {};
        syncVoiceBar(state);
        syncConverseComposer(state);
    };

    globalThis.__installedToggleVoiceToText = globalThis.toggleVoiceToText;
    globalThis.JarvisSpeechInput = controller;
    // toggleConverse is exposed directly on controller
    globalThis.JarvisSpeechInput.resetCommittedText = globalThis.resetSpeechInputCommittedText;
    globalThis.syncVttUiState = () => controller.getState();
    globalThis.setVoiceInputLanguage = language => controller.setLanguage(language);

    // VTT button toggles dictation (Voice-to-Text)
    const hasInlineOnclick = typeof vttButton?.getAttribute === 'function' && Boolean(vttButton.getAttribute('onclick'));
    if (!hasInlineOnclick && typeof vttButton?.addEventListener === 'function') {
        vttButton.addEventListener('click', globalThis.toggleVoiceToText);
    }
    globalThis.addEventListener?.('jarvis:assistant-processing', event => {
        const state = controller.getState?.() || {};
        if (!event.detail?.active) {
            if (!state.converseEnabled || (!globalThis.isConverseSpeechActive?.() && !globalThis.JarvisInteractionState?.isBusy?.())) {
                controller.setProcessing(false);
            }
        } else if ((state.listening || state.converseEnabled) && (globalThis.JarvisInteractionState?.isProcessing?.() || Number(event.detail?.depth || 0) > 0)) {
            controller.setProcessing(true);
        }
    });
    globalThis.addEventListener?.('jarvis:interaction-state', event => {
        const next = event.detail?.state;
        if (['IDLE', 'OFF', 'INTERRUPTED', 'CANCELLED', 'ERROR'].includes(next)) {
            if (controller.getState().processing) {
                controller.setProcessing(false);
            }
        }
    });
    globalThis.addEventListener?.('pagehide', () => controller.stop({ disableConverse: true, cancelled: true }));
    // Escape belongs to whatever chrome is open (Settings, sidebar,
    // menus, dialogs, lightbox): that press closes the chrome only and
    // must not also end voice. Legacy's shortcut handler flags the event
    // when it closed chrome first; modal focus traps preventDefault.
    function escapeConsumedByChrome(event) {
        if (event.defaultPrevented || event.__jarvisEscapeConsumedByChrome) return true;
        if (event.target?.closest?.('#help-modal, #chat-sidebar-panel, [role="dialog"], [role="alertdialog"]')) return true;
        if (document.body?.classList?.contains('sidebar-docked')) return true;
        return Boolean(document.querySelector?.([
            '#help-modal', '#memory-manager-modal', '#email-modal',
            '#chat-export-format-picker', '#custom-confirm-modal',
            '#startup-permissions-modal', '#slash-command-picker',
            '#chat-delete-dialog-backdrop:not(.hidden)',
            '#confirm-action-dialog-backdrop:not(.hidden)',
            '#text-input-dialog-backdrop:not(.hidden)',
            '#image-lightbox-overlay.is-open',
            '#chat-sidebar-panel.is-open',
            '#chat-session-menu:not(.hidden)',
            '#composer-actions-menu:not(.hidden)',
            '.assistant-action-menu:not(.hidden)',
            '.assistant-feedback-popover:not(.hidden)'
        ].join(',')));
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('keydown', event => {
            if (event.key !== 'Escape' || escapeConsumedByChrome(event)) return;
            const state = controller.getState();
            if (errorView && !state.converseEnabled && state.mode !== 'dictation'
                && !state.transcribing && !state.finishing) {
                handleBarDelete();
            } else if (state.mode === 'dictation' || state.transcribing || state.finishing) {
                // Session-scoped: cancel the displayed clip only.
                controller.cancelDictation(displayedDictationSessionId(state));
                syncVoiceBar(controller.getState());
            } else if (state.converseEnabled) {
                if (typeof globalThis.endConverseMode === 'function') globalThis.endConverseMode('escape');
                else controller.stop({ disableConverse: true, cancelled: true });
            }
        });
    }

    return controller;
}
