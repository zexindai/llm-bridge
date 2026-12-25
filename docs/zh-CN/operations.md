# 部署与运维

[English](../en/operations.md) | 简体中文

## 容器

| 服务 | 镜像 | 用途 | 默认存储 |
| --- | --- | --- | --- |
| `gateway` | [`ghcr.io/zexindai/llm-bridge-gateway`](https://github.com/zexindai/llm-bridge/pkgs/container/llm-bridge-gateway) | 在 `BIND_IP:PORT` 提供客户端 API | `bridge-usage` 保存用量记录 |
| `auth` | [`ghcr.io/zexindai/llm-bridge-auth`](https://github.com/zexindai/llm-bridge/pkgs/container/llm-bridge-auth) | 管理上游凭据并发送请求，不对外开放端口 | `auth-credentials` 保存 ChatGPT 会话 |

两个镜像都支持 `linux/amd64` 和 `linux/arm64`。Compose 默认使用 `latest`。如需固定版本，在 `.env` 中将 `GATEWAY_IMAGE` 和 `AUTH_IMAGE` 设为带相同版本标签的完整镜像名。

请勿执行 `docker compose down -v`，该命令会删除命名卷及其中的用量记录和 ChatGPT 会话。

## 启动与更新

按[快速开始](../../README.zh-CN.md#快速开始)的前两步准备配置文件。执行 `docker compose up -d` 即可使用已发布的镜像启动或更新两个服务。

如需从源码构建，执行以下命令。在当前终端继续运行 Compose 命令时，保留 `COMPOSE_FILE` 设置。

```bash
export COMPOSE_FILE=compose.yaml:compose.build.yaml
docker compose up -d --build
```

修改 `.env`、`auth.env` 或 `config.json` 后，执行 `docker compose up -d --force-recreate`。用以下命令检查服务和路由。

```bash
docker compose ps
curl --fail --retry 5 --retry-connrefused http://127.0.0.1:4000/healthz
docker compose exec -T gateway node src/policy-cli.mjs
```

## ChatGPT 登录

先配置 `siwc-responses` 上游。以下命令使用 [config.full-example.json](../../config.full-example.json) 中的 `chatgpt-personal`。

1. 将 `192.168.1.10` 替换为宿主机的内网 IPv4 地址。在第一个终端运行以下命令并保持终端开启。重新登录同一账号时追加 `--reauthorize`。

   ```bash
   docker compose --profile authorize run --rm --name llm-bridge-authorize authorize \
     authorize --slot chatgpt-personal --ip 192.168.1.10
   ```

2. 在同一 `/24` 网段的浏览器中打开终端输出的 HTTPS 地址（默认端口 `18769`）。在第二个终端查看证书的 SHA-256 指纹，确认与浏览器显示的一致后再配对。

   ```bash
   docker exec llm-bridge-authorize /usr/local/bin/llm-bridge-auth authorize-status
   ```

3. 点击**获取配对编号**，将 `PUBLIC_LABEL` 替换为页面显示的编号，在两分钟内批准配对。

   ```bash
   docker exec llm-bridge-authorize /usr/local/bin/llm-bridge-auth approve PUBLIC_LABEL
   ```

4. 点击**准备授权**，然后点击 **Continue with ChatGPT**。登录后按配对页面提示操作。若跳转到本机回环地址后显示无法连接，将完整回调地址粘贴到配对页面，点击**提交授权结果**。不要分享回调地址。会话保存后，第一个终端中的命令会自动退出。

### 会话管理

在 `auth` 运行期间，按需选择一条命令。将 `MODEL_SLUG` 替换为 `models` 返回的模型名。

```bash
# 查看会话状态
docker compose --profile manager run --rm -T manager status --slot chatgpt-personal --via-admin

# 列出模型或测试指定模型
docker compose --profile manager run --rm -T manager models --slot chatgpt-personal
docker compose --profile manager run --rm -T manager probe --slot chatgpt-personal MODEL_SLUG

# 刷新会话
docker compose --profile manager run --rm -T manager refresh --slot chatgpt-personal --via-admin
```

如需退出登录并清除已保存的会话，执行以下命令。

```bash
docker compose --profile manager run --rm -T manager revoke --slot chatgpt-personal --via-admin
```

## Nginx

1. 将 [llm-bridge.conf.example](../../config/nginx/llm-bridge.conf.example) 复制到 `/etc/nginx/conf.d/llm-bridge.conf`。
2. 替换 `api.example.com`、证书路径和 `192.0.2.10:4000`。若 Nginx 与网关部署在同一宿主机上，默认网关地址为 `127.0.0.1:4000`。
3. 保留示例中的缓冲和超时设置，以便实时转发流式响应。执行 `sudo nginx -t && sudo systemctl reload nginx` 检查并重载配置。

## 日志

- 用 `docker compose logs --tail=50 gateway` 查看最近的请求。每条 JSON 日志包含请求 ID、路径、状态码和耗时，不记录请求或响应正文。
- 执行 `docker compose kill -s SIGUSR2 gateway` 可在接下来的十分钟内记录请求的推理参数。
- ChatGPT 请求的 `timings_ms` 中，`auth_token`、`auth_catalog` 和 `auth_generation_headers` 分别记录获取令牌、检查模型可见性和等待生成响应头的耗时，单位为毫秒。`catalog_source` 的 `miss`、`shared`、`hit` 分别表示发起查询、共享并发查询和命中缓存。这些内部响应头不会发给客户端。
- 用 `docker compose logs --tail=50 auth` 查看启动和监听错误。auth 的两个套接字并行关闭，最多等待 10 秒。Compose 分别给 auth 和 gateway 预留 20 秒停机时间。临时容器 `authorize` 和 `manager` 不保留日志。
