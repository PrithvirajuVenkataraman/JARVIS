// Reviewed explicit activation records from docs/integrations/expansion-validation.json.
// Missing or disabled records cannot cause outbound provider calls.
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
    "status": "unavailable",
    "operationPassed": false,
    "reason": "The official endpoint twice returned 503, then timed out on later representative calls.",
    "officialDocs": "https://europepmc.org/RestfulWebService"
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
    "status": "verified_disabled",
    "operationPassed": false,
    "reason": "The representative city was unsupported by the existing coordinate mapper. Existing weather uses its established geocoding path.",
    "officialDocs": "https://api.met.no/weatherapi/locationforecast/2.0/documentation"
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
    "status": "unavailable",
    "operationPassed": false,
    "reason": "Request exceeded the bounded deadline from the validation environment.",
    "officialDocs": "https://environment.data.gov.uk/flood-monitoring/doc/reference"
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
  }
});
