# MCP catalog

JARVIS is a stateless MCP server (Streamable HTTP) at `POST /api/mcp`: `initialize` negotiates the protocol version, then `notifications/initialized`, `ping`, `tools/list` and `tools/call` expose 11 tools. The same messages are also accepted on the legacy `POST /api/search` multiplex, but `/api/mcp` is the fast path (it does not load the research engine for handshake/list/non-web tools). Nine remote MCP servers provide read-only data. The public APIs below are separate sources reached through `integration_lookup`.

Authentication: MCP is a developer surface on an otherwise public app. When `JARVIS_MCP_TOKEN` is set on the server, MCP requests must present it (`x-jarvis-mcp-token` header or `Authorization: Bearer <token>`; the legacy `x-jarvis-access-token` header is also accepted). With it unset, MCP is open to everyone and rate-limited: anonymous `web_search`/`web_fetch` calls (including the equivalent `task: "web_fetch"` shape) get a stricter per-IP limit (10/minute) than the app's own search route, while authenticated MCP keeps the normal limit. Rate limits are best-effort per serverless instance (in-memory buckets; N instances admit up to N times a limit in aggregate and cold starts reset them) — that is the free-tier trade-off for a public, tokenless app; a hard global limit needs platform WAF rules or a shared store. The JARVIS app and public search never need a token; `JARVIS_ACCESS_TOKEN` is deprecated and ignored.

## Remote MCP servers

| Name | Tool or provider ID | What it does |
| --- | --- | --- |
| Context7 | `context7_docs` | Resolves library IDs and retrieves documentation and code examples. |
| DeepWiki | `deepwiki_ask` | Answers questions about public GitHub repositories and reads their wiki structure or contents. |
| Microsoft Learn | `microsoft-learn` | Searches official Microsoft, Azure and .NET documentation. |
| AWS Knowledge | `aws-knowledge` | Finds AWS service guides and API references. |
| Cloudflare Documentation | `cloudflare-docs` | Finds guides for Workers, Pages and related Cloudflare services. |
| OpenAI Developer Documentation | `openai-docs` | Searches OpenAI API, SDK and developer guides. |
| Astro Official Documentation MCP | `astro-docs-mcp` | Looks up Astro framework features and usage examples. |
| Hugging Face Hub MCP | `huggingface-mcp` | Searches models, datasets, Spaces and papers or reads public repository metadata. |
| MoSPI eSankhyiki | `mospi` | Retrieves selected Indian CPI and IIP series and Tamil Nadu CPI and GSDP observations. |

## Tools exposed by JARVIS

| Tool | What it does |
| --- | --- |
| `web_search` | Searches the public web and returns filtered results. |
| `web_fetch` | Extracts readable text from a public page. |
| `datetime_context` | Gets time and date by place, IANA time zone or UTC offset. |
| `context7_docs` | Queries Context7 by library name or ID and topic. |
| `deepwiki_ask` | Reads a repository wiki or asks a question about its code. |
| `dictionary_lookup` | Retrieves English definitions, examples and available word origins. |
| `currency_fx` | Converts amounts using current or historical exchange rates when available. |
| `package_registry_lookup` | Looks up releases and metadata for npm or PyPI packages. |
| `science_literature_lookup` | Searches Crossref, PubMed and Wikipedia by topic or identifier. |
| `integration_lookup` | Selects a provider for a query or uses an explicit enabled provider ID. |
| `music_theory` | Computes pitches, scales, chords, rhythms and Carnatic theory locally. |

## Public APIs available through integration_lookup

