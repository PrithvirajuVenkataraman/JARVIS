// Model capacities are architectural limits, not account quotas. Account quotas live on the server.
const groq = (maxCompletionTokens, reasoning = 'effort') => ({ provider: 'groq', contextWindow: 131072, maxCompletionTokens, reasoning, reasoningIncludedInCompletion: true, tokensPerSecond: 350 });
const gemini = (reasoning = 'budget') => ({ provider: 'gemini', contextWindow: 1048576, maxCompletionTokens: 65536, separateInputLimit: true, reasoning, reasoningIncludedInCompletion: true, tokensPerSecond: 200 });
export const GEMMA_CHAT_MODELS = ['gemma-4-31b-it', 'gemma-4-26b-a4b-it'];
export const MODEL_CAPABILITIES = Object.freeze({
    'openai/gpt-oss-120b': { ...groq(65536), tokensPerSecond: 500, minimumReasoningTokens: 128 },
    'openai/gpt-oss-20b': { ...groq(65536), tokensPerSecond: 1000, minimumReasoningTokens: 128 },
    'qwen/qwen3.8-27b': { ...groq(16384), tokensPerSecond: 450, canDisableReasoning: true },
    'openai/gpt-oss-safeguard-20b': groq(65536),
    'qwen-2.5-coder-32b': groq(16384, 'none'),
    'deepseek-r1-distill-qwen-32b': groq(16384, 'fixed'),
    'gemma2-9b-it': { ...groq(8192, 'none'), contextWindow: 8192 },
    'gemini-2.5-flash': { ...gemini(), canDisableReasoning: true },
    'gemini-2.5-flash-lite': { ...gemini(), canDisableReasoning: true },
    'gemini-2.5-pro': { ...gemini(), minimumReasoningTokens: 128 },
    'gemini-2.0-flash': { ...gemini('none'), maxCompletionTokens: 8192 },
    'gemini-1.5-flash': { ...gemini('none'), maxCompletionTokens: 8192 },
    'gemini-3.5-flash-lite': { ...gemini('level'), canDisableReasoning: true },
    ...Object.fromEntries(['gemini-3.5-flash', 'gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.8-flash', 'gemini-flash-latest'].map(model => [model, gemini('level')])),
    ...Object.fromEntries(GEMMA_CHAT_MODELS.map(model => [model, { ...gemini('gemma_level'), contextWindow: 262144, maxCompletionTokens: 32768 }])),
    'gemini-4-hydrogen': { ...gemini('level'), separateInputLimit: false }
});

export function canonicalModel(model = '') {
    const name = String(model).trim().toLowerCase().replace(/^models\//, '');
    if (/^gpt-oss-(?:120|20)b$/.test(name)) return `openai/${name}`;
    if (name === 'openai/safety-gpt-oss-20b' || name === 'safety-gpt-oss-20b') return 'openai/gpt-oss-safeguard-20b';
    if (/^(?:qwen\/)?qwen-?3\.8-27b$/.test(name)) return 'qwen/qwen3.8-27b';
    return name;
}

export function getModelCapabilities(model, provider = '') {
    const name = canonicalModel(model);
    const known = MODEL_CAPABILITIES[name];
    const inferred = provider || (isGoogleChatModel(name) ? 'gemini' : 'groq');
    return { ...(known || { provider: inferred, contextWindow: 32768, maxCompletionTokens: 4096, reasoning: 'none', reasoningIncludedInCompletion: true, tokensPerSecond: 100 }), model: name, known: Boolean(known) };
}

export function isGoogleChatModel(model) {
    const name = canonicalModel(model);
    return name.startsWith('gemini-') || GEMMA_CHAT_MODELS.includes(name);
}

// This estimates text, not encoded file size. Provider-reported usage calibrates server estimates.
export function estimateTextTokens(text = '') {
    let ascii = 0, unicode = 0;
    for (const character of String(text)) {
        if (character.codePointAt(0) < 128) ascii++; else unicode++;
    }
    return Math.ceil(ascii / 3.8 + unicode);
}
