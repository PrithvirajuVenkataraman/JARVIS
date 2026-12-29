import test from 'node:test';
import assert from 'node:assert/strict';
import { quotaFallbackDisclosure, chatFailurePayload } from '../api/_lib/model-failure.js';
import { readFileSync } from 'node:fs';
test('quota fallback disclosed, free-tier named', () => {
  const d = quotaFallbackDisclosure([{upstream:{provider:'gemini',model:'gemini-3.8-flash',status:429,reasonCode:'quota_exhausted'}}], 'groq');
  assert.match(d.message, /Free-tier limit reached on gemini-3\.8-flash; answered with a fallback \(groq\)/);
  assert.equal(quotaFallbackDisclosure([{status:500}]), null);
});
test('all-quota failure names free-tier', () => {
  const {payload} = chatFailurePayload(true, [{upstream:{status:429,reasonCode:'rate_limited'}}]);
  assert.match(payload.response, /free-tier/);
});
test('clean model badge hides failover/free-tier clutter while payload keeps quotaDisclosure', () => {
  const app = readFileSync(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
  const api = readFileSync(new URL('../api/chat-groq.js', import.meta.url), 'utf8');
  assert.doesNotMatch(app, /free-tier limit, fallback used/);
  assert.doesNotMatch(app, /'\s*\(Failover\)'/);
  assert.match(api, /quotaDisclosure: streamResult\.quotaDisclosure/);
  assert.match(api, /quotaDisclosure: selectedPass\.quotaDisclosure/);
});
