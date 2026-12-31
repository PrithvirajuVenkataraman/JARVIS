# Regional expansion, batch two

This is the historical batch-two validation record. At the time of this batch, the 11 new adapters were distinct from the earlier enabled provider inventory. They are now included in the [current catalog](../../MCP.md). State catalogs are distinct government publishers but are not nationwide Australian coverage. All use the existing read-only integration_lookup gateway and outbound privacy, URL, rate-limit and failure policies. They return metadata or inspection records, not guaranteed answer facts.

## Live operations (2026-12-30)

Each public API returned JSON in a live anonymous request made via the actual request builder, and the actual response normalizer returned four attributable records. No paid API keys were used. The local development environment used its outbound proxy; production egress requires separate verification.

| Provider | Official reference | Representative query |
| --- | --- | --- |
| RubyGems | https://guides.rubygems.org/rubygems-org-api/ | rails |
| Packagist | https://packagist.org/apidoc | Symfony |
| Open VSX | https://github.com/eclipse-openvsx/openvsx/wiki/Registry-API | Python |
| GitLab | https://docs.gitlab.com/api/projects/ | GitLab |
| HAL | https://api.archives-ouvertes.fr/docs/search | climate |
| iNaturalist | https://api.inaturalist.org/v1/docs/ | oak |
| UK Parliament | https://developer.parliament.uk/ | education bill |
| UK Food Standards Agency | https://api.ratings.food.gov.uk/help | Starbucks |
| Queensland Open Data | https://www.data.qld.gov.au/ | transport |
| Data.NSW | https://data.nsw.gov.au/ | transport |
| DataVic | https://discover.data.vic.gov.au/dataset/datavic-ckan-api-version-1-2-0 | transport |

Limits: DBLP returned challenge HTML, Figshare returned HTTP 403, and Stats NZ returned XML (not handled by this adapter). They remain inactive. Frankfurter is already used by the currency tool; do not add a duplicate. REST Countries current API documentation describes token and quota requirements; do not enable without access review. FSA inspection scores are not restaurant recommendations or culinary quality ratings. HAL is not evidence of peer review. Australian state datasets remain region-scoped and require the relevant region; their count is separate from nationwide integrations.
