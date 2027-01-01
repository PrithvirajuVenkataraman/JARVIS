import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const prompt = String.raw`Evaluate this definite integral. Give the exact answer and show each step. Use a substitution to simplify the integral.
\[
\int_0^1 \frac{\ln(1+x)}{1+x^2}\,dx
\]`;

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
    await page.route('https://**/*', route => route.abort());
    await page.goto('/');
    await page.waitForFunction(() => window.__jarvisModernReady === true);
});

for (const [width, height] of [[320, 568], [390, 844], [768, 1024], [1024, 768], [1440, 900]]) {
    test(`composer and math at ${width}px`, async ({ page }, info) => {
        await page.setViewportSize({ width, height });
        const input = page.locator('#text-input');
        await input.fill(prompt);
        await expect(input).toHaveValue(prompt);
        const send = await page.locator('#send-message-btn').boundingBox();
        expect(send.width).toBeGreaterThanOrEqual(44);
        expect(send.height).toBeGreaterThanOrEqual(44);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await input.press('Enter');
        await expect(page.locator('.assistant-message-text .katex').first()).toBeVisible();
        await expect(page.locator('#request-status')).toHaveText('Response finished.');
        expect(await page.locator('.katex-error').count()).toBe(0);
        await page.evaluate(() => document.fonts.ready);
        expect(await page.evaluate(async () => (await document.fonts.load('400 16px "Inter Variable"')).some(face => face.status === 'loaded'))).toBe(true);
        for (const selector of ['.chat-bubble-user p', '.assistant-message-text']) {
            const style = await page.locator(selector).first().evaluate(element => ({ size: parseFloat(getComputedStyle(element).fontSize), family: getComputedStyle(element).fontFamily }));
            if (width <= 640) expect(style.size).toBe(16);
            else expect(style.size).toBeGreaterThanOrEqual(15);
            expect(style.family).toContain('Inter Variable');
        }
        const actions = page.locator('.assistant-action-row > .assistant-action-icon, .assistant-action-row > .assistant-action-menu-wrap > .assistant-action-icon');
        await expect(actions).toHaveCount(4);
        expect(await actions.evaluateAll(elements => elements.map(element => element.getAttribute('aria-label')))).toEqual(['Copy', 'Read aloud', 'Share', 'More actions']);
        const bounds = await actions.evaluateAll(elements => elements.map(element => { const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right }; }));
        for (const rect of bounds) { expect(rect.width).toBeGreaterThanOrEqual(44); expect(rect.height).toBeGreaterThanOrEqual(44); expect(rect.right).toBeLessThanOrEqual(width); }
        const columns = 4;
        for (let index = 0; index < bounds.length; index++) expect(Math.abs(bounds[index].y - bounds[Math.floor(index / columns) * columns].y)).toBeLessThan(1);
        await page.getByRole('button', { name: 'More actions', exact: true }).click();
        await expect(page.getByRole('menuitem', { name: 'Save to memory', exact: true })).toBeVisible();
        await expect(page.getByRole('menuitem', { name: 'Regenerate', exact: true })).toBeVisible();
        await page.keyboard.press('Escape');
        await page.screenshot({ path: info.outputPath(`layout-${width}.png`), fullPage: true });
        await info.attach('local-performance', { body: JSON.stringify(await page.evaluate(() => window.JarvisPerformance.getMetrics())), contentType: 'application/json' });
    });
}

