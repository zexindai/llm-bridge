# Codex

[English](../en/codex_config.md) | 简体中文

Codex 桌面版和 CLI 使用 `/v1/responses`。请选择当前客户端可用的 Gemini、DeepSeek、GLM 或 `chatgpt/*` 模型。

## 配置

1. 打开 Codex 主目录中的 `config.toml`。Linux 和 macOS 的默认目录为 `~/.codex/`，Windows 为 `%USERPROFILE%\.codex\`。
2. 将 [config.toml.example](../../config/codex/config.toml.example) 合并到该文件中。顶层配置项放在第一个 `[table]` 之前，已有配置节直接合并，避免重复声明。
3. 调整以下配置。将两个 URL 中的 `https://api.example.com` 替换为网关地址，例如 `http://127.0.0.1:4000`。

| 配置项 | 值 |
| --- | --- |
| `model` | 已授权的模型，例如 `google/gemini-4-hydrogen` |
| `base_url` | `https://api.example.com/v1` |
| `model_catalog_url` | `https://api.example.com/v1/codex/models` |
| `experimental_bearer_token` | `.env` 中的客户端密钥 |

保留 `model_catalog_url`，以便 Codex 识别模型能力并使用 `apply_patch` 编辑文件。目录列出 [models.json](../../config/codex/models.json) 中当前客户端可用的模型。

## 联网搜索

设置 `web_search = "live"` 后，Codex 通过网关使用 Google 搜索。若要在使用其他模型时搜索，请在 `config.json` 的对应客户端下将 `search_model` 设为该客户端可用的 Gemini 模型，例如 `google/gemini-4-hydrogen`。

每次请求最多可提交四条查询。不支持打开网址或按网站、日期筛选。

## Codex 自动识别

网关默认自动识别 Codex。如需为某个客户端固定设置，在 `config.json` 中为其设置 `"compat": ["codex"]` 可始终启用 Codex 支持，设置 `"compat": []` 可关闭。关闭后，模型目录和搜索接口返回 `404`。

## 验证连接

重启 Codex 和正在运行的 `codex app-server`。新建会话，分别测试简短问答、执行命令、编辑文件和联网搜索。
