# LLM Bridge

[English](README.md) | 简体中文

面向个人与小范围自托管的多厂商 LLM API 网关与凭据服务，基于 Node.js 24 与 Go 1.24 标准库实现，由两个容器协同运行：

- **`gateway`（Node.js 24）**：负责客户端 Bearer Key 鉴权、`(client_id, model)` 路由与备选切换，在 OpenAI 公开接口（Chat Completions、Responses、Embeddings）与各上游自己的标准接口之间转换：Google AI Platform 与 AI Studio 上的 Gemini `generateContent`、AI Platform MaaS 模型（DeepSeek、GLM）的 OpenAI 兼容 Chat、通过 OAuth 访问的 ChatGPT Responses；并将请求用量写入 SQLite 进行统计与费用估算。`gateway` 不保存上游密钥，通过 Unix Socket 向 `auth` 发起上游请求。
- **`auth`（Go 1.24）**：统一保存静态上游 API Key（`auth.env`）与 OAuth 会话凭据（`auth-credentials` 卷），通过 `app.sock` 为 `gateway` 提供上游代理，并通过 `admin.sock` 和临时 `authorize` 容器支持命令行管理与局域网 HTTPS 浏览器配对。

## 容器镜像

两个镜像以相同的版本 tag 同时发布（例如 `2.0.0`，以及 `latest`），支持 `linux/amd64` 与 `linux/arm64`，`compose.yaml` 会一并拉取：

| 镜像 | 作用 |
| --- | --- |
| [`ghcr.io/zexindai/llm-bridge-gateway`](https://github.com/zexindai/llm-bridge/pkgs/container/llm-bridge-gateway) | 面向客户端的 API 网关（Node.js 24），不保存任何上游密钥或 OAuth 令牌。 |
| [`ghcr.io/zexindai/llm-bridge-auth`](https://github.com/zexindai/llm-bridge/pkgs/container/llm-bridge-auth) | 凭据服务（Go 静态二进制 + distroless，无 shell、无 TCP 端口），一次性的 `authorize` 与 `manager` 命令也使用该镜像。 |

刻意拆分为两个镜像：即使对外暴露的 `gateway` 被攻破，上游凭据仍隔离在 `auth` 中，只能经由只读挂载的 `app.sock` Unix Socket 访问。两个镜像请始终使用相同版本。

## 快速开始

需要 Docker Compose 2.30.0 或更新版本。预构建镜像、本地构建与 OAuth 配对细则见 [部署与运维](docs/zh-CN/operations.md)。

1. 在仓库根目录准备 3 份本地配置文件：

   ```bash
   cp .env.example .env && chmod 600 .env
   cp auth.env.example auth.env && chmod 600 auth.env
   cp config.example.json config.json
   ```

   默认的 `config.example.json` 是最小配置：一个 Google AI Studio 上游、一个客户端，只需填写两个值：

   - `auth.env`：`UPSTREAM_GOOGLE_AI_STUDIO_KEY_1`，在 https://aistudio.google.com/apikey 申请的 Google AI Studio API Key
   - `.env`：`CLIENT_KEY_DEFAULT`，不少于 24 字符的随机字符串（例如 `openssl rand -hex 24`），客户端以 Bearer Token 方式使用

   如需 Google AI Platform（Gemini 及 DeepSeek、GLM 等 MaaS 模型）、主备切换、ChatGPT OAuth 或多个客户端，请改用 `config.full-example.json`，并取消 `.env` 与 `auth.env` 中相应变量的注释。`config.json` 中的每个上游和客户端都必须填写真实密钥，用不到的请删除。详见 [配置与路由](docs/zh-CN/configuration.md)。

2. 启动前检查 `config.json` 配置：

   ```bash
   # 本地源码构建场景可加 -f compose.build.yaml
   docker compose run --rm --no-deps --entrypoint node gateway src/policy-cli.mjs
   ```

3. 启动容器并确认健康状态（本地源码构建请执行 `docker compose -f compose.build.yaml up -d --build`）：

   ```bash
   docker compose up -d
   curl --fail http://127.0.0.1:4000/healthz
   ```

4. *（可选）* 为个人 ChatGPT 订阅槽位 `chatgpt-personal` 执行局域网 HTTPS 配对，详情见 [OAuth 配对与管理](docs/zh-CN/operations.md#3-oauth-配对与管理)。

5. 客户端接入参考 [Codex / Codex CLI 接入](docs/zh-CN/codex_config.md) 或 [CC Switch 接入](docs/zh-CN/cc-switch.md)，域名反代参考 [Nginx 反向代理](docs/zh-CN/operations.md#4-nginx-反向代理)。

## 接口概览

| 接口 | 类型 | 认证 | 说明 |
| --- | --- | --- | --- |
| `GET /healthz` | 服务内置 | 无 | 本地健康检查（检查 SQLite 可读性） |
| `GET /v1/models` | OpenAI 兼容 | Bearer Client Key | 返回当前客户端允许访问的静态模型与在线 OAuth 模型 |
| `POST /v1/chat/completions` | OpenAI 兼容 | Bearer Client Key | Gemini 走原生 `generateContent`，ChatGPT 转换为 Responses，MaaS 模型校验后透传 |
| `POST /v1/responses` | OpenAI 兼容 | Bearer Client Key | Gemini 走原生 `generateContent`，MaaS 模型转换为 Chat，ChatGPT 原样透传 |
| `POST /v1/embeddings` | OpenAI 兼容 | Bearer Client Key | OpenAI 文本向量接口（支持 AI Platform 与 AI Studio，兼容 `/v1/embedding`） |
| `GET /v1/codex/models` | Codex 兼容层 | Bearer Client Key | 专为 Codex 提供的模型能力目录，按客户端权限过滤 `config/codex/models.json`（仅限 Codex 请求） |
| `POST /v1/alpha/search` | Codex 兼容层 | Bearer Client Key | 专为 Codex 提供的独立网络搜索，在客户端的 `search_model` 上用 Gemini 的 Google 搜索完成（仅限 Codex 请求） |
| `GET /v1/usage` | 非标准（网关扩展） | Bearer Client Key | 查询当前 `client_id` 的累计/按日/按月/按小时用量（不暴露内部 `upstream` 名称） |

- OpenAI 兼容接口严格校验请求：未知字段返回 `400 unknown_parameter`，上游做不到的功能返回 `400 unsupported_parameter`，详见 [协议与模型支持](docs/zh-CN/configuration.md#3-协议与模型支持)。
- Codex 兼容层接口只对识别为 Codex 的请求（或配置了 `"compat": ["codex"]` 的客户端）开放，其他客户端返回 `404`。
- 在宿主机查看按客户端、模型和上游汇总的用量与费用：
  ```bash
  docker compose exec -T gateway node src/usage-cli.mjs --cost
  ```
- 关于价格快照文件（`gcp-global-standard.json`、`google-ai-studio-paid.json`）与计费模式（`payg`、`subscription`、`free`），见 [用量统计与费用估算](docs/zh-CN/configuration.md#4-用量统计与费用估算)。

## 文档导航

- [配置与路由](docs/zh-CN/configuration.md) · [部署与运维](docs/zh-CN/operations.md) · [Codex / Codex CLI 接入](docs/zh-CN/codex_config.md) · [CC Switch 接入](docs/zh-CN/cc-switch.md) · [English](README.md)

## 许可证

[MIT](LICENSE)
