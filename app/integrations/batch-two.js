// Reviewed provider configuration. Endpoints and response paths describe APIs,
// never example answers. Activation is independently gated by verification.
export function batchTwoProviders(provider) {
    const search = (id, name, endpoint, categories, terms, docs, license, queryParam, params, strip, options = {}) =>
        provider(id, name, 'public_api', endpoint, categories, terms, docs, license, {
            adapter: 'public-search-v2', strictRequiredTerms: true, search: { queryParam, params, strip },
            ...options
        });
    const state = (id, name, endpoint, docs, region, keywords) => provider(id, name, 'public_api', endpoint, ['government'], keywords, docs,
        'Public catalog metadata; verify the license of each dataset before reuse.', {
            coverage: 'region', countries: ['AU'], regions: [region], requiredCountry: 'AU', requiredRegion: region,
            adapter: 'ckan-catalog', catalogRecordBase: endpoint.replace(/package_search$/, 'package_show'),
            strictRequiredTerms: true, requiredTerms: ['dataset', 'catalog', 'catalogue', 'open data']
        });
    return [
        search('rubygems', 'RubyGems.org', 'https://rubygems.org/api/v1/search.json', ['programming'], 'ruby rubygems gem package library dependency',
            'https://guides.rubygems.org/rubygems-org-api/', 'Public gem catalog metadata; package licenses vary.', 'query', {}, 'ruby rubygems gem gems package library', { requiredTerms: ['rubygems', 'ruby gem', 'ruby package'] }),
        search('packagist', 'Packagist', 'https://packagist.org/search.json', ['programming'], 'php composer packagist package library dependency',
            'https://packagist.org/apidoc', 'Public package metadata; package licenses vary.', 'q', { per_page: '4' }, 'php composer packagist package packages', { requiredTerms: ['packagist', 'composer package', 'php package'] }),
        search('open-vsx', 'Open VSX Registry', 'https://open-vsx.org/api/-/search', ['programming'], 'open vsx vscode extension editor plugins registry',
            'https://github.com/eclipse-openvsx/openvsx/wiki/Registry-API', 'Public extension metadata; extension licenses vary.', 'query', { size: '4' }, 'open vsx vscode extension extensions editor plugin', { requiredTerms: ['open vsx', 'open-vsx', 'vscode extension'] }),
        search('gitlab-public', 'GitLab Public Projects', 'https://gitlab.com/api/v4/projects', ['programming'], 'gitlab public projects repository source code',
            'https://docs.gitlab.com/api/projects/', 'Public project metadata; repository licenses vary.', 'search', { per_page: '4', visibility: 'public' }, 'gitlab public projects project repository repositories', { requiredTerms: ['gitlab'] }),
        search('hal', 'HAL Open Science', 'https://api.archives-ouvertes.fr/search/', ['academic'], 'hal open science french archive scholarly research papers publications',
            'https://api.archives-ouvertes.fr/docs/search', 'Public bibliographic metadata; publication licenses vary.', 'q', { rows: '4', wt: 'json', fl: 'title_s,uri_s,producedDateY_i' }, 'hal open science archive research paper papers publication publications', { requiredTerms: ['hal archive', 'hal open science', 'hal research'] }),
        search('inaturalist', 'iNaturalist', 'https://api.inaturalist.org/v1/taxa/autocomplete', ['biology'], 'inaturalist species taxonomy taxon identification scientific common name',
            'https://api.inaturalist.org/v1/docs/', 'Public taxonomy metadata; observation and image licenses vary.', 'q', { per_page: '4' }, 'inaturalist species taxonomy taxon scientific name identify', { requiredTerms: ['inaturalist', 'taxonomy', 'taxon'] }),
        search('uk-parliament-bills', 'UK Parliament Bills', 'https://bills-api.parliament.uk/api/v1/Bills', ['government'], 'uk parliament legislation bill bills law proposals houses commons lords',
            'https://developer.parliament.uk/', 'Public parliamentary bill metadata; Open Parliament Licence.', 'SearchTerm', { Take: '4' }, 'uk united kingdom parliament parliamentary legislation bill bills', { coverage: 'country', countries: ['GB'], requiredCountry: 'GB', requiredTerms: ['parliament', 'bill', 'legislation'] }),
        search('uk-food-hygiene', 'UK Food Standards Agency Hygiene Ratings', 'https://api.ratings.food.gov.uk/Establishments', ['food_nutrition', 'government'], 'uk food hygiene rating restaurant cafe business inspection fsa',
            'https://api.ratings.food.gov.uk/help', 'Public food hygiene inspection data; attribution required.', 'name', { pageSize: '4', pageNumber: '1' }, 'uk united kingdom food hygiene rating ratings inspection fsa restaurant cafe', { coverage: 'country', countries: ['GB'], requiredCountry: 'GB', requiredTerms: ['food hygiene', 'hygiene rating'], requestHeaders: { 'x-api-version': '2' } }),
        state('au-qld-opendata', 'Queensland Government Open Data', 'https://www.data.qld.gov.au/api/3/action/package_search', 'https://www.data.qld.gov.au/', 'AU-QLD', 'australia queensland open government data dataset catalogue'),
        state('au-nsw-opendata', 'New South Wales Government Open Data', 'https://data.nsw.gov.au/data/api/3/action/package_search', 'https://data.nsw.gov.au/', 'AU-NSW', 'australia new south wales nsw open government data dataset catalogue'),
        state('au-vic-opendata', 'DataVic', 'https://discover.data.vic.gov.au/api/3/action/package_search', 'https://discover.data.vic.gov.au/dataset/datavic-ckan-api-version-1-2-0', 'AU-VIC', 'australia victoria datavic open government data dataset catalogue')
    ];
}
