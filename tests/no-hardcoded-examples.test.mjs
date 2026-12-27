import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { inferCategory, searchExchangeRate, searchSports } from '../api/_lib/free-live/providers.js';

// Worked examples live in tests only. Production logic must resolve
// names, places, businesses, leagues and currencies from the user's
// words plus live/ICU data, never from baked-in example tables.

test('production code carries no worked-example entities or place tables', async () => {
    const files = [
        'app/legacy-runtime.js', 'app/document-rag.js', 'app/frontend-routing.js',
        'api/_lib/places.js', 'api/_lib/llm-router.js', 'api/_lib/integration-adapters.js',
        'api/_lib/free-live/providers.js', 'api/_lib/free-live/classifier.js',
        'app/integrations/registry.js', 'app/integrations/tool-definitions.js'
    ];
    const banned = /Megna Foods|Meghana Foods|Jana Nayagan|Nenjukkul|CITY_COORDS|majorCityList|expandStateAbbreviation|Indian Premier League|English Premier League|ISO2_TO_ISO3|ROUTING_REGRESSION_CASES|flatTownSignals|Chidambaram is generally flat|generalized Cannizzaro|super bowl lviii/i;
    for (const file of files) {
        const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
        assert.doesNotMatch(source, banned, file);
    }
});

test('any ISO currency pair resolves from ICU data, ambiguous names do not guess', async t => {
    const seen = [];
    t.mock.method(globalThis, 'fetch', async target => {
        seen.push(String(target));
        return Response.json({ rates: { NZD: 1.9 }, time_last_update_utc: 'now' });
    });
    const result = await searchExchangeRate('10 CHF to NZD');
    assert.equal(result.length, 1);
    assert.match(result[0].title, /CHF to NZD/);
    assert.match(seen[0], /latest\/CHF$/);
    // "dollar" alone is many currencies; never silently pick one.
    assert.deepEqual(await searchExchangeRate('dollar to euro'), []);
});

test('generic sport word assumes no league; named league resolves via league search', async t => {
    const generic = await searchSports('cricket standings');
    assert.equal(generic.unsupported, true);
    const hosts = [];
    t.mock.method(globalThis, 'fetch', async target => {
        const url = new URL(target);
        hosts.push(url.pathname.split('/').pop());
        if (url.pathname.endsWith('search_all_leagues.php')) {
            assert.equal(url.searchParams.get('l'), 'Bundesliga');
            return Response.json({ leagues: [{ strLeague: 'German Bundesliga', strLeagueAlternate: 'Bundesliga' }] });
        }
        assert.equal(url.searchParams.get('l'), 'German Bundesliga');
        return Response.json({ teams: [{ strTeam: 'Example FC', strLeague: 'German Bundesliga' }] });
    });
    const named = await searchSports('Bundesliga standings');
    assert.equal(named.results.length, 1);
    assert.deepEqual(hosts, ['search_all_leagues.php', 'search_all_teams.php']);
});

test('category inference uses generic vocabulary, not named entities', () => {
    assert.equal(inferCategory('league standings'), 'sports');
    assert.equal(inferCategory('cryptocurrency price'), 'crypto');
    assert.equal(inferCategory('CHF to NZD exchange rate'), 'finance');
});
