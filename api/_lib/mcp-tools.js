import { scanDlp } from '../../app/dlp-engine.js';
import { fetchWikipediaSummary, searchWikipediaArticles } from './instant-fact-layer.js';

export const CONTEXT7_MCP_URL = 'https://mcp.context7.com/mcp';
export const DEEPWIKI_MCP_URL = 'https://mcp.deepwiki.com/mcp';

const DEFAULT_ALLOWED_MCP_HOSTS = new Set([
    'mcp.context7.com',
    'mcp.deepwiki.com'
]);

const REMOTE_MCP_TIMEOUT_MS = 6000;
const PUBLIC_API_TIMEOUT_MS = 5000;
const MAX_CACHE_ENTRIES = 300;
const PLACE_TZ_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const placeTimezoneCache = new Map();

function getCacheEntry(cache, key, ttlMs) {
    if (!key) return null;
    const hit = cache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.cachedAt > ttlMs) {
        cache.delete(key);
        return null;
    }
    cache.delete(key);
    cache.set(key, hit);
    return hit.value;
}

function setCacheEntry(cache, key, value) {
    if (!key) return;
    if (cache.has(key)) cache.delete(key);
    else if (cache.size >= MAX_CACHE_ENTRIES) {
        const firstKey = cache.keys().next().value;
        cache.delete(firstKey);
    }
    cache.set(key, { value, cachedAt: Date.now() });
}

export function clearMcpToolCaches() {
    placeTimezoneCache.clear();
}

export const MCP_TOOL_DEFINITIONS = Object.freeze([
    {
        name: 'web_search',
        description: 'Searches the live web for verified facts, up-to-date documentation, official policies, and fresh information.',
        inputSchema: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'The search query to look up on the live web.'
                },
                limit: {
                    type: 'integer',
                    description: 'Maximum number of verified results to return (1-20, default 8).'
                }
            },
            required: ['query']
        }
    },
    {
        name: 'web_fetch',
        description: 'Fetches and converts a web page or article into clean markdown text using web crawler extraction.',
        inputSchema: {
            type: 'object',
            properties: {
                url: {
                    type: 'string',
                    description: 'The target URL to fetch and convert to markdown.'
                }
            },
            required: ['url']
        }
    },
    {
        name: 'datetime_context',
        description: 'Returns the exact current date and live local time for UTC, a specific IANA timezone, fixed UTC offset, or any geographic city/country/place.',
        inputSchema: {
            type: 'object',
            properties: {
                timezone: {
                    type: 'string',
                    description: 'Optional IANA timezone name (e.g., "UTC", "Asia/Kolkata", "America/New_York") or fixed offset (e.g., "UTC+5:30").'
                },
                place: {
                    type: 'string',
                    description: 'Optional city, state, or country name (e.g., "Tokyo", "London, Ontario", "Sao Paulo") to resolve local time dynamically.'
                },
                location: {
                    type: 'string',
                    description: 'Alias for place.'
                }
            }
        }
    },
    {
        name: 'context7_docs',
        description: 'Retrieves up-to-date, version-specific documentation and code examples for programming libraries and frameworks via the remote Context7 MCP server.',
        inputSchema: {
            type: 'object',
            properties: {
                libraryName: {
                    type: 'string',
                    description: 'Official library or framework name (e.g., "Next.js", "React", "FastAPI", "Tailwind CSS").'
                },
                libraryId: {
                    type: 'string',
                    description: 'Optional explicit Context7 library ID (e.g., "/vercel/next.js").'
                },
                query: {
                    type: 'string',
                    description: 'Specific technical documentation topic or API question.'
                },
                language: {
                    type: 'string',
                    description: 'Optional programming language filter (e.g., "TypeScript", "Python").'
                },
                version: {
                    type: 'string',
                    description: 'Optional library version string (e.g., "15", "4.0").'
                }
            },
            required: ['query']
        }
    },
    {
        name: 'deepwiki_ask',
        description: 'Queries public GitHub repository documentation, architecture, and source structure via the remote DeepWiki MCP server.',
        inputSchema: {
            type: 'object',
            properties: {
                repoName: {
                    oneOf: [
                        { type: 'string' },
                        { type: 'array', items: { type: 'string' } }
                    ],
                    description: 'GitHub repository (owner/repo or full GitHub URL).'
                },
                question: {
                    type: 'string',
                    description: 'Question about the repository codebase or architecture.'
                },
                mode: {
                    type: 'string',
                    enum: ['ask', 'structure', 'contents'],
                    description: 'Operation mode: ask a question, list wiki structure, or read wiki contents.'
                }
            },
            required: ['repoName']
        }
    },
    {
        name: 'dictionary_lookup',
        description: 'Looks up word definitions, phonetics, parts of speech, synonyms, examples, and etymology from free dictionary and Wiktionary APIs.',
        inputSchema: {
            type: 'object',
            properties: {
                word: {
                    type: 'string',
                    description: 'Word or short lexical term to define.'
                }
            },
            required: ['word']
        }
    },
    {
        name: 'currency_fx',
        description: 'Converts currencies and retrieves latest or historical FX exchange rates using zero-key Frankfurter ECB and Open Exchange Rate APIs.',
        inputSchema: {
            type: 'object',
            properties: {
                amount: {
                    type: 'number',
                    description: 'Amount to convert (default 1).'
                },
                from: {
                    type: 'string',
                    description: '3-letter ISO 4217 source currency code (e.g., "USD").'
                },
                to: {
                    type: 'string',
                    description: '3-letter ISO 4217 target currency code (e.g., "INR").'
                },
                date: {
                    type: 'string',
                    description: 'Optional historical date in YYYY-MM-DD format.'
                }
            },
            required: ['from', 'to']
        }
    },
    {
        name: 'package_registry_lookup',
        description: 'Retrieves latest version, license, repository, and metadata for npm or PyPI packages.',
        inputSchema: {
            type: 'object',
            properties: {
                ecosystem: {
                    type: 'string',
                    enum: ['npm', 'pypi'],
                    description: 'Target package registry ("npm" or "pypi").'
                },
                packageName: {
                    type: 'string',
                    description: 'Package identifier (including scoped npm names).'
                }
            },
            required: ['ecosystem', 'packageName']
        }
    },
    {
        name: 'science_literature_lookup',
        description: 'Searches CrossRef DOIs, NCBI PubMed citations, and Wikipedia reference summaries for scientific and scholarly lookups.',
        inputSchema: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'Topic, paper title, author, DOI, or PubMed ID query.'
                },
                source: {
                    type: 'string',
                    enum: ['auto', 'crossref', 'pubmed', 'wikipedia'],
                    description: 'Preferred scholarly database ("auto" queries CrossRef and PubMed/Wikipedia).'
                },
                doi: {
                    type: 'string',
                    description: 'Optional DOI identifier.'
                },
                pmid: {
                    type: 'string',
                    description: 'Optional PubMed ID.'
                },
                limit: {
                    type: 'integer',
                    description: 'Maximum results per provider (1-8, default 4).'
                }
            }
        }
    }
]);

function isPrivateOrLoopbackHost(hostname = '') {
    const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!h) return true;
    if (h === 'localhost' || h === '0.0.0.0' || h === '::1' || h.endsWith('.local') || h.endsWith('.internal')) return true;
    const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!ipv4) return false;
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
}

export function isAllowedRemoteMcpUrl(rawUrl, options = {}) {
    try {
        const parsed = new URL(String(rawUrl || '').trim());
        if (parsed.protocol !== 'https:') return false;
        if (isPrivateOrLoopbackHost(parsed.hostname) && !options.allowPrivateForTests) return false;
        if (options.allowAnyHttpsForTests) return true;
        const envExtra = String(process.env.JARVIS_ALLOWED_MCP_HOSTS || '')
            .split(/[,\s]+/)
            .map(s => s.trim().toLowerCase())
            .filter(Boolean);
        const allowed = new Set([...DEFAULT_ALLOWED_MCP_HOSTS, ...envExtra]);
        return allowed.has(parsed.hostname.toLowerCase());
    } catch {
        return false;
    }
}

