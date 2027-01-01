/**
 * Centralized Snippet & HTML/XML Entity Sanitizer
 * - Multi-pass recursive entity decoder for named, decimal, and hex XML/HTML entities
 * - Strips raw HTML tags and removes trailing publisher signatures/domains
 */

export function decodeHtmlEntities(str = '') {
    if (typeof str !== 'string' || !str) return '';
    let text = str;
    let prev = '';
    let iterations = 0;

    // Recursive entity resolution up to 3 passes to handle multi-encoded tokens
    while (text !== prev && iterations < 3) {
        prev = text;
        iterations += 1;
        text = text
            // Common named HTML entities
            .replace(/&nbsp;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .replace(/&quot;/gi, '"')
            .replace(/&apos;/gi, "'")
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&mdash;/gi, '—')
            .replace(/&ndash;/gi, '–')
            .replace(/&hellip;/gi, '...')
            // Decimal entities (e.g., &#160; for nbsp, &#39; for apostrophe, &#8217; for right single quote)
            .replace(/&#(\d+);?/g, (_, dec) => {
                const code = Number(dec);
                if (code === 160) return ' ';
                if (code === 8216 || code === 8217 || code === 39) return "'";
                if (code === 8220 || code === 8221 || code === 34) return '"';
                if (code === 8211) return '–';
                if (code === 8212) return '—';
                return code > 0 && code < 65536 ? String.fromCharCode(code) : '';
            })
            // Hexadecimal entities (e.g., &#x27; for apostrophe, &#xA0; for nbsp)
            .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
                const code = parseInt(hex, 16);
                if (code === 160) return ' ';
                if (code === 8216 || code === 8217 || code === 39) return "'";
                if (code === 8220 || code === 8221 || code === 34) return '"';
                if (code === 8211) return '–';
                if (code === 8212) return '—';
                return code > 0 && code < 65536 ? String.fromCharCode(code) : '';
            });
    }

    return text.replace(/\s+/g, ' ').trim();
}


