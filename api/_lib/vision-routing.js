/**
 * Pure, stateless vision-lane and math-query routing helpers.
 * Extracted from api/chat-groq.js with zero behavior change.
 */

export const KNOWN_GEMINI_VISION_MODELS = new Set([
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.7-flash',
    'gemini-3.5-flash',
    'gemini-2.5-pro',
    'gemini-2.5-flash',
    'gemini-2.0-flash',
    'gemini-1.5-flash',
    'gemini-2.5-flash-lite'
]);

export function isMathematicalOrQuantitativeQuery(text = '', options = {}) {
    const raw = String(text || '').trim();
    const lower = raw.toLowerCase();
    if (!raw) return false;

    const mathKeywords = /\b(?:radius|diameter|circumference|circle|chord|tangent|secant|triangle|hypotenuse|perpendicular|pythagorean|geometry|geometric|algebra|algebraic|equation|system\s+of\s+equations|quadratic|polynomial|calculus|derivative|integral|integrate|matrix|determinant|eigenvalue|trigonometry|sine|cosine|logarithm|solve\s+for\s+[a-zA-Z]|prove\s+that|proof|derivation|derive|formula)\b/i;
    if (mathKeywords.test(lower)) return true;

    const hasMathSymbols = /[=≈√∑∫±πθλ]/.test(raw) || /\\(?:frac|sqrt|boxed|approx|times|cdot|sum|int|partial|pi|theta|alpha|beta)\b/.test(raw);
    const hasSolveIntent = /\b(?:solve|calculate|compute|find|determine|evaluate|simplify)\b/i.test(lower);
    if (hasMathSymbols && (hasSolveIntent || raw.length > 8)) return true;

    if (options?.hasImages && (
        /\b(?:solve|calculate|compute|equation|radius|diameter|perimeter|hypotenuse|angle|area|volume|quadratic|integral|derivative|algebra|geometry|math|proof|simplify|factor)\b/i.test(lower) ||
        /\bfind\s+(?:the\s+)?(?:value|x|y|z|area|length|radius|angle|perimeter|volume|root|solution|distance|slope|height|width|sum|product)\b/i.test(lower)
    )) {
        return true;
    }

    return false;
}

export function classifyVisionLane(text = '', hasImages = false) {
    if (!hasImages) return 'none';
    const raw = String(text || '').trim();
    const lower = raw.toLowerCase();

    if (isMathematicalOrQuantitativeQuery(raw, { hasImages: true })) {
        return 'math_diagram';
    }

    const isPureOcrOrTextTask = /\b(?:ocr|transcribe|extract\s+(?:all\s+)?text|read\s+(?:the\s+)?(?:text|document|receipt|invoice|page|bill|handwriting|table)|convert\s+to\s+(?:table|markdown|csv|json)|summarize\s+(?:this\s+)?(?:document|page|receipt|invoice|screenshot)|translate\s+(?:this|the\s+text))\b/i.test(lower);
    if (isPureOcrOrTextTask) {
        return 'fast_ocr_scene';
    }

    const isFineGrainedId = !raw ||
        /\b(?:flag|flags|country|nation|emblem|crest|coat\s+of\s+arms|heraldry|logo|brand|badge|insignia|symbol|seal|coin|stamp|banknote|currency|road\s+sign|traffic\s+sign|landmark|monument|species|bird|plant|flower|insect|snake|spider|mushroom|breed|dog|cat|car|vehicle|aircraft|ship|watch|uniform|medal|jersey|kit)\b/i.test(lower) ||
        /\b(?:what\s+(?:is|are|kind\s+of|type\s+of|country|nation|brand|model|flag|logo|symbol)|which\s+(?:country|nation|flag|state|city|brand|model|car|bird|plant)|whose\s+flag|identify|recognize|name\s+this)\b/i.test(lower);
    if (isFineGrainedId) {
        return 'fine_grained_id';
    }

    return 'fast_ocr_scene';
}

export function getPreferredGeminiVisionCandidates(configuredModel = '', userSelectedModel = null, { visionLane = 'fast_ocr_scene' } = {}) {
    const configured = KNOWN_GEMINI_VISION_MODELS.has(String(configuredModel || '').trim())
        ? String(configuredModel || '').trim()
        : '';
    const userSelected = KNOWN_GEMINI_VISION_MODELS.has(String(userSelectedModel || '').trim())
        ? String(userSelectedModel || '').trim()
        : (String(userSelectedModel || '').startsWith('gemini-') ? String(userSelectedModel) : '');
    const visionModels = visionLane === 'math_diagram'
        ? ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite']
        : ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-4-hydrogen'];
    return [...new Set([userSelected, configured, ...visionModels].filter(Boolean))];
}
