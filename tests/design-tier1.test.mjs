// Tier-1 Batch 4 (design language): one control per action, one status
// vocabulary, combobox state on the focusable element, 44px voice
// controls, and reduced-motion honoured by JS scrolling too.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = path => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const index = read('index.html');
const legacy = read('app/legacy-runtime.js');
const styles = read('styles.css');
const coreUx = read('app/core-ux.css');

test('exactly one jump-to-latest control, driven by one controller', () => {
    assert.equal((index.match(/aria-label="Jump to latest message"/g) || []).length, 1);
    assert.ok(!index.includes('jump-to-latest-btn'));
    assert.ok(!legacy.includes('jump-to-latest-btn'));
    assert.ok(!legacy.includes('initScrollToBottomWatchdog'), 'second scroll controller removed');
    assert.ok(!styles.includes('chat-scroll-jump'));
    assert.match(legacy, /function updateJumpToLatestButton\(\) \{\s+const btn = document\.getElementById\('scroll-to-bottom-btn'\)/);
    assert.match(legacy, /btn\.classList\.toggle\('is-visible', show\)/);
});

test('composer menu has no unreachable duplicate groups', () => {
    assert.ok(!index.includes('data-composer-group="photos"'));
    assert.ok(!index.includes('data-composer-group="files"'));
    assert.equal((index.match(/data-composer-action="file-browse"/g) || []).length, 1);
});

test('status labels use one sentence-case vocabulary', () => {
    assert.ok(!legacy.includes("label = 'SEARCHING'"));
    assert.ok(!legacy.includes("label: 'SEARCHING'"));
    assert.match(legacy, /function normalizeStatusLabel/);
    assert.match(legacy, /return 'Searching'/);
    // Synthesizing must never collapse into Searching.
    assert.match(legacy, /synthesiz\/i\.test\(label\)\) return 'Synthesizing'/);
    assert.match(legacy, /\{ key: 'synthesizing', label: 'Synthesizing' \}/);
    assert.match(styles, /\.synthesizing-blinker-text \{[^}]*text-transform: none;/s);
    // Live region announces its text once; no duplicate aria-label.
    assert.match(legacy, /blinker\.setAttribute\('aria-live', 'polite'\)/);
    assert.ok(!legacy.includes("blinker.setAttribute('aria-label', label)"));
});

test('slash combobox state lives on the textarea, not a wrapper div', () => {
    assert.ok(!index.includes('id="composer-entry" class="composer-entry" role="combobox"'));
    assert.match(index, /id="text-input"[\s\S]*?role="combobox" aria-haspopup="listbox" aria-expanded="false"/);
    const slash = read('app/slash-command-controller.js');
    assert.match(slash, /input\.setAttribute\('aria-expanded', 'true'\)/);
    assert.ok(!slash.includes("entry.setAttribute('aria-expanded'"));
});