test('assistant action menu survives late scroll and resize events after opening', async ({ page }) => {
    // Regression (Quality #515): scroll events queued by scroll-into-view,
    // scroll anchoring, or chat auto-scroll can be delivered after the
    // click that opens the menu. They must reposition the menu to its
    // anchor, not dismiss it before Save/Regenerate can be seen or used.
    await page.setViewportSize({ width: 390, height: 844 });
    const input = page.locator('#text-input');
    await input.fill(prompt);
    await input.press('Enter');
    await expect(page.locator('#request-status')).toHaveText('Response finished.');
    const more = page.getByRole('button', { name: 'More actions', exact: true });
    await more.click();
    await expect(page.getByRole('menuitem', { name: 'Save to memory', exact: true })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Regenerate', exact: true })).toBeVisible();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    // Late scroll delivery: a real chat scroll plus the queued scroll
    // events engines dispatch asynchronously after layout shifts.
    await page.evaluate(() => {
        const chatMain = document.getElementById('chat-main');
        if (chatMain) {
            chatMain.scrollTop = Math.max(0, chatMain.scrollTop - 40);
            chatMain.dispatchEvent(new Event('scroll', { bubbles: true }));
        }
        document.dispatchEvent(new Event('scroll', { bubbles: true }));
        window.dispatchEvent(new Event('scroll'));
    });
    await expect(page.getByRole('menuitem', { name: 'Save to memory', exact: true })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Regenerate', exact: true })).toBeVisible();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    // A real viewport resize (rotation / browser chrome) repositions too.
    await page.setViewportSize({ width: 430, height: 800 });
    await expect(page.getByRole('menuitem', { name: 'Save to memory', exact: true })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Regenerate', exact: true })).toBeVisible();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    const menuBox = await page.locator('.assistant-action-menu:not(.hidden)').boundingBox();
    expect(menuBox.x).toBeGreaterThanOrEqual(0);
    expect(menuBox.y).toBeGreaterThanOrEqual(0);
    expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(430);
    expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(800);
    // Dismissal paths still work exactly as before.
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menuitem', { name: 'Save to memory', exact: true })).toBeHidden();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
});

test('sanitization strips executable attributes while math and trusted actions work', async ({ page }) => {
    const result = await page.evaluate(() => {
        const html = window.JarvisMarkupSecurity.sanitizeAssistantMarkup('<img src="/missing" onerror="window.__xss=1"><svg onload="window.__xss=1"></svg><a href="javascript:alert(1)" onclick="window.__xss=1">click</a>');
        const host = document.createElement('div'); host.innerHTML = html; document.body.append(host);
        return { handlers: Boolean(host.querySelector('[onerror], [onclick], [onload]')), dangerousLink: Boolean(host.querySelector('[href^="javascript:"]')), marker: window.__xss };
    });
    expect(result.handlers).toBe(false); expect(result.dangerousLink).toBe(false); expect(result.marker).toBeUndefined();
    await page.evaluate(() => {
        const host = document.createElement('div'); host.id = 'action-test'; host.className = 'assistant-message-text';
        host.innerHTML = sanitizeAssistantMarkup(window.JarvisMarkdownRenderer.renderMarkdown('```js\nlet x = 1;\n```'));
        document.getElementById('chat-container').append(host);
    });
    await page.locator('#action-test [data-assistant-action="code-wrap"]').click();
    await expect(page.locator('#action-test [data-assistant-action="code-wrap"]')).toHaveAttribute('aria-pressed', 'true');
});

test.describe('attachment request transport', () => {
// Keep API interception deterministic; worker/offline behavior has separate coverage.
test.use({ serviceWorkers: 'block' });

test('large image requests are resized before transport without losing images or instructions', async ({ page }) => {
    const requests = [];
    await page.route('**/api/chat-groq', async route => {
        if (route.request().method() === 'POST') requests.push(route.request().postDataJSON());
        await route.continue();
    });
    const result = await page.evaluate(async () => {
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1100;
        const context = canvas.getContext('2d'), pixels = context.createImageData(1100, 1100);
        let seed = 17;
        for (let index = 0; index < pixels.data.length; index += 4) {
            for (let channel = 0; channel < 3; channel++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; pixels.data[index + channel] = seed >>> 24; }
            pixels.data[index + 3] = 255;
        }
        context.putImageData(pixels, 0, 0);
        const base64 = canvas.toDataURL('image/png').split(',')[1];
        const images = [1, 2, 3].map(number => ({ name: `diagram-${number}.png`, mimeType: 'image/png', base64 }));
        window.customSystemPrompt = 'Use concise steps and preserve mathematical symbols.';
        const reply = await window.askGeminiAI('Explain the attached diagrams.', { images, stream: true });
        return { originalLength: base64.length * images.length, answer: reply.response };
    });
    expect(result.originalLength).toBeGreaterThan(4_000_000);
    expect(result.answer).toContain('substitution');
    const request = requests.find(body => body.images?.length === 3);
    expect(request).toBeTruthy();
    expect(new TextEncoder().encode(JSON.stringify(request)).length).toBeLessThanOrEqual(4_000_000);
    expect(request.images.map(image => image.name)).toEqual(['diagram-1.png', 'diagram-2.png', 'diagram-3.png']);
    expect(request.images.every(image => image.mimeType === 'image/jpeg')).toBe(true);
    expect(request.preferences.customSystemPrompt).toContain('preserve mathematical symbols');
});

test('HTTP 413 stops attachment fallbacks and restores the prompt and files', async ({ page }) => {
    await page.waitForFunction(() => document.querySelector('#web-search-toggle-btn')?.dataset.capabilityUnavailable === 'false');
    const attempts = [];
    await page.route('**/api/chat-groq', async route => {
        const request = route.request();
        if (request.method() !== 'POST') return route.continue();
        const body = request.postDataJSON();
        if (body.images?.length) attempts.push('chat');
        await route.fulfill({ status: 413, contentType: 'text/plain', body: 'FUNCTION_PAYLOAD_TOO_LARGE' });
    });
    for (const endpoint of ['vision', 'search']) await page.route(`**/api/${endpoint}`, async route => {
        attempts.push(endpoint); await route.fulfill({ status: 503, contentType: 'application/json', body: '{"success":false}' });
    });
    await page.locator('#composer-photo-library-input').setInputFiles({ name: 'formula.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') });
    await page.waitForFunction(() => window.JarvisAttachments.getPendingAttachments().length === 1);
    const input = page.locator('#text-input'); await input.fill('Explain this formula.'); await input.press('Enter');
    await expect(page.locator('.assistant-message-text').last()).toContainText('This message is too large to send.');
    await expect(page.locator('#send-message-btn')).not.toHaveClass(/composer-send-stop/);
    await expect(input).toHaveValue('Explain this formula.');
    expect(await page.evaluate(() => window.JarvisAttachments.getPendingAttachments().map(file => file.name))).toEqual(['formula.png']);
    expect(attempts).toEqual(['chat']);
});
});

test.describe('image format safety', () => {
    test.use({ serviceWorkers: 'block' });

    test('sending waits for image preparation without losing the draft', async ({ page }) => {
        const requests = []; page.on('request', request => { if (request.url().endsWith('/api/chat-groq') && request.method() === 'POST') requests.push(request.url()); });
        await page.evaluate(() => {
            const arrayBuffer = Blob.prototype.arrayBuffer;
            const ready = new Promise(resolve => { window.__releaseImageHeader = resolve; });
            Blob.prototype.arrayBuffer = async function () { if (this.size === 32) await ready; return arrayBuffer.call(this); };
        });
        const input = page.locator('#text-input'); await input.fill('Explain this formula.');
        await page.locator('#composer-photo-library-input').setInputFiles({ name: 'formula.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') });
        await expect(page.locator('#send-message-btn')).toBeDisabled();
        await input.press('Enter'); await expect(input).toHaveValue('Explain this formula.'); expect(requests).toEqual([]);
        await page.evaluate(() => window.__releaseImageHeader());
        await expect(page.locator('.composer-attachment-name')).toHaveText('formula.png');
        await expect(page.locator('#send-message-btn')).toBeEnabled();
    });

    test('a PNG with a RAW extension is identified by its bytes and keeps its original source', async ({ page }) => {
        await page.locator('#composer-photo-library-input').setInputFiles({ name: 'DSC_0158.NEF', mimeType: 'image/x-nikon-nef', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') });
        await expect(page.locator('.composer-attachment-name')).toHaveText('DSC_0158.png');
        expect(await page.evaluate(() => {
            const attachment = window.JarvisAttachments.getPendingAttachments()[0];
            const [metadata] = window.JarvisAttachments.buildChatAttachmentMeta([attachment]);
            return { name: metadata.name, mimeType: metadata.mimeType, originalName: metadata.originalName, sourceName: attachment.file.name };
        })).toEqual({ name: 'DSC_0158.png', mimeType: 'image/png', originalName: 'DSC_0158.NEF', sourceName: 'DSC_0158.NEF' });
        await expect.poll(() => page.locator('.composer-attachment-thumb').evaluate(image => image.complete && image.naturalWidth > 0)).toBe(true);
    });

    test('JPEG conversion updates the filename, size, and preview without changing the source file', async ({ page }) => {
        const payload = await page.evaluate(() => {
            const canvas = document.createElement('canvas'); canvas.width = canvas.height = 500;
            const context = canvas.getContext('2d'), pixels = context.createImageData(500, 500);
            let seed = 29;
            for (let index = 0; index < pixels.data.length; index += 4) {
                for (let channel = 0; channel < 3; channel++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; pixels.data[index + channel] = seed >>> 24; }
                pixels.data[index + 3] = 255;
            }
            context.putImageData(pixels, 0, 0); return canvas.toDataURL('image/png').split(',')[1];
        });
        await page.locator('#composer-photo-library-input').setInputFiles({ name: 'diagram.png', mimeType: 'image/png', buffer: Buffer.from(payload, 'base64') });
        await expect(page.locator('.composer-attachment-name')).toHaveText('diagram.jpg');
        const metadata = await page.evaluate(() => {
            const attachment = window.JarvisAttachments.getPendingAttachments()[0];
            return { ...window.JarvisAttachments.buildChatAttachmentMeta([attachment])[0], sourceName: attachment.file.name };
        });
        expect(metadata.originalName).toBe('diagram.png'); expect(metadata.sourceName).toBe('diagram.png');
        expect(metadata.mimeType).toBe('image/jpeg'); expect(metadata.size).toBeLessThan(metadata.originalSize);
        await expect.poll(() => page.locator('.composer-attachment-thumb').evaluate(image => image.complete && image.naturalWidth > 0)).toBe(true);
    });

    test('damaged RAW and undecodable images fail locally before upload', async ({ page }) => {
        const calls = []; page.on('request', request => { if (request.method() === 'POST' && /\/api\/(?:chat-groq|vision|ingest-attachment)$/.test(new URL(request.url()).pathname)) calls.push(request.url()); });
        await page.locator('#composer-photo-library-input').setInputFiles({ name: 'DSC_0158.NEF', mimeType: 'image/x-nikon-nef', buffer: Buffer.from([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0]) });
        await expect(page.locator('.jarvis-toast-pill').last()).toContainText('could not be decoded');
        await expect(page.locator('.composer-attachment-chip')).toHaveCount(0);
        await page.locator('#composer-photo-library-input').setInputFiles({ name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) });
        await expect(page.locator('.jarvis-toast-pill').last()).toContainText('could not be decoded');
        await expect(page.locator('.composer-attachment-chip')).toHaveCount(0);
        expect(calls).toEqual([]);
    });

    test('expired previews become file badges and quoted filenames cannot execute event handlers', async ({ page }) => {
        const filename = "photo');window.__filenameExecuted=1;//.png";
        await page.evaluate(name => {
            const host = document.createElement('div'); host.id = 'attachment-preview-fixture';
            host.innerHTML = window.buildUserMessageAttachmentsHtml([{ name, mimeType: 'image/png', previewUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }, { name: 'DSC_0158.NEF', mimeType: 'image/jpeg', previewUrl: `blob:${location.origin}/expired-preview` }]);
            document.body.append(host);
            window.openImageLightbox = (_url, file) => { window.__previewFilename = file; };
        }, filename);
        const host = page.locator('#attachment-preview-fixture');
        await expect(host.locator('.chat-attachment-card').last()).toContainText('Preview unavailable');
        await expect(host.locator('.chat-attachment-card').last().locator('img')).toHaveCount(0);
        await expect(host.locator('.chat-attachment-card').last().locator('.chat-attachment-badge')).toHaveText('RAW');
        await expect(host.locator('[onclick], [onkeydown], [onerror]')).toHaveCount(0);
        await host.locator('[data-attachment-preview]').focus(); await page.keyboard.press('Enter');
        expect(await page.evaluate(() => window.__previewFilename)).toBe(filename);
        expect(await page.evaluate(() => window.__filenameExecuted)).toBeUndefined();
    });
});

test('IME composition does not submit and stop responds immediately', async ({ page }) => {
    const input = page.locator('#text-input');
    await input.fill('Composition fixture');
    await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229 });
    await expect(input).toHaveValue('Composition fixture');
    await input.fill('Explain sorting for the stop fixture example in detail'); await input.press('Enter');
    await expect(page.locator('#send-message-btn')).toHaveClass(/composer-send-stop/);
    await page.evaluate(() => {
        const before = performance.now(); window.stopActiveGeneration();
        window.__stopDuration = performance.now() - before;
    });
    expect(await page.evaluate(() => window.__stopDuration)).toBeLessThan(100);
    await expect(page.locator('#request-status')).toHaveText('Response stopped.');
    await expect(page.locator('#send-message-btn')).not.toHaveClass(/composer-send-stop/);
});

