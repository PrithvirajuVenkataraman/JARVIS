import { analyzeMidi, analyzeMusicXml, analyzePcmWave } from './music-file-analysis.js';

const pitches = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
const pitchLabel = midi => `${pitches[midi % 12]}${Math.floor(midi / 12) - 1}`;
let activeAudio;

function stopAudio() {
    if (!activeAudio) return;
    const session = activeAudio;
    activeAudio = null;
    session.cleanup();
    void session.context.close().catch(() => {});
}

function playTones(notes, beatSeconds, status, isClick = false) {
    stopAudio();
    const voice = globalThis.JarvisSpeechInput?.getState?.();
    if (voice?.converseEnabled || voice?.listening || globalThis.speechSynthesis?.speaking) {
        status.textContent = 'Pause voice mode to play the demonstration.';
        return;
    }
    const AudioContext = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioContext) { status.textContent = 'Audio playback is unavailable in this browser.'; return; }
    const context = new AudioContext();
    const onVisibility = () => { if (document.hidden) stopAudio(); };
    const unsubscribe = globalThis.JarvisInteractionState?.subscribe?.(() => {
        const state = globalThis.JarvisSpeechInput?.getState?.();
        if (state?.converseEnabled || state?.listening) stopAudio();
    });
    document.addEventListener('visibilitychange', onVisibility);
    const duration = Math.min(16, notes.length * beatSeconds + 0.1);
    const timer = setTimeout(stopAudio, duration * 1000 + 100);
    activeAudio = { context, cleanup: () => {
        clearTimeout(timer);
        unsubscribe?.();
        document.removeEventListener('visibilitychange', onVisibility);
    } };
    void context.resume().catch(() => { status.textContent = 'Audio playback was blocked by the browser.'; stopAudio(); });
    for (const [index, midi] of notes.entries()) {
        if (index * beatSeconds >= duration - 0.08) break;
        const start = context.currentTime + 0.035 + index * beatSeconds;
        const length = isClick ? 0.07 : Math.min(0.6, beatSeconds * 0.8);
        const oscillator = context.createOscillator();
        const volume = context.createGain();
        oscillator.frequency.value = 440 * 2 ** ((midi - 69) / 12);
        volume.gain.setValueAtTime(0, start);
        volume.gain.linearRampToValueAtTime(0.075, start + 0.015);
        volume.gain.linearRampToValueAtTime(0, start + length);
        oscillator.connect(volume).connect(context.destination);
        oscillator.start(start);
        oscillator.stop(start + length);
    }
}

function button(text, action) {
    const control = document.createElement('button');
    control.type = 'button';
    control.className = 'jarvis-visual-btn';
    control.textContent = text;
    control.addEventListener('click', action);
    return control;
}

function drawPreview(target, summary) {
    const canvas = document.createElement('canvas');
    canvas.width = 560;
    canvas.height = 150;
    canvas.className = 'music-workbench-preview';
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', summary.waveform ? 'Audio amplitude waveform' : 'Pitch preview of up to 16 notes');
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#141823';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = '#83ccfd';
    if (summary.waveform) {
        ctx.beginPath();
        for (let i = 0; i < summary.waveform.length; i++) {
            const x = (i + 1) * canvas.width / (summary.waveform.length + 1);
            const height = summary.waveform[i] * 66;
            ctx.moveTo(x, 75 - height); ctx.lineTo(x, 75 + height);
        }
        ctx.stroke();
    } else {
        const notes = summary.notes.slice(0, 16);
        const min = Math.min(...notes.map(note => note.midi));
        ctx.fillStyle = '#83ccfd';
        for (const [index, note] of notes.entries()) {
            const x = 16 + index * 34;
            const y = 104 - Math.min(22, note.midi - min) * 3.6;
            ctx.beginPath(); ctx.arc(x + 7, y, 5, 0, Math.PI * 2); ctx.fill();
            ctx.fillText(pitchLabel(note.midi), x, 136);
        }
    }
    target.replaceChildren(canvas);
}

export function mountMusicWorkbench(stage, spec) {
    const controls = document.createElement('div');
    controls.className = 'music-workbench-controls';
    const status = document.createElement('p');
    status.className = 'music-workbench-status';
    status.setAttribute('role', 'status');
    const preview = document.createElement('div');
    stage.replaceChildren(controls, status, preview);
    if (spec.mode === 'inspect') {
        const label = document.createElement('label');
        label.textContent = 'Choose a MIDI, MusicXML or PCM WAV file';
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.mid,.midi,.musicxml,.xml,.wav';
        label.append(input);
        controls.append(label);
        let revision = 0;
        input.addEventListener('change', async () => {
            const current = ++revision;
            const file = input.files?.[0];
            preview.replaceChildren();
            if (!file) return;
            if (file.size > 5 * 1024 * 1024) { status.textContent = 'Choose a file under 5 MB.'; return; }
            status.textContent = 'Analyzing on this device…';
            try {
                const buffer = await file.arrayBuffer();
                if (current !== revision || !stage.isConnected) return;
                const parser = /\.wav$/i.test(file.name) ? analyzePcmWave : /\.midi?$/i.test(file.name) ? analyzeMidi : analyzeMusicXml;
                const result = parser(buffer);
                const details = [result.format];
                if (Number.isFinite(result.seconds)) details.push(`${result.seconds.toFixed(2)} seconds`);
                if (result.notes?.length) details.push(`Pitch preview: ${result.notes.slice(0, 8).map(note => pitchLabel(note.midi)).join(', ')}`);
                if (result.meter) details.push(`Meter ${result.meter.beats}/${result.meter.unit}`);
                if (result.bpm) details.push(`${result.bpm.toFixed(1)} BPM`);
                if (result.waveform) details.push(result.pitchHz ? `Approximate initial pitch ${result.pitchHz} Hz` : 'No stable initial pitch detected');
                status.textContent = details.join(' · ');
                drawPreview(preview, result);
            } catch (error) { if (current === revision) status.textContent = error.message; }
        });
        return;
    }
    if (spec.mode === 'metronome') {
        const accents = new Set([0]);
        let beat = 0;
        for (const group of spec.groups) { accents.add(beat); beat += group; }
        controls.append(button('Play beat cycle', () => playTones(Array.from({ length: beat }, (_, i) => accents.has(i) ? 90 : 78), 60 / spec.bpm, status, true)));
        status.textContent = `${spec.bpm} BPM · ${spec.groups.join(' + ')} beats`;
    } else {
        for (const midi of spec.notes) controls.append(button(pitchLabel(midi), () => playTones([midi], 0.6, status)));
        controls.append(button('Play notes', () => playTones(spec.notes, 60 / spec.bpm, status)));
        status.textContent = 'Equal-tempered tones. Select a note to hear it.';
    }
    controls.append(button('Stop', stopAudio));
}
