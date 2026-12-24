# Codex

English | [简体中文](../zh-CN/codex_config.md)

Codex desktop and CLI use `/v1/responses`. Choose a Gemini, DeepSeek, GLM or `chatgpt/*` model available to your client.

## Configuration

1. Open `config.toml` in your Codex home directory (`~/.codex/` on Linux and macOS, `%USERPROFILE%\.codex\` on Windows).
2. Merge [config.toml.example](../../config/codex/config.toml.example) into the file. Put top-level keys before the first `[table]` and merge existing sections without repeating headers.
3. Adjust the following settings. Replace `https://api.example.com` in both URLs with your gateway address, such as `http://127.0.0.1:4000`.

| Setting | Value |
| --- | --- |
| `model` | An allowed model, such as `google/gemini-4-hydrogen` |
| `base_url` | `https://api.example.com/v1` |
| `model_catalog_url` | `https://api.example.com/v1/codex/models` |
| `experimental_bearer_token` | The client key from `.env` |

Keep `model_catalog_url` so Codex can discover model capabilities and use `apply_patch` to edit files. The catalog lists models in [models.json](../../config/codex/models.json) that your client can use.

## Web Search

With `web_search = "live"`, Codex uses Google Search through the gateway. To search while using other models, edit the client's entry in `config.json`. Set `search_model` to an allowed Gemini model such as `google/gemini-4-hydrogen`.

Send up to four queries per request. Opening URLs and filtering by site or date are unsupported.

## Codex Detection

The gateway detects Codex automatically. To override detection for a client in `config.json`, set `"compat": ["codex"]` to always enable Codex support or `"compat": []` to disable it. With support disabled, the catalog and search endpoints return `404`.

## Verify the Connection

Restart Codex and any running `codex app-server`. In a new thread, try a short question, a shell command, a file edit and a web search.
