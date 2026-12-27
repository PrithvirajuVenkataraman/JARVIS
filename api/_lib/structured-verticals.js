/**
 * @file api/_lib/structured-verticals.js
 * @description Structured ground-truth vertical APIs (hybrid retrieval stack):
 *   - Hacker News Official Firebase API (zero key forever)
 *   - OpenAlex scholarly works API (zero key forever)
 *   - PubMed E-utilities biomedical API (zero key forever)
 *   - MusicBrainz / iTunes Search API (zero key forever)
 *   - TMDb Movie & TV API (free forever when TMDB_API_KEY is configured)
 *
 * Security & hygiene invariants:
 *   - Zero hardcoded entity answers or dictionaries; purely intent-gated live API calls.
 *   - Uses strict timeouts, public URL validation, and returns [] cleanly on any error.
 */

import { isPublicWebUrl } from './public-web-url.js';
import { researchTimeoutSignal } from '../../app/search/research-contract.mjs';

const HN_API_BASE = 'https://hacker-news.firebaseio.com/v0';
const OPENALEX_WORKS_URL = 'https://api.openalex.org/works';
const PUBMED_BASE = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils';
const MUSICBRAINZ_BASE = 'https://musicbrainz.org/ws/2';
const ITUNES_SEARCH_URL = 'https://itunes.apple.com/search';
const TMDB_BASE = 'https://api.themoviedb.org/3';
const USER_AGENT = 'JARVIS-Assistant/1.0 (https://jarvisjr.vercel.app)';


export function getTmdbApiKey(override) {
    return String(override ?? process.env.TMDB_API_KEY ?? '').trim();
}

export function isTmdbConfigured() {
    return Boolean(getTmdbApiKey());
}

