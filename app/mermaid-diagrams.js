/**
 * Offline CSP-Safe Mermaid Diagram Renderer & Exporter
 * Lazy-loads `mermaid` only when a response contains a ```mermaid fence.
 */

import DOMPurify from 'dompurify';
import { highlightCode } from './code-highlighter.js';

const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2];

const DIAGRAM_TYPE_LABELS = [
    [/^(?:flowchart|graph)\b/i, 'Flowchart'],
    [/^sequenceDiagram\b/i, 'Sequence'],
    [/^classDiagram\b/i, 'Class'],
    [/^stateDiagram(?:-v2)?\b/i, 'State'],
    [/^erDiagram\b/i, 'ER Diagram'],
    [/^gantt\b/i, 'Gantt'],
    [/^pie\b/i, 'Pie Chart'],
    [/^mindmap\b/i, 'Mindmap'],
    [/^architecture(?:-beta)?\b/i, 'Architecture'],
    [/^gitGraph\b/i, 'Git Graph'],
    [/^journey\b/i, 'Journey']
];

let mermaidLoaderOverride = null;
let mermaidPromise = null;
let mermaidRenderSeq = 0;

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function encodeMermaidSource(source = '') {
    const bytes = new TextEncoder().encode(String(source || ''));
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
}

export function decodeMermaidSource(encoded = '') {
    const raw = String(encoded || '').trim();
    if (!raw) return '';
    try {
        const binary = atob(raw);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        return new TextDecoder().decode(bytes);
    } catch (_) {
        return '';
    }
}

export function detectMermaidDiagramType(code = '') {
    const cleaned = String(code || '')
        .replace(/^\s*%%\{[\s\S]*?\}%%\s*/, '')
        .replace(/^(?:\s*%%[^\n]*\n)+/, '')
        .trim();
    for (const [pattern, label] of DIAGRAM_TYPE_LABELS) {
        if (pattern.test(cleaned)) return label;
    }
    return 'Diagram';
}

function isDarkMode() {
    if (typeof document === 'undefined' || !document.body) return true;
    return document.body.classList.contains('dark');
}

function sanitizeMermaidSvg(rawSvg) {
    return DOMPurify.sanitize(String(rawSvg || ''), {
        USE_PROFILES: { svg: true, svgFilters: true },
        ADD_TAGS: ['style'],
        FORBID_TAGS: ['script', 'foreignObject', 'iframe', 'object', 'embed', 'form'],
        FORBID_ATTR: ['onload', 'onerror', 'onclick', 'onmouseover', 'onfocus'],
        SANITIZE_DOM: true
    });
}

export function setMermaidLoaderForTests(loader = null) {
    mermaidLoaderOverride = typeof loader === 'function' ? loader : null;
    mermaidPromise = null;
}

async function getMermaidEngine() {
    if (!mermaidPromise) {
        mermaidPromise = (async () => {
            const loaded = mermaidLoaderOverride
                ? await mermaidLoaderOverride()
                : await import('mermaid');
            const mermaid = loaded?.default || loaded;
            if (!mermaid || typeof mermaid.render !== 'function') {
                throw new Error('Mermaid engine failed to initialize.');
            }
            if (typeof mermaid.initialize === 'function') {
                mermaid.initialize({
                    startOnLoad: false,
                    securityLevel: 'strict',
                    theme: isDarkMode() ? 'dark' : 'default',
                    suppressErrorRendering: true,
                    flowchart: { htmlLabels: false, useMaxWidth: true },
                    sequence: { useMaxWidth: true },
                    fontFamily: 'Inter Variable, Inter, system-ui, -apple-system, sans-serif'
                });
            }
            return mermaid;
        })().catch(error => {
            mermaidPromise = null;
            throw error;
        });
    }
    return mermaidPromise;
}

