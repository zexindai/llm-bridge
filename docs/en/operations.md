# Deployment & Operations

English | [简体中文](../zh-CN/operations.md)

## Containers

| Service | Image | Purpose | Default storage |
| --- | --- | --- | --- |
| `gateway` | [`ghcr.io/zexindai/llm-bridge-gateway`](https://github.com/zexindai/llm-bridge/pkgs/container/llm-bridge-gateway) | Client API on `BIND_IP:PORT` | `bridge-usage` for usage history |
| `auth` | [`ghcr.io/zexindai/llm-bridge-auth`](https://github.com/zexindai/llm-bridge/pkgs/container/llm-bridge-auth) | Manages upstream credentials and sends requests. No published port. | `auth-credentials` for ChatGPT sessions |

Both images support `linux/amd64` and `linux/arm64`. Compose uses `latest` by default. To pin a release, edit `.env` and set `GATEWAY_IMAGE` and `AUTH_IMAGE` to the full image names with the same version tag.

Avoid `docker compose down -v`. It deletes the named volumes, including usage history and ChatGPT sessions.

## Start and Update

Complete steps 1 and 2 of [Quick Start](../../README.md#quick-start). To start or update both services with the published images, run `docker compose up -d`.

To build from source, run the following commands. Keep `COMPOSE_FILE` set for subsequent Compose commands in this shell.

```bash
export COMPOSE_FILE=compose.yaml:compose.build.yaml
docker compose up -d --build
```

After editing `.env`, `auth.env` or `config.json`, run `docker compose up -d --force-recreate`. Check the services and routes with the following commands.

```bash
docker compose ps
curl --fail --retry 5 --retry-connrefused http://127.0.0.1:4000/healthz
docker compose exec -T gateway node src/policy-cli.mjs
```

## ChatGPT Sign-in

Configure a `siwc-responses` upstream first. The commands below use `chatgpt-personal` from [config.full-example.json](../../config.full-example.json).

1. Replace `192.168.1.10` with the host's LAN IPv4 address. Run the following in one terminal and leave it open. Add `--reauthorize` to sign in to the same account again.

   ```bash
   docker compose --profile authorize run --rm --name llm-bridge-authorize authorize \
     authorize --slot chatgpt-personal --ip 192.168.1.10
   ```

2. From a browser on the same `/24` subnet, open the printed HTTPS address (default port `18769`). In a second terminal, get the certificate's SHA-256 fingerprint and verify it against the browser's certificate before pairing.

   ```bash
   docker exec llm-bridge-authorize /usr/local/bin/llm-bridge-auth authorize-status
   ```

3. Click **获取配对编号** (Get pairing code). Replace `PUBLIC_LABEL` with the displayed code and approve it within two minutes.

   ```bash
   docker exec llm-bridge-authorize /usr/local/bin/llm-bridge-auth approve PUBLIC_LABEL
   ```

4. Click **准备授权** (Prepare authorization), then **Continue with ChatGPT**. Sign in and follow the pairing page's instructions. If the redirect to localhost fails to connect, paste the full callback URL into the pairing page and click **提交授权结果** (Submit). Keep the URL private. The first terminal exits when the session is saved.

### Session Management

While `auth` is running, choose the command for the action you need. Replace `MODEL_SLUG` with a model from `models`.

```bash
# Check the session
docker compose --profile manager run --rm -T manager status --slot chatgpt-personal --via-admin

# List models or test a model
docker compose --profile manager run --rm -T manager models --slot chatgpt-personal
docker compose --profile manager run --rm -T manager probe --slot chatgpt-personal MODEL_SLUG

# Refresh the session
docker compose --profile manager run --rm -T manager refresh --slot chatgpt-personal --via-admin
```

To sign out and remove the saved session, run the following command.

```bash
docker compose --profile manager run --rm -T manager revoke --slot chatgpt-personal --via-admin
```

## Nginx

1. Copy [llm-bridge.conf.example](../../config/nginx/llm-bridge.conf.example) to `/etc/nginx/conf.d/llm-bridge.conf`.
2. Replace `api.example.com`, the certificate paths and `192.0.2.10:4000`. If Nginx runs on the same host, the default gateway address is `127.0.0.1:4000`.
3. Keep the buffering and timeout settings for streaming. Run `sudo nginx -t && sudo systemctl reload nginx` to check and reload the configuration.

## Logs

- Run `docker compose logs --tail=50 gateway` to see recent requests. Each JSON entry includes the request ID, route, status and timing, without request or response bodies.
- Run `docker compose kill -s SIGUSR2 gateway` to log reasoning settings for ten minutes.
- For ChatGPT calls, `timings_ms.auth_token`, `auth_catalog` and `auth_generation_headers` are individual durations in milliseconds for obtaining a token, checking model visibility and waiting for generation headers. The gateway logs `catalog_source` as `miss`, `shared` or `hit`. These internal headers stay on the auth socket.
- Check `docker compose logs --tail=50 auth` for startup and listener errors. Both sockets drain concurrently for up to 10 seconds. Compose allows 20 seconds each for auth and gateway to stop. The temporary `authorize` and `manager` containers keep no logs.
