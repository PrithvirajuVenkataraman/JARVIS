// Surface Playwright failures as GitHub Actions annotations.
//
// Job logs and artifacts require a signed-in GitHub session, so a red
// Quality run otherwise shows only "Process completed with exit code 1".
// Annotations are readable through the public check-runs API, which makes
// the exact failing browser tests diagnosable from anywhere.
import { readFileSync, appendFileSync } from 'node:fs';

export function reportBrowserFailures(summaryPath = process.env.PLAYWRIGHT_JSON_OUTPUT_FILE || 'scratch/browser-results/summary.json') {

    const escapeData = value => String(value).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
    const escapeProperty = value => escapeData(value).replaceAll(':', '%3A').replaceAll(',', '%2C');
    const stripAnsi = value => String(value).replace(/\u001b\[[0-9;]*m/g, '');

    let report;
    try {
        report = JSON.parse(readFileSync(summaryPath, 'utf8'));
    } catch (error) {
        console.log(`::error title=Browser results unavailable::Could not read ${escapeData(summaryPath)}: ${escapeData(error.message)}`);
        return;
    }

    const failures = [];
    const walk = suites => {
        for (const suite of suites || []) {
            for (const spec of suite.specs || []) {
                for (const test of spec.tests || []) {
                    if (test.status === 'expected' || test.status === 'skipped') continue;
                    const result = (test.results || []).find(entry => entry.error) || {};
                    const message = stripAnsi(result.error?.message || test.status)
                        .split('\n').map(line => line.trim()).filter(Boolean).slice(0, 3).join(' ');
                    failures.push({
                        project: test.projectName || 'browser',
                        file: `tests/browser/${spec.file}`,
                        line: spec.line || 1,
                        title: spec.title,
                        message: message.slice(0, 400)
                    });
                }
            }
            walk(suite.suites);
        }
    };
    walk(report.suites);

    const stats = report.stats || {};
    const counts = `${stats.expected ?? 0} passed, ${stats.unexpected ?? failures.length} failed, ${stats.skipped ?? 0} skipped, ${stats.flaky ?? 0} flaky`;
    console.log(`::error title=Browser regression summary::${escapeData(counts)}`);

    for (const failure of failures.slice(0, 20)) {
        console.log(
            `::error file=${escapeProperty(failure.file)},line=${failure.line},` +
            `title=${escapeProperty(`[${failure.project}] ${failure.title}`)}::${escapeData(failure.message)}`
        );
    }
    if (failures.length > 20) {
        console.log(`::error title=Browser regression summary::${escapeData(`${failures.length - 20} further failures are in the browser-results artifact`)}`);
}

if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = failures.map(failure =>
        `| ${failure.project} | ${failure.file}:${failure.line} | ${failure.title.replaceAll('|', '\\|')} |`);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `## Browser regression failures\n\n${counts}\n\n| Browser | Location | Test |\n| --- | --- | --- |\n${rows.join('\n')}\n`);
}
}

if (import.meta.url === `file://${process.argv[1]}`) reportBrowserFailures();
