# Consolidated public integration rollout

Validation: 2026-12-30. This is a historical sample report; current enabled counts and operations are in the [MCP catalog](../../MCP.md) and [provider inventory](provider-inventory.md). Each listed request returned parseable JSON and at least one attributable normalized record using the actual request builder and response normalizer. These are representative samples, not uptime promises. No credentials or paid plans were used. Catalog operations discover metadata, not the underlying observations; local filtering is bounded and Singapore dataset discovery examines the first page only. Nager.Date and OpenF1 dates require explicit years; free OpenF1 access is historical only. Sources are not all native MCP servers. Colorado returned link metadata rather than attributable dataset records and remains disabled.

| Provider | Scope | Records | Request | Documentation |
|---|---|---:|---|---|
| canada-city-toronto | CA-ON-TOR | 4 | [Sample request](https://ckan0.cf.opendata.inter.prod-toronto.ca/api/3/action/package_search?q=transport&rows=4) | [Toronto Open Data](https://ckan0.cf.opendata.inter.prod-toronto.ca) |
| ckan-canada-ontario | CA-ON | 4 | [Sample request](https://data.ontario.ca/api/3/action/package_search?q=transport&rows=4) | [Ontario Open Data](https://data.ontario.ca) |
| ckan-ireland | IE | 4 | [Sample request](https://data.gov.ie/api/3/action/package_search?q=transport&rows=4) | [Ireland Open Data](https://data.gov.ie) |
| ckan-us-california | US-CA | 4 | [Sample request](https://data.ca.gov/api/3/action/package_search?q=transport&rows=4) | [California Open Data](https://data.ca.gov) |
| canada-city-montreal | CA-QC-MTL | 4 | [Sample request](https://donnees.montreal.ca/api/3/action/package_search?q=transport&rows=4) | [Montreal Open Data](https://donnees.montreal.ca) |
| ckan-australia-wa | AU-WA | 4 | [Sample request](https://catalogue.data.wa.gov.au/api/3/action/package_search?q=transport&rows=4) | [Western Australia Data Catalogue](https://catalogue.data.wa.gov.au) |
| ckan-israel | IL | 4 | [Sample request](https://data.gov.il/api/3/action/package_search?q=transport&rows=4) | [Israel Open Data](https://data.gov.il) |
| ckan-uruguay | UY | 4 | [Sample request](https://catalogodatos.gub.uy/api/3/action/package_search?q=transport&rows=4) | [Uruguay Open Data](https://catalogodatos.gub.uy) |
| ckan-canada-quebec | CA-QC | 4 | [Sample request](https://www.donneesquebec.ca/recherche/api/3/action/package_search?q=transport&rows=4) | [Quebec Open Data](https://www.donneesquebec.ca) |
| ckan-switzerland | CH | 4 | [Sample request](https://opendata.swiss/api/3/action/package_search?q=transport&rows=4) | [Switzerland Open Data](https://opendata.swiss) |
| ckan-canada-bc | CA-BC | 4 | [Sample request](https://catalogue.data.gov.bc.ca/api/3/action/package_search?q=transport&rows=4) | [British Columbia Data Catalogue](https://catalogue.data.gov.bc.ca) |
| ckan-japan | JP | 4 | [Sample request](https://www.data.go.jp/data/api/3/action/package_search?q=transport&rows=4) | [Japan Open Data](https://www.data.go.jp) |
| netherlands-data | NL | 4 | [Sample request](https://data.overheid.nl/data/api/3/action/package_search?q=transport&rows=4) | [Netherlands Open Data](https://data.overheid.nl) |
| de-munich | DE-BY-MUC | 4 | [Sample request](https://opendata.muenchen.de/api/3/action/package_search?q=verkehr&rows=4) | [Munich Open Data](https://opendata.muenchen.de) |
| italy-data | IT | 4 | [Sample request](https://www.dati.gov.it/opendata/api/3/action/package_search?q=trasporto&rows=4) | [Italy Open Data](https://www.dati.gov.it) |
| de-stuttgart | DE-BW-STR | 4 | [Sample request](https://opendata.stuttgart.de/api/3/action/package_search?q=verkehr&rows=4) | [Stuttgart Open Data](https://opendata.stuttgart.de) |
| socrata-ny-state | US-NY | 2 | [Sample request](https://api.us.socrata.com/api/catalog/v1?q=transport&search_context=data.ny.gov&limit=4) | [New York State Open Data](https://data.ny.gov) |
| socrata-chicago | US-IL-CHI | 3 | [Sample request](https://api.us.socrata.com/api/catalog/v1?q=transport&search_context=data.cityofchicago.org&limit=4) | [Chicago Open Data](https://data.cityofchicago.org) |
| socrata-washington | US-WA | 4 | [Sample request](https://api.us.socrata.com/api/catalog/v1?q=transport&search_context=data.wa.gov&limit=4) | [Washington State Open Data](https://data.wa.gov) |
| socrata-texas | US-TX | 1 | [Sample request](https://api.us.socrata.com/api/catalog/v1?q=transport&search_context=data.texas.gov&limit=4) | [Texas Open Data](https://data.texas.gov) |
| socrata-austin | US-TX-AUS | 1 | [Sample request](https://api.us.socrata.com/api/catalog/v1?q=transport&search_context=data.austintexas.gov&limit=4) | [Austin Open Data](https://data.austintexas.gov) |
| us-nyc | US-NY-NYC | 3 | [Sample request](https://api.us.socrata.com/api/catalog/v1?q=transport&search_context=data.cityofnewyork.us&limit=4) | [New York City Open Data](https://data.cityofnewyork.us) |
| socrata-colombia | CO | 3 | [Sample request](https://api.us.socrata.com/api/catalog/v1?q=transport&search_context=www.datos.gov.co&limit=4) | [Colombia Open Data](https://www.datos.gov.co) |
| socrata-calgary | CA-AB-CAL | 2 | [Sample request](https://api.us.socrata.com/api/catalog/v1?q=transport&search_context=data.calgary.ca&limit=4) | [Calgary Open Data](https://data.calgary.ca) |
| cdc-catalog | US | 2 | [Sample request](https://api.us.socrata.com/api/catalog/v1?q=transport&search_context=data.cdc.gov&limit=4) | [CDC Data Catalog](https://data.cdc.gov) |
| socrata-edmonton | CA-AB-EDM | 2 | [Sample request](https://api.us.socrata.com/api/catalog/v1?q=transport&search_context=data.edmonton.ca&limit=4) | [Edmonton Open Data](https://data.edmonton.ca) |
| canada-city-vancouver | CA-BC-VAN | 4 | [Sample request](https://opendata.vancouver.ca/api/explore/v2.1/catalog/datasets?where=search%28%22transport%22%29&limit=4) | [Vancouver Open Data](https://opendata.vancouver.ca) |
| australia-melbourne | AU-VIC-MEL | 4 | [Sample request](https://data.melbourne.vic.gov.au/api/explore/v2.1/catalog/datasets?where=search%28%22transport%22%29&limit=4) | [Melbourne Open Data](https://data.melbourne.vic.gov.au) |
| ods-paris | FR-IDF-PAR | 4 | [Sample request](https://opendata.paris.fr/api/explore/v2.1/catalog/datasets?where=search%28%22transport%22%29&limit=4) | [Paris Open Data](https://opendata.paris.fr) |
| ods-bahrain | BH | 4 | [Sample request](https://www.data.gov.bh/api/explore/v2.1/catalog/datasets?where=search%28%22transport%22%29&limit=4) | [Bahrain Open Data](https://www.data.gov.bh) |
| ods-qatar | QA | 4 | [Sample request](https://www.data.gov.qa/api/explore/v2.1/catalog/datasets?where=search%28%22transport%22%29&limit=4) | [Qatar Open Data](https://www.data.gov.qa) |
| ods-brussels | BE-BRU | 4 | [Sample request](https://opendata.brussels.be/api/explore/v2.1/catalog/datasets?where=search%28%22transport%22%29&limit=4) | [Brussels Open Data](https://opendata.brussels.be) |
| cleveland-art | Global | 4 | [Sample request](https://openaccess-api.clevelandart.org/api/artworks/?q=landscape&limit=4) | [Cleveland Museum of Art](https://openaccess-api.clevelandart.org/) |
| docker-hub | Global | 4 | [Sample request](https://hub.docker.com/v2/search/repositories/?query=nginx&page_size=4) | [Docker Hub](https://docs.docker.com/reference/api/hub/latest/) |
| dailymed | US | 4 | [Sample request](https://dailymed.nlm.nih.gov/dailymed/services/v2/spls.json?drug_name=aspirin&pagesize=4) | [DailyMed](https://dailymed.nlm.nih.gov/dailymed/app-support-web-services.cfm) |
| uk-ons | GB | 4 | [Sample request](https://api.beta.ons.gov.uk/v1/search?q=population&limit=4) | [UK Office for National Statistics](https://developer.ons.gov.uk/) |
| france-data | FR | 4 | [Sample request](https://www.data.gouv.fr/api/1/datasets/?q=transport&page_size=4) | [France Open Data](https://www.data.gouv.fr) |
| canada-geonames | CA | 4 | [Sample request](https://geogratis.gc.ca/services/geoname/en/geonames.json?q=Toronto&num=4) | [Canadian Geographical Names Database](https://natural-resources.canada.ca/earth-sciences/geography/place-names) |
| vam | Global | 4 | [Sample request](https://api.vam.ac.uk/v2/objects/search?q=ceramics&page_size=4) | [Victoria and Albert Museum](https://developers.vam.ac.uk/) |
| nuget | Global | 4 | [Sample request](https://azuresearch-usnc.nuget.org/query?q=json&take=4) | [NuGet](https://learn.microsoft.com/en-us/nuget/api/search-query-service) |
| fr-education | FR | 4 | [Sample request](https://data.education.gouv.fr/api/explore/v2.1/catalog/datasets?where=search%28%22lycee%22%29&limit=4) | [France Education Open Data](https://data.education.gouv.fr) |
| udata-luxembourg | LU | 4 | [Sample request](https://data.public.lu/api/1/datasets/?q=transport&page_size=4) | [Luxembourg Open Data](https://data.public.lu) |
| uk-transport-london | GB-LND | 4 | [Sample request](https://api.tfl.gov.uk/StopPoint/Search?query=Waterloo&maxResults=4) | [Transport for London](https://api.tfl.gov.uk/) |
| osf | Global | 4 | [Sample request](https://api.osf.io/v2/nodes/?filter%5Btitle%5D=climate&page%5Bsize%5D=4) | [Open Science Framework](https://developer.osf.io/) |
| public-transport-switzerland | CH | 4 | [Sample request](https://transport.opendata.ch/v1/locations?query=Zurich) | [Swiss Public Transport Locations](https://transport.opendata.ch/docs.html) |
| hackernews | Global | 4 | [Sample request](https://hn.algolia.com/api/v1/search?query=technology&hitsPerPage=4&tags=story) | [Hacker News Search](https://hn.algolia.com/api) |
| fr-address | FR | 4 | [Sample request](https://api-adresse.data.gouv.fr/search/?q=Paris&limit=4) | [France National Address Base](https://adresse.data.gouv.fr/api-doc/adresse) |
| europe-pmc | Global | 4 | [Sample request](https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=climate&format=json&pageSize=4) | [Europe PMC](https://europepmc.org/RestfulWebService) |
| fr-sirene | FR | 4 | [Sample request](https://recherche-entreprises.api.gouv.fr/search?q=boulangerie&per_page=4) | [French Public Company Directory](https://recherche-entreprises.api.gouv.fr/docs/) |
| uk-floods | GB-ENG | 4 | [Sample request](https://environment.data.gov.uk/flood-monitoring/id/floods?_limit=4) | [UK Environment Agency Flood Monitoring](https://environment.data.gov.uk/flood-monitoring/doc/reference) |
| swapi | Global | 1 | [Sample request](https://swapi.dev/api/people/?search=Luke) | [Star Wars API](https://swapi.dev/documentation) |
| nvd | Global | 4 | [Sample request](https://services.nvd.nist.gov/rest/json/cves/2.0?keywordSearch=openssl&resultsPerPage=4) | [NIST National Vulnerability Database](https://nvd.nist.gov/developers/vulnerabilities) |
| unicef-sdmx | Global | 1 | [Sample request](https://sdmx.data.unicef.org/ws/public/sdmxapi/rest/dataflow/UNICEF?detail=allstubs&format=sdmx-json) | [UNICEF Dataflow Catalog](https://data.unicef.org/sdmx-api-documentation/) |
| fossilworks | Global | 1 | [Sample request](https://paleobiodb.org/data1.2/taxa/list.json?name=Trilobita&limit=4) | [Paleobiology Database](https://paleobiodb.org/data1.2/) |
| socrata-sf | US-CA-SF | 3 | [Sample request](https://api.us.socrata.com/api/catalog/v1?q=transport&search_context=data.sfgov.org&limit=4) | [San Francisco Open Data](https://data.sfgov.org) |
| socrata-act | AU-ACT | 4 | [Sample request](https://api.us.socrata.com/api/catalog/v1?q=transport&search_context=data.act.gov.au&limit=4) | [Australian Capital Territory Open Data](https://data.act.gov.au) |
| ods-eindhoven | NL-NB-EIN | 4 | [Sample request](https://data.eindhoven.nl/api/explore/v2.1/catalog/datasets?where=search%28%22verkeer%22%29&limit=4) | [Eindhoven Open Data](https://data.eindhoven.nl) |
| open-bikeshare | Global | 1 | [Sample request](https://api.citybik.es/v2/networks) | [CityBikes Network Directory](https://api.citybik.es/v2/) |
| canada-weather | CA | 4 | [Sample request](https://api.weather.gc.ca/collections?f=json) | [Environment and Climate Change Canada GeoMet Catalog](https://eccc-msc.github.io/open-data/msc-geomet/readme_en/) |
| un-sdg | Global | 4 | [Sample request](https://unstats.un.org/SDGAPI/v1/sdg/Series/List) | [United Nations SDG Indicator Catalog](https://unstats.un.org/SDGAPI/swagger/) |
| open-travel-rail | BE | 4 | [Sample request](https://api.irail.be/stations/?format=json) | [iRail Belgian Rail Station Index](https://docs.irail.be/) |
| chembl | Global | 3 | [Sample request](https://www.ebi.ac.uk/chembl/api/data/molecule/search.json?q=aspirin&limit=4) | [ChEMBL](https://chembl.gitbook.io/chembl-interface-documentation/web-services/chembl-data-web-services) |
| global-holiday | Global | 4 | [Sample request](https://date.nager.at/api/v3/PublicHolidays/2025/US) | [Nager.Date Public Holidays](https://date.nager.at/Api) |
| go-proxy | Global | 1 | [Sample request](https://proxy.golang.org/github.com/gin-gonic/gin/@latest) | [Go Module Proxy](https://go.dev/ref/mod#goproxy-protocol) |
| zippopotam | Global | 1 | [Sample request](https://api.zippopotam.us/us/90210) | [Zippopotam Postcode Directory](https://api.zippopotam.us/) |
| sg-datasets | SG | 1 | [Sample request](https://api-production.data.gov.sg/v2/public/api/datasets) | [Singapore Government Dataset Directory](https://guide.data.gov.sg/developer-guide/api-overview) |
| fr-public-service | FR | 4 | [Sample request](https://api-lannuaire.service-public.fr/api/explore/v2.1/catalog/datasets/api-lannuaire-administration/records?where=search%28%22Paris%22%29&limit=4) | [France Public Service Directory](https://www.service-public.fr/P10003) |
| met-norway | Global | 1 | [Sample request](https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=59.9&lon=10.7) | [MET Norway Weather Forecast](https://api.met.no/weatherapi/locationforecast/2.0/documentation) |
| openf1 | Global | 4 | [Sample request](https://api.openf1.org/v1/sessions?year=2025&country_name=Singapore) | [OpenF1 Historical Sessions](https://openf1.org/) |
| openaire | Global | 4 | [Sample request](https://api.openaire.eu/search/publications?title=climate&format=json&size=4) | [OpenAIRE Research Graph](https://graph.openaire.eu/docs/apis/) |
| nz-gazetteer | NZ | 4 | [Sample request](https://data.linz.govt.nz/services/api/v1/layers/?q=place+names) | [LINZ Data Service](https://data.linz.govt.nz/) |
| open-notify | Global | 1 | [Sample request](https://api.wheretheiss.at/v1/satellites/25544) | [Where the ISS at](https://wheretheiss.at/w/developer) |
