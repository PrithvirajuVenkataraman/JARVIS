// Opt-in, read-only network checks. Use only public sample inputs, never chat history.
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { INTEGRATIONS } from '../app/integrations/registry.js';
import searchHandler, { MCP_TOOL_DEFINITIONS } from '../api/search.js';
import { isPublicWebUrl } from '../api/_lib/public-web-url.js';

const examples = JSON.parse(await readFile(new URL('../docs/integrations/expansion-validation.json', import.meta.url), 'utf8')).results;
const specificQueries = {
    'us-nws': 'United States NWS weather alerts for TX',
    'open-food-facts': 'Open Food Facts barcode 3017620422003'
};
const probes = [
    ['context7_docs', { libraryName: 'FastAPI', query: 'Dependency injection' }],
    ['deepwiki_ask', { repoName: 'facebook/react', mode: 'structure' }],
    ['datetime_context', { location: 'Kathmandu, Nepal' }],
    ['dictionary_lookup', { word: 'serendipity' }],
    ['currency_fx', { from: 'USD', to: 'EUR', amount: 10 }],
    ['package_registry_lookup', { ecosystem: 'npm', packageName: 'is-number' }],
    ['package_registry_lookup', { ecosystem: 'pypi', packageName: 'fastapi' }],
    ['science_literature_lookup', { doi: '10.1038/nature14539' }],
    ['music_theory', { operation: 'frequency', midi: 69 }],
    ['web_fetch', { url: 'https://www.iana.org/help/example-domains' }],
    ['web_search', { query: 'IANA example domain names documentation', limit: 3 }],
    ...INTEGRATIONS.filter(p => p.enabled && p.type !== 'local_compute').map(({ id }) =>
        ['integration_lookup', { provider: id, query: specificQueries[id] || examples.find(row => row.provider === id)?.query }])
];
for (const tool of MCP_TOOL_DEFINITIONS) {
    if (!probes.some(([name]) => name === tool.name)) throw Error('Missing probe for ' + tool.name);
}
const filter = process.argv.slice(2);
let total = 0;
const failed = [];
for (const [name, args] of probes) {
    const label = args.provider || args.ecosystem || name;
    if (filter.length && !filter.includes(label) && !filter.includes(name)) continue;
    const id = ++total;
    const started = Date.now();
    const res = {
        setHeader() {}, status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; this.writableEnded = true; }, end() { this.writableEnded = true; }
    };
    try {
        await searchHandler({ method: 'POST', headers: { 'content-type': 'application/json' },
            body: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } } }, res);
        const result = res.body?.result;
        const text = result?.content?.[0]?.text?.trim();
        if (res.statusCode !== 200 || res.body?.id !== id || !text || result.isError) throw Error('no usable response');
        if (name === 'web_search') {
            if (!JSON.parse(text).some(row => isPublicWebUrl(row.url))) throw Error('no results');
        } else if (name === 'music_theory') {
            if (result.structuredContent?.frequencyHz !== 440) throw Error('unexpected frequency');
        } else if (name !== 'web_fetch' && !result.sources?.some(s => isPublicWebUrl(s.url))) throw Error('missing attribution');
        if (args.provider && (result.structuredContent?.provider !== args.provider || !result.structuredContent.records?.length)) throw Error('missing records');
        console.log('PASS', label, Date.now() - started, 'ms');
    } catch (err) {
        failed.push(label);
        console.error('FAIL', label, res.statusCode, err.message);
    }
    // Respect the local search route's 60 requests per minute limit.
    await delay(Math.max(0, 1050 - (Date.now() - started)));
}
console.log({ passed: total - failed.length, total, failed });
if (!total || failed.length) process.exitCode = 1;
