// Deterministic Western equal-temperament and Carnatic 72-Melakarta/Suladi-Tala computation.
// No external network calls, audio downloads, or arbitrary code execution.
const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const MODES = {
    major: [0, 2, 4, 5, 7, 9, 11],
    ionian: [0, 2, 4, 5, 7, 9, 11],
    minor: [0, 2, 3, 5, 7, 8, 10],
    aeolian: [0, 2, 3, 5, 7, 8, 10],
    dorian: [0, 2, 3, 5, 7, 9, 10],
    phrygian: [0, 1, 3, 5, 7, 8, 10],
    lydian: [0, 2, 4, 6, 7, 9, 11],
    mixolydian: [0, 2, 4, 5, 7, 9, 10],
    locrian: [0, 1, 3, 5, 6, 8, 10],
    'harmonic minor': [0, 2, 3, 5, 7, 8, 11],
    'melodic minor': [0, 2, 3, 5, 7, 9, 11],
    'major pentatonic': [0, 2, 4, 7, 9],
    'minor pentatonic': [0, 3, 5, 7, 10],
    blues: [0, 3, 5, 6, 7, 10],
    'whole tone': [0, 2, 4, 6, 8, 10],
    chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
};
const CHORDS = {
    major: [0, 4, 7],
    minor: [0, 3, 7],
    diminished: [0, 3, 6],
    augmented: [0, 4, 8],
    maj7: [0, 4, 7, 11],
    min7: [0, 3, 7, 10],
    '7': [0, 4, 7, 10],
    dim7: [0, 3, 6, 9],
    m7b5: [0, 3, 6, 10],
    sus2: [0, 2, 7],
    sus4: [0, 5, 7],
    '6': [0, 4, 7, 9],
    m6: [0, 3, 7, 9],
    add9: [0, 2, 4, 7],
    maj9: [0, 2, 4, 7, 11],
    min9: [0, 2, 3, 7, 10],
    '5': [0, 7]
};
const INTERVAL_NAMES = [
    'unison', 'minor second', 'major second', 'minor third', 'major third',
    'perfect fourth', 'tritone', 'perfect fifth', 'minor sixth', 'major sixth',
    'minor seventh', 'major seventh', 'octave'
];

const JATIS = { tisra: 3, chatusra: 4, khanda: 5, misra: 7, sankeerna: 9 };
const SULADI_PATTERNS = {
    dhruva: j => [j, 2, j, j],
    matya: j => [j, 2, j],
    rupaka: j => [2, j],
    jhampa: j => [j, 1, 2],
    triputa: j => [j, 2, 2],
    ata: j => [j, j, 2, 2],
    eka: j => [j]
};

// First 12 Chakras and core representative Melakarta ragas (1..72 derived mathematically).
const CHAKRA_NAMES = ['Indu', 'Netra', 'Agni', 'Veda', 'Bana', 'Rutu', 'Rishi', 'Vasu', 'Brahma', 'Disi', 'Rudra', 'Aditya'];
// 6 upper-or-lower combinations of R/G and D/N within each 6-raga block:
const RI_GA_COMBOS = [
    ['R1', 'G1', 1, 2], ['R1', 'G2', 1, 3], ['R1', 'G3', 1, 4],
    ['R2', 'G2', 2, 3], ['R2', 'G3', 2, 4], ['R3', 'G3', 3, 4]
];
const DA_NI_COMBOS = [
    ['D1', 'N1', 8, 9], ['D1', 'N2', 8, 10], ['D1', 'N3', 8, 11],
    ['D2', 'N2', 9, 10], ['D2', 'N3', 9, 11], ['D3', 'N3', 10, 11]
];
const NAMED_MELAKARTAS = {
    kanakangi: 1, ratnangi: 2, mayamalavagowla: 15, chakravakam: 16, suryakantam: 17,
    natabhairavi: 20, keeravani: 21, kharaharapriya: 22, gowrimanohari: 23, charukesi: 26,
    sarasangi: 27, harikambhoji: 28, shankarabharanam: 29, dheerashankarabharanam: 29,
    naganandini: 30, hanumatodi: 8, todi: 8, kamavardhani: 51, pantuvarali: 51,
    ramapriya: 52, shanmukhapriya: 56, simhendramadhyamam: 57, hemavati: 58,
    dharmavati: 59, latangi: 63, vachaspati: 64, kalyani: 65, mechakalyani: 65, rasikapriya: 72
};