export function renderMermaidDiagramMarkup(rawCode = '', blockId = '') {
    const code = String(rawCode || '').replace(/\r\n?/g, '\n').trim();
    if (!code) return '';
    const safeId = String(blockId || `mmd_${Math.random().toString(36).slice(2, 10)}`).replace(/[^a-zA-Z0-9_-]/g, '');
    const diagramType = detectMermaidDiagramType(code);
    const encodedCode = encodeMermaidSource(code);
    const highlighted = highlightCode(code, 'mermaid');

    return `
        <div class="jarvis-mermaid-card" id="mermaid_card_${safeId}" data-mermaid-id="${safeId}" data-mermaid-code="${encodedCode}">
            <div class="jarvis-mermaid-header">
                <div class="jarvis-mermaid-title-group">
                    <span class="jarvis-visual-badge">MERMAID</span>
                    <span class="jarvis-mermaid-type">${escapeHtml(diagramType)}</span>
                    <span class="jarvis-mermaid-error-pill hidden" data-mermaid-error-pill>Syntax Error</span>
                </div>
                <div class="jarvis-mermaid-controls">
                    <button type="button" class="jarvis-visual-btn" data-mermaid-action="zoom-out" title="Zoom out" aria-label="Zoom out">-</button>
                    <span class="jarvis-mermaid-zoom-label" data-mermaid-zoom-label>100%</span>
                    <button type="button" class="jarvis-visual-btn" data-mermaid-action="zoom-in" title="Zoom in" aria-label="Zoom in">+</button>
                    <button type="button" class="jarvis-visual-btn" data-mermaid-action="toggle-code" aria-pressed="false" title="Toggle source code">Code</button>
                    <button type="button" class="jarvis-visual-btn" data-mermaid-action="download-svg" title="Download SVG">SVG</button>
                    <button type="button" class="jarvis-visual-btn" data-mermaid-action="download-png" title="Download PNG">PNG</button>
                    <button type="button" class="jarvis-visual-btn" data-mermaid-action="copy-code" title="Copy Mermaid code">Copy</button>
                    <button type="button" class="jarvis-visual-btn jarvis-mermaid-copy-error-btn hidden" data-mermaid-action="copy-error" title="Copy syntax error and source">Copy Error</button>
                </div>
            </div>
            <div class="jarvis-mermaid-error-banner hidden" data-mermaid-error-banner role="alert"></div>
            <div class="jarvis-mermaid-stage" data-mermaid-stage>
                <div class="jarvis-mermaid-loading">Rendering diagram...</div>
            </div>
            <div class="jarvis-mermaid-source hidden" data-mermaid-source>
                <pre class="assistant-md-code-block"><code class="lang-mermaid">${highlighted}</code></pre>
            </div>
        </div>
    `;
}

function serializeSvgElement(svg) {
    const clone = svg.cloneNode(true);
    if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    const viewBox = clone.getAttribute('viewBox');
    let width = parseFloat(clone.getAttribute('width') || '');
    let height = parseFloat(clone.getAttribute('height') || '');
    if ((!Number.isFinite(width) || !Number.isFinite(height)) && viewBox) {
        const parts = viewBox.trim().split(/[\s,]+/).map(Number);
        if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3])) {
            width = parts[2];
            height = parts[3];
        }
    }
    if (!Number.isFinite(width) || width <= 0) width = svg.getBoundingClientRect?.().width || 800;
    if (!Number.isFinite(height) || height <= 0) height = svg.getBoundingClientRect?.().height || 500;
    clone.setAttribute('width', String(Math.round(width)));
    clone.setAttribute('height', String(Math.round(height)));
    return { markup: new XMLSerializer().serializeToString(clone), width, height };
}

function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function downloadSvg(card) {
    const svg = card.querySelector('[data-mermaid-stage] svg');
    if (!svg) return;
    const { markup } = serializeSvgElement(svg);
    triggerBlobDownload(new Blob([markup], { type: 'image/svg+xml;charset=utf-8' }), 'jarvis-diagram.svg');
}

