---
title: Providers & Configuration
---

# Providers & Configuration

Unlike file-driven proxies that require a container redeploy for every model change, Tuneloop stores providers, encrypted credentials, models, signals, routing rules, and keys in PostgreSQL. When you click **Publish** in the Control Plane, it validates the compiled snapshot against the gateway and rolls it out live within one 30-second reconcile cycle.

## 1. Connecting Model Providers

Open **Gateway → Providers** in the Control Plane UI (`http://localhost:4400` locally) as an organization owner or admin:

1. **Add a built-in provider:** Pick from 15 typed catalog providers — **Anthropic API**, **Claude Subscription**, **OpenAI API**, **ChatGPT Subscription**, **AWS Bedrock**, **Google Gemini**, **Azure AI Foundry**, **DeepSeek**, **Fireworks**, **Together**, **Moonshot**, **Z.ai**, **Meta**, **Typesafe**, or **OpenCode Go**.
2. **Enter credentials & choose models:** Paste the API key (or AWS access key / Bedrock token + region) and toggle the catalog models you want to expose. Subscription providers forward each developer's own Claude or ChatGPT login credential rather than storing a shared API key.
3. **Add custom endpoints (OpenRouter, LiteLLM, vLLM, internal proxies):** Use **Custom provider** to connect any Anthropic Messages, OpenAI Responses, or Chat Completions endpoint with custom base URLs, headers, and per-million-token pricing.
4. **Click Publish** in the top bar whenever your draft differs from the active configuration.

### Model IDs & Unprefixed Fallbacks

Every enabled model is addressable in two ways:
- **Provider-prefixed (`<provider>/<model>`):** e.g., `bedrock/claude-opus-5-5` or `fireworks/deepseek-v4.1-flash`. Pins traffic strictly to that provider account without cross-provider failover.
- **Unprefixed bare aliases (`<model>`):** e.g., `claude-opus-5-5`. Owned by the highest-priority provider in **Gateway → Providers** that enables that model. Under **Unprefixed model fallback**, you can choose whether bare names fail over on `429`/`503` across **Same billing type** (default — never spills a flat subscription onto metered API credit), **Any provider**, or **Off**.

## 2. Creating Gateway Keys

Open **Gateway → Keys** and click **Create key**:

- Every gateway key (`tl_sk_…`) belongs to a specific user, attributing their live sessions, spend, PRs, and team metrics automatically.
- Clients can send the key in `x-tuneloop-key` *(recommended — leaves `Authorization` free for pass-through Claude/ChatGPT subscriptions)*, `x-api-key`, or `Authorization: Bearer`.
- Upon creating a key, the UI expands ready-to-copy setup snippets for Claude Code, Codex, OpenCode, and pi pre-filled with your gateway URL.
- New keys, publishes, and revocations reach all gateway pods within **30 seconds**.

## 3. Replay & Analysis Models

Two optional model settings power background evaluation and enrichment:

- **Replay preparation & grading (`Benchmarks → Replay environment → Configure`):** Choose the per-token model used for preparing session snapshots, simulating follow-up user turns, rubric grading, and the pairwise judge panel during [Session Replay](/features/session-replay).
- **LLM enrichment & defect origin analysis (`Settings → Analysis`):** Both toggles default to **Off** so Tuneloop never makes background LLM calls unless you opt in:
  - **Session enrichment:** Matches sessions to Jira tickets when ticket keys aren't written explicitly in branch names or commit messages, and infers PR review sessions.
  - **AI defect origin tracking:** Uses an LLM trace agent alongside `git blame` to trace bug-fix PRs back to the introducing PR when line blame alone is ambiguous.

## 4. Environment Variables Reference

### Shared (Required everywhere)

| Variable | Description |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string shared by all services. |
| `TUNELOOP_CONFIG_KEY` | 64-character hex master key (`openssl rand -hex 32`). Must be identical across `gateway`, `control-plane`, `mining`, and `replay`. Seals credentials and authenticates internal control-plane ↔ gateway validation calls. |

### Gateway (`tuneloop-gateway`)

| Variable | Default | Description |
|---|---|---|
| `ROUTER_BIND` | `127.0.0.1:4318` | Address and port the HTTP data plane listens on (`0.0.0.0:4318` in containers). |
| `REDIS_URL` | *unset* | Shared prefix-cache and session-pin tables across multiple gateway pods. Leave unset for single-replica setups; if set, an unreachable Redis is fatal at boot so cache hit rates never degrade silently. |
| `BLOB_S3_BUCKET` / `BLOB_S3_PREFIX` | *unset* | S3 bucket (and optional key prefix) for zstd-compressed request/response bodies. |
| `ROUTER_BLOB_DIR` | `blobs` | Local filesystem blob store directory when `BLOB_S3_BUCKET` is not used (e.g., Docker Compose). |
| `ROUTER_SPOOL_DIR` | `spool` | Durable write-ahead spool directory buffering captures ahead of Postgres/S3 writes. |
| `ROUTER_SPOOL_KEEP` | `0` | Number of drained daily spool files to retain on disk after midnight UTC + 6h grace. |
| `ROUTER_CUSTOM_PROVIDERS_PRIVATE` | *unset* | Set to `allow` (as in Docker Compose) to permit custom providers on private/loopback networks such as `http://host.docker.internal:4000`. |

### Control Plane

| Variable | Default | Description |
|---|---|---|
| `PORT` / `HOST` | `4400` / `0.0.0.0` | HTTP bind port and host for the UI and API. |
| `TUNELOOP_GATEWAY_URL` | *required* | Internal URL where the control plane reaches the gateway for config validation (e.g., `http://gateway:4318`). |
| `PUBLIC_GATEWAY_URL` | *unset* | Externally reachable gateway URL shown to users in setup snippets when `TUNELOOP_GATEWAY_URL` is an internal cluster/Docker address. |
| `CONTROL_PLANE_ORIGIN` | *unset* | External origin (e.g., `https://control.example.com`) used for invite links and CSRF checks behind reverse proxies. |
| `CONTROL_PLANE_COOKIE_INSECURE` | *unset* | Set to `1` **only** when serving the Control Plane over plain `http://localhost` so session cookies are not marked `Secure`. |
| `SANDBOX_PROVIDERS` | *unset* | Comma-separated deployment-managed sandbox backends (`docker`, `kubernetes`). Modal is always available via each organization's own Modal token. |
| `SANDBOX_BASE_IMAGE` | `ghcr.io/tuneloop/sandbox-base` | Default base container image for replay sandboxes when an organization does not specify a custom image. |

### Configuration via CLI (`router publish`)

If you prefer managing gateway configuration as code without the web UI, you can publish a typed YAML config file (referencing environment variables for secrets, which are sealed locally before writing to Postgres):

```sh
router publish --org <org-id> --config path/to/config.yaml
```

See [`crates/core/data/example-config.yaml`](https://github.com/tuneloop/tuneloop-router/blob/main/crates/core/data/example-config.yaml) for a documented reference template.
