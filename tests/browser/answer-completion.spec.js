import { test, expect } from '@playwright/test';

test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
    await page.route('https://**/*', route => route.abort());
    await page.goto('/');
    await page.waitForFunction(() => window.__jarvisModernReady);
});

for (const mode of ['off', 'force']) test(`explanation uses ${mode === 'force' ? 'model and RAG' : 'model knowledge'} and settles an open stream`, async ({ page }) => {
    await page.evaluate(mode => {
        window.setWebSearchMode(mode);
        window.completionRequests = [];
        const original = window.fetch.bind(window);
        window.fetch = async (input, init) => {
            const url = new URL(typeof input === 'string' ? input : input.url, location.href);
            if (!/\/api\/(?:search|chat-groq)$/.test(url.pathname)) return original(input, init);
            const payload = JSON.parse(init.body);
            window.completionRequests.push({ endpoint: url.pathname, payload });
            if (!payload.stream) return Response.json({ success: true, response: 'Motor explanation' });
            const sources = payload.webMode === 'force' ? Array.from({ length: 6 }, (_, index) => ({ id: index + 1,
                title: `Motor reference ${index + 1}`, url: `https://science.example.com/motor/${index + 1}`, snippet: 'An electric motor converts electrical energy into mechanical motion.' })) : [];
            return new Response(new ReadableStream({ start(controller) {
                const send = (event, data) => controller.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
                if (sources.length) send('sources', { sources });
                send('delta', { text: 'An electric motor converts electrical energy into mechanical motion.' });
                // Delayed source metadata must not return the visible answer to Reading.
                send('status', { state: 'SEARCHING', label: 'Reading sources...' });
                if (sources.length) send('sources', { sources });
                window.finishExplanation = () => {
                    send('done', { response: 'An electric motor converts electrical energy into mechanical motion.', sources, completionStatus: 'complete', modelUsed: 'fixture' });
                    send('status', { state: 'SEARCHING', label: 'Late reading...' });
                };
            }, cancel() { window.explanationCancelled = true; return new Promise(() => {}); } }), { headers: { 'content-type': 'text/event-stream' } });
        };
    }, mode);
    await page.evaluate(() => { window.explanationSubmission = window.sendTextInput({ text: 'How does an electric motor work?', source: 'text' }); });
    await expect(page.locator('.assistant-message-text').last()).toContainText('mechanical motion');
    await expect(page.locator('.research-status-pulse')).toHaveCount(0);
    if (mode === 'force') await expect(page.locator('.research-status-header').last()).toContainText('6 Sources Consulted');
    await page.evaluate(() => window.finishExplanation());
    await page.evaluate(() => window.explanationSubmission);
    expect(await page.evaluate(() => window.JarvisInteractionState.isBusy())).toBe(false);
    expect(await page.evaluate(() => window.explanationCancelled)).toBe(true);
    await expect(page.locator('#chat-thinking-indicator')).toHaveCount(0);
    await expect(page.locator('.research-status-pulse')).toHaveCount(0);
    const requests = await page.evaluate(() => window.completionRequests.filter(item => item.payload.stream));
    expect(requests).toHaveLength(1);
    expect(requests[0].endpoint).toBe('/api/chat-groq');
    expect(requests[0].payload.webMode).toBe(mode);
    expect(requests[0].payload.preferences.webMode).toBe(mode);
    expect(requests[0].payload).not.toHaveProperty('hybridLiveGrounded');
    expect(await page.evaluate(() => window.completionRequests.every(item => item.endpoint === '/api/chat-groq'))).toBe(true);
});

test('source-only news finishes through research without launching another model request', async ({ page }) => {
    let searches = 0, generations = 0;
    page.on('request', request => {
        if (request.url().endsWith('/api/search') && !request.postDataJSON()?.action) searches++;
        if (request.url().endsWith('/api/chat-groq') && request.postDataJSON()?.stream) generations++;
    });
    await page.route('**/api/chat-groq', route => {
        const payload = route.request().postDataJSON();
        if (!payload.stream) return route.fulfill({ json: { success: true, response: 'Telescope research' } });
        expect(payload.webMode).toBe('force');
        expect(payload.message).toBe('Latest telescope research findings, sources only');
        const sources = [{ id: 1, title: 'Telescope research finding', url: 'https://science.example.com/finding', snippet: 'A reference-star calibration reduced detector noise in a laboratory study.' }];
        return route.fulfill({ contentType: 'text/event-stream', body: `event: status\ndata: ${JSON.stringify({ state: 'SEARCHING', stage: 'searching', label: 'Searching…' })}\n\nevent: sources\ndata: ${JSON.stringify({ sources })}\n\nevent: done\ndata: ${JSON.stringify({ response: 'A laboratory study reported reduced detector noise. [1]', sources, answerStatus: 'complete', verified: true, provenance: 'web_grounded', completionStatus: 'complete' })}\n\n` });
    });
    await page.evaluate(() => window.setWebSearchMode('force'));
    await page.evaluate(() => { window.researchSubmission = window.sendTextInput({ text: 'Latest telescope research findings, sources only', source: 'text' }); });
    await expect(page.locator('.assistant-message-text').last()).toContainText('reduced detector noise');
    await page.evaluate(() => window.researchSubmission);
    expect(await page.evaluate(() => window.JarvisInteractionState.isBusy())).toBe(false);
    await expect(page.locator('.research-status-pulse')).toHaveCount(0);
    expect(searches).toBe(0);
    expect(generations).toBe(1);
});