function getDomain(url) {
    try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

async function fetchJson(url, { timeoutMs = 2500, signal, headers = {}, fetchFn = globalThis.fetch } = {}) {
    if (signal?.aborted) return null;
    const scope = researchTimeoutSignal(Math.max(300, Math.min(6000, timeoutMs)), signal);
    try {
        const res = await fetchFn(url, {
            method: 'GET',
            headers: { Accept: 'application/json', 'User-Agent': USER_AGENT, ...headers },
            signal: scope.signal
        });
        if (!res?.ok) {
            await res?.body?.cancel?.().catch(() => {});
            return null;
        }
        return await res.json().catch(() => null);
    } catch {
        return null;
    } finally {
        scope.dispose();
    }
}

function cleanEntityTerm(value) {
    return String(value || '').replace(/[?!.,;:"'()]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// Entity selection is router-slot parsing only: the named entity the
// router extracted (plus its role/context), else the router standalone
// query verbatim. Query wording is never keyword-stripped to guess an
// entity, and the work facet/kind slots decide catalog shape.
export function structuredEntityQuery(route, fallbackQuery = '', preferredTypes = []) {
    const entities = Array.isArray(route?.entities) ? route.entities.filter(e => cleanEntityTerm(e?.name)) : [];
    const entity = entities.find(e => preferredTypes.includes(String(e.type || '').toLowerCase())) || entities[0] || null;
    if (entity) {
        return {
            entity,
            query: cleanEntityTerm([entity.name, entity.roleOrContext].filter(Boolean).join(' '))
        };
    }
    return { entity: null, query: cleanEntityTerm(route?.standaloneQuery || fallbackQuery) };
}

function reconstructOpenAlexAbstract(invertedIndex) {
    if (!invertedIndex || typeof invertedIndex !== 'object') return '';
    const words = [];
    for (const [token, positions] of Object.entries(invertedIndex)) {
        if (!Array.isArray(positions)) continue;
        for (const pos of positions) {
            if (Number.isInteger(pos) && pos >= 0 && pos < 160) words[pos] = token;
        }
    }
    return words.filter(Boolean).join(' ').trim();
}

/**
 * Fetches live top stories from the official Hacker News Firebase API (zero key forever).
 */
export async function fetchHackerNewsTopStories(options = {}) {
    const limit = Math.max(1, Math.min(8, Number(options.limit) || 5));
    const timeoutMs = Math.max(600, Math.min(5000, Number(options.timeoutMs) || 2600));
    const fetchFn = options.fetchFn || globalThis.fetch;
    const scope = researchTimeoutSignal(timeoutMs, options.signal);
    try {
        const ids = await fetchJson(`${HN_API_BASE}/topstories.json`, { timeoutMs, signal: scope.signal, fetchFn });
        if (!Array.isArray(ids) || !ids.length) return [];
        const topIds = ids.slice(0, limit);
        const items = await Promise.all(topIds.map(id =>
            fetchJson(`${HN_API_BASE}/item/${encodeURIComponent(id)}.json`, { timeoutMs: Math.min(1800, timeoutMs), signal: scope.signal, fetchFn })
        ));
        const nowIso = new Date().toISOString();
        return items.filter(it => it && it.title).map((it, idx) => {
            const hnUrl = `https://news.ycombinator.com/item?id=${it.id}`;
            const targetUrl = it.url && isPublicWebUrl(it.url) ? it.url : hnUrl;
            const host = getDomain(targetUrl) || 'news.ycombinator.com';
            const score = Number(it.score) || 0;
            const comments = Number(it.descendants) || 0;
            const publishedIso = it.time ? new Date(Number(it.time) * 1000).toISOString() : nowIso;
            const snippet = `Rank #${idx + 1} on Hacker News right now: "${it.title}" (${host}) — ${score} points, ${comments} comments, posted by ${it.by || 'unknown'}. Discussion: ${hnUrl}`;
            return {
                title: `#${idx + 1} on Hacker News: ${it.title}`,
                url: targetUrl,
                domain: host,
                publisher: 'Hacker News',
                source: 'hacker_news_official',
                __provider: 'hacker_news_official',
                snippet,
                description: snippet,
                body: snippet,
                pubDate: publishedIso,
                publishedDate: publishedIso,
                publishedMs: it.time ? Number(it.time) * 1000 : Date.now(),
                trusted: true,
                qualitySignals: ['official_api', 'structured_vertical', 'free_public_api'],
                fetchedAt: nowIso
            };
        });
    } catch {
        return [];
    } finally {
        scope.dispose();
    }
}

/**
 * Searches OpenAlex scholarly works API (zero key forever).
 */
export async function searchOpenAlexWorks(query, options = {}) {
    const q = String(query || '').trim();
    if (!q) return [];
    const limit = Math.max(1, Math.min(5, Number(options.limit) || 3));
    const url = `${OPENALEX_WORKS_URL}?search=${encodeURIComponent(q)}&per-page=${limit}&sort=relevance_score:desc`;
    const data = await fetchJson(url, { timeoutMs: options.timeoutMs || 2600, signal: options.signal, fetchFn: options.fetchFn });
    const results = Array.isArray(data?.results) ? data.results : [];
    const nowIso = new Date().toISOString();
    return results.map(work => {
        const title = String(work?.display_name || work?.title || '').trim();
        const doi = String(work?.doi || '').trim();
        const workUrl = doi.startsWith('http') ? doi : (String(work?.primary_location?.landing_page_url || work?.id || '').trim());
        if (!title || !isPublicWebUrl(workUrl)) return null;
        const authors = (Array.isArray(work?.authorships) ? work.authorships : [])
            .slice(0, 4).map(a => a?.author?.display_name).filter(Boolean).join(', ');
        const year = work?.publication_year ? String(work.publication_year) : '';
        const venue = String(work?.primary_location?.source?.display_name || '').trim();
        const citations = Number(work?.cited_by_count) || 0;
        const abstract = reconstructOpenAlexAbstract(work?.abstract_inverted_index);
        const header = [authors && `Authors: ${authors}`, year && `Year: ${year}`, venue && `Journal: ${venue}`, `Citations: ${citations}`].filter(Boolean).join(' | ');
        const snippet = [header, abstract].filter(Boolean).join('. ').slice(0, 900);
        const pubDate = String(work?.publication_date || (year ? `${year}-01-01` : '')).trim();
        return {
            title,
            url: workUrl,
            domain: getDomain(workUrl) || 'openalex.org',
            publisher: venue || 'OpenAlex',
            source: 'openalex',
            __provider: 'openalex',
            snippet,
            description: snippet,
            body: snippet.length >= 120 ? snippet : '',
            pubDate,
            publishedDate: pubDate,
            trusted: true,
            qualitySignals: ['peer_reviewed_index', 'structured_vertical', 'free_public_api'],
            fetchedAt: nowIso
        };
    }).filter(Boolean);
}

/**
 * Searches PubMed via NCBI E-utilities (zero key forever).
 */
export async function searchPubMedArticles(query, options = {}) {
    const q = String(query || '').trim();
    if (!q) return [];
    const limit = Math.max(1, Math.min(5, Number(options.limit) || 3));
    const timeoutMs = Math.max(600, Math.min(5000, Number(options.timeoutMs) || 2800));
    const fetchFn = options.fetchFn || globalThis.fetch;
    const scope = researchTimeoutSignal(timeoutMs, options.signal);
    try {
        const esearch = await fetchJson(
            `${PUBMED_BASE}/esearch.fcgi?db=pubmed&term=${encodeURIComponent(q)}&retmax=${limit}&retmode=json&sort=relevance`,
            { timeoutMs, signal: scope.signal, fetchFn }
        );
        const ids = Array.isArray(esearch?.esearchresult?.idlist) ? esearch.esearchresult.idlist.slice(0, limit) : [];
        if (!ids.length) return [];
        const esummary = await fetchJson(
            `${PUBMED_BASE}/esummary.fcgi?db=pubmed&id=${encodeURIComponent(ids.join(','))}&retmode=json`,
            { timeoutMs: Math.min(1800, timeoutMs), signal: scope.signal, fetchFn }
        );
        const bucket = esummary?.result || {};
        const nowIso = new Date().toISOString();
        return ids.map(id => {
            const item = bucket[id];
            const title = String(item?.title || '').replace(/\.$/, '').trim();
            if (!title) return null;
            const authors = (Array.isArray(item?.authors) ? item.authors : []).slice(0, 4).map(a => a?.name).filter(Boolean).join(', ');
            const journal = String(item?.fulljournalname || item?.source || 'PubMed').trim();
            const pubDate = String(item?.pubdate || '').trim();
            const url = `https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(id)}/`;
            const snippet = [`PubMed PMID: ${id}`, authors && `Authors: ${authors}`, journal && `Journal: ${journal}`, pubDate && `Published: ${pubDate}`].filter(Boolean).join(' | ');
            return {
                title,
                url,
                domain: 'pubmed.ncbi.nlm.nih.gov',
                publisher: journal || 'PubMed',
                source: 'pubmed',
                __provider: 'pubmed',
                snippet,
                description: snippet,
                pubDate,
                publishedDate: pubDate,
                trusted: true,
                qualitySignals: ['biomedical_database', 'structured_vertical', 'free_public_api'],
                fetchedAt: nowIso
            };
        }).filter(Boolean);
    } catch {
        return [];
    } finally {
        scope.dispose();
    }
}

/**
 * Searches MusicBrainz & iTunes Search for albums, songs, and release dates (zero key forever).
 */
export async function searchMusicCatalog(query, options = {}) {
    const q = String(query || '').trim();
    if (!q) return [];
    const limit = Math.max(1, Math.min(5, Number(options.limit) || 3));
    const timeoutMs = Math.max(600, Math.min(5000, Number(options.timeoutMs) || 2600));
    const fetchFn = options.fetchFn || globalThis.fetch;
    const isAlbum = ['album'].includes(String(options.workKind || '').toLowerCase());
    const cleaned = cleanEntityTerm(options.entityQuery || q) || q;
    const nowIso = new Date().toISOString();

    const [mb, itunes] = await Promise.all([
        fetchJson(
            `${MUSICBRAINZ_BASE}/${isAlbum ? 'release-group' : 'recording'}?query=${encodeURIComponent(cleaned)}&fmt=json&limit=${limit}`,
            { timeoutMs, signal: options.signal, fetchFn }
        ),
        fetchJson(
            `${ITUNES_SEARCH_URL}?term=${encodeURIComponent(cleaned)}&media=music&entity=${isAlbum ? 'album' : 'song'}&limit=${limit}`,
            { timeoutMs, signal: options.signal, fetchFn }
        )
    ]);

    const out = [];
    const mbItems = Array.isArray(mb?.['release-groups']) ? mb['release-groups'] : (Array.isArray(mb?.recordings) ? mb.recordings : []);
    for (const item of mbItems.slice(0, limit)) {
        const title = String(item?.title || '').trim();
        if (!title || !item?.id) continue;
        const artist = (Array.isArray(item?.['artist-credit']) ? item['artist-credit'] : []).map(a => a?.name || a?.artist?.name).filter(Boolean).join(', ');
        const date = String(item?.['first-release-date'] || '').trim();
        const url = `https://musicbrainz.org/${isAlbum ? 'release-group' : 'recording'}/${encodeURIComponent(item.id)}`;
        const snippet = [title, artist && `by ${artist}`, item?.['primary-type'] && `Type: ${item['primary-type']}`, date && `Released: ${date}`].filter(Boolean).join(' — ');
        out.push({
            title: artist ? `${title} — ${artist}` : title,
            url,
            domain: 'musicbrainz.org',
            publisher: 'MusicBrainz',
            source: 'musicbrainz',
            __provider: 'musicbrainz',
            snippet,
            description: snippet,
            pubDate: date,
            publishedDate: date,
            trusted: true,
            qualitySignals: ['music_database', 'structured_vertical', 'free_public_api'],
            fetchedAt: nowIso
        });
    }

    for (const item of (Array.isArray(itunes?.results) ? itunes.results : []).slice(0, limit)) {
        const title = String(item?.trackName || item?.collectionName || '').trim();
        const url = String(item?.trackViewUrl || item?.collectionViewUrl || '').trim();
        if (!title || !isPublicWebUrl(url)) continue;
        const artist = String(item?.artistName || '').trim();
        const album = String(item?.collectionName || '').trim();
        const date = String(item?.releaseDate || '').slice(0, 10);
        const snippet = [title, artist && `by ${artist}`, album && `Album: ${album}`, date && `Released: ${date}`, item?.primaryGenreName && `Genre: ${item.primaryGenreName}`].filter(Boolean).join(' — ');
        out.push({
            title: artist ? `${title} — ${artist}` : title,
            url,
            domain: getDomain(url) || 'music.apple.com',
            publisher: 'Apple Music / iTunes',
            source: 'itunes_catalog',
            __provider: 'itunes_catalog',
            snippet,
            description: snippet,
            pubDate: date,
            publishedDate: date,
            trusted: true,
            qualitySignals: ['music_database', 'structured_vertical', 'free_public_api'],
            fetchedAt: nowIso
        });
    }
    return out.slice(0, limit * 2);
}

/**
 * Queries TMDb for structured movie/actor/director/release-date facts.
 * Free forever for non-commercial use when TMDB_API_KEY is configured; returns [] otherwise.
 */
export async function searchTmdb(query, options = {}) {
    const apiKey = getTmdbApiKey(options.apiKey);
    const q = String(query || '').trim();
    if (!apiKey || !q || options.signal?.aborted) return [];

    const limit = Math.max(1, Math.min(5, Number(options.limit) || 3));
    const timeoutMs = Math.max(600, Math.min(5000, Number(options.timeoutMs) || 2800));
    const fetchFn = options.fetchFn || globalThis.fetch;
    const scope = researchTimeoutSignal(timeoutMs, options.signal);
    const isBearer = apiKey.length > 40 || apiKey.includes('.');
    const headers = isBearer ? { Authorization: `Bearer ${apiKey}` } : {};
    const withKey = path => {
        const u = new URL(`${TMDB_BASE}${path}`);
        if (!isBearer) u.searchParams.set('api_key', apiKey);
        return u;
    };
    const nowIso = new Date().toISOString();
    const cleaned = cleanEntityTerm(options.entityQuery || q) || q;
    const wantsRecent = ['current', 'recent', 'scheduled'].includes(String(options.freshness || '').toLowerCase());
    const wantsDirector = ['credit', 'identity'].includes(String(options.workFacet || '').toLowerCase());
    const out = [];

    try {
        // 1. Movie title search (named title plus a role/fact term)
        const movieUrl = withKey('/search/movie');
        movieUrl.searchParams.set('query', cleaned);
        movieUrl.searchParams.set('include_adult', 'false');
        const movieData = await fetchJson(movieUrl.toString(), { timeoutMs: Math.min(1800, timeoutMs), signal: scope.signal, headers, fetchFn });
        const movieResults = Array.isArray(movieData?.results) ? movieData.results : [];

        if (movieResults.length && (!wantsRecent || movieResults[0].title?.toLowerCase() === cleaned.toLowerCase())) {
            const topMovie = movieResults[0];
            let director = '';
            let castList = '';
            if (wantsDirector) {
                const creditsUrl = withKey(`/movie/${encodeURIComponent(topMovie.id)}/credits`);
                const credits = await fetchJson(creditsUrl.toString(), { timeoutMs: Math.min(1500, timeoutMs), signal: scope.signal, headers, fetchFn });
                director = (Array.isArray(credits?.crew) ? credits.crew : []).filter(c => c?.job === 'Director').map(c => c.name).filter(Boolean).join(', ');
                castList = (Array.isArray(credits?.cast) ? credits.cast : []).slice(0, 5).map(c => c?.name).filter(Boolean).join(', ');
            }
            const tmdbUrl = `https://www.themoviedb.org/movie/${topMovie.id}`;
            const snippet = [
                `${topMovie.title} (${topMovie.release_date || 'TBA'})`,
                director && `Director: ${director}`,
                castList && `Cast: ${castList}`,
                topMovie.overview && String(topMovie.overview).slice(0, 320)
            ].filter(Boolean).join(' | ');
            out.push({
                title: `${topMovie.title} (${String(topMovie.release_date || '').slice(0, 4) || 'TBA'}) — TMDb`,
                url: tmdbUrl,
                domain: 'themoviedb.org',
                publisher: 'TMDb',
                source: 'tmdb',
                __provider: 'tmdb',
                snippet,
                description: snippet,
                body: snippet.length >= 120 ? snippet : '',
                pubDate: String(topMovie.release_date || ''),
                publishedDate: String(topMovie.release_date || ''),
                trusted: true,
                qualitySignals: ['movie_database', 'structured_vertical', 'free_public_api'],
                fetchedAt: nowIso
            });
        }

        // 2. Person filmography lookup (most recent work for a named person)
        if (String(options.entityType || '').toLowerCase() === 'person') {
            const personUrl = withKey('/search/person');
            personUrl.searchParams.set('query', cleaned);
            personUrl.searchParams.set('include_adult', 'false');
            const personData = await fetchJson(personUrl.toString(), { timeoutMs: Math.min(1800, timeoutMs), signal: scope.signal, headers, fetchFn });
            const people = (Array.isArray(personData?.results) ? personData.results : [])
                .filter(p => p?.known_for_department === 'Acting' || p?.known_for_department === 'Directing')
                .slice(0, 2);

            for (const person of people) {
                const creditsUrl = withKey(`/person/${encodeURIComponent(person.id)}/movie_credits`);
                const credits = await fetchJson(creditsUrl.toString(), { timeoutMs: Math.min(1500, timeoutMs), signal: scope.signal, headers, fetchFn });
                const castCredits = (Array.isArray(credits?.cast) ? credits.cast : [])
                    .filter(m => m?.title && m?.release_date)
                    .sort((a, b) => String(b.release_date).localeCompare(String(a.release_date)));
                const todayIso = new Date().toISOString().slice(0, 10);
                const released = castCredits.filter(m => String(m.release_date) <= todayIso).slice(0, 3);
                const upcoming = castCredits.filter(m => String(m.release_date) > todayIso).slice(0, 2);
                if (!released.length && !upcoming.length) continue;
                const personTmdbUrl = `https://www.themoviedb.org/person/${person.id}`;
                const relSummary = released.map(m => `${m.title} (${m.release_date})`).join(', ');
                const upSummary = upcoming.map(m => `${m.title} (${m.release_date})`).join(', ');
                const snippet = [
                    `${person.name} (TMDb ID ${person.id}, ${person.known_for_department})`,
                    relSummary && `Most recent released films: ${relSummary}`,
                    upSummary && `Upcoming films: ${upSummary}`
                ].filter(Boolean).join(' | ');
                out.push({
                    title: `${person.name} Filmography — TMDb`,
                    url: personTmdbUrl,
                    domain: 'themoviedb.org',
                    publisher: 'TMDb',
                    source: 'tmdb',
                    __provider: 'tmdb',
                    snippet,
                    description: snippet,
                    body: snippet.length >= 120 ? snippet : '',
                    pubDate: released[0]?.release_date || '',
                    publishedDate: released[0]?.release_date || '',
                    trusted: true,
                    qualitySignals: ['movie_database', 'structured_vertical', 'free_public_api'],
                    fetchedAt: nowIso
                });
            }
        }

        return out.slice(0, limit + 1);
    } catch {
        return [];
    } finally {
        scope.dispose();
    }
}

/**
 * Route-only dispatcher for free structured vertical APIs.
 * Executes exactly route.structuredVerticals (options.route, with
 * options.precomputedRoute accepted as the same router decision);
 * an empty list — or no router decision at all — fetches nothing.
 * Keyword intent regexes never select a vertical.
 */
export async function searchStructuredVerticals(query, options = {}) {
    const q = String(query || '').trim();
    const route = options.route || options.precomputedRoute || null;
    if (!q || options.signal?.aborted || route?.source !== 'llm_router') return [];
    const verticals = Array.isArray(route.structuredVerticals) ? route.structuredVerticals : [];
    if (!verticals.length) return [];
    const work = route.slots?.work || {};
    const common = { timeoutMs: options.timeoutMs, signal: options.signal, fetchFn: options.fetchFn };
    const tasks = [];
    if (verticals.includes('hacker_news')) {
        tasks.push(fetchHackerNewsTopStories({ limit: Math.min(5, options.limit || 5), ...common }));
    }
    if (verticals.includes('scholarly')) {
        const { query: entityQuery } = structuredEntityQuery(route, q, ['concept', 'other', 'person', 'company', 'event']);
        tasks.push(searchOpenAlexWorks(entityQuery || q, { limit: 3, ...common }));
    }
    if (verticals.includes('biomedical')) {
        const { query: entityQuery } = structuredEntityQuery(route, q, ['concept', 'other', 'person']);
        tasks.push(searchPubMedArticles(entityQuery || q, { limit: 3, ...common }));
    }
    if (verticals.includes('music_catalog')) {
        const { query: entityQuery } = structuredEntityQuery(route, q, ['other', 'product', 'person']);
        tasks.push(searchMusicCatalog(entityQuery || q, {
            limit: 3, ...common, entityQuery, workKind: work.kind || '', workFacet: work.facet || ''
        }));
    }
    if (verticals.includes('movies_tv') && isTmdbConfigured()) {
        const { entity, query: entityQuery } = structuredEntityQuery(route, q, ['other', 'product', 'person']);
        tasks.push(searchTmdb(entityQuery || q, {
            limit: 3, ...common, entityQuery, entityType: entity?.type || '',
            workKind: work.kind || '', workFacet: work.facet || '',
            freshness: route.temporal?.freshness || route.freshness || ''
        }));
    }
    if (!tasks.length) return [];
    const settled = await Promise.allSettled(tasks);
    return settled.flatMap(r => (r.status === 'fulfilled' && Array.isArray(r.value)) ? r.value : []);
}