export function parseMcpTransportPayload(rawText = '', contentType = '') {
    const text = String(rawText || '').trim();
    if (!text) return null;
    const isSse = String(contentType || '').toLowerCase().includes('text/event-stream')
        || /^event:\s*|^data:\s*/m.test(text);
    if (!isSse) {
        try {
            return JSON.parse(text);
        } catch {
            return null;
        }
    }

    const frames = [];
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const jsonPart = trimmed.slice(5).trim();
        if (!jsonPart || jsonPart === '[DONE]') continue;
        try {
            frames.push(JSON.parse(jsonPart));
        } catch {
            // Skip malformed heartbeat/partial SSE data lines.
        }
    }
    if (!frames.length) return null;
    return frames.findLast(frame => frame && (frame.result !== undefined || frame.error !== undefined)) || frames.at(-1);
}

async function fetchWithTimeout(url, init = {}, timeoutMs = PUBLIC_API_TIMEOUT_MS, fetchFn = globalThis.fetch) {
    if (typeof fetchFn !== 'function') {
        throw new Error('HTTP fetch implementation unavailable.');
    }
    const controller = new AbortController();
    const onParentAbort = () => controller.abort(init.signal?.reason);
    if (init.signal) {
        if (init.signal.aborted) {
            controller.abort(init.signal.reason);
        } else {
            init.signal.addEventListener('abort', onParentAbort, { once: true });
        }
    }
    const timer = setTimeout(() => controller.abort(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs);
    try {
        return await fetchFn(url, { ...init, signal: controller.signal });
    } finally {
        clearTimeout(timer);
        if (init.signal) init.signal.removeEventListener('abort', onParentAbort);
    }
}

function redactOutboundText(value = '') {
    const raw = String(value || '').trim();
    if (!raw) return '';
    try {
        return scanDlp(raw, { maskPii: true, redactCredentials: true }).sanitizedText;
    } catch {
        return raw;
    }
}

function extractTextFromMcpResult(result = {}) {
    if (!result || typeof result !== 'object') return '';
    if (typeof result.structuredContent?.result === 'string') return result.structuredContent.result.trim();
    const parts = Array.isArray(result.content) ? result.content : [];
    const texts = parts
        .map(item => (typeof item?.text === 'string' ? item.text.trim() : ''))
        .filter(Boolean);
    if (texts.length) return texts.join('\n\n');
    if (typeof result.result === 'string') return result.result.trim();
    return '';
}

export async function callRemoteMcpTool({
    serverUrl,
    toolName,
    args = {},
    timeoutMs = REMOTE_MCP_TIMEOUT_MS,
    fetchFn = globalThis.fetch,
    signal,
    allowAnyHttpsForTests = false,
    allowPrivateForTests = false
} = {}) {
    if (!isAllowedRemoteMcpUrl(serverUrl, { allowAnyHttpsForTests, allowPrivateForTests })) {
        return { isError: true, text: `Remote MCP server blocked or invalid: ${serverUrl}` };
    }
    const cleanTool = String(toolName || '').trim();
    if (!cleanTool) {
        return { isError: true, text: 'Remote MCP tool name is required.' };
    }

    const baseHeaders = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
    };

    const sendRpc = async (method, params, sessionId = '') => {
        const headers = sessionId ? { ...baseHeaders, 'mcp-session-id': sessionId } : baseHeaders;
        const response = await fetchWithTimeout(
            serverUrl,
            {
                method: 'POST',
                headers,
                signal,
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: `jarvis_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                    method,
                    params
                })
            },
            timeoutMs,
            fetchFn
        );
        const rawText = await response.text();
        const payload = parseMcpTransportPayload(rawText, response.headers?.get?.('content-type') || '');
        return { response, payload, rawText, sessionId: response.headers?.get?.('mcp-session-id') || sessionId };
    };

    try {
        let callRes = await sendRpc('tools/call', { name: cleanTool, arguments: args });
        if (!callRes.response.ok && [400, 404].includes(callRes.response.status)) {
            const initRes = await sendRpc('initialize', {
                protocolVersion: '2025-03-26',
                capabilities: {},
                clientInfo: { name: 'jarvis-assistant', version: '1.0.0' }
            });
            if (initRes.response.ok) {
                callRes = await sendRpc('tools/call', { name: cleanTool, arguments: args }, initRes.sessionId || '');
            }
        }

        if (!callRes.response.ok) {
            return {
                isError: true,
                status: callRes.response.status,
                text: `Remote MCP HTTP ${callRes.response.status}`
            };
        }
        if (callRes.payload?.error) {
            return {
                isError: true,
                text: String(callRes.payload.error.message || 'Remote MCP returned JSON-RPC error.')
            };
        }

        const result = callRes.payload?.result ?? callRes.payload ?? {};
        const text = extractTextFromMcpResult(result);
        return {
            isError: Boolean(result?.isError || !text),
            text: text || 'Remote MCP returned no textual content.',
            rawResult: result
        };
    } catch (err) {
        return {
            isError: true,
            text: String(err?.message || 'Remote MCP request failed.')
        };
    }
}

export async function listRemoteMcpTools({
    serverUrl,
    timeoutMs = REMOTE_MCP_TIMEOUT_MS,
    fetchFn = globalThis.fetch,
    signal,
    allowAnyHttpsForTests = false,
    allowPrivateForTests = false
} = {}) {
    if (!isAllowedRemoteMcpUrl(serverUrl, { allowAnyHttpsForTests, allowPrivateForTests })) {
        return { isError: true, tools: [], text: `Remote MCP server blocked or invalid: ${serverUrl}` };
    }
    try {
        const response = await fetchWithTimeout(
            serverUrl,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json, text/event-stream'
                },
                signal,
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: `jarvis_list_${Date.now()}`,
                    method: 'tools/list',
                    params: {}
                })
            },
            timeoutMs,
            fetchFn
        );
        const rawText = await response.text();
        const payload = parseMcpTransportPayload(rawText, response.headers?.get?.('content-type') || '');
        const tools = Array.isArray(payload?.result?.tools) ? payload.result.tools : [];
        return { isError: !response.ok || Boolean(payload?.error), tools };
    } catch (err) {
        return { isError: true, tools: [], text: String(err?.message || 'Remote MCP tools/list failed.') };
    }
}

export function extractTopContext7LibraryId(resolveText = '') {
    const raw = String(resolveText || '');
    if (!raw) return '';
    const lineMatch = raw.match(/Context7-compatible library ID:\s*(\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?)/i);
    if (lineMatch?.[1]) return lineMatch[1].trim();
    const slashMatch = raw.match(/(?:^|[\s`"'(])(\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?=$|[\s`"',)])/m);
    return slashMatch?.[1]?.trim() || '';
}

export async function executeContext7Docs(args = {}, options = {}) {
    const query = redactOutboundText(args.query || args.topic || args.question || '');
    const explicitId = String(args.libraryId || '').trim();
    const libraryName = redactOutboundText(args.libraryName || args.library || '');
    if (!query && !libraryName && !explicitId) {
        return { isError: true, text: 'A query or libraryName is required for Context7 documentation lookup.', sources: [] };
    }

    const mcpUrl = options.context7Url || CONTEXT7_MCP_URL;
    let targetLibraryId = explicitId;
    let resolveNote = '';

    if (!targetLibraryId) {
        if (!libraryName) {
            return { isError: true, text: 'Could not determine libraryName or libraryId for Context7.', sources: [] };
        }
        const resolved = await callRemoteMcpTool({
            serverUrl: mcpUrl,
            toolName: 'resolve-library-id',
            args: { libraryName, query: query || libraryName },
            timeoutMs: options.timeoutMs || REMOTE_MCP_TIMEOUT_MS,
            fetchFn: options.fetchFn,
            signal: options.signal,
            allowAnyHttpsForTests: options.allowAnyHttpsForTests,
            allowPrivateForTests: options.allowPrivateForTests
        });
        if (resolved.isError) {
            return { isError: true, text: resolved.text, sources: [] };
        }
        targetLibraryId = extractTopContext7LibraryId(resolved.text);
        resolveNote = resolved.text;
        if (!targetLibraryId) {
            return {
                isError: false,
                text: resolveNote.slice(0, 3200),
                libraryId: '',
                sources: [{ title: `Context7: ${libraryName}`, url: 'https://context7.com', snippet: resolveNote.slice(0, 280) }]
            };
        }
    }

    if (!query) {
        return {
            isError: false,
            libraryId: targetLibraryId,
            text: resolveNote ? resolveNote.slice(0, 3200) : `Resolved Context7 library ID: ${targetLibraryId}`,
            sources: [{
                title: `Context7 Docs (${targetLibraryId})`,
                url: `https://context7.com${targetLibraryId.startsWith('/') ? targetLibraryId : `/${targetLibraryId}`}`,
                snippet: (resolveNote || targetLibraryId).slice(0, 280)
            }]
        };
    }

    const queryArgs = {
        libraryId: targetLibraryId,
        query,
        ...(args.language ? { language: String(args.language).trim() } : {}),
        ...(args.version ? { version: String(args.version).trim() } : {})
    };
    const docs = await callRemoteMcpTool({
        serverUrl: mcpUrl,
        toolName: 'query-docs',
        args: queryArgs,
        timeoutMs: options.timeoutMs || REMOTE_MCP_TIMEOUT_MS,
        fetchFn: options.fetchFn,
        signal: options.signal,
        allowAnyHttpsForTests: options.allowAnyHttpsForTests,
        allowPrivateForTests: options.allowPrivateForTests
    });

    const trimmedDocs = String(docs.text || '').slice(0, 4800);
    const docsUrl = `https://context7.com${targetLibraryId.startsWith('/') ? targetLibraryId : `/${targetLibraryId}`}`;
    return {
        isError: docs.isError,
        libraryId: targetLibraryId,
        text: trimmedDocs,
        sources: docs.isError ? [] : [{
            title: `Context7 Docs: ${targetLibraryId}`,
            url: docsUrl,
            snippet: trimmedDocs.slice(0, 280)
        }]
    };
}

export function normalizeGitHubRepoName(raw = '') {
    const s = String(raw || '').trim();
    if (!s) return '';
    const urlMatch = s.match(/https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i);
    if (urlMatch) {
        const owner = urlMatch[1];
        const repo = urlMatch[2].replace(/\.git$/i, '');
        return `${owner}/${repo}`;
    }
    const slugMatch = s.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#].*)?$/);
    if (!slugMatch) return '';
    return `${slugMatch[1]}/${slugMatch[2]}`;
}

export async function executeDeepWiki(args = {}, options = {}) {
    const mode = String(args.mode || 'ask').trim().toLowerCase();
    const rawRepo = args.repoName ?? args.repo ?? '';
    const normalizedRepos = Array.isArray(rawRepo)
        ? rawRepo.map(normalizeGitHubRepoName).filter(Boolean).slice(0, 10)
        : normalizeGitHubRepoName(rawRepo);

    if (!normalizedRepos || (Array.isArray(normalizedRepos) && !normalizedRepos.length)) {
        return { isError: true, text: 'A valid GitHub repository in owner/repo format is required for DeepWiki.', sources: [] };
    }

    const primaryRepo = Array.isArray(normalizedRepos) ? normalizedRepos[0] : normalizedRepos;
    const mcpUrl = options.deepwikiUrl || DEEPWIKI_MCP_URL;
    let toolName = 'ask_wiki_question';
    let remoteArgs = {};

    if (mode === 'structure' || args._rawToolName === 'read_wiki_structure') {
        toolName = 'read_wiki_structure';
        remoteArgs = { repoName: primaryRepo };
    } else if (mode === 'contents' || args._rawToolName === 'read_wiki_contents') {
        toolName = 'read_wiki_contents';
        remoteArgs = { repoName: primaryRepo };
    } else {
        const question = redactOutboundText(args.question || args.query || '');
        if (!question) {
            toolName = 'read_wiki_structure';
            remoteArgs = { repoName: primaryRepo };
        } else {
            toolName = 'ask_wiki_question';
            remoteArgs = { repoName: normalizedRepos, question };
        }
    }

    const res = await callRemoteMcpTool({
        serverUrl: mcpUrl,
        toolName,
        args: remoteArgs,
        timeoutMs: options.timeoutMs || REMOTE_MCP_TIMEOUT_MS,
        fetchFn: options.fetchFn,
        signal: options.signal,
        allowAnyHttpsForTests: options.allowAnyHttpsForTests,
        allowPrivateForTests: options.allowPrivateForTests
    });

    const text = String(res.text || '').slice(0, 4800);
    return {
        isError: res.isError,
        repoName: normalizedRepos,
        toolUsed: toolName,
        text,
        sources: res.isError ? [] : [{
            title: `DeepWiki: ${primaryRepo}`,
            url: `https://deepwiki.com/${primaryRepo}`,
            snippet: text.slice(0, 280)
        }]
    };
}

function parseFixedUtcOffset(raw = '') {
    const m = String(raw || '').trim().match(/^(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?$/i);
    if (!m) return null;
    const sign = m[1] === '-' ? -1 : 1;
    const hours = Number(m[2]);
    const mins = Number(m[3] || 0);
    if (!Number.isInteger(hours) || !Number.isInteger(mins) || hours > 14 || mins >= 60) return null;
    const totalMinutes = sign * (hours * 60 + mins);
    const label = `${m[1]}${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
    return { totalMinutes, label: `UTC${label}` };
}

function formatClockFromFixedOffset(nowDate, offset) {
    const shifted = new Date(nowDate.getTime() + offset.totalMinutes * 60_000);
    const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(shifted);
    const date = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }).format(shifted);
    const time12 = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true, timeZone: 'UTC' }).format(shifted);
    const time24 = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'UTC' }).format(shifted);
    const formatted = `${weekday}, ${date} at ${time12} (${offset.label})`;
    return {
        formatted,
        time12,
        time24,
        date,
        weekday,
        iso: shifted.toISOString().replace('Z', offset.label.slice(3)),
        timezone: offset.label,
        utcOffset: offset.label.slice(3),
        utcFormatted: new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeStyle: 'long', timeZone: 'UTC' }).format(nowDate)
    };
}

function formatClockForIanaTimezone(nowDate, tz) {
    const dtf = new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeStyle: 'long', timeZone: tz });
    const resolvedTz = dtf.resolvedOptions().timeZone || tz;
    const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: resolvedTz }).format(nowDate);
    const date = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: resolvedTz }).format(nowDate);
    const time12 = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true, timeZone: resolvedTz }).format(nowDate);
    const time24 = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: resolvedTz }).format(nowDate);
    let utcOffset = '';
    try {
        const offsetPart = new Intl.DateTimeFormat('en-US', { timeZone: resolvedTz, timeZoneName: 'longOffset' })
            .formatToParts(nowDate)
            .find(p => p.type === 'timeZoneName')?.value || '';
        utcOffset = offsetPart;
    } catch {
        utcOffset = '';
    }
    return {
        formatted: dtf.format(nowDate),
        time12,
        time24,
        date,
        weekday,
        iso: nowDate.toISOString(),
        timezone: resolvedTz,
        utcOffset,
        utcFormatted: new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeStyle: 'long', timeZone: 'UTC' }).format(nowDate),
        year: nowDate.getUTCFullYear()
    };
}

function tryFormatValidIanaZone(candidate, nowDate) {
    const tz = String(candidate || '').trim();
    if (!tz) return null;
    try {
        return formatClockForIanaTimezone(nowDate, tz);
    } catch {
        return null;
    }
}

function cleanPlaceCandidate(raw = '') {
    return String(raw || '')
        .replace(/^(?:in|at|for|of|near)\s+/i, '')
        .replace(/\b(?:right\s+now|currently|today|at\s+the\s+moment|now|please|pls|local\s+time)\b/gi, '')
        .replace(/[?!.]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function scorePlaceCandidate(item, primaryName, qualifierTokens = []) {
    let score = Number(item?.population || 0) > 0 ? Math.log10(Number(item.population)) : 0;
    const itemName = String(item?.name || '').toLowerCase();
    const admin1 = String(item?.admin1 || '').toLowerCase();
    const country = String(item?.country || '').toLowerCase();
    const countryCode = String(item?.country_code || '').toLowerCase();
    if (itemName === primaryName.toLowerCase()) score += 8;
    for (const q of qualifierTokens) {
        if (!q) continue;
        if (country === q || countryCode === q || admin1 === q) score += 20;
        else if (country.includes(q) || admin1.includes(q)) score += 12;
    }
    if (item?.feature_code && /^PPLC$/i.test(item.feature_code)) score += 2;
    return score;
}

export async function resolvePlaceTimezone(placeQuery, options = {}) {
    const clean = cleanPlaceCandidate(placeQuery);
    if (!clean) return null;
    const cacheKey = clean.toLowerCase();
    const cached = getCacheEntry(placeTimezoneCache, cacheKey, PLACE_TZ_CACHE_TTL_MS);
    if (cached) return cached;

    const fetchFn = options.fetchFn || globalThis.fetch;
    if (typeof fetchFn !== 'function') return null;

    const commaParts = clean.split(',').map(p => p.trim()).filter(Boolean);
    const primaryName = commaParts[0] || clean;
    const qualifierTokens = commaParts.slice(1).map(s => s.toLowerCase());

    const queryOpenMeteoGeo = async (nameQuery) => {
        const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(nameQuery)}&count=8&language=en&format=json`;
        const resp = await fetchWithTimeout(url, { headers: { Accept: 'application/json' }, signal: options.signal }, PUBLIC_API_TIMEOUT_MS, fetchFn).catch(() => null);
        if (!resp?.ok) return [];
        const data = await resp.json().catch(() => null);
        return Array.isArray(data?.results) ? data.results : [];
    };

    let candidates = await queryOpenMeteoGeo(primaryName);
    if (!candidates.length && commaParts.length > 1) {
        candidates = await queryOpenMeteoGeo(clean);
    }

    const withTz = candidates.filter(c => typeof c?.timezone === 'string' && c.timezone.trim());
    if (withTz.length) {
        withTz.sort((a, b) => scorePlaceCandidate(b, primaryName, qualifierTokens) - scorePlaceCandidate(a, primaryName, qualifierTokens));
        const best = withTz[0];
        const label = [best.name, best.admin1, best.country].filter((v, idx, arr) => v && arr.indexOf(v) === idx).join(', ');
        const resolved = {
            name: label || clean,
            timezone: String(best.timezone).trim(),
            latitude: Number(best.latitude),
            longitude: Number(best.longitude),
            countryCode: String(best.country_code || '').trim(),
            provider: 'Open-Meteo Geocoding'
        };
        setCacheEntry(placeTimezoneCache, cacheKey, resolved);
        return resolved;
    }

    // Fallback: OpenStreetMap Nominatim -> coordinates -> Open-Meteo timezone=auto
    const nomUrl = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(clean)}&format=jsonv2&limit=1&addressdetails=1`;
    const nomResp = await fetchWithTimeout(
        nomUrl,
        { headers: { Accept: 'application/json', 'User-Agent': 'JarvisAssistant/1.0' }, signal: options.signal },
        PUBLIC_API_TIMEOUT_MS,
        fetchFn
    ).catch(() => null);
    if (nomResp?.ok) {
        const nomList = await nomResp.json().catch(() => []);
        const first = Array.isArray(nomList) ? nomList[0] : null;
        const lat = Number(first?.lat);
        const lon = Number(first?.lon);
        if (Number.isFinite(lat) && Number.isFinite(lon)) {
            const tzUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m&timezone=auto`;
            const tzResp = await fetchWithTimeout(tzUrl, { headers: { Accept: 'application/json' }, signal: options.signal }, PUBLIC_API_TIMEOUT_MS, fetchFn).catch(() => null);
            const tzData = tzResp?.ok ? await tzResp.json().catch(() => null) : null;
            if (typeof tzData?.timezone === 'string' && tzData.timezone.trim()) {
                const addr = first?.address || {};
                const placeName = [addr.city || addr.town || addr.state || first.name, addr.country].filter(Boolean).join(', ') || first.display_name || clean;
                const resolved = {
                    name: placeName,
                    timezone: tzData.timezone.trim(),
                    latitude: lat,
                    longitude: lon,
                    countryCode: String(addr.country_code || '').toUpperCase(),
                    provider: 'OpenStreetMap Nominatim + Open-Meteo'
                };
                setCacheEntry(placeTimezoneCache, cacheKey, resolved);
                return resolved;
            }
        }
    }

    return null;
}

