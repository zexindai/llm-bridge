# 配置与路由

[English](../en/configuration.md) | 简体中文

配置由仓库根目录的 3 份本地配置文件和 `config/` 下的 2 份静态目录组成：

| 文件 | 用途 | 挂载范围 | Git 管理 |
| --- | --- | --- | --- |
| `.env` | 宿主机 Compose 参数（`BIND_IP`、`PORT`、`USAGE_DATA_DIR`）、网关运行参数与客户端 `CLIENT_KEY_*` | 宿主机 Compose 与 `gateway` | `0600`，`.gitignore` 排除（模板：`.env.example`） |
| `auth.env` | 上游静态 `UPSTREAM_*` API Key | `auth` | `0600`，`.gitignore` 排除（模板：`auth.env.example`） |
| `config.json` | 上游槽位（`upstreams`）与客户端路由规则（`clients`） | `gateway` 与 `auth`（只读） | `.gitignore` 排除（模板：最小配置 `config.example.json`，完整功能 `config.full-example.json`） |
| `config/codex/models.json` | 供 `GET /v1/codex/models` 使用的 Codex 模型目录 | `gateway`（只读） | 随仓库维护 |
| `config/pricing/*.json` | 美元 Token 价格快照（`gcp-global-standard.json`、`google-ai-studio-paid.json`） | `gateway`（只读） | 随仓库维护 |

## 1. 环境变量文件

### .env

```bash
cp .env.example .env && chmod 600 .env
```

- `PORT`（`4000`）、`BIND_IP`（`127.0.0.1`）与 `USAGE_DATA_DIR`（默认使用 `bridge-usage` 命名卷，也可指定宿主机目录）用于端口绑定与数据存储。容器内部固定路径（如 `/app/config.json`、`/run/llm-bridge-auth/app.sock`、`/app/data/usage.sqlite`）已在 `compose*.yaml` 中配置。
- `USAGE_TIMEZONE`（`UTC`）、`CONNECT_TIMEOUT_MS`（`10000`）、`IDLE_TIMEOUT_MS`（`600000`）。
- `CLIENT_KEY_*`：由 `config.json` 引用的客户端 Bearer Key，长度不少于 24 字符且各客户端互不相同。上游 API Key 应放在 `auth.env`，不要写入 `.env`。

### auth.env

```bash
cp auth.env.example auth.env && chmod 600 auth.env
```

- 存放 `config.json` 中 `upstreams.<slot>.auth.secret_env` 引用的静态上游密钥（如 `UPSTREAM_GOOGLE_AI_PLATFORM_KEY`、`UPSTREAM_GOOGLE_AI_STUDIO_KEY_1`、`UPSTREAM_GOOGLE_AI_STUDIO_KEY_2`）。`.env` 与 `auth.env` 均支持以 `#` 开头的注释行。
- OAuth 会话凭据保存在 `auth-credentials` 卷的 `slots/<slot>/session.json` 中（目录 `0700`、文件 `0600`）。

## 2. 路由配置（config.json）

`config.json` 在启动时进行校验；存在结构错误、未知字段或重复 JSON 键时会报错退出。每个 `api_key` 上游都必须在 `auth.env` 中有真实密钥，每个客户端都必须在 `.env` 中有真实密钥；空值和 `replace-me` 占位符会被拒绝，用不到的上游和客户端请删除。`config.example.json` 是基于 AI Studio 的最小配置，`config.full-example.json` 演示 AI Platform（含 MaaS 模型）、主备切换、ChatGPT OAuth 与多客户端。

