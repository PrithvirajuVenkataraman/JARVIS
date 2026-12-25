// Tier-1 latency helpers: prompt trimming + timing percentiles.
// No caching of answers: timings are in-memory diagnostics only.
export function trimPromptSection(text, maxChars, { keep = 'head' } = {}) {
  const value = String(text || '');
  if (!maxChars || value.length <= maxChars) return value;
  if (keep === 'tail') return `…[trimmed]\n${value.slice(-maxChars)}`;
  if (keep === 'both') {
    const half = Math.floor(maxChars / 2);
    return `${value.slice(0, half)}\n…[trimmed]…\n${value.slice(-half)}`;
  }
  return `${value.slice(0, maxChars)}\n…[trimmed]`;
}
export function percentile(values, p) {
  const sorted = [...values].filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}
const samples = [];
export function recordLatency(timing = {}) {
  samples.push({ ttftMs: timing.ttftMs || 0, totalMs: timing.totalMs || 0, routeMs: timing.routeMs || 0, searchMs: timing.searchMs || 0 });
  if (samples.length > 200) samples.splice(0, samples.length - 200);
  return latencySummary();
}
export function latencySummary() {
  const pick = k => samples.map(s => s[k]).filter(v => v > 0);
  return {
    count: samples.length,
    ttftP50Ms: percentile(pick('ttftMs'), 50), ttftP95Ms: percentile(pick('ttftMs'), 95),
    totalP50Ms: percentile(pick('totalMs'), 50), totalP95Ms: percentile(pick('totalMs'), 95),
    routeP50Ms: percentile(pick('routeMs'), 50), searchP50Ms: percentile(pick('searchMs'), 50)
  };
}
