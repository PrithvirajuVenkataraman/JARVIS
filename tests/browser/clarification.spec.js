import { test, expect } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

const original = 'Explain how the Emden encounter affected shipping and give two points.';
const question = 'Which encounter do you mean?';
const choices = ['SMS Emden off Ceylon', 'SMS Emden at the Cocos Islands'];
const deployment = process.env.JARVIS_BROWSER_DEPLOYED_URL ? new URL(process.env.JARVIS_BROWSER_DEPLOYED_URL) : null;
if (deployment && (deployment.protocol !== 'https:' || deployment.username || deployment.password)) {
    throw new Error('JARVIS_BROWSER_DEPLOYED_URL must be an HTTPS URL without credentials.');
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    test(`clarification survives reload and accepts selection at ${viewport.width}px`, async ({ page }, info) => {
        const pageErrors = [];
        page.on('pageerror', error => pageErrors.push(error.message));
        await page.setViewportSize(viewport);
        await page.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
        if (deployment) {
            await page.route('**/*', route => {
                const request = route.request();
                const { origin, pathname } = new URL(request.url());
                const readOnly = ['GET', 'HEAD'].includes(request.method());
                const shellResource = !pathname.startsWith('/api/') || pathname === '/api/diagnostics';
                return origin === deployment.origin && readOnly && shellResource ? route.continue() : route.abort();
            });
        } else await page.route('https://**/*', route => route.abort());
        const requests = [];
        const clarification = { id: 'encounter-1', original, question, createdAt: Date.now(),
            candidates: choices.map((label, index) => ({ id: `option-${index + 1}`, label })) };
        await page.route('**/api/chat-groq', async route => {
            if (route.request().method() === 'HEAD') return route.fulfill({ status: 200 });
            const body = route.request().postDataJSON();
            if (!body?.stream) return route.fulfill({ json: { success: true, response: 'Emden encounter', intent: 'chat_title' } });
            requests.push(body);
            const resolution = { id: clarification.id, candidateId: 'option-2', status: 'resolved', resolvedAt: Date.now() };
            const payload = body.clarification
                ? { response: 'Here are two points about the Cocos Islands encounter.', clarificationResolution: resolution }
                : { response: question + '\n\n1. ' + choices[0] + '\n2. ' + choices[1], clarification };
            await route.fulfill({ contentType: 'text/event-stream', body: 'event: done\ndata: ' + JSON.stringify({ ...payload, success: true, completionStatus: 'complete' }) + '\n\n' });
        });
        const input = page.locator('#text-input');
        const group = page.getByRole('group', { name: 'Clarification options' });
        await page.goto(deployment?.href || '/');
        await page.waitForFunction(() => window.__jarvisModernReady);
        await input.fill(original);
        await input.press('Enter');
        await expect(group).toBeVisible();
        await expect(group.getByRole('button', { name: choices[1] })).toBeEnabled();
        const viewportFit = await group.evaluate(element => element.getBoundingClientRect().right <= window.innerWidth && [...element.querySelectorAll('button')].every(button => button.offsetHeight >= 44));
        expect(viewportFit).toBe(true);

        await page.reload();
        await page.waitForFunction(() => window.__jarvisModernReady);
        await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
        await page.locator('#chat-sidebar-list .chat-session-row').filter({ hasText: /Emden/ }).first().click();
        await expect(group).toBeVisible();
        if (deployment) await info.attach('deployed-clarification', { body: await group.screenshot(), contentType: 'image/png' });
        if (viewport.width < 768) {
            await input.fill('The encounter at the Cocos Islands.');
            await input.press('Enter');
        } else await group.getByRole('button', { name: choices[1] }).click();
        await expect(page.getByText('Here are two points about the Cocos Islands encounter.')).toBeVisible();
        expect(requests.at(-1).clarification.original).toBe(original);
        expect(requests.at(-1).clarificationChoice).toBe(viewport.width < 768 ? undefined : 'option-2');
        await expect(group.getByRole('button', { name: choices[1] })).toBeDisabled();
        expect(pageErrors).toEqual([]);
    });
}