test('empty stream automatically recovers once using the same request', async ({ page }) => {
    let streamed = 0, recovered = 0, original;
    await page.route('**/api/chat-groq', async route => {
        const payload = route.request().postDataJSON();
        if (payload.message !== 'Explain why the sky looks blue.') {
            return route.fulfill({ json: { success: true, response: 'A chat title' } });
        }
        if (payload.stream) {
            streamed++; original = payload;
            return route.fulfill({ contentType: 'text/event-stream', body: 'event: ping\ndata: {}\n\n' });
        }
        recovered++;
        expect(payload.webMode).toBe(original.webMode);
        expect(payload.preferences.selectedModel).toBe(original.preferences.selectedModel);
        return route.fulfill({ json: { success: true, response: 'Air molecules scatter blue light more than red light.', completionStatus: 'complete' } });
    });
    await page.evaluate(() => window.setWebSearchMode('off'));
    await page.evaluate(() => { window.recoverySubmission = window.sendTextInput({ text: 'Explain why the sky looks blue.', source: 'text' }); });
    await expect(page.locator('.assistant-message-text').last()).toContainText('Air molecules scatter blue light');
    await page.evaluate(() => window.recoverySubmission);
    expect(streamed).toBe(1);
    expect(recovered).toBe(1);
    await expect(page.locator('.assistant-message-interrupted, .response-terminal-error')).toHaveCount(0);
});

test('if both transports fail, show one retry surface, not a synthetic answer', async ({ page }) => {
    let attempts = 0;
    await page.route('**/api/chat-groq', route => {
        const payload = route.request().postDataJSON();
        if (payload.message !== 'Explain why the sky looks blue.') return route.fulfill({ json: { success: true, response: 'A chat title' } });
        attempts++;
        return payload.stream
            ? route.fulfill({ contentType: 'text/event-stream', body: 'event: ping\ndata: {}\n\n' })
            : route.fulfill({ status: 503, json: { error: { code: 'service_unavailable', message: 'Service unavailable' } } });
    });
    await page.evaluate(() => window.setWebSearchMode('off'));
    await page.evaluate(() => { window.recoverySubmission = window.sendTextInput({ text: 'Explain why the sky looks blue.', source: 'text' }); });
    await expect(page.locator('.response-terminal-retry')).toHaveCount(1);
    await page.evaluate(() => window.recoverySubmission);
    expect(attempts).toBe(2);
    await expect(page.locator('.assistant-message-interrupted')).toHaveCount(0);
});

test('welcome screen keeps a minimal headline, shortcuts and the composer', async ({ page }) => {
    await expect(page.getByRole('heading', { name: 'What can I help you with?' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Audit an answer', exact: true })).toBeVisible();
    await expect(page.locator('#text-input')).toBeVisible();
    await expect(page.locator('.positioning-eyebrow, .positioning-sub, .positioning-limits')).toHaveCount(0);
    for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
        await page.setViewportSize(viewport);
        const heading = await page.locator('#positioning-title').boundingBox();
        const composer = await page.locator('#input-bar-inner').boundingBox();
        expect(heading.y + heading.height).toBeLessThan(composer.y);
        expect(composer.y + composer.height).toBeLessThanOrEqual(viewport.height);
    }
});

test('partial stream remains visible when the bounded automatic recovery fails', async ({ page }) => {
    let requests = 0;
    await page.route('**/api/chat-groq', route => {
        const payload = route.request().postDataJSON();
        if (payload.message !== 'Explain why leaves change color.') return route.fulfill({ json: { success: true, response: 'A chat title' } });
        requests++;
        if (!payload.stream) return route.fulfill({ status: 503, json: { error: { code: 'service_unavailable' } } });
        return route.fulfill({ contentType: 'text/event-stream', body: 'event: delta\ndata: {"text":"Leaves contain chlorophyll."}\n\n' });
    });
    await page.evaluate(() => window.setWebSearchMode('off'));
    await page.evaluate(() => { window.recoverySubmission = window.sendTextInput({ text: 'Explain why leaves change color.', source: 'text' }); });
    await expect(page.locator('.assistant-message-text').last()).toContainText('Leaves contain chlorophyll.');
    await page.evaluate(() => window.recoverySubmission);
    expect(requests).toBe(2);
    await expect(page.locator('.assistant-message-interrupted')).toHaveCount(1);
});

test('partial stream is replaced in the same row only by a complete recovered answer', async ({ page }) => {
    let attempts = 0;
    await page.route('**/api/chat-groq', route => {
        const payload = route.request().postDataJSON();
        if (payload.message !== 'Explain why a glass prism bends light.') return route.fulfill({ json: { success: true, response: 'A chat title' } });
        attempts++;
        return payload.stream
            ? route.fulfill({ contentType: 'text/event-stream', body: 'event: delta\ndata: {"text":"A glass prism bends light."}\n\n' })
            : route.fulfill({ json: { success: true, response: 'Light refracts at the surface of a prism because its speed changes.', completionStatus: 'complete' } });
    });
    await page.evaluate(() => window.setWebSearchMode('off'));
    await page.evaluate(() => { window.recoverySubmission = window.sendTextInput({ text: 'Explain why a glass prism bends light.', source: 'text' }); });
    await expect(page.locator('.assistant-message-text').last()).toContainText('Light refracts at the surface');
    await page.evaluate(() => window.recoverySubmission);
    expect(attempts).toBe(2);
    await expect(page.locator('.assistant-message-interrupted')).toHaveCount(0);
});
