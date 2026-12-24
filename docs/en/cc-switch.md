# CC Switch

English | [简体中文](../zh-CN/cc-switch.md)

Choose one of the two modes below. Use Responses for Gemini reasoning summaries. Replace `https://api.example.com` with your gateway address, such as `http://127.0.0.1:4000`.

| CC Switch field | Responses | Chat Completions |
| --- | --- | --- |
| API Request URL | `https://api.example.com/v1` | `https://api.example.com/v1/chat/completions` |
| Upstream Format | `Responses (native)` | `OpenAI Chat Completions` |
| Full URL | Off | On |
| Keep official Fast tier | Off | — |

Both modes use the same credentials and model settings.

- **Name** — `LLM Bridge`
- **API Key** — the client key from `.env`
- **Actual Request Model** — a model from `GET /v1/models`, such as `google/gemini-4-hydrogen` or `chatgpt/<slug>`

If a request returns `403 model_not_allowed`, check the client's [model routes](configuration.md#clients-and-routes).
