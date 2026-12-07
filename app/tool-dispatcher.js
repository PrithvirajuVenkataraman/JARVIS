import { evaluateArithmetic } from './arithmetic.js';
import { callLLM } from './api-client.js';
import { PartitionedIVFIndex, textToEmbeddingVector, vectorCosineSimilarity } from './storage.js';
/**
 * Tool schemas provided to OpenAI/Groq compatible chat completions API.
 */
export const AGENTIC_TOOL_DEFINITIONS = [
    {
        type: 'function',
        function: {
            name: 'code_interpreter',
            description: 'Executes JavaScript code and math expressions for exact calculations, data processing, formatting, and algorithmic logic.',
            parameters: {
                type: 'object',
                properties: {
                    code: {
                        type: 'string',
                        description: 'The JavaScript code or math expression to execute. Must return a result or log output.'
                    }
                },
                required: ['code']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'knowledge_lookup',
            description: 'Retrieves concise encyclopedic facts, summaries, and verified entity definitions from trusted knowledge bases.',
            parameters: {
                type: 'object',
                properties: {
                    topic: {
                        type: 'string',
                        description: 'The entity, concept, or topic name to look up.'
                    }
                },
                required: ['topic']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'datetime_context',
            description: 'Provides precise real-time calendar information, current date/time, timezone calculations, and date arithmetic.',
            parameters: {
                type: 'object',
                properties: {
                    timezone: {
                        type: 'string',
                        description: 'Optional IANA timezone name (e.g., "America/New_York", "Asia/Kolkata", "UTC"). Defaults to local user timezone.'
                    },
                    operation: {
                        type: 'string',
                        description: 'Optional date operation or query (e.g., "current_time", "day_of_week", "utc_offset").'
                    }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'session_memory',
            description: 'Searches previous conversation turns, user notes, and uploaded attachments for relevant facts and context.',
            parameters: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description: 'The search query or keyword to locate in active conversation memory and document attachments.'
                    }
                },
                required: ['query']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'web_search',
            description: 'Searches the live web for verified facts, up-to-date documentation, official policies, and fresh information.',
            parameters: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description: 'The search query to look up on the live web.'
                    }
                },
                required: ['query']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'web_fetch',
            description: 'Fetches and converts a web page or article into clean markdown text using web crawler extraction.',
            parameters: {
                type: 'object',
                properties: {
                    url: {
                        type: 'string',
                        description: 'The target URL to fetch and convert to markdown.'
                    }
                },
                required: ['url']
            }
        }
    }
];

/**
 * Executes a sandboxed JavaScript code snippet or math expression.
 * @param {string} code
 * @returns {{ success: boolean, result?: any, error?: string }}
 */
export function executeCodeInterpreter(code) {
    const raw = String(code || '').trim();
    if (!raw) return { success: false, error: 'Empty code input.' };

    if (typeof window !== 'undefined') {
        const wrapped = raw.includes('return ') ? raw : `return (${raw});`;
        if (!window.JarvisCodeRunner) return Promise.resolve({ success: false, error: 'The isolated code runner is unavailable.' });
        return window.JarvisCodeRunner.executeJavaScript(wrapped).then(
            value => ({ success: true, result: value.result }),
            error => ({ success: false, error: error.message })
        );
    }

    const expression = raw.replace(/^return\s+/, '').replace(/;$/, '');
    const result = evaluateArithmetic(expression);
    return result === null
        ? { success: false, error: 'Server execution supports bounded arithmetic only. Run JavaScript explicitly in the isolated browser runner.' }
        : { success: true, result: String(result) };
}

/**
 * Looks up topic summary using Wikipedia REST endpoint.
 * @param {string} topic
 * @returns {Promise<{ success: boolean, data?: Record<string, any>, error?: string }>}
 */
export async function executeKnowledgeLookup(topic) {
    const clean = String(topic || '').trim();
    if (!clean) return { success: false, error: 'Missing topic query.' };

    try {
        const url = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(clean.replace(/\s+/g, '_'))}`;
        const res = await fetch(url, {
            headers: { 'Accept': 'application/json' }
        });

        if (!res.ok) {
            return {
                success: false,
                error: `No encyclopedic summary found for "${clean}".`
            };
        }

        const data = await res.json();
        return {
            success: true,
            data: {
                title: data.title,
                extract: data.extract,
                description: data.description,
                sourceUrl: data.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(clean.replace(/\s+/g, '_'))}`
            }
        };
    } catch (err) {
        return {
            success: false,
            error: String(err?.message || 'Knowledge lookup failed.')
        };
    }
}

