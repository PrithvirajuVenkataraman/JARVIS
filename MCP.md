# MCP catalog

JARVIS is a stateless MCP server (Streamable HTTP) at `POST /api/mcp`: `initialize` negotiates the protocol version, then `notifications/initialized`, `ping`, `tools/list` and `tools/call` expose 11 tools. The same messages are also accepted on the legacy `POST /api/search` multiplex, but `/api/mcp` is the fast path (it does not load the research engine for handshake/list/non-web tools). Nine remote MCP servers provide read-only data. The public APIs below are separate sources reached through `integration_lookup`.

Authentication: MCP is a developer surface on an otherwise public app. When `JARVIS_MCP_TOKEN` is set on the server, MCP requests must present it (`x-jarvis-mcp-token` header or `Authorization: Bearer <token>`; the legacy `x-jarvis-access-token` header is also accepted). With it unset, MCP is open to everyone and rate-limited: anonymous `web_search`/`web_fetch` calls (including the equivalent `task: "web_fetch"` shape) get a stricter per-IP limit (10/minute) than the app's own search route, while authenticated MCP keeps the normal limit. Rate limits are best-effort per serverless instance (in-memory buckets; N instances admit up to N times a limit in aggregate and cold starts reset them) — that is the free-tier trade-off for a public, tokenless app; a hard global limit needs platform WAF rules or a shared store. The JARVIS app and public search never need a token; `JARVIS_ACCESS_TOKEN` is deprecated and ignored.

## Current inventory (31 December 2026)

The enabled inventory on the merged registry is **151 external providers: 142 public APIs and 9 remote MCP servers**. The registry itself has 161 entries: 149 enabled external providers (142 APIs and 7 MCP servers), one enabled local music utility, and 11 disabled candidates. Context7 and DeepWiki are legacy remote MCP servers outside the registry and count once each. The 11 advertised MCP tools are callable operations, not additional external providers. The baseline live-source profiles and feeds are separate and are not added to this total. These counts describe the repository configuration, not current production availability.

The catalog below records the supported read-only operation, example intent, scope and adapter limitations. All calls use bounded responses, provider quotas, publisher attribution and reviewed licensing. A global label does not guarantee coverage of every country. Examples are illustrative, not new live probes. See the [provider inventory](docs/integrations/provider-inventory.md) for official references, scopes and activation status.

## Remote MCP servers

| MCP | Tool or provider ID | Purpose | Example use | Data coverage and limits |
| --- | --- | --- | --- | --- |
| Context7 | `context7_docs` | Resolves library IDs and retrieves documentation and code examples. | React hooks documentation | Public libraries covered by Context7; not private code or installation. |
| DeepWiki | `deepwiki_ask` | Answers questions about public repositories and reads wiki contents or structure. | Explain the architecture of a public repository | Public GitHub repositories only; indexed wiki may lag the source. |
| Microsoft Learn | `microsoft-learn` | Searches official Microsoft documentation. | Azure Functions deployment guidance | Microsoft, Azure and .NET public docs; no tenant or resource access. |
| AWS Knowledge | `aws-knowledge` | Searches AWS service guides and API references. | S3 lifecycle documentation | Public AWS docs; up to three search results; no account access or Cloud actions. |
| Cloudflare Documentation | `cloudflare-docs` | Searches Cloudflare developer documentation. | Workers routing guide | Public product docs; no access to zones or deployments. |
| OpenAI Developer Documentation | `openai-docs` | Searches API and SDK developer guides. | Responses API streaming documentation | Public developer documentation; up to three results; no inference, account or billing actions. |
| Astro Official Documentation | `astro-docs-mcp` | Searches Astro framework features and examples. | Astro content collections | Public framework docs; not project execution. |
| Hugging Face Hub | `huggingface-mcp` | Searches public models, datasets, Spaces and papers or retrieves repository details. | Find public model cards or dataset metadata | Public Hub metadata; read-only, no downloads, gated content or inference. |
| MoSPI eSankhyiki | `mospi` | Retrieves selected Indian CPI, IIP and Tamil Nadu CPI/GSDP observations. | Tamil Nadu CPI for a specified month and year | India and Tamil Nadu only; specified indicators, supported base series and periods; not all government statistics. |

