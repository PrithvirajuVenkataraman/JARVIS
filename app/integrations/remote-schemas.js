// Reviewed operation schemas from official MCP discovery, 2026-12-11..2026-12-13.
// Remote descriptions never grant capabilities.
export const REMOTE_INPUT_SCHEMAS = {
  "microsoft-learn": {
    "microsoft_docs_search": {
      "type": "object",
      "properties": {
        "query": {
          "type": ["string", "null"],
          "default": null
        }
      }
    }
  },
  "aws-knowledge": {
    "aws___search_documentation": {
      "type": "object",
      "properties": {
        "limit": { "type": "integer" },
        "search_phrase": { "type": "string" },
        "topics": { "type": "array", "items": { "type": "string" } }
      },
      "required": ["search_phrase"]
    }
  },
  "cloudflare-docs": {
    "search_cloudflare_documentation": {
      "type": "object",
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "properties": {
        "query": { "type": "string" }
      },
      "required": ["query"]
    }
  },
  "openai-docs": {
    "search_openai_docs": {
      "type": "object",
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "properties": {
        "query": { "type": "string", "minLength": 1 },
        "limit": { "type": "integer", "minimum": 1, "maximum": 50 },
        "cursor": { "type": "string" }
      },
      "required": ["query"]
    }
  },
  "svelte-mcp": {
    "list-sections": {
      "type": "object",
      "properties": {}
    },
    "get-documentation": {
      "type": "object",
      "properties": {
        "section": {
          "oneOf": [
            { "type": "string" },
            { "type": "array", "items": { "type": "string" } }
          ]
        }
      },
      "required": ["section"]
    }
  },
  "astro-docs-mcp": {
    "search_astro_docs": {
      "type": "object",
      "properties": {
        "query": { "type": "string" }
      },
      "required": ["query"],
      "additionalProperties": false
    }
  },
  "huggingface-mcp": {
    "hf_fs": {
      "type": "object",
      "properties": {
        "operations": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "cmd": { "type": "string", "enum": ["ls", "cat", "stat", "find", "search"] },
              "args": { "type": "array", "items": { "type": "string" } }
            },
            "required": ["cmd", "args"]
          }
        }
      },
      "required": ["operations"]
    },
    "hub_repo_details": {
      "type": "object",
      "properties": {
        "repo_ids": { "type": "array", "items": { "type": "string" } },
        "repo_type": { "type": "string", "enum": ["model", "dataset", "space"] }
      },
      "required": ["repo_ids"]
    }
  },
  "mospi": {
    "get_data": {
      "additionalProperties": false,
      "properties": {
        "dataset": { "type": "string" },
        "filters": { "additionalProperties": true, "type": "object" },
        "user_query": { "anyOf": [{ "type": "string" }, { "type": "null" }], "default": null }
      },
      "required": ["dataset", "filters"],
      "type": "object"
    },
    "list_datasets": {
      "additionalProperties": false,
      "properties": {
        "user_query": { "anyOf": [{ "type": "string" }, { "type": "null" }], "default": null }
      },
      "type": "object"
    }
  },
  "twelveswaras": {
    "find_raaga": {
      "type": "object",
      "properties": {
        "name": { "type": "string" },
        "tradition": { "type": "string", "enum": ["carnatic", "hindustani"] }
      },
      "required": ["name"]
    },
    "raagas_with_notes": {
      "type": "object",
      "properties": {
        "notes": { "type": "string" },
        "tradition": { "type": "string", "enum": ["carnatic", "hindustani"] }
      },
      "required": ["notes"]
    },
    "list_raagas": {
      "type": "object",
      "properties": {
        "tradition": { "type": "string", "enum": ["carnatic", "hindustani"] }
      }
    }
  }
};