async function downloadPng(card) {
    const svg = card.querySelector('[data-mermaid-stage] svg');
    if (!svg) return;
    const { markup, width, height } = serializeSvgElement(svg);
    const scale = 2;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const svgDataUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(markup);
    await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
            ctx.fillStyle = isDarkMode() ? '#0b1120' : '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            canvas.toBlob(blob => {
                if (blob) triggerBlobDownload(blob, 'jarvis-diagram.png');
                resolve();
            }, 'image/png');
        };
        img.onerror = () => reject(new Error('PNG export failed'));
        img.src = svgDataUrl;
    }).catch(() => {});
}

async function copyTextFeedback(btn, text, defaultLabel) {
    try {
        await navigator.clipboard?.writeText?.(text);
        btn.textContent = 'Copied';
        setTimeout(() => { if (btn.isConnected) btn.textContent = defaultLabel; }, 1600);
    } catch { /* ignore clipboard write failures */ }
}

function applyZoom(card, zoom) {
    card.dataset.mermaidZoom = String(zoom);
    const label = card.querySelector('[data-mermaid-zoom-label]');
    if (label) label.textContent = `${Math.round(zoom * 100)}%`;
    const inner = card.querySelector('.jarvis-mermaid-canvas');
    if (inner) inner.style.transform = `scale(${zoom})`;
}

function showParseErrorFallback(card, errorMessage) {
    const stage = card.querySelector('[data-mermaid-stage]');
    const sourceWrap = card.querySelector('[data-mermaid-source]');
    const errorPill = card.querySelector('[data-mermaid-error-pill]');
    const errorBanner = card.querySelector('[data-mermaid-error-banner]');
    const copyErrorBtn = card.querySelector('[data-mermaid-action="copy-error"]');
    card.dataset.mermaidError = errorMessage;

    if (stage) stage.classList.add('hidden');
    if (sourceWrap) sourceWrap.classList.remove('hidden');
    if (errorPill) errorPill.classList.remove('hidden');
    if (copyErrorBtn) copyErrorBtn.classList.remove('hidden');
    if (errorBanner) {
        errorBanner.textContent = `Could not render Mermaid diagram (${errorMessage}). Showing raw code.`;
        errorBanner.classList.remove('hidden');
    }
    card.querySelectorAll('[data-mermaid-action="zoom-out"], [data-mermaid-action="zoom-in"], [data-mermaid-zoom-label], [data-mermaid-action="toggle-code"], [data-mermaid-action="download-svg"], [data-mermaid-action="download-png"]')
        .forEach(el => el.classList.add('hidden'));
}

function bindCardActions(card, code) {
    if (card.dataset.mermaidActionsBound === 'true') return;
    card.dataset.mermaidActionsBound = 'true';
    card.dataset.mermaidZoom = card.dataset.mermaidZoom || '1';

    card.addEventListener('click', (event) => {
        const btn = event.target instanceof Element ? event.target.closest('[data-mermaid-action]') : null;
        if (!btn) return;
        const action = btn.getAttribute('data-mermaid-action');
        if (action === 'zoom-in' || action === 'zoom-out') {
            const current = Number(card.dataset.mermaidZoom || '1');
            const idx = ZOOM_STEPS.findIndex(v => Math.abs(v - current) < 0.01);
            const nextIdx = idx < 0 ? 2 : Math.max(0, Math.min(ZOOM_STEPS.length - 1, idx + (action === 'zoom-in' ? 1 : -1)));
            applyZoom(card, ZOOM_STEPS[nextIdx]);
        } else if (action === 'toggle-code') {
            const stage = card.querySelector('[data-mermaid-stage]');
            const sourceWrap = card.querySelector('[data-mermaid-source]');
            const showingCode = sourceWrap && !sourceWrap.classList.contains('hidden');
            if (showingCode) {
                sourceWrap?.classList.add('hidden');
                stage?.classList.remove('hidden');
                btn.textContent = 'Code';
                btn.setAttribute('aria-pressed', 'false');
            } else {
                sourceWrap?.classList.remove('hidden');
                stage?.classList.add('hidden');
                btn.textContent = 'Diagram';
                btn.setAttribute('aria-pressed', 'true');
            }
        } else if (action === 'download-svg') {
            void downloadSvg(card);
        } else if (action === 'download-png') {
            void downloadPng(card);
        } else if (action === 'copy-code') {
            const latestCode = decodeMermaidSource(card.getAttribute('data-mermaid-code') || '') || code;
            void copyTextFeedback(btn, latestCode, 'Copy');
        } else if (action === 'copy-error') {
            const latestCode = decodeMermaidSource(card.getAttribute('data-mermaid-code') || '') || code;
            const err = card.dataset.mermaidError || 'Unknown Mermaid syntax error';
            void copyTextFeedback(btn, `Mermaid Error: ${err}\n\n\`\`\`mermaid\n${latestCode}\n\`\`\``, 'Copy Error');
        }
    });
}

