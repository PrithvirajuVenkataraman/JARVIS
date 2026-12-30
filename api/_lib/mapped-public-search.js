// Only trusted registry configuration determines endpoints, paths and fields.
const at = (obj, path) => path === '$' ? obj : path ? path.split('.').reduce((value, key) => value?.[key], obj) : undefined;
export function localizedText(value) {
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    if (Array.isArray(value)) return value.filter(v => typeof v === 'string' || typeof v === 'number').join(', ');
    if (value && typeof value === 'object') return [value.en, value.de, value.fr, value.it, ...Object.values(value)].find(v => typeof v === 'string' && v.trim()) || '';
    return '';
}
const safeId = (value, pattern = '^[a-zA-Z0-9_.-]{1,200}$') => {
    const s = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
    return typeof s === 'string' && s !== '.' && s !== '..' && new RegExp(pattern).test(s) ? s : '';
};
function modulePath(query) {
    const value = query.match(/\b(?:[a-zA-Z0-9-]+\.)+[a-zA-Z0-9-]+(?:\/[a-zA-Z0-9_.-]+)+/u)?.[0];
    if (!value || value.split('/').some(s => s === '.' || s === '..')) throw Error('Provide a Go module path.');
    return value;
}
function postalInput(query, options) {
    const country = options.geography?.countries?.length === 1 ? options.geography.countries[0] : '';
    const code = query.match(/\b\d{4,6}(?:-\d{4})?\b/)?.[0];
    if (!country || !code) throw Error('Provide one country and a numeric postal code.');
    return {country,code};
}
function calendarInput(query, options) {
    const country = options.geography?.countries?.length === 1 ? options.geography.countries[0] : '';
    const year = query.match(/\b20\d{2}\b/)?.[0];
    if (!country || !year) throw Error('Provide one country and an explicit year.');
    return {country,year};
}
export function mappedRequest(entry, query, spec, extractTopic, options = {}) {
    const u = new URL(entry.endpoint);
    if (entry.queryMode === 'go-module') {
        const module = modulePath(query).replace(/[A-Z]/g, c => '!' + c.toLowerCase());
        u.pathname += module.split('/').map(encodeURIComponent).join('/') + '/@latest';
    } else if (entry.queryMode === 'postcode') {
        const {country,code}=postalInput(query,options);
        u.pathname += country.toLowerCase() + '/' + encodeURIComponent(code);
    } else if (entry.queryMode === 'holidays') {
        const {country,year}=calendarInput(query,options);
        u.pathname += year + '/' + country;
    } else if (entry.queryMode === 'f1-sessions') {
        const {country,year}=calendarInput(query,options);
        if (Number(year) >= new Date().getUTCFullYear()) throw Error('Use a completed historical year for free session data.');
        u.searchParams.set('year',year);
        u.searchParams.set('country_name',new Intl.DisplayNames(['en'], {type:'region'}).of(country));
    }
    const countryNames = entry.countries.map(code => new Intl.DisplayNames(['en'], {type:'region'}).of(code).toLowerCase());
    const topic = extractTopic(query, [entry.search.strip, ...countryNames, ...(entry.regionAliases || [])].join(' '));
    if (entry.search.queryParam) u.searchParams.set(entry.search.queryParam, entry.queryMode === 'ods-search' ? 'search(' + JSON.stringify(topic) + ')' : topic);
    for (const [key, value] of Object.entries(entry.search.params)) u.searchParams.set(key, value);
    return {...spec, url:u.href};
}
function mappedUrl(row, m) {
    try {
        if (m.direct) {
            const u = new URL(at(row, m.direct));
            return u.protocol === 'https:' && u.hostname === m.host && !u.username && !u.password ? u.href : '';
        }
        if (m.path) {
            const path = at(row,m.path);
            return typeof path === 'string' && /^\/[a-z0-9/_-]+$/i.test(path) ? new URL(m.base + path).href : '';
        }
        if (m.special === 'docker') {
            const name = at(row,m.id);
            if (typeof name !== 'string') return '';
            const segments = name.split('/');
            if (segments.length > 2 || !segments.every(s => safeId(s))) return '';
            return segments.length === 1 ? 'https://hub.docker.com/_/' + encodeURIComponent(segments[0]) : m.base + segments.map(encodeURIComponent).join('/');
        }
        const id = safeId(at(row,m.id),m.idPattern);
        if (!id) return '';
        const u = new URL(m.base + (m.idQuery ? '' : encodeURIComponent(id)));
        if (m.idQuery) u.searchParams.set(m.idQuery,id);
        return u.href;
    } catch { return ''; }
}
export function mappedRecords(entry, data, clean, options = {}, extractTopic = v => v) {
    const m = entry.mapping;
    const record = (title,url,summary,date=null) => ({title:clean(title,180),url,summary:clean(summary,320),date,type:m.type});
    const query = String(options.query || '');
    if (entry.queryMode === 'go-module') {
        const module=modulePath(query);
        if (!/^v\d+\.\d+\.\d+/.test(data?.Version || '')) throw Error('Provider response schema invalid.');
        return [record(module,'https://pkg.go.dev/'+module.split('/').map(encodeURIComponent).join('/'),data.Version, data.Time || null)];
    }
    if (entry.queryMode === 'iss-position') {
        if (data?.id !== 25544 || !Number.isFinite(data.latitude) || !Number.isFinite(data.longitude) || !Number.isFinite(data.timestamp)) throw Error('Provider response schema invalid.');
        return [record('International Space Station position','https://wheretheiss.at/','Latitude '+data.latitude+', longitude '+data.longitude,new Date(data.timestamp*1000).toISOString())];
    }
    if (entry.queryMode === 'postcode') {
        const {country,code}=postalInput(query,options);
        if (data?.['country abbreviation'] !== country || data?.['post code'] !== code || !Array.isArray(data.places)) throw Error('Provider response schema invalid.');
        return data.places.slice(0,4).map(p=>record(p['place name'],'https://api.zippopotam.us/'+country.toLowerCase()+'/'+encodeURIComponent(code),[data.country,code,p.state].join(', ')));
    }
    if (entry.queryMode === 'holidays') {
        const {country,year}=calendarInput(query,options);
        if (!Array.isArray(data)) throw Error('Provider response schema invalid.');
        return data.filter(v=>v.countryCode===country && v.date?.startsWith(year+'-') && v.types?.includes('Public'))
            .slice(0,4).map(v=>record(v.name,'https://date.nager.at/api/v3/PublicHolidays/'+year+'/'+country,v.global?'Nationwide public holiday':'Regional public holiday: '+(v.counties||[]).join(', '),v.date));
    }
    if (entry.queryMode === 'f1-sessions') {
        const {country,year}=calendarInput(query,options);
        if (!Array.isArray(data)) throw Error('Provider response schema invalid.');
        const name=new Intl.DisplayNames(['en'], {type:'region'}).of(country);
        return data.filter(v=>v.country_name===name && v.year===Number(year) && Number.isSafeInteger(v.session_key) && !v.is_cancelled).slice(0,4)
            .map(v=>record(v.session_name,'https://api.openf1.org/v1/sessions?session_key='+v.session_key,v.location,v.date_start));
    }
    const rows = at(data, m.rows);
    const hostMatches = row => {
        if (!m.hostProof) return true;
        try { return new URL(at(row,m.hostProof)).hostname === m.host; } catch { return false; }
    };
    if (!Array.isArray(rows)) throw new Error('Provider response schema invalid.');
    const topic = extractTopic(query, entry.search.strip).toLowerCase();
    const countries = options.geography?.countries || [];
    const localMatch = row => {
        if (m.countryField && countries.length && !countries.includes(at(row,m.countryField))) return false;
        if (entry.queryMode !== 'local-filter') return true;
        const haystack = [m.title, ...(m.summary || []), ...(m.filterFields || [])].map(p => localizedText(at(row,p))).join(' ').toLowerCase();
        const terms = topic.split(/\s+/).filter(Boolean);
        return terms.length > 0 && terms.every(t => haystack.includes(t));
    };
    return rows.filter(row => row && localMatch(row) && hostMatches(row) && Object.entries(m.required || {}).every(([k,v]) => at(row,k) === v))
        .map(row => ({
            title: clean(localizedText(at(row,m.title)),180),
            url: mappedUrl(row,m),
            summary: clean((m.summary || []).map(p => localizedText(at(row,p))).filter(Boolean).join(' | '),320),
            date: m.date ? clean(localizedText(at(row,m.date)),40) || null : null,
            metadataModified: m.metadataModified ? clean(localizedText(at(row,m.metadataModified)),40) || null : null,
            ...(m.version ? {version:clean(localizedText(at(row,m.version)),60)} : {}),
            type:m.type
        })).filter(row => row.title && row.url).slice(0,4);
}
