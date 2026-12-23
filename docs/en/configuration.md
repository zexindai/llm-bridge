# Configuration & Routing

English | [简体中文](../zh-CN/configuration.md)

Configuration uses 3 local files in the repository root and 2 static catalogs under `config/`:

| File | Purpose | Used By | Tracking |
| --- | --- | --- | --- |
| `.env` | Host Compose settings (`BIND_IP`, `PORT`, `USAGE_DATA_DIR`), `gateway` options, and client `CLIENT_KEY_*` keys | Host Compose & `gateway` | `0600`, gitignored (template: `.env.example`) |
| `auth.env` | Upstream `UPSTREAM_*` static API keys | `auth` | `0600`, gitignored (template: `auth.env.example`) |
| `config.json` | Upstream slots (`upstreams`) and client routing rules (`clients`) | `gateway` & `auth` (`:ro`) | Gitignored (templates: `config.example.json` minimal, `config.full-example.json` all features) |
| `config/codex/models.json` | Codex model catalog for `GET /v1/codex/models` | `gateway` (`:ro`) | Tracked in repo |
| `config/pricing/*.json` | USD token pricing snapshots (`gcp-global-standard.json`, `google-ai-studio-paid.json`) | `gateway` (`:ro`) | Tracked in repo |

## 1. Environment Files

### .env

```bash
cp .env.example .env && chmod 600 .env
```

- `PORT` (`4000`), `BIND_IP` (`127.0.0.1`), and `USAGE_DATA_DIR` (defaults to the `bridge-usage` named volume; can be set to a host directory) configure host port binding and storage. Container-internal paths (`/app/config.json`, `/run/llm-bridge-auth/app.sock`, `/app/data/usage.sqlite`, etc.) are set in `compose*.yaml`.
- `USAGE_TIMEZONE` (`UTC`), `CONNECT_TIMEOUT_MS` (`10000`), `IDLE_TIMEOUT_MS` (`600000`).
- `CLIENT_KEY_*`: client Bearer keys referenced by `config.json` (at least 24 characters, unique per client). Keep upstream API keys in `auth.env` instead of `.env`.

### auth.env

```bash
cp auth.env.example auth.env && chmod 600 auth.env
```

- Stores upstream static API keys referenced by `config.json`'s `upstreams.<slot>.auth.secret_env` (such as `UPSTREAM_GOOGLE_AI_PLATFORM_KEY`, `UPSTREAM_GOOGLE_AI_STUDIO_KEY_1`, and `UPSTREAM_GOOGLE_AI_STUDIO_KEY_2`). `#` comment lines are supported in `.env` and `auth.env`.
- OAuth tokens live in the `auth-credentials` volume under `slots/<slot>/session.json` (`0700` directory / `0600` file).

## 2. Routing Configuration (config.json)

`config.json` is validated on startup; invalid schemas, unknown fields, or duplicate keys exit with an error. Every `api_key` upstream needs a real key in `auth.env` and every client a real key in `.env`; empty values and `replace-me` placeholders are rejected, so delete upstreams and clients you do not use. `config.example.json` is the minimal AI Studio setup; `config.full-example.json` shows AI Platform with MaaS models, fallback, ChatGPT OAuth, and multiple clients.

- **`upstreams`** (read by `auth` and `gateway`):
  - `ai-platform` (`vendor: "google"`, `auth.type: "api_key"`): requires GCP `project_id` and `embedding_location` (default `us-central1`).
  - `ai-studio` (`vendor: "google"`, `auth.type: "api_key"`): Gemini Developer API slot (no `project_id` required).
  - `siwc-responses` (`vendor: "openai"`, `auth.type: "oauth"`, `provider: "openai-siwc"`): supports `max_concurrency` (`1..16`), `max_body_bytes`, and `max_text_chars`.
  - `visibility`: `"shared"` or `"personal"`.
  - `billing`: `{ "mode": "payg" | "subscription" | "free", "pricing"?: "<profile>" }`. `pricing` loads `config/pricing/<profile>.json` when `mode` is `"payg"`.

