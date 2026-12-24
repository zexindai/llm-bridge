# CC Switch

[English](../en/cc-switch.md) | 简体中文

从以下两种模式中选择一种。如需 Gemini 推理摘要，请选 Responses。将 `https://api.example.com` 替换为网关地址，例如 `http://127.0.0.1:4000`。

| CC Switch 字段 | Responses | Chat Completions |
| --- | --- | --- |
| API 请求地址 | `https://api.example.com/v1` | `https://api.example.com/v1/chat/completions` |
| 上游格式 | `Responses (native)` | `OpenAI Chat Completions` |
| 完整 URL | 关闭 | 开启 |
| 保持官方 Fast 档位 | 关闭 | — |

两种模式使用相同的密钥和模型设置。

- **名称**填 `LLM Bridge`。
- **API Key** 填 `.env` 中的客户端密钥。
- **实际请求模型**填 `GET /v1/models` 返回的模型 ID，例如 `google/gemini-4-hydrogen` 或 `chatgpt/<slug>`。

若请求返回 `403 model_not_allowed`，请检查该客户端的[模型路由](configuration.md#客户端与路由)。
