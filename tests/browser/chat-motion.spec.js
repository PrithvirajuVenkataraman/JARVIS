import { test, expect } from '@playwright/test';

test.use({ serviceWorkers: 'block', trace: 'on' });
const prompt = 'Explain a concrete example for the frame sampling fixture.';

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
        localStorage.setItem('jarvis_permission_intro_v1', 'true');
        window.motionRequests = [];
        const fetch = window.fetch;
        window.fetch = (url, init) => {
            if (String(url).endsWith('/api/chat-groq') && String(init?.body).includes('frame sampling fixture')) {
                window.motionRequests.push(performance.now());
            }
            return fetch(url, init);
        };
    });
    await page.route('https://**/*', route => route.abort());
    await page.goto('/');
    await page.waitForFunction(() => window.__jarvisModernReady);
});

for (const method of ['Enter', 'Send']) {
    test(`a prompt submitted with ${method} moves while the request is in flight`, async ({ page }, info) => {
        // Keep this request in flight while measuring the prompt. Rendering the
        // separate math/stream fixture can block WebKit's main thread for seconds.
        let releaseResponse;
        const responseReady = new Promise(resolve => { releaseResponse = resolve; });
        await page.route('**/api/chat-groq', async route => {
            if (route.request().postDataJSON()?.message?.includes('frame sampling fixture')) await responseReady;
            await route.continue();
        });
        await page.setViewportSize(method === 'Enter' ? { width: 1100, height: 820 } : { width: 390, height: 844 });
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        const input = page.locator('#text-input');
        await input.fill(prompt);
        const from = await input.boundingBox();
        await page.evaluate(() => {
            window.flight = { frames: [], finished: false };
            const observer = new MutationObserver(() => {
                const overlay = document.querySelector('.prompt-flight');
                if (!overlay) return;
                observer.disconnect();
                // Capture the initial position synchronously, before
                // the animation advances: under CI load the first rAF
                // sample can land >100px into the flight (Q508).
                const initial = overlay.getBoundingClientRect();
                window.flight.frames.push({ time: performance.now(), left: initial.left, top: initial.top });
                const animation = overlay.getAnimations()[0];
                window.flight.duration = animation.effect.getTiming().duration;
                // Slow the visual transition so even a low CI frame rate can capture
                // its path and prove the request starts before it finishes. Pausing
                // and seeking WebKit's animation can strand its finished promise.
                animation.playbackRate = 0.1;
                const sample = time => {
                    if (!overlay.isConnected) return;
                    const { left, top } = overlay.getBoundingClientRect();
                    window.flight.frames.push({ time, left, top });
                    requestAnimationFrame(sample);
                };
                sample(performance.now());
                const cleanup = new MutationObserver(() => {
                    if (overlay.isConnected) return;
                    cleanup.disconnect();
                    window.flight.finished = true;
                    window.flight.endTime = performance.now();
                });
                cleanup.observe(document.body, { childList: true });
            });
            observer.observe(document.body, { childList: true });
        });
        if (method === 'Enter') await input.press('Enter');
        else await page.getByRole('button', { name: 'Send message', exact: true }).click();
        try { await expect.poll(() => page.evaluate(() => window.flight.finished), { timeout: 15000 }).toBe(true); }
        finally { releaseResponse(); }
        const { frames, duration, requestTime, endTime } = await page.evaluate(() => ({ ...window.flight, requestTime: window.motionRequests[0] }));
        await info.attach('prompt-frames', { body: JSON.stringify({ frames, duration, requestTime, endTime }), contentType: 'application/json' });
        const bubble = page.locator('.chat-bubble-user').last();
        await expect(bubble.locator('p')).toHaveText(prompt);
        const to = await bubble.boundingBox();
        expect(duration).toBeGreaterThanOrEqual(250);
        expect(duration).toBeLessThanOrEqual(350);
        expect(frames.length).toBeGreaterThanOrEqual(3);
        expect(Math.abs(frames[0].top - from.y)).toBeLessThan(100);
        expect(Math.abs(frames[0].top - frames.at(-1).top)).toBeGreaterThan(45);
        expect(frames.slice(1, -1).some(frame => Math.abs(frame.top - frames[0].top) > 15 && Math.abs(frame.top - frames.at(-1).top) > 15)).toBe(true);
        // The streamed answer may already have pushed the bubble upward.
        expect(Math.abs(frames.at(-1).left - to.x)).toBeLessThan(14);
        expect(requestTime).toBeLessThan(endTime);
        await expect(input).toHaveValue('');
        await expect(page.locator('.prompt-flight')).toHaveCount(0);
        await expect(page.locator('.chat-row[data-prompt-transition]')).toHaveCount(0);
        expect(await bubble.evaluate(element => getComputedStyle(element.closest('.chat-row')).animationName)).toBe('none');
        await expect(page.locator('.assistant-message-text').last()).toContainText('A final line 🌍.');
        await page.screenshot({ path: info.outputPath('settled-chat.png') });
    });
}

