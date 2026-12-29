/**
 * @file api/_lib/article-extractor.js
 * @description Milestone 2: Resilient Article Scraping & Readability Extractor (v2)
 *
 * Implements:
 *   1. Domain Failure Cache with TTL (prevents repeat requests to bot-blocked 403/429 hosts).
 *   2. URL Content Cache with TTL (avoids re-fetching identical URLs across query iterations).
 *   3. Browser-like Request Header Profiles (Desktop Chrome and Mobile Safari).
 *   4. Scoped DOM / Readability Extraction (stripping nav, aside, trending, widgets, ads).
 *   5. Relevance Gating (filters out sidebar pollution; if < 2 relevant paragraphs remain,
 *      treats extraction as failed and falls back to search snippet).
 */

import { decodeHtmlEntities } from './snippet-sanitizer.js';
import { researchTimeoutSignal } from '../../app/search/research-contract.mjs';
import { fetchPublicPage, isPublicWebUrl } from './public-web-url.js';
import { assessSourceRelevance, researchTerms } from './research-evidence.js';

// =========================================================================
// Caching & Domain Health State
// =========================================================================

const DOMAIN_FAILURE_TTL_MS = 2 * 60 * 1000; // 2 minutes base cooldown (escalates on repeat failures)
const DOMAIN_REPEAT_FAILURE_TTL_MS = 10 * 60 * 1000; // 10 minutes after repeated blocks
const ARTICLE_CACHE_TTL_MS = 15 * 60 * 1000;  // 15 minutes
const MAX_CACHE_ENTRIES = 500;

/** @type {Map<string, { failedAt: number, reason: string }>} */
const DOMAIN_FAILURE_CACHE = new Map();

/** @type {Map<string, { cachedAt: number, data: Object }>} */
const ARTICLE_CONTENT_CACHE = new Map();

/**
 * Extracts normalized hostname from URL
 */
export function extractHostname(url) {
    try {
        const parsed = new URL(String(url || '').trim());
        return parsed.hostname.toLowerCase().replace(/^www\./, '');
    } catch (_) {
        return '';
    }
}

/**
 * Checks if a domain is temporarily suspended due to bot-blocking or consecutive errors.
 */
export function isDomainTemporarilyBlocked(domain) {
    const host = String(domain || '').toLowerCase().trim();
    if (!host) return false;
    const entry = DOMAIN_FAILURE_CACHE.get(host);
    if (!entry) return false;
    const ttl = entry.reason === 'timeout' ? 30000
        : entry.reason === 'empty_shell' ? 60000
        : ((entry.count || 1) >= 2 ? DOMAIN_REPEAT_FAILURE_TTL_MS : DOMAIN_FAILURE_TTL_MS);
    if (Date.now() - entry.failedAt < ttl) {
        return true;
    }
    DOMAIN_FAILURE_CACHE.delete(host);
    return false;
}

/**
 * Records a domain failure (403, 429, challenge page, timeout).
 */
export function recordDomainFailure(domain, reason = 'bot_blocked') {
    const host = String(domain || '').toLowerCase().trim();
    if (!host) return;
    const prev = DOMAIN_FAILURE_CACHE.get(host);
    if (!prev && DOMAIN_FAILURE_CACHE.size >= MAX_CACHE_ENTRIES) {
        const oldest = DOMAIN_FAILURE_CACHE.keys().next().value;
        DOMAIN_FAILURE_CACHE.delete(oldest);
    }
    const count = prev && (Date.now() - prev.failedAt < DOMAIN_REPEAT_FAILURE_TTL_MS) ? (prev.count || 1) + 1 : 1;
    DOMAIN_FAILURE_CACHE.set(host, { failedAt: Date.now(), reason, count });
}

/**
 * Resets the domain failure and article caches (used in testing).
 */
export function clearExtractorCaches() {
    DOMAIN_FAILURE_CACHE.clear();
    ARTICLE_CONTENT_CACHE.clear();
}

// =========================================================================
// Browser Header Profiles
// =========================================================================

export const BROWSER_PROFILES = Object.freeze({
    desktop: Object.freeze({
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Sec-Ch-Ua': '"Chromium";v="128", "Not;A=Brand";v="24", "Google Chrome";v="128"',
        'Sec-Ch-Ua-Mobile': '?0',
        'Sec-Ch-Ua-Platform': '"Windows"',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-User': '?1',
        'Upgrade-Insecure-Requests': '1'
    }),
    mobile: Object.freeze({
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'cross-site'
    })
});

// =========================================================================
// Boilerplate & Noise Removal Regex
// =========================================================================

