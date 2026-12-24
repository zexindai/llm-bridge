# LLM Bridge

[English](README.md) | 简体中文

LLM Bridge 是一个自托管网关，通过统一的 OpenAI 兼容 API 接入 Google AI Platform、Google AI Studio 和 ChatGPT 订阅，支持 Chat Completions、Responses 和 Embeddings。你可以为每个客户端指定可用模型、查看用量并估算费用。

## 快速开始

准备 Docker Compose 2.30.0 或更新版本和一个 [Google AI Studio API 密钥](https://aistudio.google.com/apikey)。最小配置包含一个 AI Studio 上游和一个客户端。如需 AI Platform、ChatGPT、主备切换或多个客户端，见[配置与路由](docs/zh-CN/configuration.md)。

1. 在仓库根目录创建配置文件。

   ```bash
   cp .env.example .env && chmod 600 .env
   cp auth.env.example auth.env && chmod 600 auth.env
   cp config.example.json config.json
   ```

2. 替换两处密钥占位值。

   - 在 `auth.env` 中，将 `UPSTREAM_GOOGLE_AI_STUDIO_KEY_1` 设为 AI Studio API 密钥。
   - 在 `.env` 中，将 `CLIENT_KEY_DEFAULT` 设为至少 24 个字符的随机客户端密钥。可用 `openssl rand -hex 24` 生成。

3. 检查路由，使用已发布的镜像启动服务，或[从源码构建](docs/zh-CN/operations.md#启动与更新)。健康检查应返回 `{"status":"ok"}`。

   ```bash
   docker compose run --rm --no-deps --entrypoint node gateway src/policy-cli.mjs
   docker compose up -d
   curl --fail --retry 5 --retry-connrefused http://127.0.0.1:4000/healthz
   ```

4. 将客户端的 API 地址设为 `http://127.0.0.1:4000/v1`，API 密钥填 `CLIENT_KEY_DEFAULT` 的值。具体设置见 [Codex](docs/zh-CN/codex_config.md) 或 [CC Switch](docs/zh-CN/cc-switch.md)。

## API 接口

除 `/healthz` 外，所有请求都需在请求头 `Authorization: Bearer <key>` 中提供客户端密钥。

| 接口 | 用途 |
| --- | --- |
| `GET /healthz` | 健康检查 |
| `GET /v1/models` | 列出当前客户端可用的模型 |
| `POST /v1/chat/completions` | OpenAI Chat Completions |
| `POST /v1/responses` | OpenAI Responses |
| `POST /v1/embeddings` | OpenAI Embeddings（也支持 `/v1/embedding`） |
| `GET /v1/usage` | 查看当前客户端的用量 |
| `GET /v1/codex/models` | 模型目录，仅限 Codex |
| `POST /v1/alpha/search` | 联网搜索，仅限 Codex |

请使用 OpenAI 标准请求字段。各模型的限制见[模型与请求](docs/zh-CN/configuration.md#模型与请求)。

## 文档

- [配置与路由](docs/zh-CN/configuration.md)介绍上游、客户端路由、用量和计价。
- [部署与运维](docs/zh-CN/operations.md)介绍容器镜像、ChatGPT 登录、Nginx 和日志。

## 许可证

[MIT](LICENSE)
