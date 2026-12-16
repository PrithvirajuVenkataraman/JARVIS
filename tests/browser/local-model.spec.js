import { test, expect } from '@playwright/test';
import { MODEL_FILES } from '../../app/recall-model.js';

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
    const cachedAssets = await page.evaluate(async () => {
        const { MODEL_ID, MODEL_REVISION, MODEL_FILES, MODEL_CACHE, verifiedModelFetch } = await import('/__test/recall-model.js');
        for (const file of Object.keys(MODEL_FILES)) {
            try {
                await verifiedModelFetch(`https://huggingface.co/${MODEL_ID}/resolve/${MODEL_REVISION}/${file}`, {}, {
                    fetchFn: () => fetch(`/__test/recall-assets/${file}`)
                });
            } catch (error) {
                throw new Error(`Could not provision ${file}. Run node tools/fetch-recall-test-model.mjs. ${error.message}`);
            }
        }
        return (await (await caches.open(MODEL_CACHE)).keys()).length;
    });
    expect(cachedAssets).toBe(Object.keys(MODEL_FILES).length);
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