| Provider ID | What it does |
| --- | --- |
| `datacite` | Finds research datasets and DOI metadata. |
| `openalex` | Searches scholarly publications and citation metadata. |
| `doaj` | Finds open access journal articles. |
| `zenodo` | Searches open research, software and datasets. |
| `opencitations` | Counts indexed citations for a DOI. |
| `clinical-trials` | Finds registered clinical studies. |
| `rxnorm` | Looks up standardized drug names and identifiers. |
| `pubchem` | Finds compound properties by name. |
| `uniprot` | Retrieves protein annotations. |
| `rcsb-pdb` | Looks up macromolecular structure records. |
| `ebi-ols` | Searches biomedical ontology terms. |
| `osv-dev` | Checks published package security advisories. |
| `github-repos` | Searches public GitHub repositories. |
| `stackexchange` | Finds relevant programming discussions. |
| `crates-io` | Looks up Rust package metadata. |
| `usgs-earthquakes` | Retrieves recent earthquake reports. |
| `nasa-media` | Finds NASA images and videos. |
| `spaceflight-news` | Searches spaceflight reporting. |
| `launch-library` | Looks up upcoming space launches. |
| `sunrise-sunset` | Calculates solar times for supported cities or permitted coordinates. |
| `world-bank` | Retrieves selected country indicators for up to four countries. |
| `imf-datamapper` | Looks up IMF growth and inflation estimates for supported economies. |
| `india-post` | Finds Indian post offices by PIN or name. |
| `razorpay-ifsc` | Looks up Indian bank branch details by IFSC. |
| `india-mfapi` | Searches Indian mutual fund schemes and fetches latest AMFI NAV via MFAPI. |
| `india-isro` | Lists ISRO spacecraft and launch vehicles. |
| `open-meteo-aqi` | Retrieves live global air quality (US AQI, PM2.5, PM10) via Open-Meteo. |
| `tamil-wikisource` | Finds Tamil source texts. |
| `tamil-wikipedia` | Searches Tamil encyclopedia entries. |
| `tamil-wiktionary` | Looks up Tamil dictionary entries. |
| `us-nws` | Retrieves active US alerts for a state abbreviation. |
| `us-treasury` | Looks up US public debt records. |
| `usaspending` | Retrieves US federal agency budgetary resources and outlays from USAspending. |
| `us-nhtsa-recalls` | Looks up official US DOT / NHTSA vehicle safety recalls by year, make, and model. |
| `us-bls` | Retrieves US Bureau of Labor Statistics CPI, unemployment, and nonfarm payroll series. |
| `us-epa-water` | Looks up US EPA Safe Drinking Water public water systems by state. |
| `uk-gov-search` | Searches official UK government guidance. |
| `uk-postcodes` | Resolves UK postcode geography. |
| `rubygems` | Searches the Ruby package catalog. |
| `packagist` | Searches public PHP Composer package metadata. |
| `open-vsx` | Searches Open VSX extension metadata. |
| `gitlab-public` | Searches public GitLab projects. |
| `hal` | Searches HAL scholarly repository metadata. |
| `inaturalist` | Searches taxonomy records, not occurrence data. |
| `uk-parliament-bills` | Searches UK parliamentary bills, not enacted-law status. |
| `uk-food-hygiene` | Finds UK food hygiene inspections, not menu reviews. |
| `au-qld-opendata` | Searches Queensland government dataset metadata. |
| `au-nsw-opendata` | Searches New South Wales government dataset metadata. |
| `au-vic-opendata` | Searches Victoria government dataset metadata. |
| `uk-open-data` | Searches UK National Data Library dataset metadata. |
| `germany-govdata` | Searches official German GovData dataset metadata. |
| `us-data-gov` | Searches current US Data.gov public dataset metadata. |
| `nz-geonet` | Lists recent national earthquake observations from GeoNet. |
| `canada-opendata` | Searches Canadian government datasets. |
| `bank-of-canada` | Retrieves selected Canadian financial time series. |
| `eurostat` | Looks up recent harmonized inflation figures for one covered country. |
| `france-geo` | Finds French communes and administrative details. |
| `germany-nina` | Retrieves German civil warnings. |
| `singapore-weather` | Finds Singapore forecasts. |
| `itunes-music` | Searches song metadata and Apple Music links. |
| `listenbrainz` | Retrieves public music listening statistics. |
| `internet-archive` | Searches archived media. |
| `openverse-audio` | Finds openly licensed audio metadata. |
| `peertube-search` | Finds videos across PeerTube servers. |
| `gbif` | Looks up species and taxonomy records. |
| `open-library` | Searches books and editions. |
| `wikidata` | Finds entity IDs and descriptions. |
| `wikimedia-commons` | Finds videos with supported license metadata. |
| `tvmaze` | Searches television series. |
| `open-food-facts` | Looks up product nutrition by barcode. |