const SCRIPT_STYLE_REGEX = /<(?:script|style|noscript|svg|form|iframe|nav|footer|header|aside)\b[^<]*(?:(?!<\/(?:script|style|noscript|svg|form|iframe|nav|footer|header|aside)>)<[^<]*)*<\/(?:script|style|noscript|svg|form|iframe|nav|footer|header|aside)>/gi;

const WIDGET_CLASS_REGEX = /<(?:aside|ul|p)\b[^>]*(?:class|id)=["'][^"']*\b(?:sidebar|widget|trending|popular|related|recommended|comments|advert|ad-|banner|newsletter|social-share|cookie-consent|modal)\b[^"']*["'][^>]*>[\s\S]*?<\/(?:aside|ul|p)>/gi;

const BOT_CHALLENGE_TITLE_REGEX = /<title[^>]*>\s*(?:Just a moment\.\.\.|Attention Required!|Cloudflare|Security Check|Access Denied|Robot or Human\?|DDOS-GUARD|Security Verification)\s*<\/title>/i;

const BOT_CHALLENGE_STAGE_REGEX = /(?:id|class)=["'](?:challenge-stage|cf-browser-verification|cf-challenge-running|challenge-form|challenge-body-text)["']/i;

const BOT_CHALLENGE_INTERSTITIAL_PHRASES = [
    /checking your browser before accessing/i,
    /please complete the security check/i,
    /verify you are human/i,
    /enable javascript and cookies to continue/i,
    /javascript is (?:disabled|not available) in this browser/i,
    /we['’]?ve detected that javascript is disabled/i,
    /list of supported browsers in our help center/i,
    /cf-turnstile-wrapper/i
];

/**
 * Determines whether raw HTML represents an anti-bot challenge or captcha.
 * Avoids false positives on authentic articles that load Cloudflare analytics
 * scripts (/cdn-cgi/challenge-platform/) or contain comment-form captchas.
 */
export function isBotChallengeHtml(html) {
    if (!html || typeof html !== 'string') return true;

    // Check title tag for explicit challenge titles
    if (BOT_CHALLENGE_TITLE_REGEX.test(html)) {
        return true;
    }

    // Short error pages (403/Access Denied)
    if (html.length < 1500 && /403 Forbidden|Access Denied/i.test(html)) {
        return true;
    }

    // Active challenge stage container
    if (BOT_CHALLENGE_STAGE_REGEX.test(html)) {
        return true;
    }

    // Interstitial challenge phrases on non-substantive pages
    const hasArticleContainer = /<article\b[^>]*>[\s\S]{300,}<\/article>/i.test(html)
        || /<main\b[^>]*>[\s\S]{300,}<\/main>/i.test(html);

    if (!hasArticleContainer) {
        if (BOT_CHALLENGE_INTERSTITIAL_PHRASES.some(p => p.test(html))) {
            return true;
        }
        if (html.length < 12000 && (html.includes('challenge-platform') || /captcha/i.test(html)) && /Checking your browser|Ray ID:|cf-browser/i.test(html)) {
            return true;
        }
    }

    return false;
}

// =========================================================================
// Relevance Gating
// =========================================================================

const STOPWORDS = new Set([
    'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from',
    'has', 'he', 'in', 'is', 'it', 'its', 'of', 'on', 'that', 'the',
    'to', 'was', 'were', 'will', 'with', 'who', 'what', 'which', 'where',
    'when', 'how', 'this', 'there', 'they', 'their', 'only', 'can', 'about'
]);

/**
 * Tokenizes a string into meaningful non-stopword tokens
 */
function extractSignificantTokens(text) {
    return researchTerms(text).filter(t => !STOPWORDS.has(t));
}

/**
 * Evaluates whether an extracted paragraph is relevant to the query premise
 * or represents irrelevant sidebar noise (e.g. Kazakhstan bridge on a passport query).
 *
 * Rules:
 *   - Paragraph length >= 40 chars
 *   - Must contain >= 2 query tokens, OR 1 query token + number / entity token.
 */
export function isParagraphRelevant(paragraphText, queryTokens) {
    const text = String(paragraphText || '').trim();
    if (text.length < 40) return false;
    if (!queryTokens.length) return true;

    const lower = researchTerms(text).join(' ');
    let queryTokenHits = 0;
    for (const token of queryTokens) {
        if (lower.includes(token)) {
            queryTokenHits++;
        }
    }

    if (queryTokenHits >= 2) return true;

    // 1 query token + presence of numbers or capitalized entity phrases
    if (queryTokenHits >= 1) {
        const hasNumbers = /\b\d+\b/.test(text);
        const hasCapitalizedEntity = /[A-Z][a-z]{2,}\s+[A-Z][a-z]{2,}/.test(text);
        if (hasNumbers || hasCapitalizedEntity) return true;
    }

    return false;
}


/**
 * Applies paragraph-level relevance gating to a list of candidate paragraphs.
 * A single substantive passage can answer a fact lookup. Source-level relevance
 * is checked separately; extra paragraphs do not prove that requested facts exist.
 */
export function filterRelevantParagraphs(paragraphs, query) {
    if (!Array.isArray(paragraphs) || !paragraphs.length) return [];
    const queryTokens = extractSignificantTokens(query);

    const relevant = paragraphs.filter(p => isParagraphRelevant(p, queryTokens));

    return relevant;
}

// =========================================================================
// HTML Scraper & Extraction
// =========================================================================

/**
 * Cleans entity and XML tags
 */
function stripHtmlTags(str) {
    return decodeHtmlEntities(
        String(str || '')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
    );
}

function pickLongestContainerMatch(html, regex) {
    let bestInner = '';
    let bestScore = 0;
    for (const m of String(html || '').matchAll(regex)) {
        const inner = m[1] || '';
        const textLen = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().length;
        if (textLen > bestScore) {
            bestScore = textLen;
            bestInner = inner;
        }
    }
    return bestInner;
}

function extractJsonLdEntityName(value) {
    if (!value) return '';
    if (typeof value === 'string') return value.trim();
    if (Array.isArray(value)) return value.map(extractJsonLdEntityName).filter(Boolean).slice(0, 4).join(', ');
    if (typeof value === 'object') return String(value.name || value.legalName || value.alternateName || '').trim();
    return '';
}

function collectJsonLdStrings(node, out = { bodies: [], titles: [], dates: [], modifiedDates: [] }) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
        for (const item of node) collectJsonLdStrings(item, out);
        return out;
    }
    if (typeof node.articleBody === 'string' && node.articleBody.trim()) out.bodies.push(node.articleBody.trim());
    if (typeof node.description === 'string' && node.description.trim()) out.bodies.push(node.description.trim());
    const entityName = extractJsonLdEntityName(node.name || node.legalName);
    const schemaType = String(Array.isArray(node['@type']) ? node['@type'].join(' ') : (node['@type'] || '')).trim();
    if (entityName && /\b(?:Organization|Corporation|Company|Person|Product|SoftwareApplication|GovernmentOrganization|Movie|TVSeries|Film|MusicAlbum|MusicRecording|ScholarlyArticle|NewsArticle)\b/i.test(schemaType)) {
        const parts = [];
        const founders = extractJsonLdEntityName(node.founder || node.founders);
        const leadership = extractJsonLdEntityName(node.ceo || node.chiefExecutiveOfficer || node.leader);
        const director = extractJsonLdEntityName(node.director || node.directors);
        const actors = extractJsonLdEntityName(node.actor || node.actors || node.cast);
        const artists = extractJsonLdEntityName(node.byArtist || node.author);
        const releaseDate = String(node.datePublished || node.releaseDate || node.releasedEvent?.startDate || (Array.isArray(node.releasedEvent) ? node.releasedEvent[0]?.startDate : '') || '').trim();
        const jobTitle = String(node.jobTitle || '').trim();
        const worksFor = extractJsonLdEntityName(node.worksFor || node.affiliation);
        const version = String(node.softwareVersion || node.version || '').trim();
        const offerPrice = node.offers && !Array.isArray(node.offers) && node.offers.price != null
            ? `${node.offers.priceCurrency || ''} ${node.offers.price}`.trim()
            : '';
        if (leadership) parts.push(`CEO / leader: ${leadership}`);
        if (founders) parts.push(`founder: ${founders}`);
        if (director) parts.push(`director: ${director}`);
        if (actors) parts.push(`cast: ${actors}`);
        if (artists) parts.push(`by: ${artists}`);
        if (releaseDate) parts.push(`released: ${releaseDate}`);
        if (jobTitle) parts.push(`role: ${jobTitle}${worksFor ? ` at ${worksFor}` : ''}`);
        else if (worksFor) parts.push(`organization: ${worksFor}`);
        if (version) parts.push(`version: ${version}`);
        if (offerPrice) parts.push(`price: ${offerPrice}`);
        if (parts.length) {
            out.bodies.push(`${entityName} (${schemaType}): ${parts.join('; ')}.`);
        }
    }
    if (typeof node.headline === 'string' && node.headline.trim()) out.titles.push(node.headline.trim());
    if (typeof node.datePublished === 'string' && node.datePublished.trim()) out.dates.push(node.datePublished.trim());
    if (typeof node.dateModified === 'string' && node.dateModified.trim()) out.modifiedDates.push(node.dateModified.trim());
    if (node['@graph']) collectJsonLdStrings(node['@graph'], out);
    return out;
}

function collectHydratedText(node, out, depth = 0, seen = new Set()) {
    if (!node || typeof node !== 'object' || depth > 8 || out.length >= 16) return;
    if (seen.has(node)) return;
    seen.add(node);
    const TEXT_KEYS = new Set(['articleBody', 'body', 'content', 'summary', 'description', 'excerpt', 'text', 'lead', 'subtitle', 'synopsis']);
    const SKIP_KEYS = new Set(['css', 'styles', 'style', 'html', 'scripts', 'assets', 'images', 'ads', 'menu', 'nav', 'footer', 'header', 'config', 'translations', 'i18n']);
    if (Array.isArray(node)) {
        for (const item of node.slice(0, 25)) collectHydratedText(item, out, depth + 1, seen);
        return;
    }
    for (const [key, val] of Object.entries(node)) {
        if (out.length >= 16 || SKIP_KEYS.has(key.toLowerCase())) continue;
        if (typeof val === 'string' && TEXT_KEYS.has(key)) {
            const clean = stripHtmlTags(val);
            if (clean.length >= 60 && clean.length <= 2500 && !/[{};]{3,}/.test(clean) && !out.includes(clean)) {
                out.push(clean);
            }
        } else if (val && typeof val === 'object') {
            collectHydratedText(val, out, depth + 1, seen);
        }
    }
}

function extractJsonLdAndMetaFallback(html) {
    const out = { bodies: [], titles: [], dates: [], modifiedDates: [] };
    for (const m of String(html || '').matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
        try {
            const parsed = JSON.parse(m[1].trim());
            collectJsonLdStrings(parsed, out);
        } catch { /* Ignore malformed JSON-LD blocks */ }
    }
    // Extract hydrated article text from Next.js __NEXT_DATA__ payloads when the visible DOM is JS-rendered.
    const nextDataMatch = String(html || '').match(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (nextDataMatch?.[1] && nextDataMatch[1].length <= 250_000) {
        try {
            const nextJson = JSON.parse(nextDataMatch[1].trim());
            const hydrated = [];
            collectHydratedText(nextJson?.props?.pageProps || nextJson, hydrated);
            for (const block of hydrated) out.bodies.push(block);
        } catch { /* Ignore malformed hydration JSON */ }
    }
    const metaDesc = String(html || '').match(/<meta\s+(?:property|name)=["'](?:description|og:description|twitter:description)["']\s+content=["']([^"']+)["']/i)
        || String(html || '').match(/<meta\s+content=["']([^"']+)["']\s+(?:property|name)=["'](?:description|og:description|twitter:description)["']/i);
    if (metaDesc?.[1]) out.metaDescription = stripHtmlTags(metaDesc[1]);
    return out;
}

const ARTICLE_PROMO_BOILERPLATE_RE = /\b(?:all rights reserved|terms of (?:service|use)|privacy policy|cookie (?:settings|policy|preferences)|subscribe to our newsletter|sign up for free|download (?:the|our) [\w\s]{0,24}\bapp\b|get (?:the|our) [\w\s]{0,24}\bapp\b|stay updated!|follow us on (?:facebook|twitter|instagram|whatsapp|telegram|youtube)|it has come to our attention that|soliciting funds on the false promise|assured returns on their investments|representing themselves as affiliates of|obtain personal finance insights|tax queries,?\s+and expert opinions|also read\s*:|recommended stories|copyright\s*(?:©|\(c\)|&copy;|\b(?:19|20)\d{2}\b))\b|\b(?:pick|select|choose|enter)\s+(?:a|an|your)\s+(?:date|location|city|time|station|airport|check[\s-]in|check[\s-]out|guests?|passengers?)\s+(?:to|and)\s+(?:see|view|check|find|book|get)\b|\b(?:complete|full|browse\s+(?:our|the)|explore\s+(?:our|the))\s+(?:catalog(?:ue)?|archive|index|directory|library)\s+of\b|(?:©|&copy;)\s*(?:19|20)\d{2}\b/i;
const NOISE_ELEMENT_ATTR_RE = /\b(?:author[\s_-]?bio|byline[\s_-]?bio|about[\s_-]?author|copyright|disclaimer|promo[\s_-]?box|newsletter|cookie[\s_-]?(?:banner|consent)|breadcrumb|pagination|ad[\s_-]?label|sponsored|share[\s_-]?(?:bar|text|links?)|widget)\b/i;

function computeLinkDensity(rawBlock, plainText) {
    const totalLen = String(plainText || '').length;
    if (totalLen < 30) return 0;
    let linkLen = 0;
    for (const m of String(rawBlock || '').matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)) {
        linkLen += stripHtmlTags(m[1]).length;
    }
    return linkLen / totalLen;
}

function extractParagraphCandidates(scopedHtml) {
    const rawParagraphMatches = String(scopedHtml || '').match(/<(?:p|li|blockquote|h[2-4]|tr)\b[^>]*>[\s\S]*?<\/(?:p|li|blockquote|h[2-4]|tr)>/gi) || [];
    const candidateParagraphs = [];
    const candidateTags = [];
    for (const p of rawParagraphMatches) {
        const openTag = /^<([a-z0-9]+)([^>]*)>/i.exec(p);
        const tag = openTag?.[1]?.toLowerCase() || 'p';
        const attrs = openTag?.[2] || '';
        if (attrs && /(?:class|id|role)=["'][^"']*/i.test(attrs) && NOISE_ELEMENT_ATTR_RE.test(attrs)) continue;
        let cleanedP = '';
        if (tag === 'tr') {
            const cells = [...p.matchAll(/<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi)]
                .map(m => stripHtmlTags(m[1]).trim())
                .filter(Boolean);
            cleanedP = cells.join(' | ');
            if (cells.length < 2 || cleanedP.length < 10) continue;
        } else {
            cleanedP = stripHtmlTags(p);
        }
        // Structural link-density gate: skip nav/catalog/link-cloud items with almost no prose.
        if ((tag === 'p' || tag === 'li') && cleanedP.length >= 30 && computeLinkDensity(p, cleanedP) > 0.65) {
            const nonLinkText = String(p).replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, ' ');
            const proseWords = stripHtmlTags(nonLinkText).split(/\s+/).filter(Boolean).length;
            if (proseWords < 6) continue;
        }
        const minLength = /^(?:li|h[2-4]|tr)$/.test(tag) ? 5 : 40;
        if (cleanedP.length >= minLength && !ARTICLE_PROMO_BOILERPLATE_RE.test(cleanedP)) {
            candidateParagraphs.push(cleanedP);
            candidateTags.push(tag);
        }
    }
    return { candidateParagraphs, candidateTags };
}

/**
 * Extracts article text from raw HTML using scoped selectors and relevance gating.
 *
 * @param {string} html - Raw page HTML
 * @param {string} url - Source URL
 * @param {string} [query=''] - Target search query for relevance gating
 * @returns {Object|null} Extracted article payload or null if extraction failed / rejected
 */
export function extractArticleFromHtml(html, url = '', query = '') {
    if (!html || typeof html !== 'string') return null;

    if (isBotChallengeHtml(html)) {
        return null;
    }

    const structured = extractJsonLdAndMetaFallback(html);

    // 1. Extract metadata (title & pubDate)
    let pubDate = '';
    const modifiedDate = structured.modifiedDates[0] || '';
    const dateMatch = html.match(/<meta\s+(?:property|name)=["'](?:article:published_time|pubdate|og:published_time|dc\.date\.issued)["']\s+content=["']([^"']+)["']/i)
        || html.match(/<meta\s+content=["']([^"']+)["']\s+(?:property|name)=["'](?:article:published_time|pubdate|og:published_time|dc\.date\.issued)["']/i);
    if (dateMatch?.[1]) {
        pubDate = dateMatch[1].trim();
    } else if (structured.dates[0]) {
        pubDate = structured.dates[0];
    }

    let pageTitle = '';
    const ogTitleMatch = html.match(/<meta\s+(?:property|name)=["']og:title["']\s+content=["']([^"']+)["']/i);
    if (ogTitleMatch?.[1]) {
        pageTitle = stripHtmlTags(ogTitleMatch[1]);
    } else {
        const titleTagMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        if (titleTagMatch?.[1]) {
            pageTitle = stripHtmlTags(titleTagMatch[1]);
        } else if (structured.titles[0]) {
            pageTitle = stripHtmlTags(structured.titles[0]);
        }
    }

    // 2. Strip scripts, styles, widgets, and sidebars
    const cleaned = html
        .replace(SCRIPT_STYLE_REGEX, ' ')
        .replace(WIDGET_CLASS_REGEX, ' ');

    // 3. Extract longest scoped content container (<article>, [role="article"], or <main>)
    const containerHtml = pickLongestContainerMatch(cleaned, /<article\b[^>]*>([\s\S]*?)<\/article>/gi)
        || pickLongestContainerMatch(cleaned, /<[^>]+role=["']article["'][^>]*>([\s\S]*?)<\/[^>]+>/gi)
        || pickLongestContainerMatch(cleaned, /<main\b[^>]*>([\s\S]*?)<\/main>/gi);

    // A bounded read may end before </main>; keep the substantive prefix instead
    // of falling back to navigation before the main container.
    const openContainer = containerHtml ? null : /<(?:article|main)\b[^>]*>/i.exec(cleaned);
    let scopedHtml = containerHtml || (openContainer ? cleaned.slice(openContainer.index + openContainer[0].length) : cleaned);

    // 4. Extract paragraphs and list items, falling back to full cleaned HTML / JSON-LD if container was a teaser card
    let { candidateParagraphs, candidateTags } = extractParagraphCandidates(scopedHtml);
    if (candidateParagraphs.length < 2 && scopedHtml !== cleaned) {
        const fullCandidates = extractParagraphCandidates(cleaned);
        if (fullCandidates.candidateParagraphs.length > candidateParagraphs.length) {
            scopedHtml = cleaned;
            ({ candidateParagraphs, candidateTags } = fullCandidates);
        }
    }
    if (structured.bodies.length && candidateParagraphs.length < 15) {
        const allowGeneralJsonLd = candidateParagraphs.length < 2;
        for (const body of structured.bodies) {
            const cleanBody = stripHtmlTags(body);
            const isStructuredFact = cleanBody.includes('): ');
            if ((allowGeneralJsonLd || isStructuredFact) && cleanBody.length >= 24 && !candidateParagraphs.includes(cleanBody)) {
                candidateParagraphs.push(cleanBody);
                candidateTags.push('p');
            }
        }
    }
    if (candidateParagraphs.length === 0 && structured.metaDescription && structured.metaDescription.length >= 40) {
        candidateParagraphs.push(structured.metaDescription);
        candidateTags.push('p');
    }

    const relevanceCheck = query
        ? assessSourceRelevance(query, { title: pageTitle, url, text: candidateParagraphs.join('\n\n') })
        : { relevant: true };

    // 5. Apply Relevance Gating
    let qualifiedParagraphs = query
        ? filterRelevantParagraphs(candidateParagraphs, query)
        : candidateParagraphs.slice(0, 10);

    if (query && !relevanceCheck.relevant && qualifiedParagraphs.length === 0) return null;
    if (!qualifiedParagraphs.length && relevanceCheck.relevant && candidateParagraphs.length) {
        qualifiedParagraphs = candidateParagraphs.filter((p) => p.length >= 50).slice(0, 8);
    }

    if (!qualifiedParagraphs.length) {
        // Extraction failed relevance gating -> fall back to snippet
        return null;
    }

    // Include adjacent paragraphs: names/values often appear immediately after the matching introduction.
    const selected = new Set(qualifiedParagraphs);
    candidateParagraphs.forEach((p, i) => {
        if (!qualifiedParagraphs.includes(p)) return;
        for (let offset = -1; offset <= 2; offset++) if (candidateParagraphs[i + offset]) selected.add(candidateParagraphs[i + offset]);
        // Names and values often live in short lists immediately after an introduction.
        for (let next = i + 1; next < Math.min(candidateParagraphs.length, i + 13); next++) {
            if (!/^(?:li|h[2-4])$/.test(candidateTags[next])) break;
            selected.add(candidateParagraphs[next]);
        }
    });
    const selectedList = candidateParagraphs.filter(p => selected.has(p));
    let finalParagraphs = selectedList;
    if (selectedList.length > 60) {
        const queryTokens = query ? extractSignificantTokens(query) : [];
        const currentYear = new Date().getUTCFullYear();
        const leadSet = new Set(selectedList.slice(0, 6));
        const scored = selectedList.map((p, idx) => {
            if (leadSet.has(p)) return { p, idx, score: 1000 - idx };
            const low = p.toLowerCase();
            let score = queryTokens.reduce((acc, tok) => acc + (low.includes(tok) ? 3 : 0), 0);
            const years = (p.match(/\b(19\d{2}|20\d{2})\b/g) || []).map(Number);
            if (years.length) {
                const maxYr = Math.max(...years);
                if (maxYr >= currentYear - 2 && maxYr <= currentYear + 1) score += 8 + (maxYr - (currentYear - 2));
            }
            return { p, idx, score };
        });
        const keepIdx = new Set(scored.sort((a, b) => b.score - a.score).slice(0, 60).map(x => x.idx));
        finalParagraphs = selectedList.filter((_, idx) => keepIdx.has(idx));
    }
    const bodyText = finalParagraphs.join('\n\n').slice(0, 24000).trim();
    const links = [];
    for (const match of scopedHtml.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
        try {
            const target = new URL(decodeHtmlEntities(match[1]), url);
            const title = stripHtmlTags(match[2]);
            if (target.origin === new URL(url).origin && title.length >= 8 && !/\b(?:login|sign in|subscribe|privacy|cookie)\b/i.test(title)) links.push({ url: target.toString(), title });
        } catch { /* Ignore malformed links. */ }
        if (links.length >= 20) break;
    }

    return {
        title: pageTitle,
        pubDate,
        modifiedDate,
        bodyText,
        url,
        paragraphCount: qualifiedParagraphs.length,
        links,
        fetchedAt: new Date().toISOString(),
        extractor: 'html',
        isScraped: true
    };
}

/**
 * Resiliently fetches and extracts clean article body with per-domain failure circuit breaking.
 *
 * @param {string} url - Destination URL
 * @param {string} [query=''] - Target search query for relevance gating
 * @param {Object} [options={}] - Optional fetch options (timeoutMs, profile)
 * @returns {Promise<Object|null>} Extracted article or null if failed / blocked
 */
const X_STATUS_URL_RE = /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,30})\/status(?:es)?\/(\d{1,25})(?:[/?#]|$)/i;

async function extractXStatusPost(targetUrl, options = {}) {
    const match = X_STATUS_URL_RE.exec(String(targetUrl || '').trim());
    if (!match || options.signal?.aborted) return null;
    const [, handle, statusId] = match;
    const fetchFn = options.fetchFn || globalThis.fetch;
    const timeoutMs = Math.min(Number(options.timeoutMs) || 3000, 4000);
    // 1. Free structured X mirror (returns exact text + author + created_at date)
    try {
        const fxScope = researchTimeoutSignal(Math.min(2200, timeoutMs), options.signal);
        try {
            const res = await fetchFn(`https://api.fxtwitter.com/${encodeURIComponent(handle)}/status/${encodeURIComponent(statusId)}`, {
                headers: { Accept: 'application/json', 'User-Agent': 'JARVIS/1.0' },
                signal: fxScope.signal
            });
            if (res.ok) {
                const data = await res.json();
                const tweet = data?.tweet;
                const text = String(tweet?.text || '').replace(/\s+/g, ' ').trim();
                if (text.length >= 12) {
                    const author = String(tweet?.author?.name || handle).trim();
                    const screenName = String(tweet?.author?.screen_name || handle).trim();
                    const pubMs = tweet?.created_at ? Date.parse(tweet.created_at) : NaN;
                    const publishedAt = Number.isFinite(pubMs) ? new Date(pubMs).toISOString() : null;
                    return {
                        url: targetUrl,
                        title: `${author} (@${screenName}) on X`,
                        bodyText: `${author} (@${screenName}): ${text}`,
                        publishedAt,
                        extractor: 'x_fxtwitter',
                        links: []
                    };
                }
            }
        } finally { fxScope.dispose(); }
    } catch { /* fall through to official X oEmbed */ }
    if (options.signal?.aborted) return null;
    // 2. Official free X/Twitter oEmbed endpoint (no API key required)
    try {
        const oeScope = researchTimeoutSignal(Math.min(2200, timeoutMs), options.signal);
        try {
            const canonical = `https://x.com/${handle}/status/${statusId}`;
            const res = await fetchFn(`https://publish.twitter.com/oembed?url=${encodeURIComponent(canonical)}&omit_script=true`, {
                headers: { Accept: 'application/json', 'User-Agent': 'JARVIS/1.0' },
                signal: oeScope.signal
            });
            if (res.ok) {
                const data = await res.json();
                const rawHtml = String(data?.html || '');
                const pMatch = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(rawHtml);
                const text = decodeHtmlEntities(stripHtmlTags(pMatch ? pMatch[1] : rawHtml)).replace(/\s+/g, ' ').trim();
                if (text.length >= 12) {
                    const author = String(data?.author_name || handle).trim();
                    return {
                        url: targetUrl,
                        title: `${author} (@${handle}) on X`,
                        bodyText: `${author} (@${handle}): ${text}`,
                        publishedAt: null,
                        extractor: 'x_oembed',
                        links: []
                    };
                }
            }
        } finally { oeScope.dispose(); }
    } catch { /* let remote JS readers try next */ }
    return null;
}

export async function crawlArticleResilient(url, query = '', options = {}) {
    const targetUrl = String(url || '').trim();
    if (!isPublicWebUrl(targetUrl) || options.signal?.aborted) return null;
    if (/\.(pdf|jpg|jpeg|png|gif|svg|mp4|mp3|zip|gz|tar)$/i.test(targetUrl)) return null;

    if (X_STATUS_URL_RE.test(targetUrl)) {
        const xPost = await extractXStatusPost(targetUrl, options);
        if (xPost) return xPost;
    }

    const host = extractHostname(targetUrl);
    if (!host) return null;

    // 1. Check per-domain failure cache
    if (isDomainTemporarilyBlocked(host)) {
        options.onDiagnostic?.({ stage: 'page_reading', provider: 'html', reason: 'domain_cooldown' });
        return null;
    }

    // 2. Check URL content cache
    const cachedEntry = null; // Realtime policy: article content refetched every turn.
    const articleTtl = /\b(?:current|latest|today|tonight|yesterday|now|news|price|score|weather|who\s+is)\b/i.test(query) ? 60000 : ARTICLE_CACHE_TTL_MS;
    if (cachedEntry && Date.now() - cachedEntry.cachedAt < articleTtl) {
        return cachedEntry.data;
    }

    const timeoutMs = Math.min(Number(options.timeoutMs) || 2500, 5000);
    const scope = researchTimeoutSignal(timeoutMs, options.signal);

    const initialProfile = options.profile === 'mobile' ? BROWSER_PROFILES.mobile : BROWSER_PROFILES.desktop;
    const profilesToTry = options.profile ? [initialProfile] : [BROWSER_PROFILES.desktop, BROWSER_PROFILES.mobile];

    const deadline = Date.now() + timeoutMs;
    try {
        let lastBlockReason = '';
        for (let attempt = 0; attempt < profilesToTry.length; attempt++) {
            if (scope.signal.aborted) return null;
            if (attempt > 0 && deadline - Date.now() < 800) break;
            const page = await fetchPublicPage(targetUrl, {
                headers: profilesToTry[attempt],
                signal: scope.signal
            });
            if (!page) return null;
            const { response } = page;

            if (!response.ok) {
                const cfMitigated = String(response.headers?.get?.('cf-mitigated') || '').toLowerCase() === 'challenge';
                const retryableBlock = !cfMitigated && (response.status === 403 || response.status === 406 || response.status === 429);
                await response.body?.cancel().catch(() => {});
                if (retryableBlock && attempt + 1 < profilesToTry.length) {
                    lastBlockReason = `http_${response.status}`;
                    continue;
                }
                const reason = cfMitigated ? 'cf_challenge' : `http_${response.status}`;
                options.onDiagnostic?.({ stage: 'page_reading', provider: 'html', reason });
                if (response.status === 401 || response.status === 403 || response.status === 429 || cfMitigated) {
                    recordDomainFailure(host, reason);
                }
                return null;
            }

            const contentType = response.headers?.get('content-type') || '';
            if (contentType && !/html|text\//i.test(contentType)) { await response.body?.cancel().catch(() => {}); return null; }
            let html = '';
            let truncated = page.truncated === true;
            if (response.body?.getReader) {
                const reader = response.body.getReader();
                const decoder = new TextDecoder();
                const cancel = () => { reader.cancel().catch(() => {}); };
                scope.signal.addEventListener('abort', cancel, { once: true });
                let bytes = 0;
                try {
                    while (!scope.signal.aborted) {
                        const { value, done } = await reader.read();
                        if (done) break;
                        const available = Math.max(0, 2_000_000 - bytes);
                        const chunk = value.length > available ? value.subarray(0, available) : value;
                        bytes += chunk.length;
                        html += decoder.decode(chunk, { stream: true });
                        if (value.length > available || bytes >= 2_000_000) { truncated = true; await reader.cancel(); break; }
                    }
                    html += decoder.decode();
                } finally { scope.signal.removeEventListener('abort', cancel); reader.releaseLock(); }
            } else { html = await response.text(); truncated = html.length > 2_000_000; html = html.slice(0, 2_000_000); }
            if (scope.signal.aborted) return null;
            if (!html || typeof html !== 'string') return null;

            if (isBotChallengeHtml(html)) {
                if (attempt + 1 < profilesToTry.length) {
                    lastBlockReason = 'bot_challenge_detected';
                    continue;
                }
                recordDomainFailure(host, 'bot_challenge_detected');
                return null;
            }

            const extracted = extractArticleFromHtml(html, page.url, query);
            if (extracted) {
                if (truncated) extracted.truncated = true;
                if (ARTICLE_CONTENT_CACHE.size >= MAX_CACHE_ENTRIES) {
                    const oldest = ARTICLE_CONTENT_CACHE.keys().next().value;
                    ARTICLE_CONTENT_CACHE.delete(oldest);
                }
                // Realtime policy: extracted article content is not stored for reuse.
                return extracted;
            }

            if (lastBlockReason) recordDomainFailure(host, lastBlockReason);
            else if (html.length >= 1000) recordDomainFailure(host, 'empty_shell');
            options.onDiagnostic?.({ stage: 'page_reading', provider: 'html', reason: 'empty_extracted_text' });
            return null;
        }
        return null;
    } catch (err) {
        if (err?.name === 'AbortError' && !options.signal?.aborted) {
            recordDomainFailure(host, 'timeout');
        }
        return null;
    } finally {
        scope.dispose();
    }
}
