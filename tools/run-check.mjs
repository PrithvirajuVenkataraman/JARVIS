import { spawn } from 'node:child_process';

export const CHECK_SUITES = [
    'lint', 'test:inline', 'test:deterministic', 'test:context',
    'test:integrations', 'test:speech', 'test:ui', 'test:math',
    'test:reliability', 'test:core', 'test:budget', 'test:response-quality',
    'test:boundaries', 'test:compliance', 'test:multimodal', 'test:api',
    'test:live-search', 'test:hygiene'
];

export function failureSummary(output) {
    const lines = String(output || '').split(/\r?\n/);
    const interesting = lines.filter(line => /✖|AssertionError|Error:|not ok|fail [1-9]/.test(line));
    return (interesting.length ? interesting : lines.slice(-20)).slice(-20).join('\n').slice(-3000);
}

function escapeAnnotation(value) {
    return value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function runSuite(suite) {
    return new Promise(resolve => {
        const child = spawn('npm', ['run', suite], { stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        for (const [stream, target] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
            stream.on('data', chunk => { output += chunk; target.write(chunk); });
        }
        child.on('error', error => resolve({ suite, code: 1, output: `${output}\n${error.stack || error}` }));
        child.on('close', code => resolve({ suite, code: code ?? 1, output }));
    });
}

if (import.meta.url === `file://${process.argv[1]}`) {
    for (const suite of CHECK_SUITES) {
        const result = await runSuite(suite);
        if (result.code !== 0) {
            if (process.env.GITHUB_ACTIONS === 'true') {
                console.log(`::error title=Check suite failed: ${suite}::${escapeAnnotation(failureSummary(result.output))}`);
            }
            process.exit(result.code);
        }
    }
}
