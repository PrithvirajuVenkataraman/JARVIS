# Composer and voice typing

Desktop Think is a 44 px icon control with a tooltip and an exposed pressed state. It still sends the existing manual reasoning preference. Automatic reasoning and token budgets use the existing routing path. The mobile composer keeps its idle layout.

Voice typing opens an in-place recording overlay. The draft stays in the same textarea, and the overlay preserves its current layout footprint. **Finish recording** stops capture and returns the draft for review and editing. **Cancel recording** and Escape discard the active clip while preserving typed text and earlier clips. A chat request still requires a separate Send action. The native recognition path can resume after a browser speech pause, retaining the words recognized so far.

The meter reads time-domain samples from the transcription stream through a Web Audio analyser with no speaker output. RMS, a calibrated noise floor, hysteresis, and smooth attack and release control the trace. The trace snaps to a single flat baseline after the release interval. The analyser, its animation frame and the source are released when recording ends. Changing the motion preference during dictation stops or restarts the analyser on the same capture stream. Waveform samples stay in the browser.

Desktop Chromium can supply the captured track to native recognition. A recognition-service fallback hands that same stream to the existing Whisper recorder. Native interfaces that keep their microphone stream private continue to provide transcription with a static recording indicator. Recorder-only browsers can visualize their existing stream when Web Audio is available. Reduced motion or an unavailable AudioContext leaves the baseline and recording status in place. The track-based desktop capability is enabled conservatively because the optional argument does not provide a portable feature probe. [Chromium MediaStreamTrack support](https://developer.chrome.com/release-notes/135#add_mediastreamtrack_support_to_the_web_speech_api)

| Files | Change |
| --- | --- |
| `index.html`, `app/core-ux.css`, `styles.css` | Desktop Think and spacing, recording controls and responsive overlay |
| `app/dictation-session.js`, `app/speech-input.js` | Capture ownership, draft cancellation, native pause recovery, recorder handoff and cleanup |
| `app/dictation-waveform.js` | Time-domain meter and noise gate |
| `app/legacy-runtime.js` | Think tooltip and removal of obsolete waveform state writes |
| `tests/browser/vtt.spec.js`, `tests/vtt-reliability.test.mjs`, `tests/speech-and-vtt.test.mjs`, `tests/ui-and-workspace.test.mjs` | Browser audio fixture, state transitions, composer and resource regressions |

The browser tests use deterministic audio over a real browser MediaStream and Web Audio graph, plus simulated recognition and recorder events. They do not require live transcription credentials or capture audio from a physical device.

`npm run check` passed with 568 tests and two skips, and `npm run build` passed. The Windows Playwright run recorded 75 passes, two benchmark skips, and one fixture failure in WebKit. The follow-up audio run passed five checks and skipped the live audio fixture in Windows WebKit because the engine exposes neither supported Web Audio constructor. It verified the static recording indicator and disconnection handling in all three engines. Chromium and Firefox exercised silence, quiet-to-loud variation, speech after a pause, reduced motion, and microphone cleanup. Touch and small viewports were emulated. Physical microphones, macOS Safari, iOS, and Android hardware were outside this validation.
