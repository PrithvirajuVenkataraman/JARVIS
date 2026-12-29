import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
test.use({ serviceWorkers: 'block' });

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
    await page.route('https://**/*', route => route.abort());
    await page.goto('/');
    await page.waitForFunction(() => window.__jarvisModernReady);
});

test('table breaks render as elements while code and unsafe HTML remain literal', async ({ page }) => {
    const result = await page.evaluate(() => {
        const host = document.createElement('div');
        const source = '| Kind | Text |\n| --- | --- |\n| Breaks | First<br>Second&lt;br /&gt;Third |\n| Code | `<br>` |\n| Unsafe | <br onclick="alert(1)"><img src=x onerror="alert(1)"> |';
        host.innerHTML = window.JarvisMarkupSecurity.sanitizeAssistantMarkup(window.JarvisMarkdownRenderer.renderMarkdown(source));
        return { breaks: host.querySelectorAll('td br').length, text: host.querySelector('tbody tr').textContent,
            code: host.querySelector('code').textContent, unsafe: Boolean(host.querySelector('img,[onclick],[onerror]')) };
    });
    expect(result).toEqual({ breaks: 2, text: 'BreaksFirstSecondThird', code: '<br>', unsafe: false });
});

test('structured streaming keeps headings, nested items and the table in place', async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const result = await page.evaluate(async () => {
        const host = document.createElement('div');
        host.className = 'assistant-message-text';
        host.style.cssText = 'position:fixed;inset:70px 16px 130px;overflow:auto;background:#101010';
        document.body.append(host);
        const render = streaming => (source, sourceOffset) => window.JarvisMarkupSecurity.sanitizeAssistantMarkup(
            window.JarvisMarkdownRenderer.renderMarkdown(source, { streaming, sourceOffset }));
        const update = source => window.JarvisRenderResponse(host, source, render(true), true);
        let source = '# Explanation\n## Steps\n3. First $x^2$';
        update(source);
        const heading = host.querySelector('h2');
        const first = host.querySelector('li');
        const height = heading.getBoundingClientRect().top;
        const mutations = new MutationObserver(() => {});
        mutations.observe(host, { childList: true, subtree: true });
        source += '\n   - Nested\n     العربية தமிழ் 日本語\n4. Second\n\n> A **quote**.';
        update(source);
        const identities = [heading === host.querySelector('h2'), first === host.querySelector('li'),
            height === heading.getBoundingClientRect().top];
        source += '\n\n| Formula | Value |\n| --- | --- |\n| $x^2$ | pending';
        update(source);
        const table = host.querySelector('table');
        const incompleteRow = table.tBodies[0].rows.length;
        source += ' |';
        update(source);
        identities.push(table === host.querySelector('table'));
        source += '\n\nPlain text ' + 'x'.repeat(320) + '\n\nPending [link](';
        update(source);
        const buffered = !host.textContent.includes('[link]');
        const mountedRemoved = mutations.takeRecords().some(record => [...record.removedNodes].includes(heading) || [...record.removedNodes].includes(first));
        window.JarvisRenderResponse(host, source, render(false), false);
        const canonical = document.createElement('div');
        canonical.innerHTML = render(false)(source);
        const semanticTree = element => Array.from(element.children).map(node => {
            const copy = node.cloneNode(true);
            for (const descendant of [copy, ...copy.querySelectorAll('*')]) {
                for (const name of descendant.getAttributeNames()) if (name.startsWith('data-ui-bind-')) descendant.removeAttribute(name);
            }
            return copy.outerHTML;
        });
        const semantic = JSON.stringify(semanticTree(host)) === JSON.stringify(semanticTree(canonical));
        const overflowing = host.scrollWidth > host.clientWidth || document.documentElement.scrollWidth > innerWidth;
        const reduce = !host.querySelector('[data-response-enter]');
        const h2 = getComputedStyle(host.querySelector('h2'));
        const h3 = getComputedStyle(host.querySelector('h3'));
        const scale = parseFloat(h2.fontSize) > parseFloat(h3.fontSize) && parseFloat(h3.fontSize) > parseFloat(getComputedStyle(host).fontSize);
        return { identities, incompleteRow, buffered, mountedRemoved, semantic, overflowing, reduce, scale };
    });
    expect(result).toEqual({ identities: [true, true, true, true], incompleteRow: 0, buffered: true,
        mountedRemoved: false, semantic: true, overflowing: false, reduce: true, scale: true });
    await page.setViewportSize({ width: 320, height: 620 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await page.locator('.assistant-table-scroll-container').evaluate(table => table.scrollWidth <= table.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath('structured-320.png') });
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.screenshot({ path: info.outputPath('structured-1024.png') });
});

