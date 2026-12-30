import { consolidatedProviders } from './consolidated.js';
import { batchTwoProviders } from './batch-two.js';
import { REMOTE_INPUT_SCHEMAS } from './remote-schemas.js';
import { PROVIDER_VERIFICATION } from './provider-verification.js';
// Owned configuration only. Remote discovery never grants execution permission.
// Counts describe providers independently of callable operations.
const checkedAt = '2026-12-13';
const querySchema = {
    type: 'object',
    properties: { query: { type: 'string', minLength: 1, maxLength: 1200 } },
    required: ['query'],
    additionalProperties: false
};
const resultSchema = {
    type: 'object',
    properties: { records: { type: 'array' }, retrievedAt: { type: 'string' }, sources: { type: 'array' } },
    required: ['records', 'retrievedAt', 'sources']
};
const zeroCost = { classification: 'public_free', billingRequired: false, cardRequired: false, signupRequired: false, trial: false };

function provider(id, name, type, endpoint, categories, keywords, officialDocs, license, overrides = {}) {
    return {
        id,
        name,
        type,
        endpoint,
        description: keywords,
        categories,
        keywords,
        tools: [{ name: 'integration_lookup', inputSchema: querySchema, outputSchema: resultSchema }],
        coverage: 'global',
        countries: [],
        regions: [],
        languages: ['en'],
        auth: { type: 'none', outboundCredentials: false },
        cost: { ...zeroCost },
        rateLimits: { minIntervalMs: 1000, coordination: 'instance', documented: 'No guaranteed service quota; back off on 429/503.' },
        license: { summary: license, attributionRequired: true, documentation: officialDocs },
        freshness: 'provider_reported; missing dates remain unknown',
        cacheTtlMs: 3600000,
        reliability: 'primary',
        timeoutMs: 6000,
        maxBytes: 512000,
        fallbackProviders: ['web_search'],
        verification: { status: 'pending_validation', checkedAt: null, officialDocs, evidence: null },
        health: { status: 'unknown', scope: 'warm_instance', monitoredOnCall: true },
        enabled: false,
        lastSuccessfulValidation: null,
        readOnly: true,
        ...overrides
    };
}

function remote(id, name, endpoint, categories, keywords, officialDocs, tool, parameters, overrides = {}) {
    return provider(
        id,
        name,
        'remote_mcp',
        endpoint,
        categories,
        keywords,
        officialDocs,
        'Read-only public MCP tool execution. Attribute original publisher and source license.',
        {
            tools: [{
                name: tool,
                inputSchema: REMOTE_INPUT_SCHEMAS[id][tool],
                outputSchema: { type: 'object', properties: { content: { type: 'array' } }, required: ['content'] }
            }],
            requestParameters: parameters,
            verification: { status: 'verified_enabled', checkedAt, officialDocs, evidence: 'docs/integrations/mcp-operation-validation.json' },
            ...overrides
        }
    );
}