- **`upstreams` 段**（`auth` 与 `gateway` 共用）：
  - `ai-platform`（`vendor: "google"`, `auth.type: "api_key"`）：需配置 GCP `project_id` 与 `embedding_location`（默认 `us-central1`）。
  - `ai-studio`（`vendor: "google"`, `auth.type: "api_key"`）：Gemini Developer API 槽位，无需 `project_id`。
  - `siwc-responses`（`vendor: "openai"`, `auth.type: "oauth"`, `provider: "openai-siwc"`）：支持 `max_concurrency`（`1..16`）、`max_body_bytes` 与 `max_text_chars`。
  - `visibility`：`"shared"` 或 `"personal"`。
  - `billing`：`{ "mode": "payg" | "subscription" | "free", "pricing"?: "<profile>" }`；当 `mode` 为 `"payg"` 时，`pricing` 对应加载 `config/pricing/<profile>.json`。

- **`clients` 段**（由 `gateway` 读取）：
  - 将每个 `client_id`（对应 `.env` 中的 `key_env`）映射到有序路由规则，支持精确 `models`（`publisher/model`）或 `model_prefix`（如 `"chatgpt/"` 配合 `strip_prefix: true`）；精确 `models` 优先于前缀规则。
  - **个人上游**：仅当客户端设置 `allow_personal: true` 时，才可引用 `visibility: "personal"` 的上游（含 `fallback`）。
  - **Fallback**：`ai-platform` 与 `ai-studio` 规则可配置另一个 Google 槽位（`ai-platform` 或 `ai-studio`）作为 `fallback`。Gemini 请求（含 Codex 独立搜索）与 AI Studio 向量在输出开始前遇到 HTTP `401`/`403`/`429` 时会在备选上重试一次；请求会按备选后端重新生成，另一后端的思考签名改用占位签名。MaaS 模型不重试；`siwc-responses` 不支持 `fallback`。
  - **`search_model`**：可选，Codex 独立搜索（`POST /v1/alpha/search`）使用的模型，须落在该客户端允许的 Google 路由上。
  - **`compat`**：可选的客户端兼容层列表。不写时由各兼容层按请求自动识别自己的客户端（Codex 依据 `originator` / `User-Agent` 请求头识别）；`["codex"]` 表示对该客户端始终启用 Codex 兼容层，`[]` 表示关闭所有兼容层。见 [Codex 兼容层](#codex-兼容层)。

可随时运行策略检查 CLI 校验 `config.json`（本地源码构建可加 `-f compose.build.yaml`，容器运行中可执行 `docker compose exec -T gateway node src/policy-cli.mjs`）：

```bash
docker compose run --rm --no-deps --entrypoint node gateway src/policy-cli.mjs
```

## 3. 协议与模型支持

客户端只使用 OpenAI 公开接口，每个上游只收到它自己的标准接口。上游接口由路由决定：

| 路由 | 上游接口 |
| --- | --- |
| `ai-platform` 上的 `google/*` 模型，以及 `ai-studio` 上的所有模型 | Gemini `generateContent` / `streamGenerateContent` |
| `ai-platform` 上的其他发布者（MaaS，如 `deepseek-ai/*`、`zai-org/*`） | OpenAI 兼容 Chat Completions |
| `siwc-responses`（如 `chatgpt/*`） | ChatGPT Responses |

### 请求校验

- 网关校验顶层字段，每个输入项、工具和内容片段的 `type`，以及网关会读取的子字段。
- 未知字段返回 `400 unknown_parameter`，例如 `client_metadata`、`extra_body`，或 Responses 请求顶层的 `reasoning_effort`。
- 上游做不到的标准功能返回 `400 unsupported_parameter`，例如 `store: true`、`previous_response_id`、`conversation`、`background`，以及 Chat 的 `n > 1` 和 `logprobs`。
- 取值等于标准默认值的参数会被接受并省略：Chat 的 `frequency_penalty` / `presence_penalty` 为 `0`，以及 Gemini 上 `verbosity` / `text.verbosity` 为 `medium`。
- 以下字段接受但无效果：`metadata`、`prompt_cache_key`、`prompt_cache_options`、`safety_identifier`、`service_tier`、`user`、`truncation`、`stream_options`（Responses）。
- 错误统一使用标准的 `{ "error": { "message", "type", "param", "code" } }` 对象。上游错误会转成这个格式，HTTP 状态码和 `Retry-After` 原样返回。

### Gemini（Chat Completions 与 Responses）

- **思考强度**：`reasoning.effort` / `reasoning_effort` 映射为 Gemini 的思考档位（`minimal`/`low` → 低，`medium` → 中，`high` → 高，`xhigh`/`max` → 模型支持的最高档）。`none` 在模型允许时关闭思考，否则返回 400。
- **思考摘要**：Responses 设置 `reasoning.summary`（非 `none`）时，摘要以 `reasoning` 项返回。Chat Completions 没有对应的标准字段，因此不返回。
- **思考签名**：Gemini 需要在下一轮收到自己的签名。Responses 把签名放在 `reasoning` 项的 `encrypted_content` 里，Chat Completions 把签名封存在 `tool_calls[].id` 里。两者都经过加密，并与客户端 Key、模型和后端绑定，请原样回传历史。签名无法还原时（换了客户端 Key 或模型，或切换了后端），网关改用占位签名：请求照常成功，只是那一轮失去推理上下文。
- **工具**：

| 工具 | Gemini | 返回为 |
| --- | --- | --- |
| `function`、`namespace` | 函数声明 | `function_call` / `tool_calls` |
| `custom` | 只有一个 `input` 字符串参数的函数 | `custom_tool_call` |
| `tool_search`（`execution: "client"`）、`shell`（本地）、`apply_patch` | 固定参数的函数 | `tool_search_call` / `shell_call` / `apply_patch_call` |
| `web_search`（Responses）、`web_search_options`（Chat） | Google 搜索 | `web_search_call` 与 `url_citation` 引用 |
| `code_interpreter` | 代码执行 | `code_interpreter_call` |
| 服务端 `tool_search`、容器 `shell`、`file_search`、`mcp`、`image_generation`、`computer` | — | `400 unsupported_parameter` |

- **`tool_choice`**：`required` 和指定函数会强制调用函数。Gemini 无法被强制执行 Google 搜索或代码执行，因此只要求内置工具的 `tool_choice` 返回 400。
- **`parallel_tool_calls: false`**：网关每次回复最多交付一个函数调用，并要求模型逐个调用工具。
- **`max_tool_calls`**：有内置工具可用时返回 400，因为 Google 执行这些工具时没有可配置的次数上限。
- **惩罚参数**：Gemini 4 拒绝非零的 `frequency_penalty` / `presence_penalty`（"Penalty is not enabled for this model"）；`0` 会被省略。
- **其他结束原因**（如 `MALFORMED_FUNCTION_CALL`）：Chat 返回 `502`（流式时按下文的流内错误处理），Responses 返回 `response.failed`。

### Chat Completions（`POST /v1/chat/completions`）

- 响应只包含标准字段（没有 `reasoning_content` 或 `extra_content`）。引用放在 `message.annotations`；设置 `stream_options.include_usage` 时，用量在最后一个 chunk 返回。
- 流式响应开始后如果出错，网关发送 `data: {"error": {...}}`，然后结束流，不发 `[DONE]`。OpenAI SDK 会把它作为 API 错误抛出。
- **ChatGPT**（`siwc-responses`）：转换为 ChatGPT Responses。`temperature`、`top_p`、`max_tokens`、`max_completion_tokens`、`stop` 和 `seed` 返回 `400 unsupported_parameter`。有工具调用的轮次，推理状态保存在 `tool_calls[].id` 里。
- **MaaS**：校验后转发原始字节（保留压缩，上限 64 MiB），上游响应原样返回。

### Responses（`POST /v1/responses`）

- **Gemini**：完整的 Responses 映射，支持 `configuration_update` 和 `additional_tools` 输入项；`compaction` 项返回 400。
- **MaaS**：转换为标准 Chat Completions。`custom` 工具映射为 Chat 自定义工具，`allowed_tools` 映射为 Chat 的 `allowed_tools`，`text.verbosity` 映射为 `verbosity`。客户端执行的 `tool_search`、`shell` 和 `apply_patch` 与 Gemini 一样转为函数。历史里的 `reasoning`、`web_search_call` 和 `code_interpreter_call` 项会被忽略，`code_interpreter` 返回 400。上游支持不完整：DeepSeek 只接受名为 `apply_patch` 的自定义工具，GLM 不接受自定义工具，两者都不接受 `allowed_tools`，这些情况会返回上游的 400。
- **ChatGPT**：原样透传并去掉前缀（如 `chatgpt/gpt-5.2-codex` → `gpt-5.2-codex`）。`auth` 会按白名单检查请求内容。

### Codex 兼容层

Codex 会发送少量非标准内容，由 Codex 兼容层处理。兼容层只对 Codex 发出的请求生效，识别方式是：`originator` 请求头为 `codex`，或以 `codex_` / `codex-` 开头（如 `codex_exec`、`codex_cli_rs`、`codex-tui`），或者 `User-Agent` 以同样的名字开头。客户端的 `compat` 配置可以覆盖自动识别（见上文）。兼容层做三件事：

- 去掉顶层的 `client_metadata` 字段；
- 提供 `GET /v1/codex/models` 和 `POST /v1/alpha/search`（其他请求返回 `404`）；
- 把 Codex 的 `apply_patch` 自定义工具以函数形式发给 GLM，因为 GLM 不接受自定义工具。

没有识别为 Codex 的请求仍然严格校验，`client_metadata` 返回 400。请求日志的 `compat` 字段记录实际启用的兼容层。

### Embeddings（`POST /v1/embeddings`，兼容 `/v1/embedding`）

支持 `1–32` 条文本、`dimensions` 与 `float`/`base64` 返回格式；AI Platform 支持 `google/gemini-embedding-001`、`text-embedding-005`、`text-multilingual-embedding-002`，AI Studio 支持 `google/gemini-embedding-001` 与 `google/gemini-embedding-2`。

## 4. 用量统计与费用估算

- **SQLite 统计**：`gateway` 按 `(client_id, hour_utc, upstream, route, model)` 将每小时用量聚合写入 `usage_buckets`。更换客户端 `CLIENT_KEY_*` 后，历史记录仍连续保留在同一 `client_id` 下。
- **客户端查询接口（`GET /v1/usage`）**：返回当前客户端的 `totals`、`daily`、`hourly`、`models` 与 `routes`（支持 `?date=YYYY-MM-DD`、`?month=YYYY-MM`、`?hour=YYYY-MM-DDTHH`），不对外返回内部 `upstream` 名称。
- **价格快照**：
  - `config/pricing/gcp-global-standard.json`：Google AI Platform Global Standard 按量付费费率（覆盖 Gemini 4、DeepSeek、GLM 与 Gemini 向量模型）。
  - `config/pricing/google-ai-studio-paid.json`：Google AI Studio 付费层级费率（覆盖 Gemini 4 与 Gemini 向量模型）；若某把 Key 为免费层级，请在 `config.json` 对应上游槽位设置 `"billing": { "mode": "free" }`。
  - 两份文件均以只读方式挂载进容器，直接修改即可在后续统计中生效，无需重建容器。
- **费用查询 CLI（`gateway/src/usage-cli.mjs`）**：分别统计 `payg`、`subscription` 与 `free` 用量，仅将 `payg` 计入美元金额汇总：

```bash
docker compose exec -T gateway node src/usage-cli.mjs --cost
docker compose exec -T gateway node src/usage-cli.mjs --cost --month 2026-12 --client default --nonzero
docker compose exec -T gateway node src/usage-cli.mjs --cost --upstream google-ai-studio-1 --json
```