const RAW_MARKUP_RE = /(?:data-mw\s*=|["'](?:parts|template|wt|href|params)["']\s*:|\.\/Template:|<\/[a-z][^>]*>|\{\{|\[\[|\{\s*["'][a-z_][\w-]*["']\s*:|<\/?[a-z][^>]*\b(?:class|id|style|href|src|data-[\w-]+)\s*=|&(?:quot|lt|gt|amp);)/i;

export function hasRawMarkup(value = '') {
    const text = String(value || '');
    if (!text) return false;
    if (RAW_MARKUP_RE.test(text)) return true;
    const braces = (text.match(/[{}]/g) || []).length;
    const quotedKeys = (text.match(/["'][a-z_][\w-]*["']\s*:/gi) || []).length;
    return braces >= 4 && quotedKeys >= 2;
}

function stripHtmlTagsRobust(text) {
    let out = '';
    for (let i = 0; i < text.length; i++) {
        if (text[i] !== '<') { out += text[i]; continue; }
        const rest = text.slice(i);
        if (!/^<\/?[a-z][\w:-]*(?:\s|\/?>)/i.test(rest) && !/^<!--/.test(rest)) { out += text[i]; continue; }
        if (rest.startsWith('<!--')) {
            const end = rest.indexOf('-->');
            if (end < 0) break;
            i += end + 2; out += ' '; continue;
        }
        let quote = '';
        let j = i + 1;
        for (; j < text.length; j++) {
            const ch = text[j];
            if (quote) { if (ch === quote && text[j - 1] !== '\\') quote = ''; }
            else if (ch === '"' || ch === "'") quote = ch;
            else if (ch === '>') break;
        }
        if (j >= text.length) break; // truncated tag/attribute: drop tail, never leak it
        i = j; out += ' ';
    }
    return out;
}

function removeBalanced(text, open, close, replace) {
    let out = ''; let i = 0;
    while (i < text.length) {
        const start = text.indexOf(open, i);
        if (start < 0) { out += text.slice(i); break; }
        let depth = 0; let j = start; let quote = '';
        for (; j < text.length; j++) {
            const ch = text[j];
            if (quote) { if (ch === quote && text[j - 1] !== '\\') quote = ''; continue; }
            if (ch === '"' || ch === "'") { quote = ch; continue; }
            if (text.startsWith(open, j)) { depth++; j += open.length - 1; }
            else if (text.startsWith(close, j)) { depth--; j += close.length - 1; if (!depth) break; }
        }
        if (depth) { out += text.slice(i, start); break; }
        out += text.slice(i, start) + replace(text.slice(start + open.length, j - close.length + 1));
        i = j + 1;
    }
    return out;
}

export function sanitizeSourceText(raw = '', { preserveLines = false } = {}) {
    if (!raw) return '';
    let text = String(raw).replace(/\r\n?/g, '\n');
    if (preserveLines) text = text.replace(/\n/g, '\u0001');
    text = decodeHtmlEntities(text);
    if (preserveLines) text = text.replace(/\u0001/g, '\n');
    // Script/style/JSON-LD and Parsoid data-mw payloads are never prose.
    text = text.replace(/<(script|style|noscript|svg|iframe|form)\b[\s\S]*?<\/\1\s*>/gi, ' ');
    text = stripHtmlTagsRobust(text);
    text = decodeHtmlEntities(preserveLines ? text.replace(/\n/g, '\u0001') : text);
    if (preserveLines) text = text.replace(/\u0001/g, '\n');
    text = stripHtmlTagsRobust(text);
    // Wikitext templates: keep a translation's readable parameter, drop the rest.
    text = removeBalanced(text, '{{', '}}', inner => {
        const parts = inner.split('|').map(p => p.trim());
        if (/^(?:translation|transl|lang|transliteration)$/i.test(parts[0] || '')) {
            const readable = parts.slice(1).filter(p => p && !/^[a-z_][\w-]*\s*=/i.test(p) && !/^[a-z]{2,3}$/i.test(p));
            return readable.length ? ` (${readable.join(' ')}) ` : ' ';
        }
        return ' ';
    });
    text = text
        .replace(/\[\[(?:File|Image|Category|Template|Help|Special):[^\]]*\]\]/gi, ' ')
        .replace(/\[\[[^\]|]+\|([^\]]+)\]\]/g, '$1')
        .replace(/\[\[([^\]]+)\]\]/g, '$1')
        .replace(/\[(?:https?:\/\/[^\s\]]+)\s+([^\]]+)\]/g, '$1')
        .replace(/'{2,5}/g, '')
        .replace(/^\s*\{\|[\s\S]*?^\s*\|\}\s*$/gm, ' ');
    // JSON / Parsoid fragments that arrived without their enclosing tag.
    text = text
        .replace(/["']?(?:parts|template|params)["']?\s*:\s*\[[\s\S]*?(?=(?:[.!?]\s+[A-Z])|$)/g, ' ')
        .replace(/\{[^{}]*["'][a-z_][\w-]*["']\s*:[^{}]*\}/gi, ' ')
        .replace(/["'](?:wt|href)["']\s*:\s*["'][^"']*["']/gi, ' ')
        .replace(/\.\/Template:[^\s"']+/gi, ' ')
        .replace(/["']\s*\}\]\][^\s]*/g, ' ')
        .replace(/\bdata-[\w-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, ' ')
        .replace(/\b(?:class|style|href|src)\s*=\s*(?:"[^"]*"|'[^']*')/gi, ' ');
    if (hasRawMarkup(text)) {
        // Last resort: keep only clean sentences, never ship markup soup.
        const sentences = text.split(/(?<=[.!?])\s+|\n+/).filter(s => s.trim() && !hasRawMarkup(s));
        text = sentences.join(preserveLines ? '\n' : ' ');
    }
    text = text.replace(/[ \t]+/g, ' ').replace(/ +\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return preserveLines ? text : text.replace(/\s+/g, ' ').trim();
}

export function cleanSnippetText(rawSnippet = '') {
    if (!rawSnippet) return '';
    let text = sanitizeSourceText(rawSnippet);
    text = text
        .replace(/\s*(?:[—–|-]|\bvia\b|\bat\b)\s+(?:https?:\/\/)?(?:www\.)?[a-z0-9.-]+\.[a-z]{2,}(?:\/[^\s]*)?\s*$/i, '')
        .replace(/\s+(?:https?:\/\/)?(?:www\.)?[a-z0-9.-]+\.[a-z]{2,}(?:\/[^\s]*)?\s*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
    return text;
}