const mod = n => ((n % 12) + 12) % 12;

function pitchClass(note = 'C') {
    const match = String(note).replace(/♯/g, '#').replace(/♭/g, 'b').trim().match(/^([A-Ga-g])([#b]?)$/);
    if (!match) throw new Error('Use a pitch class such as C, F#, or Bb.');
    return mod(NOTES.indexOf(match[1].toUpperCase()) + (match[2] === '#' ? 1 : match[2] === 'b' ? -1 : 0));
}

function integer(value, fallback, min, max) {
    const n = value === undefined ? fallback : Number(value);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`Expected an integer between ${min} and ${max}.`);
    return n;
}

function parseNoteList(raw) {
    const list = Array.isArray(raw) ? raw : String(raw || '').split(/[\s,;|/]+/).filter(Boolean);
    if (list.length < 2 || list.length > 16) throw new Error('Provide 2 to 16 valid pitch classes.');
    return list.map(n => ({ raw: String(n), pc: pitchClass(n) }));
}

function computeMelakarta(args = {}) {
    let num = args.number !== undefined ? integer(args.number, 29, 1, 72) : null;
    const rawRaga = String(args.raga || args.mode || '').toLowerCase().replace(/\s+/g, '').trim();
    if (!num && rawRaga) num = NAMED_MELAKARTAS[rawRaga] || null;
    if (!num) throw new Error('Specify a Melakarta number (1-72) or a core Melakarta name such as Kalyani, Shankarabharanam, Kharaharapriya, Mayamalavagowla, or Hanumatodi.');
    const zeroIdx = num - 1;
    const chakraIdx = Math.floor(zeroIdx / 6);
    const pratiMadhyama = zeroIdx >= 36;
    const rgIdx = (zeroIdx % 36) >= 0 ? Math.floor((zeroIdx % 36) / 6) : 0;
    const dnIdx = zeroIdx % 6;
    const [rLabel, gLabel, rSemi, gSemi] = RI_GA_COMBOS[rgIdx];
    const [dLabel, nLabel, dSemi, nSemi] = DA_NI_COMBOS[dnIdx];
    const mLabel = pratiMadhyama ? 'M2' : 'M1';
    const mSemi = pratiMadhyama ? 6 : 5;
    const swaras = ['S', rLabel, gLabel, mLabel, 'P', dLabel, nLabel, 'S'];
    const tonicPc = args.tonic ? pitchClass(args.tonic) : 0;
    const intervals = [0, rSemi, gSemi, mSemi, 7, dSemi, nSemi];
    return {
        operation: 'melakarta',
        number: num,
        chakra: `${chakraIdx + 1} (${CHAKRA_NAMES[chakraIdx]})`,
        madhyama: pratiMadhyama ? 'Prati Madhyama (M2)' : 'Suddha Madhyama (M1)',
        arohanam: swaras.join(' '),
        avarohanam: [...swaras].reverse().join(' '),
        intervals,
        notesFromTonic: intervals.map(s => NOTES[mod(tonicPc + s)]),
        tonic: NOTES[tonicPc],
        note: 'Derived mathematically from the 72-Melakarta Venkatamakhin system. A scale alone cannot identify janya ragas; characteristic phrases (prayogas) and gamakas are required.'
    };
}

export function computeMusicTheory(args = {}) {
    const operation = String(args.operation || '').trim();
    if (operation === 'frequency') {
        const midi = integer(args.midi, 69, 0, 127);
        return { operation, midi, note: NOTES[midi % 12] + (Math.floor(midi / 12) - 1), frequencyHz: Number((440 * 2 ** ((midi - 69) / 12)).toFixed(4)), tuning: '12-tone equal temperament, A4 = 440 Hz' };
    }
    if (operation === 'tempo') {
        const bpm = Number(args.bpm ?? 120);
        if (!Number.isFinite(bpm) || bpm < 20 || bpm > 400) throw new Error('BPM must be between 20 and 400.');
        const beats = integer(args.beats, 4, 1, 16);
        const quarterMs = Number((60000 / bpm).toFixed(2));
        return {
            operation,
            bpm: Number(bpm.toFixed(2)),
            beatsPerMeasure: beats,
            quarterNoteMs: quarterMs,
            eighthNoteMs: Number((quarterMs / 2).toFixed(2)),
            tripletMs: Number((quarterMs / 3).toFixed(2)),
            sixteenthNoteMs: Number((quarterMs / 4).toFixed(2)),
            measureDurationMs: Number((quarterMs * beats).toFixed(2))
        };
    }
    if (operation === 'tala') {
        const rawMode = String(args.mode || '').toLowerCase().trim();
        const rawJati = String(args.jati || 'chatusra').toLowerCase().trim();
        const jatiLen = JATIS[rawJati] || 4;
        if (!rawMode || /^(?:adi|aadi)$/i.test(rawMode)) {
            const beats = args.beats === undefined ? 8 : integer(args.beats, 8, 1, 32);
            const adi = /^(?:adi|aadi)$/i.test(rawMode);
            return {
                operation,
                tala: adi ? 'Adi Tala' : 'Counted Cycle',
                beats: adi ? 8 : beats,
                counts: Array.from({ length: adi ? 8 : beats }, (_, i) => i + 1),
                groups: adi ? [4, 2, 2] : [beats],
                note: adi
                    ? 'Adi tala is chatusra-jati Triputa tala, with a four-count laghu and two two-count dhrutams. This counts beats without specifying subdivisions.'
                    : 'Generic counted beat cycle.'
            };
        }
        if (rawMode === 'misra chapu' || rawMode === 'misra_chapu') {
            return { operation, tala: 'Misra Chapu', beats: 7, groups: [3, 2, 2], counts: [1, 2, 3, 4, 5, 6, 7], note: 'Asymmetric 7-beat Chapu cycle counted as 3 + 2 + 2.' };
        }
        if (rawMode === 'khanda chapu' || rawMode === 'khanda_chapu') {
            return { operation, tala: 'Khanda Chapu', beats: 5, groups: [2, 1, 2], counts: [1, 2, 3, 4, 5], note: 'Asymmetric 5-beat Chapu cycle counted as 2 + 1 + 2 (or 2 + 3).' };
        }
        const suladi = SULADI_PATTERNS[rawMode];
        if (suladi) {
            const groups = suladi(jatiLen);
            const beats = groups.reduce((a, b) => a + b, 0);
            return {
                operation,
                tala: `${rawJati} jati ${rawMode} tala`,
                beats,
                groups,
                counts: Array.from({ length: beats }, (_, i) => i + 1),
                note: 'Suladi Sapta Tala beat cycle (laghu length determined by jati, dhrutam = 2, anudhrutam = 1).'
            };
        }
        throw new Error('Unsupported tala. Use adi, dhruva, matya, rupaka, jhampa, triputa, ata, eka, misra chapu, or khanda chapu.');
    }
    if (operation === 'melakarta') return computeMelakarta(args);
    if (operation === 'interval') {
        const fromPc = pitchClass(args.from || args.tonic || 'C');
        const toPc = pitchClass(args.to || args.target || 'G');
        const semitones = mod(toPc - fromPc);
        return { operation, from: NOTES[fromPc], to: NOTES[toPc], ascendingSemitones: semitones, intervalName: INTERVAL_NAMES[semitones] };
    }
    if (operation === 'identify_chord') {
        const parsed = parseNoteList(args.notes);
        const unique = [...new Set(parsed.map(n => n.pc))];
        const bassPc = parsed[0].pc;
        const matches = [];
        for (const rootPc of unique) {
            const rel = unique.map(pc => mod(pc - rootPc)).sort((a, b) => a - b);
            for (const [quality, pattern] of Object.entries(CHORDS)) {
                const normPat = [...new Set(pattern.map(mod))].sort((a, b) => a - b);
                if (normPat.length === rel.length && normPat.every((v, i) => v === rel[i])) {
                    const name = `${NOTES[rootPc]} ${quality}`;
                    matches.push({ chord: rootPc === bassPc ? name : `${name}/${NOTES[bassPc]}`, root: NOTES[rootPc], quality, inversion: rootPc !== bassPc });
                }
            }
        }
        return { operation, inputNotes: parsed.map(p => NOTES[p.pc]), matches, note: matches.length ? 'Matched exact pitch-class chord templates in 12-tone equal temperament.' : 'No standard triad/seventh template matched verbatim.' };
    }
    if (operation === 'detect_key') {
        const parsed = parseNoteList(args.notes);
        const pcs = [...new Set(parsed.map(n => n.pc))];
        const candidates = [];
        for (let tonic = 0; tonic < 12; tonic++) {
            for (const modeName of ['major', 'minor']) {
                const scaleSet = new Set(MODES[modeName].map(s => mod(tonic + s)));
                const matched = pcs.filter(p => scaleSet.has(p)).length;
                if (matched === pcs.length) candidates.push({ key: `${NOTES[tonic]} ${modeName}`, tonic: NOTES[tonic], mode: modeName, matchedNotes: matched, totalInputNotes: pcs.length });
            }
        }
        return { operation, inputNotes: pcs.map(p => NOTES[p]), candidates: candidates.slice(0, 6), note: 'Pitch-class diatonic overlap only; tonal center depends on harmonic resolution and phrasing.' };
    }

    const root = pitchClass(args.tonic);
    if (operation === 'swara') {
        return { operation, tonic: args.tonic || 'C', swaras: ['Sa', 'Ri', 'Ga', 'Ma', 'Pa', 'Da', 'Ni'], note: 'Sa is the chosen tonic. These are relative syllables. Ri, Ga, Ma, Da and Ni have variants, and a raga also depends on characteristic phrases and gamakas.' };
    }
    if (operation === 'transpose') {
        const delta = integer(args.semitones, 0, -48, 48);
        return { operation, tonic: args.tonic || 'C', semitones: delta, result: NOTES[mod(root + delta)] };
    }
    if (operation === 'circle_of_fifths') return { operation, notes: Array.from({ length: 12 }, (_, i) => NOTES[mod(root + i * 7)]) };
    if (operation === 'progression') {
        const scaleMode = String(args.mode || 'major').toLowerCase() === 'minor' ? 'minor' : 'major';
        const degrees = MODES[scaleMode];
        const qualities = scaleMode === 'major'
            ? ['major', 'minor', 'minor', 'major', 'major', 'minor', 'diminished']
            : ['minor', 'diminished', 'major', 'minor', 'minor', 'major', 'major'];
        const numerals = scaleMode === 'major'
            ? ['I', 'ii', 'iii', 'IV', 'V', 'vi', 'vii°']
            : ['i', 'ii°', 'III', 'iv', 'v', 'VI', 'VII'];
        const rawPat = String(args.pattern || (scaleMode === 'major' ? 'I-V-vi-IV' : 'i-VI-III-VII'));
        const tokens = rawPat.split(/[-–—\s,]+/).filter(Boolean).slice(0, 8);
        const romanMap = { i: 0, ii: 1, iii: 2, iv: 3, v: 4, vi: 5, vii: 6 };
        const progression = tokens.map(tok => {
            const cleanTok = tok.replace(/[°+7]/g, '').toLowerCase();
            const degIdx = romanMap[cleanTok];
            if (degIdx === undefined) return { numeral: tok, unrecognized: true };
            const chordRoot = mod(root + degrees[degIdx]);
            const isMajorRom = tok[0] === tok[0].toUpperCase() && !tok.includes('°');
            const qual = tok.includes('°') ? 'diminished' : isMajorRom ? 'major' : qualities[degIdx];
            return {
                numeral: numerals[degIdx],
                chord: `${NOTES[chordRoot]} ${qual}`,
                notes: CHORDS[qual].map(semi => NOTES[mod(chordRoot + semi)])
            };
        });
        return { operation, tonic: NOTES[root], mode: scaleMode, pattern: rawPat, chords: progression };
    }

    const mode = String(args.mode || 'major').toLowerCase();
    const intervals = (operation === 'scale' ? MODES : operation === 'chord' ? CHORDS : {})[mode];
    if (!intervals) throw new Error('Unsupported operation or scale/chord type.');
    return {
        operation,
        tonic: args.tonic || 'C',
        mode,
        intervals,
        notes: intervals.map(n => NOTES[mod(root + n)]),
        note: 'Pitch classes use sharp spellings, not diatonic notation. Carnatic swaras are relative to the tonic; a scale alone cannot identify a raga.'
    };
}

export function musicRequestFromQuery(query = '') {
    const q = String(query).trim();
    if (!q) return null;
    if (/\b(?:adi|aadi)\s+(?:tala|talam|thalam)\b|ஆதி தாளம்/i.test(q)) return { operation: 'tala', mode: 'adi' };
    if (/\b(misra\s+chapu|khanda\s+chapu|dhruva|matya|rupaka|jhampa|triputa|ata|eka)\s+(?:tala|talam|thalam)\b/i.test(q)) {
        const mode = q.match(/\b(misra\s+chapu|khanda\s+chapu|dhruva|matya|rupaka|jhampa|triputa|ata|eka)\b/i)?.[1]?.toLowerCase();
        const jati = q.match(/\b(tisra|chatusra|khanda|misra|sankeerna)\b/i)?.[1]?.toLowerCase();
        return { operation: 'tala', mode, ...(jati ? { jati } : {}) };
    }
    const melNum = q.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+melakarta\b/i)?.[1] || q.match(/\bmelakarta\s+(?:number\s+|#\s*)?(\d{1,2})\b/i)?.[1];
    if (melNum && Number(melNum) >= 1 && Number(melNum) <= 72) return { operation: 'melakarta', number: Number(melNum) };
    const melNameMatch = q.match(/\b(kanakangi|ratnangi|mayamalavagowla|chakravakam|suryakantam|natabhairavi|keeravani|kharaharapriya|gowrimanohari|charukesi|sarasangi|harikambhoji|shankarabharanam|dheerashankarabharanam|naganandini|hanumatodi|kamavardhani|pantuvarali|ramapriya|shanmukhapriya|simhendramadhyamam|hemavati|dharmavati|latangi|vachaspati|mechakalyani|rasikapriya)\b/i);
    if (melNameMatch && /\b(melakarta|swaras|arohanam|avarohanam|scale|notes)\b/i.test(q)) {
        return { operation: 'melakarta', raga: melNameMatch[1].toLowerCase() };
    }
    if (/\b(?:swara|swaras|swaram|swarangal)\b|ஸ்வரங்கள்/i.test(q) && !/\b(?:raga|ragam|raagam)\b|ராகம்/i.test(q)) return { operation: 'swara' };
    const bpmMatch = q.match(/\b(\d{2,3})\s*bpm\b/i);
    if (bpmMatch && /\b(tempo|metronome|ms|milliseconds|beat|interval|subdivision)\b/i.test(q)) {
        return { operation: 'tempo', bpm: Number(bpmMatch[1]) };
    }
    const intervalMatch = q.match(/\binterval\s+(?:from|between)\s+([A-G][#b♯♭]?)\s+(?:to|and)\s+([A-G][#b♯♭]?)(?![A-Za-z#♯♭])/i);
    if (intervalMatch) return { operation: 'interval', from: intervalMatch[1], to: intervalMatch[2] };
    const idChordMatch = q.match(/\b(?:identify\s+(?:the\s+)?chord|what\s+chord\s+(?:is|has|are))\s+([A-Ga-g][#b]?(?:[\s,]+[A-Ga-g][#b]?){1,6})/i);
    if (idChordMatch) return { operation: 'identify_chord', notes: idChordMatch[1].trim().split(/[\s,]+/) };
    const progMatch = q.match(/\bprogression\b.*\bin\s+([A-G][#b]?)\s*(major|minor)?\b/i);
    if (progMatch) return { operation: 'progression', tonic: progMatch[1], mode: (progMatch[2] || 'major').toLowerCase() };
    const tonic = q.match(/\b([A-G](?:#|b)?)(?=\s+(?:ionian|phrygian|lydian|aeolian|locrian|melodic minor|harmonic minor|major pentatonic|minor pentatonic|major|minor|dorian|mixolydian|blues|whole tone|chromatic|maj9|maj7|min7|dim7|m7b5|add9|sus[24]|diminished|augmented|scale|chord))/i)?.[1];
    const mode = q.match(/\b(melodic minor|harmonic minor|major pentatonic|minor pentatonic|whole tone|ionian|phrygian|lydian|aeolian|locrian|major|minor|dorian|mixolydian|blues|chromatic|maj9|maj7|min7|dim7|m7b5|add9|sus[24]|diminished|augmented)\b/i)?.[1]?.toLowerCase();
    if (/\bcircle of fifths\b/i.test(q)) return { operation: 'circle_of_fifths', tonic: tonic || 'C' };
    const midi = q.match(/\bMIDI\s+(?:note\s+)?(\d{1,3})\b/i);
    if (midi && /\b(?:frequency|hz|hertz|note)\b/i.test(q)) return { operation: 'frequency', midi: Number(midi[1]) };
    if (tonic && mode && /\b(?:scale|chord|notes|mode)\b/i.test(q)) return { operation: /\bchord\b/i.test(q) ? 'chord' : 'scale', tonic, mode };
    return null;
}