## Tools exposed by JARVIS

| Tool | Purpose | Example use | Limits |
| --- | --- | --- | --- |
| `web_search` | Searches the public web and returns filtered results. | Find official product documentation | Public results; relevance and availability vary. |
| `web_fetch` | Extracts readable text from a public page. | Read a linked guide | Public supported URLs only; content limits and fetch restrictions apply. |
| `datetime_context` | Gets time and date by place, IANA zone or UTC offset. | Current time in Tokyo | Place or zone must resolve; not calendar scheduling. |
| `context7_docs` | Queries Context7 by library and topic. | React hook examples | Public indexed library documentation. |
| `deepwiki_ask` | Reads a public repository wiki or asks a code question. | Explain a public repo | Public indexed repositories only. |
| `dictionary_lookup` | Retrieves English definitions, examples and available origins. | Meaning of a word | Available dictionary entries; not guaranteed etymology. |
| `currency_fx` | Converts amounts with current or historical exchange rates. | USD to INR | Published rates when available, not live trading or bank quotes. |
| `package_registry_lookup` | Looks up npm or PyPI package releases and metadata. | Latest npm package version | Public package metadata, not dependency installation. |
| `science_literature_lookup` | Searches Crossref, PubMed and Wikipedia by topic or identifier. | Find studies about climate | Metadata and source references; peer review and completeness vary. |
| `integration_lookup` | Routes a query to an enabled provider or explicit provider ID. | Find a Canada open-data dataset | One selected operation; provider scope, authorization and limits apply. |
| `music_theory` | Computes pitches, scales, chords, rhythms and Carnatic theory locally. | Explain a major scale | Deterministic local calculations, not recording transcription or external music retrieval. |

## Public APIs available through integration_lookup

