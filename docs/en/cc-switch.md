# CC Switch Setup

English | [简体中文](../zh-CN/cc-switch.md)

CC Switch can connect to `gateway` via either **Chat Completions** (`/v1/chat/completions`) or **Responses (native)** (`/v1`). Both modes support Google, MaaS, and `chatgpt/*` models.

## 1. OpenAI Chat Completions Mode

Use when CC Switch translates Codex Responses calls into OpenAI Chat Completions:

| CC Switch Field | Setting |
| --- | --- |
| Name | `LLM Bridge` |
| API Key | Client `CLIENT_KEY_*` from `.env` |
| API Request URL | `https://api.example.com/v1/chat/completions` (or `http://BRIDGE_HOST:4000/v1/chat/completions`) |
| Actual Request Model | e.g. `google/gemini-4-hydrogen` (or `google/gemini-4-carbon`) |
| Upstream Format | `OpenAI Chat Completions` |
| Full URL | Enabled |

> Note: Chat Completions requests must use standard fields only; unknown fields return HTTP `400 unknown_parameter`. For `chatgpt/*` models, `temperature`, `top_p`, `max_tokens`, `stop` and `seed` return `400 unsupported_parameter`. Chat Completions has no field for Gemini thought summaries; use Responses (native) mode to see them.

## 2. Responses (native) Mode

Use when CC Switch forwards Responses payloads natively to `gateway`:

| CC Switch Field | Setting |
| --- | --- |
| Name | `LLM Bridge` |
| API Key | Client `CLIENT_KEY_*` from `.env` |
| API Request URL | `https://api.example.com/v1` (or `http://BRIDGE_HOST:4000/v1`) |
| Actual Request Model | e.g. `google/gemini-4-hydrogen` (or `chatgpt/<slug>` from `GET /v1/models`) |
| Upstream Format | `Responses (native)` |
| Keep official Fast tier | Disabled |
| Full URL | Disabled |

With the URL ending in `/v1`, the client posts to `/v1/responses`. Models must be permitted in the client's `config.json` rules; other models return HTTP `403 model_not_allowed`.
