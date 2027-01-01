import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
const out = process.env.JARVIS_UI_SHOTS || '';
if (out) mkdirSync(out, { recursive: true });
const viewports = [
    ['phone', 390, 844],
    ['tablet', 820, 1180],
    ['desktop', 1440, 900]
];
async function shot(page, name) {
    if (out) await page.screenshot({ path: `${out}/${name}.png`, animations: 'disabled' });
}
async function rects(page, selectors) {
    return page.evaluate(list => list.map(selector => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { selector, x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom, centerY: r.y + r.height / 2 };
    }), selectors);
}
for (const [name, width, height] of viewports) {
    test(`production UI geometry ${name}`, async ({ page }) => {
        await page.addInitScript(() => {
            localStorage.setItem('jarvis_permission_intro_v1', 'true');
            localStorage.setItem('jarvis_theme_mode', 'light');
        });
        await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
        await page.setViewportSize({ width, height });
        await page.goto('/');
        await expect(page.locator('#text-input')).toBeVisible();
        // Dark is the intentional exclusive product theme, even on a light OS.
        await expect(page.locator('body.dark')).toHaveCount(1);
        expect(await page.evaluate(() => document.documentElement.style.colorScheme)).toBe('dark');
        await shot(page, `${name}-home-dark`);
        const greeting = await page.locator('.home-greeting').boundingBox();
        expect(Math.abs((greeting.y + greeting.height / 2) - height * 0.42)).toBeLessThan(height * 0.18);

        const controls = await rects(page, ['#composer-plus-btn', '#web-search-toggle-btn', '#composer-think-btn', '#voice-to-text-btn', '#send-message-btn']);
        expect(controls.every(Boolean)).toBeTruthy();
        for (const control of controls) {
            expect(control.width, control.selector).toBeGreaterThanOrEqual(40);
            expect(control.height, control.selector).toBeGreaterThanOrEqual(40);
            expect(Math.abs(control.centerY - controls[0].centerY), control.selector).toBeLessThanOrEqual(2);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBeTruthy();

        await page.locator('#chat-sidebar-toggle').click();
        await expect(page.locator('#chat-sidebar-panel')).toBeVisible();
        await page.waitForTimeout(350);
        await shot(page, `${name}-sidebar-dark`);
        const nav = await rects(page, ['.chat-sidebar-nav-item:nth-child(1) span', '.chat-sidebar-nav-item:nth-child(2) span', '.chat-sidebar-nav-item:nth-child(3) span', '.chat-sidebar-nav-item:nth-child(4) span', '.chat-sidebar-nav-item:nth-child(5) span']);
        for (const item of nav) expect(Math.abs(item.x - nav[0].x)).toBeLessThanOrEqual(2);

        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        await expect(page.locator('#help-modal')).toBeVisible();
        await page.waitForTimeout(350);
        await shot(page, `${name}-settings-dark`);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBeTruthy();

        const savedChats = page.locator('.settings-saved-chats-row');
        await savedChats.scrollIntoViewIfNeeded();
        await page.waitForTimeout(150);
        await expect(savedChats).toBeVisible();
        await expect(savedChats.locator('.settings-data-count')).toHaveCount(2);
        await expect(savedChats.locator('.settings-data-count').first()).toContainText('memory items');
        await expect(savedChats.locator('.settings-data-count').nth(1)).toContainText('chat records');
        await expect(savedChats.locator('.settings-saved-chats-icon path[d^="M3 12a9"]')).toHaveCount(1);
        await expect(savedChats.locator('.settings-saved-chats-icon path[d^="M12 22s8"]')).toHaveCount(0);
        const savedGeometry = await page.evaluate(() => {
            const row = document.querySelector('.settings-saved-chats-row');
            const title = row.querySelector('.settings-row-title');
            const summary = row.querySelector('.settings-privacy-summary');
            const remove = row.querySelector('.settings-remove-data-btn');
            const privacyChevron = document.querySelector('#settings-row-compliance .settings-chevron');
            const box = el => {
                const r = el.getBoundingClientRect();
                return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
            };
            return {
                row: box(row), title: box(title), summary: box(summary),
                remove: box(remove), privacyChevron: box(privacyChevron),
                chips: [...row.querySelectorAll('.settings-data-count')].map(box)
            };
        });
        expect(savedGeometry.remove.height).toBeGreaterThanOrEqual(44);
        expect(savedGeometry.remove.right).toBeLessThanOrEqual(savedGeometry.row.right + 1);
        expect(savedGeometry.summary.x).toBeCloseTo(savedGeometry.title.x, 0);
        for (const chip of savedGeometry.chips) {
            expect(chip.x).toBeGreaterThanOrEqual(savedGeometry.row.x);
            expect(chip.right).toBeLessThanOrEqual(savedGeometry.row.right + 1);
            expect(chip.bottom).toBeLessThanOrEqual(savedGeometry.row.bottom + 1);
        }
        if (width <= 640) {
            expect(savedGeometry.remove.x).toBeCloseTo(savedGeometry.title.x, 0);
            expect(savedGeometry.remove.y).toBeGreaterThanOrEqual(savedGeometry.summary.bottom);
        } else {
            expect(Math.abs(savedGeometry.remove.right - savedGeometry.privacyChevron.right)).toBeLessThanOrEqual(2);
        }
        await shot(page, `${name}-settings-saved-chats-dark`);

        await page.locator('.help-modal-ok-btn:visible').first().click();
        await page.locator('#text-input').fill('Explain this clearly');
        await page.keyboard.press('Enter');
        await expect(page.locator('.assistant-message-text').last()).toContainText('substitution', { timeout: 10000 });
        await page.evaluate(() => {
            const host = document.querySelector('.assistant-message-text:last-of-type') || document.querySelector('.assistant-message-text');
            host.insertAdjacentHTML('beforeend', `<div class="assistant-table-scroll-container"><table class="assistant-md-table"><thead><tr><th>Company</th><th>Latest model</th><th>Released</th><th>Source</th></tr></thead><tbody><tr><td>Example</td><td>Model</td><td>2027</td><td>Official</td></tr></tbody></table></div><div class="sources-collapsed"><button class="sources-toggle" type="button"><span class="sources-favicons"><img class="sources-favicon" alt="" src="/api/favicon?domain=example.com"></span>Sources</button></div>`);
            document.getElementById('chat-empty-state')?.classList.add('hidden');
        });
        await shot(page, `${name}-chat-dark`);
        const rails = await rects(page, ['.assistant-message-text', '.sources-toggle', '#input-bar-inner']);
        expect(Math.abs(rails[0].x - rails[1].x)).toBeLessThanOrEqual(2);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBeTruthy();
        const reactor = await rects(page, ['#send-message-btn', '.arc-reactor-icon']);
        expect(Math.abs((reactor[0].x + reactor[0].width / 2) - (reactor[1].x + reactor[1].width / 2))).toBeLessThanOrEqual(2);
        expect(await page.locator('text=Interrupted').count()).toBe(0);
    });
}

test('status label white shimmer sweeps left to right, reduced motion static', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto('/');
    await expect(page.locator('#text-input')).toBeVisible();
    const style = await page.evaluate(() => {
        const el = document.createElement('span');
        el.className = 'research-phase-active';
        el.textContent = 'Searching';
        document.body.append(el);
        const cs = getComputedStyle(el);
        return { animationName: cs.animationName, backgroundImage: cs.backgroundImage, fill: cs.webkitTextFillColor };
    });
    expect(style.animationName).toBe('jarvis-status-shimmer');
    expect(style.backgroundImage).toContain('linear-gradient');
    expect(style.backgroundImage).toContain('255, 255, 255');
    await shot(page, 'phone-status-searching');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reduced = await page.evaluate(() => getComputedStyle(document.querySelector('.research-phase-active')).animationName);
    expect(reduced).toBe('none');
});


test('home greeting is only Hi there and dismisses while composing or uploading', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
    await page.setViewportSize({ width: 390, height: 500 });
    await page.goto('/');
    const greeting = page.locator('#chat-empty-state');
    await expect(greeting).toBeVisible();
    await expect(greeting.locator('.home-greeting')).toHaveText('Hi there!');
    await expect(greeting.locator('.home-greeting-sub')).toHaveCount(0);
    const box = await greeting.boundingBox();
    const composer = await page.locator('#input-bar-inner').boundingBox();
    expect(box.y + box.height).toBeLessThanOrEqual(composer.y + 1);
    await page.locator('#text-input').fill('S');
    await expect(greeting).toBeHidden();
    await page.locator('#text-input').fill('');
    await expect(greeting).toBeVisible();
    await page.locator('#composer-file-input').setInputFiles({ name: 'ocr.txt', mimeType: 'text/plain', buffer: Buffer.from('OCR content') });
    await expect(greeting).toBeHidden();
});