test('settings trap focus, restore it, and hide unavailable features', async ({ page }) => {
    await page.locator('#text-input').focus();
    await page.evaluate(() => window.showHelpModal());
    const dialog = page.locator('#help-modal'); await expect(dialog).toBeVisible();
    await expect(page.locator('#settings-row-byok')).toBeHidden();
    for (let index = 0; index < 18; index++) await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.getElementById('help-modal').contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape'); await expect(dialog).toHaveCount(0);
    await expect(page.locator('#text-input')).toBeFocused();
});

test('idle screen passes serious accessibility checks and respects reduced motion', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
    expect(results.violations.filter(item => ['critical', 'serious'].includes(item.impact))).toEqual([]);
});

test('completed blocks retain their DOM identity during streaming', async ({ page }) => {
    expect(await page.evaluate(() => {
        const host = document.createElement('div');
        const start = window.JarvisStreamRenderer.updateResponseBlocks(host, '<p>Completed</p>', '<p>A</p>');
        const completed = host.firstChild;
        const active = host.lastChild;
        window.JarvisStreamRenderer.updateResponseBlocks(host, '', '<p>Answer</p>', start);
        return host.firstChild === completed && host.lastChild === active && active.textContent === 'Answer';
    })).toBe(true);
});

test('long pasted text becomes a lossless previewable attachment without replacing the question', async ({ page }) => {
    const source = '    indented code\n' + String.raw`\[\frac{1+x}{1+x^2}\]` + '\n' + 'Long reference text.\n'.repeat(450);
    const input = page.locator('#text-input'); await input.fill('Explain this reference.');
    await input.evaluate((element, text) => {
        const data = new DataTransfer(); data.setData('text/plain', text);
        const event = new Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'clipboardData', { value: data });
        element.dispatchEvent(event);
    }, source);
    await expect(page.locator('[data-paste-preview]')).toBeVisible();
    await expect(input).toHaveValue('Explain this reference.');
    await page.locator('[data-paste-preview]').click();
    await expect(page.locator('.text-preview-panel pre')).toHaveText(source);
    await page.locator('.text-preview-panel button').click();
    await input.evaluate(element => element.setSelectionRange(element.value.length, element.value.length));
    await page.locator('[data-paste-inline]').click();
    await expect(input).toHaveValue('Explain this reference.' + source);
    await expect(page.locator('[data-paste-preview]')).toHaveCount(0);
});

