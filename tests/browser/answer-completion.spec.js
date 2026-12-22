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
            const sources = payload.hybridLiveGrounded ? Array.from({ length: 6 }, (_, index) => ({ id: index + 1,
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
    expect(requests[0].payload.hybridLiveGrounded).toBe(mode === 'force');
});

test('source-only news finishes through research without launching another model request', async ({ page }) => {
    let searches = 0, generations = 0;
    page.on('request', request => { if (request.url().endsWith('/api/chat-groq') && request.postDataJSON()?.stream) generations++; });
    await page.route('**/api/search', route => {
        const payload = route.request().postDataJSON();
        if (payload.action) return route.fulfill({ json: { success: true, entity: null } });
        searches++;
        const sources = [{ id: 1, title: 'Telescope research finding', url: 'https://science.example.com/finding', snippet: 'A reference-star calibration reduced detector noise in a laboratory study.' }];
        return route.fulfill({ contentType: 'text/event-stream', body: `event: sources\ndata: ${JSON.stringify({ sources })}\n\nevent: done\ndata: ${JSON.stringify({ content: 'A laboratory study reported reduced detector noise. [1]', sources, answerStatus: 'complete', verified: true, provenance: 'web_grounded' })}\n\n` });
    });
    await page.evaluate(() => window.setWebSearchMode('force'));
    await page.evaluate(() => { window.researchSubmission = window.sendTextInput({ text: 'Latest telescope research findings, sources only', source: 'text' }); });
    await expect(page.locator('.assistant-message-text').last()).toContainText('reduced detector noise');
    await page.evaluate(() => window.researchSubmission);
    expect(await page.evaluate(() => window.JarvisInteractionState.isBusy())).toBe(false);
    await expect(page.locator('.research-status-pulse')).toHaveCount(0);
    expect(searches).toBe(1);
    expect(generations).toBe(0);
});
