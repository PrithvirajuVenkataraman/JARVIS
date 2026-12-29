import { bindUiEvent } from './trusted-ui.js';
import { assistantAction } from './trusted-ui.js';
/**
 * Comprehensive, modular markdown and code block renderer for JARVIS.
 * Integrates syntax highlighting, LaTeX math, citations, tables, and lists.
 */

import { highlightCode } from './code-highlighter.js';
import { formatLatexExpression, scanResponseSyntax, reportRenderFailure } from './math-renderer.js';
import { renderInteractiveVisualMarkup } from './interactive-illustrations.js';
import { renderMermaidDiagramMarkup } from './mermaid-diagrams.js';
import { renderVideoPreviewButton } from './integrations/video-player.js';
import { markdownHeading, markdownIndent, markdownListItem, markdownTableRow, markdownTableSeparator } from './response-stream.js';
import { normalizeReplyText } from './reply-style.js';

const blockMarker = /^@@JARVIS_(?:CODE|MATH)_BLOCK_\d+@@$/;
const thematicBreak = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const quoteLine = /^\s*>[ \t]?/;

function renderHeading(heading) {
    const tag = 'h' + Math.min(heading[1].length + 1, 6);
    return '<' + tag + ' class="assistant-md-heading">' + escapeHtml(heading[2].replace(/[ \t]+#+[ \t]*$/, '')) + '</' + tag + '>';
}

function stableInlinePrefix(line) {
    // Buffer only an unfinished tail. At a newline the ordinary parser
    // decides whether those characters are prose or Markdown.
    const openLink = /(?<!\\)\[[^[\]\n]*(?:\]\([^()\n]*)?$/.exec(line);
    const linkLabel = /(?<!\\)\[(?!\^?\d+\]$)[^[\]\n]*\]$/.exec(line);
    let end = openLink?.index ?? linkLabel?.index ?? line.length;
    const open = new Map();
    for (const marker of line.slice(0, end).matchAll(/(?<![\\\w])(?:\*{1,3}|_{1,3}|~{2}|\x60+)|(?:\*{1,3}|_{1,3}|~{2})(?![\w*_])/g)) {
        const index = marker.index;
        const next = line[index + marker[0].length] || '';
        const previous = line[index - 1] || '';
        if (open.has(marker[0]) && previous && !/\s/.test(previous) && (!next || /[\s\p{P}]/u.test(next))) open.delete(marker[0]);
        else if ((!previous || /[\s\p{P}]/u.test(previous)) && (!next || !/\s/.test(next))) open.set(marker[0], index);
    }
    for (const index of open.values()) end = Math.min(end, index);
    return line.slice(0, end);
}

/**
 * Strips fact tags, lenticular brackets, and trailing citation numbers / bracket markers from bullet points.
 * Ensures that lines ending with e.g. "【f1】 .", "[1] .", "(1).", "1." have those citation markers removed
 * and trailing punctuation cleanly preserved.
 */
export function cleanBulletEndCitations(text, isItem = false) {
    if (!text || typeof text !== 'string') return '';
    return text.split('\n').map(line => {
        // Strip accidentally prefixed bullet markers from headings: "- ## Heading" -> "## Heading"
        line = line.replace(/^[\s\-*•+–—]+\s*(#{1,6}\s+)/, '$1');
        // Collapse redundant double/triple bullet prefixes at line start: e.g. "- - ", "• - ", "– - " -> "- "
        line = line.replace(/^[\s\-*•+–—]{2,}\s*/, '- ');

        let cleaned = line
            .replace(/\s*【[^】]*】\s*([.,;!?]?)/g, '$1')
            .replace(/\s*\[f\d+(?:\s*,\s*f?\d+)*\]\s*([.,;!?]?)/g, '$1');

        const bulletMatch = cleaned.match(/^(\s*(?:[-*•+]|\d+\.)\s+)(.*)$/);
        if (bulletMatch) {
            const prefix = bulletMatch[1];
            let body = bulletMatch[2];
            body = body.replace(/^[\s\-*•+–—]+(?:\s+|$)/, '');
            // Strip trailing citations in brackets or parentheses: [f1] ., [1] ., (1)., 【f1】 ., [2] .
            body = body.replace(/(?:[\s\u00A0]*(?:【[^】]*】|\[f?\d+(?:\s*,\s*f?\d+)*\]|\([1-9]\d{0,1}\)))+[\s\u00A0]*([.,;!?]?)$/g, '$1');
            body = body.replace(/([.,;!?])\s*(?:【[^】]*】|\[f?\d+(?:\s*,\s*f?\d+)*\]|\([1-9]\d{0,1}\))\s*$/g, '$1');
            body = body.replace(/[\s\u00A0]+([.,;!?])/g, '$1').trimEnd();
            return isItem ? body : `${prefix}${body}`;
        }

        if (isItem) {
            cleaned = cleaned.replace(/^[\s\-*•+–—]+(?:\s+|$)/, '');
            cleaned = cleaned.replace(/(?:[\s\u00A0]*(?:【[^】]*】|\[f?\d+(?:\s*,\s*f?\d+)*\]|\([1-9]\d{0,1}\)))+[\s\u00A0]*([.,;!?]?)$/g, '$1');
            cleaned = cleaned.replace(/([.,;!?])\s*(?:【[^】]*】|\[f?\d+(?:\s*,\s*f?\d+)*\]|\([1-9]\d{0,1}\))\s*$/g, '$1');
            cleaned = cleaned.replace(/[\s\u00A0]+([.,;!?])/g, '$1').trimEnd();
        }

        return cleaned;
    }).join('\n');
}

/**
 * Universal, punctuation-aware sentence splitter.
 * Protects abbreviations, initials (e.g. J. B. Krishna), dates (Nov 20, 1950), decimals (3.14),
 * and URLs/code tokens (Next.js) from being incorrectly segmented.
 */
export function splitReadableSentences(text) {
    const raw = String(text || '').replace(/\s+/g, ' ').trim();
    if (!raw) return [];

    const MONTHS = new Set(['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec']);
    const ABBRS = new Set([
        'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'vs', 'etc', 'eg', 'ie', 'al', 'approx',
        'dept', 'fig', 'no', 'vol', 'st', 'inc', 'corp', 'co', 'ltd', 'gen', 'rep', 'sen', 'capt',
        'col', 'maj', 'lt', 'sgt', 'rev', 'hon', 'gov', 'pres', 'vp', ...MONTHS
    ]);
    const sentences = [];
    let start = 0;

    for (let i = 0; i < raw.length; i += 1) {
        const char = raw[i];
        if (!/[.!?]/.test(char)) continue;

        const prev = raw[i - 1] || '';
        const next = raw[i + 1] || '';

        // Numbers/decimals: e.g. 3.14 or v2.0
        if (char === '.' && /\d/.test(prev) && /\d/.test(next)) continue;

        // Ellipsis: .. or ...
        if (char === '.' && (prev === '.' || next === '.')) continue;

        // Must be followed by whitespace or end of string
        if (next && !/\s/.test(next)) continue;

        // Check word ending at this punctuation
        const sub = raw.slice(start, i + 1).trim();
        const lastWordMatch = sub.match(/([a-zA-Z.]+)[.!?]$/);
        if (lastWordMatch && char === '.') {
            const word = lastWordMatch[1].replace(/\.$/, '');
            // Multi-dot initialisms like U.S. or e.g. or single letters like J. or B.
            if (/^[A-Za-z]$/.test(word) || /^[A-Za-z](\.[A-Za-z])+$/.test(lastWordMatch[1])) continue;
            if (ABBRS.has(word.toLowerCase())) continue;
        }

        // Lookahead: cannot be a date remainder like '20, 1950' or '17, 2026'
        const remainder = raw.slice(i + 1).trim();
        if (/^\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}/.test(remainder)) continue;
        // Don't split if current word is a single initial/abbreviation followed by an initial: e.g. "J." followed by "B." or "Dr." followed by "A."
        if (lastWordMatch && (/^[A-Za-z]$/.test(lastWordMatch[1].replace(/\.$/, '')) || ABBRS.has(lastWordMatch[1].replace(/\.$/, '').toLowerCase())) && /^[A-Z]\.\s+/i.test(remainder)) continue;
        // Lookahead: must be followed by an uppercase letter, quote, bracket, or end of string
        if (remainder && !/^[A-Z"“'‘([]/.test(remainder)) continue;

        if (sub) sentences.push(sub);
        start = i + 1;
    }

    const tail = raw.slice(start).trim();
    if (tail) {
        if (sentences.length > 0 && (/^[A-Za-z]\.?$/.test(tail) || tail.length < 15 || !/[.!?]$/.test(tail))) {
            sentences[sentences.length - 1] += ' ' + tail;
        } else {
            sentences.push(tail);
        }
    }

    return sentences;
}

/**
 * Converts pseudo-lists (ordinary explanatory paragraphs or biographies disguised as bullet points)
 * into natural paragraphs, while strictly preserving genuine lists (steps, recipes, specs, short items).
 */
export function deBulletizePseudoListIfNeeded(text) {
    if (!text || typeof text !== 'string') return text;
    // Fast return if no bullet markers
    if (!/^\s*[-*•+]\s+/m.test(text)) return text;

    const lines = text.split('\n');
    const bulletIndices = [];
    const bulletItems = [];

    for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        const match = line.match(/^\s*[-*•+]\s+(.*)$/);
        if (match) {
            bulletIndices.push(idx);
            bulletItems.push(match[1].trim());
        }
    }

    // Only inspect if 3 or more bullet items exist
    if (bulletItems.length < 3) return text;

    // Reject conversion if genuine procedure, step, or recipe list (math derivations are de-bulletized)
    const hasProceduralKeywords = bulletItems.some(item => {
        const isMathStep = /(?:\$|\\|@@JARVIS_MATH_BLOCK_|\\frac|\\sqrt|=|\\times|\+|-|\/)/.test(item);
        if (isMathStep) return false;
        return /^(?:install\b|run\b|curl\b|git\b|npm\b|pip\b|sudo\b|open\b|click\b|select\b|mix\b|bake\b|boil\b|whisk\b)/i.test(item);
    });
    if (hasProceduralKeywords) return text;

    // Reject conversion if key-value attribute list (e.g. "- **RAM**: 16GB" or "- Chip: M3")
    const hasKeyValueBullets = bulletItems.filter(item =>
        /^(?:\*\*[^*]{2,30}\*\*|[A-Za-z\s]{2,25}):\s+/.test(item)
    ).length >= 2;
    if (hasKeyValueBullets) return text;

    // Check how many items are long, complete grammatical sentences
    const longSentenceBullets = bulletItems.filter(item => {
        const clean = item.replace(/\[\^?\d+\](?:\([^)]+\))?/g, '').trim();
        return clean.length >= 65 && /[.!?]$/.test(clean);
    });

    // Detect mathematical derivations disguised as bullet points (must have equals or explicit math formulas)
    const mathBullets = bulletItems.filter(item =>
        /(?:\$|\\frac|\\sqrt|\\times|\\approx|\\pm|\\cdot|\\text\{|[=≠≤≥]|d\([A-Za-z0-9_]+\)\s*[=+-])/i.test(item)
    );
    const isMathDerivationList = bulletItems.length >= 2 && (mathBullets.length / bulletItems.length) >= 0.5;

    const isPseudoList = isMathDerivationList || ((longSentenceBullets.length / bulletItems.length) >= 0.75);
    if (!isPseudoList) return text;

    // De-bulletize: Convert pseudo-bullets into flowing prose grouped in natural paragraphs
    const newLines = [...lines];
    const proseSentences = bulletItems.map(item => {
        let clean = item.replace(/^[\s\-*•+–—]+(?:\s+|$)/, '');
        return cleanBulletEndCitations(clean, true).trim();
    }).filter(Boolean);

    // Group into paragraphs: math steps each get their own line/paragraph; prose groups 2-3 sentences
    const paragraphs = [];
    let current = [];
    let currentLen = 0;

    for (const sent of proseSentences) {
        current.push(sent);
        currentLen += sent.length;
        if (isMathDerivationList || (current.length >= 2 && (currentLen >= 200 || current.length >= 3))) {
            paragraphs.push(current.join(' '));
            current = [];
            currentLen = 0;
        }
    }
    if (current.length > 0) {
        paragraphs.push(current.join(' '));
    }

    const firstIdx = bulletIndices[0];
    const lastIdx = bulletIndices[bulletIndices.length - 1];
    const before = newLines.slice(0, firstIdx).filter(l => l !== undefined);
    const after = newLines.slice(lastIdx + 1).filter(l => l !== undefined);

    const resultParts = [];
    if (before.length) resultParts.push(before.join('\n').trimEnd());
    resultParts.push(paragraphs.join('\n\n'));
    if (after.length) resultParts.push(after.join('\n').trimStart());

    return resultParts.filter(Boolean).join('\n\n');
}

function escapeHtml(text) {
    return String(text || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function getDomainMonogramSvg(domain = '') {
    const cleanDomain = String(domain || '').replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('/')[0].split(':')[0];
    const letter = (cleanDomain.charAt(0) || 'S').toUpperCase();
    let hash = 0;
    for (let i = 0; i < cleanDomain.length; i++) {
        hash = (hash << 5) - hash + cleanDomain.charCodeAt(i);
        hash |= 0;
    }
    const hue = Math.abs(hash) % 360;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="16" fill="hsl(${hue}, 60%, 38%)"/><text x="50%" y="54%" font-family="system-ui, -apple-system, sans-serif" font-size="18" font-weight="700" fill="#ffffff" dominant-baseline="central" text-anchor="middle">${letter}</text></svg>`;
    return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export function findSourceById(sources, id) {
    if (!Array.isArray(sources) || !sources.length || id === null || id === undefined) return null;
    const cleanId = String(id).trim().replace(/^[f#]/i, '');
    const numId = Number(cleanId);
    const exact = sources.find(s => s && s.id !== null && s.id !== undefined
        && (String(s.id) === String(id) || String(s.id) === cleanId || s.id === numId));
    if (exact) return exact;
    // P1-06: never index-fallback to a different article. Positional
    // binding is only legitimate for a legacy list where NO source
    // carries an id; once ids exist, an unknown id is unknown.
    const anyIds = sources.some(s => s && s.id !== null && s.id !== undefined && String(s.id).trim() !== '');
    if (!anyIds && !isNaN(numId) && numId >= 1 && numId <= sources.length) return sources[numId - 1];
    return null;
}

export function renderUnknownCitation(id) {
    return `<sup class="citation-unknown" title="Source [${escapeHtml(String(id))}] unavailable">[${escapeHtml(String(id))}]</sup>`;
}

export function renderSourceLogoBadge(source, id) {
    // Unknown citation: plain, unlinked — never a guessed article (P1-06).
    if (!source || !source.url) return renderUnknownCitation(id);
    let domain = source?.domain;
    if (!domain && source?.url) {
        try { domain = new URL(source.url).hostname.replace(/^www\./i, ''); } catch { domain = 'web'; }
    }
    const rawDomain = domain || (id ? `src-${id}` : 'web');
    domain = escapeHtml(rawDomain);
    const title = escapeHtml(source?.title || domain);
    const url = escapeHtml(source?.url || '#');
    const favicon = escapeHtml(source?.favicon || `/api/favicon?domain=${encodeURIComponent(rawDomain)}`);
    const fallbackSvg = getDomainMonogramSvg(domain);

    return `<a href="${url}" target="_blank" rel="noopener noreferrer" class="citation-source-logo" data-source-id="${id}" aria-label="Source ${id}: ${title} (${domain})" title="${title} (${domain})"><img class="citation-logo-icon" src="${favicon}" alt="" aria-hidden="true" loading="lazy" ${bindUiEvent("error", function(event) { this.onerror=null;this.src=(String(fallbackSvg)); })} /></a>`;
}

export function balanceDelimitersForStreaming(text = '', { streaming = true } = {}) {
    if (!streaming) return text;
    const token = scanResponseSyntax(text).at(-1);
    return token && !token.complete && token.end === text.length && token.close ? text + token.close : text;
}

export function autoWrapBareLatexMath(rawText = '') {
    if (!rawText || typeof rawText !== 'string') return rawText;

    // Protect fenced code blocks and inline code backticks BEFORE normalizing \(...\) or \[...\] delimiters
    const protectedCode = [];
    const protectCode = (m) => `@@JARVIS_AUTOWRAP_CODE_${protectedCode.push(m) - 1}@@`;
    let normalized = rawText
        .replace(/```[\s\S]*?```/g, protectCode)
        .replace(/`[^`\n]+`/g, protectCode);

    // Upfront normalization: convert \(...\) and \[...\] delimiters into standard $ and $$ blocks
    normalized = normalized
        .replace(/\\\(([\s\S]+?)\\\)/g, (_, m) => `$${m.trim()}$`)
        .replace(/\\\[([\s\S]+?)\\\]/g, (_, m) => `$$\n${m.trim()}\n$$`);

    const parts = normalized.split(/(@@JARVIS_(?:AUTOWRAP_CODE|INLINE_MATH|MATH_BLOCK|CODE_BLOCK)_\d+@@|\$\$[\s\S]*?\$\$|\\begin\s*\{([a-zA-Z*]+)\}[\s\S]*?\\end\s*\{\2\})/g);
    for (let p = 0; p < parts.length; p++) {
        const segment = parts[p];
        if (!segment) continue;
        // Skip protected code, display math, and multi-line environments (and capture group entries)
        if (/^@@JARVIS_(?:AUTOWRAP_CODE|INLINE_MATH|MATH_BLOCK|CODE_BLOCK)_/.test(segment) || segment.startsWith('$$') || /^\\begin\s*\{/.test(segment)) {
            continue;
        }
        // Check if this slot is actually the backreference capture group string from split()
        if (p > 0 && /^\\begin\s*\{/.test(parts[p - 1] || '')) {
            // parts array with capture group puts group match in parts[p]; keep only empty check harmless
            continue;
        }

        const lines = segment.split('\n');
        for (let l = 0; l < lines.length; l++) {
            const rawLine = lines[l];
            let line = rawLine.trim();
            if (!line) continue;
            if (line.startsWith('#') || line.startsWith('>') || line.startsWith('|') || line.startsWith(':::')) continue;

            // If line already contains $ or protected placeholders, keep original indentation
            if (line.includes('$') || line.includes('`') || /@@JARVIS_(?:AUTOWRAP_CODE|INLINE_MATH|MATH_BLOCK|CODE_BLOCK)_/.test(line)) {
                continue;
            }

            const hasMathCommand = /\\(?:int|iint|iiint|oint|sum|prod|frac|dfrac|tfrac|sqrt|boxed|sec|csc|cot|sin|cos|tan|lim|partial|nabla|log|ln|exp|pmatrix|bmatrix|vmatrix|aligned|cases)\b/.test(line);
            const hasMathRel = /[=≈≠≤≥<>]|\\(?:Longrightarrow|Rightarrow|rightarrow|to|iff|approx|equiv)\b/.test(line);

            const isProseStart = /^(?:Let|If|Since|Where|Because|Recall|Notice|Note|Here|Then|Thus|Hence|Therefore|Substituting|Substitute|We|You|The|This|Express|Find|Compute|Calculate|Determine|Simplify|Consider|Now|Set|Given|With|Check|Assume|Define|Step\s*\d+)\b/i.test(line);

            // Count English prose words of 3+ letters outside of LaTeX commands and standard math functions
            const proseWords = line.replace(/\\(?:[a-zA-Z]+)/g, '').match(/\b[a-zA-Z]{3,}\b/g) || [];
            const mathWordSet = new Set(['sin', 'cos', 'tan', 'sec', 'csc', 'cot', 'log', 'ln', 'lim', 'exp', 'det', 'max', 'min', 'and', 'for', 'mod']);
            const nonMathWords = proseWords.filter(w => !mathWordSet.has(w.toLowerCase()));
            const hasProseWords = nonMathWords.length >= 2;

            const isDisplayMathCandidate = !isProseStart && !hasProseWords && (hasMathCommand && hasMathRel || /^\\(?:int|sum|frac|sqrt|lim|boxed)\b/.test(line));

            // 1. Pure standalone equation line without $$ delimiters
            if (isDisplayMathCandidate) {
                lines[l] = `$$\n${line}\n$$`;
            } else {
                // 2. Inline math inside introductory clause
                const introRegex = /^(Let|Where|Since|If|When|So|Thus|Hence|Because|Recall\s+that|Notice\s+that|Using(?:\s+the\s+identity)?|Given|We\s+have|With|Set|Substituting|Substitute)\s+([^,.:;\n]+(?:=|\\(?:Longrightarrow|Rightarrow|to|in))[^\n,.:;]*)/i;
                if (introRegex.test(line)) {
                    line = line.replace(introRegex, (_, intro, mathClause) => {
                        if (mathClause.includes('$')) return `${intro} ${mathClause}`;
                        return `${intro} $${mathClause.trim()}$`;
                    });
                }
                // 3. Wrap any bare un-delimited \frac{...}{...} or \boxed{...} in prose lines into inline math
                if (!line.includes('$')) {
                    line = line.replace(/\\frac\{[^{}]+\}\{[^{}]+\}/g, m => `$${m}$`);
                    line = line.replace(/\\boxed\{[^{}]+\}/g, m => `$${m}$`);
                }
                if (line !== rawLine.trim()) { const indent = rawLine.match(/^[ \t]*/)?.[0] || ''; lines[l] = indent + line; }
            }
        }
        parts[p] = lines.join('\n');
    }

    const rejoined = parts.filter((seg, idx) => {
        if (seg === undefined) return false;
        // Skip the capture-group emission from split() for \begin{env}...\end{env}
        if (idx > 0 && /^\\begin\s*\{/.test(parts[idx - 1] || '') && /^[a-zA-Z*]+$/.test(seg) && parts[idx - 1].replace(/\s+/g, '').includes(`\\begin{${seg}}`)) {
            return false;
        }
        return true;
    }).join('');

    return rejoined.replace(/@@JARVIS_AUTOWRAP_CODE_(\d+)@@/g, (_, idx) => protectedCode[Number(idx)] ?? '');
}

export function renderMarkdown(rawText = '', options = {}) {
    if (typeof rawText !== 'string') return '';
    if (!rawText.trim()) return '';
    rawText = normalizeReplyText(rawText);
    const codeBlocks = [];
    const mathBlocks = [];
    const inline = [];
    const hold = markup => '@@JARVIS_INLINE_MATH_' + (inline.push(markup) - 1) + '@@';
    const escapeReserved = text => text.replace(/@@JARVIS_[A-Z0-9_]+@@/g, marker => hold(escapeHtml(marker)));
    const tokens = scanResponseSyntax(rawText);
    let text = '', offset = 0;
    const block = (marker, prefix, suffix) => !prefix.trim() && !suffix.trim() ? marker : '\n\n' + marker + '\n\n';
    const display = (source, prefix = 'inline', suffix = '') => block('@@JARVIS_MATH_BLOCK_' + (mathBlocks.push(source) - 1) + '@@', prefix, suffix);
    for (const token of tokens) {
        text += escapeReserved(rawText.slice(offset, token.start));
        offset = token.end;
        const original = rawText.slice(token.start, token.end);
        const prefix = rawText.slice(rawText.lastIndexOf('\n', token.start - 1) + 1, token.start);
        const newline = rawText.indexOf('\n', token.end);
        const suffix = rawText.slice(token.end, newline < 0 ? rawText.length : newline);
        if (token.kind === 'code') {
            text += hold('<code class="assistant-md-inline-code">' + escapeHtml(token.body) + '</code>');
        } else if (token.kind === 'fence') {
            const mathFence = /^(?:math|latex|tex|katex)$/i.test(token.lang);
            if (token.complete && mathFence) text += display(token.body, prefix, suffix);
            else if (options.streaming !== true || (original.includes('\n') && !mathFence)) {
                const code = options.streaming === true && !token.complete && !original.endsWith('\n')
                    ? token.body.replace(/(?:^|\n)[ \t]*(?:\x60{1,2}|~{1,2})$/, '') : token.body;
                text += block('@@JARVIS_CODE_BLOCK_' + (codeBlocks.push({
                    lang: token.lang, code, complete: Boolean(token.complete), offset: token.start
                }) - 1) + '@@', prefix, suffix);
            }
        } else if (!token.complete) {
            if (options.streaming !== true || token.end < rawText.length) {
                reportRenderFailure('latex', 'unclosed_delimiter');
                text += hold('<span class="math-source-fallback">' + escapeHtml(original) + '</span>');
            }
        } else if (token.kind === 'display' && !/^\s*(?:\||[-*+•][ \t]|\d+[.)][ \t])/.test(prefix)) {
            text += display(token.body, prefix, suffix);
        } else {
            text += hold('<span class="math-inline">' + formatLatexExpression(token.body, token.kind === 'display') + '</span>');
        }
    }
    text += escapeReserved(rawText.slice(offset));
    // Compatibility for legacy answers containing a complete, bare LaTeX line.
    if (text.includes('\\')) {
        const wrapped = autoWrapBareLatexMath(text);
        if (wrapped !== text) {
            let normalized = '', cursor = 0;
            for (const token of scanResponseSyntax(wrapped)) {
                if (!token.complete || !['math', 'display'].includes(token.kind)) continue;
                normalized += wrapped.slice(cursor, token.start);
                normalized += token.kind === 'display' ? display(token.body) : hold('<span class="math-inline">' + formatLatexExpression(token.body) + '</span>');
                cursor = token.end;
            }
            text = normalized + wrapped.slice(cursor);
        }
    }
    if (options.streaming === true && !rawText.endsWith('\n')) {
        const last = text.lastIndexOf('\n') + 1;
        const tail = text.slice(last);
        const visible = stableInlinePrefix(tail);
        const markerOnly = /^\s*(?:#{1,6}|[-+*•]|\d+[.)]|>|\\|\$\$?)\s*$/.test(visible);
        const unfinishedRow = /^\s*\|/.test(tail) && !markdownTableRow.test(tail);
        text = text.slice(0, last) + (markerOnly || unfinishedRow ? '' : visible);
    }
    text = text.replace(/^[ \t]*\\\][ \t]*$/gm, '').replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();

    // Step 2: Line-by-line block parsing (headers, lists, tables, blockquotes, paragraphs)
    const lines = text.split(/\r?\n/);
    const out = [];
    let i = 0;

    while (i < lines.length) {
        const line = lines[i];
        const trim = line.trim();

        if (trim.startsWith('@@JARVIS_CODE_BLOCK_') && trim.endsWith('@@')) {
            out.push(trim);
            i += 1;
            continue;
        }

        if (trim.startsWith('@@JARVIS_MATH_BLOCK_') && trim.endsWith('@@')) {
            out.push(trim);
            i += 1;
            continue;
        }

        const heading = markdownHeading.exec(line);
        if (heading?.[2].trim()) {
            out.push(renderHeading(heading));
            i++;
            continue;
        }

        if (thematicBreak.test(line)) {
            out.push('<hr class="assistant-md-hr">');
            i++;
            continue;
        }

        if (quoteLine.test(line)) {
            const quoted = [];
            while (i < lines.length && quoteLine.test(lines[i])) quoted.push(lines[i++].replace(quoteLine, ''));
            const paragraphs = quoted.join('\n').split(/\n[ \t]*\n/).map(part =>
                '<p class="assistant-md-p">' + escapeHtml(part).replace(/\n/g, '<br>') + '</p>');
            out.push('<blockquote class="assistant-md-blockquote">' + paragraphs.join('') + '</blockquote>');
            continue;
        }

        const firstItem = markdownListItem.exec(line);
        if (firstItem) {
            const orderedItem = item => /^\d/.test(item[2]);
            const parseList = (initial, depth = 0) => {
                const indent = markdownIndent(initial[1]);
                const ordered = orderedItem(initial);
                const tag = ordered ? 'ol' : 'ul';
                const items = [];
                while (i < lines.length) {
                    const item = markdownListItem.exec(lines[i]);
                    if (!item || markdownIndent(item[1]) !== indent || orderedItem(item) !== ordered) break;
                    i++;
                    const hasSources = (options.sources || options.meta?.sources)?.length;
                    const label = hasSources ? item[3].replace(/^[-*+•][ \t]+/, '').trim() : cleanBulletEndCitations(item[3], true).trim();
                    const itemHeading = markdownHeading.exec(label);
                    let content = itemHeading?.[2].trim() ? renderHeading(itemHeading) : escapeHtml(label);
                    let afterBlank = false;
                    while (i < lines.length) {
                        if (!lines[i].trim()) {
                            while (i < lines.length && !lines[i].trim()) i++;
                            afterBlank = true;
                            continue;
                        }
                        const child = markdownListItem.exec(lines[i]);
                        const leading = /^[ \t]*/.exec(lines[i])[0];
                        if (markdownIndent(leading) <= indent) break;
                        if (child && depth < 12) content += parseList(child, depth + 1);
                        else if (blockMarker.test(lines[i].trim())) content += lines[i++].trim();
                        else {
                            const continuation = escapeHtml(lines[i++].trim());
                            content += afterBlank ? '<p class="assistant-md-p">' + continuation + '</p>' : '<br>' + continuation;
                        }
                        afterBlank = false;
                    }
                    items.push('<li>' + content + '</li>');
                }
                const start = ordered ? Number.parseInt(initial[2], 10) : 1;
                const position = start !== 1 ? ' start="' + start + '"' : '';
                return '<' + tag + ' class="assistant-md-' + (ordered ? 'olist' : 'list') + '"' + position + '>' + items.join('') + '</' + tag + '>';
            };
            out.push(parseList(firstItem));
            continue;
        }

        const isPipeRow = markdownTableRow.test(line);
        const isSeparator = markdownTableSeparator.test(lines[i + 1] || '');
        const waitingForSeparator = i === lines.length - 1 ||
            (i === lines.length - 2 && !rawText.endsWith('\n') && /^[\s|:-]+$/.test(lines[i + 1]));
        if (isPipeRow && !isSeparator && options.streaming === true && waitingForSeparator && !rawText.endsWith('\n\n')) break;
        const inferredTable = isPipeRow && !isSeparator && markdownTableRow.test(lines[i + 1] || '');
        if (isPipeRow && (isSeparator || inferredTable)) {
            const tableRows = [line];
            i += isSeparator ? 2 : 1;
            while (i < lines.length) {
                if (markdownTableRow.test(lines[i] || '')) { tableRows.push(String(lines[i])); i += 1; continue; }
                // Blank lines between rows must not split one table into raw pipes.
                if (!lines[i].trim() && markdownTableRow.test(lines[i + 1] || '')) { i += 1; continue; }
                break;
            }
            // Permit only attribute-free line breaks. Code spans are already protected by tokens.
            const cellMarkup = cell => cell.split(/<br\s*\/?\s*>|&lt;br\s*\/?\s*&gt;/gi).map(escapeHtml).join('<br>');
            const cells = row => row.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(c => cellMarkup(c.trim().replace(/\\\|/g, '|')));
            const rawHeader = cells(tableRows[0]);
            const rawBody = tableRows.slice(1).map(cells);
            const width = Math.max(rawHeader.length, ...rawBody.map(r => r.length), 1);
            const fit = row => row.length > width ? [...row.slice(0, width - 1), row.slice(width - 1).join(' ')] : [...row, ...Array(width - row.length).fill('')];
            const header = fit(rawHeader);
            const body = rawBody.map(fit);
            out.push(
                `<div class="assistant-md-table-wrap">
                    <div class="assistant-table-toolbar">
                        <span class="assistant-table-badge">Data Table</span>
                        <div class="assistant-table-actions">
                            <div class="table-pencil-dropdown-wrapper">
                                <button type="button" class="table-pencil-trigger-btn" data-assistant-action="table-menu" ${assistantAction("table-menu")} title="Table options (Copy, Download)" aria-label="Table options">
                                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                        <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"></path>
                                        <path d="m15 5 4 4"></path>
                                    </svg>
                                </button>
                                <div class="table-pencil-menu hidden">
                                    <button type="button" class="table-pencil-menu-item" data-assistant-action="table-copy" ${assistantAction("table-copy")} title="Copy table for Excel or Sheets">
                                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
                                        <span>Copy</span>
                                    </button>
                                    <button type="button" class="table-pencil-menu-item" data-assistant-action="table-download" ${assistantAction("table-download")} title="Download as CSV (Excel compatible)">
                                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
                                        <span>Download</span>
                                    </button>
                                </div>
                            </div>
                        </div>
                    </div>
                    <div class="assistant-table-scroll-container" tabindex="0" role="region" aria-label="Scrollable table">
                        <table class="assistant-md-table"><thead><tr>${header.map(h => `<th scope="col">${h}</th>`).join('')}</tr></thead><tbody>${body.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>
                    </div>
                </div>`
            );
            continue;
        }

        if (trim) {
            const para = [line];
            i++;
            while (i < lines.length && lines[i].trim() &&
                !markdownListItem.test(lines[i]) && !quoteLine.test(lines[i]) &&
                !markdownHeading.test(lines[i]) && !thematicBreak.test(lines[i]) &&
                !blockMarker.test(lines[i].trim()) &&
                !(markdownTableRow.test(lines[i]) && (markdownTableSeparator.test(lines[i + 1] || '') || markdownTableRow.test(lines[i + 1] || '')))) {
                para.push(lines[i++]);
            }
            let pContent = escapeHtml(para.join('\n')).replace(/\n/g, '<br>');
            pContent = pContent.replace(/(^|<br>)(?:<strong>)?(Step\s*\d+[\s:.-][^<]*?)(?:<\/strong>)?(?=<br>|$)/gim, '$1<span class="math-step-label">$2</span>');
            out.push(`<p class="assistant-md-p">${pContent}</p>`);
            continue;
        }

        // Empty Markdown lines separate blocks; their margins provide the spacing.
        i += 1;
    }

    let html = out.join('\n');

    const sources = Array.isArray(options?.sources) ? options.sources : (Array.isArray(options?.meta?.sources) ? options.meta.sources : []);

    const formatInlineEmphasis = (inputHtml) => {
        const chunks = String(inputHtml || '').split(/(<\/?(?:p|div|li|ul|ol|blockquote|h[1-6]|table|thead|tbody|tr|th|td|br)\b[^>]*>)/gi);
        for (let idx = 0; idx < chunks.length; idx += 2) {
            let chunk = chunks[idx];
            if (!chunk || (!chunk.includes('*') && !chunk.includes('_') && !chunk.includes('~'))) continue;

            const savedCode = [];
            chunk = chunk.replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, (m) => `@@JARVIS_EMPH_CODE_${savedCode.push(m) - 1}@@`);

            // Bold + Italic (*** or ___) scoped to a single block/line segment with flanking boundaries
            chunk = chunk.replace(/(?<=^|[\s(>[{"'/,;-])\*\*\*(\S[^\n]*?\S|\S)\*\*\*(?=$|[\s.,;:!?)\]}>"'/,-]|<)/g, '<strong><em>$1</em></strong>');
            chunk = chunk.replace(/(?<=^|[\s(>[{"'/,;-])___(\S[^\n]*?\S|\S)___(?=$|[\s.,;:!?)\]}>"'/,-]|<)/g, '<strong><em>$1</em></strong>');

            // Bold (** or __) scoped strictly within a single block/line using flanking rules
            // so stray closing tokens after a word cannot open bold across subsequent words.
            chunk = chunk.replace(/(?<=^|[\s(>[{"'/,;-])\*\*(\S(?:[^*\n]|(?<!\*)\*(?!\*))*?\S|\S)\*\*(?=$|[\s.,;:!?)\]}>"'/,-]|<)/g, '<strong>$1</strong>');
            chunk = chunk.replace(/(?<=^|[\s(>[{"'/,;-])__(\S(?:[^_\n]|(?<!_)_(?!_))*?\S|\S)__(?=$|[\s.,;:!?)\]}>"'/,-]|<)/g, '<strong>$1</strong>');

            // Strikethrough (~~)
            chunk = chunk.replace(/~~([^~\n]+?)~~/g, '<del>$1</del>');

            // Italics (*italic* and _italic_)
            chunk = chunk.replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, '<em>$1</em>');
            chunk = chunk.replace(/(?<![\w\\])_(?![\s_])([^\n_]+?)(?<![\s_])_(?![\w])/g, '<em>$1</em>');

            // Strip dangling/unpaired ** tokens while keeping code exponents like x**2
            chunk = chunk.replace(/\*\*(?=[^\w]|$)|(?<=^|[^\w])\*\*/g, '');

            if (savedCode.length) {
                chunk = chunk.replace(/@@JARVIS_EMPH_CODE_(\d+)@@/g, (_, ci) => savedCode[Number(ci)] ?? '');
            }
            chunks[idx] = chunk;
        }
        return chunks.join('');
    };

    html = formatInlineEmphasis(html);
    const citationBadge = (id, embeddedUrl = '') => {
        const source = findSourceById(sources, id);
        if (source) return renderSourceLogoBadge(source, id);
        // An embedded URL is the author's own link only when no source
        // list exists to bind the id; with a list, unknown stays plain.
        if (embeddedUrl && !sources.length) {
            return `<a href="${embeddedUrl}" target="_blank" rel="noopener noreferrer" class="citation-badge" title="Source [${id}]"><sup>[${id}]</sup></a>`;
        }
        if (options.streaming && !sources.length) {
            // Sources may still be in flight while streaming.
            return `<span class="citation-source-logo citation-pending" data-source-id="${id}"><sup>[${id}]</sup></span>`;
        }
        return renderUnknownCitation(id);
    };
    html = html.replace(/\[\^(\d+)\]\((https?:\/\/[^)]+)\)/g, (match, id, url) => citationBadge(id, url));
    html = html.replace(/\[\^(\d+)\]/g, (match, id) => citationBadge(id));
    html = html.replace(/\[\[(\d+)\]\]\((https?:\/\/[^)]+)\)/g, (match, id, url) => citationBadge(id, url));
    html = html.replace(/\[(\d+)\]\((https?:\/\/[^)]+)\)/g, (match, id, url) => citationBadge(id, url));
    html = html.replace(/(?<![[\w`]|<sup>)(?:\[|【)((?:f?\d+)(?:\s*,\s*f?\d+)*)(?:\]|】)(?![\](]|<\/sup>)/g, (match, idsStr) => {
        const ids = [...new Set(idsStr.split(',').map(s => s.trim()).filter(Boolean))];
        return ids.map(id => citationBadge(id)).join('');
    });
    html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, (match, linkText, url) => {
        const trimmedText = String(linkText || '').trim();
        const citeMatch = trimmedText.match(/^\[?(?:f?\d+)\]?$/);
        if (citeMatch) {
            const id = trimmedText.replace(/[[\]f#]/gi, '');
            return citationBadge(id, url);
        }
        const player = options.streaming ? '' : renderVideoPreviewButton(url);
        return `<a href="${url}" target="_blank" rel="noopener noreferrer" class="assistant-link">${linkText}</a>${player}`;
    });

    // Step 3: Re-inject display math blocks with clean notebook styling (NO code container / copy buttons)
    html = html.replace(/@@JARVIS_MATH_BLOCK_(\d+)@@/g, (_, idx) => {
        const mathCode = mathBlocks[Number(idx)];
        if (!mathCode) return '';
        return `<div class="math-display-block"><span class="math-display-inner">${formatLatexExpression(mathCode, true)}</span></div>`;
    });
    html = html.replace(/(?:<br\s*\/?>\s*)+(<div class="math-display-block">)/g, '$1');
    html = html.replace(/(<\/div>)\s*(?:<br\s*\/?>\s*)+/g, '$1');

    // Step 4: Re-inject code blocks with syntax highlighting & action buttons
    html = html.replace(/@@JARVIS_CODE_BLOCK_(\d+)@@/g, (_, idx) => {
        const block = codeBlocks[Number(idx)];
        if (!block) return '';
        const key = (options.sourceOffset || 0) + block.offset;
        const blockId = options?.messageId ? `${options.messageId}_code_${key}` : `code_block_${key}`;
        if (typeof window !== 'undefined') {
            window._jarvisCodeBlocks = window._jarvisCodeBlocks || {};
            window._jarvisCodeBlocks[blockId] = {
                lang: block.lang || 'code',
                code: block.code || ''
            };
        }
        const isVisualBlock = /^(visual|animation|illustration)$/i.test(block.lang || '');
        if (isVisualBlock) {
            const trimmedVisual = String(block.code || '').trim();
            if (!trimmedVisual || /^JSON\s+block\b/i.test(trimmedVisual)) return '';
            if (options?.streaming === true) {
                return /^\s*\{/.test(trimmedVisual)
                    ? '<div class="assistant-md-p text-xs text-neutral-400">Preparing interactive visual...</div>'
                    : '';
            }
            const visualHtml = renderInteractiveVisualMarkup(block.code, blockId);
            return visualHtml || '';
        }
        const isMermaidBlock = /^mermaid$/i.test(block.lang || '');
        if (isMermaidBlock) {
            const trimmedMermaid = String(block.code || '').trim();
            if (!trimmedMermaid) return '';
            if (options?.streaming === true && block.complete !== true) {
                return '<div class="assistant-md-p text-xs text-neutral-400">Preparing Mermaid diagram...</div>';
            }
            const mermaidHtml = renderMermaidDiagramMarkup(block.code, blockId);
            if (mermaidHtml) return mermaidHtml;
        }
        const langLabel = block.lang ? escapeHtml(block.lang.toUpperCase()) : 'CODE';
        const isPython = /^(python|py|python3)$/i.test(block.lang || '');
        const isHtml = /^(html|htm)$/i.test(block.lang || '');
        const isJs = /^(javascript|js|typescript|ts)$/i.test(block.lang || '');

        let runBtnHtml = '';
        if (isPython) {
            runBtnHtml = `<button type="button" class="code-header-btn code-run-btn" data-assistant-action="code-run-python" data-block-id="${blockId}" ${assistantAction("code-run-python", blockId)} title="Run code in Python WebAssembly (Pyodide)">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
                <span>Run</span>
            </button>`;
        } else if (isJs) {
            runBtnHtml = `<button type="button" class="code-header-btn code-run-btn" data-assistant-action="code-run-js" data-block-id="${blockId}" ${assistantAction("code-run-js", blockId)} title="Run JavaScript in client sandbox">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
                <span>Run</span>
            </button>`;
        }

        const lineCount = String(block.code || '').split('\n').length;
        const isCollapsible = lineCount > 28;
        const startCollapsed = isCollapsible && options?.streaming !== true;

        const wrapBtnHtml = `<button type="button" class="code-header-btn code-wrap-btn" data-assistant-action="code-wrap" data-block-id="${blockId}" ${assistantAction("code-wrap", blockId)} title="Toggle word wrap" aria-pressed="false">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><line x1="3" y1="6" x2="21" y2="6"></line><path d="M3 12h15a3 3 0 1 1 0 6h-4"></path><polyline points="16 16 14 18 16 20"></polyline><line x1="3" y1="18" x2="10" y2="18"></line></svg>
            <span>Wrap</span>
        </button>`;

        const collapseBtnHtml = isCollapsible
            ? `<button type="button" class="code-header-btn code-collapse-btn" data-assistant-action="code-collapse" data-block-id="${blockId}" ${assistantAction("code-collapse", blockId)} title="${startCollapsed ? 'Expand full code' : 'Collapse code'}" aria-expanded="${startCollapsed ? 'false' : 'true'}">
                <span>${startCollapsed ? 'Expand' : 'Collapse'}</span>
            </button>`
            : '';

        const copyBtnHtml = `<button type="button" class="code-header-btn" data-assistant-action="code-copy" data-block-id="${blockId}" ${assistantAction("code-copy", blockId)} title="Copy code">
            <span class="code-copy-icon"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg></span>
            <span>Copy</span>
        </button>`;

        const highlighted = highlightCode(block.code, block.lang);

        let previewHtml = '';
        if (isHtml && block.code.trim() && options?.streaming !== true) {
            previewHtml = `
                <div class="assistant-code-preview-wrap" id="preview_wrap_${blockId}">
                    <div class="assistant-code-preview-header">
                        <div class="assistant-code-preview-title">
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="10"></circle><polygon points="10 8 16 12 10 16 10 8"></polygon></svg>
                            <span>Live Interactive Preview</span>
                        </div>
                        <div class="assistant-code-preview-actions">
                            <button type="button" class="code-preview-btn" data-assistant-action="preview-toggle" data-block-id="${blockId}" ${assistantAction("preview-toggle", blockId)} title="Collapse / Expand Preview">Toggle</button>
                            <button type="button" class="code-preview-btn" data-assistant-action="preview-refresh" data-block-id="${blockId}" ${assistantAction("preview-refresh", blockId)} title="Reload Preview">Refresh</button>
                            <button type="button" class="code-preview-btn" data-assistant-action="preview-download" data-block-id="${blockId}" ${assistantAction("preview-download", blockId)} title="Download the HTML file">Download</button>
                        </div>
                    </div>
                    <div class="assistant-code-preview-body" id="preview_body_${blockId}">
                        <div class="assistant-code-preview-placeholder">Use Toggle to open a sandboxed preview.</div>
                    </div>
                </div>`;
        }

        const expandOverlayHtml = isCollapsible
            ? `<div class="code-expand-fade" aria-hidden="${startCollapsed ? 'false' : 'true'}"><button type="button" class="code-expand-overlay-btn" data-assistant-action="code-collapse" data-block-id="${blockId}" ${assistantAction("code-collapse", blockId)}>Show all ${lineCount} lines</button></div>`
            : '';

        return `
            <div class="assistant-md-code-container${startCollapsed ? ' is-collapsed' : ''}" id="container_${blockId}" data-line-count="${lineCount}">
                <div class="assistant-md-code-header">
                    <div class="assistant-md-code-meta">
                        <span class="assistant-md-code-lang">${langLabel}</span>
                        <span class="assistant-md-code-lines">${lineCount} ${lineCount === 1 ? 'line' : 'lines'}</span>
                    </div>
                    <div class="assistant-md-code-actions">
                        ${runBtnHtml}
                        ${wrapBtnHtml}
                        ${collapseBtnHtml}
                        ${copyBtnHtml}
                    </div>
                </div>
                <div class="assistant-md-code-body">
                    <pre class="assistant-md-code-block"><code class="lang-${escapeHtml(block.lang || 'text')}">${highlighted}</code></pre>
                    ${expandOverlayHtml}
                </div>
                ${previewHtml}
                <div class="assistant-code-output" id="output_${blockId}" style="display:none;"></div>
            </div>
        `;
    });

    return html.replace(/@@JARVIS_INLINE_MATH_(\d+)@@/g, (_, idx) => inline[Number(idx)] || '');
}

export function toggleTablePencilMenu(triggerOrItem, forceState) {
    const wrap = triggerOrItem?.closest?.('.table-pencil-dropdown-wrapper');
    const menu = wrap?.querySelector?.('.table-pencil-menu');
    if (!menu) return;
    const shouldOpen = typeof forceState === 'boolean' ? forceState : menu.classList.contains('hidden');
    if (typeof document !== 'undefined') {
        document.querySelectorAll('.table-pencil-menu:not(.hidden)').forEach(m => {
            if (m !== menu) m.classList.add('hidden');
        });
    }
    if (shouldOpen) {
        menu.classList.remove('hidden');
    } else {
        menu.classList.add('hidden');
    }
}

if (typeof window !== 'undefined') {
    window.toggleTablePencilMenu = toggleTablePencilMenu;
    if (typeof document !== 'undefined' && !window.__jarvisTablePencilListenerAdded) {
        window.__jarvisTablePencilListenerAdded = true;
        document.addEventListener('click', (e) => {
            if (!e.target.closest('.table-pencil-dropdown-wrapper')) {
                document.querySelectorAll('.table-pencil-menu:not(.hidden)').forEach(m => m.classList.add('hidden'));
            }
        });
    }
}
