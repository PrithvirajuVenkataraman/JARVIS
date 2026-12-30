import { test, expect } from '@playwright/test';

test('removed search settings and model are gone; normal chat and text attachments survive', async ({ page, context }) => {
    await context.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
    await context.route('https://**/*', route => route.abort());
    await page.goto('/');
    await page.waitForFunction(() => window.__jarvisModernReady);
    const statement = 'A physician treats people at a medical clinic.';
    await page.locator('#text-input').fill(statement);
    await page.locator('#text-input').press('Enter');
    await expect(page.locator('#request-status')).toHaveText('Response finished.');
    const saved = await page.evaluate(() => window.JarvisContext.selectDocumentFile(
        new File(['We booked train tickets for a mountain holiday.'], 'itinerary.txt', { type: 'text/plain' }), 'example', 'train'));
    expect(saved.saved).toBe(true);
    await page.evaluate(() => window.showHelpModal());
    await expect(page.getByText('Smart Chat Search', { exact: true })).toHaveCount(0);
    await expect(page.locator('#recall-clear-cache')).toHaveCount(0);
    await page.evaluate(() => window.closeHelpModal());
    await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
    await page.locator('#chat-sidebar-panel').getByRole('button', { name: 'Search', exact: true }).click();
    await page.locator('#chat-sidebar-search-input').fill('medical clinic');
    await expect(page.locator('.chat-session-snippet').filter({ hasText: statement })).toHaveCount(1);
    expect(await page.evaluate(() => window.JarvisContext.callWorker('check', { text: 'plain text' }))).toBe(true);
});

test('speech pack preparation displays actual progress, prevents changes, handles retry and completion', async ({ page, context }) => {
    await context.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
    await context.route('https://**/*', route => route.abort());
    await page.goto('/');
    await page.waitForFunction(() => window.__jarvisModernReady);
    await page.evaluate(() => {
        window.JarvisSpeechEngine = { ...window.JarvisSpeechEngine, prepareTinyASR: (_language, { onProgress }) => new Promise((resolve, reject) => {
            onProgress({ asset: 'model.gz', phase: 'downloading', loadedBytes: 10485760, totalBytes: 20971520 });
            window.finishSpeechPack = success => success ? resolve({ cached: true }) : reject(new Error('connection'));
        }) };
        return window.showHelpModal();
    });
    const button = page.locator('#settings-stt-prepare');
    await button.click();
    await expect(button).toBeDisabled();
    await expect(page.locator('#settings-stt-language')).toBeDisabled();
    await expect(page.locator('#settings-stt-progress')).toBeVisible();
    await expect(page.locator('#settings-stt-progress-detail')).toContainText('50%');
    await page.evaluate(() => window.finishSpeechPack(false));
    await expect(button).toHaveText('Retry download');
    await expect(page.locator('#settings-stt-language')).toBeEnabled();
    await button.click();
    await page.evaluate(() => window.finishSpeechPack(true));
    await expect(page.locator('#settings-stt-status')).toContainText('Ready for offline use');
    await expect(page.locator('#settings-stt-loader')).toBeHidden();
});
