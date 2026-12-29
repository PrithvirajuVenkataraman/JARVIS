export const config = { maxDuration: 30 };

import { applyApiSecurity, unsealSecret } from './_lib/security.js';
import { currentRequestSignal, withRequestLifecycle, fetchWithLifecycle as fetch } from './_lib/request-lifecycle.js';
import { MAX_JSON_REQUEST_BYTES } from '../app/request-payload.js';

const GROQ_TTS_URL = 'https://api.groq.com/openai/v1/audio/speech';
const GEMINI_TTS_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_GROQ_EN_MODEL = 'canopylabs/orpheus-v1-english';
const DEFAULT_GROQ_AR_MODEL = 'canopylabs/orpheus-arabic-saudi';
const DEFAULT_GROQ_EN_VOICE = 'autumn';
const DEFAULT_GROQ_AR_VOICE = 'fahad';
const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash-preview-tts';
const DEFAULT_GEMINI_VOICE = 'Kore';
const MAX_TTS_TEXT_CHARS = 1200;
// Total server synthesis budget. The client fetch timeout is 13s
// (app/converse-tts-player.js) so it can receive the Gemini fallback
// instead of aborting mid-sentence; a Groq attempt is capped at 6s when
// that fallback is configured so it always has budget left.
const FETCH_BUDGET_MS = 12000;
const GROQ_ATTEMPT_CAP_WITH_FALLBACK_MS = 6000;
const GROQ_TTS_REJECTED_TTL_MS = 5 * 60 * 1000;
const GROQ_TTS_REJECTED_UNTIL = new Map();

export function resetTtsProviderCooldowns() {
    GROQ_TTS_REJECTED_UNTIL.clear();
}

function getGroqApiKeys() {
    const raw = [
        process.env.GROQ_API_KEYS,
        process.env.GROQ_API_KEY,
        process.env.GROQ_KEY,
        process.env.GROQ_API_KEY_SECONDARY,
        process.env.GROQ_API_KEY_FALLBACK
    ];
    const keys = [];
    for (const entry of raw) {
        for (const k of String(entry || '').split(/[\s,]+/)) {
            const cleaned = k.trim();
            if (cleaned && !keys.includes(cleaned)) keys.push(cleaned);
        }
    }
    return keys;
}

