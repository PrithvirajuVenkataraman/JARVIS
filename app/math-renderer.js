import { trackEvent } from './observability.js';

const limits = { characters: 8000, nesting: 64, expansions: 200, cacheEntries: 100, cacheBytes: 1500000 };
let engine;
let cachedBytes = 0;
const cache = new Map();

function escapeHtml(text) {
    return text.replace(/[&<>"']/g, value => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[value]);
}

export function reportRenderFailure(stage, code) {
    trackEvent('response_render_failure', { stage, code });
}

function excessive(source) {
    if (source.length > limits.characters) return true;
    let depth = 0;
    for (let index = 0; index < source.length; index++) {
        if (source[index] === '\\') { index++; continue; }
        if (source[index] === '{' && ++depth > limits.nesting) return true;
        if (source[index] === '}') depth--;
    }
    return false;
}

export function formatLatexExpression(expression = '', displayMode = false) {
    const source = String(expression || '').trim();
    if (!source) return '';
    const fallback = (stage, code) => {
        reportRenderFailure(stage, code);
        return '<code class="math-source-fallback">' + escapeHtml(source) + '</code>';
    };
    if (excessive(source)) return fallback('latex', 'complexity_limit');
    const katex = globalThis.katex;
    if (!katex?.renderToString) return fallback('assets', 'engine_unavailable');
    if (engine !== katex) { engine = katex; cache.clear(); cachedBytes = 0; }
    const key = Number(displayMode) + ':' + source;
    if (cache.has(key)) return cache.get(key);
    let input = source;
    // Translate matched outer display environments only. Never remove orphaned commands.
    const environment = /^\\begin\s*\{(equation\*?|eqnarray\*?|multline\*?|split)\}([\s\S]*)\\end\s*\{\1\}$/.exec(input);
    if (environment) {
        const [, name, content] = environment;
        const inner = name.startsWith('equation') ? '' : name.startsWith('multline') ? 'gathered' : 'aligned';
        input = inner ? '\\begin{' + inner + '}' + content + '\\end{' + inner + '}' : content;
    }
    try {
        let rejectedCommand = false;
        const markup = katex.renderToString(input, {
            displayMode: Boolean(displayMode), output: 'htmlAndMathml',
            trust: () => { rejectedCommand = true; return false; }, throwOnError: true, strict: 'ignore',
            maxExpand: limits.expansions, maxSize: 20
        });
        if (rejectedCommand) return fallback('latex', 'unsafe_command');
        if (markup.length <= limits.cacheBytes) {
            while (cache.size >= limits.cacheEntries || cachedBytes + markup.length > limits.cacheBytes) {
                const first = cache.keys().next().value;
                cachedBytes -= cache.get(first).length;
                cache.delete(first);
            }
            cache.set(key, markup);
            cachedBytes += markup.length;
        }
        return markup;
    } catch (error) {
        return fallback('katex', error?.name === 'ParseError' ? 'malformed_latex' : 'render_error');
    }
}

const escaped = (text, index) => {
    let slashes = 0;
    while (index > 0 && text[--index] === '\\') slashes++;
    return slashes % 2 !== 0;
};

function closing(text, marker, start, singleLine, dollar) {
    const newline = singleLine ? text.indexOf('\n', start) : -1;
    let index = start;
    while ((index = text.indexOf(marker, index)) !== -1) {
        if (newline !== -1 && index > newline) return -1;
        if (!escaped(text, index) && (!dollar || (!/\s/.test(text[index - 1] || '') && !/[\d$]/.test(text[index + 1] || '')))) return index;
        if (dollar && !escaped(text, index)) return -1;
        index += marker.length;
    }
    return -1;
}

const ENVS = /^(?:equation|aligned|align|gather|gathered|eqnarray|multline|split|cases|[pbvBV]?matrix)\*?$/;

/** Scan original source before Markdown or HTML processing. Code takes precedence. */
export function scanResponseSyntax(text) {
    const tokens = [];
    const markers = /(?:^[ \t]*(?:\x60{3,}|~{3,})|\x60+|\$\$?|\\begin\{[a-zA-Z*]+\}|\\[[(])/gm;
    let match;
    while ((match = markers.exec(text))) {
        const marker = match[0].trimStart();
        const start = match.index + match[0].length - marker.length;
        if (escaped(text, start)) continue;
        const after = start + marker.length;
        let token;
        const indentation = text.slice(text.lastIndexOf('\n', start - 1) + 1, start);
        const fence = /^[\x60~]{3,}$/.test(marker) && /^[ \t]*$/.test(indentation);
        if (fence) {
            const newline = text.indexOf('\n', after);
            const lang = text.slice(after, newline < 0 ? text.length : newline).trim().split(/\s/)[0];
            const contentStart = newline < 0 ? text.length : newline + 1;
            const endFence = new RegExp('^[ \\t]{0,' + Math.max(3, indentation.length) + '}' + marker[0] + '{' + marker.length + ',}[ \\t]*\\r?$', 'gm');
            endFence.lastIndex = contentStart;
            const end = endFence.exec(text);
            const body = text.slice(contentStart, end?.index ?? text.length).replace(/\r?\n$/, '');
            token = { start, end: end ? end.index + end[0].length : text.length, body: indentation ? body.split('\n').map(line => line.startsWith(indentation) ? line.slice(indentation.length) : line).join('\n') : body, lang, kind: 'fence', complete: Boolean(end) };
        } else if (marker.startsWith('\x60')) {
            let end = text.indexOf(marker, after);
            while (end !== -1 && (text[end - 1] === '\x60' || text[end + marker.length] === '\x60')) end = text.indexOf(marker, end + marker.length);
            if (end < 0 || text.slice(after, end).includes('\n')) continue;
            token = { start, end: end + marker.length, body: text.slice(after, end), kind: 'code', complete: true };
        } else {
            const env = /^\\begin\{(.+)\}$/.exec(marker)?.[1];
            if (env && !ENVS.test(env)) continue;
            const display = Boolean(env) || marker === '$$' || marker === '\\[';
            const dollar = marker === '$';
            if (dollar && (/\s/.test(text[after] || '') || /[\w$]/.test(text[start - 1] || ''))) continue;
            const close = env ? '\\end{' + env + '}' : ({ '\\[': '\\]', '\\(': '\\)' })[marker] || marker;
            const end = closing(text, close, after, !display, dollar);
            if (dollar && end < 0) {
                const rest = text.slice(after).split(/\r?\n/, 1)[0];
                // A standalone amount is currency. An operator or command can indicate unfinished math.
                if (/^\d/.test(rest) && !/^\d+(?:\.\d+)?\s*(?:[+*/^_=<>-]|\\[a-z])/.test(rest)) continue;
                if (!rest || !/^[\w\\({]/.test(rest)) continue;
            }
            if (dollar && end >= 0 && /^\d+(?:[,.]\d+)*(?:\s+[a-z]{2,})+\s*$/i.test(text.slice(after, end))) continue;
            const boundary = !display && end < 0 ? text.indexOf('\n', after) : -1;
            token = { start, end: end < 0 ? (boundary < 0 ? text.length : boundary) : end + close.length, body: end < 0 ? '' : env ? text.slice(start, end + close.length) : text.slice(after, end), kind: display ? 'display' : 'math', close, complete: end >= 0 };
        }
        tokens.push(token);
        markers.lastIndex = token.end;
    }
    return tokens;
}

export function renderMathInText(value = '', options = {}) {
    const text = String(value || '');
    let output = '', offset = 0;
    for (const token of scanResponseSyntax(text)) {
        if (!token.complete || !['math', 'display'].includes(token.kind)) continue;
        output += text.slice(offset, token.start);
        const math = formatLatexExpression(token.body, token.kind === 'display');
        const markup = token.kind === 'display'
            ? '<div class="math-display-block"><span class="math-display-inner">' + math + '</span></div>'
            : '<span class="math-inline">' + math + '</span>';
        output += options.storeMath ? options.storeMath(markup) : markup;
        offset = token.end;
    }
    return output + text.slice(offset);
}
