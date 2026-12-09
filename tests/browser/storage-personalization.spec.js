import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
    await page.route('https://**/*', route => route.abort());
    await page.goto('/');
    await page.waitForFunction(() => window.__jarvisModernReady === true);
});

async function settings(page) {
    await page.locator('#chat-sidebar-toggle').click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.locator('#help-modal')).toBeVisible();
}

for (const width of [1440, 390]) {
    test(`storage and backup controls are clear and fit at ${width}px`, async ({ page }, info) => {
        await page.setViewportSize({ width, height: width > 640 ? 1000 : 844 });
        await settings(page);
        await page.evaluate(() => {
            window.JarvisWorkspaceDurability.workspaceDb.getStorageHealth = async () => ({
                estimateSupported: true, usageBytes: 67.66 * 1024 * 1024, quotaBytes: 10.07 * 1024 ** 3,
                percentUsed: 0.66, durableSessionCount: 10, persisted: false
            });
        });
        await page.locator('#settings-row-workspace-durability').click();
        const view = page.locator('#settings-view-workspace-durability');
        await expect(view).toBeVisible();
        await expect(view.locator('#durability-health-stats')).toContainText('67.66 MB');
        await expect(view.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0.66');
        await expect(view.locator('#backup-encrypt-toggle')).toBeChecked();
        await expect(view.getByLabel('Password (at least 4 characters)')).toBeVisible();
        await view.locator('#backup-encrypt-toggle').uncheck();
        await expect(view.locator('#backup-passphrase-row')).toBeHidden();
        await view.locator('#backup-encrypt-toggle').check();
        await expect(view.locator('input[name="backup-restore-mode"][value="merge"]')).toBeChecked();
        await view.getByLabel('Replace current data', { exact: true }).check();
        await expect(view.locator('.storage-replace-warning')).toBeVisible();
        await view.getByLabel('Add missing data', { exact: true }).check();
        await expect(view.locator('.storage-replace-warning')).toBeHidden();
        expect(await view.locator('.help-modal-body').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
        await page.screenshot({ path: info.outputPath(`storage-${width}.png`), fullPage: true });
        if (width < 640) {
            await view.locator('#btn-restore-workspace-backup').scrollIntoViewIfNeeded();
            await page.screenshot({ path: info.outputPath('storage-mobile-restore.png'), fullPage: true });
        }
    });
}

test('encrypted backup download and merge/replace restore keep working through the simplified controls', async ({ page }) => {
    await page.evaluate(() => {
        window.JarvisUnifiedMemory.unifiedMemoryStore.add({ text: 'Prefers concise answers', category: 'preference' });
    });
    await settings(page);
    await page.locator('#settings-row-workspace-durability').click();
    const view = page.locator('#settings-view-workspace-durability');
    await view.locator('#backup-export-passphrase').fill('test-backup-password');
    const downloadPromise = page.waitForEvent('download');
    await view.locator('#btn-download-workspace-backup').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toContain('.encrypted.jarvis.json');
    const raw = await readFile(await download.path(), 'utf8');
    expect(JSON.parse(raw).encrypted).toBe(true);
    const parsed = await page.evaluate(raw => window.JarvisWorkspaceDurability.parseWorkspaceBackup(raw, 'test-backup-password'), raw);
    expect(parsed.ok).toBe(true);
    expect(parsed.payload.memories.some(memory => /concise/.test(memory.text))).toBe(true);
    expect(JSON.parse(raw).meta.byokExcluded).toBe(true);
    await page.evaluate(() => window.JarvisUnifiedMemory.unifiedMemoryStore.add({ text: 'Prefers blue buttons', category: 'preference' }));
    await view.locator('#backup-restore-file').setInputFiles({ name: 'saved.jarvis.json', mimeType: 'application/json', buffer: Buffer.from(raw) });
    await view.locator('#backup-restore-passphrase').fill('incorrect-password');
    await view.locator('#btn-restore-workspace-backup').click();
    await expect(view.locator('#backup-restore-status')).toContainText('Incorrect passphrase');
    await view.locator('#backup-restore-passphrase').fill('test-backup-password');
    await view.locator('#btn-restore-workspace-backup').click();
    await expect(view.locator('#backup-restore-status')).toContainText('Restored (merge)');
    expect(await page.evaluate(() => window.JarvisUnifiedMemory.unifiedMemoryStore.getAll().some(memory => /blue buttons/.test(memory.text)))).toBe(true);
    await view.getByLabel('Replace current data', { exact: true }).check();
    await view.locator('#btn-restore-workspace-backup').click();
    await expect(view.locator('#backup-restore-status')).toContainText('Restored (replace)');
    expect(await page.evaluate(() => window.JarvisUnifiedMemory.unifiedMemoryStore.getAll().some(memory => /blue buttons/.test(memory.text)))).toBe(false);
    expect(await page.evaluate(() => window.JarvisUnifiedMemory.unifiedMemoryStore.getAll().some(memory => /concise/.test(memory.text)))).toBe(true);
});

test('personalization learns, applies across chats, pauses, survives reload, and resumes without losing saved memories', async ({ page }) => {
    const requests = [];
    await page.route('**/api/chat-groq', async route => {
        const body = route.request().postDataJSON();
        if (body.stream) requests.push(body);
        await route.continue();
    });
    const send = async text => {
        await page.locator('#text-input').fill(text);
        await page.locator('#text-input').press('Enter');
        await expect(page.locator('#request-status')).toHaveText('Response finished.');
    };
    await send('Remember that I prefer concise answers.');
    await expect.poll(() => page.evaluate(() => window.JarvisUnifiedMemory.unifiedMemoryStore.getAll().some(memory => /concise/i.test(memory.text)))).toBe(true);
    await page.evaluate(() => { window.startNewChatSession(); window.setCustomSystemPrompt('Use clear sentences.', false); });
    await send('Explain how a rainbow forms.');
    expect(requests.at(-1).preferences.personalizationEnabled).toBe(true);
    expect(requests.at(-1).preferences.savedMemoryContext).toMatch(/concise/i);
    await settings(page);
    await page.locator('#settings-row-personalization .settings-switch').click();
    await expect(page.locator('#settings-personalization-toggle')).not.toBeChecked();
    await page.evaluate(() => window.closeHelpModal());
    await page.evaluate(() => window.startNewChatSession());
    await send('I live in Harborfield.');
    expect(requests.at(-1).preferences.personalizationEnabled).toBe(false);
    expect(requests.at(-1).preferences.savedMemoryContext).toBe('');
    expect(requests.at(-1).preferences.learnedDirectives).toEqual([]);
    expect(requests.at(-1).preferences.customSystemPrompt).toBe('Use clear sentences.');
    expect(await page.evaluate(() => window.JarvisUnifiedMemory.unifiedMemoryStore.getAll().some(memory => /Harborfield/i.test(memory.text)))).toBe(false);
    await page.reload();
    await page.waitForFunction(() => window.__jarvisModernReady === true);
    await settings(page);
    await expect(page.locator('#settings-personalization-toggle')).not.toBeChecked();
    await page.locator('#settings-row-personalization .settings-switch').click();
    await expect(page.locator('#settings-personalization-toggle')).toBeChecked();
    await page.evaluate(() => { window.closeHelpModal(); window.startNewChatSession(); });
    await send('Explain how magnets work.');
    expect(requests.at(-1).preferences.savedMemoryContext).toMatch(/concise/i);
    await page.evaluate(() => {
        const store = window.JarvisUnifiedMemory.unifiedMemoryStore;
        for (const memory of store.getAll().filter(memory => /concise/i.test(memory.text))) store.update(memory.id, { enabled: false });
        window.startNewChatSession();
    });
    await send('Explain how a telescope works.');
    expect(requests.at(-1).preferences.savedMemoryContext).not.toMatch(/concise/i);
});

test('FAQ explains personalization controls and what is sent to answer a question', async ({ page }) => {
    await settings(page);
    await page.locator('#settings-row-faq').click();
    const faq = page.locator('#settings-view-faq');
    await faq.getByText('How does Personalized Experience work?', { exact: true }).click();
    await expect(faq.locator('details').filter({ hasText: 'How does Personalized Experience work?' })).toContainText('Saved Memories');
    await faq.getByText('What happens when I turn personalization off?', { exact: true }).click();
    await expect(faq.locator('details').filter({ hasText: 'What happens when I turn personalization off?' })).toContainText('Existing memories are kept');
    await expect(faq.locator('details').filter({ hasText: 'What happens when I turn personalization off?' })).toContainText('Custom Instructions');
    await faq.getByText('Where are my chats, files, and memories kept?', { exact: true }).click();
    await expect(faq.locator('details').filter({ hasText: 'Where are my chats, files, and memories kept?' })).toContainText('AI services');
});
