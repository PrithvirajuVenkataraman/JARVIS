import { spawn } from 'node:child_process';
import { reportBrowserFailures } from './report-browser-failures.mjs';
const child = spawn(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', ...process.argv.slice(2)], {
    stdio: 'inherit', windowsHide: true, env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: '0' }
});
child.on('exit', code => {
    // In CI the JSON summary exists; surface failures as annotations so a
    // red run names the failing tests without needing signed-in log access.
    if (code && process.env.PLAYWRIGHT_JSON_OUTPUT_FILE) reportBrowserFailures();
    process.exitCode = code || 0;
});
