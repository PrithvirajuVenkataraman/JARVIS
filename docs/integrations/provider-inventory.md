# Runtime provider inventory

Current registry snapshot: 31 December 2026. The source of truth is [registry.js](../../app/integrations/registry.js), including its imported provider lists and [provider-verification.js](../../app/integrations/provider-verification.js). The registry has 149 enabled external providers (142 APIs and 7 MCP servers), 11 disabled external candidates and one enabled local utility. Two separate legacy MCP servers bring the total to 151 external providers. The [MCP catalog](../../MCP.md) gives a purpose, example query, scope and limits for each enabled external provider. A review status is not an uptime guarantee. [Historical runtime validation](expansion-validation.json) and [consolidated validation](consolidated-rollout.md) preserve operation evidence.

| Provider ID | Provider | Transport | Coverage | Status | Terms or limitation / reason disabled | Official reference |
| --- | --- | --- | --- | --- | --- | --- |
| `context7_docs` | Context7 | MCP (legacy) | Global public docs | Enabled | Public library docs; no private source access | [Reference](https://context7.com/) |
| `deepwiki_ask` | DeepWiki | MCP (legacy) | Global public repositories | Enabled | Public repo wiki coverage; no private source access | [Reference](https://docs.devin.ai/work-with-devin/deepwiki-mcp) |
| `rubygems` | RubyGems.org | API | Global; source coverage varies | Enabled | Public gem catalog metadata; package licenses vary. | [Reference](https://guides.rubygems.org/rubygems-org-api/) |
| `packagist` | Packagist | API | Global; source coverage varies | Enabled | Public package metadata; package licenses vary. | [Reference](https://packagist.org/apidoc) |
| `open-vsx` | Open VSX Registry | API | Global; source coverage varies | Enabled | Public extension metadata; extension licenses vary. | [Reference](https://github.com/eclipse-openvsx/openvsx/wiki/Registry-API) |
| `gitlab-public` | GitLab Public Projects | API | Global; source coverage varies | Enabled | Public project metadata; repository licenses vary. | [Reference](https://docs.gitlab.com/api/projects/) |
| `hal` | HAL Open Science | API | Global; source coverage varies | Enabled | Public bibliographic metadata; publication licenses vary. | [Reference](https://api.archives-ouvertes.fr/docs/search) |
| `inaturalist` | iNaturalist | API | Global; source coverage varies | Enabled | Public taxonomy metadata; observation and image licenses vary. | [Reference](https://api.inaturalist.org/v1/docs/) |
| `uk-parliament-bills` | UK Parliament Bills | API | GB | Enabled | Public parliamentary bill metadata; Open Parliament Licence. | [Reference](https://developer.parliament.uk/) |
| `uk-food-hygiene` | UK Food Standards Agency Hygiene Ratings | API | GB | Enabled | Public food hygiene inspection data; attribution required. | [Reference](https://api.ratings.food.gov.uk/help) |
| `au-qld-opendata` | Queensland Government Open Data | API | AU-QLD only | Enabled | Public catalog metadata; verify the license of each dataset before reuse. | [Reference](https://www.data.qld.gov.au/) |
| `au-nsw-opendata` | New South Wales Government Open Data | API | AU-NSW only | Enabled | Public catalog metadata; verify the license of each dataset before reuse. | [Reference](https://data.nsw.gov.au/) |
| `au-vic-opendata` | DataVic | API | AU-VIC only | Enabled | Public catalog metadata; verify the license of each dataset before reuse. | [Reference](https://discover.data.vic.gov.au/dataset/datavic-ckan-api-version-1-2-0) |
| `ckan-ireland` | Ireland Open Data | API | IE | Enabled | Public catalog metadata; dataset access and reuse licenses vary by record. | [Reference](https://data.gov.ie) |
| `ckan-switzerland` | Switzerland Open Data | API | CH | Enabled | Public catalog metadata; dataset access and reuse licenses vary by record. | [Reference](https://opendata.swiss) |
| `ckan-uruguay` | Uruguay Open Data | API | UY | Enabled | Public catalog metadata; dataset access and reuse licenses vary by record. | [Reference](https://catalogodatos.gub.uy) |
| `ckan-israel` | Israel Open Data | API | IL | Enabled | Public catalog metadata; dataset access and reuse licenses vary by record. | [Reference](https://data.gov.il) |
| `ckan-japan` | Japan Open Data | API | JP | Enabled | Public catalog metadata; dataset access and reuse licenses vary by record. | [Reference](https://www.data.go.jp) |
| `ckan-canada-ontario` | Ontario Open Data | API | CA-ON only | Enabled | Public catalog metadata; dataset access and reuse licenses vary by record. | [Reference](https://data.ontario.ca) |
| `ckan-canada-bc` | British Columbia Data Catalogue | API | CA-BC only | Enabled | Public catalog metadata; dataset access and reuse licenses vary by record. | [Reference](https://catalogue.data.gov.bc.ca) |
| `ckan-canada-quebec` | Quebec Open Data | API | CA-QC only | Enabled | Public catalog metadata; dataset access and reuse licenses vary by record. | [Reference](https://www.donneesquebec.ca) |
| `ckan-australia-wa` | Western Australia Data Catalogue | API | AU-WA only | Enabled | Public catalog metadata; dataset access and reuse licenses vary by record. | [Reference](https://catalogue.data.wa.gov.au) |
| `ckan-us-california` | California Open Data | API | US-CA only | Enabled | Public catalog metadata; dataset access and reuse licenses vary by record. | [Reference](https://data.ca.gov) |
| `canada-city-toronto` | Toronto Open Data | API | CA-ON-TOR only | Enabled | Public catalog metadata; dataset access and reuse licenses vary by record. | [Reference](https://ckan0.cf.opendata.inter.prod-toronto.ca) |
| `canada-city-montreal` | Montreal Open Data | API | CA-QC-MTL only | Enabled | Public catalog metadata; dataset access and reuse licenses vary by record. | [Reference](https://donnees.montreal.ca) |
| `de-munich` | Munich Open Data | API | DE-BY-MUC only | Enabled | Public catalog metadata; dataset access and reuse licenses vary by record. | [Reference](https://opendata.muenchen.de) |
| `de-stuttgart` | Stuttgart Open Data | API | DE-BW-STR only | Enabled | Public catalog metadata; dataset access and reuse licenses vary by record. | [Reference](https://opendata.stuttgart.de) |
| `italy-data` | Italy Open Data | API | IT | Enabled | Public catalog metadata; dataset access and reuse licenses vary by record. | [Reference](https://www.dati.gov.it) |
| `netherlands-data` | Netherlands Open Data | API | NL | Enabled | Public catalog metadata; dataset access and reuse licenses vary by record. | [Reference](https://data.overheid.nl) |
| `socrata-ny-state` | New York State Open Data | API | US-NY only | Enabled | dataset metadata | [Reference](https://data.ny.gov) |
| `socrata-texas` | Texas Open Data | API | US-TX only | Enabled | dataset metadata | [Reference](https://data.texas.gov) |
| `socrata-colorado` | Colorado Open Data | API | US-CO only | verified_disabled | Representative results were external link records rather than datasets. | [Reference](https://data.colorado.gov) |
| `socrata-washington` | Washington State Open Data | API | US-WA only | Enabled | dataset metadata | [Reference](https://data.wa.gov) |
| `socrata-chicago` | Chicago Open Data | API | US-IL-CHI only | Enabled | dataset metadata | [Reference](https://data.cityofchicago.org) |
| `socrata-austin` | Austin Open Data | API | US-TX-AUS only | Enabled | dataset metadata | [Reference](https://data.austintexas.gov) |
| `socrata-sf` | San Francisco Open Data | API | US-CA-SF only | Enabled | dataset metadata | [Reference](https://data.sfgov.org) |
| `us-nyc` | New York City Open Data | API | US-NY-NYC only | Enabled | dataset metadata | [Reference](https://data.cityofnewyork.us) |
| `socrata-act` | Australian Capital Territory Open Data | API | AU-ACT only | Enabled | dataset metadata | [Reference](https://data.act.gov.au) |
| `socrata-calgary` | Calgary Open Data | API | CA-AB-CAL only | Enabled | dataset metadata | [Reference](https://data.calgary.ca) |
| `socrata-edmonton` | Edmonton Open Data | API | CA-AB-EDM only | Enabled | dataset metadata | [Reference](https://data.edmonton.ca) |
| `socrata-colombia` | Colombia Open Data | API | CO | Enabled | dataset metadata | [Reference](https://www.datos.gov.co) |
| `cdc-catalog` | CDC Data Catalog | API | US | Enabled | dataset metadata | [Reference](https://data.cdc.gov) |
| `ods-paris` | Paris Open Data | API | FR-IDF-PAR only | Enabled | dataset metadata | [Reference](https://opendata.paris.fr) |
| `ods-brussels` | Brussels Open Data | API | BE-BRU only | Enabled | dataset metadata | [Reference](https://opendata.brussels.be) |
| `ods-eindhoven` | Eindhoven Open Data | API | NL-NB-EIN only | Enabled | dataset metadata | [Reference](https://data.eindhoven.nl) |
| `ods-qatar` | Qatar Open Data | API | QA | Enabled | dataset metadata | [Reference](https://www.data.gov.qa) |
| `ods-bahrain` | Bahrain Open Data | API | BH | Enabled | dataset metadata | [Reference](https://www.data.gov.bh) |
| `canada-city-vancouver` | Vancouver Open Data | API | CA-BC-VAN only | Enabled | dataset metadata | [Reference](https://opendata.vancouver.ca) |
| `australia-melbourne` | Melbourne Open Data | API | AU-VIC-MEL only | Enabled | dataset metadata | [Reference](https://data.melbourne.vic.gov.au) |
| `fr-education` | France Education Open Data | API | FR | Enabled | dataset metadata | [Reference](https://data.education.gouv.fr) |
| `france-data` | France Open Data | API | FR | Enabled | dataset metadata | [Reference](https://www.data.gouv.fr) |
| `udata-luxembourg` | Luxembourg Open Data | API | LU | Enabled | dataset metadata | [Reference](https://data.public.lu) |
| `osf` | Open Science Framework | API | Global; source coverage varies | Enabled | research project metadata; peer review not established | [Reference](https://developer.osf.io/) |
| `nuget` | NuGet | API | Global; source coverage varies | Enabled | package metadata | [Reference](https://learn.microsoft.com/en-us/nuget/api/search-query-service) |
| `docker-hub` | Docker Hub | API | Global; source coverage varies | Enabled | container repository metadata | [Reference](https://docs.docker.com/reference/api/hub/latest/) |
| `cleveland-art` | Cleveland Museum of Art | API | Global; source coverage varies | Enabled | museum object metadata | [Reference](https://openaccess-api.clevelandart.org/) |
| `vam` | Victoria and Albert Museum | API | Global; source coverage varies | Enabled | museum object metadata | [Reference](https://developers.vam.ac.uk/) |
| `dailymed` | DailyMed | API | US | Enabled | US drug label index; not advice | [Reference](https://dailymed.nlm.nih.gov/dailymed/app-support-web-services.cfm) |
| `uk-ons` | UK Office for National Statistics | API | GB | Enabled | statistical publication metadata | [Reference](https://developer.ons.gov.uk/) |
| `uk-transport-london` | Transport for London | API | GB-LND only | Enabled | transport stop metadata; not a live departure | [Reference](https://api.tfl.gov.uk/) |
| `canada-geonames` | Canadian Geographical Names Database | API | CA | Enabled | official geographical name metadata | [Reference](https://natural-resources.canada.ca/earth-sciences/geography/place-names) |
| `chembl` | ChEMBL | API | Global; source coverage varies | Enabled | bioactivity database compound metadata; not medical advice | [Reference](https://chembl.gitbook.io/chembl-interface-documentation/web-services/chembl-data-web-services) |
| `hackernews` | Hacker News Search | API | Global; source coverage varies | Enabled | community post, not verified reporting | [Reference](https://hn.algolia.com/api) |
| `fr-sirene` | French Public Company Directory | API | FR | Enabled | company registry metadata | [Reference](https://recherche-entreprises.api.gouv.fr/docs/) |
| `fr-address` | France National Address Base | API | FR | Enabled | address index metadata | [Reference](https://adresse.data.gouv.fr/api-doc/adresse) |
| `nvd` | NIST National Vulnerability Database | API | Global; source coverage varies | Enabled | vulnerability identifier metadata | [Reference](https://nvd.nist.gov/developers/vulnerabilities) |
| `fossilworks` | Paleobiology Database | API | Global; source coverage varies | Enabled | fossil taxon index; occurrence count | [Reference](https://paleobiodb.org/data1.2/) |
| `canada-weather` | Environment and Climate Change Canada GeoMet Catalog | API | CA | Enabled | weather dataset metadata; not current weather | [Reference](https://eccc-msc.github.io/open-data/msc-geomet/readme_en/) |
| `un-sdg` | United Nations SDG Indicator Catalog | API | Global; source coverage varies | Enabled | SDG indicator definition; not observations | [Reference](https://unstats.un.org/SDGAPI/swagger/) |
| `unicef-sdmx` | UNICEF Dataflow Catalog | API | Global; source coverage varies | Enabled | dataflow definition; not observations | [Reference](https://data.unicef.org/sdmx-api-documentation/) |
| `open-bikeshare` | CityBikes Network Directory | API | Global; source coverage varies | Enabled | bike sharing network directory; not bike availability | [Reference](https://api.citybik.es/v2/) |
| `open-travel-rail` | iRail Belgian Rail Station Index | API | BE | Enabled | rail station index; not live departures | [Reference](https://docs.irail.be/) |
| `swapi` | Star Wars API | API | Global; source coverage varies | Enabled | fictional character metadata | [Reference](https://swapi.dev/documentation) |
| `nz-gazetteer` | LINZ Data Service | API | NZ | Enabled | geospatial layer metadata | [Reference](https://data.linz.govt.nz/) |
| `sg-datasets` | Singapore Government Dataset Directory | API | SG | Enabled | first page of dataset metadata; not exhaustive | [Reference](https://guide.data.gov.sg/developer-guide/api-overview) |
| `fr-public-service` | France Public Service Directory | API | FR | Enabled | public administration directory record | [Reference](https://www.service-public.fr/P10003) |
| `go-proxy` | Go Module Proxy | API | Global; source coverage varies | Enabled | Go module release metadata | [Reference](https://go.dev/ref/mod#goproxy-protocol) |
| `open-notify` | Where the ISS at | API | Global; source coverage varies | Enabled | ISS public orbital position | [Reference](https://wheretheiss.at/w/developer) |
| `zippopotam` | Zippopotam Postcode Directory | API | Global; source coverage varies | Enabled | postal place lookup | [Reference](https://api.zippopotam.us/) |
| `global-holiday` | Nager.Date Public Holidays | API | Global; source coverage varies | Enabled | public holiday calendar; regional holidays labeled | [Reference](https://date.nager.at/Api) |
| `openf1` | OpenF1 Historical Sessions | API | Global; source coverage varies | Enabled | historical Formula 1 session | [Reference](https://openf1.org/) |
| `openaire` | OpenAIRE Research Graph | API | Global; source coverage varies | Enabled | publication metadata; peer review not established | [Reference](https://graph.openaire.eu/docs/apis/) |
| `public-transport-switzerland` | Swiss Public Transport Locations | API | CH | Enabled | station metadata; not a live departure | [Reference](https://transport.opendata.ch/docs.html) |
| `microsoft-learn` | Microsoft Learn | MCP | Global; source coverage varies | Enabled | Read-only public MCP tool execution. Attribute original publisher and source license. | [Reference](https://learn.microsoft.com/en-us/training/support/mcp) |
| `aws-knowledge` | AWS Knowledge | MCP | Global; source coverage varies | Enabled | Read-only public MCP tool execution. Attribute original publisher and source license. | [Reference](https://awslabs.github.io/mcp/servers/aws-knowledge-mcp-server) |
| `cloudflare-docs` | Cloudflare Documentation | MCP | Global; source coverage varies | Enabled | Read-only public MCP tool execution. Attribute original publisher and source license. | [Reference](https://github.com/cloudflare/mcp-server-cloudflare) |
| `openai-docs` | OpenAI Developer Documentation | MCP | Global; source coverage varies | Enabled | Read-only public MCP tool execution. Attribute original publisher and source license. | [Reference](https://developers.openai.com/learn/docs-mcp) |
| `svelte-mcp` | Svelte Official Documentation MCP | MCP | Global; source coverage varies | verified_disabled | The documentation call returned content without an attributable section URL. Existing Context7 and official documentation search remain available. | [Reference](https://svelte.dev/docs/mcp/overview) |
| `astro-docs-mcp` | Astro Official Documentation MCP | MCP | Global; source coverage varies | Enabled | Read-only public MCP tool execution. Attribute original publisher and source license. | [Reference](https://docs.astro.build/en/guides/build-with-ai/) |
| `huggingface-mcp` | Hugging Face Hub MCP | MCP | Global; source coverage varies | Enabled | Read-only public MCP tool execution. Attribute original publisher and source license. | [Reference](https://huggingface.co/docs/hub/mcp) |
| `mospi` | MoSPI eSankhyiki | MCP | IN; IN-TN specific data | Enabled | Category A CPI, IIP and national accounts observations may be reused with NSO/MoSPI source attribution. | [Reference](https://github.com/nso-india/esankhyiki-mcp) |
| `twelveswaras` | Twelveswaras Indian Classical Ragas MCP | MCP | Global; IN-TN language relevance | restricted_access | Provider limits its Commons to non-commercial use. The local Melakarta and tala calculator covers deterministic theory. | [Reference](https://twelveswaras.com/about/) |
| `datacite` | DataCite | API | Global; source coverage varies | Enabled | Metadata CC0; linked datasets retain individual licenses. | [Reference](https://support.datacite.org/docs/rest-api) |
| `openalex` | OpenAlex | API | Global; source coverage varies | Enabled | CC0 metadata; respects anonymous daily pool and 429 backoff. | [Reference](https://docs.openalex.org/) |
| `europe-pmc` | Europe PMC | API | Global; source coverage varies | Enabled | Open metadata with article-specific licenses; distinguish preprints (PPR) from peer-reviewed articles. | [Reference](https://europepmc.org/RestfulWebService) |
| `doaj` | Directory of Open Access Journals (DOAJ) | API | Global; source coverage varies | Enabled | CC BY-SA article metadata; distinguish open-access journals from repositories. | [Reference](https://doaj.org/api/v3/docs) |
| `zenodo` | Zenodo Open Science Repository | API | Global; source coverage varies | Enabled | Metadata CC0; files carry individual open licenses. | [Reference](https://developers.zenodo.org/) |
| `opencitations` | OpenCitations Index | API | Global; source coverage varies | Enabled | CC0 open citation counts. | [Reference](https://opencitations.net/index/api/v2) |
| `clinical-trials` | ClinicalTrials.gov | API | Global; source coverage varies | Enabled | Attribute ClinicalTrials.gov and submitters; trial registrations are not clinical efficacy guidance. | [Reference](https://clinicaltrials.gov/data-api/api) |
| `openfda` | openFDA Drug Labels | API | Global; source coverage varies | requires_free_api_key | The official authentication page requires callers to use an API key. No operator key was provisioned. | [Reference](https://open.fda.gov/apis/authentication/) |
| `rxnorm` | NLM RxNorm Drug Nomenclature | API | Global; source coverage varies | Enabled | US National Library of Medicine public drug terminology. | [Reference](https://lhncbc.nlm.nih.gov/RxNav/APIs/RxNormAPIs.html) |
| `pubchem` | NCBI PubChem Compounds | API | Global; source coverage varies | Enabled | NCBI public domain chemical property data. | [Reference](https://pubchem.ncbi.nlm.nih.gov/docs/pug-rest) |
| `uniprot` | UniProtKB Proteins | API | Global; source coverage varies | Enabled | CC BY 4.0 UniProt Consortium attribution required. | [Reference](https://www.uniprot.org/help/api) |
| `rcsb-pdb` | RCSB Protein Data Bank | API | Global; source coverage varies | Enabled | CC0 RCSB PDB metadata. | [Reference](https://data.rcsb.org/) |
| `ebi-ols` | EMBL-EBI Ontology Lookup Service | API | Global; source coverage varies | Enabled | EMBL-EBI CC0/open ontology service. | [Reference](https://www.ebi.ac.uk/ols4/swagger-ui/index.html) |
| `who-gho` | WHO Global Health Observatory | API | Global; source coverage varies | restricted_access | Dataset reuse terms vary and some are non-commercial. A single indicator search did not establish unrestricted reuse. | [Reference](https://www.who.int/data/gho/info/gho-odata-api) |
| `osv-dev` | OSV.dev Vulnerability Database | API | Global; source coverage varies | Enabled | CC BY 4.0 Open Source Vulnerabilities database. | [Reference](https://google.github.io/osv.dev/api/) |
| `deps-dev` | Open Source Insights (deps.dev) | API | Global; source coverage varies | incompatible | Unfiltered React package metadata exceeded the 512 KB cap. Existing npm and PyPI package lookup remain available. | [Reference](https://docs.deps.dev/api/v3/) |
| `github-repos` | GitHub Public Repositories API | API | Global; source coverage varies | Enabled | Public GitHub metadata; respect 10 req/min unauthenticated search cap. | [Reference](https://docs.github.com/en/rest/search/search) |
| `stackexchange` | Stack Overflow / Stack Exchange | API | Global; source coverage varies | Enabled | CC BY-SA 4.0 user-contributed developer Q&A. | [Reference](https://api.stackexchange.com/docs) |
| `crates-io` | Rust Crates.io Registry | API | Global; source coverage varies | Enabled | Rust Crate metadata; User-Agent required per crates.io policy. | [Reference](https://crates.io/data-access) |
| `usgs-earthquakes` | USGS Earthquake Hazards | API | Global; source coverage varies | Enabled | USGS-produced data is generally US public domain; retain third-party credits. | [Reference](https://earthquake.usgs.gov/fdsnws/event/1/) |
| `nasa-media` | NASA Image and Video Library | API | Global; source coverage varies | Enabled | NASA media guidelines apply; retain center/photographer credits. | [Reference](https://images.nasa.gov/docs/images.nasa.gov_api_docs.pdf) |
| `spaceflight-news` | Spaceflight News API | API | Global; source coverage varies | Enabled | Spaceflight News index with original publisher attribution. | [Reference](https://api.spaceflightnewsapi.net/v4/docs/) |
| `launch-library` | The Space Devs Launch Library 2 | API | Global; source coverage varies | Enabled | Launch Library 2 free tier (15 req/hr unauthenticated; cache 1h). | [Reference](https://thespacedevs.com/llapi) |
| `jpl-sbdb` | NASA JPL Small-Body Database | API | Global; source coverage varies | verified_disabled | NASA/JPL asks clients to submit one request at a time and restricts embedding in websites. Shared deployment eligibility needs separate review. | [Reference](https://ssd-api.jpl.nasa.gov/doc/index.php) |
| `met-norway` | MET Norway Weather Forecast | API | Global; source coverage varies | Enabled | NLOD / CC BY 4.0 Norwegian Meteorological Institute; identifying User-Agent supplied. | [Reference](https://api.met.no/weatherapi/locationforecast/2.0/documentation) |
| `sunrise-sunset` | Sunrise-Sunset Solar Ephemeris | API | Global; source coverage varies | Enabled | Free public astronomical times (attribute sunrise-sunset.org). | [Reference](https://sunrise-sunset.org/api) |
| `world-bank` | World Bank Indicators | API | Global; source coverage varies | Enabled | CC BY 4.0 with World Bank dataset terms and source attribution. | [Reference](https://datahelpdesk.worldbank.org/knowledgebase/articles/898581) |
| `imf-datamapper` | IMF World Economic Outlook (DataMapper) | API | Global; source coverage varies | Enabled | IMF DataMapper statistical projections with source attribution. | [Reference](https://www.imf.org/external/datamapper/api/help) |
| `india-post` | Postal PIN Code Directory of India | API | IN; IN-TN specific data | Enabled | Public Indian postal directory lookup for pincodes and post offices. | [Reference](https://www.postalpincode.in/Api-Details) |
| `razorpay-ifsc` | Razorpay IFSC Bank Branch Directory | API | IN; IN-TN specific data | Enabled | MIT-licensed open-source RBI NEFT/RTGS/IMPS bank branch directory. | [Reference](https://github.com/razorpay/ifsc) |
| `india-mfapi` | India Mutual Fund NAV Directory (MFAPI) | API | IN | Enabled | Free public AMFI-derived Indian mutual fund scheme directory; attribute MFAPI/AMFI. | [Reference](https://www.mfapi.in/) |
| `india-isro` | ISRO Spacecraft & Launchers Directory | API | IN | Enabled | Public community mirror of ISRO spacecraft and launch vehicle catalog; attribute ISRO. | [Reference](https://www.isro.gov.in/) |
| `open-meteo-aqi` | Open-Meteo Global Air Quality (AQI) | API | Global; source coverage varies | Enabled | Open-Meteo free public non-commercial air quality API (CC BY 4.0). | [Reference](https://open-meteo.com/en/docs/air-quality-api) |
| `tamil-wikisource` | Tamil Wikisource & Classical Literature | API | Global; IN-TN language relevance | Enabled | CC BY-SA 4.0 Wikimedia Foundation Tamil Wikisource public corpus. | [Reference](https://www.mediawiki.org/wiki/API:Search) |
| `tamil-wikipedia` | Tamil Wikipedia | API | Global; IN-TN language relevance | Enabled | CC BY-SA 4.0 Wikimedia Foundation Tamil Wikipedia. | [Reference](https://www.mediawiki.org/wiki/API:Search) |
| `tamil-wiktionary` | Tamil Wiktionary Dictionary | API | Global; IN-TN language relevance | Enabled | CC BY-SA 4.0 Wikimedia Foundation Tamil Wiktionary. | [Reference](https://www.mediawiki.org/wiki/API:Search) |
| `us-nws` | US National Weather Service Alerts | API | US | Enabled | US Federal public domain official weather alerts. | [Reference](https://www.weather.gov/documentation/services-web-api) |
| `us-federal-register` | US Federal Register Documents | API | US | duplicate | Federal Register retrieval already exists in the shared live search providers. | [Reference](https://www.federalregister.gov/developers/documentation/api/v1) |
| `us-treasury` | US Treasury Fiscal Data | API | US | Enabled | Official US Treasury public domain dataset. | [Reference](https://fiscaldata.treasury.gov/api-documentation/) |
| `usaspending` | USAspending Federal Agency Budgets | API | US | Enabled | Official US Government public domain USAspending API. | [Reference](https://api.usaspending.gov/) |
| `us-nhtsa-recalls` | US NHTSA Vehicle Safety Recalls | API | US | Enabled | Official US DOT / NHTSA public domain vehicle safety recalls API. | [Reference](https://www.nhtsa.gov/nhtsa-datasets-and-apis) |
| `us-bls` | US Bureau of Labor Statistics (Public v1) | API | US | Enabled | Official US Bureau of Labor Statistics public domain statistical series API. | [Reference](https://www.bls.gov/developers/) |
| `us-epa-water` | US EPA Safe Drinking Water Systems | API | US | Enabled | Official US EPA public domain Envirofacts data service API. | [Reference](https://www.epa.gov/enviro/envirofacts-data-service-api) |
| `sec-edgar` | US SEC EDGAR Filings Search | API | US | unavailable | The attempted anonymous filing search did not return schema-valid attributable records. | [Reference](https://www.sec.gov/search-filings/edgar-application-programming-interfaces) |
| `uk-gov-search` | GOV.UK Official Search API | API | GB | Enabled | Open Government Licence v3.0 (UK Crown Copyright). | [Reference](https://docs.publishing.service.gov.uk/repos/search-api.html) |
| `uk-postcodes` | UK Postcodes.io | API | GB | Enabled | Open Government Licence / MIT open UK postcode lookup. | [Reference](https://postcodes.io/docs) |
| `uk-floods` | UK Environment Agency Flood Monitoring | API | GB-ENG only | Enabled | Open Government Licence v3.0 real-time flood alerts. | [Reference](https://environment.data.gov.uk/flood-monitoring/doc/reference) |
| `canada-opendata` | Open Government Canada Catalog | API | CA | Enabled | Open Government Licence - Canada. | [Reference](https://open.canada.ca/en/access-our-application-programming-interface-api) |
| `uk-open-data` | UK National Data Library | API | GB | Enabled | Dataset metadata only; underlying data licence varies by record. | [Reference](https://guidance.data.gov.uk/get_data/api_documentation/) |
| `germany-govdata` | Germany GovData | API | DE | Enabled | Dataset metadata only; underlying data licence varies by record. | [Reference](https://www.govdata.de/sparql-assistent) |
| `us-data-gov` | US Data.gov Catalog | API | US | Enabled | Public dataset metadata only; underlying data licence varies by record. | [Reference](https://data.gov/user-guide/) |
| `bank-of-canada` | Bank of Canada Valet API | API | CA | Enabled | Bank of Canada open official market/FX series. | [Reference](https://www.bankofcanada.ca/valet/docs) |
| `eurostat` | Eurostat European Union Statistics | API | DE, FR, IT, ES, NL, BE, AT, PL, SE, FI, IE, PT, GR | Enabled | European Union open statistical data (CC BY 4.0). | [Reference](https://wikis.ec.europa.eu/display/EUROSTATHELP/API+Statistics+-+data+query) |
| `france-geo` | France API Geo Communes | API | FR | Enabled | Etalab Open License 2.0 French Government open data. | [Reference](https://geo.api.gouv.fr/decoupage-administratif) |
| `germany-nina` | Germany BBK NINA Civil Warnings | API | DE | Enabled | German Federal Office of Civil Protection (DL-DE-BY-2.0). | [Reference](https://nina.api.bund.dev/) |
| `nz-geonet` | New Zealand GeoNet | API | NZ | Enabled | GeoNet publicly available data; attribute Earth Sciences New Zealand and GeoNet. | [Reference](https://api.geonet.org.nz/) |
| `singapore-weather` | Singapore NEA Weather Forecast | API | SG | Enabled | Singapore Open Data Licence (Data.gov.sg / NEA). | [Reference](https://beta.data.gov.sg/collections/1456/view) |
| `itunes-music` | iTunes Music Search Catalog | API | Global; source coverage varies | Enabled | Public catalog titles, release metadata and Apple Music links. Promotional media is omitted. | [Reference](https://developer.apple.com/library/archive/documentation/AudioVideo/Conceptual/iTuneSearchAPI/) |
| `listenbrainz` | ListenBrainz Open Music Stats | API | Global; source coverage varies | Enabled | MetaBrainz CC0/open public statistics. | [Reference](https://listenbrainz.readthedocs.io/en/latest/users/api/) |
| `internet-archive` | Internet Archive Open Media Collection | API | Global; source coverage varies | Enabled | Archive items carry item-specific public domain or Creative Commons licenses. | [Reference](https://archive.org/help/json.php) |
| `openverse-audio` | Openverse Creative Commons Audio | API | Global; source coverage varies | Enabled | Creative Commons open audio index; preserve per-track CC license and creator attribution. | [Reference](https://api.openverse.org/v1/) |
| `peertube-search` | PeerTube SepiaSearch Video Discovery | API | Global; source coverage varies | Enabled | Open PeerTube search metadata; individual video creators/instances retain their licenses. | [Reference](https://docs.joinpeertube.org/api/search-index) |
| `gbif` | GBIF Species | API | Global; source coverage varies | Enabled | Taxonomic metadata lookup only; attribute GBIF and checklist datasets. | [Reference](https://techdocs.gbif.org/en/openapi/v1/species) |
| `open-library` | Open Library Books Catalog | API | Global; source coverage varies | Enabled | Internet Archive Open Library CC0 bibliographic metadata. | [Reference](https://openlibrary.org/developers/api) |
| `wikidata` | Wikidata Knowledge Graph | API | Global; source coverage varies | Enabled | CC0 1.0 Public Domain structured entity knowledge. | [Reference](https://www.wikidata.org/wiki/Wikidata:Data_access) |
| `wikimedia-commons` | Wikimedia Commons Media Archive | API | Global; source coverage varies | Enabled | CC BY-SA / Public Domain per file; preserve creator and license credits. | [Reference](https://commons.wikimedia.org/wiki/Commons:API) |
| `tvmaze` | TVmaze | API | Global; source coverage varies | Enabled | CC BY-SA. Attribute TVmaze with a link; returned records retain ShareAlike metadata. | [Reference](https://www.tvmaze.com/api) |
| `anilist` | AniList Anime & Manga Database | API | Global; source coverage varies | restricted_access | Commercial eligibility depends on monthly revenue, and some applications require a commercial license. | [Reference](https://docs.anilist.co/guide/terms-of-use) |
| `open-food-facts` | Open Food Facts Nutrition | API | Global; source coverage varies | Enabled | Open Database License (ODbL) Open Food Facts contributors. | [Reference](https://openfoodfacts.github.io/openfoodfacts-server/api/) |
| `themealdb` | TheMealDB Culinary Recipes | API | Global; source coverage varies | restricted_access | Key 1 is for development and educational use. The published app terms require supporter access. | [Reference](https://www.themealdb.com/api.php) |

The local `music-theory` utility is deterministic and does not call an external provider. It is not counted as an API or remote MCP server.