- **`clients`** (read by `gateway`):
  - Maps each `client_id` (`key_env` in `.env`) to ordered rules using exact `models` (`publisher/model`) or `model_prefix` (for example `"chatgpt/"` with `strip_prefix: true`). Exact `models` match before `model_prefix`.
  - **Personal upstreams**: Clients must set `allow_personal: true` to reference an upstream with `visibility: "personal"` (directly or as `fallback`).
  - **Fallback**: `ai-platform` and `ai-studio` routes can name another Google slot (`ai-platform` or `ai-studio`) as `fallback`. Gemini requests (including Codex standalone search) and AI Studio embeddings retry once on the fallback before any output, on HTTP `401`/`403`/`429`; the request is rebuilt for the fallback backend, and thought signatures from the other backend fall back to placeholders. MaaS models are not retried. `siwc-responses` does not support `fallback`.
  - **`search_model`**: Optional model for Codex standalone search (`POST /v1/alpha/search`). It must match a permitted Google route for that client.
  - **`compat`**: Optional list of client compatibility layers. Omit it to let each layer detect its client per request (Codex is detected from its `originator` / `User-Agent` headers). `["codex"]` always enables the Codex layer for this client, and `[]` disables all layers. See [Codex compatibility](#codex-compatibility).

Validate `config.json` at any time (add `-f compose.build.yaml` for local builds, or use `docker compose exec -T gateway node src/policy-cli.mjs` while running):

```bash
docker compose run --rm --no-deps --entrypoint node gateway src/policy-cli.mjs
```

## 3. Protocol Behavior

Clients use only the public OpenAI interfaces, and each upstream receives only its own standard interface. The upstream interface depends on the route:

| Route | Upstream interface |
| --- | --- |
| `google/*` models on `ai-platform`, all models on `ai-studio` | Gemini `generateContent` / `streamGenerateContent` |
| Other publishers on `ai-platform` (MaaS, for example `deepseek-ai/*`, `zai-org/*`) | OpenAI-compatible Chat Completions |
| `siwc-responses` (for example `chatgpt/*`) | ChatGPT Responses |

### Request validation

- The gateway validates top-level fields, the `type` of every input item, tool and content part, and the sub-fields it reads.
- Unknown fields return `400 unknown_parameter`, for example `client_metadata`, `extra_body`, or a top-level `reasoning_effort` in a Responses request.
- Standard features that the upstream cannot honor return `400 unsupported_parameter`, for example `store: true`, `previous_response_id`, `conversation`, `background`, Chat `n > 1` and `logprobs`.
- A value equal to the standard default is accepted and omitted: Chat `frequency_penalty` / `presence_penalty` of `0`, and `verbosity` / `text.verbosity` of `medium` on Gemini.
- These fields are accepted and have no effect: `metadata`, `prompt_cache_key`, `prompt_cache_options`, `safety_identifier`, `service_tier`, `user`, `truncation`, `stream_options` (Responses).
- Errors use the standard `{ "error": { "message", "type", "param", "code" } }` object. Upstream errors are converted to that shape, and the HTTP status and `Retry-After` are passed through.

### Gemini (Chat Completions and Responses)

- **Reasoning**: `reasoning.effort` / `reasoning_effort` maps to the Gemini thinking level (`minimal`/`low` → low, `medium` → medium, `high` → high, `xhigh`/`max` → the highest level the model supports). `none` turns thinking off when the model allows it and returns 400 otherwise.
- **Thought summaries**: With Responses `reasoning.summary` (other than `none`), summaries are returned as `reasoning` items. Chat Completions has no standard field for them, so they are not returned there.
- **Thought signatures**: Gemini needs its signatures back on the next turn. Responses returns them in `reasoning` items (`encrypted_content`), and Chat Completions seals them in `tool_calls[].id`. Both are encrypted and bound to the client key, model and backend, so send history back unchanged. When a signature cannot be restored (a new client key or model, or a backend switch), the gateway sends a placeholder signature: the request succeeds, and that turn loses its reasoning context.
- **Tools**:

| Tool | Gemini | Returned as |
| --- | --- | --- |
| `function`, `namespace` | Function declarations | `function_call` / `tool_calls` |
| `custom` | Function with one `input` string argument | `custom_tool_call` |
| `tool_search` (`execution: "client"`), `shell` (local), `apply_patch` | Functions with fixed parameters | `tool_search_call` / `shell_call` / `apply_patch_call` |
| `web_search` (Responses), `web_search_options` (Chat) | Google Search | `web_search_call` and `url_citation` annotations |
| `code_interpreter` | Code execution | `code_interpreter_call` |
| Server-side `tool_search`, container `shell`, `file_search`, `mcp`, `image_generation`, `computer` | — | `400 unsupported_parameter` |

- **`tool_choice`**: `required` and a named function force a function call. Gemini cannot be forced to run Google Search or code execution, so `tool_choice` values that require only built-in tools return 400.
- **`parallel_tool_calls: false`**: The gateway delivers at most one function call per response and asks the model to call tools one at a time.
- **`max_tool_calls`**: Returns 400 when built-in tools are available, because Google runs them without a configurable limit.
- **Penalties**: Gemini 4 rejects non-zero `frequency_penalty` / `presence_penalty` ("Penalty is not enabled for this model"); `0` is omitted.
- **Other finish reasons** (for example `MALFORMED_FUNCTION_CALL`): Chat returns `502` (or the in-stream error below), and Responses returns `response.failed`.

### Chat Completions (`POST /v1/chat/completions`)

- Responses contain only standard fields (no `reasoning_content` or `extra_content`). Citations use `message.annotations`, and usage arrives in a final chunk when `stream_options.include_usage` is set.
- If a stream fails after it started, the gateway sends `data: {"error": {...}}` and ends the stream without `[DONE]`. The OpenAI SDKs raise this as an API error.
- **ChatGPT** (`siwc-responses`): translated to ChatGPT Responses. `temperature`, `top_p`, `max_tokens`, `max_completion_tokens`, `stop` and `seed` return `400 unsupported_parameter`. Reasoning state for tool-call turns is kept in `tool_calls[].id`.
- **MaaS**: validated, then the original bytes (and compression, up to 64 MiB) are forwarded, and the upstream response is returned unchanged.

### Responses (`POST /v1/responses`)

- **Gemini**: full Responses mapping, including `configuration_update` and `additional_tools` input items. `compaction` items return 400.
- **MaaS**: translated to standard Chat Completions. `custom` tools map to Chat custom tools, `allowed_tools` to Chat `allowed_tools`, and `text.verbosity` to `verbosity`. Client-executed `tool_search`, `shell` and `apply_patch` become functions, as on Gemini. Earlier `reasoning`, `web_search_call` and `code_interpreter_call` items in the history are ignored, and `code_interpreter` returns 400. Upstream support is partial: DeepSeek accepts only a custom tool named `apply_patch`, GLM accepts no custom tools, and neither accepts `allowed_tools`. These cases return the upstream's 400.
- **ChatGPT**: native passthrough with prefix stripping (for example `chatgpt/gpt-5.2-codex` → `gpt-5.2-codex`). `auth` checks the payload against an allowlist.

### Codex compatibility

Codex sends a few non-standard things, which the Codex compatibility layer handles. The layer applies only to requests from Codex, identified by an `originator` header of `codex` or `codex_*` / `codex-*` (for example `codex_exec`, `codex_cli_rs`, `codex-tui`), or by the same name at the start of the `User-Agent`. A client's `compat` setting overrides detection (see above). The layer:

- removes the top-level `client_metadata` field;
- serves `GET /v1/codex/models` and `POST /v1/alpha/search` (other requests get `404`);
- sends Codex's `apply_patch` custom tool to GLM as a function, because GLM accepts no custom tools.

Requests that are not detected stay strict: `client_metadata` returns 400. The request log records the applied layers in a `compat` field.

### Embeddings (`POST /v1/embeddings`, alias `/v1/embedding`)

Supports `1–32` strings, `dimensions`, and `float`/`base64` output. AI Platform serves `google/gemini-embedding-001`, `text-embedding-005`, and `text-multilingual-embedding-002`; AI Studio serves `google/gemini-embedding-001` and `google/gemini-embedding-2`.

## 4. Usage and Pricing

- **SQLite tracking**: `gateway` aggregates hourly usage in `usage_buckets` by `(client_id, hour_utc, upstream, route, model)`. Rotating a client's `CLIENT_KEY_*` preserves history under the same `client_id`.
- **Client API (`GET /v1/usage`)**: Returns a client's own `totals`, `daily`, `hourly`, `models`, and `routes` (`?date=YYYY-MM-DD`, `?month=YYYY-MM`, `?hour=YYYY-MM-DDTHH`) without exposing internal `upstream` names.
- **Pricing snapshots**:
  - `config/pricing/gcp-global-standard.json`: Google AI Platform Global Standard PAYG token rates (Gemini 4, DeepSeek, GLM, Gemini Embeddings).
  - `config/pricing/google-ai-studio-paid.json`: Google AI Studio Paid Tier token rates (Gemini 4 and Gemini Embeddings). For Free Tier keys, set `"billing": { "mode": "free" }` on that upstream slot in `config.json`.
  - Both files are static snapshots mounted read-only and can be edited directly without recreating containers.
- **Cost CLI (`gateway/src/usage-cli.mjs`)**: Breaks down `payg`, `subscription`, and `free` usage separately, including only `payg` rows in USD totals:

```bash
docker compose exec -T gateway node src/usage-cli.mjs --cost
docker compose exec -T gateway node src/usage-cli.mjs --cost --month 2026-12 --client default --nonzero
docker compose exec -T gateway node src/usage-cli.mjs --cost --upstream google-ai-studio-1 --json
```
