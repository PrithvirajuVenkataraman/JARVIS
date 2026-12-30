# Regional integration rollout

Target: at least 150 distinct external registry providers and legacy MCP servers, then at least 10 country-scoped providers per priority country. The priority countries are India, United States, United Kingdom, Canada, Germany, Singapore, United Arab Emirates, Australia and New Zealand. Global services remain available where relevant but do not satisfy a country-specific target simply by being global. Dataset catalogs retrieve metadata, not necessarily the underlying observations. Neither multiple tools on one adapter nor discovery-only candidates count toward the target.

## First batch validation (2026-12-30)

Anonymous GET requests from the development environment returned JSON. The actual adapter request builder and response normalizer were run against the downloaded JSON. Fixtures are not live verification. Production egress and the full Quality workflow still require separate checks.

| Provider | Official documentation | Representative operation | Normalized records |
| --- | --- | --- | --- |
| UK National Data Library | [API documentation](https://guidance.data.gov.uk/get_data/api_documentation/) | population / transport dataset search, direct CKAN host | 4 / 4 |
| Germany GovData | [API documentation](https://www.govdata.de/sparql-assistent) | Bevölkerung / Verkehr dataset search | 4 / 4 |
| US Data.gov | [Catalog application user guide](https://data.gov/user-guide/) | population / public transit dataset search | 3 / 4 |
| New Zealand GeoNet | [API documentation](https://api.geonet.org.nz/) | recent nationwide earthquakes (MMI >= 3) | 4 |

UK legacy proxy returned 502 for transport; direct CKAN host succeeded. US legacy CKAN path returned not found; the documented catalog application's public JSON search worked. GeoNet is a recent nationwide feed, not a city filter or historical archive. Data catalog metadata modification timestamps are kept distinct from observation dates. Underlying dataset licenses vary.

## Additional discovery, not enabled or counted

| Country / scope | Official candidate | Status |
| --- | --- | --- |
| India | [OGD Platform](https://data.gov.in/help) | API key workflow; review free access and credentials |
| US | [Data.gov v4](https://resources.data.gov/catalog-api/) | Same provider as catalog application; requires free key, do not count twice |
| UK | [Government API catalogue](https://www.api.gov.uk/) | Discovery directory, evaluate individual services |
| Canada | [Open Government API](https://open.canada.ca/en/access-our-application-programming-interface-api) | Existing provider, do not add again |
| Germany | [GovData API](https://www.govdata.de/sparql-assistent) | Same provider as enabled CKAN catalog, do not count twice |
| Singapore | [Data.gov.sg API](https://guide.data.gov.sg/developer-guide/api-overview) | Dataset listing returned valid JSON; production key recommended and existing NEA weather integration uses same platform. Need query operation and access review |
| UAE | [UAE open data](https://u.ae/Help/FAQs/open-data), [Digital Dubai](https://www.digitaldubai.ae/en/apps-services/dubaipulse) | Published discovery portals; no validated anonymous query operation |
| Australia | [ABS SDMX](https://www.abs.gov.au/statistics/application-programming-interfaces-apis/data-api-user-guide) | Documented, adapter and operation not validated; data.gov.au probe returned HTML |
| New Zealand | [Stats NZ API](https://www.stats.govt.nz/tools/aotearoa-data-explorer/ade-api-user-guide), [data.govt.nz](https://data.govt.nz/catalogue-guide/using-data-govt-nz-apis/about-data-govt-nz-apis) | Stats API documented; catalog probe returned challenge HTML |
| Global | [UN SDG API](https://unstats.un.org/sdgapi/swagger/) | Goal listing returned JSON; country-specific observations and adapter not validated |
| Global | [FAOSTAT](https://www.fao.org/statistics/highlights-archive/highlights-detail/faostat-launches-a-new-api-developer-portal-to-make-data-access-easier/en) | Documented, operation and terms review required |
| Global | [WHO GHO](https://www.who.int/data/gho/info/gho-odata-api) | Existing disabled candidate; review current interface before activation |

The country report is computed over the ISO country/territory codes at runtime and separates worldwide availability, country-scoped providers, category coverage and remaining gaps. Explicit destination and conversational context take precedence over authorized device and coarse regional preferences. The existing selector and MCP gateway are reused; no full fan-out of the catalog is performed. All external responses remain untrusted evidence.
