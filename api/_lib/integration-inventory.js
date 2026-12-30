import { INTEGRATIONS, integrationCounts } from '../../app/integrations/registry.js';
import { MCP_TOOL_DEFINITIONS, AGENTIC_TOOL_DEFINITIONS } from '../../app/integrations/tool-definitions.js';
import { FREE_LIVE_SOURCES } from './free-live/source-registry.js';
import { LATEST_SOURCES } from './latest/latest-sources.js';
import { buildCountryCoverage } from '../../app/integrations/coverage.js';
import { INTEGRATION_COUNTRY_CODES } from './integration-selector.js';
import { getIntegrationHealth } from './integration-adapters.js';

// Read existing registries directly: they remain the owners of their execution paths.
// A source profile or feed is not counted as an independent API provider.
export function getUnifiedIntegrationInventory() {
    const existingRemoteMcp = [
            { id: 'context7', endpoint: 'https://mcp.context7.com/mcp', toolNames: ['context7_docs'], status: 'configured_existing', verificationEvidence: 'docs/integrations/mcp-operation-validation.json' },
            { id: 'deepwiki', endpoint: 'https://mcp.deepwiki.com/mcp', toolNames: ['deepwiki_ask'], status: 'configured_existing', verificationEvidence: 'docs/integrations/mcp-operation-validation.json' }
    ];
    return {
        integrations: INTEGRATIONS.map(entry => ({ ...entry, health: getIntegrationHealth(entry.id) })),
        existingRemoteMcp,
        countryCoverage: buildCountryCoverage(INTEGRATIONS, INTEGRATION_COUNTRY_CODES, existingRemoteMcp),
        serverTools: MCP_TOOL_DEFINITIONS,
        browserTools: AGENTIC_TOOL_DEFINITIONS,
        existingLiveSourceProfiles: Object.values(FREE_LIVE_SOURCES),
        existingLatestFeeds: LATEST_SOURCES,
        counts: {
            ...integrationCounts(), existingRemoteMcpServers: 2,
            totalConfiguredRemoteMcpServers: 2 + integrationCounts().remoteMcpServers,
            serverCallableTools: MCP_TOOL_DEFINITIONS.length,
            browserCallableTools: AGENTIC_TOOL_DEFINITIONS.length,
            uniqueAdvertisedToolNames: new Set([...MCP_TOOL_DEFINITIONS.map(t => t.name), ...AGENTIC_TOOL_DEFINITIONS.map(t => t.function.name)]).size,
            existingLiveSourceProfiles: Object.keys(FREE_LIVE_SOURCES).length,
            existingLatestFeeds: LATEST_SOURCES.length
        }
    };
}