test('custom instructions apply on Done and dirty dismissal preserves the committed value', async ({ page }, info) => {
    await page.evaluate(() => window.showHelpModal());
    await page.locator('#settings-row-custom-instructions').click();
    const input = page.locator('#custom-system-prompt-input');
    await input.fill('Answer in Tamil using concise steps.');
    await page.screenshot({ path: info.outputPath('settings-custom.png') });
    expect(await page.evaluate(() => window.customSystemPrompt)).toBe('');
    await page.locator('#settings-view-custom-instructions .help-modal-ok-btn').click();
    expect(await page.evaluate(() => window.customSystemPrompt)).toBe('Answer in Tamil using concise steps.');
    await page.locator('#settings-row-custom-instructions').click(); await input.fill('Unsaved draft');
    await page.locator('#settings-view-custom-instructions .help-modal-back-btn').click();
    await expect(page.getByText('Discard changes?', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Keep editing', exact: true }).click();
    await expect(input).toHaveValue('Unsaved draft');
    await input.fill('Answer in Tamil using concise steps.');
    await page.keyboard.press('Escape');
    await page.reload(); await page.waitForFunction(() => window.__jarvisModernReady);
    expect(await page.evaluate(() => window.customSystemPrompt)).toBe('Answer in Tamil using concise steps.');
    const request = page.waitForRequest(request => request.url().endsWith('/api/chat-groq') && request.method() === 'POST' && request.postDataJSON().stream);
    await page.locator('#text-input').fill('Explain the algorithm for this example.'); await page.locator('#text-input').press('Enter');
    expect((await request).postDataJSON().preferences.customSystemPrompt).toBe('Answer in Tamil using concise steps.');
});

test.describe('live search request preferences', () => {
// A worker installed on the first navigation can bypass Playwright's
// route after reload. Worker upgrades and offline reloads are tested separately.
test.use({ serviceWorkers: 'block' });

test('saved custom instructions reach live search after reload and clearing applies immediately', async ({ page }) => {
    await page.evaluate(() => window.showHelpModal());
    await page.locator('#settings-row-custom-instructions').click();
    await page.locator('#custom-system-prompt-input').fill('Use concise sentences.');
    await page.locator('#settings-view-custom-instructions .help-modal-ok-btn').click();
    await page.reload();
    await page.waitForFunction(() => window.__jarvisModernReady);
    const requests = [];
    let searches = 0;
    page.on('request', request => { if (request.url().endsWith('/api/search') && !request.postDataJSON()?.action) searches++; });
    await page.route('**/api/chat-groq', route => {
        const body = route.request().postDataJSON();
        if (!body.stream) return route.fulfill({ json: { success: true, response: 'Telescope research' } });
        requests.push(body);
        return route.fulfill({ contentType: 'text/event-stream', body: `event: status\ndata: ${JSON.stringify({ state: 'SEARCHING', stage: 'searching', label: 'Searching' })}\n\nevent: done\ndata: ${JSON.stringify({ response: 'No qualifying search results directly answered the question.', sources: [], answerStatus: 'unavailable', verified: false, provenance: 'no_sources' })}\n\n` });
    });
    await page.evaluate(() => window.setWebSearchMode('force'));
    await page.locator('#text-input').fill('Latest orbital telescope research updates');
    await page.locator('#text-input').press('Enter');
    await expect(page.locator('.assistant-message-text').last()).toContainText('No qualifying search results');
    expect(requests.at(-1).preferences.customSystemPrompt).toBe('Use concise sentences.');
    expect(requests.at(-1).webMode).toBe('force');
    expect(searches).toBe(0);
    await page.evaluate(() => window.showHelpModal());
    await page.locator('#settings-row-custom-instructions').click();
    await page.locator('#custom-system-prompt-input').fill('');
    await page.locator('#settings-view-custom-instructions .help-modal-ok-btn').click();
    await page.evaluate(() => window.closeHelpModal());
    await page.locator('#text-input').fill('Latest telescope calibration updates');
    await page.locator('#text-input').press('Enter');
    await expect.poll(() => requests.length).toBe(2);
    expect(requests.at(-1).preferences.customSystemPrompt).toBe('');
    expect(requests.at(-1).webMode).toBe('force');
    expect(searches).toBe(0);
});
});

test('device permissions sheet asks for one permission at a time and stops temporary media tracks', async ({ page }, info) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.evaluate(() => {
        window.permissionStops = 0;
        window.permissionRequests = [];
        navigator.permissions.query = async () => ({ state: 'prompt' });
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async constraints => {
            window.permissionRequests.push(Object.keys(constraints));
            return { getTracks: () => [{ stop: () => window.permissionStops++ }] };
        } } });
        navigator.geolocation.getCurrentPosition = (_success, error) => { window.permissionRequests.push(['geolocation']); error({ code: 1 }); };
        return window.JarvisPermissions.show();
    });
    const panel = await page.locator('.permissions-modal-panel').boundingBox();
    expect(panel.y).toBeGreaterThanOrEqual(0);
    expect(panel.y + panel.height).toBeLessThanOrEqual(568);
    await expect(page.getByRole('button', { name: 'Enable permissions', exact: true })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('permissions.png') });
    await page.getByRole('button', { name: 'Allow Microphone', exact: true }).click();
    await expect(page.locator('[data-permission="microphone"]')).toHaveText('Allowed');
    await expect(page.locator('[data-permission="camera"]')).toHaveText('Not asked yet');
    await expect(page.locator('[data-permission="geolocation"]')).toHaveText('Not asked yet');
    expect(await page.evaluate(() => window.permissionRequests)).toEqual([['audio']]);
    expect(await page.evaluate(() => window.permissionStops)).toBe(1);
    await page.locator('.permission-close').click();
    await expect(page.locator('#device-permissions-modal')).toHaveCount(0);
});

test('first visit shows no permission setup and requests no hardware access', async ({ context, page }) => {
    await page.evaluate(() => { localStorage.removeItem('jarvis_permission_intro_v1'); localStorage.removeItem('jarvis_permission_preferences_v1'); });
    const fresh = await context.newPage();
    await fresh.addInitScript(() => {
        window.hardwareRequests = 0;
        navigator.permissions.query = async () => ({ state: 'prompt' });
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: () => { window.hardwareRequests++; return Promise.reject(new Error('No automatic hardware request expected')); } } });
        navigator.geolocation.getCurrentPosition = () => { window.hardwareRequests++; };
    });
    await fresh.goto('/');
    await fresh.waitForFunction(() => window.__jarvisModernReady === true);
    await expect(fresh.locator('#device-permissions-modal')).toHaveCount(0);
    await expect(fresh.locator('.home-greeting')).toHaveText('Hi there!');
    expect(await fresh.evaluate(() => window.hardwareRequests)).toBe(0);
    await fresh.reload(); await fresh.waitForFunction(() => window.__jarvisModernReady);
    await expect(fresh.locator('#device-permissions-modal')).toHaveCount(0);
    expect(await fresh.evaluate(() => window.hardwareRequests)).toBe(0);
    await fresh.close();
});

test('a blocked permission retries through the browser, then explains site settings; Settings uses plain wording with Theme & Voice', async ({ context, page }) => {
    const revisit = await context.newPage();
    await revisit.addInitScript(() => {
        window.micRequests = 0;
        navigator.permissions.query = async ({ name }) => ({ state: name === 'microphone' ? 'denied' : 'prompt' });
        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: { getUserMedia: async () => { window.micRequests++; throw new DOMException('Blocked by user', 'NotAllowedError'); } }
        });
    });
    await revisit.goto('/');
    await revisit.waitForFunction(() => window.__jarvisModernReady === true);
    await expect(revisit.locator('#device-permissions-modal')).toHaveCount(0);
    await revisit.evaluate(() => window.JarvisPermissions.show());
    await expect(revisit.locator('[data-permission="microphone"]')).toHaveText('Blocked');
    await revisit.getByRole('button', { name: 'Try again Microphone', exact: true }).click();
    await expect(revisit.locator('.permission-result')).toContainText('site-settings (lock) icon');
    expect(await revisit.evaluate(() => window.micRequests)).toBe(1);
    await revisit.locator('.permission-close').click();

    await revisit.locator('#chat-sidebar-toggle').click();
    await revisit.getByRole('button', { name: 'Settings' }).click();
    await expect(revisit.locator('#help-modal')).toBeVisible();
    await expect(revisit.locator('#workspace-durability-status-pill')).toHaveCount(0);
    await expect(revisit.locator('#byok-status-badge')).toHaveText('Built-in');
    await expect(revisit.locator('#compliance-policy-status-pill')).toHaveCount(0);
    await expect(revisit.locator('#settings-row-response-quality')).toHaveCount(0);
    await expect(revisit.locator('#settings-theme-select')).toHaveCount(0);

    // Voice & Audio settings persist rate and pause sensitivity
    await revisit.locator('#settings-voice-rate').selectOption('1.3');
    await revisit.locator('#settings-converse-pause').selectOption('patient');
    const savedPrefs = await revisit.evaluate(() => window.getVoicePreferences?.());
    expect(savedPrefs?.rate).toBe(1.3);
    expect(savedPrefs?.pauseSensitivity).toBe('patient');
    await revisit.close();
});

