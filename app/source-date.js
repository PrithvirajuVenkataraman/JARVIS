// Locale-aware source-date parsing shared by the server reranker and the
// client source list. Ambiguous numeric dates (02/09/2026) are resolved from
// source locale / country / timezone / domain metadata, never by guessing
// from the digits alone when metadata exists. Calendar dates are validated
// deterministically: rollover dates such as 30 Feb are rejected.

export const SOURCE_MONTHS = Object.freeze({
    jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
    may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7,
    sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10,
    dec: 11, december: 11
});
const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
// Minutes east of UTC for common timezone abbreviations in source metadata.
const TZ_OFFSET_MINUTES = Object.freeze({
    UTC: 0, GMT: 0, BST: 60, IST: 330, CET: 60, CEST: 120, EET: 120, EEST: 180,
    EST: -300, EDT: -240, CST: -360, CDT: -300, MST: -420, MDT: -360,
    PST: -480, PDT: -420, AKST: -540, AKDT: -480, HST: -600,
    JST: 540, KST: 540, SGT: 480, HKT: 480, AEST: 600, AEDT: 660,
    ACST: 570, ACDT: 630, AWST: 480, NZST: 720, NZDT: 780, SAST: 120
});
const DAY_FIRST_TLDS = new Set(['uk','au','nz','za','ie','in','de','fr','es','it','nl','be','ch','at','se','no','dk','fi','pl','pt','br','mx','ar','cl','co','pe','sg','my','id','th','vn','ph','pk','bd','lk','np','ae','sa','eg','ng','ke','gh','tr','ru','ua','cz','hu','gr','il','kr','jp','cn','tw','hk']);
const US_TIMEZONES = /^(?:America\/(?:New_York|Chicago|Denver|Phoenix|Los_Angeles|Anchorage|Detroit|Indiana|Kentucky|Boise|Juneau|Sitka|Nome|Yakutat|Menominee|North_Dakota)|Pacific\/Honolulu|US\/)/i;

