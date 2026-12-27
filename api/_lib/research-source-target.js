import { extractRegistrableDomain } from '../../app/search/corroboration.mjs';

function canonicalTargetUrl(value) {
    try {
        const url = new URL(value);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
        url.hash = '';
        url.hostname = url.hostname.replace(/^www\./i, '');
        for (const key of [...url.searchParams.keys()]) {
            if (/^(?:utm_.+|fbclid|gclid|msockid)$/i.test(key)) url.searchParams.delete(key);
        }
        return url.toString().replace(/\/$/, '');
    } catch { return ''; }
}
const compact = text => String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// A requested source is a constraint, not simply another ranking feature.
// Do not infer a particular TLD or trust a lookalike subdomain.
export function requestedResearchSource(question = '', entities = []) {
    const text = String(question || '');
    const urlValues = [...new Set((text.match(/https?:\/\/[^\s<>"'\]]+/gi) || [])
        .map(url => url.replace(/[.,;!?)]*$/, '')).filter(canonicalTargetUrl))].slice(0, 3);
    if (urlValues.length && !/\b(?:other sources|additional sources|external sources|independent sources|cross-check|cross check|compare|corroborate|fact-check|fact check)\b/i.test(text) && /\b(?:read|open|visit|summari[sz]e|cite|use|extract|according to|review|analy[sz]e|check)\b/i.test(text)) {
        return { kind: 'url', urls: urlValues, canonical: urlValues.map(canonicalTargetUrl) };
    }
    const sites = [...new Set([...text.matchAll(/\bsite:([a-z0-9.-]+\.[a-z]{2,})\b/gi)].map(match => match[1].toLowerCase()))];
    if (sites.length) return { kind: 'site', sites };
    if (!/\b(?:official|primary)\b/i.test(text) || !/\b(?:cite|citing|link|use|read|according to|source|documentation|website|page)\b/i.test(text)) return null;
    // Prefer the actual adjacent entity supplied by the router; otherwise
    // recognize proper names or technical identifiers in the user wording.
    const escape = value => String(value).replace(/[.*+?^$${}()|[\]\\]/g, '\\$&');
    const adjacent = (Array.isArray(entities) ? entities : []).map(entity => entity?.name).filter(Boolean)
        .sort((a,b) => b.length - a.length).find(name => new RegExp(`\\b(?:official|primary)\\s+${escape(name)}(?=$|[\\s,.;:])|${escape(name)}(?:['’]s)?\\s+official\\b`, 'i').test(text));
    const literal = text.match(/\bofficial\s+([A-Z][\p{L}\p{N}.-]*(?:\s+[A-Z][\p{L}\p{N}.-]*){0,4})/u)?.[1];
    const named = (adjacent || literal || '').replace(/[.]+$/, '');
    if (!named || /^(?:source|sources|site|web|website|page|document|documentation|release|notes|announcement|government)$/i.test(named)) return null;
    const words = named.split(/\s+/).filter(Boolean);
    const labels = [compact(named)];
    if (words.length > 1) labels.push(compact(words.map(word => word[0]).join('')));
    const pageHint = text.match(new RegExp('(?:official|primary)\\s+' + escape(named) + '\\s+([^?!.;]{1,60}?\\b(?:page|documentation|release notes|report|statement))\\b', 'i'))?.[1] || '';
    return { kind: 'named', name: named, pageHint, labels: [...new Set(labels.filter(label => label.length >= 2))] };
}

export function matchesRequestedResearchSource(target, source = {}) {
    if (!target) return true;
    if (target.kind === 'url') return target.canonical.includes(canonicalTargetUrl(source.url));
    let host = '';
    try { host = new URL(source.url).hostname.toLowerCase(); } catch { return false; }
    if (target.kind === 'site') return target.sites.some(site => host === site || host.endsWith('.' + site));
    const registrable = extractRegistrableDomain(host);
    const domainLabel = compact(registrable.split('.')[0]);
    return target.labels.includes(domainLabel);
}


// Reserve one existing discovery slot for the named publication or exact site.
// A domain is never invented from an organisation name.
export function requestedSourceDiscoveryQuery(target, question, entities = []) {
    if (!target || target.kind === 'url') return '';
    const subject = String(question || '').split(/[?;!]/u)[0].replace(/\b(?:search the web|cite|use|according to)\b.*$/i, '').trim();
    if (target.kind === 'site') return subject + ' ' + target.sites.map(site => 'site:' + site).join(' OR ');
    const namedSubjects = (Array.isArray(entities) ? entities : []).map(entity => entity?.name).filter(name => name && compact(name) !== compact(target.name));
    return [target.name, namedSubjects.length ? namedSubjects.join(' ') : subject, target.pageHint || 'official source'].filter(Boolean).join(' ');
}


// Prefer a specifically requested overview page over news or a gallery on
// the same domain. Match an actual subject path segment, never a guessed URL.
export function isPreferredRequestedSource(target, source, entities = []) {
    if (!target || !matchesRequestedResearchSource(target, source)) return false;
    if (target.kind === 'url') return true;
    if (target.kind !== 'named' || !target.pageHint) return false;
    const subjectKeys = (Array.isArray(entities) ? entities : []).map(entity => compact(entity?.name)).filter(key => key.length > 3 && key !== compact(target.name));
    const pageWords = target.pageHint.toLowerCase().split(/\W+/).filter(word => !['page','documentation','report','statement'].includes(word));
    try {
        const segments = new URL(source.url).pathname.split('/').filter(Boolean);
        const tail = compact(segments.at(-1));
        return subjectKeys.includes(tail) && pageWords.length > 0 && segments.slice(0, -1).some(segment => pageWords.some(word => segment.toLowerCase() === word || segment.toLowerCase() === word + 's'));
    } catch { return false; }
}