test('network streaming paints structured content in order and retains settled nodes', async ({ page }, info) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => {
        const seen = new Map();
        window.responseMotion = { times: {}, replaced: [], visible: [], sawStop: false };
        const selectors = ['h3', 'p', 'ul li', 'ul ul li', 'ol li', 'blockquote', 'table tbody tr', '.math-display-block', '.math-inline', 'pre'];
        const chat = document.querySelector('#chat-container');
        chat.addEventListener('animationstart', event => {
            if (event.animationName === 'response-enter') window.responseMotion.visible.push(event.target.className);
        });
        const observer = new MutationObserver(() => {
            if (document.getElementById('send-message-btn').getAttribute('aria-label') === 'Stop generating') window.responseMotion.sawStop = true;
            for (const selector of selectors) {
                const node = chat.querySelector(`.assistant-message-text ${selector}`);
                if (!node) continue;
                if (!seen.has(selector)) { seen.set(selector, node); window.responseMotion.times[selector] = performance.now(); }
                else if (node !== seen.get(selector)) window.responseMotion.replaced.push(selector);
            }
        });
        observer.observe(chat, { childList: true, subtree: true, characterData: true });
        observer.observe(document.getElementById('send-message-btn'), { attributes: true, attributeFilter: ['aria-label'] });
    });
    const input = page.locator('#text-input');
    await input.fill(prompt); await input.press('Enter');
    const answer = page.locator('.assistant-message-text').last();
    await expect(answer.locator('h3')).toHaveText('Motion fixture');
    await expect.poll(() => page.evaluate(() => window.responseMotion.sawStop)).toBe(true);
    await expect(answer).toContainText('A final line 🌍.');
    await expect(page.locator('#request-status')).toHaveText('Response finished.');
    // Animation events are delivered on the browser's rendering timeline, which
    // can lag the network completion and DOM mutations on a busy CI runner.
    await expect.poll(() => page.evaluate(() => window.responseMotion.visible)).toEqual(expect.arrayContaining([
        expect.stringMatching(/heading/), expect.stringMatching(/table-wrap/)
    ]));
    const motion = await page.evaluate(() => window.responseMotion);
    // A browser may batch adjacent network chunks into one paint. Equal timestamps
    // still preserve order; node identity and complete content are checked below.
    expect(motion.times['table tbody tr']).toBeGreaterThanOrEqual(motion.times.h3);
    expect(motion.times['.math-display-block']).toBeGreaterThanOrEqual(motion.times['table tbody tr']);
    expect(motion.times.pre).toBeGreaterThanOrEqual(motion.times['.math-display-block']);
    expect(motion.replaced.filter(value => ['h3', 'ul li', 'ul ul li', 'table tbody tr', '.math-display-block', '.math-inline'].includes(value))).toEqual([]);
    expect(motion.visible.some(name => /heading/.test(name))).toBe(true);
    expect(motion.visible.some(name => /table-wrap/.test(name))).toBe(true);
    // WebKit can coalesce the math entrance without a separate animation event.
    // Its visible typesetting, order and stable node identity remain mandatory.
    await expect(answer.locator('.math-display-block')).toBeVisible();
    await expect(answer).toContainText('World War and commerce.');
    await expect(answer.locator('annotation')).toHaveText([String.raw`\frac{1}{2}`, 'x^2']);
    await expect(answer.locator('ul ul li')).toHaveText('Nested point');
    await expect(answer.locator('ol li')).toHaveText('Numbered detail');
    await expect(answer.locator('pre')).toHaveText('const value = 2;');
    await info.attach('stream-motion', { body: JSON.stringify(motion), contentType: 'application/json' });
});

