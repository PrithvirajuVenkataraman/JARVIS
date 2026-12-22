import { test, expect } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

test('model badges load local assets for each configured model, including streamed failover', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
    await page.route('https://**/*', route => route.abort());
    let turn;
    await page.route('**/api/chat-groq', route => {
        const body = route.request().postDataJSON();
        if (!body.stream) return route.fulfill({ json: { success: true, response: 'Music' } });
        turn = body;
        const text = 'Which recording do you mean?';
        const events = [
            ['meta', { provider: 'gemini', modelUsed: 'gemini-3.6-flash' }],
            ['thinking', { text: 'Checking credits' }],
            ['delta', { text }],
            ['done', { response: text, modelUsed: 'openai/gpt-oss-120b', provider: 'groq', failover: true, success: true }]
        ];
        return route.fulfill({ contentType: 'text/event-stream', body: events.map(([event, data]) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n').join('') });
    });
    await page.goto('/');
    await page.waitForFunction(() => window.__jarvisModernReady);
    await page.evaluate(() => window.setWebSearchMode('auto'));
    await page.evaluate(() => window.sendTextInput({ text: 'vaa rail vida polam', source: 'text' }));
    expect(turn.webMode).toBe('auto');
    const badge = page.locator('.assistant-model-badge').last();
    await expect(badge).toContainText('120B');
    await expect(badge.locator('.is-openai img')).toBeVisible();
    const results = await page.evaluate(async () => {
        const checks = [];
        for (const { id } of window.APP_CONFIG.models.filter(row => row.id !== 'auto')) {
            const host = document.createElement('div');
            host.innerHTML = window.JarvisModelLogo(id);
            document.body.append(host);
            const img = host.querySelector('img');
            await img.decode();
            checks.push({ id, width: img.getBoundingClientRect().width, local: img.src.startsWith('data:') || new URL(img.src).origin === location.origin });
            host.remove();
        }
        return checks;
    });
    expect(results.length).toBeGreaterThan(1);
    for (const { id, width, local } of results) {
        expect(width, id).toBeGreaterThan(0);
        expect(local, id).toBe(true);
    }
});