test('an interrupted draft flushes safely and replacement content resets the stream', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const result = await page.evaluate(() => {
        const host = document.createElement('div');
        host.className = 'assistant-message-text';
        document.querySelector('#chat-container').prepend(host);
        const render = streaming => (source, sourceOffset) => window.JarvisMarkupSecurity.sanitizeAssistantMarkup(
            window.JarvisMarkdownRenderer.renderMarkdown(source, { streaming, sourceOffset }));
        const partial = '## Interrupted\n\nWe stopped before the reference [draft](';
        window.JarvisRenderResponse(host, partial, render(true), true);
        const heading = host.querySelector('h3');
        const appears = getComputedStyle(heading).animationName === 'response-enter';
        const buffered = !host.textContent.includes('[draft]');
        window.JarvisRenderResponse(host, partial, render(false), false);
        const flushed = host.textContent.includes('[draft](') && heading === host.querySelector('h3');
        window.JarvisRenderResponse(host, '## Partial provider\n', render(true), true);
        window.JarvisRenderResponse(host, '### Replacement\n- Working result', render(true), true);
        const replaced = !host.textContent.includes('Partial provider') && host.querySelector('h4').textContent === 'Replacement';
        return { appears, buffered, flushed, replaced };
    });
    expect(result).toEqual({ appears: true, buffered: true, flushed: true, replaced: true });
});

