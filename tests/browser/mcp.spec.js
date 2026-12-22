import { test, expect } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

test('MCP dispatcher honors the composer mode, returns attributed data and rejects mismatched replies', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
    await page.route('https://**/*', route => route.abort());
    const calls = [];
    await page.route('**/api/search', route => {
        const { method, params, id, webMode } = route.request().postDataJSON();
        if (method !== 'tools/call') return route.fulfill({ json: {} });
        calls.push({ name: params.name, webMode });
        const result = {
            isError: false, content: [{ type: 'text', text: 'Cloud computing' }],
            sources: [{ url: 'https://learn.microsoft.com/en-us/azure/' }]
        };
        return route.fulfill({ json: { jsonrpc: '2.0', id: params.name === 'web_search' ? 'unrelated' : id, result } });
    });
    await page.goto('/');
    await page.waitForFunction(() => window.__jarvisModernReady && window.JarvisToolDispatcher);
    const results = await page.evaluate(async () => {
        const { dispatchToolCall } = window.JarvisToolDispatcher;
        window.setWebSearchMode('off');
        const clock = await dispatchToolCall('datetime_context', { location: 'UTC+05:45' });
        const music = await dispatchToolCall('music_theory', { operation: 'frequency', midi: 69 });
        const disabled = await dispatchToolCall('dictionary_lookup', { word: 'clock' });
        window.setWebSearchMode('force');
        const docs = await dispatchToolCall('integration_lookup', { provider: 'microsoft-learn', query: 'Azure docs' });
        const mismatch = await dispatchToolCall('web_search', { query: 'Azure docs' });
        return { clock, music, disabled, docs, mismatch };
    });
    expect(results.clock.output.utcOffset).toBe('+05:45');
    expect(results.music.output.frequencyHz).toBe(440);
    expect(results.disabled.success).toBe(false);
    expect(results.docs.output).toBe('Cloud computing');
    expect(results.docs.sources[0].url).toContain('learn.microsoft.com');
    expect(results.mismatch.success).toBe(false);
    expect(calls).toEqual([{ name: 'integration_lookup', webMode: 'force' }, { name: 'web_search', webMode: 'force' }]);
});
