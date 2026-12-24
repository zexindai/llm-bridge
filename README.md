# LLM Bridge

English | [简体中文](README.zh-CN.md)

LLM Bridge is a self-hosted gateway for Google AI Platform, Google AI Studio and ChatGPT subscriptions. It provides one OpenAI-compatible API for Chat Completions, Responses and Embeddings. You can control which models each client can use, track usage and estimate costs.

## Quick Start

You need Docker Compose 2.30.0 or later and a [Google AI Studio API key](https://aistudio.google.com/apikey). The minimal setup uses one AI Studio upstream and one client. For AI Platform, ChatGPT, fallback or multiple clients, see [Configuration](docs/en/configuration.md).

1. Create the configuration files in the repository root.

   ```bash
   cp .env.example .env && chmod 600 .env
   cp auth.env.example auth.env && chmod 600 auth.env
   cp config.example.json config.json
   ```

2. Replace both placeholder keys.

   - In `auth.env`, set `UPSTREAM_GOOGLE_AI_STUDIO_KEY_1` to your AI Studio API key.
   - In `.env`, set `CLIENT_KEY_DEFAULT` to a random client key of at least 24 characters. Generate one with `openssl rand -hex 24`.

3. Check the routes and start the services using the published images or [build from source](docs/en/operations.md#start-and-update). The health check should return `{"status":"ok"}`.

   ```bash
   docker compose run --rm --no-deps --entrypoint node gateway src/policy-cli.mjs
   docker compose up -d
   curl --fail --retry 5 --retry-connrefused http://127.0.0.1:4000/healthz
   ```

4. Set the client's base URL to `http://127.0.0.1:4000/v1` and its API key to the value of `CLIENT_KEY_DEFAULT`. See [Codex](docs/en/codex_config.md) or [CC Switch](docs/en/cc-switch.md) for client settings.

## API Endpoints

All endpoints except `/healthz` require the header `Authorization: Bearer <key>` with your client key.

| Endpoint | Purpose |
| --- | --- |
| `GET /healthz` | Health check |
| `GET /v1/models` | List models available to this client |
| `POST /v1/chat/completions` | OpenAI Chat Completions |
| `POST /v1/responses` | OpenAI Responses |
| `POST /v1/embeddings` | OpenAI Embeddings (also `/v1/embedding`) |
| `GET /v1/usage` | View this client's usage |
| `GET /v1/codex/models` | Model catalog for Codex only |
| `POST /v1/alpha/search` | Web search for Codex only |

Use standard OpenAI request fields. See [Models and Requests](docs/en/configuration.md#models-and-requests) for model-specific limits.

## Documentation

- [Configuration](docs/en/configuration.md) covers upstreams, client routes, usage and pricing.
- [Deployment & Operations](docs/en/operations.md) covers container images, ChatGPT sign-in, Nginx and logs.

## License

[MIT](LICENSE)