test('measure render work, layout shifts and frame gaps on a long structured stream', async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const metrics = await page.evaluate(async () => {
        const host = document.createElement('div');
        host.className = 'assistant-message-text';
        host.style.cssText = 'position:fixed;inset:90px 20px 130px;overflow:auto;background:#101010';
        document.body.append(host);
        await document.fonts.ready;
        const render = (source, sourceOffset) => window.JarvisMarkupSecurity.sanitizeAssistantMarkup(
            window.JarvisMarkdownRenderer.renderMarkdown(source, { streaming: true, sourceOffset }));
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        const interval = [], measured = [];
        let last = await frame();
        for (let n = 0; n < 12; n++) {
            const time = await frame();
            interval.push(time - last);
            last = time;
        }
        const frameMs = interval.sort((a, b) => a - b)[6];
        let source = '# A structured technical explanation\n\nThe first paragraph provides context.\n\n';
        window.JarvisRenderResponse(host, source, render, true);
        const first = host.firstElementChild;
        const firstTop = first.getBoundingClientRect().top;
        let removedSettled = 0, settledDisplacement = 0, estimatedMissedFrames = 0;
        let layoutShift = null;
        const mutations = new MutationObserver(records => {
            removedSettled += records.filter(record => [...record.removedNodes].includes(first)).length;
        });
        mutations.observe(host, { childList: true });
        const addShifts = entries => {
            for (const entry of entries) if (!entry.hadRecentInput) layoutShift += entry.value;
        };
        let shifts;
        if (globalThis.PerformanceObserver?.supportedEntryTypes?.includes('layout-shift')) {
            layoutShift = 0;
            shifts = new PerformanceObserver(list => addShifts(list.getEntries()));
            shifts.observe({ type: 'layout-shift' });
        }
        last = await frame();
        for (let n = 1; n <= 40; n++) {
            source += '## Case ' + n + '\n\nA control loop with gain $k=' + n + '$ responds to the disturbance. ' +
                'The poles determine stability and the transient response.\n\n1. Find the poles.\n2. Assess the response.\n\n';
            const started = performance.now();
            window.JarvisRenderResponse(host, source, render, true);
            measured.push(performance.now() - started);
            const time = await frame();
            settledDisplacement = Math.max(settledDisplacement, Math.abs(first.getBoundingClientRect().top - firstTop));
            estimatedMissedFrames += Math.max(0, Math.round((time - last) / frameMs) - 1);
            last = time;
        }
        await frame();
        if (shifts) addShifts(shifts.takeRecords());
        mutations.disconnect();
        shifts?.disconnect();
        measured.sort((a, b) => a - b);
        return { updates: measured.length, characters: source.length, medianMs: measured[20], p95Ms: measured[37],
            baselineFrameMs: frameMs, estimatedMissedFrames, layoutShift, removedSettled, settledDisplacement };
    });
    await info.attach('structured-response-metrics', { body: JSON.stringify(metrics, null, 2), contentType: 'application/json' });
    console.info(`Structured response local ${info.project.name} sample`, JSON.stringify(metrics));
    expect(metrics.updates).toBe(40);
    expect(metrics.baselineFrameMs).toBeGreaterThan(0);
    expect(metrics.removedSettled).toBe(0);
    expect(metrics.settledDisplacement).toBeLessThanOrEqual(1);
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
        const response = '## Saved structure\n\nThis is the test answer.\n\n3. Keep the formula $x^2$.\n   - Keep the detail.';
        const data = { response, modelUsed: 'openai/gpt-oss-120b', provider: 'groq',
            routing: { qualityContext: 'text.overview.standard', routeSource: 'llm_router' }, usage: { inputTokens: 14, outputTokens: 24 } };
        return route.fulfill({ contentType: 'text/event-stream', body: 'event: delta\ndata: ' + JSON.stringify({ text: response }) + '\n\nevent: done\ndata: ' + JSON.stringify(data) + '\n\n' });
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
    const sessionId = await page.evaluate(() => { window.JarvisPersistence.flush(); return window.getActiveChatSession().id; });
    await expect.poll(() => page.evaluate(async id => (await window.JarvisWorkspaceDurability.workspaceDb.loadAllSessions()).some(session => session.id === id), sessionId)).toBe(true);
    await page.reload();
    await page.waitForFunction(() => window.__jarvisModernReady);
    await page.evaluate(async () => { await (await window.JarvisQuality.load()).openQualityDashboard(); });
    const dialog = page.getByRole('dialog', { name: 'Response quality' });
    await expect(dialog).toContainText('1 helpful, 0 unhelpful');
    await page.screenshot({ path: info.outputPath('quality-dashboard.png') });
    await dialog.getByRole('button', { name: 'Close' }).click();
    // The data survives even when the app intentionally opens a fresh chat.
    expect(await page.evaluate(async () => JSON.parse(await window.JarvisWorkspaceDurability.workspaceDb.getKv('response-quality-v1')).observations.length)).toBe(1);
    await page.evaluate(() => window.hydrateDurableSessionsFromIndexedDb());
    await page.evaluate(id => window.restoreChatSession(id), sessionId);
    await expect(page.locator('.assistant-message-text h3')).toHaveText('Saved structure');
    await expect(page.locator('.assistant-message-text ol[start="3"] ul li')).toHaveText('Keep the detail.');
    await expect(page.locator('.assistant-message-text annotation')).toHaveText('x^2');
    await page.getByRole('button', { name: 'More actions', exact: true }).last().click();
    const download = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: 'Export as Markdown' }).click();
    const markdown = await readFile(await (await download).path(), 'utf8');
    expect(markdown).toContain('## Saved structure\n\nThis is the test answer.\n\n3. Keep the formula $x^2$.\n   - Keep the detail.');
    await page.evaluate(async () => { await (await window.JarvisQuality.load()).reset(); });
    expect(await page.evaluate(async () => JSON.parse(await window.JarvisWorkspaceDurability.workspaceDb.getKv('response-quality-v1')).observations.length)).toBe(0);
});

