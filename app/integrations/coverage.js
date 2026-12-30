// Rollout goals are configuration; counts and categories are derived from the
// enabled inventory. Global access is not evidence of country-specific data.
export const COVERAGE_TARGET = Object.freeze({
    externalProviders: 150,
    countryProviders: 10,
    priorityCountries: Object.freeze(['IN', 'US', 'GB', 'CA', 'DE', 'SG', 'AE', 'AU', 'NZ'])
});

export function buildCountryCoverage(entries, countryCodes, existingRemote = []) {
    const external = [...new Map([
        ...entries.filter(p => p.enabled && ['public_api', 'remote_mcp', 'native_mcp', 'dataset'].includes(p.type)),
        ...existingRemote.filter(p => p.status === 'configured_existing').map(p => ({ ...p, coverage: 'global', categories: ['programming'] }))
    ].map(p => [p.id, p])).values()];
    const global = external.filter(p => p.coverage === 'global');
    const rows = countryCodes.map(code => {
        const regional = external.filter(p => p.coverage === 'country' && p.countries?.includes(code));
        const subnational = external.filter(p => p.coverage === 'region' && p.countries?.includes(code));
        return {
            country: code,
            regionalProviders: regional.length,
            regionalProviderIds: regional.map(p => p.id),
            subnationalProviders: subnational.length,
            subnationalProviderIds: subnational.map(p => p.id),
            regionalCategories: [...new Set(regional.flatMap(p => p.categories || []))].sort(),
            globalProvidersAvailable: global.length,
            gapToRegionalTarget: Math.max(0, COVERAGE_TARGET.countryProviders - regional.length),
            priority: COVERAGE_TARGET.priorityCountries.includes(code)
        };
    });
    return {
        targets: COVERAGE_TARGET,
        configuredExternalProviders: external.length,
        gapToExternalTarget: Math.max(0, COVERAGE_TARGET.externalProviders - external.length),
        globalProviderIds: global.map(p => p.id),
        countriesMeetingRegionalTarget: rows.filter(r => r.gapToRegionalTarget === 0).length,
        countries: rows
    };
}