export async function mountMermaidCard(card) {
    if (!card || card.dataset.mermaidMounted === 'true') return false;
    const encoded = card.getAttribute('data-mermaid-code') || '';
    const code = decodeMermaidSource(encoded);
    if (!code) return false;
    if (card.dataset.mermaidMounted === 'pending' && card.dataset.mermaidRenderedCode === encoded) return false;

    card.dataset.mermaidMounted = 'pending';
    card.dataset.mermaidRenderedCode = encoded;
    bindCardActions(card, code);

    const stage = card.querySelector('[data-mermaid-stage]');
    if (!stage) return false;

    try {
        const mermaid = await getMermaidEngine();
        if (typeof mermaid.parse === 'function') {
            await mermaid.parse(code);
        }
        mermaidRenderSeq += 1;
        const renderId = `jarvis_mmd_${mermaidRenderSeq}_${Math.random().toString(36).slice(2, 6)}`;
        const result = await mermaid.render(renderId, code);
        const sanitizedSvg = sanitizeMermaidSvg(result?.svg || '');
        if (!sanitizedSvg || !sanitizedSvg.includes('<svg')) {
            throw new Error('Rendered SVG was empty or blocked by sanitizer.');
        }
        const canvas = document.createElement('div');
        canvas.className = 'jarvis-mermaid-canvas';
        canvas.innerHTML = sanitizedSvg;
        stage.replaceChildren(canvas);
        if (typeof result?.bindFunctions === 'function') {
            try { result.bindFunctions(canvas); } catch { /* ignore optional bind hook failure */ }
        }
        applyZoom(card, Number(card.dataset.mermaidZoom || '1'));
        card.dataset.mermaidMounted = 'true';
        return true;
    } catch (error) {
        const msg = String(error?.message || error || 'Invalid syntax').replace(/\s+/g, ' ').trim().slice(0, 180);
        showParseErrorFallback(card, msg);
        card.dataset.mermaidMounted = 'error';
        return false;
    }
}

export function hydrateMermaidDiagrams(root = (typeof document !== 'undefined' ? document : null)) {
    if (!root || typeof root.querySelectorAll !== 'function') return 0;
    let started = 0;
    root.querySelectorAll('.jarvis-mermaid-card[data-mermaid-code]:not([data-mermaid-mounted="true"]):not([data-mermaid-mounted="pending"]):not([data-mermaid-mounted="error"])').forEach(card => {
        started += 1;
        void mountMermaidCard(card);
    });
    return started;
}

export function installMermaidDiagramObserver() {
    if (typeof document === 'undefined' || typeof MutationObserver !== 'function') return;
    if (globalThis.__jarvisMermaidObserverInstalled) return;
    globalThis.__jarvisMermaidObserverInstalled = true;
    hydrateMermaidDiagrams(document);
    const observer = new MutationObserver(() => {
        hydrateMermaidDiagrams(document);
    });
    observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
}
