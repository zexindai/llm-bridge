# CC Switch 接入指南

[English](../en/cc-switch.md) | 简体中文

CC Switch 可按两种模式接入 `gateway`：**Chat Completions** 模式（`/v1/chat/completions`）或 **Responses (native)** 模式（`/v1`）。两种模式都支持 Google、MaaS 与 `chatgpt/*` 模型。

## 1. OpenAI Chat Completions 模式

适用于由 CC Switch 在客户端侧完成 Responses → Chat Completions 转换后再交给 `gateway`：

| CC Switch 字段 | 配置值 |
| --- | --- |
| 名称 | `LLM Bridge` |
| API Key | `.env` 中的客户端 `CLIENT_KEY_*` |
| API 请求地址 | `https://api.example.com/v1/chat/completions`（或 `http://BRIDGE_HOST:4000/v1/chat/completions`） |
| 实际请求模型 | 例如 `google/gemini-4-hydrogen`（或 `google/gemini-4-carbon`） |
| 上游格式 | `OpenAI Chat Completions` |
| 完整 URL | 开启 |

> 注：Chat Completions 请求只能使用标准字段，未知字段返回 `400 unknown_parameter`。`chatgpt/*` 模型不支持 `temperature`、`top_p`、`max_tokens`、`stop` 和 `seed`，会返回 `400 unsupported_parameter`。Chat Completions 没有 Gemini 思考摘要的字段，要看思考摘要请使用 **Responses (native)** 模式。

## 2. Responses (native) 模式

由 `gateway` 直接处理 Responses 请求：

| CC Switch 字段 | 配置值 |
| --- | --- |
| 名称 | `LLM Bridge` |
| API Key | `.env` 中的客户端 `CLIENT_KEY_*` |
| API 请求地址 | `https://api.example.com/v1`（或 `http://BRIDGE_HOST:4000/v1`） |
| 实际请求模型 | 例如 `google/gemini-4-hydrogen`，或 `GET /v1/models` 中的 `chatgpt/<slug>` |
| 上游格式 | `Responses (native)` |
| 保持官方 Fast 档位 | 关闭 |
| 完整 URL | 关闭 |

地址以 `/v1` 结尾时，客户端会自动请求 `/v1/responses`。模型需在 `config.json` 对应客户端的路由规则中放行，未允许的模型会返回 `403 model_not_allowed`。
