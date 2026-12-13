import { expect, test } from '@playwright/test';

test('music workbench reads a local score and rejects declared entities', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('jarvis_permission_intro_v1', 'true'));
    const observed = [];
    await page.route('https://**/*', route => route.abort());
    page.on('request', request => { if (request.url().includes('music-private-fixture')) observed.push(request.url()); });
    await page.goto('/');
    await page.waitForFunction(() => window.__jarvisModernReady);
    await page.evaluate(() => {
        const host = document.createElement('section');
        host.id = 'music-workbench-fixture';
        host.style.cssText = 'position:fixed;z-index:500;inset:70px 16px auto;max-height:70vh;overflow:auto;background:#121212';
        const markup = window.JarvisMarkdownRenderer.renderMarkdown('```visual\n{"type":"music","mode":"inspect","title":"Inspect a score"}\n```');
        host.innerHTML = window.JarvisMarkupSecurity.sanitizeAssistantMarkup(markup);
        document.body.prepend(host);
    });
    const fixture = page.locator('#music-workbench-fixture');
    const chooser = fixture.locator('input[type=file]');
    await expect(chooser).toBeVisible();
    await chooser.setInputFiles({ name: 'music-private-fixture.musicxml', mimeType: 'application/xml', buffer: Buffer.from('<score-partwise><part id="P1"><measure number="1"><attributes><time><beats>4</beats><beat-type>4</beat-type></time></attributes><direction><sound tempo="120"/></direction><note><pitch><step>A</step><octave>4</octave></pitch><duration>1</duration></note></measure></part></score-partwise>') });
    await expect(fixture.getByRole('status')).toContainText('Pitch preview: A4');
    await expect(fixture.getByRole('status')).toContainText('120.0 BPM');
    await expect(fixture.getByRole('img')).toBeVisible();
    await chooser.setInputFiles({ name: 'unsafe.musicxml', mimeType: 'application/xml', buffer: Buffer.from('<!DOCTYPE score-partwise SYSTEM "https://example.com/music-private-fixture"><score-partwise/>') });
    await expect(fixture.getByRole('status')).toContainText('must omit DTD and entity');
    expect(observed).toEqual([]);
});