function getGeminiApiKey(customKey = '') {
    return String(customKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
}

export function sanitizeTtsInput(rawText = '') {
    let text = String(rawText || '');
    // Strip ASCII control characters except standard whitespace
    text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ');
    // Strip markdown code fences, inline ticks, and excess whitespace
    text = text.replace(/```[\s\S]*?```/g, ' ').replace(/`([^`]*)`/g, '$1');
    text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
    // Prevent untrusted bracketed stage tags from altering Orpheus vocal style
    text = text.replace(/\[[a-z\s_-]{2,24}\]/gi, ' ');
    text = text.replace(/[*_~#>|]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (text.length > MAX_TTS_TEXT_CHARS) {
        const sliced = text.slice(0, MAX_TTS_TEXT_CHARS);
        const lastBound = Math.max(sliced.lastIndexOf('. '), sliced.lastIndexOf('! '), sliced.lastIndexOf('? '), sliced.lastIndexOf(', '));
        text = (lastBound > MAX_TTS_TEXT_CHARS * 0.6 ? sliced.slice(0, lastBound + 1) : sliced).trim();
    }
    return text;
}

export function parsePcmSampleRate(mimeType = '', fallback = 24000) {
    const match = String(mimeType || '').match(/rate\s*=\s*(\d{4,6})/i);
    const rate = match ? Number(match[1]) : NaN;
    if (Number.isFinite(rate) && rate >= 8000 && rate <= 96000) return rate;
    return fallback;
}

export function wrapPcm16InWav(pcmBuffer, sampleRate = 24000, numChannels = 1) {
    const pcm = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer);
    const bitsPerSample = 16;
    const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
    const blockAlign = numChannels * (bitsPerSample / 8);
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20); // PCM
    header.writeUInt16LE(numChannels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(byteRate, 28);
    header.writeUInt16LE(blockAlign, 32);
    header.writeUInt16LE(bitsPerSample, 34);
    header.write('data', 36);
    header.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([header, pcm]);
}

function normalizeLanguagePrefix(language = '') {
    return String(language || 'en-US').trim().toLowerCase().split(/[-_]/)[0] || 'en';
}

// Gemini TTS is generative and, without an explicit languageCode, infers
// the spoken language from the text — short or name-heavy English replies
// were being read aloud in another language. Always pin a BCP-47 code:
// the requested language when it is non-English, otherwise the script of
// the text itself (a Tamil-script reply the user asked for still speaks
// Tamil), defaulting to en-US.
const TTS_SCRIPT_LANGUAGES = [
    [/[\u0B80-\u0BFF]/, 'ta-IN'],
    [/[\u0C00-\u0C7F]/, 'te-IN'],
    [/[\u0C80-\u0CFF]/, 'kn-IN'],
    [/[\u0D00-\u0D7F]/, 'ml-IN'],
    [/[\u0900-\u097F]/, 'hi-IN'],
    [/[\u0600-\u06FF]/, 'ar-SA']
];
export function resolveTtsLanguageCode(text = '', language = 'en-US') {
    const requested = String(language || '').trim();
    if (/^[a-z]{2,3}(-[a-z]{2})?$/i.test(requested) && normalizeLanguagePrefix(requested) !== 'en') {
        const [lang, region] = requested.split('-');
        return region ? `${lang.toLowerCase()}-${region.toUpperCase()}` : lang.toLowerCase();
    }
    const raw = String(text || '');
    const latin = (raw.match(/[A-Za-z]/g) || []).length;
    for (const [pattern, code] of TTS_SCRIPT_LANGUAGES) {
        const scripted = (raw.match(new RegExp(pattern.source, 'g')) || []).length;
        if (scripted >= 4 && scripted > latin) return code;
    }
    return 'en-US';
}

function isNeuralTtsEnabled() {
    const flag = String(process.env.JARVIS_NEURAL_TTS || '').trim().toLowerCase();
    return !['0', 'false', 'no', 'off'].includes(flag);
}

export function resolveTtsProviderOrder({ language = 'en-US', hasGroq = false, hasGemini = false, preference = '' } = {}) {
    const pref = String(preference || process.env.TTS_PROVIDER || 'auto').trim().toLowerCase();
    const langPrefix = normalizeLanguagePrefix(language);
    const groqSupportsLang = langPrefix === 'en' || langPrefix === 'ar';
    if (pref === 'groq') return hasGroq && groqSupportsLang ? ['groq'] : (hasGemini ? ['gemini'] : []);
    if (pref === 'gemini') return hasGemini ? ['gemini'] : (hasGroq && groqSupportsLang ? ['groq'] : []);
    const order = [];
    if (groqSupportsLang && hasGroq) order.push('groq');
    if (hasGemini) order.push('gemini');
    if (!groqSupportsLang && hasGroq && !hasGemini) return [];
    return order;
}

async function synthesizeWithGroq({ text, langPrefix, voice, apiKeys, deadline, hasFallback = false }) {
    const isArabic = langPrefix === 'ar';
    const envModel = String(process.env.TTS_GROQ_MODEL || '').trim();
    // A stale env override must never make English text speak through the
    // Arabic model (or vice versa).
    const model = envModel && (isArabic === /arabic/i.test(envModel))
        ? envModel
        : (isArabic ? DEFAULT_GROQ_AR_MODEL : DEFAULT_GROQ_EN_MODEL);
    const allowedVoice = String(voice || process.env.TTS_GROQ_VOICE || (isArabic ? DEFAULT_GROQ_AR_VOICE : DEFAULT_GROQ_EN_VOICE))
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '') || (isArabic ? DEFAULT_GROQ_AR_VOICE : DEFAULT_GROQ_EN_VOICE);
    const cooldownKey = `${model}:${allowedVoice}`;
    if (hasFallback && Date.now() < (GROQ_TTS_REJECTED_UNTIL.get(cooldownKey) || 0)) {
        return { ok: false, provider: 'groq', status: 400, skipped: true };
    }

    let lastStatus = 0;
    let lastRetryAfter = '';
    // Global Groq deadline: with a Gemini fallback configured, ALL Groq
    // keys together get at most the attempt cap, reserving the rest of
    // the budget for Gemini. Per-key caps alone let multiple keys eat
    // the whole 12s and leave the fallback nothing.
    const groqDeadline = hasFallback
        ? Math.min(deadline, performance.now() + GROQ_ATTEMPT_CAP_WITH_FALLBACK_MS)
        : deadline;
    for (const [index, apiKey] of apiKeys.entries()) {
        const requestSignal = currentRequestSignal();
        if (requestSignal?.aborted) return { aborted: true };
        const remaining = Math.floor(groqDeadline - performance.now());
        if (remaining <= 0) break;
        const remainingKeys = apiKeys.length - index;
        const perKeyMs = remainingKeys > 1 ? Math.min(remaining, Math.max(3500, Math.floor(remaining / remainingKeys))) : remaining;
        const attemptMs = hasFallback ? Math.min(perKeyMs, GROQ_ATTEMPT_CAP_WITH_FALLBACK_MS) : perKeyMs;
        try {
            const response = await fetch(GROQ_TTS_URL, {
                method: 'POST',
                signal: AbortSignal.timeout(attemptMs),
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    model,
                    input: text,
                    voice: allowedVoice,
                    response_format: 'wav'
                })
            });
            if (response.ok) {
                const audioBuffer = Buffer.from(await response.arrayBuffer());
                if (audioBuffer.length > 44) {
                    GROQ_TTS_REJECTED_UNTIL.delete(cooldownKey);
                    const contentType = String(response.headers?.get?.('content-type') || 'audio/wav').split(';')[0].trim() || 'audio/wav';
                    return { ok: true, provider: 'groq', model, contentType, audioBuffer };
                }
                lastStatus = 502;
                continue;
            }
            lastStatus = response.status;
            lastRetryAfter = String(response.headers?.get?.('retry-after') || '').trim();
            await response.body?.cancel?.().catch(() => {});
            if (hasFallback && [400, 404, 410].includes(response.status)) {
                GROQ_TTS_REJECTED_UNTIL.set(cooldownKey, Date.now() + GROQ_TTS_REJECTED_TTL_MS);
            }
            if (![401, 403, 408, 429].includes(response.status) && response.status < 500) break;
        } catch (error) {
            if (requestSignal?.aborted) return { aborted: true };
            lastStatus = ['AbortError', 'TimeoutError'].includes(error?.name) ? 504 : 502;
        }
    }
    return { ok: false, provider: 'groq', status: lastStatus || 502, retryAfter: lastRetryAfter };
}

async function synthesizeWithGemini({ text, voice, apiKey, deadline, language = 'en-US' }) {
    const requestSignal = currentRequestSignal();
    if (requestSignal?.aborted) return { aborted: true };
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return { ok: false, provider: 'gemini', status: 504 };
    const model = String(process.env.TTS_GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim();
    const chosenVoice = String(voice || process.env.TTS_GEMINI_VOICE || DEFAULT_GEMINI_VOICE)
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, '') || DEFAULT_GEMINI_VOICE;

    const url = `${GEMINI_TTS_BASE_URL}/${encodeURIComponent(model)}:generateContent`;
    const languageCode = resolveTtsLanguageCode(text, language);
    const sendGeminiRequest = async (promptText, budgetMs) => fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(budgetMs),
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: promptText }] }],
            generationConfig: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                    languageCode,
                    voiceConfig: {
                        prebuiltVoiceConfig: { voiceName: chosenVoice }
                    }
                }
            }
        })
    });
    try {
        let response = await sendGeminiRequest(text, remaining);
        // Gemini TTS preview occasionally treats conversational English
        // sentences as chat prompts and returns HTTP 400 ("Model tried to
        // generate text"). Retry once with explicit read-verbatim framing.
        if (response.status === 400) {
            await response.body?.cancel?.().catch(() => {});
            const retryRemaining = Math.floor(deadline - performance.now());
            if (retryRemaining >= 1500) {
                response = await sendGeminiRequest(`Read aloud verbatim without replying or adding commentary:\n${text}`, retryRemaining);
            } else {
                return { ok: false, provider: 'gemini', status: 400, retryAfter: '' };
            }
        }
        if (!response.ok) {
            const retryAfter = String(response.headers?.get?.('retry-after') || '').trim();
            await response.body?.cancel?.().catch(() => {});
            return { ok: false, provider: 'gemini', status: response.status, retryAfter };
        }
        const data = await response.json();
        const parts = data?.candidates?.[0]?.content?.parts || [];
        const audioPart = parts.find(p => p?.inlineData?.data);
        if (!audioPart?.inlineData?.data) {
            return { ok: false, provider: 'gemini', status: 502 };
        }
        const rawBytes = Buffer.from(String(audioPart.inlineData.data), 'base64');
        const mimeType = String(audioPart.inlineData.mimeType || 'audio/L16;codec=pcm;rate=24000');
        const isWav = /wav/i.test(mimeType) || (rawBytes.length >= 12 && rawBytes.subarray(0, 4).toString('ascii') === 'RIFF');
        const audioBuffer = isWav ? rawBytes : wrapPcm16InWav(rawBytes, parsePcmSampleRate(mimeType, 24000));
        if (audioBuffer.length <= 44) {
            return { ok: false, provider: 'gemini', status: 502 };
        }
        return { ok: true, provider: 'gemini', model, contentType: isWav ? mimeType.split(';')[0].trim() : 'audio/wav', audioBuffer };
    } catch (error) {
        if (requestSignal?.aborted) return { aborted: true };
        const status = ['AbortError', 'TimeoutError'].includes(error?.name) ? 504 : 502;
        return { ok: false, provider: 'gemini', status };
    }
}

export default withRequestLifecycle(handler);
async function handler(req, res) {
    const guard = applyApiSecurity(req, res, {
        methods: ['POST'],
        routeKey: 'tts',
        maxBodyBytes: Math.min(64 * 1024, MAX_JSON_REQUEST_BYTES),
        rateLimit: { max: 90, windowMs: 60 * 1000 }
    });
    if (guard.handled) return;

    if (!isNeuralTtsEnabled()) {
        return res.status(503).json({
            success: false,
            fallbackToBrowser: true,
            error: { code: 'tts_disabled', message: 'Neural TTS is disabled on this server.' }
        });
    }

    const body = req.body || {};
    const text = sanitizeTtsInput(body.text);
    if (!text) {
        return res.status(400).json({
            success: false,
            fallbackToBrowser: true,
            error: { code: 'missing_text', message: 'Non-empty text is required for speech synthesis.' }
        });
    }

    const rawGroq = String(req.headers?.['x-groq-api-key'] || req.headers?.['x-byok-groq'] || body?.customKeys?.groqKey || '').trim();
    const customGroqKey = unsealSecret(rawGroq);
    const rawGemini = String(req.headers?.['x-gemini-api-key'] || req.headers?.['x-byok-gemini'] || body?.customKeys?.geminiKey || '').trim();
    const customGeminiKey = unsealSecret(rawGemini);
    if ((rawGroq.startsWith('jarvis_sealed_v1:') && !customGroqKey) || (rawGemini.startsWith('jarvis_sealed_v1:') && !customGeminiKey)) {
        return res.status(400).json({
            success: false,
            fallbackToBrowser: true,
            error: { code: 'byok_reconfiguration_required', message: 'Saved credentials could not be decrypted.' }
        });
    }

    const serverGroqKeys = getGroqApiKeys();
    const groqKeys = customGroqKey ? [customGroqKey, ...serverGroqKeys.filter(k => k !== customGroqKey)] : serverGroqKeys;
    const geminiKey = getGeminiApiKey(customGeminiKey);
    const language = String(body.language || 'en-US').trim();
    // Route on the language the text will actually be spoken in, not
    // just the requested default: the client always sends en-US, so a
    // reply the user clearly asked for in Tamil script used to hit the
    // English Groq model first and only fall back on failure. English
    // text still resolves to en-US and keeps the Groq-first order.
    const effectiveLanguage = resolveTtsLanguageCode(text, language);
    const langPrefix = normalizeLanguagePrefix(effectiveLanguage);
    const providerOrder = resolveTtsProviderOrder({
        language: effectiveLanguage,
        hasGroq: groqKeys.length > 0,
        hasGemini: Boolean(geminiKey),
        preference: body.provider
    });

    if (!providerOrder.length) {
        return res.status(503).json({
            success: false,
            fallbackToBrowser: true,
            error: { code: 'api_key_missing', message: 'No compatible neural TTS provider is configured for this language.' }
        });
    }

    const start = performance.now();
    const deadline = start + FETCH_BUDGET_MS;
    let lastFailure = null;
    for (const provider of providerOrder) {
        const result = provider === 'groq'
            ? await synthesizeWithGroq({ text, langPrefix, voice: body.voice, apiKeys: groqKeys, deadline, hasFallback: providerOrder.includes('gemini') })
            : await synthesizeWithGemini({ text, voice: body.geminiVoice || body.voice, apiKey: geminiKey, deadline, language: effectiveLanguage });
        if (result?.aborted) return;
        if (result?.ok) {
            res.setHeader('Content-Type', result.contentType || 'audio/wav');
            res.setHeader('Content-Length', String(result.audioBuffer.length));
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('X-Jarvis-TTS-Provider', result.provider);
            res.setHeader('X-Jarvis-TTS-Language', effectiveLanguage);
            res.setHeader('X-Jarvis-TTS-Model', result.model);
            res.setHeader('X-Jarvis-TTS-Latency-Ms', String(Math.round(performance.now() - start)));
            if (typeof res.send === 'function') return res.status(200).send(result.audioBuffer);
            res.statusCode = 200;
            return res.end(result.audioBuffer);
        }
        lastFailure = result;
    }

    const status = lastFailure?.status || 502;
    if (status === 429 && lastFailure?.retryAfter) {
        res.setHeader('Retry-After', lastFailure.retryAfter);
    }
    return res.status(status >= 500 ? 502 : status).json({
        success: false,
        fallbackToBrowser: true,
        error: {
            code: status === 429 ? 'rate_limited' : ([401, 403].includes(status) ? 'auth_failed' : 'tts_unavailable'),
            status,
            provider: lastFailure?.provider || 'unknown',
            message: status === 429
                ? 'Neural TTS reached its rate limit; falling back to browser speech.'
                : 'Neural TTS is temporarily unavailable; falling back to browser speech.'
        }
    });
}
