import { scanResponseSyntax } from './math-renderer.js';

export const markdownHeading = /^ {0,3}(#{1,6})[ \t]+(.*)$/;
export const markdownListItem = /^([ \t]*)([-*+•]|\d{1,9}[.)])[ \t]+(.*)$/;
export const markdownTableRow = /^[ \t]*\|.+\|[ \t\r]*$/;
export const markdownTableSeparator = /^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t\r]*$/;
export const markdownIndent = whitespace => whitespace.replace(/\t/g, '    ').length;

// Keep a list open across blanks until its next item or continuation is known.
// Fences and display math own their internal newlines.
export function settledParagraphEnd(text) {
    const tokens = scanResponseSyntax(text).filter(token => ['fence', 'display'].includes(token.kind));
    let safeEnd = 0, index = 0, listIndent = null;
    for (const line of text.matchAll(/[^\n]*\n/g)) {
        const start = line.index;
        const end = start + line[0].length;
        while (index < tokens.length && tokens[index].end <= start) index++;
        const token = tokens[index];
        if (token?.start < end) {
            const prefix = token.start >= start ? text.slice(start, token.start) : '';
            const item = markdownListItem.exec(prefix);
            if (item && listIndent === null) listIndent = markdownIndent(item[1]);
            if (!token.complete || token.end >= end || token.start < start || !prefix.trim()) {
                if (token.complete && listIndent === null && token.end < end && !text.slice(token.end, end).trim()) safeEnd = end;
                continue;
            }
        }
        const value = line[0].replace(/\r?\n$/, '');
        if (!value.trim()) {
            if (listIndent === null) safeEnd = end;
            continue;
        }
        const item = markdownListItem.exec(value);
        const indent = markdownIndent(/^[ \t]*/.exec(value)[0]);
        if (listIndent !== null && !item && indent <= listIndent) {
            safeEnd = start;
            listIndent = null;
        }
        if (item && listIndent === null) listIndent = indent;
        if (listIndent === null && markdownHeading.test(value)) safeEnd = end;
    }
    return safeEnd;
}

export function createResponseStream() {
    let committed = 0, previous = '';
    return {
        update(text, render) {
            const reset = !text.startsWith(previous);
            if (reset) committed = 0;
            const remaining = text.slice(committed);
            const end = settledParagraphEnd(remaining);
            const stable = remaining.slice(0, end);
            const stableHtml = stable ? render(stable, committed) : '';
            committed += end;
            previous = text;
            return { reset, stable: stableHtml, active: render(remaining.slice(end), committed) };
        }
    };
}