export async function executeDatetimeContextTool(args = {}, options = {}) {
    const nowDate = options.now instanceof Date ? options.now : new Date();
    const rawPlace = cleanPlaceCandidate(args.place || args.location || '');
    const rawTz = String(args.timezone || '').trim();

    if (rawPlace) {
        const offsetFromPlace = parseFixedUtcOffset(rawPlace);
        if (offsetFromPlace) {
            return {
                isError: false,
                clock: {
                    ...formatClockFromFixedOffset(nowDate, offsetFromPlace),
                    requestedPlace: rawPlace,
                    resolvedPlace: offsetFromPlace.label
                },
                sources: []
            };
        }
        // Check if caller passed an IANA zone inside place or abbreviation (e.g., "Asia/Tokyo" or "UTC")
        if (rawPlace.includes('/') || /^[A-Z]{2,5}$/.test(rawPlace)) {
            const direct = tryFormatValidIanaZone(rawPlace, nowDate);
            if (direct) {
                return {
                    isError: false,
                    clock: { ...direct, requestedPlace: rawPlace, resolvedPlace: direct.timezone },
                    sources: []
                };
            }
        }

        if (options.allowRemoteGeo !== false) {
            const resolved = await resolvePlaceTimezone(rawPlace, options);
            if (resolved?.timezone) {
                const formattedClock = tryFormatValidIanaZone(resolved.timezone, nowDate);
                if (formattedClock) {
                    return {
                        isError: false,
                        clock: {
                            ...formattedClock,
                            requestedPlace: rawPlace,
                            resolvedPlace: resolved.name,
                            latitude: resolved.latitude,
                            longitude: resolved.longitude,
                            provider: resolved.provider
                        },
                        sources: [{
                            title: `Live Local Time: ${resolved.name} (${formattedClock.timezone})`,
                            url: `https://www.openstreetmap.org/?mlat=${resolved.latitude}&mlon=${resolved.longitude}`,
                            snippet: `${formattedClock.formatted}${formattedClock.utcOffset ? ` [${formattedClock.utcOffset}]` : ''}`
                        }]
                    };
                }
            }
        }

        return {
            isError: true,
            text: `Could not resolve a timezone for "${rawPlace}".`,
            sources: []
        };
    }

    const tzCandidate = rawTz || 'UTC';
    const fixed = parseFixedUtcOffset(tzCandidate);
    if (fixed) {
        return {
            isError: false,
            clock: formatClockFromFixedOffset(nowDate, fixed),
            sources: []
        };
    }
    const direct = tryFormatValidIanaZone(tzCandidate, nowDate) || formatClockForIanaTimezone(nowDate, 'UTC');
    return {
        isError: false,
        clock: direct,
        sources: []
    };
}

