import { scanResponseSyntax } from './math-renderer.js';

// Blank lines end blocks in the Markdown renderer. A separator inside an open
// fence or display expression is content, so keep that block in the active buffer.
export function settledParagraphEnd(text) {
    const tokens = scanResponseSyntax(text);
    let start = 0, safeEnd = 0, index = 0;
    for (const separator of text.matchAll(/\r?\n[ \t]*\r?\n/g)) {
        const end = separator.index + separator[0].length;
        while (index < tokens.length && tokens[index].end <= separator.index) index++;
        const token = tokens[index];
        if (token && token.start < end && (!token.complete || token.end > separator.index)) break;
        const paragraph = text.slice(start, separator.index);
        if (!paragraph.trim()) continue;
        safeEnd = end;
        start = end;
    }
    return safeEnd;
}

export function createResponseStream() {
    let committed = '', previous = '';
    return {
        update(text, render) {
            const reset = !text.startsWith(previous);
            if (reset) committed = '';
            const remaining = text.slice(committed.length);
            const end = settledParagraphEnd(remaining);
            const stable = remaining.slice(0, end);
            committed += stable;
            previous = text;
            return { reset, stable: stable ? render(stable) : '', active: render(remaining.slice(end)) };
        }
    };
}
