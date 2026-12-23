# LLM Bridge

English | [简体中文](README.zh-CN.md)

A self-hosted LLM API gateway and credential service built with Node.js 24 and Go 1.24 using standard libraries only, running as two containers:

- **`gateway` (Node.js 24)**: Authenticates client Bearer keys, routes `(client_id, model)` requests to configured upstreams with optional fallback, and translates between the public OpenAI interfaces (Chat Completions, Responses, Embeddings) and each upstream's own standard interface: Gemini `generateContent` on Google AI Platform and AI Studio, OpenAI-compatible Chat for AI Platform MaaS models (DeepSeek, GLM), and ChatGPT Responses through OAuth. It records SQLite usage and cost estimates.
- **`auth` (Go 1.24)**: Holds upstream API keys (`auth.env`) and OAuth sessions (`auth-credentials` volume), serves `gateway` over a Unix socket (`app.sock`), and provides CLI slot management (`admin.sock`) and on-demand LAN HTTPS browser OAuth pairing (`authorize` profile).

## Container Images

Both images are published together under the same version tag (for example `2.0.0`, plus `latest`) for `linux/amd64` and `linux/arm64`, and `compose.yaml` pulls both:

| Image | Role |
| --- | --- |
| [`ghcr.io/zexindai/llm-bridge-gateway`](https://github.com/zexindai/llm-bridge/pkgs/container/llm-bridge-gateway) | Client-facing API gateway (Node.js 24). Holds no upstream keys or OAuth tokens. |
| [`ghcr.io/zexindai/llm-bridge-auth`](https://github.com/zexindai/llm-bridge/pkgs/container/llm-bridge-auth) | Credential service (Go static binary on distroless, no shell, no TCP port). Also used by the one-off `authorize` and `manager` commands. |

They are kept separate on purpose: if the internet-facing `gateway` is compromised, upstream credentials stay isolated in `auth`, reachable only through the read-only `app.sock` Unix socket. Always run the same version of both images.

## Quick Start

Requires Docker Compose 2.30.0 or newer. See [Deployment & Operations](docs/en/operations.md) for prebuilt vs. local-build workflows and OAuth pairing details.

1. Prepare the 3 configuration files in the repository root:

   ```bash
   cp .env.example .env && chmod 600 .env
   cp auth.env.example auth.env && chmod 600 auth.env
   cp config.example.json config.json
   ```

   The default `config.example.json` is a minimal setup with one Google AI Studio upstream and one client, so only two values are needed:

   - `auth.env`: `UPSTREAM_GOOGLE_AI_STUDIO_KEY_1`, a Google AI Studio API key from https://aistudio.google.com/apikey
   - `.env`: `CLIENT_KEY_DEFAULT`, a random key of at least 24 characters (for example `openssl rand -hex 24`) that clients send as their Bearer token

   For Google AI Platform (Gemini and MaaS models such as DeepSeek and GLM), fallback, ChatGPT OAuth, and multiple clients, start from `config.full-example.json` instead and uncomment the extra keys in `.env` and `auth.env`. Every upstream and client in `config.json` needs a real key, so remove the ones you do not use. See [Configuration & Routing](docs/en/configuration.md).

2. Validate `config.json` before starting:

   ```bash
   # Add -f compose.build.yaml when running from a local source build
   docker compose run --rm --no-deps --entrypoint node gateway src/policy-cli.mjs
   ```

3. Start the containers (use `docker compose -f compose.build.yaml up -d --build` for local builds):

   ```bash
   docker compose up -d
   curl --fail http://127.0.0.1:4000/healthz
   ```

4. *(Optional)* Pair a personal ChatGPT OAuth slot (`chatgpt-personal`) over LAN HTTPS:

   ```bash
   docker compose --profile authorize run --rm --name llm-bridge-authorize authorize \
     --slot chatgpt-personal --ip 192.168.1.10
   # In a second terminal on the host: inspect the certificate SHA-256 fingerprint and approve the pairing code
   docker exec llm-bridge-authorize /usr/local/bin/llm-bridge-auth authorize-status
   docker exec llm-bridge-authorize /usr/local/bin/llm-bridge-auth approve <PUBLIC_LABEL>
   ```

5. Configure clients via [Codex / Codex CLI](docs/en/codex_config.md) or [CC Switch](docs/en/cc-switch.md), or put [Nginx](docs/en/operations.md#4-nginx-setup) in front.

## API Endpoints

| Endpoint | Type | Auth | Behavior |
| --- | --- | --- | --- |
| `GET /healthz` | Service | None | Local health check (verifies SQLite readability) |
| `GET /v1/models` | OpenAI-compatible | Bearer Client Key | Lists permitted static models and active OAuth models |
| `POST /v1/chat/completions` | OpenAI-compatible | Bearer Client Key | Gemini via native `generateContent`, ChatGPT via Responses translation, MaaS models passed through after validation |
| `POST /v1/responses` | OpenAI-compatible | Bearer Client Key | Gemini via native `generateContent`, MaaS models via Chat translation, ChatGPT passed through |
| `POST /v1/embeddings` | OpenAI-compatible | Bearer Client Key | OpenAI Embeddings via AI Platform or AI Studio (alias `/v1/embedding`) |
| `GET /v1/codex/models` | Codex compatibility | Bearer Client Key | Model capability catalog for Codex, filtered from `config/codex/models.json` (Codex requests only) |
| `POST /v1/alpha/search` | Codex compatibility | Bearer Client Key | Standalone web search for Codex through Gemini Google Search on the client's `search_model` (Codex requests only) |
| `GET /v1/usage` | Non-standard (Bridge) | Bearer Client Key | Per-client totals/daily/monthly/hourly usage (omits internal `upstream` names) |

- The OpenAI-compatible endpoints validate requests strictly: unknown fields return `400 unknown_parameter` and features the upstream cannot honor return `400 unsupported_parameter`. See [Protocol Behavior](docs/en/configuration.md#3-protocol-behavior).
- The Codex compatibility endpoints are available only to requests detected as Codex (or to clients configured with `"compat": ["codex"]`). Other clients get `404`.
- View usage and cost breakdowns on the host:
  ```bash
  docker compose exec -T gateway node src/usage-cli.mjs --cost
  ```
- See [Usage and Pricing](docs/en/configuration.md#4-usage-and-pricing) for pricing snapshots (`gcp-global-standard.json`, `google-ai-studio-paid.json`) and billing modes (`payg`, `subscription`, `free`).

## Documentation

- [Configuration & Routing](docs/en/configuration.md) · [Deployment & Operations](docs/en/operations.md) · [Codex / Codex CLI](docs/en/codex_config.md) · [CC Switch](docs/en/cc-switch.md) · [简体中文](README.zh-CN.md)

## License

[MIT](LICENSE)
