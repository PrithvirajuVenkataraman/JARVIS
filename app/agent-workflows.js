const PLAN_WEEKEND_PATTERN = /\b(?:plan|suggest|build)\s+(?:my\s+|a\s+|the\s+)?(?:weekend|saturday|sunday|day\s+trip|2[\s-]?day|two[\s-]?day)\b/i;
const COMPARE_DOCS_PATTERN = /\bcompare\s+(?:these|the|my|both|two)?\s*(?:files?|docs?|documents?|pdfs?|attachments?|versions?)\b/i;
const FIX_FROM_SCREEN_PATTERN = /\b(?:fix|debug|solve|resolve)\s+(?:this|the|my)?\s*(?:error|bug|issue|exception|stack\s*trace|problem)\b/i;
const VISION_FOLLOWUP_PATTERN = /^(?:what about (?:that|this|it)|explain (?:that|this|it)(?: more)?|tell me more(?: about (?:that|this|it))?|zoom in on (?:that|this|it)|is (?:that|this) (?:safe|correct|right)|save (?:that|this)|verify (?:that|this|it)|check (?:that|this|it)|what(?:'s| is) (?:the )?(?:brand|model|text|error))\??$/i;
const ATTACH_FOLLOWUP_PATTERN = /^(?:summari[sz]e (?:that|this|it|the above|the document)|key points(?: from (?:that|this|it|the above|the document))?|extract (?:the )?(?:dates?|names?|numbers?|text|details)|what does (?:that|this|it|the above|the document) say|verify (?:that|this|it|the above)|save (?:that|this|it)|explain (?:that|this|it|the above)|compare (?:that|this|it|the above)|make (?:that|this|it) better)\??$/i;
const DOC_REFERENCE_PATTERN = /\b(?:this|that|the|my|our|above|previous)\s+(?:resume|cv|document|file|pdf|attachment|docx?|pptx?|image|photo|screenshot|scan|page|form|table|chart)\b/i;
const DOC_IMPROVE_PATTERN = /\b(?:improv\w*|feedback|critique|review|rewrite|edit|strengthen|weak(?:ness(?:es)?)?|gaps?|missing|suggest(?:ions?)?|recommend(?:ations?)?|better|fix(?:es)?|polish|score|grade|rate|compare|explain|summari[sz]e|extract)\b/i;

export function detectAgentWorkflow(text) {
    const raw = String(text || '').trim();
    if (!raw) return null;

    if (PLAN_WEEKEND_PATTERN.test(raw)) {
        const place = extractPlaceHint(raw);
        return {
            id: 'plan_weekend',
            label: 'Weekend plan',
            place,
            steps: [
                'Clarify city and constraints',
                'Build a day-by-day plan',
                'Add travel, food, and timing tips'
            ],
            prompt: buildWeekendPlanPrompt(raw, place)
        };
    }

    if (COMPARE_DOCS_PATTERN.test(raw)) {
        return {
            id: 'compare_docs',
            label: 'Compare documents',
            steps: [
                'Read both attached documents',
                'List key differences',
                'Call out conflicts and missing pieces'
            ],
            prompt: [
                'Compare the attached documents carefully.',
                'Return:',
                '1. Shared facts',
                '2. Important differences',
                '3. Conflicts or missing details',
                '4. A short recommendation of which source is clearer for what.',
                `User request: ${raw}`
            ].join('\n')
        };
    }

    if (FIX_FROM_SCREEN_PATTERN.test(raw)) {
        return {
            id: 'fix_from_screen',
            label: 'Fix from screen',
            steps: [
                'Read the visible error',
                'Identify likely cause',
                'Give a concrete fix sequence'
            ],
            prompt: [
                'Use the attached screenshot/camera view as the primary evidence.',
                'Identify the exact error text if visible.',
                'Explain the most likely cause in plain language.',
                'Give a numbered fix sequence the user can follow now.',
                'If the image is unclear, say what is missing.',
                `User request: ${raw}`
            ].join('\n')
        };
    }

    return null;
}

export function isMultimodalFollowup(text, grounding = null) {
    const raw = String(text || '').trim();
    if (!raw || raw.length > 320) return false;
    if (VISION_FOLLOWUP_PATTERN.test(raw) || ATTACH_FOLLOWUP_PATTERN.test(raw)) return true;

    const kind = String(grounding?.kind || '').toLowerCase();
    if (kind !== 'attachment' && kind !== 'vision' && kind !== 'image' && !grounding?.hasImages) return false;

    if (DOC_REFERENCE_PATTERN.test(raw)) return true;
    if (/\b(?:above|previous|earlier|same)\b/i.test(raw) && DOC_IMPROVE_PATTERN.test(raw)) return true;
    if (/\b(resume|cv|document|file|pdf|attachment)\b/i.test(raw) && DOC_IMPROVE_PATTERN.test(raw)) return true;
    if (kind === 'vision' && /\b(image|photo|picture|screen|screenshot|camera|frame)\b/i.test(raw)) return true;
    if (/\b(this|that|it|these|those)\b/i.test(raw) && DOC_IMPROVE_PATTERN.test(raw)) return true;
    if (kind === 'attachment' && /\b(?:what about|how about|compare|explain|summari[sz]e|extract|make|rewrite|review|rate|score)\b/i.test(raw) && /\b(?:it|this|that|above|same|them|those)\b/i.test(raw)) return true;
    if (/\b(this|that|it)\b/i.test(raw) && raw.length <= 160) return true;
    // Pronoun follow-ups about a person/thing in the attached document:
    // "What was his work other than this?", "What else did he do?",
    // "Tell me more about her role" — no document keyword needed.
    if (kind === 'attachment' && /\b(other than|else|more about|in addition|besides)\b/i.test(raw)) return true;
    if (kind === 'attachment' && /\b(he|she|they|his|her|their|him|them)\b/i.test(raw)
        && /\b(work|worked|contribut\w*|role|did|does|help\w*|responsib\w*|involv\w*)\b/i.test(raw)) return true;
    return false;
}

export function classifyMultimodalFollowup(text) {
    const raw = String(text || '').trim().toLowerCase();
    if (/^save\b/.test(raw)) return 'save_memory';
    if (/^verify\b|^check\b/.test(raw)) return 'verify';
    if (/brand|model|text|error|zoom|explain|tell me more|what about|what does|summari[sz]e|key points|extract|improv|feedback|critique|review|rewrite|edit|weak|above|previous|compare|score|rate|polish/.test(raw)) {
        return 'continue';
    }
    return 'continue';
}

export function buildMultimodalFollowupPrompt(text, grounding) {
    const kind = String(grounding?.kind || 'multimodal').toLowerCase();
    const documentText = String(grounding?.selectedText || '').trim().slice(0, 500000);
    const priorNote = String(grounding?.summary || grounding?.sourceAnswer || '').trim().slice(0, 1800);
    const action = classifyMultimodalFollowup(text);
    const isImageContext = kind === 'image' || kind === 'vision' || grounding?.hasImages === true;
    const isAttachment = kind === 'attachment' && !isImageContext;
    const hasDistinctDocText = Boolean(documentText && documentText !== priorNote);
    return {
        action,
        prompt: [
            isImageContext
                ? 'Continue from the image already shared in this conversation. Resolve pronouns like "it" or "this photo" directly to that image; never ask the user to upload or provide the image again.'
                : isAttachment
                    ? 'Continue from the previously attached document. Use that document as the primary source of truth.'
                    : `Continue from the previous ${kind} context.`,
            hasDistinctDocText && !isAttachment
                ? `${isImageContext ? 'Extracted image text' : 'Grounded context'}:\n${documentText.slice(0, 4000)}`
                : (isAttachment ? 'The attached document evidence is supplied separately in the grounding for this turn (retrieved from the full document for this follow-up). Answer from that evidence; never ask the user to upload it again.' : ''),
            priorNote
                ? `${isImageContext ? 'Previous visual description' : (isAttachment && !hasDistinctDocText ? 'Attached document content' : 'Previous assistant note')}:\n${priorNote}`
                : '',
            `User follow-up: ${String(text || '').trim()}`,
            isImageContext
                ? 'Respond in context of that image. If the request asks to edit, enhance, retouch, crop, or generate a modified image, clearly state that JARVIS can inspect images but cannot directly edit or generate modified images, and offer relevant visual observations if useful without trailing offers.'
                : isAttachment
                    ? 'Answer specifically about this document using ALL supplied evidence, not one captured sentence. Resolve pronouns and misspelt names to the person/entity in the document. Distinguish work explicitly attributed to that person from project work the document does not attribute to them — never invent personal contributions. Cite concrete details and Page/Slide/Sheet references when relevant. If the full-document evidence contains no other explicit attribution, say so plainly instead of guessing.'
                    : 'Answer using the grounded context first. If the context is insufficient, say what is missing.'
        ].filter(Boolean).join('\n\n')
    };
}

function extractPlaceHint(text) {
    const match = String(text || '').match(/\b(?:in|for|around|near)\s+([A-Za-z][A-Za-z\s.'-]{1,40})$/i);
    return match?.[1] ? String(match[1]).replace(/[?.!,]+$/g, '').trim() : '';
}

function buildWeekendPlanPrompt(raw, place) {
    const destination = place || 'the requested city';
    return [
        `Create a practical weekend plan for ${destination}.`,
        'Structure the answer as:',
        '1. Quick overview',
        '2. Saturday morning / afternoon / evening',
        '3. Sunday morning / afternoon',
        '4. Food and transit tips',
        '5. One backup indoor option',
        'Keep it actionable and complete.',
        `User request: ${raw}`
    ].join('\n');
}
