// Vite packages the selected Lobe Icons assets locally. Only imported URLs
// can enter the HTML, even when the model name comes from a shared chat.
import openai from '@lobehub/icons-static-svg/icons/openai.svg?url';
import gemini from '@lobehub/icons-static-svg/icons/gemini-color.svg?url';
import gemma from '@lobehub/icons-static-svg/icons/gemma-color.svg?url';
import qwen from '@lobehub/icons-static-svg/icons/qwen-color.svg?url';
import meta from '@lobehub/icons-static-svg/icons/meta-color.svg?url';
import deepseek from '@lobehub/icons-static-svg/icons/deepseek-color.svg?url';
import mistral from '@lobehub/icons-static-svg/icons/mistral-color.svg?url';
import nvidia from '@lobehub/icons-static-svg/icons/nvidia-color.svg?url';
import groq from '@lobehub/icons-static-svg/icons/groq.svg?url';

const assets = { openai, gemini, gemma, qwen, meta, deepseek, mistral, nvidia, groq };
const aliases = { gpt: 'openai', llama: 'meta', mixtral: 'mistral', nemotron: 'nvidia', alibaba: 'qwen' };

export function modelLogo(model, provider) {
    const tokens = String(model || '').toLowerCase().match(/[a-z]+/g) || [];
    // Prefer the model family to the inference host, including on failover.
    const brand = [...tokens, provider].map(token => Object.hasOwn(aliases, token) ? aliases[token] : token)
        .find(token => Object.hasOwn(assets, token));
    if (!brand) {
        // Deterministic/tool answers (places, device location, system)
        // still get an SVG mark below the answer, never a blank footer.
        return '<span class="model-brand-logo is-jarvis" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M12 2l2.1 6.2L20 10l-5.9 1.8L12 18l-2.1-6.2L4 10l5.9-1.8L12 2z" fill="currentColor"/><circle cx="19" cy="19" r="2" fill="currentColor"/></svg></span>';
    }
    return `<span class="model-brand-logo is-${brand}" aria-hidden="true"><img src="${assets[brand]}" width="16" height="16" alt=""></span>`;
}