const providers = [
    ...batchTwoProviders(provider),
    ...consolidatedProviders(provider),
    // ==================== VERIFIED REMOTE MCP SERVERS (9 new; +2 legacy = 11 total) ====================
    remote('microsoft-learn', 'Microsoft Learn', 'https://learn.microsoft.com/api/mcp', ['programming'],
        'microsoft azure dotnet .net csharp typescript documentation reference learn sdk functions', 'https://learn.microsoft.com/en-us/training/support/mcp',
        'microsoft_docs_search', { query: '$query' },
        { requiredTerms: ['microsoft', 'azure', 'dotnet', '.net', 'csharp', 'typescript sdk'] }),

    remote('aws-knowledge', 'AWS Knowledge', 'https://knowledge-mcp.global.api.aws', ['programming'],
        'aws amazon web services lambda s3 dynamodb ec2 iam documentation cloud service reference', 'https://awslabs.github.io/mcp/servers/aws-knowledge-mcp-server',
        'aws___search_documentation', { search_phrase: '$query', limit: 3 },
        { requiredTerms: ['aws', 'amazon web services', 'lambda', 'dynamodb', 'cloudformation', 's3'] }),

    remote('cloudflare-docs', 'Cloudflare Documentation', 'https://docs.mcp.cloudflare.com/mcp', ['programming'],
        'cloudflare workers pages wrangler durable objects r2 d1 documentation', 'https://github.com/cloudflare/mcp-server-cloudflare',
        'search_cloudflare_documentation', { query: '$query' },
        { requiredTerms: ['cloudflare', 'wrangler', 'durable objects'] }),

    remote('openai-docs', 'OpenAI Developer Documentation', 'https://developers.openai.com/mcp', ['programming', 'ai_ml'],
        'openai responses api chat completions codex documentation sdk streaming embeddings', 'https://developers.openai.com/learn/docs-mcp',
        'search_openai_docs', { query: '$query', limit: 3 },
        { requiredTerms: ['openai', 'codex', 'chatgpt api', 'responses api'] }),

    remote('svelte-mcp', 'Svelte Official Documentation MCP', 'https://mcp.svelte.dev/mcp', ['programming'],
        'svelte sveltekit runes $state $derived $effect routing documentation frontend framework', 'https://svelte.dev/docs/mcp/overview',
        'get-documentation', { section: '$query' },
        { requiredTerms: ['svelte', 'sveltekit', '$state', '$derived'] }),

    remote('astro-docs-mcp', 'Astro Official Documentation MCP', 'https://mcp.docs.astro.build/mcp', ['programming'],
        'astro islands architecture content collections ssr static site documentation framework', 'https://docs.astro.build/en/guides/build-with-ai/',
        'search_astro_docs', { query: '$query' },
        { requiredTerms: ['astro', 'islands architecture'] }),

    remote('huggingface-mcp', 'Hugging Face Hub MCP', 'https://huggingface.co/mcp', ['ai_ml', 'programming'],
        'huggingface hugging face hf models datasets spaces transformers gemma llama weights', 'https://huggingface.co/docs/hub/mcp',
        'hf_fs', { operations: [{ cmd: 'search', args: ['models', '$query'] }] },
        { requiredTerms: ['hugging face', 'huggingface', 'hf ', 'model card', 'open weights'] }),

    remote('mospi', 'MoSPI eSankhyiki', 'https://mcp.mospi.gov.in/', ['government', 'economics'],
        'india tamil nadu mospi esankhyiki inflation cpi consumer price index iip industrial production gsdp gross state domestic product growth statistics', 'https://github.com/nso-india/esankhyiki-mcp',
        'get_data', {}, {
            coverage: 'country',
            countries: ['IN'],
            regions: ['IN-TN'],
            requiredCountry: 'IN',
            requiredTerms: ['mospi', 'esankhyiki', 'cpi', 'consumer price index', 'inflation', 'iip', 'industrial production', 'gsdp', 'gross state domestic product', 'state gdp', 'பணவீக்கம்', 'panaveekkam', 'மாநில மொத்த உள்நாட்டு உற்பத்தி'],
            license: { summary: 'Category A CPI, IIP and national accounts observations may be reused with NSO/MoSPI source attribution.', attributionRequired: true, documentation: 'https://www.mospi.gov.in/CopyrightPolicy' },
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://github.com/nso-india/esankhyiki-mcp', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    remote('twelveswaras', 'Twelveswaras Indian Classical Ragas MCP', 'https://twelveswaras.com/mcp', ['indian_classical_music', 'music_discovery'],
        'carnatic hindustani raga ragam raaga melakarta janya arohanam avarohanam swara swaras film raga', 'https://twelveswaras.com/about/',
        'find_raaga', { name: '$query' }, {
            coverage: 'global',
            countries: ['IN'],
            regions: ['IN-TN'],
            languages: ['en', 'ta'],
            requiredTerms: ['raga', 'ragam', 'raaga', 'carnatic', 'hindustani', 'arohanam', 'avarohanam', 'ராகம்'],
            license: { summary: 'CC BY 4.0 non-commercial commons; reference metadata is community-compiled and not yet musician-reviewed.', attributionRequired: true, documentation: 'https://twelveswaras.com/about/' },
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://twelveswaras.com/about/', evidence: 'docs/integrations/mcp-operation-validation.json' }
        }),

    // ==================== ACADEMIC & SCIENTIFIC RESEARCH (GLOBAL) ====================
    provider('datacite', 'DataCite', 'public_api', 'https://api.datacite.org/dois', ['academic'],
        'datacite research datasets academic doi papers metadata citations repositories', 'https://support.datacite.org/docs/rest-api',
        'Metadata CC0; linked datasets retain individual licenses.', {
            rateLimits: { minIntervalMs: 1000, coordination: 'instance', documented: 'Unidentified: 500 requests per 5 minutes per IP; HTTP 429 respected.', documentation: 'https://support.datacite.org/docs/rate-limit' }
        }),

    provider('openalex', 'OpenAlex', 'public_api', 'https://api.openalex.org/works', ['academic'],
        'openalex academic papers scholarly literature citations open access journals authors preprints ஆய்வு', 'https://docs.openalex.org/',
        'CC0 metadata; respects anonymous daily pool and 429 backoff.', {
            rateLimits: { minIntervalMs: 1000, coordination: 'instance', documented: 'Free anonymous IP pool; back off immediately on 429.' }
        }),

    provider('europe-pmc', 'Europe PMC', 'public_api', 'https://www.ebi.ac.uk/europepmc/webservices/rest/search', ['academic', 'medical'],
        'europe pmc biomedical life sciences peer reviewed papers pmcid abstracts literature medical research', 'https://europepmc.org/RestfulWebService',
        'Open metadata with article-specific licenses; distinguish preprints (PPR) from peer-reviewed articles.'
    ),

    provider('doaj', 'Directory of Open Access Journals (DOAJ)', 'public_api', 'https://doaj.org/api/search/articles/', ['academic'],
        'doaj open access peer reviewed journal articles full text academic papers', 'https://doaj.org/api/v3/docs',
        'CC BY-SA article metadata; distinguish open-access journals from repositories.'
    ),

    provider('zenodo', 'Zenodo Open Science Repository', 'public_api', 'https://zenodo.org/api/records', ['academic'],
        'zenodo cern open science datasets software code preprints research archive doi', 'https://developers.zenodo.org/',
        'Metadata CC0; files carry individual open licenses.'
    ),

    provider('opencitations', 'OpenCitations Index', 'public_api', 'https://api.opencitations.net/index/v2/citation-count/', ['academic'],
        'opencitations citation count doi references scholarly impact metrics', 'https://opencitations.net/index/api/v2',
        'CC0 open citation counts.', {
            requiredTerms: ['citation count', 'how many citations', 'opencitations', '10.']
        }),

    // ==================== MEDICAL & BIOLOGICAL RESEARCH (GLOBAL) ====================
    provider('clinical-trials', 'ClinicalTrials.gov', 'public_api', 'https://clinicaltrials.gov/api/v2/studies', ['medical'],
        'clinical trials medical studies recruiting trial intervention treatment research studies மருத்துவ ஆய்வு maruthuva aaivu', 'https://clinicaltrials.gov/data-api/api',
        'Attribute ClinicalTrials.gov and submitters; trial registrations are not clinical efficacy guidance.', { timeoutMs: 6000 }),

    provider('openfda', 'openFDA Drug Labels', 'public_api', 'https://api.fda.gov/drug/label.json', ['medical'],
        'openfda fda drug medication medicine dosage warnings side effects adverse indications pharmacy pharmacology', 'https://open.fda.gov/apis/',
        'Public domain US FDA drug labeling; educational reference only, not medical advice.'
    ),

    provider('rxnorm', 'NLM RxNorm Drug Nomenclature', 'public_api', 'https://rxnav.nlm.nih.gov/REST/drugs.json', ['medical'],
        'rxnorm rxcui nlm standardized clinical drug ingredient brand generic pharmacology', 'https://lhncbc.nlm.nih.gov/RxNav/APIs/RxNormAPIs.html',
        'US National Library of Medicine public drug terminology.'
    ),

    provider('pubchem', 'NCBI PubChem Compounds', 'public_api', 'https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/name/', ['chemistry', 'medical'],
        'pubchem chemical molecule molecular formula molecular weight smiles structure compound chemistry', 'https://pubchem.ncbi.nlm.nih.gov/docs/pug-rest',
        'NCBI public domain chemical property data.'
    ),

    provider('uniprot', 'UniProtKB Proteins', 'public_api', 'https://rest.uniprot.org/uniprotkb/search', ['biology'],
        'uniprot uniprotkb protein sequence gene accession biology molecular biology organism', 'https://www.uniprot.org/help/api',
        'CC BY 4.0 UniProt Consortium attribution required.'
    ),

    provider('rcsb-pdb', 'RCSB Protein Data Bank', 'public_api', 'https://data.rcsb.org/rest/v1/core/entry/', ['biology'],
        'rcsb pdb protein data bank 3d crystal structure macromolecule xray cryo-em', 'https://data.rcsb.org/',
        'CC0 RCSB PDB metadata.', {
            requiredTerms: ['pdb', 'protein data bank', 'crystal structure', 'rcsbpdb']
        }),

    provider('ebi-ols', 'EMBL-EBI Ontology Lookup Service', 'public_api', 'https://www.ebi.ac.uk/ols4/api/search', ['biology', 'medical'],
        'ontology go obo mondo doid hpo biomedical terms classification ebi ols', 'https://www.ebi.ac.uk/ols4/swagger-ui/index.html',
        'EMBL-EBI CC0/open ontology service.'
    ),

    provider('who-gho', 'WHO Global Health Observatory', 'public_api', 'https://ghoapi.azureedge.net/api/Indicator', ['medical', 'economics'],
        'who world health organization public health indicators mortality disease epidemiology', 'https://www.who.int/data/gho/info/gho-odata-api',
        'WHO open public health data terms (CC BY-NC-SA / WHO terms).'
    ),

    // ==================== TECH, VULNERABILITIES, PACKAGES & DEV COMMUNITIES ====================
    provider('osv-dev', 'OSV.dev Vulnerability Database', 'public_api', 'https://api.osv.dev/v1/query', ['security', 'programming'],
        'osv cve vulnerability security advisory npm pypi go crates package vulnerabilities', 'https://google.github.io/osv.dev/api/',
        'CC BY 4.0 Open Source Vulnerabilities database.', { cacheTtlMs: 900000 }),

    provider('deps-dev', 'Open Source Insights (deps.dev)', 'public_api', 'https://api.deps.dev/v3/systems/', ['programming', 'security'],
        'deps.dev package dependencies versions scorecard license ecosystem npm pypi cargo', 'https://docs.deps.dev/api/v3alpha/',
        'Google Open Source Insights metadata.'
    ),

    provider('github-repos', 'GitHub Public Repositories API', 'public_api', 'https://api.github.com/search/repositories', ['programming'],
        'github open source repositories stars language license trending codebase', 'https://docs.github.com/en/rest/search/search',
        'Public GitHub metadata; respect 10 req/min unauthenticated search cap.', {
            rateLimits: { minIntervalMs: 6500, coordination: 'instance', documented: '10 unauthenticated search requests/minute.' }
        }),

    provider('stackexchange', 'Stack Overflow / Stack Exchange', 'public_api', 'https://api.stackexchange.com/2.3/search/advanced', ['programming'],
        'stackoverflow stack exchange debugging error exception programming questions answers', 'https://api.stackexchange.com/docs',
        'CC BY-SA 4.0 user-contributed developer Q&A.'
    ),

    provider('crates-io', 'Rust Crates.io Registry', 'public_api', 'https://crates.io/api/v1/crates', ['programming'],
        'crates.io rust crate cargo package version downloads repository', 'https://crates.io/data-access',
        'Rust Crate metadata; User-Agent required per crates.io policy.'
    ),

    // ==================== SPACE, ASTRONOMY, WEATHER & EARTH HAZARDS ====================
    provider('usgs-earthquakes', 'USGS Earthquake Hazards', 'public_api', 'https://earthquake.usgs.gov/fdsnws/event/1/query', ['earthquakes'],
        'earthquake earthquakes seismic usgs tremor magnitude aftershock நிலநடுக்கம் nilanadukkam', 'https://earthquake.usgs.gov/fdsnws/event/1/',
        'USGS-produced data is generally US public domain; retain third-party credits.', { cacheTtlMs: 60000 }),

    provider('nasa-media', 'NASA Image and Video Library', 'public_api', 'https://images-api.nasa.gov/search', ['astronomy', 'video'],
        'nasa space astronomy images videos spacecraft footage galaxy nebula', 'https://images.nasa.gov/docs/images.nasa.gov_api_docs.pdf',
        'NASA media guidelines apply; retain center/photographer credits.', { cacheTtlMs: 86400000 }),

    provider('spaceflight-news', 'Spaceflight News API', 'public_api', 'https://api.spaceflightnewsapi.net/v4/articles/', ['astronomy', 'news'],
        'spaceflight news space agency rocket mission satellite aerospace launch news', 'https://api.spaceflightnewsapi.net/v4/docs/',
        'Spaceflight News index with original publisher attribution.', { cacheTtlMs: 900000 }),

    provider('launch-library', 'The Space Devs Launch Library 2', 'public_api', 'https://ll.thespacedevs.com/2.3.0/launches/upcoming/', ['astronomy'],
        'upcoming rocket launches launch schedule orbital mission', 'https://thespacedevs.com/llapi',
        'Launch Library 2 free tier (15 req/hr unauthenticated; cache 1h).', {
            rateLimits: { minIntervalMs: 300000, coordination: 'instance', documented: '15 requests/hour anonymous limit; a conservative instance interval and provider backoff.' },
            cacheTtlMs: 3600000, requiredTerms: ['launch library', 'upcoming launch', 'launch schedule', 'rocket launches']
        }),

    provider('jpl-sbdb', 'NASA JPL Small-Body Database', 'public_api', 'https://ssd-api.jpl.nasa.gov/sbdb.api', ['astronomy'],
        'asteroid comet neo near earth object orbital elements jpl sbdb', 'https://ssd-api.jpl.nasa.gov/doc/sbdb.html',
        'NASA/JPL public scientific orbital data.'
    ),

    provider('met-norway', 'MET Norway Weather Forecast', 'public_api', 'https://api.met.no/weatherapi/locationforecast/2.0/compact', ['weather'],
        'met norway forecast meteorological rainfall temperature wind humidity global weather', 'https://api.met.no/weatherapi/locationforecast/2.0/documentation',
        'NLOD / CC BY 4.0 Norwegian Meteorological Institute; identifying User-Agent supplied.', { cacheTtlMs: 600000 }),

    provider('sunrise-sunset', 'Sunrise-Sunset Solar Ephemeris', 'public_api', 'https://api.sunrise-sunset.org/json', ['weather', 'astronomy'],
        'sunrise sunset twilight dusk dawn solar noon golden hour day length', 'https://sunrise-sunset.org/api',
        'Free public astronomical times (attribute sunrise-sunset.org).', { cacheTtlMs: 3600000 }),

    // ==================== GLOBAL ECONOMICS & MACRO STATISTICS ====================
    provider('world-bank', 'World Bank Indicators', 'public_api', 'https://api.worldbank.org/v2/country/', ['economics'],
        'world bank GDP nominal growth per capita population inflation economic output country comparison indicators ஜிடிபி மக்கள் தொகை', 'https://datahelpdesk.worldbank.org/knowledgebase/articles/898581',
        'CC BY 4.0 World Bank World Development Indicators.', {
            license: { summary: 'CC BY 4.0 with World Bank dataset terms and source attribution.', attributionRequired: true, documentation: 'https://www.worldbank.org/en/about/legal/terms-of-use-for-datasets' },
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://datahelpdesk.worldbank.org/knowledgebase/articles/898581', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    provider('imf-datamapper', 'IMF World Economic Outlook (DataMapper)', 'public_api', 'https://www.imf.org/external/datamapper/api/v1/', ['economics'],
        'imf international monetary fund economic outlook forecast real gdp growth inflation projection', 'https://www.imf.org/external/datamapper/api/help',
        'IMF DataMapper statistical projections with source attribution.',
        { requiredTerms: ['imf', 'gdp growth', 'inflation', 'weo', 'economic outlook'] }),

    // ==================== INDIA & TAMIL NADU ECOSYSTEM ====================
    provider('india-post', 'Postal PIN Code Directory of India', 'public_api', 'https://api.postalpincode.in/pincode/', ['india_services', 'geography'],
        'india post pincode postal code pin code post office district division', 'https://www.postalpincode.in/Api-Details',
        'Public Indian postal directory lookup for pincodes and post offices.', {
            coverage: 'country',
            countries: ['IN'],
            regions: ['IN-TN'],
            requiredCountry: 'IN',
            languages: ['en', 'ta'],
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://www.postalpincode.in/Api-Details', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    provider('razorpay-ifsc', 'Razorpay IFSC Bank Branch Directory', 'public_api', 'https://ifsc.razorpay.com/', ['india_services', 'economics'],
        'ifsc micr indian bank branch code rtgs neft imps upi address india', 'https://github.com/razorpay/ifsc',
        'MIT-licensed open-source RBI NEFT/RTGS/IMPS bank branch directory.', {
            coverage: 'country',
            countries: ['IN'],
            regions: ['IN-TN'],
            requiredCountry: 'IN',
            requiredTerms: ['ifsc'],
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://github.com/razorpay/ifsc', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    provider('india-mfapi', 'India Mutual Fund NAV Directory (MFAPI)', 'public_api', 'https://api.mfapi.in/mf/search', ['india_services', 'economics'],
        'india mutual fund mfapi amfi scheme code nav nifty sensex direct growth equity debt', 'https://www.mfapi.in/',
        'Free public AMFI-derived Indian mutual fund scheme directory; attribute MFAPI/AMFI.', {
            coverage: 'country',
            countries: ['IN'],
            requiredCountry: 'IN',
            requiredTerms: ['mutual fund', 'mfapi', 'amfi', 'scheme code', 'nav'],
            verification: { status: 'verified_enabled', checkedAt: '2026-12-29', officialDocs: 'https://www.mfapi.in/', evidence: 'live-probe-2026-12-29' }
        }),

    provider('india-isro', 'ISRO Spacecraft & Launchers Directory', 'public_api', 'https://isro.vercel.app/api/spacecrafts', ['india_services', 'space'],
        'isro india indian spacecraft satellite launchers pslv gslv lvm3 chandrayaan mangalyaan', 'https://www.isro.gov.in/',
        'Public community mirror of ISRO spacecraft and launch vehicle catalog; attribute ISRO.', {
            coverage: 'country',
            countries: ['IN'],
            requiredCountry: 'IN',
            requiredTerms: ['isro', 'pslv', 'gslv', 'lvm3', 'chandrayaan', 'mangalyaan', 'aditya'],
            verification: { status: 'verified_enabled', checkedAt: '2026-12-29', officialDocs: 'https://www.isro.gov.in/', evidence: 'live-probe-2026-12-29' }
        }),

    provider('open-meteo-aqi', 'Open-Meteo Global Air Quality (AQI)', 'public_api', 'https://air-quality-api.open-meteo.com/v1/air-quality', ['weather', 'environment'],
        'air quality aqi pm2.5 pm10 pollution smog index delhi mumbai bengaluru new york global', 'https://open-meteo.com/en/docs/air-quality-api',
        'Open-Meteo free public non-commercial air quality API (CC BY 4.0).', {
            coverage: 'global',
            cacheTtlMs: 600000,
            requiredTerms: ['aqi', 'air quality', 'pm2.5', 'pm25', 'pm10', 'air pollution'],
            verification: { status: 'verified_enabled', checkedAt: '2026-12-29', officialDocs: 'https://open-meteo.com/en/docs/air-quality-api', evidence: 'live-probe-2026-12-29' }
        }),

    provider('tamil-wikisource', 'Tamil Wikisource & Classical Literature', 'public_api', 'https://ta.wikisource.org/w/api.php', ['tamil_culture', 'books_education'],
        'classical literature tamil wikisource tamil literature', 'https://ta.wikisource.org/wiki/',
        'CC BY-SA 4.0 Wikimedia Foundation Tamil Wikisource public corpus.', {
            coverage: 'global',
            regions: ['IN-TN'],
            languages: ['ta', 'en'],
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://www.mediawiki.org/wiki/API:Search', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    provider('tamil-wikipedia', 'Tamil Wikipedia', 'public_api', 'https://ta.wikipedia.org/w/api.php', ['tamil_culture'],
        'தமிழ் விக்கிப்பீடியா history temples monuments heritage tamil article', 'https://ta.wikipedia.org/wiki/',
        'CC BY-SA 4.0 Wikimedia Foundation Tamil Wikipedia.', {
            coverage: 'global',
            regions: ['IN-TN'],
            languages: ['ta', 'en'],
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://www.mediawiki.org/wiki/API:Search', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    provider('tamil-wiktionary', 'Tamil Wiktionary Dictionary', 'public_api', 'https://ta.wiktionary.org/w/api.php', ['tamil_culture'],
        'தமிழ் அகராதி tamil meaning definition word wiktionary lexicon vocabulary', 'https://ta.wiktionary.org/wiki/',
        'CC BY-SA 4.0 Wikimedia Foundation Tamil Wiktionary.', {
            coverage: 'global',
            regions: ['IN-TN'],
            languages: ['ta', 'en'],
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://www.mediawiki.org/wiki/API:Search', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    // ==================== COUNTRY-SPECIFIC PROVIDERS BEYOND INDIA ====================
    provider('us-nws', 'US National Weather Service Alerts', 'public_api', 'https://api.weather.gov/alerts/active', ['weather', 'government'],
        'noaa nws national weather service active weather alerts warnings advisory usa united states', 'https://www.weather.gov/documentation/services-web-api',
        'US Federal public domain official weather alerts.', {
            coverage: 'country', countries: ['US'], requiredCountry: 'US', cacheTtlMs: 300000,
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://www.weather.gov/documentation/services-web-api', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    provider('us-federal-register', 'US Federal Register Documents', 'public_api', 'https://www.federalregister.gov/api/v1/documents.json', ['government'],
        'federal register us government rules executive orders regulations agencies public notices', 'https://www.federalregister.gov/developers/documentation/api/v1',
        'Official US Government public domain Federal Register API.', {
            coverage: 'country', countries: ['US'], requiredCountry: 'US',
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://www.federalregister.gov/developers/documentation/api/v1', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    provider('us-treasury', 'US Treasury Fiscal Data', 'public_api', 'https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/debt_to_penny', ['economics', 'government'],
        'us treasury national debt debt to the penny fiscal deficits united states finance', 'https://fiscaldata.treasury.gov/api-documentation/',
        'Official US Treasury public domain dataset.', {
            coverage: 'country', countries: ['US'], requiredCountry: 'US',
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://fiscaldata.treasury.gov/api-documentation/', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    provider('usaspending', 'USAspending Federal Agency Budgets', 'public_api', 'https://api.usaspending.gov/api/v2/references/toptier_agencies/', ['economics', 'government'],
        'usaspending federal agency budget outlays spending appropriations united states contracts', 'https://api.usaspending.gov/',
        'Official US Government public domain USAspending API.', {
            coverage: 'country', countries: ['US'], requiredCountry: 'US', timeoutMs: 12000,
            requiredTerms: ['usaspending', 'agency budget', 'federal spending', 'outlays', 'appropriations', 'toptier'],
            verification: { status: 'verified_enabled', checkedAt: '2026-12-29', officialDocs: 'https://api.usaspending.gov/', evidence: 'live-probe-2026-12-29' }
        }),

    provider('us-nhtsa-recalls', 'US NHTSA Vehicle Safety Recalls', 'public_api', 'https://api.nhtsa.gov/recalls/recallsByVehicle', ['government', 'automotive'],
        'nhtsa vehicle safety recall recalls car defect campaign united states dot', 'https://www.nhtsa.gov/nhtsa-datasets-and-apis',
        'Official US DOT / NHTSA public domain vehicle safety recalls API.', {
            coverage: 'country', countries: ['US'], requiredCountry: 'US',
            requiredTerms: ['nhtsa', 'recall', 'recalls'],
            verification: { status: 'verified_enabled', checkedAt: '2026-12-29', officialDocs: 'https://www.nhtsa.gov/nhtsa-datasets-and-apis', evidence: 'live-probe-2026-12-29' }
        }),

    provider('us-bls', 'US Bureau of Labor Statistics (Public v1)', 'public_api', 'https://api.bls.gov/publicAPI/v1/timeseries/data/', ['economics', 'government'],
        'bls bureau of labor statistics us cpi unemployment rate nonfarm payrolls jobs inflation', 'https://www.bls.gov/developers/',
        'Official US Bureau of Labor Statistics public domain statistical series API.', {
            coverage: 'country', countries: ['US'], requiredCountry: 'US',
            requiredTerms: ['bls', 'labor statistics', 'nonfarm payroll', 'us unemployment', 'us cpi', 'cuur', 'lns140'],
            verification: { status: 'verified_enabled', checkedAt: '2026-12-29', officialDocs: 'https://www.bls.gov/developers/', evidence: 'live-probe-2026-12-29' }
        }),

    provider('us-epa-water', 'US EPA Safe Drinking Water Systems', 'public_api', 'https://data.epa.gov/efservice/WATER_SYSTEM/STATE_CODE/', ['government', 'environment'],
        'epa envirofacts drinking water system pwsid water quality utility united states', 'https://www.epa.gov/enviro/envirofacts-data-service-api',
        'Official US EPA public domain Envirofacts data service API.', {
            coverage: 'country', countries: ['US'], requiredCountry: 'US', timeoutMs: 12000,
            requiredTerms: ['epa', 'envirofacts', 'drinking water', 'pwsid', 'water system'],
            verification: { status: 'verified_enabled', checkedAt: '2026-12-29', officialDocs: 'https://www.epa.gov/enviro/envirofacts-data-service-api', evidence: 'live-probe-2026-12-29' }
        }),

    provider('sec-edgar', 'US SEC EDGAR Filings Search', 'public_api', 'https://efts.sec.gov/LATEST/search-index', ['economics', 'government'],
        'sec edgar 10-k 10-q 8-k public company filings cik united states corporate disclosure', 'https://www.sec.gov/edgar/sec-api-documentation',
        'US SEC public company filings; compliant identifying User-Agent sent.', {
            coverage: 'country', countries: ['US'], requiredCountry: 'US',
            requiredTerms: ['sec ', 'edgar', '10-k', '10-q', '8-k', 'filing'],
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://www.sec.gov/edgar/sec-api-documentation', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    provider('uk-gov-search', 'GOV.UK Official Search API', 'public_api', 'https://www.gov.uk/api/search.json', ['government'],
        'gov.uk uk government united kingdom visa rules public guidance benefits', 'https://docs.publishing.service.gov.uk/repos/search-api.html',
        'Open Government Licence v3.0 (UK Crown Copyright).', {
            coverage: 'country', countries: ['GB'], requiredCountry: 'GB',
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://docs.publishing.service.gov.uk/repos/search-api.html', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    provider('uk-postcodes', 'UK Postcodes.io', 'public_api', 'https://api.postcodes.io/postcodes/', ['geography'],
        'uk postcode constituency eastings northings parish district', 'https://postcodes.io/docs',
        'Open Government Licence / MIT open UK postcode lookup.', {
            coverage: 'country', countries: ['GB'], requiredCountry: 'GB',
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://postcodes.io/docs', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    provider('uk-floods', 'UK Environment Agency Flood Monitoring', 'public_api', 'https://environment.data.gov.uk/flood-monitoring/id/floods', ['weather', 'government'],
        'uk flood warning england river flood alerts environment agency', 'https://environment.data.gov.uk/flood-monitoring/doc/reference',
        'Open Government Licence v3.0 real-time flood alerts.', {
            coverage: 'region', countries: ['GB'], regions: ['GB-ENG'], requiredCountry: 'GB', requiredRegion: 'GB-ENG', regionAliases: ['england'], cacheTtlMs: 300000, strictRequiredTerms: true, requiredTerms: ['flood warning', 'flood alerts', 'flood alert', 'flood monitoring'],
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://environment.data.gov.uk/flood-monitoring/doc/reference', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    provider('canada-opendata', 'Open Government Canada Catalog', 'public_api', 'https://open.canada.ca/data/en/api/3/action/package_search', ['government'],
        'canada open government federal datasets statistics environment transit', 'https://open.canada.ca/en/access-our-application-programming-interface-api',
        'Open Government Licence - Canada.', {
            coverage: 'country', countries: ['CA'], requiredCountry: 'CA',
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://open.canada.ca/en/access-our-application-programming-interface-api', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    provider('uk-open-data', 'UK National Data Library', 'public_api', 'https://ckan.publishing.service.gov.uk/api/3/action/package_search', ['government'],
        'uk national data library open government dataset catalogue statistics research metadata', 'https://guidance.data.gov.uk/get_data/api_documentation/',
        'Dataset metadata only; underlying data licence varies by record.', {
            coverage: 'country', countries: ['GB'], requiredCountry: 'GB', adapter: 'ckan-catalog',
            catalogRecordBase: 'https://ckan.publishing.service.gov.uk/api/3/action/package_show',
            requiredTerms: ['dataset', 'catalogue', 'catalog', 'open data']
        }),

    provider('germany-govdata', 'Germany GovData', 'public_api', 'https://ckan.govdata.de/api/3/action/package_search', ['government'],
        'germany deutschland govdata open data dataset catalogue metadata statistik daten datensatz', 'https://www.govdata.de/sparql-assistent',
        'Dataset metadata only; underlying data licence varies by record.', {
            coverage: 'country', countries: ['DE'], requiredCountry: 'DE', languages: ['de', 'en'], adapter: 'ckan-catalog',
            catalogRecordBase: 'https://ckan.govdata.de/api/3/action/package_show',
            requiredTerms: ['dataset', 'catalogue', 'catalog', 'open data', 'daten', 'datensatz', 'govdata']
        }),

    provider('us-data-gov', 'US Data.gov Catalog', 'public_api', 'https://catalog.data.gov/search', ['government'],
        'united states usa federal open government data dataset catalog catalogue metadata statistics', 'https://data.gov/user-guide/',
        'Public dataset metadata only; underlying data licence varies by record.', {
            coverage: 'country', countries: ['US'], requiredCountry: 'US', adapter: 'data-gov-catalog',
            catalogRecordBase: 'https://catalog.data.gov/dataset/',
            requiredTerms: ['dataset', 'catalogue', 'catalog', 'open data']
        }),

    provider('bank-of-canada', 'Bank of Canada Valet API', 'public_api', 'https://www.bankofcanada.ca/valet/observations/', ['economics'],
        'bank of canada cad exchange rate policy rate interest yield monetary statistics', 'https://www.bankofcanada.ca/valet/docs',
        'Bank of Canada open official market/FX series.', {
            coverage: 'country', countries: ['CA'], requiredCountry: 'CA', cacheTtlMs: 900000,
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://www.bankofcanada.ca/valet/docs', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    provider('eurostat', 'Eurostat European Union Statistics', 'public_api', 'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/prc_hicp_manr', ['economics', 'government'],
        'eurostat eu europe hicp inflation germany france italy spain netherlands macro statistics', 'https://wikis.ec.europa.eu/display/EUROSTATHELP/API+Statistics+-+data+query',
        'European Union open statistical data (CC BY 4.0).', {
            coverage: 'country', countries: ['DE', 'FR', 'IT', 'ES', 'NL', 'BE', 'AT', 'PL', 'SE', 'FI', 'IE', 'PT', 'GR'],
            requiredTerms: ['eurostat', 'inflation', 'hicp'],
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://wikis.ec.europa.eu/display/EUROSTATHELP/API+Statistics+-+data+query', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    provider('france-geo', 'France API Geo Communes', 'public_api', 'https://geo.api.gouv.fr/communes', ['geography', 'government'],
        'france french commune department postal code population', 'https://geo.api.gouv.fr/decoupage-administratif',
        'Etalab Open License 2.0 French Government open data.', {
            coverage: 'country', countries: ['FR'], requiredCountry: 'FR',
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://geo.api.gouv.fr/decoupage-administratif', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    provider('germany-nina', 'Germany BBK NINA Civil Warnings', 'public_api', 'https://warnung.bund.de/api31/mowas/mapData.json', ['weather', 'government'],
        'germany deutschland nina bbk civil alerts emergency weather warnings', 'https://nina.api.bund.dev/',
        'German Federal Office of Civil Protection (DL-DE-BY-2.0).', {
            coverage: 'country', countries: ['DE'], requiredCountry: 'DE', cacheTtlMs: 300000,
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://nina.api.bund.dev/', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    provider('nz-geonet', 'New Zealand GeoNet', 'public_api', 'https://api.geonet.org.nz/quake', ['earthquakes'],
        'new zealand geonet recent nationwide earthquakes quake magnitude seismic observations', 'https://api.geonet.org.nz/',
        'GeoNet publicly available data; attribute Earth Sciences New Zealand and GeoNet.', {
            coverage: 'country', countries: ['NZ'], requiredCountry: 'NZ',
            requiredTerms: ['geonet', 'earthquake', 'quake', 'seismic'],
            cacheTtlMs: 300000
        }),

    provider('singapore-weather', 'Singapore NEA Weather Forecast', 'public_api', 'https://api.data.gov.sg/v1/environment/2-hour-weather-forecast', ['weather'],
        'singapore weather forecast nea 2-hour rain thunderstorm', 'https://beta.data.gov.sg/collections/1456/view',
        'Singapore Open Data Licence (Data.gov.sg / NEA).', {
            coverage: 'country', countries: ['SG'], requiredCountry: 'SG', cacheTtlMs: 300000,
            verification: { status: 'verified_enabled', checkedAt, officialDocs: 'https://beta.data.gov.sg/collections/1456/view', evidence: 'docs/integrations/regional-api-validation.json' }
        }),

    // ==================== MUSIC DISCOVERY, AUDIO ARCHIVES & VIDEO ====================
    provider('itunes-music', 'iTunes Music Search Catalog', 'public_api', 'https://itunes.apple.com/search', ['music_discovery'],
        'song track album singer composer music discovery tamil hindi telugu malayalam kannada preview', 'https://developer.apple.com/library/archive/documentation/AudioVideo/Conceptual/iTuneSearchAPI/',
        'Public catalog titles, release metadata and Apple Music links. Promotional media is omitted.', {
            languages: ['en', 'ta']
        }),

    provider('listenbrainz', 'ListenBrainz Open Music Stats', 'public_api', 'https://api.listenbrainz.org/1/stats/sitewide/artists', ['music_discovery'],
        'listenbrainz trending music artists listening stats chart popularity', 'https://listenbrainz.readthedocs.io/en/latest/users/api/',
        'MetaBrainz CC0/open public statistics.'
    ),

    provider('internet-archive', 'Internet Archive Open Media Collection', 'public_api', 'https://archive.org/advancedsearch.php', ['music_discovery', 'video', 'books_education'],
        'internet archive public domain classical carnatic hindustani recordings documentary film audio video', 'https://archive.org/help/json.php',
        'Archive items carry item-specific public domain or Creative Commons licenses.'
    ),

    provider('openverse-audio', 'Openverse Creative Commons Audio', 'public_api', 'https://api.openverse.org/v1/audio/', ['music_discovery'],
        'openverse creative commons free music royalty free audio sound effect background track cc0', 'https://api.openverse.org/v1/',
        'Creative Commons open audio index; preserve per-track CC license and creator attribution.'
    ),

    provider('peertube-search', 'PeerTube SepiaSearch Video Discovery', 'public_api', 'https://sepiasearch.org/api/v1/search/videos', ['video'],
        'peertube sepiasearch decentralized open source video lecture documentary tutorial', 'https://docs.joinpeertube.org/api/search-index',
        'Open PeerTube search metadata; individual video creators/instances retain their licenses.'
    ),

    // ==================== BOOKS, KNOWLEDGE GRAPH, MEDIA, ENTERTAINMENT & FOOD ====================
    provider('gbif', 'GBIF Species', 'public_api', 'https://api.gbif.org/v1/species/search', ['biodiversity'],
        'gbif species biodiversity taxonomy scientific name flora fauna animals plants', 'https://techdocs.gbif.org/en/openapi/v1/species',
        'Taxonomic metadata lookup only; attribute GBIF and checklist datasets.'
    ),

    provider('open-library', 'Open Library Books Catalog', 'public_api', 'https://openlibrary.org/search.json', ['books_education', 'tamil_culture'],
        'book books author novel isbn edition publishing open library literature reading', 'https://openlibrary.org/developers/api',
        'Internet Archive Open Library CC0 bibliographic metadata.'
    ),

    provider('wikidata', 'Wikidata Knowledge Graph', 'public_api', 'https://www.wikidata.org/w/api.php', ['books_education', 'tamil_culture', 'music_discovery'],
        'wikidata entity knowledge graph composer singer soundtrack tamil film music monument temple institution biography properties qid இசையமைப்பாளர் பாடகர்', 'https://www.wikidata.org/wiki/Wikidata:Data_access',
        'CC0 1.0 Public Domain structured entity knowledge.', { languages: ['en', 'ta'], rateLimits: { minIntervalMs: 2500, coordination: 'instance', documented: 'Identified requests with provider throttling and backoff.' } }
    ),

    provider('wikimedia-commons', 'Wikimedia Commons Media Archive', 'public_api', 'https://commons.wikimedia.org/w/api.php', ['video', 'books_education', 'tamil_culture'],
        'wikimedia commons open media public domain photographs diagrams audio recordings historical images', 'https://commons.wikimedia.org/wiki/Commons:API',
        'CC BY-SA / Public Domain per file; preserve creator and license credits.'
    ),

    provider('tvmaze', 'TVmaze', 'public_api', 'https://api.tvmaze.com/search/shows', ['entertainment', 'video'],
        'tvmaze television tv show series cast episodes broadcast schedule', 'https://www.tvmaze.com/api',
        'CC BY-SA. Attribute TVmaze with a link; returned records retain ShareAlike metadata.', {
            rateLimits: { minIntervalMs: 1000, coordination: 'instance', documented: 'At least 20 requests per 10 seconds per IP; back off when limited.' }
        }),

    provider('anilist', 'AniList Anime & Manga Database', 'public_api', 'https://graphql.anilist.co', ['entertainment'],
        'anilist anime manga studio episodes season synopsis character', 'https://docs.anilist.co/',
        'AniList public GraphQL read-only metadata.'
    ),

    provider('open-food-facts', 'Open Food Facts Nutrition', 'public_api', 'https://world.openfoodfacts.org/api/v2/product/', ['food_nutrition'],
        'open food facts nutrition calories protein sugar ingredients barcode food product label', 'https://openfoodfacts.github.io/openfoodfacts-server/api/',
        'Open Database License (ODbL) Open Food Facts contributors.'
    ),

    provider('themealdb', 'TheMealDB Culinary Recipes', 'public_api', 'https://www.themealdb.com/api/json/v1/1/search.php', ['food_nutrition'],
        'recipe recipes cooking ingredients dish meal cuisine', 'https://www.themealdb.com/api.php',
        'Public educational recipe database using documented free endpoint key 1.'
    ),

    // ==================== LOCAL COMPUTATIONAL UTILITIES ====================
    provider('music-theory', 'JARVIS Music Theory & Carnatic Calculator', 'local_compute', null, ['music_theory', 'indian_classical_music'],
        'music theory scale chord identify chord interval progression detect key transpose midi frequency bpm tempo metronome circle of fifths swara tala melakarta carnatic இசை ராகம் தாளம் ஸ்வரம்',
        'docs/integrations/operations.md',
        'Repository license; deterministic equal-temperament & 72-Melakarta scale/tala computation.', {
            tools: [{
                name: 'music_theory',
                inputSchema: {
                    type: 'object',
                    properties: {
                        operation: {
                            enum: [
                                'scale', 'chord', 'identify_chord', 'interval', 'progression',
                                'detect_key', 'transpose', 'frequency', 'tempo', 'tala',
                                'circle_of_fifths', 'swara', 'melakarta'
                            ]
                        },
                        tonic: { type: 'string' },
                        target: { type: 'string' },
                        from: { type: 'string' },
                        to: { type: 'string' },
                        mode: { type: 'string' },
                        pattern: { type: 'string' },
                        notes: { type: 'array', items: { type: 'string' } },
                        semitones: { type: 'integer' },
                        midi: { type: 'integer' },
                        bpm: { type: 'number' },
                        beats: { type: 'integer' },
                        jati: { type: 'string' },
                        number: { type: 'integer' },
                        raga: { type: 'string' }
                    },
                    required: ['operation']
                },
                outputSchema: { type: 'object' }
            }],
            cost: { ...zeroCost, classification: 'local_free' },
            languages: ['en', 'ta'],
            rateLimits: { minIntervalMs: 0, coordination: 'none', documented: 'No external requests.' },
            cacheTtlMs: 0,
            reliability: 'deterministic',
            fallbackProviders: [],
            verification: { status: 'verified_enabled', checkedAt, evidence: 'tests/integration-ecosystem.test.mjs', officialDocs: 'docs/integrations/operations.md' }
        })
];

function deepFreeze(value) {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(deepFreeze);
        Object.freeze(value);
    }
    return value;
}

export function validateIntegration(entry) {
    const errors = [];
    for (const field of ['id', 'name', 'type', 'description', 'categories', 'tools', 'coverage', 'countries', 'regions', 'languages', 'auth', 'cost', 'rateLimits', 'license', 'freshness', 'cacheTtlMs', 'reliability', 'timeoutMs', 'fallbackProviders', 'verification', 'health']) {
        if (entry?.[field] === undefined) errors.push(`Missing ${field}`);
    }
    if (!['remote_mcp', 'native_mcp', 'public_api', 'dataset', 'js_utility', 'local_compute'].includes(entry?.type)) errors.push('Unknown integration type');
    if (entry?.enabled) {
        if (entry.verification?.status !== 'verified_enabled' || !entry.lastSuccessfulValidation) errors.push('Activation requires successful validation');
        if (entry.cost?.billingRequired !== false || entry.cost?.cardRequired !== false || entry.cost?.signupRequired !== false || entry.cost?.trial !== false) errors.push('Activation violates zero-cost policy');
        if (!entry.readOnly || entry.auth?.type !== 'none') errors.push('Only anonymous read-only adapters enabled');
    }
    return errors;
}

// Candidate configuration cannot enable external access. A reviewed operational
// record, independent of the adapter declaration, is required for activation.
const reviewedProviders = providers.map(entry => {
    if (entry.type === 'local_compute') return { ...entry, enabled: true, lastSuccessfulValidation: checkedAt };
    const review = PROVIDER_VERIFICATION[entry.id];
    const enabled = review?.status === 'verified_enabled';
    return {
        ...entry,
        enabled,
        lastSuccessfulValidation: review?.operationPassed ? (review.checkedAt || checkedAt) : null,
        verification: {
            status: review?.status || 'pending_validation',
            reason: review?.reason || null,
            checkedAt: review ? (review.checkedAt || checkedAt) : null,
            officialDocs: review?.officialDocs || entry.verification.officialDocs,
            evidence: review ? (review.evidence || 'docs/integrations/expansion-validation.json') : null
        }
    };
});

for (const entry of reviewedProviders) {
    const errors = validateIntegration(entry);
    if (errors.length) throw new Error(`Invalid integration ${entry.id}: ${errors.join('; ')}`);
}

export const INTEGRATIONS = deepFreeze(reviewedProviders);
export function getIntegration(id) { return INTEGRATIONS.find(entry => entry.id === id) || null; }
export function integrationCounts() {
    const enabled = INTEGRATIONS.filter(p => p.enabled);
    const externalEnabled = enabled.filter(p => p.type !== 'local_compute');
    return {
        enabledProviders: enabled.length,
        remoteMcpServers: enabled.filter(p => p.type === 'remote_mcp').length,
        publicApiProviders: enabled.filter(p => p.type === 'public_api').length,
        localUtilities: enabled.filter(p => p.type === 'local_compute').length,
        globalProviders: externalEnabled.filter(p => p.coverage === 'global').length,
        indiaProviders: enabled.filter(p => p.countries.includes('IN')).length,
        tamilNaduProviders: enabled.filter(p => p.regions.includes('IN-TN')).length,
        otherCountryProviders: externalEnabled.filter(p => p.coverage === 'country' && !p.countries.includes('IN')).length,
        disabledProviders: INTEGRATIONS.length - enabled.length,
        note: 'New adapters only. Existing provider inventory is recorded separately in baseline-inventory.json.'
    };
}