test('where am I renders only the device location and coordinates without extra lookups', async ({ page }, info) => {
    // Intercept at fetch so service-worker routing differences cannot reach real geocoders.
    await page.evaluate(() => {
        const fetch = window.fetch;
        window.locationRequests = [];
        window.fetch = (input, options) => {
            const url = String(input instanceof Request ? input.url : input);
            window.locationRequests.push(url);
            if (url.includes('reverse')) return Promise.resolve(Response.json({ address: { city: 'Example City', state: 'Example State', country: 'Example Country' } }));
            if (url.startsWith('https://')) return Promise.reject(new TypeError('Unexpected external lookup'));
            return fetch(input, options);
        };
        navigator.geolocation.getCurrentPosition = success => success({ coords: { latitude: 12.97, longitude: 77.59, accuracy: 20 } });
    });
    await page.locator('#text-input').fill('Where am I?'); await page.locator('#text-input').press('Enter');
    await expect(page.locator('.location-reply')).toContainText('Example City, Example State, Example Country');
    await expect(page.locator('.location-reply')).toContainText('Latitude 12.97000, Longitude 77.59000');
    const calls = await page.evaluate(() => window.locationRequests);
    expect(calls.filter(url => url.includes('reverse'))).toHaveLength(1);
    expect(calls.filter(url => /open-meteo|ipapi|ipwho|air-quality/i.test(url))).toEqual([]);
    expect(await page.locator('.location-reply a, .location-reply table').count()).toBe(0);
    expect(await page.locator('.location-reply').evaluate(element => getComputedStyle(element).borderTopWidth)).toBe('0px');
    await page.screenshot({ path: info.outputPath('location.png') });
});

test('composer is neutral, has no empty badge, and fits a shortened mobile viewport', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 380 });
    await expect(page.locator('#composer-mode-badge')).toHaveCount(0);
    const input = page.locator('#text-input'); await input.focus(); await input.fill('Keyboard viewport example');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await input.evaluate(element => parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(16);
    const send = await page.locator('#send-message-btn').boundingBox(); expect(send.height).toBeGreaterThanOrEqual(44);
    expect(await page.locator('#input-bar-inner').evaluate(element => getComputedStyle(element).boxShadow)).toBe('rgba(0, 0, 0, 0.32) 0px 8px 32px 0px');
});

test('document references survive reopening and stay inside their conversation', async ({ page }) => {
    await page.locator('#text-input').fill('Study the document I will attach.'); await page.locator('#text-input').press('Enter');
    await expect(page.locator('#request-status')).toHaveText('Response finished.');
    const sessionId = await page.evaluate(() => window.getActiveChatSession().id);
    await page.evaluate(() => window.JarvisContext.selectDocumentFile(new File(['The agreement specifies a 47-day cancellation notice.'], 'agreement.txt', { type: 'text/plain' }), 'agreement', 'What is the cancellation notice?'));
    await page.reload(); await page.waitForFunction(() => window.__jarvisModernReady);
    await expect(page.locator('.chat-row')).toHaveCount(0);
    await page.evaluate(id => window.restoreChatSession(id), sessionId);
    const same = await page.evaluate(() => window.JarvisContext.buildContext(window.JarvisConversation, { message: 'What deadline did that agreement set?' }));
    expect(same.summaryText).toContain('47-day');
    await page.evaluate(() => window.startNewChatSession({ keepVisible: true }));
    const another = await page.evaluate(() => window.JarvisContext.buildContext(window.JarvisConversation, { message: 'What deadline did that agreement set?' }));
    expect(another.summaryText || '').not.toContain('47-day');
});

test('refresh and reopening start fresh while saved conversations remain available', async ({ page, context }) => {
    const question = 'Explain the difference between a stack and a queue.';
    await page.locator('#text-input').fill(question); await page.locator('#text-input').press('Enter');
    await expect(page.locator('#request-status')).toHaveText('Response finished.');
    const sessionId = await page.evaluate(() => { window.JarvisPersistence.flush(); return window.getActiveChatSession().id; });
    await expect.poll(() => page.evaluate(async id => (await window.JarvisWorkspaceDurability.workspaceDb.loadAllSessions()).some(session => session.id === id), sessionId)).toBe(true);
    await page.reload(); await page.waitForFunction(() => window.__jarvisModernReady);
    await page.evaluate(() => window.hydrateDurableSessionsFromIndexedDb());
    const legacy = await page.evaluate(() => window.loadHistory());
    expect(legacy.some(turn => turn.user === question)).toBe(true);
    await expect(page.locator('.chat-row')).toHaveCount(0);
    await expect(page.locator('#positioning-title, .positioning-demo')).toHaveCount(0);
    await expect(page.locator('#text-input')).toBeVisible();
    await expect(page.locator('#app-header')).toHaveText('JARVIS');
    expect(await page.evaluate(() => window.JarvisConversation.getState().turns.length)).toBe(0);
    const reopened = await context.newPage();
    await reopened.goto('/'); await reopened.waitForFunction(() => window.__jarvisModernReady);
    await reopened.evaluate(() => window.hydrateDurableSessionsFromIndexedDb());
    await expect(reopened.locator('.chat-row')).toHaveCount(0);
    await reopened.evaluate(id => window.restoreChatSession(id), sessionId);
    await expect(reopened.locator('.chat-row[data-role=user]')).toContainText(question);
    await expect(reopened.locator('.assistant-message-text .katex').first()).toBeVisible();
    await reopened.close();
});

test('JavaScript runs without access to the app storage or network', async ({ page }) => {
    const result = await page.evaluate(() => window.JarvisCodeRunner.executeJavaScript('console.log(6 * 7); try { localStorage.getItem("x"); return "unsafe"; } catch { return "isolated"; }'));
    expect(result.logs[0].text).toBe('42'); expect(result.result).toBe('isolated');
    const timeout = await page.evaluate(async () => {
        try { await window.JarvisCodeRunner.executeJavaScript('while (true) {}', 150); return 'unsafe'; }
        catch (error) { return error.message; }
    });
    expect(timeout).toContain('time limit');
    await page.locator('#text-input').fill('The application remains responsive.');
});