/**
 * Resolves temporal and calendar information.
 * @param {string} [timezone]
 * @param {string} [operation]
 * @returns {{ success: boolean, data: Record<string, any> }}
 */
export function executeDatetimeContext(timezone = '', operation = '') {
    try {
        const now = new Date();
        const tz = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
        const formatter = new Intl.DateTimeFormat('en-US', {
            timeZone: tz,
            weekday: 'long',
            year: 'numeric',
            month: 'long',
            day: 'numeric',
            hour: 'numeric',
            minute: 'numeric',
            second: 'numeric',
            timeZoneName: 'short'
        });

        return {
            success: true,
            data: {
                formatted: formatter.format(now),
                iso: now.toISOString(),
                timestamp: now.getTime(),
                timezone: tz,
                year: now.getUTCFullYear(),
                operation: operation || 'current_time'
            }
        };
    } catch (err) {
        return {
            success: false,
            data: {
                formatted: new Date().toUTCString(),
                error: String(err?.message || 'Timezone calculation fallback to UTC.')
            }
        };
    }
}

/**
 * Searches active conversation turns and attachments using Approximate Nearest Neighbor (ANN) Partitioned IVF semantic vector search.
 * @param {string} query
 * @param {Array<{ role: string, content: string }>} [conversationHistory]
 * @param {Array<{ name?: string, text?: string }>} [attachments]
 * @returns {{ success: boolean, matches: Array<{ source: string, snippet: string, score: number }> }}
 */
export function executeSessionMemory(query = '', conversationHistory = [], attachments = []) {
    const q = String(query || '').trim();
    if (!q) return { success: false, matches: [] };

    const totalCount = conversationHistory.length + attachments.length;
    const numClusters = Math.min(8, Math.max(2, Math.floor(totalCount / 3)));
    const index = new PartitionedIVFIndex({ numClusters, nProbe: 2 });

    // Index conversation turns
    for (let i = 0; i < conversationHistory.length; i++) {
        const turn = conversationHistory[i];
        const content = String(turn?.content || '');
        if (!content) continue;
        index.add({
            source: `turn_${i + 1}_${turn.role || 'unknown'}`,
            snippet: content.length > 300 ? `${content.slice(0, 300)}...` : content
        }, content);
    }

    // Index attachments
    for (const att of attachments) {
        const text = String(att?.text || att?.content || '');
        if (!text) continue;
        index.add({
            source: `attachment_${att.name || 'document'}`,
            snippet: text.length > 400 ? `${text.slice(0, 400)}...` : text
        }, text);
    }

    const results = index.search(q, 4, 0.15);

    return {
        success: true,
        matches: results.map(r => ({ ...r.item, score: r.score }))
    };
}

async function dispatchRemoteMcpTool(toolName, args = {}) {
    try {
        const mcpRes = await fetch('/api/search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: `mcp_${toolName}_${Date.now()}`,
                method: 'tools/call',
                params: { name: toolName, arguments: args }
            })
        }).then(r => r.json()).catch(e => ({ isError: true, error: String(e?.message || e) }));
        const resultObj = mcpRes?.result || mcpRes || {};
        const contentText = resultObj?.content?.[0]?.text || '';
        let parsed = contentText;
        if (contentText && (contentText.startsWith('{') || contentText.startsWith('['))) {
            try { parsed = JSON.parse(contentText); } catch { /* Keep raw text */ }
        }
        const isErr = Boolean(resultObj?.isError || mcpRes?.isError || mcpRes?.error || !contentText);
        return {
            tool: toolName,
            success: !isErr,
            output: resultObj?.structuredContent || parsed || mcpRes?.error || '',
            sources: Array.isArray(resultObj?.sources) ? resultObj.sources : []
        };
    } catch (err) {
        return { tool: toolName, success: false, output: String(err?.message || err), sources: [] };
    }
}

/**
 * Main dispatcher to execute a tool by name with arguments.
 * @param {string} name
 * @param {Record<string, any> | string} args
 * @param {{ conversationHistory?: Array<any>, attachments?: Array<any> }} [context]
 * @returns {Promise<{ tool: string, success: boolean, output: any }>}
 */
