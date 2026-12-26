# Configuration

English | [简体中文](../zh-CN/configuration.md)

## Files

Start with [config.example.json](../../config.example.json) for one AI Studio client. For AI Platform, ChatGPT, fallback or multiple clients, copy [config.full-example.json](../../config.full-example.json) to `config.json`. Remove unused clients, routes and upstreams. Replace `your-gcp-project-id` if you use AI Platform.

| File | Purpose |
| --- | --- |
| [`.env`](../../.env.example) | Network, storage, timeouts and client keys |
| [`auth.env`](../../auth.env.example) | Upstream API keys |
| `config.json` | Upstreams, model access and routing |
| [`config/codex/models.json`](../../config/codex/models.json) | Model catalog for Codex |
| [`config/pricing/`](../../config/pricing/) | Price files for cost estimates |

Restrict access to the key files with `chmod 600 .env auth.env`. Uncomment and fill in each key referenced by `config.json`. Missing keys and placeholder values prevent startup. See [Start and Update](operations.md#start-and-update) to apply changes.

## Environment Variables

### .env

| Variable | Default | Purpose |
| --- | --- | --- |
| `BIND_IP` | `127.0.0.1` | Host address for the API |
| `PORT` | `4000` | API port |
| `USAGE_DATA_DIR` | `bridge-usage` volume | Host directory for usage data |
| `USAGE_TIMEZONE` | `UTC` | Time zone for usage reports |
| `CONNECT_TIMEOUT_MS` | `10000` | Upstream connection timeout in milliseconds |
| `IDLE_TIMEOUT_MS` | `600000` | Upstream idle timeout in milliseconds |
| `CLIENT_KEY_*` | — | Unique key per client, at least 24 characters |

### auth.env

Set one API key for each Google upstream. Its `auth.secret_env` field names the variable, such as `UPSTREAM_GOOGLE_AI_STUDIO_KEY_1`. ChatGPT uses [browser sign-in](operations.md#chatgpt-sign-in).

## config.json

Keep `"version": 1` and define at least one entry in both `upstreams` and `clients`. Unknown fields and duplicate JSON keys are rejected. The [Quick Start](../../README.md#quick-start) check validates the configuration and lists routes. Credentials are checked separately at startup.

### Upstreams

| `protocol` | `vendor` | Service | Settings |
| --- | --- | --- | --- |
| `ai-platform` | `google` | Google AI Platform for Gemini, MaaS and embeddings | `auth.type` = `api_key`, `auth.secret_env`, `project_id` and optional `embedding_location` (default `us-central1`) |
| `ai-studio` | `google` | Google AI Studio for Gemini and embeddings | `auth.type` = `api_key` and `auth.secret_env` |
| `siwc-responses` | `openai` | ChatGPT subscription | Set `auth` to `{"type":"oauth","provider":"openai-siwc","app":"chatgpt-oauth"}` |

- Set `visibility` to `shared` or `personal`. A `personal` upstream requires explicit permission on each client that uses it, including as a fallback.
- Set `billing.mode` to `payg` (default), `subscription` or `free`. Only `payg` accepts `billing.pricing`, the price file name without `.json`.
- For ChatGPT you can set `max_concurrency` (1–16), `max_body_bytes` and `max_text_chars`.

Before generation, auth checks the subscription catalog separately from the gateway's display cache. Requests for the same slot, access token and pairing share a lookup while it is in progress. The optional `catalog_ttl_seconds` field on a `siwc-responses` upstream accepts integers from 0 to 60. The default of 0 keeps live checks. We recommend 60, which reuses positive results for up to 60 seconds. A change to model visibility can take that long to reach auth. A missing model forces a fresh lookup. Failures never extend the cache. Refresh, revoke and a new pairing invalidate previous results. Upgrade both services before adding this field.

### Clients and Routes

| Field | Purpose |
| --- | --- |
| `key_env` | Name of the client key variable in `.env` |
| `routes` | Models and upstreams this client can use |
| `label` | Name in logs and usage reports, defaults to the client ID |
| `allow_personal` | Set to `true` to allow personal upstreams |
| `search_model` | An allowed Gemini model for Codex web search |
| `compat` | Optional override for [Codex detection](codex_config.md#codex-detection) |

Each route names an `upstream` and matches either `models` (exact IDs) or `model_prefix`. Exact matches take priority. Use `publisher/model` for Google models. For ChatGPT, set `"model_prefix": "chatgpt/"` and `"strip_prefix": true` so clients can request `chatgpt/<slug>`. To allow and list only some models, add `models` to the prefix route, for example `"models": ["chatgpt/gpt-6.3-astra"]`.

To reuse a model list across clients, define it in the optional top-level `model_groups` and reference it as `@name` in any `models` list, alone or mixed with other IDs:

```json
"model_groups": { "standard": ["google/gemini-helium", "google/gemini-4-neon"] }
```

A route can then use `"models": ["@standard", "google/gemini-4-carbon"]`. Groups cannot reference other groups.

For Gemini and embeddings, `fallback` can name a second Google upstream that supports the model. The gateway retries once on HTTP `401`, `403` or `429` before output starts. For AI Studio embeddings, use another AI Studio upstream. MaaS and ChatGPT requests stay on the selected upstream.

The gateway and the policy command warn about unsupported embedding assignments and ineffective fallbacks. Existing configurations still load. The policy table shows the models eligible for fallback. In JSON, `fallback` retains the configured slot, `effective_fallbacks` maps each listed model to a slot or `null`, and `warnings` lists configuration issues. Unrestricted prefixes are checked again for each requested model.

A batch of embeddings counts once on the final slot. Each slot receives only its own token usage, including work completed before a later error. For translated Responses, an explicit failure or content filter counts as a failure even with HTTP 200. Reaching the requested output limit counts as success. These rules apply to new records.

## Models and Requests

- Check `GET /v1/models` for available models. Models can include a display name in `name`, taken from the ChatGPT subscription catalog or, for `google/` models, the AI Studio catalog. Catalogs are cached for an hour. A model outside the client's routes returns `404 model_not_found`, and the message lists the models the key can request.
- Use standard OpenAI fields. For Gemini and MaaS, unknown parameters return `400 unknown_parameter`. Unsupported options return `400 unsupported_parameter`. Examples include `store: true`, `previous_response_id`, `background: true` and Chat Completions `n > 1`.
- Send the conversation history with each turn. Preserve `reasoning` items and tool call IDs exactly. Changing the client key or model can interrupt reasoning across turns.

### Gemini

- Set `reasoning.effort` in Responses or `reasoning_effort` in Chat Completions to `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Use `none` only on models that support disabling reasoning.
- For reasoning summaries, use Responses with `reasoning.summary` set to `auto`, `concise` or `detailed`.
- Omit `verbosity` or `text.verbosity`, or set it to `medium`. For Gemini 4, omit `frequency_penalty` and `presence_penalty` or set both to `0`.

| Tools | Availability |
| --- | --- |
| `function`, `custom` | Both APIs |
| `web_search` (Responses), `web_search_options` (Chat Completions) | Google Search with citations |
| `namespace`, client-side `tool_search`, local `shell`, `apply_patch`, `code_interpreter` | Responses |
| Server-side `tool_search`, container `shell`, `file_search`, `mcp`, `image_generation`, `computer` | Unsupported |

Use `tool_choice` to require a function and `parallel_tool_calls: false` to limit each reply to one function call. Web search and code execution cannot be forced and do not support `max_tool_calls`.

### DeepSeek and GLM (AI Platform MaaS)

In Responses, DeepSeek accepts only `apply_patch` as a custom tool. GLM accepts no custom tools. Neither supports `allowed_tools` or `code_interpreter`.

### ChatGPT

- Chat Completions rejects `temperature`, `top_p`, `max_tokens`, `max_completion_tokens`, `stop`, `seed` and nonzero `frequency_penalty` or `presence_penalty`.
- Responses accepts only `model`, `input`, `instructions`, `tools`, `tool_choice`, `parallel_tool_calls`, `reasoning`, `text`, `include`, `prompt_cache_key`, `store: false` and `stream`.

### Embeddings

Send one nonempty string or an array of 1–32 nonempty strings in `input`. Optional fields include `dimensions` and `encoding_format` (`float` or `base64`).

| Service | Models |
| --- | --- |
| AI Platform | `google/gemini-embedding-001`, `google/text-embedding-005`, `google/text-multilingual-embedding-002` |
| AI Studio | `google/gemini-embedding-001`, `google/gemini-embedding-2` |

## Usage and Pricing

`GET /v1/usage` shows the current client's usage. Filter by one period with `?date=YYYY-MM-DD`, `?month=YYYY-MM` or `?hour=YYYY-MM-DDTHH`. Rotating the key preserves usage history if the client ID stays the same.

The examples use `gcp-global-standard.json` for AI Platform and `google-ai-studio-paid.json` for paid AI Studio keys. Price changes apply to the next report without restarting. For a free AI Studio key, set `"billing": {"mode":"free"}` on its upstream.

Run these commands on the host for cost estimates. The report separates `payg`, `subscription` and `free` usage. Only `payg` counts toward the USD total. Pick one period with `--date`, `--month` or `--hour`, or a date range with `--from` and `--to`. Both ends are inclusive and either may be omitted. Add `--by day` to split detail rows by day. Summaries still cover the whole period.

```bash
docker compose exec -T gateway node src/usage-cli.mjs --cost
docker compose exec -T gateway node src/usage-cli.mjs --cost --month 2026-12 --client default --nonzero
docker compose exec -T gateway node src/usage-cli.mjs --cost --upstream google-ai-studio-1 --json
docker compose exec -T gateway node src/usage-cli.mjs --cost --from 2026-12-01 --to 2026-12-15 --by day --nonzero
```