test('a failed upgrade retains the active worker and its cache', async ({ page }) => {
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    const active = await page.evaluate(() => navigator.serviceWorker.controller.scriptURL);
    await page.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration('/');
        await fetch('/__test/fail-worker-update', { method: 'POST' });
        await registration.update();
        const installing = registration.installing;
        if (installing && installing.state !== 'redundant') await new Promise(resolve => installing.addEventListener('statechange', () => { if (installing.state === 'redundant') resolve(); }));
    });
    expect(await page.evaluate(() => navigator.serviceWorker.controller.scriptURL)).toBe(active);
    expect(await page.evaluate(() => caches.has('jarvis-cache-failed-fixture'))).toBe(false);
});

test('the service worker reloads the shell when the origin is unreachable', async ({ page, request }) => {
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    try {
        expect((await request.post('/__test/origin-availability?online=false')).status()).toBe(204);
        await expect(request.get('/index.html', { timeout: 5000 })).rejects.toThrow();
        await page.reload();
        await page.waitForFunction(() => window.__jarvisModernReady === true);
        await expect(page.locator('#text-input')).toBeVisible();
    } finally {
        expect((await request.post('/__test/origin-availability?online=true')).status()).toBe(204);
    }
});

test('record a loading baseline with added network latency', async ({ browser, baseURL, browserName }, info) => {
    const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
    try {
        const page = await context.newPage();
        await page.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
        await context.route('https://**/*', route => route.abort());
        const latencyMs = 150;
        await context.route(new URL('/', baseURL).href, async route => {
            await new Promise(resolve => setTimeout(resolve, latencyMs));
            await route.continue();
        });
        const cpuThrottle = browserName === 'chromium' ? 4 : null;
        if (cpuThrottle) {
            const session = await context.newCDPSession(page);
            await session.send('Emulation.setCPUThrottlingRate', { rate: cpuThrottle });
            await session.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: 200000, uploadThroughput: 93750 });
        }
        await page.goto('/');
        await page.waitForFunction(() => window.__jarvisModernReady === true);
        const measurements = await page.evaluate(() => ({ readyMs: performance.now(), metrics: window.JarvisPerformance.getMetrics() }));
        await info.attach('throttled-baseline', { body: JSON.stringify({ latencyMs, cpuThrottle, ...measurements }), contentType: 'application/json' });
        expect(measurements.readyMs).toBeGreaterThanOrEqual(latencyMs);
        await expect(page.locator('#text-input')).toBeVisible();
    } finally {
        await context.close();
    }
});

