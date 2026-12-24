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
    await expect(page.locator('#composer-web-search-active')).toBeVisible();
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
    page.on('request', request => { if (request.url().endsWith('/api/chat-groq') && request.postDataJSON()?.stream) generations++; });
    await page.route('**/api/search', route => {
        if (route.request().postDataJSON()?.action) return route.fulfill({ json: { success: true, entity: null } });
        searches++;
        return route.fulfill({ status: 503, json: { success: false, error: { message: 'Search unavailable' } } });
    });
    await page.evaluate(() => window.setWebSearchMode('force'));
    await page.locator('#text-input').fill('Does the performer own a production company?'); await page.locator('#text-input').press('Enter');
    await expect(page.locator('.assistant-message-text').last()).toContainText(/could not finish|could not verify|could not complete|unavailable/i);
    await expect(page.locator('#request-status')).toHaveText('An answer was unavailable. Use Regenerate to retry.');
    expect(searches).toBe(1); expect(generations).toBe(0);
});

test('live research remains active beyond the generic interaction watchdog', async ({ page }) => {
    let searches = 0;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/search', async route => {
        if (route.request().postDataJSON()?.action) return route.fulfill({ json: { success: true, entity: null } });
        searches++;
        await gate;
        return route.fulfill({ contentType: 'text/event-stream', body: `event: done\ndata: ${JSON.stringify({ content: 'The available sources could not establish the exact date.', sources: [], answerStatus: 'unavailable', verified: false })}\n\n` });
    });
    await page.clock.install();
    try {
        await page.evaluate(() => window.setWebSearchMode('force'));
        await page.evaluate(() => { window.__testSubmission = window.sendTextInput({ text: 'On what date did the observatory open?', source: 'text' }); });
        await expect.poll(() => searches).toBe(1);
        await page.clock.fastForward(36000);
        expect(await page.evaluate(() => window.JarvisInteractionState.getSnapshot().state)).toBe('SEARCHING');
        expect(searches).toBe(1);
    } finally { release(); }
    await expect(page.locator('.assistant-message-text').last()).toContainText('could not establish the exact date');
    expect(searches).toBe(1);
});

test('stopping a pending live search ends the submission without starting another request', async ({ page }) => {
    let searches = 0, generations = 0;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/chat-groq', async route => {
        if (route.request().postDataJSON()?.stream) generations++;
        return route.fulfill({ json: { success: true, response: 'Unexpected retry' } });
    });
    await page.route('**/api/search', async route => {
        if (route.request().postDataJSON()?.action) return route.fulfill({ json: { success: true, entity: null } });
        searches++;
        await gate;
        return route.abort().catch(() => {});
    });
    try {
        await page.evaluate(() => window.setWebSearchMode('force'));
        await page.evaluate(() => { window.__testSubmission = window.sendTextInput({ text: 'On what date did the observatory open?', source: 'text' }); });
        await expect.poll(() => searches).toBe(1);
        await page.evaluate(() => window.stopActiveGeneration('manual'));
        await expect(page.locator('#request-status')).toHaveText('Response stopped.');
    } finally { release(); }
    await page.evaluate(() => window.__testSubmission);
    expect(searches + generations).toBe(1);
    expect((await page.locator('.assistant-message-text').allTextContents()).join(' ')).not.toContain('Unexpected retry');
});

test('unverified source links remain available without a second ungrounded answer request', async ({ page }) => {
    let generations = 0;
    page.on('request', request => { if (request.url().endsWith('/api/chat-groq') && request.postDataJSON()?.stream) generations++; });
    await page.route('**/api/search', route => {
        if (route.request().postDataJSON()?.action) return route.fulfill({ json: { success: true, entity: null } });
        const source = { id: 1, title: 'Related company report', url: 'https://example.com/report', description: 'The company released a report.' };
        const content = 'I couldn’t verify the current officeholder from the sources available.';
        return route.fulfill({ contentType: 'text/event-stream', body: `event: sources\ndata: ${JSON.stringify({ sources: [source] })}\n\nevent: done\ndata: ${JSON.stringify({ content, sources: [source], answerStatus: 'unavailable', verified: false, provenance: 'synthesis_fallback' })}\n\n` });
    });
    await page.evaluate(() => window.setWebSearchMode('force'));
    await page.locator('#text-input').fill('Who is the current CEO of Harbor Robotics?');
    await page.locator('#text-input').press('Enter');
    await expect(page.locator('.assistant-message-text').last()).toContainText('I couldn’t verify the current officeholder');
    await expect(page.locator('#request-status')).toHaveText('An answer was unavailable. Use Regenerate to retry.');
    expect(generations).toBe(0);
});