test('reduced motion skips prompt flight and response animation while still sending and rendering', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(() => {
        window.unwantedAnimation = false;
        document.addEventListener('animationstart', () => { window.unwantedAnimation = true; });
        new MutationObserver(records => {
            if (records.some(record => [...record.addedNodes].some(node => node.classList?.contains('prompt-flight')))) window.unwantedAnimation = true;
        }).observe(document.body, { childList: true });
    });
    const input = page.locator('#text-input');
    await input.fill(prompt); await input.press('Enter');
    await expect(page.locator('.assistant-message-text').last()).toContainText('A final line 🌍.');
    expect(await page.evaluate(() => window.unwantedAnimation)).toBe(false);
});

test('composer resize, drawer, menus and attachment preview have visible motion', async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => {
        window.interfaceMotion = [];
        const input = document.querySelector('#text-input');
        const animate = input.animate.bind(input);
        input.animate = (...args) => {
            const animation = animate(...args);
            if (animation.effect.getKeyframes().some(frame => frame.height)) window.composerHeightAnimated = true;
            return animation;
        };
        for (const type of ['animationstart', 'transitionrun', 'transitionend']) document.addEventListener(type, event => {
            if (event.target.id) window.interfaceMotion.push([event.target.id, event.animationName || event.propertyName, type]);
        });
    });
    const input = page.locator('#text-input');
    const before = await input.boundingBox();
    await input.fill('First draft line\nSecond draft line\nThird draft line\nFourth draft line');
    await expect.poll(() => page.evaluate(() => window.composerHeightAnimated)).toBe(true);
    await expect.poll(async () => (await input.boundingBox()).height).toBeGreaterThan(before.height + 38);
    await input.fill('');
    await expect.poll(async () => (await input.boundingBox()).height).toBe(before.height);
    const plus = page.locator('#composer-plus-btn');
    await plus.click();
    await expect(page.locator('#composer-actions-menu')).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.interfaceMotion.some(([id, name]) => id === 'composer-actions-menu' && name === 'chat-menu-enter'))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(page.locator('#composer-actions-menu')).toBeHidden();
    await page.locator('#composer-file-input').setInputFiles({ name: 'sample.txt', mimeType: 'text/plain', buffer: Buffer.from('An attachment preview.') });
    await expect(page.locator('.composer-attachment-name')).toHaveText('sample.txt');
    await expect.poll(() => page.evaluate(() => window.interfaceMotion.some(([id, name]) => id === 'composer-attachment-tray' && name === 'chat-menu-enter'))).toBe(true);
    const sidebar = page.locator('#chat-sidebar-panel');
    expect(await sidebar.evaluate(element => element.getBoundingClientRect().left)).toBeLessThan(-20);
    await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
    await expect(sidebar).toHaveAttribute('aria-hidden', 'false');
    await expect.poll(() => page.evaluate(() => window.interfaceMotion
        .filter(([id, property]) => id === 'chat-sidebar-panel' && property === 'transform')
        .map(([, , event]) => event))).toEqual(['transitionrun', 'transitionend']);
    await expect.poll(async () => Math.abs((await sidebar.boundingBox()).x)).toBeLessThan(1);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.querySelector('#help-modal .help-modal-enhanced')).animationName)).toBe('settings-panel-enter');
    await page.getByRole('button', { name: 'Close settings' }).last().click();
    await expect(page.getByRole('dialog', { name: 'Settings' })).toHaveCount(0);
    await info.attach('control-motion', { body: JSON.stringify(await page.evaluate(() => window.interfaceMotion)), contentType: 'application/json' });
});
