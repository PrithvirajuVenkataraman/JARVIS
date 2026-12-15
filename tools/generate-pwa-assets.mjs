#!/usr/bin/env node
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from '@playwright/test';

const OUT_DIR = path.resolve('icons');

function iconSvg(size, { maskable = false } = {}) {
    const scale = maskable ? 0.68 : 0.86;
    const pad = (size * (1 - scale)) / 2;
    const inner = size * scale;
    return `
<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <defs>
    <radialGradient id="bgGlow" cx="50%" cy="48%" r="60%">
      <stop offset="0%" stop-color="#0e2a42"/>
      <stop offset="55%" stop-color="#09111e"/>
      <stop offset="100%" stop-color="#07090e"/>
    </radialGradient>
    <radialGradient id="coreGlow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="#38bdf8" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="${size}" height="${size}" ${maskable ? '' : `rx="${Math.round(size * 0.22)}"`} fill="url(#bgGlow)"/>
  <circle cx="${size / 2}" cy="${size / 2}" r="${size * 0.42}" fill="url(#coreGlow)"/>
  <g transform="translate(${pad}, ${pad}) scale(${inner / 64})">
    <circle cx="32" cy="32" r="17.2" fill="none" stroke="#baf5ff" stroke-width="3.3"/>
    <circle cx="32" cy="32" r="22.8" fill="none" stroke="#0ea5e9" stroke-width="1.5" opacity="0.95"/>
    <path d="M18.7 23.3a23 23 0 0 1 12.1-5.1" fill="none" stroke="#1fb6ff" stroke-width="2.4" stroke-linecap="round"/>
    <path d="M40.7 18.8a23 23 0 0 1 7.7 5.6" fill="none" stroke="#40dfff" stroke-width="2.4" stroke-linecap="round"/>
    <path d="M47.2 39.8a23 23 0 0 1-7.7 5.5" fill="none" stroke="#40dfff" stroke-width="2.4" stroke-linecap="round"/>
    <path d="M29 45.8a23 23 0 0 1-11-6" fill="none" stroke="#1fb6ff" stroke-width="2.4" stroke-linecap="round"/>
    <path d="M23 19.8h7.8" stroke="#63e8ff" stroke-width="3.6"/>
    <path d="M33.7 18.2h8" stroke="#63e8ff" stroke-width="3.6" transform="rotate(28 33.7 18.2)"/>
    <path d="M45.2 31h6.6" stroke="#63e8ff" stroke-width="3.6" transform="rotate(83 45.2 31)"/>
    <path d="M34.4 45.6h8.2" stroke="#20d8f6" stroke-width="3.6"/>
    <path d="M13.7 32.5h6.7" stroke="#63e8ff" stroke-width="3.6" transform="rotate(95 13.7 32.5)"/>
    <text x="32" y="35.3" text-anchor="middle" fill="#e0f7ff" font-size="8.2" font-family="Arial, Helvetica, sans-serif" font-weight="700" letter-spacing="1.1">JARVIS</text>
  </g>
</svg>`.trim();
}

function ogImageHtml() {
    return `<!doctype html><html><body style="margin:0;width:1200px;height:630px;background:radial-gradient(circle at 24% 50%, #0d2b45 0%, #09111e 48%, #07090e 100%);display:flex;align-items:center;justify-content:center;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#f8fafc;">
  <div style="width:1060px;height:490px;border-radius:36px;border:1px solid rgba(56,189,248,0.28);background:rgba(15,23,42,0.48);display:flex;align-items:center;gap:64px;padding:0 72px;box-sizing:border-box;">
    <div style="flex:0 0 280px;">${iconSvg(280, { maskable: false })}</div>
    <div style="display:flex;flex-direction:column;gap:18px;">
      <div style="display:inline-flex;align-self:flex-start;padding:7px 16px;border-radius:999px;border:1px solid rgba(56,189,248,0.35);background:rgba(56,189,248,0.12);color:#7dd3fc;font-size:20px;font-weight:700;letter-spacing:0.08em;">AI WORKSPACE</div>
      <div style="font-size:74px;font-weight:800;letter-spacing:0.04em;line-height:1;">JARVIS</div>
      <div style="font-size:28px;color:#cbd5e1;line-height:1.4;max-width:580px;">Fast multimodal assistant with live web verification, voice converse mode, and interactive diagrams.</div>
    </div>
  </div>
</body></html>`;
}

await mkdir(OUT_DIR, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
    const context = await browser.newContext({ viewport: { width: 512, height: 512 }, deviceScaleFactor: 1 });
    const page = await context.newPage();

    const targets = [
        { file: 'icon-192.png', width: 192, height: 192, html: `<!doctype html><body style="margin:0;background:transparent;">${iconSvg(192)}</body>`, transparent: true },
        { file: 'icon-512.png', width: 512, height: 512, html: `<!doctype html><body style="margin:0;background:transparent;">${iconSvg(512)}</body>`, transparent: true },
        { file: 'icon-maskable-512.png', width: 512, height: 512, html: `<!doctype html><body style="margin:0;background:#07090e;">${iconSvg(512, { maskable: true })}</body>`, transparent: false },
        { file: 'apple-touch-icon.png', width: 180, height: 180, html: `<!doctype html><body style="margin:0;background:#07090e;">${iconSvg(180, { maskable: true })}</body>`, transparent: false },
        { file: 'og-image.png', width: 1200, height: 630, html: ogImageHtml(), transparent: false }
    ];

    for (const item of targets) {
        await page.setViewportSize({ width: item.width, height: item.height });
        await page.setContent(item.html, { waitUntil: 'load' });
        await page.screenshot({ path: path.join(OUT_DIR, item.file), omitBackground: item.transparent });
        console.log('Generated', path.join('icons', item.file));
    }
} finally {
    await browser.close();
}