| Provider ID | Purpose | Example use | Data scope | Limits |
| --- | --- | --- | --- | --- |
| `datacite` | Finds research datasets and DOI metadata. | Climate dataset DOI | Global; source coverage varies | DOI metadata, not dataset values or file access |
| `openalex` | Searches scholarly publications and citation metadata. | Papers about climate adaptation | Global; source coverage varies | Searches up to four works; citation totals depend on coverage |
| `doaj` | Finds open access journal articles. | Open-access articles about renewable energy | Global; source coverage varies | Article metadata, not full text or independent quality assessment |
| `zenodo` | Searches open research, software and datasets. | Open climate datasets | Global; source coverage varies | Record metadata; individual files have separate access and reuse terms |
| `opencitations` | Counts indexed citations for a DOI. | Citation count for a supplied DOI | Global; source coverage varies | Requires DOI; indexed citations only |
| `clinical-trials` | Finds registered clinical studies. | Registered studies on asthma | Global; source coverage varies | Registration and status metadata, not efficacy or treatment advice |
| `rxnorm` | Looks up standardized drug names and identifiers. | Standard identifier for acetaminophen | Global; source coverage varies | Drug terminology, not prescribing advice |
| `pubchem` | Finds compound properties by name. | Molecular formula of caffeine | Global; source coverage varies | Name-based compound properties, not safety assessment |
| `uniprot` | Retrieves protein annotations. | Protein annotations for hemoglobin | Global; source coverage varies | Up to four records; annotation quality varies |
| `rcsb-pdb` | Looks up macromolecular structure records. | Structure record 1CRN | Global; source coverage varies | Requires four-character PDB ID; metadata not structural analysis |
| `ebi-ols` | Searches biomedical ontology terms. | Ontology term for asthma | Global; source coverage varies | Term search, not diagnosis |
| `osv-dev` | Checks published package security advisories. | npm package advisory lookup | Global; source coverage varies | Supported package ecosystems; no installed-version scan or proof of safety |
| `github-repos` | Searches public GitHub repositories. | Public Python visualization repositories | Global; source coverage varies | Public search metadata, sorted by stars; no private repository access |
| `stackexchange` | Finds relevant programming discussions. | Python pandas indexing question | Global; source coverage varies | Stack Overflow only; community answers are not authoritative |
| `crates-io` | Looks up Rust package metadata. | Rust serde package | Global; source coverage varies | Package metadata; no installation or license clearance |
| `usgs-earthquakes` | Retrieves recent earthquake reports. | Recent earthquakes in the last 7 days | Global; source coverage varies | Up to five recent events; 1–30 days; named-place filters fall back to official search |
| `nasa-media` | Finds NASA images and videos. | NASA images of Saturn | Global; source coverage varies | Media metadata; credit and item rights apply |
| `spaceflight-news` | Searches spaceflight reporting. | News about lunar missions | Global; source coverage varies | Indexed reports, not primary mission confirmation |
| `launch-library` | Looks up upcoming space launches. | Upcoming rocket launches | Global; source coverage varies | Four upcoming records; schedule changes and anonymous quotas apply |
| `sunrise-sunset` | Calculates solar times for supported cities or permitted coordinates. | Sunrise in a supported city | Global; source coverage varies | Supported city or authorized coordinates; calculated times |
| `world-bank` | Retrieves selected country indicators for up to four countries. | GDP comparison for India and Canada | Global; source coverage varies | Selected indicators, up to four countries; observation dates may differ |
| `imf-datamapper` | Looks up IMF growth and inflation estimates for supported economies. | IMF growth forecast for India | Global; source coverage varies | Growth or inflation for up to three supported countries and four years; estimates are not actuals |
| `india-post` | Finds Indian post offices by PIN or name. | Indian post office for PIN 600001 | IN; IN-TN specific data | Six-digit PIN or first word of office name; directory only |
| `razorpay-ifsc` | Looks up Indian bank branch details by IFSC. | Bank branch for a supplied IFSC | IN; IN-TN specific data | Requires 11-character IFSC; no account or transaction access |
| `india-mfapi` | Searches Indian mutual fund schemes and fetches latest AMFI NAV via MFAPI. | Mutual fund NAV for a scheme code | IN | AMFI-derived mirror; latest available NAV, not trading or advice |
| `india-isro` | Lists ISRO spacecraft and launch vehicles. | ISRO launch vehicle catalog | IN | Community mirror, not an official live mission schedule |
| `open-meteo-aqi` | Retrieves live global air quality (US AQI, PM2.5, PM10) via Open-Meteo. | AQI in a supported city | Global; source coverage varies | Current modeled readings; authorized coordinates or supported city; free non-commercial terms |
| `tamil-wikisource` | Finds Tamil source texts. | Tamil classical text search | Global; IN-TN language relevance | Tamil corpus search snippets; edition and reuse terms vary |
| `tamil-wikipedia` | Searches Tamil encyclopedia entries. | Tamil encyclopedia entry about temples | Global; IN-TN language relevance | Community article search, not independent verification |
| `tamil-wiktionary` | Looks up Tamil dictionary entries. | Tamil word meaning | Global; IN-TN language relevance | Community dictionary search; not a pronunciation service |
| `us-nws` | Retrieves active US alerts for a state abbreviation. | Active weather alerts for CA | US | Requires US state abbreviation; alerts only, not forecast |
| `us-treasury` | Looks up US public debt records. | Latest US public debt record | US | Three latest debt records; not all Treasury series |
| `usaspending` | Retrieves US federal agency budgetary resources and outlays from USAspending. | Federal agency outlays | US | Configured agency budget and outlay data; not transaction-level search |
| `us-nhtsa-recalls` | Looks up official US DOT / NHTSA vehicle safety recalls by year, make, and model. | Recalls for 2020 Toyota Corolla | US | Requires year, make and model; not VIN-specific |
| `us-bls` | Retrieves US Bureau of Labor Statistics CPI, unemployment, and nonfarm payroll series. | US unemployment series | US | Selected CPI, payroll or unemployment series or explicit ID; revisions possible |
| `us-epa-water` | Looks up US EPA Safe Drinking Water public water systems by state. | Public water systems in CA | US | First bounded state records; not household water quality measurements |
| `uk-gov-search` | Searches official UK government guidance. | UK passport guidance | GB | Searches guidance metadata; not an application or legal decision |
| `uk-postcodes` | Resolves UK postcode geography. | Geography for SW1A 1AA | GB | Requires full UK postcode; not a resident or street address |
| `rubygems` | Searches the Ruby package catalog. | Ruby rails gem | Global; source coverage varies | Package search; licenses and version compatibility vary |
| `packagist` | Searches public PHP Composer package metadata. | PHP Symfony package | Global; source coverage varies | Package search; no dependency installation |
| `open-vsx` | Searches Open VSX extension metadata. | VS Code Python extension | Global; source coverage varies | Registry search; no extension installation |
| `gitlab-public` | Searches public GitLab projects. | Public GitLab climate projects | Global; source coverage varies | Public project metadata, not private repositories or code analysis |
| `hal` | Searches HAL scholarly repository metadata. | HAL papers about transport | Global; source coverage varies | Repository metadata; peer-review status varies |
| `inaturalist` | Searches taxonomy records, not occurrence data. | Taxonomy for oak | Global; source coverage varies | Taxonomy records only, not species occurrences |
| `uk-parliament-bills` | Searches UK parliamentary bills, not enacted-law status. | UK housing bills | GB | Bill metadata; not enacted-law status |
| `uk-food-hygiene` | Finds UK food hygiene inspections, not menu reviews. | Food inspection for a named business | GB | Inspection records, not menu reviews or real-time conditions |
| `au-qld-opendata` | Searches Queensland Government Open Data dataset titles and metadata. | Queensland Government Open Data: transport dataset search | AU-QLD only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `au-nsw-opendata` | Searches New South Wales Government Open Data dataset titles and metadata. | New South Wales Government Open Data: transport dataset search | AU-NSW only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `au-vic-opendata` | Searches DataVic dataset titles and metadata. | DataVic: transport dataset search | AU-VIC only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `uk-open-data` | Searches UK National Data Library dataset titles and metadata. | UK National Data Library: transport dataset search | GB | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `germany-govdata` | Searches Germany GovData dataset titles and metadata. | Germany GovData: transport dataset search | DE | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `us-data-gov` | Searches US Data.gov Catalog dataset titles and metadata. | US Data.gov Catalog: transport dataset search | US | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `nz-geonet` | Lists recent national earthquake observations from GeoNet. | Recent New Zealand earthquakes | NZ | Nationwide recent feed, MMI threshold 3; no city or historical filter |
| `canada-opendata` | Searches Open Government Canada Catalog dataset titles and metadata. | Open Government Canada Catalog: transport dataset search | CA | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `bank-of-canada` | Retrieves selected Canadian financial time series. | Canada policy interest rate | CA | Selected recent policy, USD/CAD or EUR/CAD series only |
| `eurostat` | Looks up recent harmonized inflation figures for one covered country. | Germany harmonized inflation | DE, FR, IT, ES, NL, BE, AT, PL, SE, FI, IE, PT, GR | One supported country and four recent periods; all-items HICP |
| `france-geo` | Finds French communes and administrative details. | French commune Lyon | FR | Commune names, codes, population and department; no address routing |
| `germany-nina` | Retrieves German civil warnings. | German civil warnings | DE | Current warning feed; no guarantee of complete local coverage |
| `singapore-weather` | Finds Singapore forecasts. | Singapore two-hour forecast | SG | Short-term area forecast; not a long-range forecast |
| `itunes-music` | Searches song metadata and Apple Music links. | Song metadata for a named artist | Global; source coverage varies | Catalog metadata and links only; no audio playback |
| `listenbrainz` | Retrieves public music listening statistics. | Weekly popular artists | Global; source coverage varies | Sitewide weekly statistics, not worldwide sales or individual histories |
| `internet-archive` | Searches archived media. | Archived historical documentary | Global; source coverage varies | Search metadata; check item rights and access |
| `openverse-audio` | Finds openly licensed audio metadata. | Openly licensed audio metadata | Global; source coverage varies | Index only; verify creator, license and permitted reuse |
| `peertube-search` | Finds videos across PeerTube servers. | Public astronomy lecture videos | Global; source coverage varies | Federated index; availability and item rights vary |
| `gbif` | Looks up species and taxonomy records. | Scientific name of a species | Global; source coverage varies | Taxonomy only, not occurrence observations |
| `open-library` | Searches books and editions. | Editions of a named novel | Global; source coverage varies | Bibliographic metadata, not full book access |
| `wikidata` | Finds entity IDs and descriptions. | Entity ID of a named landmark | Global; source coverage varies | Entity labels and descriptions; not full statement verification |
| `wikimedia-commons` | Finds videos with supported license metadata. | Openly licensed nature video | Global; source coverage varies | Video search with supported license metadata; other searches return file metadata |
| `tvmaze` | Searches television series. | TV series by title | Global; source coverage varies | Show search metadata; not streaming access |
| `open-food-facts` | Looks up product nutrition by barcode. | Nutrition for a supplied barcode | Global; source coverage varies | Requires barcode; contributor labels may be incomplete; not diet advice |
| `canada-city-toronto` | Searches Toronto Open Data dataset titles and metadata. | Toronto Open Data: transport dataset search | CA-ON-TOR only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `ckan-canada-ontario` | Searches Ontario Open Data dataset titles and metadata. | Ontario Open Data: transport dataset search | CA-ON only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `ckan-ireland` | Searches Ireland Open Data dataset titles and metadata. | Ireland Open Data: transport dataset search | IE | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `ckan-us-california` | Searches California Open Data dataset titles and metadata. | California Open Data: transport dataset search | US-CA only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `canada-city-montreal` | Searches Montreal Open Data dataset titles and metadata. | Montreal Open Data: transport dataset search | CA-QC-MTL only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `ckan-australia-wa` | Searches Western Australia Data Catalogue dataset titles and metadata. | Western Australia Data Catalogue: transport dataset search | AU-WA only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `ckan-israel` | Searches Israel Open Data dataset titles and metadata. | Israel Open Data: transport dataset search | IL | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `ckan-uruguay` | Searches Uruguay Open Data dataset titles and metadata. | Uruguay Open Data: transport dataset search | UY | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `ckan-canada-quebec` | Searches Quebec Open Data dataset titles and metadata. | Quebec Open Data: transport dataset search | CA-QC only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `ckan-switzerland` | Searches Switzerland Open Data dataset titles and metadata. | Switzerland Open Data: transport dataset search | CH | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `ckan-canada-bc` | Searches British Columbia Data Catalogue dataset titles and metadata. | British Columbia Data Catalogue: transport dataset search | CA-BC only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `ckan-japan` | Searches Japan Open Data dataset titles and metadata. | Japan Open Data: transport dataset search | JP | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `netherlands-data` | Searches Netherlands Open Data dataset titles and metadata. | Netherlands Open Data: transport dataset search | NL | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `de-munich` | Searches Munich Open Data dataset titles and metadata. | Munich Open Data: transport dataset search | DE-BY-MUC only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `italy-data` | Searches Italy Open Data dataset titles and metadata. | Italy Open Data: transport dataset search | IT | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `de-stuttgart` | Searches Stuttgart Open Data dataset titles and metadata. | Stuttgart Open Data: transport dataset search | DE-BW-STR only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `socrata-ny-state` | Searches New York State Open Data dataset titles and metadata. | New York State Open Data: transport dataset search | US-NY only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `socrata-chicago` | Searches Chicago Open Data dataset titles and metadata. | Chicago Open Data: transport dataset search | US-IL-CHI only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `socrata-washington` | Searches Washington State Open Data dataset titles and metadata. | Washington State Open Data: transport dataset search | US-WA only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `socrata-texas` | Searches Texas Open Data dataset titles and metadata. | Texas Open Data: transport dataset search | US-TX only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `socrata-austin` | Searches Austin Open Data dataset titles and metadata. | Austin Open Data: transport dataset search | US-TX-AUS only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `us-nyc` | Searches New York City Open Data dataset titles and metadata. | New York City Open Data: transport dataset search | US-NY-NYC only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `socrata-colombia` | Searches Colombia Open Data dataset titles and metadata. | Colombia Open Data: transport dataset search | CO | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `socrata-calgary` | Searches Calgary Open Data dataset titles and metadata. | Calgary Open Data: transport dataset search | CA-AB-CAL only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `cdc-catalog` | Searches CDC Data Catalog dataset titles and metadata. | CDC Data Catalog: public health dataset search | US | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `socrata-edmonton` | Searches Edmonton Open Data dataset titles and metadata. | Edmonton Open Data: transport dataset search | CA-AB-EDM only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `canada-city-vancouver` | Searches Vancouver Open Data dataset titles and metadata. | Vancouver Open Data: transport dataset search | CA-BC-VAN only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `australia-melbourne` | Searches Melbourne Open Data dataset titles and metadata. | Melbourne Open Data: transport dataset search | AU-VIC-MEL only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `ods-paris` | Searches Paris Open Data dataset titles and metadata. | Paris Open Data: transport dataset search | FR-IDF-PAR only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `ods-bahrain` | Searches Bahrain Open Data dataset titles and metadata. | Bahrain Open Data: transport dataset search | BH | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `ods-qatar` | Searches Qatar Open Data dataset titles and metadata. | Qatar Open Data: transport dataset search | QA | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `ods-brussels` | Searches Brussels Open Data dataset titles and metadata. | Brussels Open Data: transport dataset search | BE-BRU only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `cleveland-art` | Cleveland Museum of Art; museum object metadata. | Landscape paintings | Global; source coverage varies | Collection object metadata; item rights vary |
| `docker-hub` | Docker Hub; container repository metadata. | Public nginx container repository | Global; source coverage varies | Catalog metadata, not container inspection or execution |
| `dailymed` | DailyMed; US drug label index; not advice. | Drug label index for aspirin | US | US label index; not individualized advice or full label interpretation |
| `uk-ons` | UK Office for National Statistics; statistical publication metadata. | UK population publications | GB | Statistical publication metadata, not underlying time series |
| `france-data` | Searches France Open Data dataset titles and metadata. | France Open Data: transport dataset search | FR | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `canada-geonames` | Canadian Geographical Names Database; official geographical name metadata. | Official place name Toronto | CA | Name metadata; not navigation or address lookup |
| `vam` | Victoria and Albert Museum; museum object metadata. | Museum ceramics collection | Global; source coverage varies | Object metadata; image rights vary |
| `nuget` | NuGet; package metadata. | .NET JSON package | Global; source coverage varies | Package metadata, not installation or compatibility testing |
| `fr-education` | Searches France Education Open Data dataset titles and metadata. | France Education Open Data: secondary education dataset search | FR | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `udata-luxembourg` | Searches Luxembourg Open Data dataset titles and metadata. | Luxembourg Open Data: transport dataset search | LU | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `uk-transport-london` | Transport for London; transport stop metadata; not a live departure. | Waterloo transport stops | GB-LND only | Stop metadata, not live departures |
| `osf` | Open Science Framework; research project metadata; peer review not established. | Climate research projects | Global; source coverage varies | Public project metadata; peer review not established |
| `public-transport-switzerland` | Swiss Public Transport Locations; station metadata; not a live departure. | Zurich transport stations | CH | Station metadata, not live departures |
| `hackernews` | Hacker News Search; community post, not verified reporting. | Technology discussion search | Global; source coverage varies | Community posts; not verified news |
| `fr-address` | France National Address Base; address index metadata. | Public address index for Paris | FR | Address search metadata, not resident identity |
| `europe-pmc` | Europe PMC; public API records. | Biomedical papers about climate health | Global; source coverage varies | Search metadata; distinguish preprints from reviewed articles |
| `fr-sirene` | French Public Company Directory; company registry metadata. | French company directory search | FR | Public registry metadata; not financial due diligence |
| `uk-floods` | UK Environment Agency Flood Monitoring; public API records. | Active English flood warnings | GB-ENG only | Four records from feed; no arbitrary local filter |
| `swapi` | Star Wars API; fictional character metadata. | Star Wars character Luke | Global; source coverage varies | Fictional metadata, not real-world facts |
| `nvd` | NIST National Vulnerability Database; vulnerability identifier metadata. | Published OpenSSL vulnerability identifiers | Global; source coverage varies | Identifier metadata, not live scanning or proof of safety |
| `unicef-sdmx` | UNICEF Dataflow Catalog; dataflow definition; not observations. | UNICEF dataflow definitions | Global; source coverage varies | Catalog definitions only, not observations |
| `fossilworks` | Paleobiology Database; fossil taxon index; occurrence count. | Fossil taxon Trilobita | Global; source coverage varies | Taxon index and occurrence count, not individual occurrence records |
| `socrata-sf` | Searches San Francisco Open Data dataset titles and metadata. | San Francisco Open Data: transport dataset search | US-CA-SF only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `socrata-act` | Searches Australian Capital Territory Open Data dataset titles and metadata. | Australian Capital Territory Open Data: transport dataset search | AU-ACT only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `ods-eindhoven` | Searches Eindhoven Open Data dataset titles and metadata. | Eindhoven Open Data: transport dataset search | NL-NB-EIN only | Bounded catalog metadata only; not dataset contents, live observations or complete coverage |
| `open-bikeshare` | CityBikes Network Directory; bike sharing network directory; not bike availability. | Bike-share network directory | Global; source coverage varies | Network metadata, not bike availability |
| `canada-weather` | Environment and Climate Change Canada GeoMet Catalog; weather dataset metadata; not current weather. | Canadian weather datasets | CA | GeoMet collection metadata, not current weather |
| `un-sdg` | United Nations SDG Indicator Catalog; SDG indicator definition; not observations. | UN sustainable development indicator definitions | Global; source coverage varies | Series catalog only, not observations |
| `open-travel-rail` | iRail Belgian Rail Station Index; rail station index; not live departures. | Belgian rail station index | BE | Station index, not live departures |
| `chembl` | ChEMBL; bioactivity database compound metadata; not medical advice. | Bioactivity metadata for caffeine | Global; source coverage varies | Compound metadata, not clinical advice |
| `global-holiday` | Nager.Date Public Holidays; public holiday calendar; regional holidays labeled. | US public holidays in 2026 | Global; source coverage varies | Explicit year and country; regional holidays labeled |
| `go-proxy` | Go Module Proxy; Go module release metadata. | Latest Go module release for a module path | Global; source coverage varies | Module release metadata, not installation |
| `zippopotam` | Zippopotam Postcode Directory; postal place lookup. | Postal place for US 90210 | Global; source coverage varies | Country and postal code; not street addresses |
| `sg-datasets` | Singapore Government Dataset Directory; first page of dataset metadata; not exhaustive. | Singapore government dataset discovery | SG | First page only; bounded local filtering, not exhaustive |
| `fr-public-service` | France Public Service Directory; public administration directory record. | Public administration offices in Paris | FR | Directory records, not service booking |
| `met-norway` | MET Norway Weather Forecast; public API records. | Forecast for supported city or coordinates | Global; source coverage varies | Coordinate-based forecast; no guarantee of hyperlocal accuracy |
| `openf1` | OpenF1 Historical Sessions; historical Formula 1 session. | Singapore 2025 Formula 1 sessions | Global; source coverage varies | Explicit year; historical session data only, not live timing |
| `openaire` | OpenAIRE Research Graph; publication metadata; peer review not established. | Research publications about climate | Global; source coverage varies | Publication metadata; peer review not established |
| `nz-gazetteer` | LINZ Data Service; geospatial layer metadata. | New Zealand place-name datasets | NZ | Geospatial layer metadata; not direct place or coordinate search |
| `open-notify` | Where the ISS at; ISS public orbital position. | Current ISS orbital position | Global; source coverage varies | Point observation only; no trajectory forecast |

## Verification

Run `npm run test:integrations` for offline checks and `npm run eval:integrations` for provider selection. Run `npm run test:mcp:live` for read-only public samples through the local search handler. To repeat selected probes, use `npm run test:mcp:live -- context7_docs mospi`. A live pass confirms a usable response for the sample at that time. Geographic coverage, supported fields and provider availability vary.

See [operations](docs/integrations/operations.md) for regional limits and [the full inventory](docs/integrations/provider-inventory.md) for disabled candidates.

For country coverage, rollout targets and validation evidence see [Regional integration rollout](docs/integrations/regional-rollout.md). Admin diagnostics calculates country coverage from the enabled registry. Worldwide access does not imply local data availability.

See [batch two validation](docs/integrations/regional-rollout-batch-two.md) for additional live API checks and state-only coverage.

[Consolidated rollout validation](docs/integrations/consolidated-rollout.md).
