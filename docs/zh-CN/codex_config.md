# Codex / Codex CLI 直连配置

[English](../en/codex_config.md) | 简体中文

Codex 桌面版与 Codex CLI 直接连接 `gateway` 的 `/v1/responses` 接口：Google 模型转换为 Gemini，MaaS 模型（DeepSeek、GLM）转换为 OpenAI 兼容 Chat，ChatGPT OAuth 的 `chatgpt/*` 模型原样透传。

## 准备 `config.toml`

把 [config.toml.example](../../config/codex/config.toml.example) 合并进 Codex 主目录（Linux/macOS 为 `~/.codex/`，Windows 为 `%USERPROFILE%\.codex\`）下的 `config.toml`。顶层配置项要放在第一个 `[table]` 之前：

```toml
model = "google/gemini-4-hydrogen"
model_provider = "llm_bridge"
model_reasoning_effort = "low"
model_reasoning_summary = "none"
web_search = "live"

[features]
api_key_model_discovery = true
standalone_web_search = true

[model_providers.llm_bridge]
name = "LLM Bridge"
base_url = "https://api.example.com/v1"
model_catalog_url = "https://api.example.com/v1/codex/models"
experimental_bearer_token = "REPLACE_WITH_CLIENT_KEY"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
supports_standalone_web_search = true
stream_idle_timeout_ms = 630000

[model_providers.llm_bridge.capabilities]
remote_compaction = "unsupported"
external_web_access = true
```

按需修改 `base_url` 和 `model_catalog_url`（`https://your-domain/v1…` 或 `http://BRIDGE_HOST:4000/v1…`）、`experimental_bearer_token`（填 `.env` 中的某个 `CLIENT_KEY_*`）以及 `model`（如 `google/gemini-4-hydrogen` 或 `google/gemini-4-neon`）。

模型目录由网关根据 [config/codex/models.json](../../config/codex/models.json) 提供，并按客户端可用的模型过滤，Codex 客户端不需要本地目录文件。Codex 依赖这份目录：没有它，Codex 会退回默认的模型元数据，也不会提供 `apply_patch`。标准的模型列表 `GET /v1/models` 不能代替它。

## Codex 兼容层

网关根据 Codex 请求的 `originator` / `User-Agent` 请求头自动识别 Codex，并启用 Codex 兼容层，网关侧不需要任何配置。兼容层会去掉 Codex 发送的非标准字段 `client_metadata`，提供目录和搜索接口，并为 GLM 适配 `apply_patch`。如需对某个客户端强制开启或关闭，在 `config.json` 中设置 `compat`（见 [Codex 兼容层](configuration.md#codex-兼容层)）。

## 搜索与多上游使用

- 设置 `web_search = "live"` 后，Codex 通过 `POST /v1/alpha/search` 联网搜索，网关用 Gemini 的 Google 搜索完成，返回带来源的结果与 URL。在 `config.json` 中为客户端设置 `search_model`（如 `"google/gemini-4-hydrogen"`），使用 DeepSeek 或 GLM 对话时也能用 Gemini 搜索。
- 搜索请求用到网关不支持的操作时（打开网页、严格的域名或时间过滤、超过四个查询），返回 400，模型会改用普通查询重试。
- 如果客户端在 `config.json` 中设置了 `allow_personal: true` 且包含 `model_prefix: "chatgpt/"` 规则，也可以在 `/v1/responses` 上使用 `chatgpt/<slug>` 模型，可用的 slug 见 `GET /v1/models`。

## 验证

1. 确认 `curl --fail http://BRIDGE_HOST:4000/healthz` 返回 `{"status":"ok"}`。
2. 重启 Codex（以及正在运行的 `codex app-server` 守护进程）。
3. 新开会话，测试简短文本、执行命令、改文件（`apply_patch`）和联网搜索。

思考状态（`encrypted_content`）与客户端 Key 和模型绑定。更换 Key 后建议新开会话以保留完整的推理上下文；旧会话仍可继续使用。
