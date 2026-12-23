# Direct Codex / Codex CLI Setup

English | [简体中文](../zh-CN/codex_config.md)

Codex desktop and Codex CLI connect directly to `gateway`'s `/v1/responses` endpoint. Google models are translated to Gemini, MaaS models (DeepSeek, GLM) to OpenAI-compatible Chat, and ChatGPT OAuth `chatgpt/*` models pass through.

## Prepare `config.toml`

Merge [config.toml.example](../../config/codex/config.toml.example) into `config.toml` in your Codex home directory (`~/.codex/` on Linux/macOS, `%USERPROFILE%\.codex\` on Windows). Put the top-level keys before the first `[table]` header:

```toml
model = "google/gemini-4-hydrogen"
model_provider = "llm_bridge"
model_reasoning_effort = "low"
model_reasoning_summary = "none"
web_search = "live"

[features]
api_key_model_discovery = true
standalone_web_search = true

[model_providers.llm_bridge]
name = "LLM Bridge"
base_url = "https://api.example.com/v1"
model_catalog_url = "https://api.example.com/v1/codex/models"
experimental_bearer_token = "REPLACE_WITH_CLIENT_KEY"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
supports_standalone_web_search = true
stream_idle_timeout_ms = 630000

[model_providers.llm_bridge.capabilities]
remote_compaction = "unsupported"
external_web_access = true
```

Customize `base_url` and `model_catalog_url` (`https://your-domain/v1…` or `http://BRIDGE_HOST:4000/v1…`), `experimental_bearer_token` (a `CLIENT_KEY_*` from `.env`), and `model` (for example `google/gemini-4-hydrogen` or `google/gemini-4-neon`).

The gateway serves the model catalog from [config/codex/models.json](../../config/codex/models.json), filtered to the models the client may use, so Codex clients need no local catalog file. Codex needs this catalog: without it, Codex falls back to default model metadata and does not offer `apply_patch`. `GET /v1/models` (the standard model list) cannot replace it.

## Codex compatibility

The gateway detects Codex requests by their `originator` / `User-Agent` headers and enables its Codex compatibility layer automatically; no gateway configuration is needed. The layer removes Codex's non-standard `client_metadata`, serves the catalog and search endpoints, and adapts `apply_patch` for GLM. To force the layer on or off for a client, set `compat` in `config.json` (see [Codex compatibility](configuration.md#codex-compatibility)).

## Search & Multi-Upstream Usage

- With `web_search = "live"`, Codex runs web search through `POST /v1/alpha/search`, which uses Gemini with Google Search and returns grounded results and URLs. Set `search_model` per client in `config.json` (for example `"google/gemini-4-hydrogen"`) so that chats on DeepSeek or GLM also search with Gemini.
- Search requests that use operations the gateway does not support (opening a page, strict domain or recency filters, or more than four queries) return 400, and the model retries with plain queries.
- Clients whose `config.json` entry includes `allow_personal: true` and `model_prefix: "chatgpt/"` can also use `chatgpt/<slug>` models on `/v1/responses`. Available slugs appear in `GET /v1/models`.

## Verification

1. Confirm `curl --fail http://BRIDGE_HOST:4000/healthz` returns `{"status":"ok"}`.
2. Restart Codex (and any running `codex app-server` daemon).
3. Test short text, a shell command, file edits (`apply_patch`), and live search in a fresh thread.

Thought state (`encrypted_content`) is bound to the client key and model. After changing the key, start a new thread to keep full reasoning context; older threads still work.
