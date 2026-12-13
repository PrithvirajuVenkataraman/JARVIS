import { test, expect } from '@playwright/test';

test('YouTube preview loads only on click and leaves the source link available', async ({ page }) => {
    let playerRequests = 0;
    await page.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
    await page.route('https://**/*', async route => {
        const host = new URL(route.request().url()).hostname;
        if (host === 'www.youtube-nocookie.com' || host === 'player.vimeo.com') {
            playerRequests++;
            await route.fulfill({ contentType: 'text/html', body: '<h1>Player fixture</h1>' });
        } else await route.abort();
    });
    await page.goto('/');
    await page.waitForFunction(() => window.__jarvisModernReady);
    await page.evaluate(() => {
        const host = document.createElement('section');
        host.id = 'video-preview-fixture';
        host.style.cssText = 'position:fixed;z-index:500;inset:70px 16px auto;max-height:70vh;overflow:auto;background:#121212';
        host.innerHTML = window.JarvisMarkupSecurity.sanitizeAssistantMarkup(window.JarvisMarkdownRenderer.renderMarkdown(
            '[Example video](https://www.youtube.com/watch?v=abcdefghijk)\n\n[Unrelated link](https://example.com/watch?v=abcdefghijk)'
        ));
        document.body.prepend(host);
    });
    const fixture = page.locator('#video-preview-fixture');
    await expect(fixture.getByRole('link', { name: 'Example video' })).toHaveAttribute('href', 'https://www.youtube.com/watch?v=abcdefghijk');
    await expect(fixture.getByRole('button', { name: 'Open video player' })).toHaveCount(1);
    await expect(fixture.locator('iframe')).toHaveCount(0);
    expect(playerRequests).toBe(0);
    await fixture.getByRole('button', { name: 'Open video player' }).click();
    await expect(fixture.locator('iframe')).toHaveAttribute('src', 'https://www.youtube-nocookie.com/embed/abcdefghijk');
    await expect.poll(() => playerRequests).toBe(1);
    await fixture.getByRole('button', { name: 'Close video player' }).click();
    await expect(fixture.locator('iframe')).toHaveCount(0);

    // Verify official Vimeo preview link toggles click-to-load DNT iframe safely while untrusted links stay plain anchors
    await page.evaluate(() => {
        document.getElementById('video-preview-fixture')?.remove();
        const host = document.createElement('section');
        host.id = 'vimeo-preview-fixture';
        host.style.cssText = 'position:fixed;z-index:500;inset:70px 16px auto;max-height:70vh;overflow:auto;background:#121212';
        host.innerHTML = window.JarvisMarkupSecurity.sanitizeAssistantMarkup(window.JarvisMarkdownRenderer.renderMarkdown(
            '[Sample Vimeo lecture](https://vimeo.com/76979871)\n\n[Blocked embed](https://evil-vimeo.example.com/76979871)'
        ));
        document.body.prepend(host);
    });
    const vimeoFixture = page.locator('#vimeo-preview-fixture');
    await expect(vimeoFixture.getByRole('button', { name: 'Open video player' })).toHaveCount(1);
    await expect(vimeoFixture.locator('iframe')).toHaveCount(0);
    await vimeoFixture.getByRole('button', { name: 'Open video player' }).click();
    await expect(vimeoFixture.locator('iframe')).toHaveAttribute('src', 'https://player.vimeo.com/video/76979871?dnt=1');
    await vimeoFixture.getByRole('button', { name: 'Close video player' }).click();
    await expect(vimeoFixture.locator('iframe')).toHaveCount(0);
});
