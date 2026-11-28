import { test, expect } from '@playwright/test';
test.use({ serviceWorkers: 'block' });

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
    await page.route('https://**/*', route => route.abort());
    await page.goto('/');
    await page.waitForFunction(() => window.__jarvisModernReady);
});

test('streamed KaTeX keeps one accessible math tree, raw source, and mobile containment', async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const equation = String.raw`\[\int_0^1\frac{1}{\sqrt[3]{1+x^2}}\,dx\]`;
    const formula = equation.slice(2, -2);
    const content = 'Use the substitution.\n\n' + equation + '\n\nThe expression above is preserved.';
    await page.route('**/api/chat-groq', async route => {
        if (!route.request().postDataJSON()?.stream) return route.fulfill({ json: { response: 'Math test' } });
        const sse = (type, data) => 'event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n';
        return route.fulfill({ contentType: 'text/event-stream', body: sse('delta', { text: content.slice(0, 32) }) +
            sse('delta', { text: content.slice(32) }) + sse('done', { response: content, provider: 'groq', modelUsed: 'openai/gpt-oss-120b',
                routing: { qualityContext: 'text.reasoning.deep', routeSource: 'llm_router' }, usage: { inputTokens: 100, outputTokens: 200 } }) });
    });
    const input = page.locator('#text-input');
    await input.fill('Explain this definite integral.');
    await input.press('Enter');
    const row = page.locator('.assistant-message-text').filter({ hasText: 'Use the substitution.' }).last();
    await expect(row.locator('.katex')).toHaveCount(1);
    await expect(row.locator('annotation[encoding="application/x-tex"]')).toHaveText(formula);
    const layers = await row.locator('.katex').evaluate(element => {
        const reader = element.querySelector('.katex-mathml');
        return { ariaHidden: reader.getAttribute('aria-hidden'), width: reader.getBoundingClientRect().width,
            position: getComputedStyle(reader).position, visualAria: element.querySelector('.katex-html').getAttribute('aria-hidden') };
    });
    expect(layers).toEqual({ ariaHidden: null, width: 1, position: 'absolute', visualAria: 'true' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const font = await page.evaluate(async () => (await document.fonts.load('16px KaTeX_Main')).some(face => face.status === 'loaded'));
    expect(font).toBe(true);
    await page.screenshot({ path: info.outputPath('quality-math-390.png') });
});

test('feedback and its attributed model persist across reload and are removable', async ({ page }, info) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.route('**/api/chat-groq', route => {
        if (!route.request().postDataJSON()?.stream) return route.fulfill({ json: { response: 'Response quality test' } });
        const data = { response: 'This is the test answer.', modelUsed: 'openai/gpt-oss-120b', provider: 'groq',
            routing: { qualityContext: 'text.overview.standard', routeSource: 'llm_router' }, usage: { inputTokens: 14, outputTokens: 24 } };
        return route.fulfill({ contentType: 'text/event-stream', body: 'event: delta\ndata: {"text":"This is the test answer."}\n\nevent: done\ndata: ' + JSON.stringify(data) + '\n\n' });
    });
    const input = page.locator('#text-input');
    await input.fill('Explain a sample design choice.');
    await input.press('Enter');
    await expect(page.locator('.assistant-message-text').last()).toContainText('This is the test answer.');
    await page.getByRole('button', { name: 'More actions', exact: true }).last().click();
    await page.getByRole('menuitem', { name: 'Thumbs up' }).click();
    await expect.poll(() => page.evaluate(async () => {
        const path = await window.JarvisWorkspaceDurability.workspaceDb.getKv('response-quality-v1');
        return JSON.parse(path || '{}').observations?.[0]?.meta?.model;
    })).toBe('openai/gpt-oss-120b');
    await page.evaluate(() => window.JarvisPersistence.flush());
    await page.reload();
    await page.waitForFunction(() => window.__jarvisModernReady);
    await page.evaluate(async () => { await (await window.JarvisQuality.load()).openQualityDashboard(); });
    const dialog = page.getByRole('dialog', { name: 'Response quality' });
    await expect(dialog).toContainText('1 helpful, 0 unhelpful');
    await page.screenshot({ path: info.outputPath('quality-dashboard.png') });
    await dialog.getByRole('button', { name: 'Close' }).click();
    // The data survives even when the app intentionally opens a fresh chat.
    expect(await page.evaluate(async () => JSON.parse(await window.JarvisWorkspaceDurability.workspaceDb.getKv('response-quality-v1')).observations.length)).toBe(1);
    await page.evaluate(async () => { await (await window.JarvisQuality.load()).reset(); });
    expect(await page.evaluate(async () => JSON.parse(await window.JarvisWorkspaceDurability.workspaceDb.getKv('response-quality-v1')).observations.length)).toBe(0);
});