test.describe('automatic location grounding across chat and live web search', () => {
test.use({ serviceWorkers: 'block' });

test('server needs-location decision resumes with device GPS for near-me and live-search turns', async ({ page }) => {
    test.setTimeout(60000); // three full turns plus composer menu under CI load
    const chatPayloads = [];
    const searchPayloads = [];
    page.on('request', request => {
        if (request.url().endsWith('/api/search') && !request.postDataJSON()?.action) searchPayloads.push(request.postDataJSON());
    });
    await page.route('**/api/chat-groq', async route => {
        const body = route.request().postDataJSON();
        if (!body?.stream) return route.fulfill({ json: { success: true, response: 'Fixture title' } });
        chatPayloads.push(body);
        const done = body.userLocation
            ? { success: true, response: 'Top coffee shops in Bengaluru include Third Wave Coffee and Blue Tokai.', sources: [{ id: 1, title: 'Bengaluru Coffee Guide', url: 'https://example.org/bengaluru-coffee' }], answerStatus: 'complete', verified: true, provenance: 'web_grounded', completionStatus: 'complete' }
            : /coffee shops near me|local news/i.test(body.message)
                ? { success: true, response: 'I can check near you — share your location to continue.', needsLocation: true, placeRequest: { originalQuery: body.message }, completionStatus: 'complete' }
                : { success: true, response: '4', completionStatus: 'complete' };
        await route.fulfill({ contentType: 'text/event-stream', body: `event: done\ndata: ${JSON.stringify(done)}\n\n` });
    });

    await page.evaluate(() => {
        const nativeFetch = window.fetch;
        window.__geoCalls = 0;
        window.fetch = (input, options) => {
            const url = String(input instanceof Request ? input.url : input);
            if (url.includes('reverse')) {
                return Promise.resolve(Response.json({
                    address: { city: 'Bengaluru', state: 'Karnataka', country: 'India' }
                }));
            }
            return nativeFetch(input, options);
        };
        if (navigator.permissions?.query) {
            const origQuery = navigator.permissions.query.bind(navigator.permissions);
            navigator.permissions.query = descriptor => descriptor?.name === 'geolocation'
                ? Promise.resolve({ state: 'granted', onchange: null, addEventListener() {}, removeEventListener() {} })
                : origQuery(descriptor);
        }
        navigator.geolocation.getCurrentPosition = success => {
            window.__geoCalls += 1;
            success({ coords: { latitude: 12.9716, longitude: 77.5946, accuracy: 18 } });
        };
    });

    // Non-location query must NOT trigger device geolocation lookups
    await page.locator('#text-input').fill('What is 2 + 2?');
    await page.locator('#text-input').press('Enter');
    await expect(page.locator('#request-status')).toHaveText('Response finished.');
    await expect(page.locator('#send-message-btn')).not.toHaveClass(/composer-send-stop/);
    expect(await page.evaluate(() => window.__geoCalls)).toBe(0);
    expect(chatPayloads.at(-1)?.userLocation).toBeUndefined();

    // No client keyword gate: GPS is requested only after the server
    // router asks for location and the user taps the chip; the resumed
    // turn then carries userLocation to /api/chat-groq.
    await page.locator('#text-input').fill('What are the best coffee shops near me?');
    await page.locator('#text-input').press('Enter');
    await expect(page.locator('.place-location-chip').last()).toBeVisible();
    // Wait for the turn to fully finish before clicking the chip: the chip
    // renders with the done payload while finalization (source expansion,
    // action bar, busy reset) is still running, and clicking into that
    // window intermittently stalls under CI load (Quality #379/#385/#390
    // all timed out at 60s in this test with 506 passed, 1 failed).
    await expect(page.locator('#request-status')).toHaveText('Response finished.');
    await expect(page.locator('#send-message-btn')).not.toHaveClass(/composer-send-stop/);
    expect(await page.evaluate(() => window.__geoCalls)).toBe(0);
    expect(chatPayloads.at(-1)?.userLocation).toBeUndefined();
    await page.locator('.place-location-chip').last().click();
    await expect(page.locator('.assistant-message-text').last()).toContainText('Third Wave Coffee');
    await expect(page.locator('#request-status')).toHaveText('Response finished.');
    await expect(page.locator('#send-message-btn')).not.toHaveClass(/composer-send-stop/);
    expect(await page.evaluate(() => window.__geoCalls)).toBeGreaterThanOrEqual(1);
    const locationChat = chatPayloads.at(-1);
    expect(locationChat?.message).toBe('What are the best coffee shops near me?');
    expect(locationChat?.userLocation?.latitude).toBeCloseTo(12.9716, 3);
    expect(locationChat?.userLocation?.longitude).toBeCloseTo(77.5946, 3);
    expect(locationChat?.userLocation?.label).toContain('Bengaluru');

    // Toggle Live Web Search: same server-driven handoff, toggle verbatim
    // on the resumed turn, and still no client /api/search retrieval.
    await page.locator('#composer-plus-btn').click();
    await page.locator('#web-search-toggle-btn').click();
    await page.locator('#text-input').fill('Local news near my location');
    await page.locator('#text-input').press('Enter');
    await expect(page.locator('.place-location-chip').last()).toBeVisible();
    await expect(page.locator('#request-status')).toHaveText('Response finished.');
    await expect(page.locator('#send-message-btn')).not.toHaveClass(/composer-send-stop/);
    await page.locator('.place-location-chip').last().click();
    await expect.poll(() => chatPayloads.at(-1)?.userLocation?.label || '').toContain('Bengaluru');
    const locationSearch = chatPayloads.at(-1);
    expect(locationSearch?.webMode).toBe('force');
    expect(locationSearch?.userLocation?.latitude).toBeCloseTo(12.9716, 3);
    expect(locationSearch?.userLocation?.longitude).toBeCloseTo(77.5946, 3);
    expect(searchPayloads).toHaveLength(0);
});

test('allowing location in the permissions sheet supplies a coarse default region and explicit search travels raw with the toggle', async ({ page }) => {
    const reverseLookups = [], searches = [], chats = [];
    await page.route('https://nominatim.openstreetmap.org/reverse?**', async route => {
        reverseLookups.push(new URL(route.request().url()));
        await route.fulfill({ json: { address: { country: 'India', state: 'Tamil Nadu', city: 'Chennai' } } });
    });
    page.on('request', request => {
        if (request.url().endsWith('/api/search') && !request.postDataJSON()?.action) searches.push(request.postDataJSON());
    });
    await page.route('**/api/chat-groq', async route => {
        const body = route.request().postDataJSON();
        if (!body?.stream || body.intent === 'chat_title') {
            return route.fulfill({ json: { success: true, response: 'CPI figures' } });
        }
        chats.push(body);
        const response = /^use web search$/i.test(body.message)
            ? 'What would you like me to look up?'
            : 'Regional sources checked.';
        await route.fulfill({ contentType: 'text/event-stream', body: `event: done\ndata: ${JSON.stringify({ success: true, response, sources: [], completionStatus: 'complete' })}\n\n` });
    });
    await page.evaluate(async () => {
        window.__regionPositionCalls = 0;
        navigator.permissions.query = async ({ name }) => ({ state: name === 'geolocation' ? 'prompt' : 'denied' });
        navigator.geolocation.getCurrentPosition = success => {
            window.__regionPositionCalls++;
            success({ coords: { latitude: 13.08271, longitude: 80.27072, accuracy: 20 } });
        };
        await window.JarvisPermissions.show();
    });
    expect(reverseLookups).toHaveLength(0);
    await page.getByRole('button', { name: 'Allow Location', exact: true }).click();
    await expect(page.locator('[data-permission="geolocation"]')).toHaveText('Allowed');
    await page.locator('.permission-close').click();
    await expect.poll(() => page.evaluate(() => window.JarvisLocation.getRoutingRegion())).toEqual({ country: 'India', state: 'Tamil Nadu' });
    expect(await page.evaluate(() => window.__regionPositionCalls)).toBe(1);
    expect(reverseLookups.map(url => [url.searchParams.get('zoom'), url.searchParams.get('lat'), url.searchParams.get('lon')])).toEqual([['5', '13.08', '80.27']]);

    await page.evaluate(() => window.showHelpModal());
    await expect(page.locator('#settings-location-toggle')).toBeChecked();
    await expect(page.locator('#settings-location-current')).toContainText('Tamil Nadu, India');
    const region = page.locator('#settings-geographic-preference');
    await expect(region).toHaveAttribute('placeholder', 'Automatic (Tamil Nadu, India)');
    await expect(region).toHaveValue('');
    await expect(region).toBeHidden();
    await page.locator('#settings-location-manual-toggle').check();
    await expect(region).toBeVisible();
    await page.route('https://geocoding-api.open-meteo.com/v1/search**', route => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
            results: [
                { name: 'Chennai', admin1: 'Tamil Nadu', country: 'India' },
                { name: 'Chengalpattu', admin1: 'Tamil Nadu', country: 'India' }
            ]
        })
    }));
    await region.fill('Che');
    const suggestions = page.locator('#settings-location-suggestions .settings-location-suggestion');
    await expect(suggestions).toHaveCount(2);
    await suggestions.first().click();
    await expect(region).toHaveValue('Chennai, Tamil Nadu, India');
    await expect(page.locator('#settings-location-suggestions')).toBeHidden();
    await expect(page.locator('#settings-location-current')).toContainText('Chennai, Tamil Nadu, India');
    expect(await page.evaluate(() => localStorage.getItem('jarvis_geographic_preference'))).toBe('Chennai, Tamil Nadu, India');
    await page.locator('#settings-location-manual-toggle').uncheck();
    await expect(region).toBeHidden();
    expect(await page.evaluate(() => localStorage.getItem('jarvis_geographic_preference'))).toBeNull();
    await page.locator('#settings-view-main .help-modal-ok-btn').click();

    const submit = text => page.evaluate(prompt => window.sendTextInput({ text: prompt, source: 'text' }), text);
    // Raw turn + toggle verbatim on every turn: no client explicit-search
    // stripping, one-turn toggle flip, or /api/search initiation. The
    // server semantic router interprets the directive within the toggle;
    // the coarse device region rides along only when web is not off.
    await page.evaluate(() => window.setWebSearchMode('off'));
    await submit('Use web search');
    await expect(page.locator('.assistant-message-text').last()).toContainText('What would you like me to look up?');
    expect(chats.at(-1)?.message).toBe('Use web search');
    expect(chats.at(-1)?.webMode).toBe('off');
    expect(chats.at(-1)?.preferences.deviceRegion).toBeUndefined();
    expect(searches).toHaveLength(0);
    await submit('Use web search for the latest CPI figures');
    expect(chats.at(-1)?.message).toBe('Use web search for the latest CPI figures');
    expect(chats.at(-1)?.webMode).toBe('off');
    expect(chats.at(-1)?.preferences.deviceRegion).toBeUndefined();
    expect(chats.at(-1)?.userLocation).toBeUndefined();
    expect(await page.evaluate(() => window.getWebSearchMode())).toBe('off');
    expect(searches).toHaveLength(0);

    await submit('Hello Jarvis, how are you doing?');
    expect(chats.at(-1)?.message).toBe('Hello Jarvis, how are you doing?');
    expect(chats.at(-1)?.webMode).toBe('off');
    expect(chats.at(-1)?.preferences.deviceRegion).toBeUndefined();
    expect(searches).toHaveLength(0);

    await submit('Search again');
    expect(chats.at(-1)?.message).toBe('Search again');
    expect(chats.at(-1)?.webMode).toBe('off');
    expect(JSON.stringify(chats.at(-1)?.context || [])).toContain('latest CPI figures');
    expect(await page.evaluate(() => window.getWebSearchMode())).toBe('off');
    expect(searches).toHaveLength(0);

    await page.evaluate(() => { window.setWebSearchMode('auto'); window.JarvisPermissions.setPermissionChoice('geolocation', false); });
    await submit('Surf the web for the latest CPI data');
    expect(chats.at(-1)?.message).toBe('Surf the web for the latest CPI data');
    expect(chats.at(-1)?.webMode).toBe('auto');
    expect(chats.at(-1)?.preferences.deviceRegion).toBeUndefined();
    expect(await page.evaluate(() => window.getWebSearchMode())).toBe('auto');
    expect(searches).toHaveLength(0);
});
for (const scenario of ['reverse lookup unavailable', 'device positioning unavailable', 'location previously turned off']) {
test(`location handoff handles ${scenario}`, async ({ page }) => {
    const payloads = [];
    const searches = [];
    page.on('request', request => {
        if (request.url().endsWith('/api/search') && !request.postDataJSON()?.action) searches.push(request.postDataJSON());
    });
    await page.route('**/api/chat-groq', async route => {
        const body = route.request().postDataJSON();
        if (!body?.stream) return route.fulfill({ json: { success: true, response: 'Coffee shops' } });
        payloads.push(body);
        const done = body.userLocation
            ? { success: true, response: 'Here are coffee shops near you.', completionStatus: 'complete' }
            : { success: true, response: 'I can check near you — share your location to continue.', needsLocation: true, placeRequest: { originalQuery: body.message }, completionStatus: 'complete' };
        await route.fulfill({ contentType: 'text/event-stream', body: `event: done\ndata: ${JSON.stringify(done)}\n\n` });
    });
    await page.evaluate(mode => {
        window.__geoCalls = 0;
        if (mode === 'location previously turned off') {
            localStorage.setItem('jarvis_permission_preferences_v1', JSON.stringify({ geolocation: false }));
            window.__jarvisLastResolvedLocation = { latitude: 12.9716, longitude: 77.5946, label: 'Bengaluru', updatedAt: Date.now() };
        }
        navigator.permissions.query = async () => ({ state: 'granted' });
        navigator.geolocation.getCurrentPosition = (success, fail) => {
            window.__geoCalls++;
            if (mode === 'device positioning unavailable') fail({ code: 2 });
            else success({ coords: { latitude: 12.9716, longitude: 77.5946, accuracy: 18 } });
        };
        const nativeFetch = window.fetch;
        window.fetch = (input, options) => {
            const url = String(input instanceof Request ? input.url : input);
            if (url.includes('reverse')) return Promise.reject(new TypeError('Offline'));
            if (url.includes('freeipapi')) return Promise.resolve(Response.json({ latitude: 12.9716, longitude: 77.5946, cityName: 'Bengaluru', regionName: 'Karnataka', countryName: 'India' }));
            return nativeFetch(input, options);
        };
    }, scenario);
    await page.locator('#text-input').fill('What are the best coffee shops near me?');
    await page.locator('#text-input').press('Enter');
    // Server router asks for location; no GPS call happens before the tap.
    await expect(page.locator('.place-location-chip').last()).toBeVisible();
    expect(payloads).toHaveLength(1);
    expect(payloads[0].userLocation).toBeUndefined();
    expect(await page.evaluate(() => window.__geoCalls)).toBe(0);
    await page.locator('.place-location-chip').last().click();
    {
        // Even when location was turned off before, the explicit chip
        // tap asks the browser again and resumes the original turn.
        await expect(page.locator('.assistant-message-text').last()).toContainText('Here are coffee shops near you.');
        expect(payloads).toHaveLength(2);
        const payload = payloads.at(-1);
        expect(payload.message).toBe('What are the best coffee shops near me?');
        expect(payload.userLocation.latitude).toBeCloseTo(12.9716, 3);
        expect(payload.userLocation.longitude).toBeCloseTo(77.5946, 3);
        expect(payload.userLocation.approximate).toBe(scenario === 'device positioning unavailable');
        // Coordinate privacy: when reverse lookup fails the label stays
        // empty — raw coordinates are never used as a place label.
        if (scenario === 'device positioning unavailable') {
            expect(payload.userLocation.label).toContain('Bengaluru');
        } else {
            expect(payload.userLocation.label).toBe('');
        }
    }
    expect(searches).toHaveLength(0);
});
}
});

