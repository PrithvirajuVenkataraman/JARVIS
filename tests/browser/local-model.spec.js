import { test, expect } from '@playwright/test';
import { MODEL_CACHE, MODEL_FILES, MODEL_ID, MODEL_REVISION } from '../../app/recall-model.js';

async function provisionModel(page) {
    const count = await page.evaluate(async () => {
        const { MODEL_ID, MODEL_REVISION, MODEL_FILES, MODEL_CACHE, verifiedModelFetch } = await import('/__test/recall-model.js');
        for (const file of Object.keys(MODEL_FILES)) {
            await verifiedModelFetch(`https://huggingface.co/${MODEL_ID}/resolve/${MODEL_REVISION}/${file}`, {}, {
                fetchFn: () => fetch(`/__test/recall-assets/${file}`)
            });
        }
        return (await (await caches.open(MODEL_CACHE)).keys()).length;
    });
    expect(count).toBe(Object.keys(MODEL_FILES).length);
}

test('smart search on a phone-sized viewport finds saved chats and files and clears only search data', async ({ page, context, browserName }) => {
    test.setTimeout(150000);
    await page.setViewportSize({ width: 390, height: 844 });
    await context.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
    await context.route('https://**/*', route => route.abort());
    const prefix = `https://huggingface.co/` + MODEL_ID + '/resolve/' + MODEL_REVISION + '/';
    let downloads = 0;
    await context.route(prefix + '**', route => {
        const file = new URL(route.request().url()).pathname.slice(new URL(prefix).pathname.length);
        if (!Object.hasOwn(MODEL_FILES, file)) return route.abort();
        downloads++;
        return route.fulfill({ path: 'scratch/recall-test-model/' + file, headers: { 'access-control-allow-origin': '*' } });
    });
    await page.goto('/');
    await page.waitForFunction(() => window.__jarvisModernReady);
    // WebKit worker fetches can bypass Playwright routes. Keep CI independent of the CDN.
    if (browserName === 'webkit') await provisionModel(page);
    const statement = 'A physician treats people at a medical clinic.';
    await page.locator('#text-input').fill(statement);
    await page.locator('#text-input').press('Enter');
    await expect(page.locator('#request-status')).toHaveText('Response finished.');
    const saved = await page.evaluate(() => window.JarvisRecall.selectDocumentFile(
        new File(['We booked train tickets for a mountain holiday.'], 'itinerary.txt', { type: 'text/plain' }), 'example', 'train'));
    expect(saved.saved).toBe(true);
    await page.evaluate(() => window.showHelpModal());
    const toggle = page.locator('label[for="local-recall-enabled"]');
    await toggle.click();
    const status = page.locator('#local-recall-status');
    await expect(status).toHaveText('Active on this device', { timeout: 60000 });
    if (browserName !== 'webkit') expect(downloads).toBeGreaterThan(0);
    expect(await page.evaluate(name => caches.has(name), MODEL_CACHE)).toBe(true);
    const initial = downloads;
    await page.reload();
    await page.waitForFunction(() => window.JarvisRecall?.getStatus() === 'ready', null, { timeout: 60000 });
    expect(downloads).toBe(initial);
    await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
    await page.locator('#chat-sidebar-panel').getByRole('button', { name: 'Search', exact: true }).click();
    const search = page.locator('#chat-sidebar-search-input');
    const snippets = page.locator('.chat-session-snippet');
    await search.fill('Which person provides healthcare?', { timeout: 5000 });
    await expect(snippets.filter({ hasText: statement })).toHaveCount(1, { timeout: 15000 });
    await search.fill('mountain holiday');
    await expect(snippets.filter({ hasText: 'itinerary.txt' })).toHaveCount(1);
    await search.fill('zzzzzzqqqqq');
    await expect(snippets.filter({ hasText: 'itinerary.txt' })).toHaveCount(0);
    await page.evaluate(() => { window.closeChatSidebar(); return window.showHelpModal(); });
    await page.locator('#recall-clear-cache').click();
    await expect(status).toHaveText('Off. Search data cleared. Chats kept.');
    await expect(page.locator('#local-recall-enabled')).not.toBeChecked();
    expect(await page.evaluate(name => caches.has(name), MODEL_CACHE)).toBe(false);
    expect(await page.evaluate(() => localStorage.getItem('jarvis_chat_sessions_v1'))).toContain(statement);
    expect(await page.evaluate(() => new Promise((resolve, reject) => {
        const request = indexedDB.open('jarvis-context-cache-v1');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const db = request.result;
            const tx = db.transaction(['sources', 'vectors']);
            const counts = ['sources', 'vectors'].map(store => tx.objectStore(store).count());
            tx.oncomplete = () => { db.close(); resolve(counts.map(count => count.result)); };
        };
    }))).toEqual([0, 0]);
});

test('local model runs real semantic recall and reopens from verified cached weights', async ({ page, context, browserName }, info) => {
    test.setTimeout(180000);
    await context.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
    await context.route('https://**/*', route => route.abort());
    const logs = [];
    page.on('console', message => { if (message.type() === 'error') logs.push(message.text()); });
    page.on('pageerror', error => logs.push(error.message));
    await page.goto('/'); await page.waitForFunction(() => window.__jarvisModernReady);
    // Use public bytes prepared once by the runner. The app's verifier still checks
    // every asset and creates the cache consumed by the real inference worker.
    await provisionModel(page);
    const init = (target = page) => target.evaluate(async () => {
        try { await window.JarvisRecall.callWorker('initialize', {}, 150000); return { state: window.JarvisRecall.getStatus() }; }
        catch (error) { return { error: error.message }; }
    });
    const initialized = await init();
    await info.attach('local-model-init', { body: JSON.stringify({ initialized, logs }), contentType: 'application/json' });
    expect(initialized).toEqual({ state: 'ready' });
    const records = [{ id: '0', text: 'A physician treats people at a medical clinic.', order: 0 }, { id: '1', text: 'We booked train tickets for a mountain holiday.', order: 1 }];
    await page.evaluate(records => window.JarvisRecall.callWorker('search', { records, query: 'Which person provides healthcare?' }), records);
    await expect.poll(() => page.evaluate(async records => {
        const result = await window.JarvisRecall.callWorker('search', { records, query: 'Which person provides healthcare?' });
        return result.records[0]?.score > 0 ? result.records[0].id : null;
    }, records), { timeout: 30000 }).toBe('0');
    await context.route('**/__test/recall-assets/**', route => route.abort());
    await page.close();
    const reopened = await context.newPage();
    await reopened.goto('/'); await reopened.waitForFunction(() => window.__jarvisModernReady);
    expect(await init(reopened)).toEqual({ state: 'ready' });
    if (browserName === 'chromium') {
        await context.setOffline(true);
        await reopened.reload(); await reopened.waitForFunction(() => window.__jarvisModernReady);
        expect(await init(reopened)).toEqual({ state: 'ready' });
    }
});