test('a hybrid explanation can finish from model knowledge when live verification is unavailable', async ({ page }) => {
    let generations = 0;
    page.on('request', request => { if (request.url().endsWith('/api/chat-groq') && request.postDataJSON()?.stream) generations++; });
    const content = '**General knowledge (live verification unavailable)**\n\nA lens focuses light by refraction.';
    await page.route('**/api/chat-groq', route => {
        const payload = route.request().postDataJSON();
        if (!payload.stream) return route.fulfill({ json: { success: true, response: 'Refraction explanation' } });
        expect(payload.hybridLiveGrounded).toBe(true);
        return route.fulfill({ contentType: 'text/event-stream', body: `event: done\ndata: ${JSON.stringify({ response: content, sources: [], verified: false, provenance: 'model_knowledge', completionStatus: 'complete' })}\n\n` });
    });
    await page.evaluate(() => window.setWebSearchMode('force'));
    await page.locator('#text-input').fill('How does a lens focus light?');
    await page.locator('#text-input').press('Enter');
    await expect(page.locator('.assistant-message-text').last()).toContainText('A lens focuses light by refraction.');
    expect(await page.evaluate(() => window.JarvisInteractionState.isBusy())).toBe(false);
    expect(generations).toBe(1);
});

test('partial factual answers retain uncertainty and source references without simulated typing', async ({ page }) => {
    const content = 'The performer is credited as a singer. [1]\n\nStill unverified: ownership of a production company.';
    await page.route('**/api/search', route => {
        if (route.request().postDataJSON()?.action) return route.fulfill({ json: { success: true, entity: null } });
        const source = { id: 1, title: 'Performer credits', url: 'https://example.com/credits', description: 'The performer is credited as a singer on the official credits page.' };
        return route.fulfill({ contentType: 'text/event-stream', body: `event: sources\ndata: ${JSON.stringify({ sources: [source] })}\n\nevent: done\ndata: ${JSON.stringify({ content, sources: [source], answerStatus: 'partial', verified: false, provenance: 'web_grounded', verificationScope: 'retrieved_passages' })}\n\n` });
    });
    await page.evaluate(() => window.setWebSearchMode('force'));
    await page.locator('#text-input').fill('What does singer Rowan Vale do and which businesses does Rowan Vale own?'); await page.locator('#text-input').press('Enter');
    await expect(page.locator('.assistant-message-text').last()).toContainText('Still unverified: ownership');
    expect(await page.evaluate(() => document.getAnimations().filter(animation => animation.playState === 'running').length)).toBe(0);
});

for (const webMode of ['auto', 'force']) {
    test(`officeholder and earlier work follow-up retain context in ${webMode} mode`, async ({ page }) => {
        const office = 'Who is the current mayor of New Harbor?';
        const followup = 'What was that person doing before?';
        const answer = 'As of 16 December 2026, A. Mira Vale is the Mayor of New Harbor. [1]';
        const career = 'Before taking office, A. Mira Vale taught at a public school. [1]';
        const source = { id: 1, title: 'New Harbor mayor’s profile', url: 'https://newharbor.example.org/mayor' };
        const requests = [];
        await page.evaluate(mode => window.setWebSearchMode(mode), webMode);
        for (const path of ['chat-groq', 'search']) {
            await page.route(`**/api/${path}`, async route => {
                const body = route.request().postDataJSON();
                if (body?.action || body?.intent === 'chat_title') return route.fulfill({ json: { success: true, response: 'New Harbor mayor' } });
                requests.push({ path, body });
                const text = requests.length === 1 ? answer : career;
                return route.fulfill({ contentType: 'text/event-stream', body: `event: done\ndata: ${JSON.stringify({ success: true, content: text, response: text, sources: [source], answerStatus: 'complete', verified: true, provenance: 'web_grounded', completionStatus: 'complete' })}\n\n` });
            });
        }
        const input = page.locator('#text-input');
        const submit = async text => { await input.fill(text); await input.press('Enter'); };
        await submit(office);
        await expect(page.locator('.assistant-message-text').last()).toContainText('A. Mira Vale is the Mayor');
        await submit(followup);
        await expect(page.locator('.assistant-message-text').last()).toContainText('taught at a public school');
        expect(requests).toHaveLength(2);
        const [first, second] = requests;
        // Current-officeholder questions are live-required in Auto too, so both
        // modes take the verified research (search) path with context retained.
        expect(first.path).toBe('search');
        expect(second.path).toBe(first.path);
        expect(second.body.query || second.body.message).toBe(followup);
        expect(JSON.stringify(second.body.context)).toContain('A. Mira Vale is the Mayor');
    });
}
