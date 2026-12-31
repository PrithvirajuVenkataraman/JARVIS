import { test, expect } from '@playwright/test';

test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
    await page.route('https://**/*', route => route.abort());
    await page.goto('/'); await page.waitForFunction(() => window.__jarvisModernReady);
});

for (const width of [320, 390, 768, 1024, 1440]) test(`reduced-motion interface and readable composer at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
    await page.evaluate(() => window.setWebSearchMode('force'));
    await expect(page.locator('#web-search-toggle-btn .web-search-icon-google')).toBeVisible();
    expect(await page.locator('.composer-web-outline').evaluate(element => getComputedStyle(element).animationName)).toBe('none');
    await page.locator('#composer-plus-btn').click();
    await expect(page.locator('#composer-actions-menu')).toBeVisible();
    expect(await page.evaluate(() => document.getAnimations().filter(animation => ['running', 'pending'].includes(animation.playState)).length)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const send = await page.locator('#send-message-btn').boundingBox();
    expect(send.width).toBeGreaterThanOrEqual(44); expect(send.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: info.outputPath(`static-${width}.png`), fullPage: true });
});

test('failed evidence retrieval finishes honestly without making a fallback chat generation', async ({ page }) => {
    let generations = 0, searches = 0;
    page.on('request', request => {
        if (request.url().endsWith('/api/search') && !request.postDataJSON()?.action) searches++;
        if (request.url().endsWith('/api/chat-groq') && request.postDataJSON()?.stream) generations++;
    });
    await page.route('**/api/chat-groq', route => {
        const payload = route.request().postDataJSON();
        if (!payload.stream) return route.fulfill({ json: { success: true, response: 'Performer company' } });
        expect(payload.webMode).toBe('force');
        return route.fulfill({ contentType: 'text/event-stream', body: `event: status\ndata: ${JSON.stringify({ state: 'SEARCHING', stage: 'searching', label: 'Searching…' })}\n\nevent: done\ndata: ${JSON.stringify({ response: 'I could not verify that from live sources; search is unavailable right now.', sources: [], answerStatus: 'unavailable', verified: false, provenance: 'no_sources' })}\n\n` });
    });
    await page.evaluate(() => window.setWebSearchMode('force'));
    await page.locator('#text-input').fill('Does the performer own a production company?'); await page.locator('#text-input').press('Enter');
    await expect(page.locator('.assistant-message-text').last()).toContainText(/could not finish|could not verify|could not complete|unavailable/i);
    await expect(page.locator('#request-status')).toHaveText('An answer was unavailable. Use Regenerate to retry.');
    expect(searches).toBe(0); expect(generations).toBe(1);
});

test('live research remains active beyond the generic interaction watchdog', async ({ page }) => {
    await page.evaluate(() => {
        window.__researchRequests = 0;
        window.__searchRequests = 0;
        const original = window.fetch.bind(window);
        window.fetch = async (input, init) => {
            const url = new URL(typeof input === 'string' ? input : input.url, location.href);
            if (url.pathname === '/api/search') window.__searchRequests++;
            if (url.pathname !== '/api/chat-groq') return original(input, init);
            const payload = JSON.parse(init.body);
            if (!payload.stream) return Response.json({ success: true, response: 'Observatory date' });
            window.__researchRequests++;
            return new Response(new ReadableStream({ async start(controller) {
                const send = (event, data) => controller.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
                send('status', { state: 'SEARCHING', stage: 'searching', label: 'Searching…' });
                await new Promise(resolve => window.addEventListener('test:release-research', resolve, { once: true }));
                send('done', { response: 'The available sources could not establish the exact date.', sources: [], answerStatus: 'unavailable', verified: false, provenance: 'no_sources' });
                controller.close();
            } }), { headers: { 'content-type': 'text/event-stream' } });
        };
    });
    await page.clock.install();
    try {
        await page.evaluate(() => window.setWebSearchMode('force'));
        await page.evaluate(() => { window.__testSubmission = window.sendTextInput({ text: 'On what date did the observatory open?', source: 'text' }); });
        await expect.poll(() => page.evaluate(() => window.__researchRequests)).toBe(1);
        await page.clock.fastForward(36000);
        expect(await page.evaluate(() => window.JarvisInteractionState.getSnapshot().state)).toBe('SEARCHING');
        await expect(page.locator('.research-dossier-bar .research-phase-active')).toBeVisible();
        await expect(page.locator('.streaming-placeholder:visible, .thinking-process-card.is-active:visible, #chat-thinking-indicator:visible, #chat-synthesizing-blinker:visible')).toHaveCount(0);
        expect(await page.evaluate(() => window.__researchRequests)).toBe(1);
    } finally { await page.evaluate(() => window.dispatchEvent(new Event('test:release-research'))); }
    await expect(page.locator('.assistant-message-text').last()).toContainText('could not establish the exact date');
    expect(await page.evaluate(() => window.__researchRequests)).toBe(1);
    expect(await page.evaluate(() => window.__searchRequests)).toBe(0);
});

test('stopping a pending live search ends the submission without starting another request', async ({ page }) => {
    await page.evaluate(() => {
        window.__researchRequests = 0;
        window.__searchRequests = 0;
        const original = window.fetch.bind(window);
        window.fetch = async (input, init) => {
            const url = new URL(typeof input === 'string' ? input : input.url, location.href);
            if (url.pathname === '/api/search') window.__searchRequests++;
            if (url.pathname !== '/api/chat-groq') return original(input, init);
            const payload = JSON.parse(init.body);
            if (!payload.stream) return Response.json({ success: true, response: 'Observatory date' });
            window.__researchRequests++;
            return new Response(new ReadableStream({ async start(controller) {
                const send = (event, data) => controller.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
                send('status', { state: 'SEARCHING', stage: 'searching', label: 'Searching…' });
                await new Promise(resolve => window.addEventListener('test:release-research', resolve, { once: true }));
                try { send('done', { response: 'Unexpected retry', sources: [], completionStatus: 'complete' }); controller.close(); } catch {}
            } }), { headers: { 'content-type': 'text/event-stream' } });
        };
    });
    try {
        await page.evaluate(() => window.setWebSearchMode('force'));
        await page.evaluate(() => { window.__testSubmission = window.sendTextInput({ text: 'On what date did the observatory open?', source: 'text' }); });
        await expect.poll(() => page.evaluate(() => window.__researchRequests)).toBe(1);
        await page.evaluate(() => window.stopActiveGeneration('manual'));
        await expect(page.locator('#request-status')).toHaveText('Response stopped.');
    } finally { await page.evaluate(() => window.dispatchEvent(new Event('test:release-research'))); }
    await page.evaluate(() => window.__testSubmission);
    expect(await page.evaluate(() => window.__researchRequests + window.__searchRequests)).toBe(1);
    expect((await page.locator('.assistant-message-text').allTextContents()).join(' ')).not.toContain('Unexpected retry');
});

test('unverified source links remain available without a second ungrounded answer request', async ({ page }) => {
    let generations = 0, searches = 0;
    page.on('request', request => {
        if (request.url().endsWith('/api/search') && !request.postDataJSON()?.action) searches++;
        if (request.url().endsWith('/api/chat-groq') && request.postDataJSON()?.stream) generations++;
    });
    await page.route('**/api/chat-groq', route => {
        const payload = route.request().postDataJSON();
        if (!payload.stream) return route.fulfill({ json: { success: true, response: 'Harbor Robotics CEO' } });
        const source = { id: 1, title: 'Related company report', url: 'https://example.com/report', description: 'The company released a report.' };
        const content = 'I couldn’t verify the current officeholder from the sources available.';
        return route.fulfill({ contentType: 'text/event-stream', body: `event: status\ndata: ${JSON.stringify({ state: 'SEARCHING', stage: 'searching', label: 'Searching…' })}\n\nevent: sources\ndata: ${JSON.stringify({ sources: [source] })}\n\nevent: done\ndata: ${JSON.stringify({ response: content, sources: [source], answerStatus: 'unavailable', verified: false, provenance: 'synthesis_fallback' })}\n\n` });
    });
    await page.evaluate(() => window.setWebSearchMode('force'));
    await page.locator('#text-input').fill('Who is the current CEO of Harbor Robotics?');
    await page.locator('#text-input').press('Enter');
    await expect(page.locator('.assistant-message-text').last()).toContainText('I couldn’t verify the current officeholder');
    await expect(page.locator('#request-status')).toHaveText('An answer was unavailable. Use Regenerate to retry.');
    await expect(page.locator('.research-source-link')).toHaveCount(1);
    expect(searches).toBe(0);
    expect(generations).toBe(1);
});

test('a hybrid explanation can finish from model knowledge when live verification is unavailable', async ({ page }) => {
    let generations = 0, searches = 0;
    page.on('request', request => {
        if (request.url().endsWith('/api/search') && !request.postDataJSON()?.action) searches++;
        if (request.url().endsWith('/api/chat-groq') && request.postDataJSON()?.stream) generations++;
    });
    const content = '**General knowledge (live verification unavailable)**\n\nA lens focuses light by refraction.';
    await page.route('**/api/chat-groq', route => {
        const payload = route.request().postDataJSON();
        if (!payload.stream) return route.fulfill({ json: { success: true, response: 'Refraction explanation' } });
        expect(payload.webMode).toBe('force');
        expect(payload.preferences.webMode).toBe('force');
        expect(payload).not.toHaveProperty('hybridLiveGrounded');
        return route.fulfill({ contentType: 'text/event-stream', body: `event: status\ndata: ${JSON.stringify({ state: 'SEARCHING', stage: 'searching', label: 'Searching…' })}\n\nevent: done\ndata: ${JSON.stringify({ response: content, sources: [], verified: false, provenance: 'model_knowledge', completionStatus: 'complete' })}\n\n` });
    });
    await page.evaluate(() => window.setWebSearchMode('force'));
    await page.locator('#text-input').fill('How does a lens focus light?');
    await page.locator('#text-input').press('Enter');
    await expect(page.locator('.assistant-message-text').last()).toContainText('A lens focuses light by refraction.');
    expect(await page.evaluate(() => window.JarvisInteractionState.isBusy())).toBe(false);
    expect(searches).toBe(0);
    expect(generations).toBe(1);
});

test('partial factual answers retain uncertainty and source references without simulated typing', async ({ page }) => {
    const content = 'The performer is credited as a singer. [1]\n\nStill unverified: ownership of a production company.';
    let searches = 0;
    page.on('request', request => { if (request.url().endsWith('/api/search') && !request.postDataJSON()?.action) searches++; });
    await page.route('**/api/chat-groq', route => {
        const payload = route.request().postDataJSON();
        if (!payload.stream) return route.fulfill({ json: { success: true, response: 'Rowan Vale' } });
        const source = { id: 1, title: 'Performer credits', url: 'https://example.com/credits', description: 'The performer is credited as a singer on the official credits page.' };
        return route.fulfill({ contentType: 'text/event-stream', body: `event: status\ndata: ${JSON.stringify({ state: 'SEARCHING', stage: 'searching', label: 'Searching…' })}\n\nevent: sources\ndata: ${JSON.stringify({ sources: [source] })}\n\nevent: done\ndata: ${JSON.stringify({ response: content, sources: [source], answerStatus: 'partial', verified: false, provenance: 'web_grounded', verificationScope: 'retrieved_passages' })}\n\n` });
    });
    await page.evaluate(() => window.setWebSearchMode('force'));
    await page.locator('#text-input').fill('What does singer Rowan Vale do and which businesses does Rowan Vale own?'); await page.locator('#text-input').press('Enter');
    await expect(page.locator('.assistant-message-text').last()).toContainText('Still unverified: ownership');
    expect(await page.evaluate(() => document.getAnimations().filter(animation => animation.playState === 'running').length)).toBe(0);
    expect(searches).toBe(0);
});

for (const webMode of ['auto', 'force']) {
    test(`officeholder and earlier work follow-up retain context in ${webMode} mode`, async ({ page }) => {
        const office = 'Who is the current mayor of New Harbor?';
        const followup = 'What was that person doing before?';
        const answer = 'As of 16 December 2026, A. Mira Vale is the Mayor of New Harbor. [1]';
        const career = 'Before taking office, A. Mira Vale taught at a public school. [1]';
        const source = { id: 1, title: 'New Harbor mayor’s profile', url: 'https://newharbor.example.org/mayor' };
        const requests = [];
        let searches = 0;
        page.on('request', request => { if (request.url().endsWith('/api/search') && !request.postDataJSON()?.action) searches++; });
        await page.evaluate(mode => window.setWebSearchMode(mode), webMode);
        await page.route('**/api/chat-groq', async route => {
            const body = route.request().postDataJSON();
            if (!body?.stream || body?.intent === 'chat_title') return route.fulfill({ json: { success: true, response: 'New Harbor mayor' } });
            requests.push(body);
            const text = requests.length === 1 ? answer : career;
            return route.fulfill({ contentType: 'text/event-stream', body: `event: status\ndata: ${JSON.stringify({ state: 'SEARCHING', stage: 'searching', label: 'Searching…' })}\n\nevent: sources\ndata: ${JSON.stringify({ sources: [source] })}\n\nevent: done\ndata: ${JSON.stringify({ success: true, response: text, sources: [source], answerStatus: 'complete', verified: true, provenance: 'web_grounded', completionStatus: 'complete' })}\n\n` });
        });
        const input = page.locator('#text-input');
        const submit = async text => { await input.fill(text); await input.press('Enter'); };
        await submit(office);
        await expect(page.locator('.assistant-message-text').last()).toContainText('A. Mira Vale is the Mayor');
        await submit(followup);
        await expect(page.locator('.assistant-message-text').last()).toContainText('taught at a public school');
        expect(requests).toHaveLength(2);
        const [first, second] = requests;
        // Both modes send the raw turn plus the toggle verbatim to the
        // chat endpoint; the server semantic router decides retrieval.
        expect(first.webMode).toBe(webMode);
        expect(second.webMode).toBe(webMode);
        expect(first.message).toBe(office);
        expect(second.message).toBe(followup);
        expect(JSON.stringify(second.context)).toContain('A. Mira Vale is the Mayor');
        expect(searches).toBe(0);
    });
}
