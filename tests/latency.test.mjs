import test from 'node:test';
import assert from 'node:assert/strict';
import { trimPromptSection, percentile, recordLatency } from '../api/_lib/latency.js';
import { readFileSync } from 'node:fs';
test('prompt trim caps rag/context preserving ends', () => {
  assert.equal(trimPromptSection('abc', 10), 'abc');
  assert.ok(trimPromptSection('x'.repeat(100), 10).length < 30);
  assert.ok(trimPromptSection('0123456789'.repeat(10), 10, { keep: 'tail' }).endsWith('89'));
});
test('percentiles and summary', () => {
  assert.equal(percentile([10, 20, 30, 40], 50), 20);
  const s = recordLatency({ ttftMs: 100, totalMs: 500, routeMs: 50, searchMs: 80 });
  assert.ok(s.count >= 1 && s.ttftP50Ms > 0);
});
test('speculative search wired parallel to router, discarded paths preserved', () => {
  const src = readFileSync(new URL('../api/chat-groq.js', import.meta.url), 'utf8');
  assert.match(src, /speculativeSearchPromise/);
  assert.match(src, /timing\.routeMs/);
  assert.match(src, /trimPromptSection\(ragBlock/);
});
test('check runner covers every suite and summarizes failures for CI annotations', async () => {
  const { CHECK_SUITES, failureSummary } = await import('../tools/run-check.mjs');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.scripts.check, 'node tools/run-check.mjs');
  assert.ok(CHECK_SUITES.every(suite => pkg.scripts[suite]), 'every check suite is a real npm script');
  assert.match(failureSummary('ok\n✖ named failure\nAssertionError: boom'), /named failure/);
});