export async function dispatchToolCall(name, args = {}, context = {}) {
    let parsedArgs = args;
    if (typeof args === 'string') {
        try {
            parsedArgs = JSON.parse(args);
        } catch {
            parsedArgs = { raw: args };
        }
    }

    switch (name) {
        case 'code_interpreter': {
            const res = await executeCodeInterpreter(parsedArgs?.code || parsedArgs?.raw || '');
            return { tool: 'code_interpreter', success: res.success, output: res.success ? res.result : res.error };
        }
        case 'knowledge_lookup': {
            const llmRes = await callLLM(`Provide a concise answer about ${parsedArgs?.topic || parsedArgs?.raw || ''}`);
            return { tool: 'knowledge_lookup', success: llmRes.success, output: llmRes.success ? llmRes.response : llmRes.error };
        }
        case 'datetime_context': {
            if (parsedArgs?.place || parsedArgs?.location) {
                return await dispatchRemoteMcpTool('datetime_context', parsedArgs);
            }
            const res = executeDatetimeContext(parsedArgs?.timezone, parsedArgs?.operation);
            return { tool: 'datetime_context', success: res.success, output: res.data };
        }
        case 'context7_docs':
        case 'resolve-library-id':
        case 'query-docs':
        case 'deepwiki_ask':
        case 'ask_wiki_question':
        case 'read_wiki_structure':
        case 'read_wiki_contents':
        case 'dictionary_lookup':
        case 'currency_fx':
        case 'package_registry_lookup':
        case 'science_literature_lookup': {
            return await dispatchRemoteMcpTool(name, parsedArgs);
        }
        case 'session_memory': {
            const res = executeSessionMemory(
                parsedArgs?.query || parsedArgs?.raw || '',
                context.conversationHistory || [],
                context.attachments || []
            );
            return { tool: 'session_memory', success: res.success, output: res.matches };
        }
        case 'web_search': {
            const query = parsedArgs?.query || parsedArgs?.raw || '';
            try {
                const mcpRes = await fetch('/api/search', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        jsonrpc: '2.0',
                        id: `mcp_search_${Date.now()}`,
                        method: 'tools/call',
                        params: { name: 'web_search', arguments: { query, limit: Number(parsedArgs?.limit) || 8 } }
                    })
                }).then(r => r.json()).catch(e => ({ isError: true, error: String(e?.message || e) }));
                const contentText = mcpRes?.result?.content?.[0]?.text || mcpRes?.content?.[0]?.text || '';
                let parsedResults = mcpRes?.results || [];
                if (!parsedResults.length && contentText) {
                    try {
                        const decoded = JSON.parse(contentText);
                        if (Array.isArray(decoded)) parsedResults = decoded;
                    } catch (_) {}
                }
                const isErr = Boolean(mcpRes?.isError || mcpRes?.result?.isError || mcpRes?.error);
                return {
                    tool: 'web_search',
                    success: !isErr,
                    output: parsedResults.length ? parsedResults : (contentText || mcpRes?.error || [])
                };
            } catch (err) {
                return { tool: 'web_search', success: false, output: String(err?.message || err) };
            }
        }
        case 'web_fetch': {
            const url = parsedArgs?.url || parsedArgs?.raw || '';
            try {
                const mcpRes = await fetch('/api/search', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        jsonrpc: '2.0',
                        id: `mcp_fetch_${Date.now()}`,
                        method: 'tools/call',
                        params: { name: 'web_fetch', arguments: { url } }
                    })
                }).then(r => r.json()).catch(e => ({ isError: true, error: String(e?.message || e) }));
                const contentText = mcpRes?.result?.content?.[0]?.text || mcpRes?.content?.[0]?.text || mcpRes?.content || mcpRes?.markdown || '';
                const isErr = Boolean(mcpRes?.isError || mcpRes?.result?.isError || mcpRes?.error || !contentText);
                return {
                    tool: 'web_fetch',
                    success: !isErr,
                    output: contentText || mcpRes?.error || ''
                };
            } catch (err) {
                return { tool: 'web_fetch', success: false, output: String(err?.message || err) };
            }
        }
        default:
            return {
                tool: name,
                success: false,
                output: `Unknown tool: ${name}`
            };
    }
}

/**
 * Executes a list of planned tool calls in parallel and returns structured results.
 */
export async function runAgenticToolLoop(toolCalls = [], context = {}) {
    const calls = (Array.isArray(toolCalls) ? toolCalls : []).slice(0, 6);
    if (!calls.length) return [];
    return await Promise.all(calls.map(call => {
        const name = String(call?.name || call?.function?.name || call?.tool || '').trim();
        const args = call?.arguments ?? call?.args ?? call?.function?.arguments ?? {};
        return dispatchToolCall(name, args, context);
    }));
}
