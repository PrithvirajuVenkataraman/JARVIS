import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { INTEGRATIONS } from '../app/integrations/registry.js';
import { planAndRunMcpToolsForQuery } from '../api/_lib/mcp-tools.js';
import { resolveIntegrationGeography, selectIntegrations } from '../api/_lib/integration-selector.js';

const checks = JSON.parse(await readFile(new URL('../docs/integrations/expansion-validation.json', import.meta.url), 'utf8')).results;
// Adapter probes often contain only a search term. Selector cases also state
// the type of information the user wants. Both distributions are evaluated.
const targeted = {
    openalex: 'Find academic papers indexed by OpenAlex about climate change',
    doaj: 'Find open access journals in DOAJ about climate',
    zenodo: 'Find Zenodo research datasets on climate',
    'clinical-trials': 'Find recruiting clinical trials for asthma',
    rxnorm: 'What is the RxNorm RxCUI for acetaminophen?',
    pubchem: 'Find the PubChem compound molecular formula for water',
    uniprot: 'Find the UniProt protein accession P69905',
    'rcsb-pdb': 'Find the PDB crystal structure 4HHB',
    'ebi-ols': 'Find asthma in the EBI ontology lookup service',
    'github-repos': 'Find the React GitHub repository',
    stackexchange: 'Find Stack Exchange discussions about parsing CSV in Python',
    'crates-io': 'Look up the serde Rust crate on crates.io',
    'tamil-wikipedia': 'தமிழ் Wikipedia சென்னை பற்றி சொல்லுங்கள்',
    'france-geo': 'Find official commune data for Lyon, France',
    gbif: 'Find GBIF biodiversity records for Panthera',
    'open-library': 'Find editions of the book Pride and Prejudice in Open Library',
    wikidata: 'Find the Wikidata item for Ilaiyaraaja',
    'wikimedia-commons': 'Find a Wikimedia Commons video of a solar eclipse',
    tvmaze: 'Find the TV show Planet Earth on TVMaze',
    'open-food-facts': 'Find oat milk nutrition on Open Food Facts',
    'music-theory': 'Tell me the notes of a C major chord'
};
const noWeb = { webMode: 'off' };
const conflictingLocation = { geographicPreference: 'India', locationAuthorized: true, userLocation: { country: 'India', city: 'Chennai' } };
const timings = [];
const results = [];
for (const entry of INTEGRATIONS) {
    const probe = checks.find(row => row.provider === entry.id)?.query;
    const query = targeted[entry.id] || probe;
    assert.ok(query, `Missing selector scenario for ${entry.id}`);
    const geography = resolveIntegrationGeography(query, conflictingLocation);
    const resolved = selectIntegrations(query, geography.source === 'query' ? conflictingLocation : {});
    for (let repeat = 0; repeat < 8; repeat++) {
        const start = performance.now();
        selectIntegrations(query);
        timings.push(performance.now() - start);
    }
    if (geography.source === 'query') {
        assert.deepEqual(resolved.map(row => row.id), selectIntegrations(query).map(row => row.id), `Device location changed explicit query ${entry.id}`);
    }
    assert.ok(!selectIntegrations(query, noWeb).some(row => row.id !== 'music-theory'));
    if (!entry.enabled) assert.ok(!resolved.some(row => row.id === entry.id), `Disabled provider selected: ${entry.id}`);
    results.push({
        id: entry.id, enabled: entry.enabled, query, geography,
        bareProbeRank: probe ? selectIntegrations(probe).findIndex(row => row.id === entry.id) + 1 : null,
        intentRank: resolved.findIndex(row => row.id === entry.id) + 1,
        selected: resolved.map(row => row.id)
    });
}
// Legacy MCP planning runs through the existing adapter tests. With web off
// the planner must make no external request for either of these topics.
for (const query of ['Context7 FastAPI reference', 'Ask DeepWiki about facebook/react']) {
    const plan = await planAndRunMcpToolsForQuery({ message: query, webMode: 'off' });
    assert.ok(!plan?.sources?.length);
}

const eligible = results.filter(row => row.enabled);
timings.sort((a, b) => a - b);
const summary = {
    providers: results.length,
    enabled: eligible.length,
    disabled: results.length - eligible.length,
    intentTop1: eligible.filter(row => row.intentRank === 1).length,
    intentTop3: eligible.filter(row => row.intentRank > 0).length,
    bareProbeTop3: eligible.filter(row => row.bareProbeRank > 0).length,
    bareProbeCount: eligible.filter(row => row.bareProbeRank !== null).length,
    latencySamples: timings.length,
    warmP95Ms: Number(timings[Math.ceil(timings.length * 0.95) - 1].toFixed(2)),
    misses: eligible.filter(row => !row.intentRank).map(row => ({ id: row.id, selected: row.selected }))
};
await mkdir('scratch', { recursive: true });
await writeFile('scratch/integration-selection-eval.json', JSON.stringify({ summary, results }, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
assert.deepEqual(summary.misses, []);