for (const [name, status] of [['clean EOF', 'interrupted'], ['output limit', 'output_limit']]) {
    test(`preserves the exact partial answer and status after ${name} and workspace restore`, async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        const chunks = ['## Early', ' War\n\nWorld', ' War I: com', 'merce raider.\n\n',
            'The calculation uses $x^2$.\n\nThere, it sank the Russian cruiser Zhemchug and a  '];
        const response = chunks.join('');
        const encode = (event, payload) => `event: ${event}\r\ndata: ${JSON.stringify(payload)}\r\n\r\n`;
        const prompt = 'Explain the story of Emden ship.';
        let sends = 0, recoveries = 0;
        await page.evaluate(() => window.setWebSearchMode('off'));
        await page.route('**/api/chat-groq', route => {
            const payload = route.request().postDataJSON();
            if (!payload?.stream) {
                if (payload?.message === prompt && payload?.intent !== 'chat_title') {
                    recoveries++;
                    return route.fulfill({ status: 503, json: { error: { code: 'service_unavailable' } } });
                }
                return route.fulfill({ json: { response: 'History fixture' } });
            }
            sends++;
            if (sends > 1) {
                const replacement = 'A complete replacement answer.';
                return route.fulfill({ contentType: 'text/event-stream', body: encode('delta', { text: replacement }) +
                    encode('done', { response: replacement, completionStatus: 'complete', provider: 'groq', modelUsed: 'openai/gpt-oss-120b' }) });
            }
            const terminal = status === 'output_limit' ? encode('done', { response, completionStatus: status,
                finishReason: 'length', provider: 'groq', modelUsed: 'openai/gpt-oss-120b' }) : '';
            return route.fulfill({ contentType: 'text/event-stream', body: chunks.map(text => encode('delta', { text })).join('') + terminal });
        });
        const input = page.locator('#text-input');
        await input.fill(prompt);
        await input.press('Enter');
        const answer = page.locator('.assistant-message-text').last();
        await expect(answer.locator('h3')).toHaveText('Early War');
        await expect(answer).toContainText('World War I: commerce raider.');
        await expect(answer.locator('annotation')).toHaveText('x^2');
        const notice = page.locator('.assistant-message-interrupted');
        await expect(notice).toContainText(status === 'output_limit' ? 'output limit' : 'before the answer was complete');
        await expect.poll(() => page.evaluate(() => window.getActiveChatSession().messages.find(item => item.role === 'assistant')?.text)).toBe(response);
        await expect.poll(() => page.evaluate(() => window.getActiveChatSession().messages.find(item => item.role === 'assistant')?.completionStatus)).toBe(status);
        const id = await page.evaluate(() => { window.JarvisPersistence.flush(); return window.getActiveChatSession().id; });
        await expect.poll(() => page.evaluate(async id => (await window.JarvisWorkspaceDurability.workspaceDb.loadAllSessions())
            .find(session => session.id === id)?.messages.find(item => item.role === 'assistant')?.completionStatus, id)).toBe(status);
        await page.reload();
        await page.waitForFunction(() => window.__jarvisModernReady);
        await page.evaluate(async id => { await window.hydrateDurableSessionsFromIndexedDb(); await window.restoreChatSession(id); }, id);
        await expect(answer).toContainText('World War I: commerce raider.');
        await expect(notice).toBeVisible();
        expect(sends).toBe(1);
        expect(recoveries).toBe(status === 'interrupted' ? 1 : 0);
        await page.getByRole('button', { name: 'More actions', exact: true }).last().click();
        await page.getByRole('menuitem', { name: 'Regenerate' }).click();
        await expect(answer).toHaveText('A complete replacement answer.');
        await expect(notice).toHaveCount(0);
        expect(sends).toBe(2);
    });
}

