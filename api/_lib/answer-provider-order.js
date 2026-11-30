import { isGoogleChatModel } from '../../app/model-capabilities.js';

let rotation = Math.floor(Math.random() * 2);

// Route constraints and explicit preferences take precedence over distribution.
// Quota admission remains atomic in the transport immediately before dispatch.
export function answerProviderOrder({ hasGroq, hasGemini, selectedModel, hasImages, attachmentProvider, fastGroq,
    configured = process.env.JARVIS_CHAT_PROVIDER_ORDER } = {}) {
    const eligible = [...(hasGroq ? ['groq'] : []), ...(hasGemini ? ['gemini'] : [])];
    const excluded = ['groq', 'gemini'].filter(provider => !eligible.includes(provider))
        .map(provider => ({ provider, reason: 'credentials_unavailable' }));
    const explicit = selectedModel && selectedModel !== 'auto';
    let primary, reason;
    if (hasImages) { primary = 'gemini'; reason = 'vision_preference'; }
    else if (explicit) { primary = isGoogleChatModel(selectedModel) ? 'gemini' : 'groq'; reason = 'explicit_model'; }
    else if (attachmentProvider) { primary = attachmentProvider; reason = 'document_route'; }
    else if (fastGroq) { primary = 'groq'; reason = 'low_latency_route'; }
    else if (['groq', 'gemini'].includes(configured)) { primary = configured; reason = 'deployment_preference'; }
    else if (eligible.length < 2) { primary = eligible[0]; reason = 'provider_availability'; }
    else { primary = eligible[rotation++ % eligible.length]; reason = 'automatic_rotation'; }
    return { order: eligible.includes(primary) ? [primary, ...eligible.filter(provider => provider !== primary)] : eligible, reason, excluded };
}
