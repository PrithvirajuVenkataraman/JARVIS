// Explicit activation requires a reviewed, successful operation.
export const PROVIDER_VERIFICATION = Object.freeze({
  "microsoft-learn": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "aws-knowledge": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "cloudflare-docs": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "openai-docs": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "svelte-mcp": {
    "status": "verified_disabled",
    "operationPassed": true,
    "reason": "The documentation call returned content without an attributable section URL. Existing Context7 and official documentation search remain available.",
    "officialDocs": "https://svelte.dev/docs/mcp/overview"
  },
  "astro-docs-mcp": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "huggingface-mcp": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "mospi": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "twelveswaras": {
    "status": "restricted_access",
    "operationPassed": true,
    "reason": "Provider limits its Commons to non-commercial use. The local Melakarta and tala calculator covers deterministic theory.",
    "officialDocs": "https://twelveswaras.com/about/"
  },
  "datacite": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "openalex": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "europe-pmc": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "doaj": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "zenodo": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "opencitations": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "clinical-trials": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "openfda": {
    "status": "requires_free_api_key",
    "operationPassed": true,
    "reason": "The official authentication page requires callers to use an API key. No operator key was provisioned.",
    "officialDocs": "https://open.fda.gov/apis/authentication/"
  },
  "rxnorm": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "pubchem": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "uniprot": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "rcsb-pdb": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "ebi-ols": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "who-gho": {
    "status": "restricted_access",
    "operationPassed": true,
    "reason": "Dataset reuse terms vary and some are non-commercial. A single indicator search did not establish unrestricted reuse.",
    "officialDocs": "https://www.who.int/data/gho/info/gho-odata-api"
  },
  "osv-dev": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "deps-dev": {
    "status": "incompatible",
    "operationPassed": false,
    "reason": "Unfiltered React package metadata exceeded the 512 KB cap. Existing npm and PyPI package lookup remain available.",
    "officialDocs": "https://docs.deps.dev/api/v3/"
  },
  "github-repos": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "stackexchange": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "crates-io": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "usgs-earthquakes": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "nasa-media": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "spaceflight-news": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "launch-library": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "jpl-sbdb": {
    "status": "verified_disabled",
    "operationPassed": true,
    "reason": "NASA/JPL asks clients to submit one request at a time and restricts embedding in websites. Shared deployment eligibility needs separate review.",
    "officialDocs": "https://ssd-api.jpl.nasa.gov/doc/index.php"
  },
  "met-norway": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "sunrise-sunset": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "world-bank": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "imf-datamapper": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "india-post": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "razorpay-ifsc": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "india-mfapi": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "india-isro": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "open-meteo-aqi": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "tamil-wikisource": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "tamil-wikipedia": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "tamil-wiktionary": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "us-nws": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "us-federal-register": {
    "status": "duplicate",
    "operationPassed": true,
    "reason": "Federal Register retrieval already exists in the shared live search providers.",
    "officialDocs": "https://www.federalregister.gov/developers/documentation/api/v1"
  },
  "us-treasury": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "usaspending": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "us-nhtsa-recalls": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "us-bls": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "us-epa-water": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "sec-edgar": {
    "status": "unavailable",
    "operationPassed": false,
    "reason": "The attempted anonymous filing search did not return schema-valid attributable records.",
    "officialDocs": "https://www.sec.gov/search-filings/edgar-application-programming-interfaces"
  },
  "uk-gov-search": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "uk-postcodes": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "uk-floods": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "canada-opendata": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "bank-of-canada": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "eurostat": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "france-geo": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "germany-nina": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "singapore-weather": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "itunes-music": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "listenbrainz": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "internet-archive": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "openverse-audio": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "peertube-search": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "gbif": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "open-library": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "wikidata": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "wikimedia-commons": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "tvmaze": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "anilist": {
    "status": "restricted_access",
    "operationPassed": true,
    "reason": "Commercial eligibility depends on monthly revenue, and some applications require a commercial license.",
    "officialDocs": "https://docs.anilist.co/guide/terms-of-use"
  },
  "open-food-facts": {
    "status": "verified_enabled",
    "operationPassed": true
  },
  "themealdb": {
    "status": "restricted_access",
    "operationPassed": true,
    "reason": "Key 1 is for development and educational use. The published app terms require supporter access.",
    "officialDocs": "https://www.themealdb.com/api.php"
  },
  "uk-open-data": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/regional-rollout.md"
  },
  "germany-govdata": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/regional-rollout.md"
  },
  "us-data-gov": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/regional-rollout.md"
  },
  "nz-geonet": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/regional-rollout.md"
  },
  "rubygems": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/regional-rollout-batch-two.md"
  },
  "packagist": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/regional-rollout-batch-two.md"
  },
  "open-vsx": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/regional-rollout-batch-two.md"
  },
  "gitlab-public": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/regional-rollout-batch-two.md"
  },
  "hal": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/regional-rollout-batch-two.md"
  },
  "inaturalist": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/regional-rollout-batch-two.md"
  },
  "uk-parliament-bills": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/regional-rollout-batch-two.md"
  },
  "uk-food-hygiene": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/regional-rollout-batch-two.md"
  },
  "au-qld-opendata": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/regional-rollout-batch-two.md"
  },
  "au-nsw-opendata": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/regional-rollout-batch-two.md"
  },
  "au-vic-opendata": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/regional-rollout-batch-two.md"
  },
  "canada-city-toronto": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "ckan-canada-ontario": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "ckan-ireland": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "ckan-us-california": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "canada-city-montreal": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "ckan-australia-wa": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "ckan-israel": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "ckan-uruguay": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "ckan-canada-quebec": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "ckan-switzerland": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "ckan-canada-bc": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "ckan-japan": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "netherlands-data": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "de-munich": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "italy-data": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "de-stuttgart": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "socrata-ny-state": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "socrata-chicago": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "socrata-washington": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "socrata-texas": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "socrata-austin": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "us-nyc": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "socrata-colombia": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "socrata-calgary": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "cdc-catalog": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "socrata-edmonton": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "canada-city-vancouver": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "australia-melbourne": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "ods-paris": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "ods-bahrain": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "ods-qatar": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "ods-brussels": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "cleveland-art": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "docker-hub": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "dailymed": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "uk-ons": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "france-data": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "canada-geonames": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "vam": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "nuget": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "fr-education": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "udata-luxembourg": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "uk-transport-london": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "osf": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "public-transport-switzerland": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "hackernews": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "fr-address": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "fr-sirene": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "swapi": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "nvd": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "unicef-sdmx": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "fossilworks": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "socrata-sf": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "socrata-act": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "ods-eindhoven": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "open-bikeshare": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "canada-weather": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "un-sdg": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "open-travel-rail": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "chembl": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "global-holiday": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "go-proxy": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "zippopotam": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "sg-datasets": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "fr-public-service": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "openf1": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "openaire": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "nz-gazetteer": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "open-notify": {
    "status": "verified_enabled",
    "operationPassed": true,
    "checkedAt": "2026-12-30",
    "evidence": "docs/integrations/consolidated-rollout.md"
  },
  "socrata-colorado": {
    "status": "verified_disabled",
    "operationPassed": false,
    "checkedAt": "2026-12-30",
    "reason": "Representative results were external link records rather than datasets."
  }
});
