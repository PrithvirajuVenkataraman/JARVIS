import { parseFixedUtcOffset, formatClockFromFixedOffset, tryFormatValidIanaZone } from './integrations/clock.js';
import { mcpInputError } from './integrations/tool-definitions.js';
import { computeMusicTheory } from './integrations/music-theory.js';
import { evaluateArithmetic } from './arithmetic.js';
import { callLLM } from './api-client.js';
import { PartitionedIVFIndex } from './storage.js';
/**
 * Tool schemas provided to OpenAI/Groq compatible chat completions API.
 */
export { AGENTIC_TOOL_DEFINITIONS } from './integrations/tool-definitions.js';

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
    const now = new Date();
    const tz = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const offset = parseFixedUtcOffset(tz);
    const clock = offset ? formatClockFromFixedOffset(now, offset) : tryFormatValidIanaZone(tz, now);
    if (!clock) return { success: false, data: { error: 'Invalid timezone.' } };
    return { success: true, data: { ...clock, timestamp: now.getTime(), operation: operation || 'current_time' } };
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

async function dispatchRemoteMcpTool(toolName, args, webMode) {
    try {
        const id = `mcp_${toolName}_${globalThis.crypto.randomUUID()}`;
        const response = await fetch('/api/search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(30000),
            body: JSON.stringify({
                jsonrpc: '2.0',
                id, webMode,
                method: 'tools/call',
                params: { name: toolName, arguments: args }
            })
        });
        const mcpRes = await response.json();
        if (mcpRes?.jsonrpc && (mcpRes.jsonrpc !== '2.0' || mcpRes.id !== id)) throw Error('Mismatched MCP response.');
        const resultObj = mcpRes?.result || mcpRes || {};
        const contentText = resultObj.content?.[0]?.text || resultObj.markdown || (typeof resultObj.content === 'string' ? resultObj.content : '');
        let parsed = contentText;
        if (toolName !== 'web_fetch' && contentText && (contentText.startsWith('{') || contentText.startsWith('['))) {
            try { parsed = JSON.parse(contentText); } catch { /* Keep raw text */ }
        }
        const output = resultObj.structuredContent ?? resultObj.results ?? parsed;
        const isErr = Boolean(!response.ok || resultObj.isError || mcpRes?.error || !output);
        return {
            tool: toolName,
            success: !isErr,
            output: output || mcpRes?.error?.message || mcpRes?.error || '',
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

    const webMode = String(context.webMode || globalThis.getTurnWebMode?.() || globalThis.getWebSearchMode?.() || 'auto').trim().toLowerCase();
    if (!['session_memory', 'code_interpreter', 'knowledge_lookup'].includes(name)) {
        if (name === 'web_search' && parsedArgs?.raw) parsedArgs = { query: parsedArgs.raw };
        if (name === 'web_fetch' && parsedArgs?.raw) parsedArgs = { url: parsedArgs.raw };
        const error = mcpInputError(name, parsedArgs, webMode);
        if (error) return { tool: name, success: false, output: error };
    }
    switch (name) {
        case 'music_theory': {
            try { return { tool: name, success: true, output: computeMusicTheory(parsedArgs) }; }
            catch (error) { return { tool: name, success: false, output: String(error.message) }; }
        }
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
                if (webMode === 'off') {
                    const { success, data } = executeDatetimeContext(parsedArgs.place || parsedArgs.location, parsedArgs.operation);
                    return { tool: name, success, output: data };
                }
                return await dispatchRemoteMcpTool(name, parsedArgs, webMode);
            }
            const res = executeDatetimeContext(parsedArgs?.timezone, parsedArgs?.operation);
            return { tool: 'datetime_context', success: res.success, output: res.data };
        }
        case 'web_fetch':
        case 'web_search':
        case 'integration_lookup':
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
            return await dispatchRemoteMcpTool(name, parsedArgs, webMode);
        }
        case 'session_memory': {
            const res = executeSessionMemory(
                parsedArgs?.query || parsedArgs?.raw || '',
                context.conversationHistory || [],
                context.attachments || []
            );
            return { tool: 'session_memory', success: res.success, output: res.matches };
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