function stripHtmlTags(raw = '') {
    return String(raw || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

export async function executeDictionaryLookup(args = {}, options = {}) {
    const rawWord = String(args.word || args.term || args.query || '').trim().replace(/^["']|["']$/g, '');
    if (!rawWord) {
        return { isError: true, text: 'A word is required for dictionary_lookup.', sources: [] };
    }

    const fetchFn = options.fetchFn || globalThis.fetch;
    const encoded = encodeURIComponent(rawWord.toLowerCase());
    const result = {
        word: rawWord,
        phonetic: '',
        origin: '',
        meanings: [],
        sourceUrls: []
    };

    const dictResp = await fetchWithTimeout(
        `https://api.dictionaryapi.dev/api/v2/entries/en/${encoded}`,
        { headers: { Accept: 'application/json', 'User-Agent': 'JarvisAssistant/1.0' }, signal: options.signal },
        PUBLIC_API_TIMEOUT_MS,
        fetchFn
    ).catch(() => null);

    if (dictResp?.ok) {
        const entries = await dictResp.json().catch(() => []);
        const first = Array.isArray(entries) ? entries[0] : null;
        if (first) {
            result.word = first.word || rawWord;
            result.phonetic = first.phonetic || (Array.isArray(first.phonetics) ? first.phonetics.find(p => p?.text)?.text : '') || '';
            result.origin = String(first.origin || '').trim();
            const rawMeanings = Array.isArray(first.meanings) ? first.meanings : [];
            result.meanings = rawMeanings.slice(0, 4).map(m => ({
                partOfSpeech: m.partOfSpeech || '',
                definitions: (Array.isArray(m.definitions) ? m.definitions : []).slice(0, 3).map(d => ({
                    definition: d.definition || '',
                    example: d.example || ''
                })),
                synonyms: Array.isArray(m.synonyms) ? m.synonyms.slice(0, 6) : [],
                antonyms: Array.isArray(m.antonyms) ? m.antonyms.slice(0, 6) : []
            }));
            if (Array.isArray(first.sourceUrls)) {
                result.sourceUrls.push(...first.sourceUrls.slice(0, 2));
            }
        }
    }

    if (!result.meanings.length || !result.origin) {
        const wiktResp = await fetchWithTimeout(
            `https://en.wiktionary.org/api/rest_v1/page/definition/${encodeURIComponent(rawWord)}`,
            { headers: { Accept: 'application/json', 'User-Agent': 'JarvisAssistant/1.0' }, signal: options.signal },
            PUBLIC_API_TIMEOUT_MS,
            fetchFn
        ).catch(() => null);
        if (wiktResp?.ok) {
            const wiktData = await wiktResp.json().catch(() => null);
            const enBlocks = Array.isArray(wiktData?.en) ? wiktData.en : [];
            if (!result.meanings.length && enBlocks.length) {
                result.meanings = enBlocks.slice(0, 4).map(b => ({
                    partOfSpeech: b.partOfSpeech || '',
                    definitions: (Array.isArray(b.definitions) ? b.definitions : []).slice(0, 3).map(d => ({
                        definition: stripHtmlTags(d.definition || ''),
                        example: Array.isArray(d.examples) && d.examples[0] ? stripHtmlTags(d.examples[0]) : ''
                    })).filter(d => d.definition),
                    synonyms: [],
                    antonyms: []
                }));
            }
            if (enBlocks.length) {
                result.sourceUrls.push(`https://en.wiktionary.org/wiki/${encodeURIComponent(rawWord)}`);
            }
        }
        if (!result.origin) {
            const etyResp = await fetchWithTimeout(
                `https://en.wiktionary.org/w/api.php?action=query&prop=extracts&explaintext=true&titles=${encoded}&format=json&exchars=1600`,
                { headers: { Accept: 'application/json', 'User-Agent': 'JarvisAssistant/1.0 (https://jarvisjr.vercel.app)' }, signal: options.signal },
                PUBLIC_API_TIMEOUT_MS,
                fetchFn
            ).catch(() => null);
            if (etyResp?.ok) {
                const etyData = await etyResp.json().catch(() => null);
                const pageExtract = Object.values(etyData?.query?.pages || {})[0]?.extract || '';
                const etyMatch = pageExtract.match(/===\s*Etymology[^=]*===\s*([\s\S]{1,500}?)(?=\n===|\n==|$)/i)?.[1]?.trim();
                if (etyMatch) result.origin = etyMatch;
            }
        }
    }

    if (!result.meanings.length) {
        return {
            isError: true,
            text: `No dictionary entry found for "${rawWord}".`,
            sources: []
        };
    }

    const sources = result.sourceUrls.length
        ? [{ title: `Dictionary / Wiktionary: ${result.word}`, url: result.sourceUrls[0], snippet: result.meanings[0]?.definitions?.[0]?.definition || '' }]
        : [{ title: `Free Dictionary API: ${result.word}`, url: `https://en.wiktionary.org/wiki/${encodeURIComponent(rawWord)}`, snippet: result.meanings[0]?.definitions?.[0]?.definition || '' }];

    return {
        isError: false,
        data: result,
        text: JSON.stringify(result, null, 2),
        sources
    };
}

export async function executeCurrencyFx(args = {}, options = {}) {
    const from = String(args.from || args.base || '').trim().toUpperCase();
    const to = String(args.to || args.target || args.symbols || '').trim().toUpperCase();
    const amountRaw = args.amount === undefined || args.amount === null || args.amount === '' ? 1 : Number(args.amount);
    const date = String(args.date || '').trim();

    if (!/^[A-Z]{3}$/.test(from) || !/^[A-Z]{3}$/.test(to)) {
        return { isError: true, text: 'Valid 3-letter ISO currency codes (from, to) are required.', sources: [] };
    }
    if (!Number.isFinite(amountRaw) || amountRaw < 0) {
        return { isError: true, text: 'Amount must be a non-negative finite number.', sources: [] };
    }
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return { isError: true, text: 'Historical date must use YYYY-MM-DD format.', sources: [] };
    }

    if (from === to) {
        const result = { amount: amountRaw, from, to, rate: 1, converted: amountRaw, date: new Date().toISOString().slice(0, 10), provider: 'Identity' };
        return { isError: false, data: result, text: JSON.stringify(result, null, 2), sources: [] };
    }

    const fetchFn = options.fetchFn || globalThis.fetch;
    const frankPath = date ? date : 'latest';
    const frankUrls = [
        `https://api.frankfurter.app/${frankPath}?amount=${encodeURIComponent(String(amountRaw))}&from=${from}&to=${to}`,
        `https://api.frankfurter.dev/v1/${frankPath}?base=${from}&symbols=${to}`
    ];

    for (let idx = 0; idx < frankUrls.length; idx++) {
        const resp = await fetchWithTimeout(frankUrls[idx], { headers: { Accept: 'application/json' }, signal: options.signal }, PUBLIC_API_TIMEOUT_MS, fetchFn).catch(() => null);
        if (!resp?.ok) continue;
        const data = await resp.json().catch(() => null);
        const val = Number(data?.rates?.[to]);
        if (Number.isFinite(val)) {
            const converted = idx === 0 ? val : Number((val * amountRaw).toFixed(4));
            const rate = idx === 0 && amountRaw > 0 ? Number((val / amountRaw).toFixed(6)) : val;
            const result = {
                amount: amountRaw,
                from,
                to,
                rate,
                converted,
                date: String(data?.date || ''),
                provider: 'Frankfurter / European Central Bank'
            };
            return {
                isError: false,
                data: result,
                text: JSON.stringify(result, null, 2),
                sources: [{ title: `ECB FX Rate (${from} -> ${to})`, url: 'https://www.frankfurter.app/', snippet: `${amountRaw} ${from} = ${converted} ${to} (as of ${result.date})` }]
            };
        }
    }

    // Fallback for non-ECB world currencies when not historical
    if (!date) {
        const openResp = await fetchWithTimeout(`https://open.er-api.com/v6/latest/${from}`, { headers: { Accept: 'application/json' }, signal: options.signal }, PUBLIC_API_TIMEOUT_MS, fetchFn).catch(() => null);
        if (openResp?.ok) {
            const openData = await openResp.json().catch(() => null);
            const rate = Number(openData?.rates?.[to]);
            if (openData?.result === 'success' && Number.isFinite(rate)) {
                const converted = Number((rate * amountRaw).toFixed(4));
                const result = {
                    amount: amountRaw,
                    from,
                    to,
                    rate,
                    converted,
                    date: String(openData?.time_last_update_utc || '').slice(0, 16),
                    provider: 'ExchangeRate-API Open Access'
                };
                return {
                    isError: false,
                    data: result,
                    text: JSON.stringify(result, null, 2),
                    sources: [{ title: `FX Rate (${from} -> ${to})`, url: 'https://www.exchangerate-api.com/', snippet: `${amountRaw} ${from} = ${converted} ${to}` }]
                };
            }
        }
    }

    return {
        isError: true,
        text: `Exchange rate unavailable for ${from} to ${to}${date ? ` on ${date}` : ''}.`,
        sources: []
    };
}

export async function executePackageRegistryLookup(args = {}, options = {}) {
    const ecosystem = String(args.ecosystem || args.registry || '').trim().toLowerCase();
    const packageName = String(args.packageName || args.package || args.name || '').trim();
    if (!['npm', 'pypi'].includes(ecosystem) || !packageName) {
        return { isError: true, text: 'Valid ecosystem ("npm" or "pypi") and packageName are required.', sources: [] };
    }
    const fetchFn = options.fetchFn || globalThis.fetch;

    if (ecosystem === 'npm') {
        if (!/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i.test(packageName)) {
            return { isError: true, text: `Invalid npm package name: "${packageName}".`, sources: [] };
        }
        const encoded = encodeURIComponent(packageName).replace(/^%40/, '@').replace(/%2F/i, '%2F');
        const url = `https://registry.npmjs.org/${packageName.startsWith('@') ? `@${encodeURIComponent(packageName.slice(1))}` : encoded}`;
        const resp = await fetchWithTimeout(
            url,
            { headers: { Accept: 'application/vnd.npm.install-v1+json, application/json', 'User-Agent': 'JarvisAssistant/1.0' }, signal: options.signal },
            PUBLIC_API_TIMEOUT_MS,
            fetchFn
        ).catch(() => null);
        if (!resp?.ok) {
            return { isError: true, text: `npm package "${packageName}" not found (HTTP ${resp?.status || 'network_error'}).`, sources: [] };
        }
        const data = await resp.json().catch(() => null);
        const latestVersion = String(data?.['dist-tags']?.latest || '').trim();
        let latestMeta = (latestVersion && data?.versions?.[latestVersion]) || {};
        if (latestVersion && (!latestMeta.description || !latestMeta.license)) {
            const verResp = await fetchWithTimeout(
                `${url}/${encodeURIComponent(latestVersion)}`,
                { headers: { Accept: 'application/json', 'User-Agent': 'JarvisAssistant/1.0' }, signal: options.signal },
                PUBLIC_API_TIMEOUT_MS,
                fetchFn
            ).catch(() => null);
            if (verResp?.ok) {
                const verJson = await verResp.json().catch(() => null);
                if (verJson && typeof verJson === 'object') latestMeta = { ...latestMeta, ...verJson };
            }
        }
        const repoRaw = typeof latestMeta.repository === 'string' ? latestMeta.repository : (latestMeta.repository?.url || data?.repository?.url || '');
        const result = {
            ecosystem: 'npm',
            name: data?.name || packageName,
            latestVersion,
            description: String(latestMeta.description || data?.description || '').trim(),
            license: String(latestMeta.license || data?.license || '').trim(),
            homepage: String(latestMeta.homepage || data?.homepage || '').trim(),
            repository: String(repoRaw || '').replace(/^git\+/, '').replace(/\.git$/, ''),
            modified: String(data?.modified || '').trim()
        };
        const pkgUrl = `https://www.npmjs.com/package/${packageName}`;
        return {
            isError: false,
            data: result,
            text: JSON.stringify(result, null, 2),
            sources: [{ title: `npm: ${result.name}@${result.latestVersion}`, url: pkgUrl, snippet: result.description || `Latest npm version: ${result.latestVersion}` }]
        };
    }

    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(packageName)) {
        return { isError: true, text: `Invalid PyPI package name: "${packageName}".`, sources: [] };
    }
    const resp = await fetchWithTimeout(
        `https://pypi.org/pypi/${encodeURIComponent(packageName)}/json`,
        { headers: { Accept: 'application/json', 'User-Agent': 'JarvisAssistant/1.0' }, signal: options.signal },
        PUBLIC_API_TIMEOUT_MS,
        fetchFn
    ).catch(() => null);
    if (!resp?.ok) {
        return { isError: true, text: `PyPI package "${packageName}" not found (HTTP ${resp?.status || 'network_error'}).`, sources: [] };
    }
    const data = await resp.json().catch(() => null);
    const info = data?.info || {};
    const result = {
        ecosystem: 'pypi',
        name: String(info.name || packageName).trim(),
        latestVersion: String(info.version || '').trim(),
        description: String(info.summary || '').trim(),
        license: String(info.license || info.license_expression || '').trim(),
        requiresPython: String(info.requires_python || '').trim(),
        homepage: String(info.home_page || info.project_urls?.Homepage || info.package_url || '').trim(),
        author: String(info.author || info.author_email || '').trim()
    };
    const pkgUrl = `https://pypi.org/project/${encodeURIComponent(result.name)}/`;
    return {
        isError: false,
        data: result,
        text: JSON.stringify(result, null, 2),
        sources: [{ title: `PyPI: ${result.name} ${result.latestVersion}`, url: pkgUrl, snippet: result.description || `Latest PyPI version: ${result.latestVersion}` }]
    };
}

function normalizeDoi(raw = '') {
    const cleaned = String(raw || '').trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').replace(/^doi:\s*/i, '');
    return /^10\.\d{4,9}\/[^\s"<>]+$/i.test(cleaned) ? cleaned : '';
}

function clampLimit(val, fallback = 4) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(1, Math.min(8, Math.floor(n)));
}

export async function executeScienceLiteratureLookup(args = {}, options = {}) {
    const query = redactOutboundText(args.query || '');
    const explicitDoi = normalizeDoi(args.doi || (query.match(/\b10\.\d{4,9}\/[^\s,;)]+/i)?.[0] || ''));
    const explicitPmid = String(args.pmid || (query.match(/\bPMID\s*[:#]?\s*(\d{5,10})\b/i)?.[1] || '')).replace(/\D/g, '');
    const sourcePref = String(args.source || 'auto').trim().toLowerCase();
    const limit = clampLimit(args.limit, 4);

    if (!query && !explicitDoi && !explicitPmid) {
        return { isError: true, text: 'A query, doi, or pmid is required for science_literature_lookup.', sources: [] };
    }

    const fetchFn = options.fetchFn || globalThis.fetch;
    const headers = { Accept: 'application/json', 'User-Agent': 'JarvisAssistant/1.0 (https://jarvisjr.vercel.app)' };
    const entries = [];
    const sources = [];

    const runCrossRef = async () => {
        if (explicitDoi) {
            const resp = await fetchWithTimeout(`https://api.crossref.org/works/${encodeURIComponent(explicitDoi)}`, { headers, signal: options.signal }, 5500, fetchFn).catch(() => null);
            const item = resp?.ok ? (await resp.json().catch(() => null))?.message : null;
            if (item?.DOI) {
                const title = Array.isArray(item.title) ? item.title[0] : (item.title || item.DOI);
                const authors = Array.isArray(item.author) ? item.author.slice(0, 4).map(a => [a.given, a.family].filter(Boolean).join(' ')).join(', ') : '';
                const year = item.published?.['date-parts']?.[0]?.[0] || '';
                const journal = Array.isArray(item['container-title']) ? item['container-title'][0] : '';
                const url = item.URL || `https://doi.org/${item.DOI}`;
                entries.push({ provider: 'CrossRef', doi: item.DOI, title, authors, journal, year, citations: item['is-referenced-by-count'] ?? null, url });
                sources.push({ title: `${title}${year ? ` (${year})` : ''}`, url, snippet: [authors, journal, `DOI: ${item.DOI}`].filter(Boolean).join(' — ') });
            }
            return;
        }
        const crUrl = `https://api.crossref.org/works?query=${encodeURIComponent(query)}&rows=${limit}&select=DOI,title,author,published,container-title,is-referenced-by-count,URL`;
        const resp = await fetchWithTimeout(crUrl, { headers, signal: options.signal }, 5500, fetchFn).catch(() => null);
        const items = resp?.ok ? ((await resp.json().catch(() => null))?.message?.items || []) : [];
        for (const item of items) {
            const title = Array.isArray(item.title) ? item.title[0] : '';
            if (!title) continue;
            const authors = Array.isArray(item.author) ? item.author.slice(0, 3).map(a => [a.given, a.family].filter(Boolean).join(' ')).join(', ') : '';
            const year = item.published?.['date-parts']?.[0]?.[0] || '';
            const journal = Array.isArray(item['container-title']) ? item['container-title'][0] : '';
            const url = item.URL || `https://doi.org/${item.DOI}`;
            entries.push({ provider: 'CrossRef', doi: item.DOI, title, authors, journal, year, citations: item['is-referenced-by-count'] ?? null, url });
            sources.push({ title: `${title}${year ? ` (${year})` : ''}`, url, snippet: [authors, journal, `DOI: ${item.DOI}`].filter(Boolean).join(' — ') });
        }
    };

    const runPubMed = async () => {
        let ids = explicitPmid ? [explicitPmid] : [];
        if (!ids.length && query) {
            const searchUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&retmode=json&retmax=${limit}&term=${encodeURIComponent(query)}`;
            const sResp = await fetchWithTimeout(searchUrl, { headers, signal: options.signal }, 5000, fetchFn).catch(() => null);
            const sData = sResp?.ok ? await sResp.json().catch(() => null) : null;
            ids = Array.isArray(sData?.esearchresult?.idlist) ? sData.esearchresult.idlist.slice(0, limit) : [];
        }
        if (!ids.length) return;
        const sumUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&retmode=json&id=${encodeURIComponent(ids.join(','))}`;
        const sumResp = await fetchWithTimeout(sumUrl, { headers, signal: options.signal }, 5000, fetchFn).catch(() => null);
        const sumData = sumResp?.ok ? await sumResp.json().catch(() => null) : null;
        for (const pmid of ids) {
            const rec = sumData?.result?.[pmid];
            if (!rec?.title) continue;
            const authors = Array.isArray(rec.authors) ? rec.authors.slice(0, 3).map(a => a.name).filter(Boolean).join(', ') : '';
            const url = `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`;
            entries.push({ provider: 'PubMed', pmid, title: rec.title, authors, journal: rec.source || '', pubdate: rec.pubdate || '', url });
            sources.push({ title: `${rec.title} (PMID: ${pmid})`, url, snippet: [authors, rec.source, rec.pubdate].filter(Boolean).join(' — ') });
        }
    };

    const runWiki = async () => {
        const target = query.replace(/\b(?:wikipedia|summary|overview)\b/gi, '').trim() || query;
        const direct = await fetchWikipediaSummary(target);
        if (direct?.extract) {
            entries.push({ provider: 'Wikipedia', title: direct.title, summary: direct.extract, description: direct.description, url: direct.url });
            sources.push({ title: `Wikipedia: ${direct.title}`, url: direct.url, snippet: direct.extract.slice(0, 280) });
            return;
        }
        const list = await searchWikipediaArticles(target);
        for (const hit of list.slice(0, 2)) {
            const pageUrl = `https://en.wikipedia.org/wiki/${encodeURIComponent(hit.title.replace(/\s+/g, '_'))}`;
            entries.push({ provider: 'Wikipedia', title: hit.title, summary: hit.snippet, url: pageUrl });
            sources.push({ title: `Wikipedia: ${hit.title}`, url: pageUrl, snippet: hit.snippet });
        }
    };

    const tasks = [];
    if (sourcePref === 'crossref') tasks.push(runCrossRef());
    else if (sourcePref === 'pubmed') tasks.push(runPubMed());
    else if (sourcePref === 'wikipedia') tasks.push(runWiki());
    else {
        if (explicitDoi) tasks.push(runCrossRef());
        else if (explicitPmid) tasks.push(runPubMed());
        else {
            tasks.push(runCrossRef(), runPubMed());
        }
    }
    await Promise.all(tasks);
    if (!entries.length && sourcePref === 'auto' && query) {
        await runWiki();
    }

    if (!entries.length) {
        return { isError: true, text: `No scholarly or encyclopedia matches found for "${query || explicitDoi || explicitPmid}".`, sources: [] };
    }
    return {
        isError: false,
        data: entries,
        text: JSON.stringify(entries, null, 2),
        sources
    };
}

export async function executeMcpToolCall(toolName, args = {}, options = {}) {
    const name = String(toolName || '').trim();
    if (name === 'datetime_context') {
        const res = await executeDatetimeContextTool(args, options);
        return {
            content: [{ type: 'text', text: res.clock ? JSON.stringify(res.clock) : (res.text || '') }],
            structuredContent: res.clock || null,
            sources: res.sources || [],
            isError: Boolean(res.isError)
        };
    }
    if (name === 'context7_docs' || name === 'resolve-library-id' || name === 'query-docs') {
        const res = name === 'resolve-library-id'
            ? await callRemoteMcpTool({ serverUrl: options.context7Url || CONTEXT7_MCP_URL, toolName: 'resolve-library-id', args, ...options })
            : name === 'query-docs'
                ? await callRemoteMcpTool({ serverUrl: options.context7Url || CONTEXT7_MCP_URL, toolName: 'query-docs', args, ...options })
                : await executeContext7Docs(args, options);
        return {
            content: [{ type: 'text', text: res.text || '' }],
            sources: res.sources || [],
            isError: Boolean(res.isError)
        };
    }
    if (name === 'deepwiki_ask' || name === 'ask_wiki_question' || name === 'read_wiki_structure' || name === 'read_wiki_contents') {
        const res = await executeDeepWiki({ ...args, _rawToolName: name }, options);
        return {
            content: [{ type: 'text', text: res.text || '' }],
            sources: res.sources || [],
            isError: Boolean(res.isError)
        };
    }
    if (name === 'dictionary_lookup') {
        const res = await executeDictionaryLookup(args, options);
        return { content: [{ type: 'text', text: res.text || '' }], sources: res.sources || [], isError: Boolean(res.isError) };
    }
    if (name === 'currency_fx') {
        const res = await executeCurrencyFx(args, options);
        return { content: [{ type: 'text', text: res.text || '' }], sources: res.sources || [], isError: Boolean(res.isError) };
    }
    if (name === 'package_registry_lookup') {
        const res = await executePackageRegistryLookup(args, options);
        return { content: [{ type: 'text', text: res.text || '' }], sources: res.sources || [], isError: Boolean(res.isError) };
    }
    if (name === 'science_literature_lookup') {
        const res = await executeScienceLiteratureLookup(args, options);
        return { content: [{ type: 'text', text: res.text || '' }], sources: res.sources || [], isError: Boolean(res.isError) };
    }
    return {
        content: [{ type: 'text', text: `Unknown MCP tool: ${name}` }],
        sources: [],
        isError: true
    };
}

function extractPlacesForClockQuery(text = '', llmRoute = null) {
    const places = [];
    const seen = new Set();
    const pushPlace = (val) => {
        const c = cleanPlaceCandidate(val);
        if (!c || c.length < 2) return;
        const key = c.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            places.push(c);
        }
    };

    const routeLoc = llmRoute?.slots?.location;
    if (typeof routeLoc === 'string' && routeLoc.trim()) pushPlace(routeLoc);
    if (Array.isArray(llmRoute?.entities)) {
        for (const ent of llmRoute.entities) {
            if (ent?.type === 'place' && ent?.name) pushPlace(ent.name);
        }
    }

    const q = String(text || '').trim();
    const prepMatch = q.match(/\b(?:time|clock|date|day|hour)\s+(?:is\s+it\s+)?(?:now\s+|currently\s+)?(?:in|at|for)\s+([A-Za-z0-9\u00C0-\u024F\s,.'+/:-]{2,80})/i);
    if (prepMatch?.[1]) {
        const rawSegment = prepMatch[1].replace(/\s+(?:now|right now|today|currently)\b.*$/i, '');
        if (/\s+and\s+/i.test(rawSegment)) {
            for (const part of rawSegment.split(/\s+and\s+/i)) pushPlace(part);
        } else {
            pushPlace(rawSegment);
        }
    }
    return places.slice(0, 3);
}

export function detectStructuralTimeInPlaceIntent(text = '') {
    const raw = String(text || '').trim();
    if (!raw) return false;
    if (/\b(?:time\s+complexity|real[\s-]?time|part[\s-]?time|full[\s-]?time|response\s+time|compile\s+time|runtime|time\s+series|over\s+time|in\s+\d{4})\b/i.test(raw)) {
        return false;
    }
    return /^(?:what(?:'s|\s+is)?\s+(?:the\s+)?(?:current\s+|local\s+)?(?:time|date|day)|what\s+time\s+is\s+it|current\s+(?:local\s+)?time|tell\s+me\s+(?:the\s+)?time)\b/i.test(raw)
        || /\b(?:current\s+|local\s+)?time\s+(?:is\s+it\s+)?(?:now\s+)?(?:in|at|for)\s+[A-Za-z]/i.test(raw);
}

function extractFallbackToolRequests(text = '', llmRoute = null, reqTimeZone = 'UTC') {
    const requests = [];
    const q = String(text || '').trim();
    const required = new Set(Array.isArray(llmRoute?.requiredTools) ? llmRoute.requiredTools : []);
    const isTimeQuery = required.has('datetime_context') || detectStructuralTimeInPlaceIntent(q);

    if (isTimeQuery) {
        const places = extractPlacesForClockQuery(q, llmRoute);
        if (places.length) {
            for (const place of places) requests.push({ name: 'datetime_context', args: { place } });
        } else {
            requests.push({ name: 'datetime_context', args: { timezone: reqTimeZone || 'UTC' } });
        }
    }

    // DeepWiki trigger on GitHub URL or owner/repo pattern + code/architecture/repo question
    const ghRepo = q.match(/https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i)?.[1]
        || (!isTimeQuery ? q.match(/(?:^|\s)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?=$|[\s?,.:;])/)?.[1] : '');
    const normalizedRepo = ghRepo && !ghRepo.startsWith('http') && !/^\d/.test(ghRepo) ? normalizeGitHubRepoName(ghRepo) : '';
    if (required.has('deepwiki_ask') || (normalizedRepo && /\b(?:repo|repository|github|architecture|work|works|explain|how|code|docs?|structure)\b/i.test(q))) {
        const targetRepo = normalizedRepo || (Array.isArray(llmRoute?.entities) ? normalizeGitHubRepoName(llmRoute.entities[0]?.name || '') : '');
        if (targetRepo) {
            requests.push({ name: 'deepwiki_ask', args: { repoName: targetRepo, question: q } });
        }
    }

    // Currency FX trigger
    const fxMatch = q.match(/\b(\d+(?:[.,]\d+)?)\s*([A-Za-z]{3})\s+(?:to|in|into)\s+([A-Za-z]{3})\b/i)
        || q.match(/\bexchange\s+rate\s+(?:from\s+|for\s+|between\s+)?([A-Za-z]{3})\s+(?:to|and|in)\s+([A-Za-z]{3})\b/i);
    if (required.has('currency_fx') || fxMatch) {
        if (fxMatch && fxMatch.length === 4) {
            requests.push({ name: 'currency_fx', args: { amount: Number(fxMatch[1].replace(',', '')), from: fxMatch[2].toUpperCase(), to: fxMatch[3].toUpperCase() } });
        } else if (fxMatch && fxMatch.length === 3) {
            requests.push({ name: 'currency_fx', args: { amount: 1, from: fxMatch[1].toUpperCase(), to: fxMatch[2].toUpperCase() } });
        } else {
            const codes = q.match(/\b[A-Z]{3}\b/g) || [];
            if (codes.length >= 2) {
                requests.push({ name: 'currency_fx', args: { amount: 1, from: codes[0], to: codes[1] } });
            }
        }
    }

    // Dictionary / Etymology trigger
    const dictMatch = q.match(/^(?:define|definition\s+of|meaning\s+of|etymology\s+of|what\s+(?:is\s+the\s+(?:meaning|definition|etymology)\s+of|does)\s+)["']?([a-zA-Z-]+)["']?(?:\s+mean)?\??$/i);
    if (required.has('dictionary_lookup') || dictMatch) {
        const word = dictMatch?.[1] || llmRoute?.entities?.[0]?.name || '';
        if (word && /^[a-zA-Z-]{2,40}$/.test(word)) {
            requests.push({ name: 'dictionary_lookup', args: { word } });
        }
    }

    // Package Registry trigger
    const npmMatch = q.match(/\bnpm\s+(?:package\s+)?(@?[a-z0-9-~][a-z0-9-._~/]*)\b/i);
    const pypiMatch = q.match(/\bpypi\s+(?:package\s+)?([a-z0-9][a-z0-9._-]*)\b/i);
    if (required.has('package_registry_lookup') || npmMatch || pypiMatch) {
        if (npmMatch?.[1] && !['install', 'run', 'ci', 'build', 'test'].includes(npmMatch[1].toLowerCase())) {
            requests.push({ name: 'package_registry_lookup', args: { ecosystem: 'npm', packageName: npmMatch[1] } });
        } else if (pypiMatch?.[1]) {
            requests.push({ name: 'package_registry_lookup', args: { ecosystem: 'pypi', packageName: pypiMatch[1] } });
        }
    }

    // Science Literature (CrossRef / PubMed) trigger
    const doiMatch = q.match(/\b(10\.\d{4,9}\/[^\s,;)]+)/i);
    const pmidMatch = q.match(/\bPMID\s*[:#]?\s*(\d{5,10})\b/i);
    if (required.has('science_literature_lookup') || doiMatch || pmidMatch || /\b(?:pubmed|crossref|doi)\b/i.test(q)) {
        requests.push({
            name: 'science_literature_lookup',
            args: {
                query: q,
                source: pmidMatch ? 'pubmed' : (doiMatch ? 'crossref' : 'auto'),
                ...(doiMatch?.[1] ? { doi: doiMatch[1] } : {}),
                ...(pmidMatch?.[1] ? { pmid: pmidMatch[1] } : {})
            }
        });
    }

    // Context7 Library Docs (when explicit tool requested or clear SDK/docs phrasing)
    const explicitDocsMatch = q.match(/\b(?:context7\s+(?:docs?|for)|(?:official\s+)?docs?\s+(?:for|of)\s+|documentation\s+(?:for|of)\s+|api\s+reference\s+(?:for|of)\s+)([A-Za-z0-9_.-]{2,40})/i);
    if (required.has('context7_docs') || (explicitDocsMatch?.[1] && !normalizedRepo && !isTimeQuery)) {
        const libCandidate = explicitDocsMatch?.[1]
            || (Array.isArray(llmRoute?.entities) ? llmRoute.entities.find(e => e?.name)?.name : '')
            || '';
        if (libCandidate) {
            requests.push({ name: 'context7_docs', args: { libraryName: libCandidate, query: q } });
        }
    }

    return { requests, isPureTimeQuery: isTimeQuery && requests.every(r => r.name === 'datetime_context') };
}

export async function planAndRunMcpToolsForQuery({
    message = '',
    routingMessage = '',
    llmRoute = null,
    timeZone = 'UTC',
    webMode = 'auto',
    fetchFn = globalThis.fetch,
    signal
} = {}) {
    const query = String(routingMessage || message || '').trim();
    if (!query) {
        return { contextNote: '', sources: [], ragText: '', satisfiesQueryWithoutScrape: false, results: [] };
    }

    const { requests, isPureTimeQuery } = extractFallbackToolRequests(query, llmRoute, timeZone);
    if (!requests.length) {
        return { contextNote: '', sources: [], ragText: '', satisfiesQueryWithoutScrape: false, results: [] };
    }

    const isWebOff = String(webMode || '').trim().toLowerCase() === 'off';
    const runnable = [];
    for (const req of requests.slice(0, 4)) {
        if (isWebOff) {
            if (req.name !== 'datetime_context') continue;
            const placeArg = String(req.args?.place || '').trim();
            if (placeArg && !parseFixedUtcOffset(placeArg) && !tryFormatValidIanaZone(placeArg, new Date())) continue;
        }
        runnable.push(req);
    }

    if (!runnable.length) {
        return { contextNote: '', sources: [], ragText: '', satisfiesQueryWithoutScrape: false, results: [] };
    }

    const executed = await Promise.all(
        runnable.map(async (item) => {
            const out = await executeMcpToolCall(item.name, item.args, { fetchFn, signal, allowRemoteGeo: !isWebOff });
            return { name: item.name, args: item.args, ...out };
        })
    );

    const successful = executed.filter(item => !item.isError && item.content?.[0]?.text);
    if (!successful.length) {
        return { contextNote: '', sources: [], ragText: '', satisfiesQueryWithoutScrape: false, results: executed };
    }

    const noteBlocks = [];
    const allSources = [];
    const seenUrls = new Set();

    for (const entry of successful) {
        const label = entry.args?.place || entry.args?.timezone || entry.args?.libraryName || entry.args?.repoName || entry.args?.word || '';
        const text = entry.content[0].text;
        noteBlocks.push(`[Tool Observation - ${entry.name}${label ? ` (${label})` : ''}]: ${text}`);
        for (const src of (entry.sources || [])) {
            if (src?.url && !seenUrls.has(src.url)) {
                seenUrls.add(src.url);
                allSources.push(src);
            }
        }
    }

    const contextNote = noteBlocks.join('\n\n');
    const ragText = allSources.length
        ? allSources.map((s, idx) => `[${idx + 1}] ${s.title}: ${s.snippet || ''} (${s.url})`).join('\n\n')
        : contextNote;

    const nonClockHandled = successful.some(s => s.name !== 'datetime_context');
    const satisfiesQueryWithoutScrape = Boolean(
        webMode !== 'force' && (
            (isPureTimeQuery && successful.some(s => s.name === 'datetime_context')) ||
            nonClockHandled
        )
    );

    return {
        contextNote,
        sources: allSources,
        ragText,
        satisfiesQueryWithoutScrape,
        results: executed
    };
}