test('Edit message moves focus before hiding the dialog and persists the revised branch', async ({ page }) => {
    const warnings = [];
    page.on('console', message => { if (/Blocked aria-hidden/.test(message.text())) warnings.push(message.text()); });
    await page.route('**/api/chat-groq', route => {
        const request = route.request().postDataJSON();
        const response = request?.message.includes('revised') ? 'Revised answer.' : 'Original fixture answer.';
        return route.fulfill({ json: { response, provider: 'groq', modelUsed: 'openai/gpt-oss-120b', completionStatus: 'complete' } });
    });
    const composer = page.locator('#text-input');
    await composer.fill('Explain the original historical question.');
    await composer.press('Enter');
    await expect(page.locator('.assistant-message-text').last()).toHaveText('Original fixture answer.');
    const edit = page.getByRole('button', { name: 'Edit message', exact: true });
    await edit.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Edit message' });
    await expect(dialog.getByRole('textbox')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(edit).toBeFocused();
    await page.keyboard.press('Enter');
    await dialog.getByRole('textbox').fill('Explain the revised historical question.');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator('.assistant-message-text').last()).toHaveText('Revised answer.');
    const messages = [['user', 'Explain the revised historical question.'], ['assistant', 'Revised answer.']];
    await expect.poll(() => page.evaluate(() => window.getActiveChatSession().messages.map(item => [item.role, item.text]))).toEqual(messages);
    const id = await page.evaluate(() => { window.JarvisPersistence.flush(); return window.getActiveChatSession().id; });
    await expect.poll(() => page.evaluate(async id => (await window.JarvisWorkspaceDurability.workspaceDb.loadAllSessions())
        .find(item => item.id === id)?.messages.map(item => [item.role, item.text]), id)).toEqual(messages);
    await page.reload();
    await page.waitForFunction(() => window.__jarvisModernReady);
    await page.evaluate(async id => { await window.hydrateDurableSessionsFromIndexedDb(); await window.restoreChatSession(id); }, id);
    await expect(page.locator('.chat-row[data-role="user"]')).toHaveText(/Explain the revised historical question/);
    await expect(page.locator('.assistant-message-text').last()).toHaveText('Revised answer.');
    expect(warnings).toEqual([]);
});

test('a chat 503 displays an honest failure, skips web fallback when off, and allows retry', async ({ page }) => {
    let attempts = 0, searches = 0;
    await page.evaluate(() => window.setWebSearchMode('off'));
    await page.route('**/api/search', route => { searches++; return route.fulfill({ status: 503 }); });
    await page.route('**/api/chat-groq', route => {
        if (route.request().postDataJSON()?.intent === 'chat_title') return route.fulfill({ json: { response: 'History' } });
        if (++attempts <= 2) return route.fulfill({ status: 503, json: { success: false, error: { code: 'service_unavailable' } } });
        return route.fulfill({ json: { response: 'Recovered answer.', provider: 'groq', completionStatus: 'complete' } });
    });
    const composer = page.locator('#text-input');
    await composer.fill('Explain the role of merchant convoys in World War I.');
    await composer.press('Enter');
    const answer = page.locator('.assistant-message-text').last();
    await expect(answer).toContainText('The AI service is temporarily unavailable.');
    await expect(page.locator('#send-message-btn')).not.toHaveClass(/composer-send-stop/);
    expect(attempts).toBe(2);
    expect(searches).toBe(0);
    await expect(page.locator('.assistant-message-interrupted')).toHaveCount(0);
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(answer).toHaveText('Recovered answer.');
    expect(attempts).toBe(3);
    expect(searches).toBe(0);
});

test('a rejected request is shown once without retry or a search fallback', async ({ page }) => {
    let requests = 0, searches = 0;
    await page.route('**/api/search', route => { searches++; return route.fulfill({ status: 503 }); });
    await page.route('**/api/chat-groq', route => {
        if (route.request().postDataJSON()?.intent === 'chat_title') return route.fulfill({ json: { response: 'Orbit' } });
        requests++;
        return route.fulfill({ status: 400, json: { success: false, error: { code: 'abusive_payload', message: 'Request payload was rejected.' } } });
    });
    const prompt = 'Explain how an object stays in orbit.';
    const composer = page.locator('#text-input');
    await composer.fill(prompt);
    await composer.press('Enter');
    await expect(page.locator('.assistant-message-text').last()).toContainText('Edit it and send it again.');
    await expect(page.locator('.chat-row[data-role="user"]').last()).toContainText(prompt);
    expect(requests).toBe(1);
    expect(searches).toBe(0);
});

test('Settings offers current Google and Groq models and migrates a legacy choice', async ({ page }) => {
    await page.evaluate(async () => {
        localStorage.setItem('jarvis_selected_model', 'gemini-2.5-flash');
        await window.showHelpModal();
    });
    const selector = page.locator('#model-selector');
    await expect(selector).toHaveValue('gemini-3.5-flash-lite');
    for (const model of ['gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-4-hydrogen', 'gemma-4-31b-it',
        'gemma-4-26b-a4b-it', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b']) {
        await expect(selector.locator(`option[value="${model}"]`)).toHaveCount(1);
    }
    await expect(selector.locator('option[value="gemini-2.5-flash"]')).toHaveCount(0);
});