export function validDateMs(year, month, day, hour = 0, minute = 0, second = 0) {
    if (![year, month, day].every(Number.isFinite)) return null;
    if (month < 0 || month > 11 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return null;
    const ms = Date.UTC(year, month, day, hour, minute, second);
    const d = new Date(ms);
    return d.getUTCFullYear() === year && d.getUTCMonth() === month && d.getUTCDate() === day ? ms : null;
}
function expandYear(y) {
    const n = Number(y);
    if (!Number.isFinite(n)) return null;
    if (n >= 100) return n;
    return n <= 69 ? 2000 + n : 1900 + n;
}
function hostOf(doc = {}) {
    const raw = String(doc.domain || doc.hostname || '').trim().toLowerCase();
    if (raw) return raw.replace(/^https?:\/\//, '').split('/')[0];
    try { return new URL(String(doc.url || '')).hostname.toLowerCase(); } catch { return ''; }
}
/** Returns 'DMY' (UK/international), 'MDY' (US), or null when unknown. */
export function inferSourceDateOrder(doc = {}) {
    if (!doc || typeof doc !== 'object') return null;
    const explicit = String(doc.dateOrder || doc.dateFormat || '').toUpperCase();
    if (explicit.includes('DMY') || explicit.includes('DD/MM') || explicit.includes('DD.MM')) return 'DMY';
    if (explicit.includes('MDY') || explicit.includes('MM/DD') || explicit.includes('MM.DD')) return 'MDY';
    const locale = String(doc.locale || doc.language || doc.lang || doc.htmlLang || '').trim().replace('_', '-');
    const region = (locale.match(/-([A-Za-z]{2})\b/)?.[1] || '').toUpperCase();
    if (region === 'US') return 'MDY';
    if (region) return 'DMY';
    const country = String(doc.country || doc.countryCode || doc.region || '').trim().toUpperCase();
    if (['US', 'USA', 'UNITED STATES', 'UNITED STATES OF AMERICA'].includes(country)) return 'MDY';
    if (/^[A-Z]{2}$/.test(country) || country.length > 2) return 'DMY';
    const tz = String(doc.timezone || doc.timeZone || doc.tz || '').trim();
    if (US_TIMEZONES.test(tz)) return 'MDY';
    if (/^(?:Europe|Asia|Africa|Australia|Pacific\/(?:Auckland|Chatham)|Atlantic\/(?:Reykjavik|Azores|Madeira|Canary|Faroe))/.test(tz)) return 'DMY';
    const url = String(doc.url || '').toLowerCase();
    if (/\/(?:en-us|us)(?:\/|$)/.test(url)) return 'MDY';
    if (/\/(?:en-gb|en-au|en-nz|en-in|en-ie|en-za|uk|gb|au|nz|in|ie|za)(?:\/|$)/.test(url)) return 'DMY';
    const host = hostOf(doc);
    if (/^(?:uk|gb|au|nz|in|ie|za)\./.test(host)) return 'DMY';
    const tld = host.split('.').pop();
    if (tld === 'us' || tld === 'gov' || tld === 'mil') return 'MDY';
    if (DAY_FIRST_TLDS.has(tld)) return 'DMY';
    return null;
}
function timeOffsetMs(text) {
    const t = String(text || '');
    const iso = t.match(/([+-])(\d{2}):?(\d{2})\s*$/);
    if (iso) return (iso[1] === '-' ? -1 : 1) * (Number(iso[2]) * 60 + Number(iso[3])) * 60000;
    if (/\bZ\s*$/i.test(t)) return 0;
    const abbr = t.match(/\b([A-Z]{2,5})\s*$/);
    if (abbr && TZ_OFFSET_MINUTES[abbr[1]] !== undefined) return TZ_OFFSET_MINUTES[abbr[1]] * 60000;
    return 0;
}
function withTime(dateMs, text) {
    if (dateMs == null) return null;
    const m = String(text || '').match(/(?:^|[\sT])(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?\b/i);
    if (!m) return dateMs;
    let hour = Number(m[1]);
    const minute = Number(m[2]); const second = Number(m[3] || 0);
    if (minute > 59 || second > 60) return null;
    if (m[4]) {
        if (hour < 1 || hour > 12) return null;
        hour = (hour % 12) + (/pm/i.test(m[4]) ? 12 : 0);
    } else if (hour > 23) return null;
    return dateMs + (hour * 3600 + minute * 60 + second) * 1000 - timeOffsetMs(text);
}
function numericDateMs(n1, n2, year, order, dotted) {
    let day; let month;
    if (n1 > 12 && n2 <= 12) { day = n1; month = n2; }
    else if (n2 > 12 && n1 <= 12) { month = n1; day = n2; }
    else if (n1 <= 12 && n2 <= 12) {
        // Dotted numeric dates are the European convention unless metadata
        // explicitly says US; slash/dash keep the historical US default
        // only when no locale metadata exists at all.
        if (order === 'DMY' || (!order && dotted)) { day = n1; month = n2; }
        else { month = n1; day = n2; }
    } else return null;
    return validDateMs(year, month - 1, day);
}
export function parseRelativeDate(text, now = Date.now()) {
    const t = String(text || '').trim().toLowerCase();
    let m = t.match(/^(?:just now|moments? ago|right now|today)$/);
    if (m) return now;
    if (/^yesterday$/.test(t)) return now - 86400000;
    m = t.match(/^(?:(\d+)|an?)\s+(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?)\s+ago$/);
    if (!m) return null;
    const n = m[1] ? Number(m[1]) : 1;
    const unitMs = { second: 1000, sec: 1000, minute: 60000, min: 60000, hour: 3600000, hr: 3600000, day: 86400000, week: 604800000, month: 2592000000, year: 31536000000 }[m[2].replace(/s$/, '')];
    return unitMs ? now - n * unitMs : null;
}
/** Parse one structured date value in the context of its source record. */
export function parseSourceDateValue(value, doc = {}, now = Date.now()) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return value < 10000000000 ? value * 1000 : value;
    }
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text) return null;
    if (/^\d{10,13}$/.test(text)) { const n = Number(text); return n < 10000000000 ? n * 1000 : n; }
    const relative = parseRelativeDate(text, now);
    if (relative != null) return relative;
    const order = inferSourceDateOrder(doc);
    let m;
    // ISO / year-first, any separator, optional time + zone.
    m = text.match(/^((?:19|20)\d\d)[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/);
    if (m) return withTime(validDateMs(Number(m[1]), Number(m[2]) - 1, Number(m[3])), text);
    m = text.match(/^((?:19|20)\d\d)(\d{2})(\d{2})$/);
    if (m) return validDateMs(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    // Month-name dates, both orders, 2- or 4-digit year (RFC 2822 included).
    m = text.match(new RegExp(`\\b${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+((?:19|20)\\d\\d|\\d{2})\\b`, 'i'));
    if (m) return withTime(validDateMs(expandYear(m[3]), SOURCE_MONTHS[m[1].toLowerCase()], Number(m[2])), text);
    m = text.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE}\\.?,?\\s+((?:19|20)\\d\\d|\\d{2})\\b`, 'i'));
    if (m) return withTime(validDateMs(expandYear(m[3]), SOURCE_MONTHS[m[2].toLowerCase()], Number(m[1])), text);
    // Numeric day/month/year in either order, slash dash or dot.
    m = text.match(/^(\d{1,2})([/.-])(\d{1,2})\2((?:19|20)\d\d|\d{2})(?:[T\s].*)?$/);
    if (m) return withTime(numericDateMs(Number(m[1]), Number(m[3]), expandYear(m[4]), order, m[2] === '.'), text);
    // Last resort for unambiguous formats (e.g. RFC with named zone already
    // handled above); never let Date.parse reinterpret an ambiguous
    // numeric date we failed to validate.
    if (/^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}/.test(text)) return null;
    const parsed = Date.parse(text);
    return !Number.isNaN(parsed) && parsed > 0 ? parsed : null;
}
const TODAY_BRANDS = /\b(?:[A-Z][\w&']*(?:\s+[A-Z][\w&']*)*\s+Today|Today'?s\s+[A-Z][\w&']*|Today\s+(?:Show|FM)|today\.[a-z]{2,})\b/g;
const CASUAL_TODAY = /\b(?:in\s+today's\s+(?:world|society|market|digital\s+age|economy)|available\s+today|join\s+today|call\s+(?:us\s+)?today|apply\s+today|start\s+today|order\s+today|buy\s+today|sign\s+up\s+today|shop\s+today|visit\s+today|book\s+today)\b/gi;
/** Extract a date from snippet/title text. Returns {ms, relative} or null. */
export function extractDateFromText(rawText, doc = {}, now = Date.now(), { contextYear = null } = {}) {
    const text = String(rawText || '');
    if (!text.trim()) return null;
    const order = inferSourceDateOrder(doc);
    const currentYear = new Date(now).getUTCFullYear();
    const currentMonth = new Date(now).getUTCMonth();
    const yearFor = (month, explicit) => {
        if (explicit) return expandYear(explicit);
        if (contextYear) return contextYear;
        return month > currentMonth ? currentYear - 1 : currentYear;
    };
    let m = text.match(new RegExp(`\\b${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+((?:19|20)\\d\\d|\\d{2}))?\\b`, 'i'));
    if (m) {
        const month = SOURCE_MONTHS[m[1].toLowerCase()];
        const ms = validDateMs(yearFor(month, m[3]), month, Number(m[2]));
        if (ms != null) return { ms, relative: false };
    }
    m = text.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE}\\.?(?:,?\\s+((?:19|20)\\d\\d|\\d{2}))?\\b`, 'i'));
    if (m) {
        const month = SOURCE_MONTHS[m[2].toLowerCase()];
        const ms = validDateMs(yearFor(month, m[3]), month, Number(m[1]));
        if (ms != null) return { ms, relative: false };
    }
    m = text.match(/\b((?:19|20)\d\d)[/-](\d{1,2})[/-](\d{1,2})\b/);
    if (m) {
        const ms = validDateMs(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        if (ms != null) return { ms, relative: false };
    }
    m = text.match(/\b(\d{1,2})([/.-])(\d{1,2})\2((?:19|20)\d\d|\d{2})\b/);
    if (m) {
        const ms = numericDateMs(Number(m[1]), Number(m[3]), expandYear(m[4]), order, m[2] === '.');
        if (ms != null) return { ms, relative: false };
    }
    const sanitized = text.replace(TODAY_BRANDS, ' ').replace(CASUAL_TODAY, ' ');
    m = sanitized.match(/\b(?:(\d+)|an?)\s+(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?)\s+ago\b/i);
    if (m) return { ms: parseRelativeDate(m[0], now), relative: true, match: m };
    if (/(?:^|[|•·—–\-\n])\s*(?:just\s+now|moments?\s+ago|right\s+now|today)\b/i.test(sanitized)
        || /\b(?:published|updated|posted|date:?|released)\s+(?:just\s+now|moments?\s+ago|right\s+now|today)\b/i.test(sanitized)
        || /\btoday\s*[-—–:•·|]/i.test(sanitized)) {
        return { ms: now, relative: true };
    }
    if (/\byesterday(?:'s)?\b/i.test(sanitized)) return { ms: now - 86400000, relative: true };
    return null;
}
/** Extract a date from a URL path in any common segment order. */
export function extractDateFromUrl(url, doc = {}) {
    const text = String(url || '');
    if (!text) return null;
    let m = text.match(/(?:^|\/)((?:19|20)\d\d)[/-](\d{1,2})[/-](\d{1,2})(?:\/|$|\?|\.)/);
    if (m) return validDateMs(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    m = text.match(/(?:^|\/)(\d{1,2})[/-](\d{1,2})[/-]((?:19|20)\d\d)(?:\/|$|\?|\.)/);
    if (m) return numericDateMs(Number(m[1]), Number(m[2]), Number(m[3]), inferSourceDateOrder({ ...doc, url: text }), false);
    m = text.match(new RegExp(`(?:^|/)((?:19|20)\\d\\d)[/-]${MONTH_RE}[/-](\\d{1,2})(?:/|$|\\?|\\.)`, 'i'));
    if (m) return validDateMs(Number(m[1]), SOURCE_MONTHS[m[2].toLowerCase()], Number(m[3]));
    m = text.match(new RegExp(`(?:^|/)${MONTH_RE}[/-](\\d{1,2})[/-]((?:19|20)\\d\\d)(?:/|$|\\?|\\.)`, 'i'));
    if (m) return validDateMs(Number(m[3]), SOURCE_MONTHS[m[1].toLowerCase()], Number(m[2]));
    m = text.match(new RegExp(`(?:^|/)(\\d{1,2})[/-]${MONTH_RE}[/-]((?:19|20)\\d\\d)(?:/|$|\\?|\\.)`, 'i'));
    if (m) return validDateMs(Number(m[3]), SOURCE_MONTHS[m[2].toLowerCase()], Number(m[1]));
    return null;
}
