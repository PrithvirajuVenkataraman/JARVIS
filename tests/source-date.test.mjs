import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDocumentDate, computeTemporalScore, extractQueryDateIntent, hybridRerank } from '../api/_lib/hybrid-reranker.js';
import { parseSourceDate } from '../app/bounded-live-research.js';

const NOW = Date.UTC(2026, 11, 28, 12);
const SEP_2 = Date.UTC(2026, 8, 2);
const FEB_9 = Date.UTC(2026, 1, 9);

test('ambiguous numeric structured date follows source locale, even on .com', () => {
    assert.equal(parseDocumentDate({ publishedDate: '09/02/2026', locale: 'en-GB', url: 'https://example.com/a' }, NOW), FEB_9);
    assert.equal(parseDocumentDate({ publishedDate: '09/02/2026', locale: 'en-US', url: 'https://example.com/a' }, NOW), SEP_2);
    assert.equal(parseDocumentDate({ publishedDate: '02/09/2026', timezone: 'Europe/London', url: 'https://example.com/a' }, NOW), SEP_2);
    assert.equal(parseDocumentDate({ publishedDate: '02/09/2026', timezone: 'America/New_York', url: 'https://example.com/a' }, NOW), FEB_9);
    assert.equal(parseSourceDate({ date: '09/02/2026', locale: 'en-GB', url: 'https://example.com/a' }, NOW), FEB_9);
});

test('month-name, dotted, two-digit-year and timezone-abbreviation dates', () => {
    assert.equal(parseDocumentDate({ publishedDate: '2 September 2026' }, NOW), SEP_2);
    assert.equal(parseDocumentDate({ publishedDate: 'September 2, 2026' }, NOW), SEP_2);
    assert.equal(parseDocumentDate({ publishedDate: '02.09.2026' }, NOW), SEP_2);
    assert.equal(parseDocumentDate({ publishedDate: '09/02/26', locale: 'en-US' }, NOW), SEP_2);
    assert.equal(parseDocumentDate({ publishedDate: '02/09/26', locale: 'en-GB' }, NOW), SEP_2);
    assert.equal(parseDocumentDate({ publishedDate: 'Wed, 02 Sep 2026 10:00:00 GMT' }, NOW), SEP_2 + 10 * 3600000);
    assert.equal(parseDocumentDate({ publishedDate: 'Sep 2, 2026 10:00 AM EST' }, NOW), SEP_2 + 15 * 3600000);
    assert.equal(parseDocumentDate({ publishedDate: '2026-09-02T10:00:00+05:30' }, NOW), SEP_2 + 4.5 * 3600000);
});

test('rollover dates rejected, relative a/an forms parsed', () => {
    assert.equal(parseDocumentDate({ publishedDate: '30/02/2026', locale: 'en-GB' }, NOW), null);
    assert.equal(parseDocumentDate({ snippet: 'a day ago - update' }, NOW), NOW - 86400000);
    assert.equal(parseDocumentDate({ snippet: 'an hour ago - update' }, NOW), NOW - 3600000);
    assert.equal(parseDocumentDate({ publishedDate: 'a week ago' }, NOW), NOW - 7 * 86400000);
});

test('snippet and URL numeric dates use locale', () => {
    assert.equal(parseDocumentDate({ snippet: 'Published 09/02/2026 by staff', locale: 'en-GB', url: 'https://example.com/a' }, NOW), FEB_9);
    assert.equal(parseDocumentDate({ url: 'https://example.com/uk/02/09/2026/story' }, NOW), SEP_2);
    assert.equal(parseDocumentDate({ url: 'https://example.com/us/09/02/2026/story' }, NOW), SEP_2);
    assert.equal(parseDocumentDate({ url: 'https://example.com/2026/sep/2/story' }, NOW), SEP_2);
});

test('future dates do not get maximum freshness; target month honours year', () => {
    const intent = extractQueryDateIntent('latest updates');
    assert.ok(computeTemporalScore(NOW + 30 * 86400000, intent, NOW) < 0.2);
    assert.equal(computeTemporalScore(NOW + 12 * 3600000, intent, NOW), 1);
    const monthIntent = extractQueryDateIntent('September 2025 updates');
    assert.equal(monthIntent.type, 'target_month');
    assert.equal(monthIntent.targetYear, 2025);
    assert.ok(computeTemporalScore(Date.UTC(2025, 8, 15), monthIntent, NOW)
        > computeTemporalScore(Date.UTC(2026, 8, 15), monthIntent, NOW));
});

test('reranker ranks a correctly-dated US source as fresh', async () => {
    const ranked = await hybridRerank('latest telescope update', [
        { title: 'Telescope update', url: 'https://example.com/old', snippet: 'Telescope update details', publishedDate: '01/02/2026', locale: 'en-US' },
        { title: 'Telescope update', url: 'https://example.com/new', snippet: 'Telescope update details', publishedDate: '12/27/2026', locale: 'en-US' }
    ], { now: NOW, skipEmbedding: true });
    assert.equal(ranked[0].url, 'https://example.com/new');
    assert.equal(ranked[0].publishedMs, Date.UTC(2026, 11, 27));
});
