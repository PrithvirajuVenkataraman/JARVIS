import { INTEGRATIONS, getIntegration } from './registry.js';

// Canonical existing tool schemas shared by the server and browser.
// Provider activation and tool execution remain at their existing boundaries.

const EXISTING_MCP_TOOL_DEFINITIONS = Object.freeze([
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
                    minimum: 1, maximum: 20,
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
            required: ['query'],
            anyOf: [{ required: ['libraryName'] }, { required: ['libraryId'] }]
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
                    minimum: 0,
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
                    minimum: 1, maximum: 8,
                    description: 'Maximum results per provider (1-8, default 4).'
                }
            },
            anyOf: [{ required: ['query'] }, { required: ['doi'] }, { required: ['pmid'] }]
        }
    }
]);

const EXISTING_AGENTIC_TOOL_DEFINITIONS = [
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

const INTEGRATION_TOOL = Object.freeze({
    name: 'integration_lookup',
    description: 'Read a verified free public API or official documentation MCP. Uses a small local shortlist, returns attributed external evidence, and cannot execute account actions. Continue web search if unavailable.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 1200 }, provider: { type: 'string', enum: INTEGRATIONS.filter(p => p.enabled && p.type !== 'local_compute').map(p => p.id) } }, required: ['query'], additionalProperties: false }
});
const MUSIC_TOOL = Object.freeze({ name: 'music_theory', description: 'Compute equal-tempered scales, modes, chords, chord identification, intervals, Roman-numeral progressions, key detection, transposition, MIDI frequencies, BPM tempo subdivisions, circle of fifths, Suladi Sapta Talas, and 72-Melakarta swaras locally.', inputSchema: getIntegration('music-theory').tools[0].inputSchema });
export const MCP_TOOL_DEFINITIONS = Object.freeze([...EXISTING_MCP_TOOL_DEFINITIONS, INTEGRATION_TOOL, MUSIC_TOOL]);

// Keep tools/list and tools/call in sync for the schema features used above.
function validField(value, schema) {
    if (schema.oneOf) return schema.oneOf.some(option => validField(value, option));
    if (schema.enum && !schema.enum.includes(value)) return false;
    if (schema.type === 'array') return Array.isArray(value) && value.length > 0 && value.every(v => validField(v, schema.items));
    if (schema.type === 'string') return typeof value === 'string' && value.trim().length > 0 && value.length <= (schema.maxLength ?? 12000) && value.isWellFormed();
    if (schema.type === 'integer' && !Number.isSafeInteger(value)) return false;
    if (schema.type === 'number' || schema.type === 'integer') {
        return Number.isFinite(value) && value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
    }
    return true;
}

export function mcpInputError(name, args, webMode) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return 'Tool arguments must be an object.';
    if (webMode === 'off' && !['datetime_context', 'music_theory'].includes(name)) return 'External tools are disabled for this request.';
    const schema = MCP_TOOL_DEFINITIONS.find(tool => tool.name === name)?.inputSchema;
    if (!schema) return '';
    const supplied = key => Object.hasOwn(args, key);
    for (const key of schema.required || []) if (!supplied(key)) return `Missing field: ${key}.`;
    if (schema.anyOf && !schema.anyOf.some(option => option.required.every(supplied))) {
        return `Provide one of: ${schema.anyOf.flatMap(option => option.required).join(', ')}.`;
    }
    for (const [key, value] of Object.entries(args)) {
        if (!Object.hasOwn(schema.properties, key)) {
            if (schema.additionalProperties === false) return 'Unexpected tool argument.';
        } else if (!validField(value, schema.properties[key])) return `Invalid field: ${key}.`;
    }
    return '';
}
export const AGENTIC_TOOL_DEFINITIONS = Object.freeze([...EXISTING_AGENTIC_TOOL_DEFINITIONS, ...[INTEGRATION_TOOL, MUSIC_TOOL].map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } }))]);