test.describe('structured retry interception', () => {
// WebKit service-worker fetch handling can bypass page.route for the
// streamed fixture; block SWs so interception is deterministic.
test.use({ serviceWorkers: 'block' });
test('structured retryable dead end retries once and preserves sources; honest unavailable does not', async ({ page }) => {
    const source = { id: 1, title: 'Orbital Telescope Source', url: 'https://example.org/telescope' };
    let streamCalls = 0;
    let recoveryCalls = 0;
    await page.route('**/api/chat-groq', route => {
        const body = route.request().postDataJSON();
        if (!body.stream) {
            recoveryCalls++;
            return route.fulfill({ json: { success: true, response: 'Recovered verified answer. [1]',
                sources: [], answerStatus: 'complete', completionStatus: 'complete',
                provenance: 'web_grounded', verified: true } });
        }
        streamCalls++;
        const payload = streamCalls === 1
            ? { success: true, response: 'The answer service is temporarily unavailable. Please retry in a moment.',
                sources: [source], answerStatus: 'unavailable', completionStatus: 'unavailable',
                retryable: true, failureCode: 'research_unavailable', provenance: 'synthesis_fallback', verified: false }
            : { success: true, response: 'No qualifying search results directly answered the question.',
                sources: [], answerStatus: 'unavailable', completionStatus: 'unavailable',
                retryable: false, provenance: 'no_sources', verified: false };
        return route.fulfill({ contentType: 'text/event-stream',
            body: `event: sources\ndata: ${JSON.stringify({ sources: payload.sources })}\n\nevent: delta\ndata: ${JSON.stringify({ text: payload.response })}\n\nevent: done\ndata: ${JSON.stringify(payload)}\n\n` });
    });
    await page.locator('#text-input').fill('Latest orbital telescope research updates');
    await page.locator('#text-input').press('Enter');
    await expect.poll(() => recoveryCalls, { timeout: 15000 }).toBe(1);
    await expect(page.locator('.assistant-message-text').last()).toContainText('Recovered verified answer.', { timeout: 15000 });
    await expect(page.locator('.sources-toggle').last()).toContainText('Sources');
    await page.locator('.sources-toggle').last().click();
    await expect(page.locator('.research-source-link').last()).toContainText('Orbital Telescope Source');
    expect(streamCalls).toBe(1);
    expect(recoveryCalls).toBe(1);

    await page.locator('#text-input').fill('Latest telescope calibration updates');
    await page.locator('#text-input').press('Enter');
    await expect(page.locator('.assistant-message-text').last()).toContainText('No qualifying search results');
    // Honest evidence unavailable earns no automatic second generation.
    await page.waitForTimeout(1500);
    expect(streamCalls).toBe(2);
    expect(recoveryCalls).toBe(1);
});
});
