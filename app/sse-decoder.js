// Decode framing only. The optional space after a field's colon belongs to
// SSE; the remaining field value belongs to the sender.
export function createSseDecoder(onEvent) {
    const decoder = new TextDecoder();
    const maxEventChars = 1048576;
    let buffer = '', event = '', data = [], dataChars = 0;
    const dispatch = () => {
        if (data.length) onEvent({ event: event || 'message', data: data.join('\n') });
        event = ''; data = []; dataChars = 0;
    };
    const line = value => {
        if (!value) { dispatch(); return; }
        const colon = value.indexOf(':');
        const name = colon < 0 ? value : value.slice(0, colon);
        const field = colon < 0 ? '' : value.slice(colon + 1).replace(/^ /, '');
        if (name === 'event') event = field;
        if (name === 'data') {
            dataChars += field.length + 1;
            if (dataChars > maxEventChars) throw new Error('SSE event exceeds the supported size.');
            data.push(field);
        }
    };
    function read(text, ending = false) {
        buffer += text;
        let offset = 0;
        for (const separator of buffer.matchAll(/\r\n|\r|\n/g)) {
            if (!ending && separator[0] === '\r' && separator.index === buffer.length - 1) break;
            line(buffer.slice(offset, separator.index));
            offset = separator.index + separator[0].length;
        }
        buffer = buffer.slice(offset);
        if (buffer.length > maxEventChars) throw new Error('SSE line exceeds the supported size.');
        if (ending) {
            if (buffer) line(buffer);
            buffer = '';
            dispatch();
        }
    }
    return {
        push: bytes => read(decoder.decode(bytes, { stream: true })),
        finish: () => read(decoder.decode(), true)
    };
}
