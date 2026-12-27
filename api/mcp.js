import { withRequestLifecycle, currentRequestSignal } from './_lib/request-lifecycle.js';
import { applyApiSecurity, getGateStatus, MCP_ANON_WEB_TOOL_RATE_MAX } from './_lib/security.js';
import { handleMcpMessage } from './_lib/mcp-server.js';
import { MCP_TOOL_DEFINITIONS, mcpInputError } from '../app/integrations/tool-definitions.js';
import { inspectInputSafety, filterSearchResultsSafety, isBlockedSafetyDomain } from './_lib/safety-guard.js';
import { scanDlp } from '../app/dlp-engine.js';

export const config = { maxDuration: 60 };

// Dedicated stateless MCP endpoint (Streamable HTTP). It deliberately
// does NOT statically import api/search.js: that module graph is the
// whole research engine, and loading it made cold-start tools/list
// take ~18s. Handshake/list/ping and the nine non-web tools run from
// this light graph; web_search/web_fetch lazy-load the search engine
// only when actually called. /api/search keeps accepting the same
// MCP messages for backward compatibility.

function clampLimit(value) {
    const n = Number.parseInt(value, 10);
    return Number.isFinite(n) ? Math.max(1, Math.min(20, n)) : 8;
}

async function callTool(name, args) {
    const webMode = '';
    if (name === 'web_search' || name === 'web_fetch') {
        const field = name === 'web_search' ? 'query' : 'url';
        const alias = name === 'web_search' ? args?.q : args?.query;
        const normalized = alias && !args[field] ? { ...args, [field]: alias } : args;
        const error = mcpInputError(name, normalized, webMode);
        if (error) return { isError: true, content: [{ type: 'text', text: error }] };

        if (name === 'web_search') {
            const query = String(normalized.query || '').trim().slice(0, 500);
            const safety = inspectInputSafety(query, { channel: 'search' });
            if (!safety.safe) {
                return { isError: true, guardrailBlocked: true, guardrailCategory: safety.category, content: [{ type: 'text', text: safety.refusalMessage }] };
            }
            const dlp = scanDlp(query, { maskPii: false, redactCredentials: true });
            if (dlp.decision === 'BLOCK') {
                return { isError: true, content: [{ type: 'text', text: 'Search query blocked due to detected credentials.' }] };
            }
            try {
                const { runVerifiedWebSearch } = await import('./search.js');
                // Retrieval-only: the tool returns result rows, so skip
                // Gemini planning/grounding/enhancement and deep crawl
                // of every result page — that stack was the 8s path.
                const search = await runVerifiedWebSearch(dlp.sanitizedText, {
                    limit: clampLimit(normalized.limit),
                    retrievalOnly: true,
                    skipAutoDeepCrawl: true,
                    signal: currentRequestSignal()
                });
                const safeResults = filterSearchResultsSafety(search?.results || []);
                return { isError: false, content: [{ type: 'text', text: JSON.stringify(safeResults, null, 2) }] };
            } catch {
                return { isError: true, content: [{ type: 'text', text: 'Web search failed. Please try again.' }] };
            }
        }

        const fetchUrl = String(normalized.url || '').trim();
        if (isBlockedSafetyDomain(fetchUrl)) {
            return { isError: true, guardrailBlocked: true, guardrailCategory: 'safety_blocked', content: [{ type: 'text', text: 'I cannot fetch content from explicit adult, gore, or hate domains.' }] };
        }
        const { __test } = await import('./search.js');
        const extracted = await __test.crawlArticleBody(fetchUrl, { timeoutMs: 8000, signal: currentRequestSignal() }).catch(() => null);
        const textContent = extracted?.bodyText || '';
        return { isError: !textContent, content: [{ type: 'text', text: textContent }] };
    }

    const queryLikeText = String(args?.query || args?.question || args?.place || args?.location || args?.word || '').trim().slice(0, 500);
    if (queryLikeText) {
        const safety = inspectInputSafety(queryLikeText, { channel: 'search' });
        if (!safety.safe) {
            return { isError: true, guardrailBlocked: true, guardrailCategory: safety.category, content: [{ type: 'text', text: safety.refusalMessage }] };
        }
    }
    // Lazy: handshake/list/ping never load the tool implementations.
    const { executeMcpToolCall } = await import('./_lib/mcp-tools.js');
    const delegated = await executeMcpToolCall(name, args, { signal: currentRequestSignal(), webMode });
    if (delegated.isError && String(delegated.content?.[0]?.text || '').startsWith('Unknown MCP tool:')) {
        return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
    }
    return delegated;
}

async function handler(req, res) {
    const toolName = String(req.body?.params?.name || '').trim();
    const isAnonWebTool = !getGateStatus(req, 'mcp').authenticated
        && req.body?.method === 'tools/call'
        && (toolName === 'web_search' || toolName === 'web_fetch');
    const guard = applyApiSecurity(req, res, {
        methods: ['POST'],
        routeKey: isAnonWebTool ? `search:anon-web-tool:${toolName}` : 'mcp',
        maxBodyBytes: 1024 * 1024,
        rateLimit: { max: isAnonWebTool ? MCP_ANON_WEB_TOOL_RATE_MAX : 60, windowMs: 60 * 1000 },
        gate: 'mcp'
    });
    if (guard.handled) return;

    const { status, payload } = await handleMcpMessage(req.body, {
        tools: MCP_TOOL_DEFINITIONS,
        callTool
    });
    if (payload === null) return res.status(status).end();
    return res.status(status).json(payload);
}

export default withRequestLifecycle(handler);
