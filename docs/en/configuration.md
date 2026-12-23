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
  - **Fallback**: `ai-platform` and `ai-studio` routes can specify another `ai-studio` slot as `fallback` (retries once before output begins on HTTP `401`/`403`/`429` for supported Gemini models, AI Studio embeddings, and standalone search). `siwc-responses` does not support `fallback`.
  - **`search_model`**: Optional per-client override for `POST /v1/alpha/search` (must match a permitted Google route for that client).

Validate `config.json` at any time (add `-f compose.build.yaml` for local builds, or use `docker compose exec -T gateway node src/policy-cli.mjs` while running):

```bash
docker compose run --rm --no-deps --entrypoint node gateway src/policy-cli.mjs
```

## 3. Protocol Behavior

- **Chat Completions (`POST /v1/chat/completions`)**: Supports `ai-platform` (raw payload and `gzip`/`deflate`/`br` preserved up to 64 MiB) and `ai-studio`; `siwc-responses` returns HTTP `400 unsupported_protocol`.
  - **Gemini thought signatures with tools**: Gemini requires the `thought_signature` from `tool_calls[].extra_content` on the next turn, and many clients (including Open WebUI) drop that field. When a request has `tools`, the gateway encrypts the signature into the returned tool call `id` (`gcp_call_...`, bound to the client key and model) and restores the original id and signature when the client sends the history back. Such requests are re-serialized instead of passed through, and responses are requested uncompressed.
  - **Gemini thought summaries in streams**: With `extra_body.google.thinking_config.include_thoughts`, Google streams thought summaries as `delta.content` flagged with `extra_content.google.thought` (AI Studio additionally wraps them in `<thought>`…`</thought>`). The gateway moves flagged text to `delta.reasoning_content` and strips the tags, so clients such as Open WebUI show it as reasoning; streaming chat responses are therefore requested uncompressed.
- **Responses (`POST /v1/responses`)**:
  - Reasoning: `reasoning.effort` maps to `reasoning_effort`; for Gemini models `reasoning.summary` (other than `none`) requests thought summaries via `thinking_config.include_thoughts`, returned as `reasoning` items. Chat-style `reasoning_effort` and `extra_body` sent at the top level (as Open WebUI does) are also honored.
  - Google upstreams: stateless Responses ↔ Chat Completions translation, including `apply_patch` tool calls and live web search grounding.
  - `siwc-responses`: native `/v1/responses` streaming and non-streaming passthrough with prefix stripping (for example `chatgpt/gpt-5.2-codex` → `gpt-5.2-codex`).
- **Embeddings (`POST /v1/embeddings`, alias `/v1/embedding`)**: Supports `1–32` strings, `dimensions`, and `float`/`base64` output. AI Platform serves `google/gemini-embedding-001`, `text-embedding-005`, and `text-multilingual-embedding-002`; AI Studio serves `google/gemini-embedding-001` and `google/gemini-embedding-2`.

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
docker compose exec -T gateway node src/usage-cli.mjs --cost --upstream legacy-gcp --json
```

- **Legacy migration (`migrate-usage-cli.mjs`)**: Imports historical SQLite usage data from legacy `gcp-llm-bridge` under `upstream = "legacy-gcp"`:

```bash
node gateway/src/migrate-usage-cli.mjs \
  --from /path/to/old-usage.sqlite \
  --to /path/to/new-usage.sqlite \
  --map /path/to/client-map.json \
  --legacy-env /path/to/old.env
```
