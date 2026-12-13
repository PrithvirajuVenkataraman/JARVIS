// Bounded parsers for local music files. No network, decompression or external entities.
const MAX_BYTES = 5 * 1024 * 1024;
const pitchOffsets = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const ascii = (bytes, start, n) => String.fromCharCode(...bytes.subarray(start, start + n));

function boundedView(input) {
    if (input.byteLength > MAX_BYTES) throw new Error('Choose a file under 5 MB.');
    return new DataView(input);
}

export function analyzeMidi(input) {
    const view = boundedView(input);
    const bytes = new Uint8Array(input);
    if (bytes.length < 14 || ascii(bytes, 0, 4) !== 'MThd' || view.getUint32(4) !== 6) throw new Error('Invalid Standard MIDI header.');
    const format = view.getUint16(8);
    const trackCount = view.getUint16(10);
    const division = view.getUint16(12);
    if (![0, 1].includes(format) || !trackCount || trackCount > 32 || !division || division & 0x8000) throw new Error('Use a format 0 or 1 MIDI file with tick timing and up to 32 tracks.');
    let cursor = 14;
    let end = cursor;
    let eventCount = 0;
    let durationTicks = 0;
    const notes = [];
    const tempos = [];
    const meters = [];
    const byte = () => {
        if (cursor >= end) throw new Error('Truncated MIDI event.');
        return bytes[cursor++];
    };
    function variable() {
        let value = 0;
        for (let index = 0; index < 4; index++) {
            const next = byte();
            value = (value << 7) | (next & 127);
            if ((next & 128) === 0) return value;
        }
        throw new Error('Invalid MIDI variable length.');
    }
    for (let track = 0; track < trackCount; track++) {
        if (cursor + 8 > bytes.length || ascii(bytes, cursor, 4) !== 'MTrk') throw new Error('Invalid MIDI track.');
        end = cursor + 8 + view.getUint32(cursor + 4);
        cursor += 8;
        if (end > bytes.length) throw new Error('Truncated MIDI track.');
        let running = 0;
        let tick = 0;
        while (cursor < end) {
            if (++eventCount > 50000) throw new Error('MIDI file has more than 50,000 events.');
            tick += variable();
            let status = byte();
            if (status < 128) {
                if (!running) throw new Error('Invalid MIDI running status.');
                cursor--;
                status = running;
            }
            if (status === 0xff || status === 0xf0 || status === 0xf7) {
                running = 0;
                const type = status === 0xff ? byte() : 0;
                const length = variable();
                if (cursor + length > end) throw new Error('Truncated MIDI event data.');
                if (type === 0x51 && length === 3 && tempos.length < 256) {
                    const microseconds = (bytes[cursor] << 16) | (bytes[cursor + 1] << 8) | bytes[cursor + 2];
                    if (microseconds) tempos.push({ tick, microseconds });
                }
                if (type === 0x58 && length === 4 && bytes[cursor + 1] <= 7 && meters.length < 64) meters.push({ tick, beats: bytes[cursor], unit: 2 ** bytes[cursor + 1] });
                cursor += length;
                if (type === 0x2f) { cursor = end; break; }
            } else {
                if (status >= 0xf0) throw new Error('Unsupported MIDI event.');
                running = status;
                const kind = status & 0xf0;
                const a = byte();
                const b = [0xc0, 0xd0].includes(kind) ? 0 : byte();
                if (a >= 128 || b >= 128) throw new Error('Invalid MIDI channel data.');
                if (kind === 0x90 && b && notes.length < 512) notes.push({ midi: a, tick, track });
            }
        }
        durationTicks = Math.max(durationTicks, tick);
    }
    notes.sort((a, b) => a.tick - b.tick);
    tempos.sort((a, b) => a.tick - b.tick);
    let microseconds = 500000;
    let tick = 0;
    let seconds = 0;
    for (const change of tempos) {
        seconds += (change.tick - tick) * microseconds / division / 1e6;
        tick = change.tick;
        microseconds = change.microseconds;
    }
    seconds += (durationTicks - tick) * microseconds / division / 1e6;
    return { format: 'MIDI', tracks: trackCount, notes, seconds, bpm: 60000000 / (tempos[0]?.tick === 0 ? tempos[0].microseconds : 500000), meter: meters.sort((a, b) => a.tick - b.tick)[0] || null };
}

