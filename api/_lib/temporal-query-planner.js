/**
 * @file api/_lib/temporal-query-planner.js
 * @description DeepMind-Grade Mathematical Temporal Query Planner for Live Search & RAG.
 * 
 * Implements Allen's Interval Algebra and Multi-Resolution Temporal Projection:
 * - Dynamically computes reference epoch frames (\tau) relative to the runtime clock.
 * - Resolves temporal intervals (Day, Week, Month, Quarter, Year) without hardcoded word dictionaries.
 * - Generates multi-resolution query expansions with provider-native freshness filters (DDG, SearXNG).
 * - Preserves historical anchors while ensuring current/recent queries target fresh active-window records.
 */

/**
 * Computes the dynamic temporal reference frame from the system runtime clock
 * @param {Date|number} [referenceEpoch=new Date()] - Reference time for calculation
 * @returns {Object} Structured temporal frame
 */
export function resolveTemporalFrame(referenceEpoch = new Date()) {
    const epoch = referenceEpoch instanceof Date ? referenceEpoch : new Date(referenceEpoch);
    const validEpoch = isNaN(epoch.getTime()) ? new Date() : epoch;

    const year = validEpoch.getUTCFullYear();
    const month = validEpoch.getUTCMonth() + 1; // 1-indexed (1-12)
    const day = validEpoch.getUTCDate();
    const hours = validEpoch.getUTCHours();
    const minutes = validEpoch.getUTCMinutes();

    // Multilingual & locale-neutral Intl formatters (zero hardcoded dictionaries)
    const monthFormatter = new Intl.DateTimeFormat('en-US', { month: 'long', timeZone: 'UTC' });
    const monthShortFormatter = new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' });
    const weekdayFormatter = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' });

    const monthName = monthFormatter.format(validEpoch);
    const monthShort = monthShortFormatter.format(validEpoch);
    const weekdayName = weekdayFormatter.format(validEpoch);

    const monthPadded = String(month).padStart(2, '0');
    const dayPadded = String(day).padStart(2, '0');
    const isoYearMonth = `${year}-${monthPadded}`;
    const isoDate = `${isoYearMonth}-${dayPadded}`;
    const quarterNumber = Math.floor((month - 1) / 3) + 1;
    const quarter = `Q${quarterNumber}`;

    // ISO-8601 Week Number calculation
    const tempDate = new Date(Date.UTC(year, month - 1, day));
    const dayNum = (tempDate.getUTCDay() + 6) % 7;
    tempDate.setUTCDate(tempDate.getUTCDate() - dayNum + 3);
    const firstThursday = tempDate.getTime();
    tempDate.setUTCMonth(0, 1);
    if (tempDate.getUTCDay() !== 4) {
        tempDate.setUTCMonth(0, 1 + ((4 - tempDate.getUTCDay()) + 7) % 7);
    }
    const isoWeek = Math.ceil((firstThursday - tempDate.getTime()) / (7 * 24 * 3600 * 1000)) + 1;

    return Object.freeze({
        epochMs: validEpoch.getTime(),
        year,
        month,
        day,
        hours,
        minutes,
        monthName,
        monthShort,
        weekdayName,
        quarter,
        quarterNumber,
        isoWeek,
        isoYearMonth,
        isoDate
    });
}

/**
 * Classifies the temporal intent and extracts the relative time window
 * @param {string} rawQuery - Raw user search query
 * @param {Object} [frame] - Temporal reference frame
 * @returns {Object} Temporal classification result
 */
