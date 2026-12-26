# 配置与路由

[English](../en/configuration.md) | 简体中文

## 配置文件

单个 AI Studio 客户端可从 [config.example.json](../../config.example.json) 开始。如需 AI Platform、ChatGPT、主备切换或多个客户端，将 [config.full-example.json](../../config.full-example.json) 复制为 `config.json`。删除不用的客户端、路由和上游。使用 AI Platform 时记得替换 `your-gcp-project-id`。

| 文件 | 用途 |
| --- | --- |
| [`.env`](../../.env.example) | 网络、存储、超时和客户端密钥 |
| [`auth.env`](../../auth.env.example) | 上游 API 密钥 |
| `config.json` | 上游、模型权限和路由 |
| [`config/codex/models.json`](../../config/codex/models.json) | Codex 模型目录 |
| [`config/pricing/`](../../config/pricing/) | 估算费用的价格表 |

用 `chmod 600 .env auth.env` 限制密钥文件的访问权限。取消 `config.json` 引用的各密钥变量的注释并填写实际值。缺少密钥或保留占位值会导致启动失败。配置生效步骤见[启动与更新](operations.md#启动与更新)。

## 环境变量

### .env

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `BIND_IP` | `127.0.0.1` | API 绑定的宿主机地址 |
| `PORT` | `4000` | API 端口 |
| `USAGE_DATA_DIR` | `bridge-usage` 卷 | 宿主机上的用量数据目录 |
| `USAGE_TIMEZONE` | `UTC` | 用量统计时区 |
| `CONNECT_TIMEOUT_MS` | `10000` | 上游连接超时，单位为毫秒 |
| `IDLE_TIMEOUT_MS` | `600000` | 上游空闲超时，单位为毫秒 |
| `CLIENT_KEY_*` | — | 每个客户端的独立密钥，至少 24 个字符 |

### auth.env

为每个 Google 上游填写 API 密钥。变量名由该上游的 `auth.secret_env` 指定，例如 `UPSTREAM_GOOGLE_AI_STUDIO_KEY_1`。ChatGPT 使用[浏览器登录](operations.md#chatgpt-登录)。

## config.json

保留 `"version": 1`，在 `upstreams` 和 `clients` 中各配置至少一项。未知字段和重复的 JSON 键会导致校验失败。[快速开始](../../README.zh-CN.md#快速开始)中的检查命令会校验配置并列出路由。密钥在启动时另行检查。

### 上游

| `protocol` | `vendor` | 服务 | 设置 |
| --- | --- | --- | --- |
| `ai-platform` | `google` | Google AI Platform，支持 Gemini、MaaS 和向量模型 | `auth.type` 设为 `api_key`，填写 `auth.secret_env` 和 `project_id`，可选 `embedding_location`（默认 `us-central1`） |
| `ai-studio` | `google` | Google AI Studio，支持 Gemini 和向量模型 | `auth.type` 设为 `api_key`，填写 `auth.secret_env` |
| `siwc-responses` | `openai` | ChatGPT 订阅 | 将 `auth` 设为 `{"type":"oauth","provider":"openai-siwc","app":"chatgpt-oauth"}` |

- `visibility` 可设为 `shared` 或 `personal`。使用 `personal` 上游的客户端需单独授权，备用上游也一样。
- `billing.mode` 可设为 `payg`（默认）、`subscription` 或 `free`。仅 `payg` 可设置 `billing.pricing`，填写去掉 `.json` 后缀的价格表文件名。
- ChatGPT 可设置 `max_concurrency`（1–16）、`max_body_bytes` 和 `max_text_chars`。

生成前，auth 会独立检查订阅模型目录。网关展示模型列表时使用的缓存不参与这项检查。同一槽位、同一访问令牌和同一次配对的并发请求会共享正在进行的查询。`siwc-responses` 上游可选填 `catalog_ttl_seconds`，允许 0 到 60 的整数。默认值 0 保持实时检查。建议设为 60，已确认可见的模型最多复用 60 秒，模型可见性的变化也可能延迟这么久才生效。找不到模型时会重新查询，查询失败不会延用旧结果。刷新令牌、撤销授权或重新配对后旧结果失效。请先升级两个服务，再添加该字段。

### 客户端与路由

| 字段 | 用途 |
| --- | --- |
| `key_env` | `.env` 中的客户端密钥变量名 |
| `routes` | 该客户端可用的模型和上游 |
| `label` | 日志和用量报表中的名称，默认为客户端 ID |
| `allow_personal` | 设为 `true` 以允许使用个人上游 |
| `search_model` | Codex 联网搜索使用的 Gemini 模型，须在该客户端的可用范围内 |
| `compat` | 可选，用于覆盖 [Codex 自动识别](codex_config.md#codex-自动识别) |

每条路由需指定 `upstream`，并用 `models` 精确匹配模型 ID 或用 `model_prefix` 匹配前缀。精确匹配优先。Google 模型使用 `publisher/model` 格式。ChatGPT 路由设置 `"model_prefix": "chatgpt/"` 和 `"strip_prefix": true` 后，客户端就能用 `chatgpt/<slug>` 请求模型。若只想放行并列出部分模型，可在前缀路由中加上 `models`，例如 `"models": ["chatgpt/gpt-6.3-astra"]`。

如果多个客户端使用相同的模型列表，可以在顶层可选字段 `model_groups` 中定义，然后在任意 `models` 列表中用 `@名称` 引用，可单独使用，也可与其他模型 ID 混写：

```json
"model_groups": { "standard": ["google/gemini-helium", "google/gemini-4-neon"] }
```

路由中即可写 `"models": ["@standard", "google/gemini-4-carbon"]`。组内不能再引用其他组。

Gemini 和向量模型可用 `fallback` 指定另一个支持该模型的 Google 上游。开始输出前遇到 HTTP `401`、`403` 或 `429` 时，网关会在备用上游重试一次。AI Studio 向量请求的备用上游也需使用 AI Studio。MaaS 和 ChatGPT 请求不切换上游。

网关启动和 policy 命令会对向量模型与上游不匹配、备用上游无法生效等情况发出警告。旧配置仍可加载。路由表显示实际可切换的模型。JSON 输出中的 `fallback` 保留配置值，`effective_fallbacks` 列出每个模型实际可用的备用上游或 `null`，`warnings` 列出配置问题。未限制模型列表的前缀路由会在收到请求时按具体模型再次判断。

批量向量请求只在最终上游统计一次请求。每个上游分别记录自己消耗的 token，后续操作失败也保留之前的用量。转换后的 Responses 即使返回 HTTP 200，明确失败或被内容过滤也计为失败，达到指定输出上限计为成功。以上规则仅影响新增记录。

## 模型与请求

- 通过 `GET /v1/models` 查看可用模型。模型可带 `name` 显示名称：ChatGPT 模型取自订阅的模型目录，`google/` 模型取自 AI Studio 的模型目录。模型目录缓存一小时。请求未获授权的模型会返回 `404 model_not_found`，提示中会列出该密钥可用的模型。
- 使用 OpenAI 标准字段。在 Gemini 和 MaaS 请求中，未知参数返回 `400 unknown_parameter`。不支持的选项会返回 `400 unsupported_parameter`，例如 `store: true`、`previous_response_id`、`background: true` 或 Chat Completions 的 `n > 1`。
- 每轮请求都要带上对话历史，原样保留 `reasoning` 项和工具调用 ID。更换客户端密钥或模型可能导致推理上下文中断。

### Gemini

- Responses 使用 `reasoning.effort`，Chat Completions 使用 `reasoning_effort`。可选 `minimal`、`low`、`medium`、`high`、`xhigh` 或 `max`。仅支持关闭推理的模型可使用 `none`。
- 如需推理摘要，请使用 Responses 并将 `reasoning.summary` 设为 `auto`、`concise` 或 `detailed`。
- `verbosity` 或 `text.verbosity` 可省略或设为 `medium`。使用 Gemini 4 时，省略 `frequency_penalty` 和 `presence_penalty`，或将两者设为 `0`。

| 工具 | 支持情况 |
| --- | --- |
| `function`、`custom` | 两种接口均支持 |
| `web_search`（Responses）、`web_search_options`（Chat Completions） | Google 搜索，附来源引用 |
| `namespace`、客户端 `tool_search`、本地 `shell`、`apply_patch`、`code_interpreter` | Responses |
| 服务端 `tool_search`、容器 `shell`、`file_search`、`mcp`、`image_generation`、`computer` | 不支持 |

可用 `tool_choice` 强制调用函数，用 `parallel_tool_calls: false` 将每次回复限制为最多一次函数调用。联网搜索和代码执行无法强制调用，启用时不支持 `max_tool_calls`。

### DeepSeek 与 GLM（AI Platform MaaS）

使用 Responses 时，DeepSeek 仅接受名为 `apply_patch` 的自定义工具，GLM 不接受自定义工具。两者都不支持 `allowed_tools` 和 `code_interpreter`。

### ChatGPT

- Chat Completions 不支持 `temperature`、`top_p`、`max_tokens`、`max_completion_tokens`、`stop`、`seed`，也不支持非零的 `frequency_penalty` 或 `presence_penalty`。
- Responses 仅接受 `model`、`input`、`instructions`、`tools`、`tool_choice`、`parallel_tool_calls`、`reasoning`、`text`、`include`、`prompt_cache_key`、`store: false` 和 `stream`。

### Embeddings

`input` 可传入一个非空字符串或由 1–32 个非空字符串组成的数组。可选字段包括 `dimensions` 和 `encoding_format`（`float` 或 `base64`）。

| 服务 | 模型 |
| --- | --- |
| AI Platform | `google/gemini-embedding-001`、`google/text-embedding-005`、`google/text-multilingual-embedding-002` |
| AI Studio | `google/gemini-embedding-001`、`google/gemini-embedding-2` |

## 用量与计价

`GET /v1/usage` 返回当前客户端的用量。可用 `?date=YYYY-MM-DD`、`?month=YYYY-MM` 或 `?hour=YYYY-MM-DDTHH` 任选一个时段查询。只要客户端 ID 不变，更换密钥会保留历史用量。

示例中，AI Platform 使用 `gcp-global-standard.json`，AI Studio 付费密钥使用 `google-ai-studio-paid.json`。修改价格表后，下次查询即生效，无需重启。AI Studio 免费密钥对应的上游应设置 `"billing": {"mode":"free"}`。

在宿主机运行以下命令估算费用。报表分别列出 `payg`、`subscription` 和 `free` 用量，仅将 `payg` 计入美元总额。时段可用 `--date`、`--month`、`--hour` 任选一个，也可用 `--from`、`--to` 指定日期范围（含首尾两天，可只填一端）。加 `--by day` 按日分组明细，汇总仍为整个时段。

```bash
docker compose exec -T gateway node src/usage-cli.mjs --cost
docker compose exec -T gateway node src/usage-cli.mjs --cost --month 2026-12 --client default --nonzero
docker compose exec -T gateway node src/usage-cli.mjs --cost --upstream google-ai-studio-1 --json
docker compose exec -T gateway node src/usage-cli.mjs --cost --from 2026-12-01 --to 2026-12-15 --by day --nonzero
```
