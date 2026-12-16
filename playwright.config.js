import { defineConfig } from '@playwright/test';
const development = process.env.JARVIS_BROWSER_DEV === '1';
const baseURL = `http://127.0.0.1:${development ? 4174 : 4173}`;
export default defineConfig({
    testDir: './tests/browser',
    timeout: 30000,
    fullyParallel: false,
    workers: 1,
    retries: 0,
    outputDir: development ? 'scratch/browser-dev-results' : 'scratch/browser-results',
    reporter: [
        ['list'],
        ['html', { outputFolder: development ? 'scratch/browser-dev-report' : 'scratch/browser-report', open: 'never' }],
        ...(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE ? [['json']] : [])
    ],
    use: { baseURL, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
    projects: ['chromium', 'firefox', 'webkit'].map(browserName => ({
        name: browserName,
        use: {
            browserName,
            // The voice fixtures supply a synthetic microphone outside getUserMedia.
            // Authorize its Web Audio source just as the real microphone is authorized.
            ...(browserName === 'firefox' ? { launchOptions: { firefoxUserPrefs: {
                'media.autoplay.default': 0,
                'media.autoplay.block-webaudio': false
            } } } : {})
        }
    })),
    webServer: { command: 'node tools/browser-fixture-server.mjs', url: baseURL, reuseExistingServer: false }
});