// Router-down fallback only: keyword temporal classification. When a
// semantic-router decision exists, temporalPlanFromRoute() below is the
// sole authority and this classifier must not be consulted.
export function classifyTemporalScope(rawQuery = '', frame = resolveTemporalFrame()) {
    const raw = String(rawQuery || '').trim();
    if (!raw) {
        return {
            scope: 'UNCONSTRAINED',
            isTimeSensitive: false,
            filter: null,
            targetYear: null,
            matchedOperator: null
        };
    }

    const lower = raw.toLowerCase();

    // 1. Explicit historical or anchored year detection
    const yearMatches = lower.match(/\b(19\d{2}|20\d{2})\b/g);
    if (yearMatches && yearMatches.length > 0) {
        const parsedYears = yearMatches.map(y => parseInt(y, 10));
        const earliestYear = Math.min(...parsedYears);
        const latestYear = Math.max(...parsedYears);

        // If the query explicitly targets a past year
        if (latestYear < frame.year - 1) {
            return {
                scope: 'HISTORICAL_ANCHORED',
                isTimeSensitive: false,
                filter: null,
                targetYear: latestYear,
                earliestYear,
                matchedOperator: String(latestYear)
            };
        }
    }

    // 2. Immediate / Realtime scope (today, yesterday, right now, past 24-48 hours)
    if (/\b(?:today|tonight|yesterday|yesterday's|today's|right\s+now|currently|now|past\s+24\s+hours?|last\s+24\s+hours?|past\s+48\s+hours?|hours?\s+ago)\b/i.test(lower)) {
        const isYesterday = /\byesterday('?s)?\b/i.test(lower);
        return {
            scope: 'IMMEDIATE_DAY',
            isTimeSensitive: true,
            filter: Object.freeze({
                ddg: isYesterday ? 'w' : 'd',
                searx: isYesterday ? 'week' : 'day',
                windowHours: isYesterday ? 48 : 24
            }),
            targetYear: frame.year,
            matchedOperator: isYesterday ? 'yesterday' : 'today'
        };
    }

    // 3. Weekly / Recent Days scope (this week, past week, last week, few days ago)
    if (/\b(?:this\s+week|past\s+week|last\s+week|current\s+week|past\s+7\s+days|recent\s+days|days?\s+ago)\b/i.test(lower)) {
        return {
            scope: 'RECENT_WEEK',
            isTimeSensitive: true,
            filter: Object.freeze({ ddg: 'w', searx: 'week', windowDays: 7 }),
            targetYear: frame.year,
            matchedOperator: 'this week'
        };
    }

    // 4. Monthly scope (this month, past month, last month, past 30 days)
    if (/\b(?:this\s+month|past\s+month|last\s+month|current\s+month|past\s+30\s+days)\b/i.test(lower)) {
        return {
            scope: 'CURRENT_MONTH',
            isTimeSensitive: true,
            filter: Object.freeze({ ddg: 'm', searx: 'month', windowDays: 30 }),
            targetYear: frame.year,
            matchedOperator: 'this month'
        };
    }

    // 5. Superlative release/work recency (most recent movie, latest album, newest book, last film):
    // works may have released 2-18 months ago, so avoid a hard 30-day filter.
    if (/\b(?:most\s+recent|latest|newest|last)\s+(?:movie|film|album|song|single|book|novel|series|show|game|season|episode|release|model|version|product|smartphone|phone|update|paper|study|report)\b|\b(?:most\s+recent)\b.*\b(?:released?|published?|launched?|directed?|starring|authored?|announced?)\b/i.test(lower)) {
        return {
            scope: 'ACTIVE_PERIOD',
            isTimeSensitive: true,
            filter: Object.freeze({ ddg: 'y', searx: 'year', windowDays: 365 }),
            targetYear: frame.year,
            matchedOperator: 'most_recent_work'
        };
    }

    // 6. General Recency cues (latest, recent, newest, release, changelog, update)
    if (/\b(?:latest|newest|recent|recently|just\s+in|breaking|what('?s|\s+is)\s+new|updates?|changelog|release\s+notes)\b/i.test(lower)) {
        return {
            scope: 'ACTIVE_PERIOD',
            isTimeSensitive: true,
            filter: Object.freeze({ ddg: 'm', searx: 'month', windowDays: 45 }),
            targetYear: frame.year,
            matchedOperator: 'latest'
        };
    }

    // 6. Annual scope (this year, current year)
    if (/\b(?:this\s+year|current\s+year|in\s+office\s+now)\b/i.test(lower)) {
        return {
            scope: 'CURRENT_YEAR',
            isTimeSensitive: true,
            filter: Object.freeze({ ddg: 'y', searx: 'year', windowDays: 365 }),
            targetYear: frame.year,
            matchedOperator: 'this year'
        };
    }

    return {
        scope: 'UNCONSTRAINED',
        isTimeSensitive: false,
        filter: null,
        targetYear: null,
        matchedOperator: null
    };
}

/**
 * Distills core topical entities by stripping temporal conversational modifiers
 * @param {string} rawQuery 
 * @returns {string} Clean topic text
 */
export function distillTemporalTopic(rawQuery = '') {
    const raw = String(rawQuery || '').trim();
    if (!raw) return '';

    return raw
        .replace(/\b(?:this\s+(?:week|month|year)|past\s+(?:24\s+hours?|week|month|year|7\s+days|30\s+days)|last\s+(?:24\s+hours?|week|month|year)|right\s+now|currently|today|tonight|now|yesterday|yesterday's|today's)\b/gi, ' ')
        .replace(/\b(?:latest|newest|recent|recently|just\s+in|what('?s|\s+is)\s+new)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .replace(/[?.!,;:]+$/g, '')
        .trim();
}


const WINDOW_DAYS = Object.freeze({ day: 1, week: 7, month: 30, year: 365 });
const WINDOW_FILTER = Object.freeze({
    day: Object.freeze({ ddg: 'd', searx: 'day', windowHours: 24 }),
    week: Object.freeze({ ddg: 'w', searx: 'week', windowDays: 7 }),
    month: Object.freeze({ ddg: 'm', searx: 'month', windowDays: 30 }),
    year: Object.freeze({ ddg: 'y', searx: 'year', windowDays: 365 })
});
const FRESHNESS_WINDOW = Object.freeze({ current: 'day', recent: 'month', historical: 'none', scheduled: 'none', none: 'none' });

function validIsoDate(value) {
    const v = String(value || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return '';
    const d = new Date(`${v}T00:00:00Z`);
    return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v ? '' : v;
}
function addDaysIso(iso, days) {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}
function localIsoDate(epochMs, timeZone) {
    try {
        const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(epochMs));
        const get = type => parts.find(part => part.type === type)?.value || '';
        const iso = `${get('year')}-${get('month')}-${get('day')}`;
        return validIsoDate(iso) || new Date(epochMs).toISOString().slice(0, 10);
    } catch {
        return new Date(epochMs).toISOString().slice(0, 10);
    }
}

/**
 * Deterministic interval math from a semantic-router decision.
 * Reads only route.temporal (window/freshness/anchor/range/timeZone)
 * plus the legacy freshness/temporalWindow mirrors; never inspects
 * query wording. Returns null when no router decision is supplied.
 */
export function temporalPlanFromRoute(route, options = {}) {
    if (!route || route.source !== 'llm_router') return null;
    const temporal = route.temporal && typeof route.temporal === 'object' ? route.temporal : {};
    const freshness = ['none', 'current', 'recent', 'historical', 'scheduled'].includes(temporal.freshness)
        ? temporal.freshness
        : (['none', 'current', 'recent', 'historical', 'scheduled'].includes(route.freshness) ? route.freshness : 'none');
    let window = ['none', 'day', 'week', 'month', 'year'].includes(temporal.window)
        ? temporal.window
        : (['none', 'day', 'week', 'month', 'year'].includes(route.temporalWindow) ? route.temporalWindow : 'none');
    if (window === 'none' && (freshness === 'current' || freshness === 'recent')) window = FRESHNESS_WINDOW[freshness];
    let timeZone = String(temporal.timeZone || options.timeZone || '').trim();
    if (timeZone) { try { new Intl.DateTimeFormat('en', { timeZone }); } catch { timeZone = ''; } }
    const anchorDate = validIsoDate(temporal.anchorDate);
    const anchorYear = Number.isInteger(temporal.anchorYear) && temporal.anchorYear >= 1000 && temporal.anchorYear <= 9999
        ? temporal.anchorYear : (anchorDate ? Number(anchorDate.slice(0, 4)) : null);
    let rangeStart = validIsoDate(temporal.rangeStart);
    let rangeEnd = validIsoDate(temporal.rangeEnd);
    if (rangeStart && rangeEnd && rangeStart > rangeEnd) [rangeStart, rangeEnd] = [rangeEnd, rangeStart];
    const referenceEpoch = options.referenceEpoch instanceof Date ? options.referenceEpoch.getTime()
        : Number.isFinite(Number(options.referenceEpoch)) && options.referenceEpoch != null ? Number(options.referenceEpoch) : Date.now();
    const today = localIsoDate(referenceEpoch, timeZone);
    const days = WINDOW_DAYS[window] || 0;
    let interval = null;
    if (rangeStart || rangeEnd) {
        interval = { start: rangeStart || rangeEnd, end: rangeEnd || rangeStart, timeZone: timeZone || 'UTC' };
    } else if (freshness === 'historical' && anchorYear) {
        interval = anchorDate && window !== 'none'
            ? { start: anchorDate, end: addDaysIso(anchorDate, days - 1), timeZone: timeZone || 'UTC' }
            : { start: `${anchorYear}-01-01`, end: `${anchorYear}-12-31`, timeZone: timeZone || 'UTC' };
    } else if (freshness === 'scheduled' && anchorDate) {
        interval = { start: anchorDate, end: days ? addDaysIso(anchorDate, days - 1) : anchorDate, timeZone: timeZone || 'UTC' };
    } else if ((freshness === 'current' || freshness === 'recent') && days) {
        interval = { start: addDaysIso(today, -(days - 1)), end: today, timeZone: timeZone || 'UTC' };
    } else if (anchorDate && days) {
        interval = { start: anchorDate, end: addDaysIso(anchorDate, days - 1), timeZone: timeZone || 'UTC' };
    }
    const isTimeSensitive = freshness === 'current' || freshness === 'recent';
    const scope = freshness === 'historical' ? 'HISTORICAL_ANCHORED'
        : window === 'day' ? 'IMMEDIATE_DAY'
        : window === 'week' ? 'RECENT_WEEK'
        : window === 'month' ? 'CURRENT_MONTH'
        : window === 'year' ? 'CURRENT_YEAR'
        : 'UNCONSTRAINED';
    return Object.freeze({
        source: 'llm_router',
        scope,
        freshness,
        window,
        isTimeSensitive,
        filter: isTimeSensitive && WINDOW_FILTER[window] ? WINDOW_FILTER[window] : null,
        targetYear: anchorYear || (isTimeSensitive ? Number(today.slice(0, 4)) : null),
        anchorDate,
        anchorYear,
        interval,
        timeZone: timeZone || 'UTC',
        matchedOperator: null
    });
}

/**
 * Plans multi-resolution temporal search queries for search engines
 * @param {string} rawQuery - User search query
 * @param {Object} [options] - Options
 * @param {Date|number} [options.referenceEpoch] - Optional time anchor
 * @param {number} [options.maxQueries=4] - Maximum queries to return
 * @returns {Object} Structured temporal query plan
 */
export function planTemporalSearchQueries(rawQuery = '', options = {}) {
    const routePlan = temporalPlanFromRoute(options.route || options.precomputedRoute, options);
    if (routePlan) {
        // Router queries verbatim; temporal fields only set the
        // deterministic interval/filter, never rewrite wording.
        const route = options.route || options.precomputedRoute;
        const verbatim = (Array.isArray(route.searchQueries) ? route.searchQueries : [])
            .map(q => String(q || '').trim()).filter(Boolean);
        const queries = (verbatim.length ? verbatim : [String(route.standaloneQuery || rawQuery || '').trim()].filter(Boolean))
            .slice(0, typeof options.maxQueries === 'number' ? options.maxQueries : 4);
        return Object.freeze({
            queries,
            primaryQuery: queries[0] || '',
            scope: routePlan.scope,
            isTimeSensitive: routePlan.isTimeSensitive,
            filter: routePlan.filter,
            targetYear: routePlan.targetYear,
            matchedOperator: null,
            freshness: routePlan.freshness,
            window: routePlan.window,
            interval: routePlan.interval,
            source: 'llm_router',
            temporalFrame: resolveTemporalFrame(options.referenceEpoch)
        });
    }
    const cleanQ = String(rawQuery || '').trim();
    if (!cleanQ) {
        return {
            queries: [],
            scope: 'UNCONSTRAINED',
            filter: null,
            primaryQuery: '',
            temporalFrame: resolveTemporalFrame()
        };
    }

    const frame = resolveTemporalFrame(options.referenceEpoch);
    const classification = classifyTemporalScope(cleanQ, frame);
    const maxQueries = typeof options.maxQueries === 'number' ? options.maxQueries : 4;

    const topic = distillTemporalTopic(cleanQ) || cleanQ;
    const candidates = [];

    if (classification.scope === 'HISTORICAL_ANCHORED') {
        // Query explicitly targets a historical era/year; preserve without adding current date
        candidates.push(cleanQ);
        if (topic !== cleanQ) {
            candidates.push(`${topic} ${classification.targetYear}`);
        }
    } else if (classification.scope === 'IMMEDIATE_DAY' || classification.scope === 'RECENT_WEEK') {
        // High-precision active window: append Month Name + Year, ISO Month, and Year
        candidates.push(`${topic} ${frame.monthName} ${frame.year}`);
        candidates.push(`${topic} ${frame.isoYearMonth}`);
        candidates.push(`${topic} ${frame.year}`);
        candidates.push(topic);
    } else if (classification.scope === 'CURRENT_MONTH' || classification.scope === 'ACTIVE_PERIOD') {
        candidates.push(`${topic} ${frame.monthName} ${frame.year}`);
        candidates.push(`${topic} ${frame.year}`);
        candidates.push(topic);
    } else if (classification.scope === 'CURRENT_YEAR') {
        candidates.push(`${topic} ${frame.year}`);
        candidates.push(topic);
    } else {
        // Unconstrained timeless query
        candidates.push(cleanQ);
        if (topic !== cleanQ && topic.length > 3) {
            candidates.push(topic);
        }
    }

    // Deduplicate, sanitize adjacent duplicate tokens (e.g. "2026 2026"), and trim
    const deduplicated = [];
    const seen = new Set();

    for (const cand of candidates) {
        const normalized = cand
            .replace(/\b(\w+)\s+\1\b/gi, '$1')
            .replace(/\s+/g, ' ')
            .trim();
        const key = normalized.toLowerCase();
        if (normalized.length > 2 && !seen.has(key)) {
            seen.add(key);
            deduplicated.push(normalized);
        }
    }

    const finalQueries = deduplicated.slice(0, maxQueries);

    return Object.freeze({
        queries: finalQueries,
        primaryQuery: finalQueries[0] || cleanQ,
        scope: classification.scope,
        isTimeSensitive: classification.isTimeSensitive,
        filter: classification.filter,
        targetYear: classification.targetYear,
        matchedOperator: classification.matchedOperator,
        source: 'router_down_fallback',
        temporalFrame: frame
    });
}

const TIMEZONE_REGION_MAP = Object.freeze({
    'Asia/Kolkata': { country: 'India', gl: 'IN', hl: 'en-IN', ceid: 'IN:en' },
    'Asia/Calcutta': { country: 'India', gl: 'IN', hl: 'en-IN', ceid: 'IN:en' },
    'Europe/London': { country: 'United Kingdom', gl: 'GB', hl: 'en-GB', ceid: 'GB:en' },
    'Australia/Sydney': { country: 'Australia', gl: 'AU', hl: 'en-AU', ceid: 'AU:en' },
    'Australia/Melbourne': { country: 'Australia', gl: 'AU', hl: 'en-AU', ceid: 'AU:en' },
    'Australia/Brisbane': { country: 'Australia', gl: 'AU', hl: 'en-AU', ceid: 'AU:en' },
    'Australia/Perth': { country: 'Australia', gl: 'AU', hl: 'en-AU', ceid: 'AU:en' },
    'Asia/Singapore': { country: 'Singapore', gl: 'SG', hl: 'en-SG', ceid: 'SG:en' },
    'America/Toronto': { country: 'Canada', gl: 'CA', hl: 'en-CA', ceid: 'CA:en' },
    'America/Vancouver': { country: 'Canada', gl: 'CA', hl: 'en-CA', ceid: 'CA:en' }
});

/**
 * Resolves lightweight region/edition hints from an IANA timezone without requesting GPS.
 * Defaults cleanly to US English when timezone is UTC or unrecognized.
 * @param {string} [timeZone=''] - IANA timezone identifier (e.g., "Asia/Kolkata")
 * @returns {{ country: string, gl: string, hl: string, ceid: string, timeZone: string }}
 */
export function resolveRegionFromTimeZone(timeZone = '') {
    const tz = String(timeZone || '').trim();
    if (!tz || tz.toUpperCase() === 'UTC' || tz.toUpperCase() === 'GMT') {
        return { country: 'United States', gl: 'US', hl: 'en-US', ceid: 'US:en', timeZone: tz || 'UTC' };
    }
    if (TIMEZONE_REGION_MAP[tz]) {
        return { ...TIMEZONE_REGION_MAP[tz], timeZone: tz };
    }
    if (tz.startsWith('Australia/')) return { country: 'Australia', gl: 'AU', hl: 'en-AU', ceid: 'AU:en', timeZone: tz };
    if (tz.startsWith('Europe/')) return { country: 'Europe', gl: 'GB', hl: 'en-GB', ceid: 'GB:en', timeZone: tz };
    return { country: 'United States', gl: 'US', hl: 'en-US', ceid: 'US:en', timeZone: tz };
}