test('composer voice buttons meet the 44px hit area; focus ring is visible', () => {
    assert.ok(!coreUx.includes('.converse-bar-btn'), 'no upper Converse bar buttons');
    assert.match(coreUx, /:is\(\.composer-plus-btn,\.composer-think-btn,\.speech-input-btn,\.composer-send-btn\) \{[^}]*min-width:44px; min-height:44px;/);
    assert.match(coreUx, /#voice-to-text-btn\.is-converse-muted \.vtt-mic-icon/);
    assert.match(coreUx, /\.assistant-action-icon:focus-visible \{ outline:2px solid #d8d8d8;/);
    assert.match(coreUx, /\.voice-bar-transcript\[hidden\] \{ display:none; \}/);
});

test('reduced motion: JS smooth scroll and voice bar follow the OS setting', () => {
    const bounded = read('app/bounded-live-research.js');
    assert.match(bounded, /prefers-reduced-motion: reduce\)'\)\.matches \? 'auto' : 'smooth'/);
    const voiceBar = read('app/voice-recording-bar.js');
    assert.match(voiceBar, /motion\?\.addEventListener\?\.\('change', syncReducedMotion\)/);
});

test('loading overlay is announced; hidden file inputs are labelled', () => {
    assert.match(index, /id="loading-overlay" class="loading-overlay hidden" role="status" aria-live="polite"/);
    for (const id of ['composer-photo-library-input', 'composer-photo-camera-input', 'composer-file-input']) {
        assert.match(index, new RegExp(`id="${id}"[^>]*aria-label=`));
    }
});

test('Converse reactor stays visible through blink and turns red when muted', () => {
    assert.ok(styles.includes('@keyframes converse-btn-blink { 0%, 100% { opacity: 1; transform: scale(1); } 45%, 55% { opacity: 0.82; transform: scale(0.97); } }'));
    assert.ok(!styles.includes('45%, 55% { opacity: 0.2;'));
    assert.match(coreUx, /#send-message-btn\[data-reactor-state="muted"\] \.arc-reactor-icon \* \{ color:#f87171; stroke:#f87171; \}/);
});

test('permissions have no upfront setup UI; the browser prompts per feature', () => {
    const permissions = read('app/permission-controller.js');
    assert.ok(!permissions.includes('Choose what JARVIS can use'), 'no startup permission setup');
    assert.ok(!permissions.includes('Enable permissions'), 'no blanket enable-all action');
    assert.ok(!permissions.includes('data-permission-toggle'), 'no app-level permission switches');
    assert.ok(!coreUx.includes('.permission-switch'), 'switch styles are gone with the switches');
    assert.match(permissions, /Your browser asks only when you use a feature/);
    assert.match(permissions, /prompt: 'Not asked yet'/);
    assert.match(permissions, /#permission-title'\)\.focus/);
});

test('composer aligns with chat column and empty speech meta takes no space', () => {
    assert.match(coreUx, /#input-bar-container\.floating-input-bar \{ padding-inline:max\(16px/);
    assert.match(coreUx, /@media\(min-width:640px\) \{[\s\S]*?padding-inline:max\(24px/);
    assert.match(coreUx, /\.composer-wrap \{ padding-inline:0; \}/);
    assert.match(coreUx, /\.speech-input-meta:has\(#speech-input-status:empty\) \{ display:none; \}/);
    assert.match(coreUx, /\.composer-disclaimer-btn \{ padding:6px 4px; margin:-6px -4px; \}/);
});

test('research status stays readable and web search does not reflow mobile composer', () => {
    assert.match(coreUx, /\.research-status-header \{ white-space:normal; overflow:visible;/);
    assert.match(coreUx, /\.research-phase-complete \{ opacity:0\.82; \}/);
    assert.ok(!styles.includes('rgba(148, 163, 184, 0.35)'));
    assert.match(coreUx, /composer-shell\.has-web-search \{ display:flex;/);
    assert.match(coreUx, /\.composer-web-search-active span \{ display:none; \}/);
    assert.ok(!coreUx.includes('body .has-web-search .composer-web-outline {\n    display:none;'));
});

test('model footer aligns with answer and jump control is a 44px target', () => {
    assert.match(coreUx, /\.assistant-model-badge \{ margin-inline-start:0; \}/);
    assert.match(coreUx, /\.scroll-to-bottom-pill \{ width:44px; height:44px;/);
});

test('dialogs can open on their heading instead of the close button', () => {
    const dialog = read('app/dialog-controller.js');
    const permissions = read('app/permission-controller.js');
    assert.match(dialog, /data-dialog-initial-focus/);
    assert.match(permissions, /id="permission-title" tabindex="-1" data-dialog-initial-focus/);
});

test('research status reveals its streaming row; footer/actions wait for answer text', () => {
    // Status bar render unhides the allowEmpty row it lives in.
    assert.match(legacy, /Rendering a phase\/sources bar is[\s\S]*?row\.style\.display = '';/);
    // Meta-only paint must not reveal the empty row.
    assert.match(legacy, /Meta-only updates \(model\/provider before any token\)/);
    // Empty streaming row: no model badge, action row hidden.
    assert.match(legacy, /const modelInfo = allowEmptyAssistant \? null :/);
    assert.match(legacy, /buildAssistantActionsHtml\(messageId, Boolean\(priorUserPrompt\), modelInfo, \{ hidden: allowEmptyAssistant \}\)/);
    assert.match(legacy, /if \(actionRow\) actionRow\.hidden = !hasVisibleAnswer;/);
    assert.match(coreUx, /\.assistant-action-row\[hidden\] \{ display:none !important; \}/);
});

test('generic status never reappears below a visible answer; location reply has no footer', () => {
    assert.match(legacy, /function hasVisibleAssistantAnswerAfterLastUser\(\)/);
    assert.match(legacy, /\['thinking', 'verifying', 'generating', 'synthesizing'\]\.includes\(phaseInfo\.key\)[\s\S]*?hasVisibleAssistantAnswerAfterLastUser\(\)/);
    const location = read('app/location-controller.js');
    assert.equal((location.match(/provider: 'device_location'/g) || []).length, 2,
        'both final location reply and its error reply carry device_location so no JARVIS footer renders');
});

test('empty and timeout streams end in one visible Retry surface, never silent success or duplicate generation', () => {
  assert.match(legacy, /code: 'empty_response',\s*assistantMessageId/);
  assert.match(legacy, /if \(error\?\.code === 'empty_response'\) \{[\s\S]*?completionStatus: 'unavailable'/);
  assert.match(legacy, /completionStatus: 'timeout', assistantMessageId: error\?\.assistantMessageId/);
  assert.match(legacy, /renderTerminalResponseError\(streamedMessageId, \{/);
  assert.doesNotMatch(legacy, /if \(!safeText\.trim\(\)\) \{\s*if \(streamedMessageId\) discardStreamingAssistantMessage/);
  assert.match(legacy, /surface\.className = 'response-terminal-error'/);
  assert.match(legacy, /retry\.textContent = 'Retry'/);
  assert.match(legacy, /retryLastRequest\(options\.userMessage \|\| '', id\)/);
  assert.match(legacy, /dispatchEvent\(new CustomEvent\('jarvis:response-completion', \{ detail: \{ status \} \}\)\)/);
  assert.match(legacy, /status !== 'cancelled'/);
});