| `canada-city-toronto` | Toronto Open Data; public API records. |
| `ckan-canada-ontario` | Ontario Open Data; public API records. |
| `ckan-ireland` | Ireland Open Data; public API records. |
| `ckan-us-california` | California Open Data; public API records. |
| `canada-city-montreal` | Montreal Open Data; public API records. |
| `ckan-australia-wa` | Western Australia Data Catalogue; public API records. |
| `ckan-israel` | Israel Open Data; public API records. |
| `ckan-uruguay` | Uruguay Open Data; public API records. |
| `ckan-canada-quebec` | Quebec Open Data; public API records. |
| `ckan-switzerland` | Switzerland Open Data; public API records. |
| `ckan-canada-bc` | British Columbia Data Catalogue; public API records. |
| `ckan-japan` | Japan Open Data; public API records. |
| `netherlands-data` | Netherlands Open Data; public API records. |
| `de-munich` | Munich Open Data; public API records. |
| `italy-data` | Italy Open Data; public API records. |
| `de-stuttgart` | Stuttgart Open Data; public API records. |
| `socrata-ny-state` | New York State Open Data; dataset metadata. |
| `socrata-chicago` | Chicago Open Data; dataset metadata. |
| `socrata-washington` | Washington State Open Data; dataset metadata. |
| `socrata-texas` | Texas Open Data; dataset metadata. |
| `socrata-austin` | Austin Open Data; dataset metadata. |
| `us-nyc` | New York City Open Data; dataset metadata. |
| `socrata-colombia` | Colombia Open Data; dataset metadata. |
| `socrata-calgary` | Calgary Open Data; dataset metadata. |
| `cdc-catalog` | CDC Data Catalog; dataset metadata. |
| `socrata-edmonton` | Edmonton Open Data; dataset metadata. |
| `canada-city-vancouver` | Vancouver Open Data; dataset metadata. |
| `australia-melbourne` | Melbourne Open Data; dataset metadata. |
| `ods-paris` | Paris Open Data; dataset metadata. |
| `ods-bahrain` | Bahrain Open Data; dataset metadata. |
| `ods-qatar` | Qatar Open Data; dataset metadata. |
| `ods-brussels` | Brussels Open Data; dataset metadata. |
| `cleveland-art` | Cleveland Museum of Art; museum object metadata. |
| `docker-hub` | Docker Hub; container repository metadata. |
| `dailymed` | DailyMed; US drug label index; not advice. |
| `uk-ons` | UK Office for National Statistics; statistical publication metadata. |
| `france-data` | France Open Data; dataset metadata. |
| `canada-geonames` | Canadian Geographical Names Database; official geographical name metadata. |
| `vam` | Victoria and Albert Museum; museum object metadata. |
| `nuget` | NuGet; package metadata. |
| `fr-education` | France Education Open Data; dataset metadata. |
| `udata-luxembourg` | Luxembourg Open Data; dataset metadata. |
| `uk-transport-london` | Transport for London; transport stop metadata; not a live departure. |
| `osf` | Open Science Framework; research project metadata; peer review not established. |
| `public-transport-switzerland` | Swiss Public Transport Locations; station metadata; not a live departure. |
| `hackernews` | Hacker News Search; community post, not verified reporting. |
| `fr-address` | France National Address Base; address index metadata. |
| `europe-pmc` | Europe PMC; public API records. |
| `fr-sirene` | French Public Company Directory; company registry metadata. |
| `uk-floods` | UK Environment Agency Flood Monitoring; public API records. |
| `swapi` | Star Wars API; fictional character metadata. |
| `nvd` | NIST National Vulnerability Database; vulnerability identifier metadata. |
| `unicef-sdmx` | UNICEF Dataflow Catalog; dataflow definition; not observations. |
| `fossilworks` | Paleobiology Database; fossil taxon index; occurrence count. |
| `socrata-sf` | San Francisco Open Data; dataset metadata. |
| `socrata-act` | Australian Capital Territory Open Data; dataset metadata. |
| `ods-eindhoven` | Eindhoven Open Data; dataset metadata. |
| `open-bikeshare` | CityBikes Network Directory; bike sharing network directory; not bike availability. |
| `canada-weather` | Environment and Climate Change Canada GeoMet Catalog; weather dataset metadata; not current weather. |
| `un-sdg` | United Nations SDG Indicator Catalog; SDG indicator definition; not observations. |
| `open-travel-rail` | iRail Belgian Rail Station Index; rail station index; not live departures. |
| `chembl` | ChEMBL; bioactivity database compound metadata; not medical advice. |
| `global-holiday` | Nager.Date Public Holidays; public holiday calendar; regional holidays labeled. |
| `go-proxy` | Go Module Proxy; Go module release metadata. |
| `zippopotam` | Zippopotam Postcode Directory; postal place lookup. |
| `sg-datasets` | Singapore Government Dataset Directory; first page of dataset metadata; not exhaustive. |
| `fr-public-service` | France Public Service Directory; public administration directory record. |
| `met-norway` | MET Norway Weather Forecast; public API records. |
| `openf1` | OpenF1 Historical Sessions; historical Formula 1 session. |
| `openaire` | OpenAIRE Research Graph; publication metadata; peer review not established. |
| `nz-gazetteer` | LINZ Data Service; geospatial layer metadata. |
| `open-notify` | Where the ISS at; ISS public orbital position. |

## Verification

Run `npm run test:integrations` for offline checks and `npm run eval:integrations` for provider selection. Run `npm run test:mcp:live` for read-only public samples through the local search handler. To repeat selected probes, use `npm run test:mcp:live -- context7_docs mospi`. A live pass confirms a usable response for the sample at that time. Geographic coverage, supported fields and provider availability vary.

See [operations](docs/integrations/operations.md) for regional limits and [the full inventory](docs/integrations/provider-inventory.md) for disabled candidates.

For country coverage, rollout targets and validation evidence see [Regional integration rollout](docs/integrations/regional-rollout.md). Admin diagnostics calculates country coverage from the enabled registry. Worldwide access does not imply local data availability.

See [batch two validation](docs/integrations/regional-rollout-batch-two.md) for additional live API checks and state-only coverage.

[Consolidated rollout validation](docs/integrations/consolidated-rollout.md).