export function analyzeMusicXml(input) {
    boundedView(input);
    const text = new TextDecoder().decode(input);
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error('MusicXML must omit DTD and entity declarations.');
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.querySelector('parsererror') || doc.documentElement.localName !== 'score-partwise') throw new Error('Use an uncompressed score-partwise MusicXML file.');
    const notes = [];
    const parts = doc.querySelectorAll('score-partwise > part');
    if (!parts.length || parts.length > 32) throw new Error('MusicXML must have 1 to 32 parts.');
    for (const note of parts[0].querySelectorAll('measure > note')) {
        if (notes.length >= 512) break;
        const pitch = note.querySelector('pitch');
        if (!pitch) continue;
        const step = pitch.querySelector('step')?.textContent;
        const octave = Number(pitch.querySelector('octave')?.textContent);
        const alter = Number(pitch.querySelector('alter')?.textContent || 0);
        const midi = (octave + 1) * 12 + pitchOffsets[step] + alter;
        if (Number.isInteger(midi) && midi >= 0 && midi <= 127) notes.push({ midi, step, octave, alter });
    }
    const bpm = Number(doc.querySelector('sound[tempo]')?.getAttribute('tempo'));
    const meter = doc.querySelector('attributes > time');
    return { format: 'MusicXML', tracks: parts.length, notes, bpm: bpm > 0 && bpm <= 400 ? bpm : null, meter: meter ? { beats: meter.querySelector('beats')?.textContent, unit: meter.querySelector('beat-type')?.textContent } : null };
}

export function analyzePcmWave(input) {
    const view = boundedView(input);
    const bytes = new Uint8Array(input);
    if (bytes.length < 44 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WAVE') throw new Error('Use a WAV file with 16-bit PCM audio.');
    let channels = 0;
    let sampleRate = 0;
    let dataStart = 0;
    let dataSize = 0;
    for (let offset = 12; offset + 8 <= bytes.length;) {
        const id = ascii(bytes, offset, 4);
        const size = view.getUint32(offset + 4, true);
        const start = offset + 8;
        if (start + size > bytes.length) throw new Error('Truncated WAV chunk.');
        if (id === 'fmt ' && size >= 16) {
            channels = view.getUint16(start + 2, true);
            sampleRate = view.getUint32(start + 4, true);
            if (view.getUint16(start, true) !== 1 || view.getUint16(start + 14, true) !== 16 || ![1, 2].includes(channels) || sampleRate < 8000 || sampleRate > 96000) throw new Error('Use mono or stereo 16-bit PCM WAV between 8 and 96 kHz.');
        }
        if (id === 'data') { dataStart = start; dataSize = size; }
        offset = start + size + (size % 2);
    }
    if (!sampleRate || !dataStart || !dataSize) throw new Error('No usable WAV sample data.');
    const length = Math.floor(dataSize / (channels * 2));
    const readSample = frame => view.getInt16(dataStart + frame * channels * 2, true) / 32768;
    const waveform = Array(96).fill(0);
    for (let frame = 0; frame < length; frame += Math.max(1, Math.floor(length / 48000))) {
        const bin = Math.min(95, Math.floor(frame * 96 / length));
        waveform[bin] = Math.max(waveform[bin], Math.abs(readSample(frame)));
    }
    const stride = Math.max(1, Math.floor(sampleRate / 8000));
    const rate = sampleRate / stride;
    const count = Math.min(2048, Math.floor(length / stride));
    const samples = Array.from({ length: count }, (_, i) => readSample(i * stride));
    const energy = samples.reduce((sum, x) => sum + x * x, 0);
    let pitchHz = null;
    if (count >= 512 && energy / count > 0.0001) {
        const correlation = [];
        const minLag = Math.floor(rate / 1200);
        const maxLag = Math.min(Math.ceil(rate / 50), count / 3);
        for (let lag = minLag; lag <= maxLag; lag++) {
            let xy = 0; let xx = 0; let yy = 0;
            for (let i = lag; i < count; i++) { xy += samples[i] * samples[i - lag]; xx += samples[i] ** 2; yy += samples[i - lag] ** 2; }
            correlation[lag] = xy / Math.sqrt(xx * yy || 1);
        }
        for (let lag = minLag + 1; lag < maxLag; lag++) {
            if (correlation[lag] > 0.86 && correlation[lag] > correlation[lag - 1] && correlation[lag] >= correlation[lag + 1]) {
                pitchHz = Math.round(rate / lag * 10) / 10;
                break;
            }
        }
    }
    return { format: 'PCM WAV', seconds: length / sampleRate, waveform, pitchHz };
}
