---
title: Codex
---

# Codex

OpenAI Codex speaks the OpenAI Responses API (`/v1/responses`). Tuneloop serves Responses natively and translates cross-wire on the fly, so Codex can run against OpenAI, Claude, AWS Bedrock, Gemini, DeepSeek, Fireworks, Together, and `tuneloop-auto`.

## 1. Configure the Provider

Export your gateway key from **Gateway → Keys**:

```bash
export TUNELOOP_API_KEY=<your-gateway-key>
```

Add a `tuneloop` model provider to `~/.codex/config.toml` (replacing `https://gateway.example.com` with `http://localhost:4318` for local Docker Compose):

```toml
model_provider = "tuneloop"
model = "tuneloop-auto"
model_catalog_json = "~/.codex/tuneloop-models.json"

[model_providers.tuneloop]
name = "tuneloop"
base_url = "https://gateway.example.com/v1"
env_key = "TUNELOOP_API_KEY"
wire_api = "responses"
stream_idle_timeout_ms = 7200000
```

## 2. Generate the Model Catalog

Codex requires every non-OpenAI model ID (and `tuneloop-auto`) to appear in `model_catalog_json`; without it, Codex prints `Model metadata for '<id>' not found` and refuses to spawn subagents on non-OpenAI IDs.

Generate `~/.codex/tuneloop-models.json` from your gateway's live `GET /v1/models` list using `deploy/codex-models.py`:

```bash
codex debug models --bundled > /tmp/codex-bundled.json
deploy/codex-models.py --gateway https://gateway.example.com \
  --bundled /tmp/codex-bundled.json > ~/.codex/tuneloop-models.json
```

Re-run this command whenever your organization enables new models in **Gateway → Providers**.

## 3. Run Codex

```bash
codex -m tuneloop-auto                     # turn-level auto routing
codex -m bedrock/claude-opus-5-5           # run Claude via AWS Bedrock inside Codex
codex -m openai-api/gpt-6.2-astra          # a specific named model
codex exec resume --last "next prompt"     # continue a session headlessly
```

Codex automatically includes repository path, commit SHA, dirty-tree status, session ID, and subagent thread metadata in `x-codex-turn-metadata`, so per-repository metrics and per-thread auto-routing pins work with zero extra headers.

## Using a ChatGPT Subscription

If you have a paid ChatGPT plan and your organization has enabled a **ChatGPT Subscription** provider in **Gateway → Providers**, send your gateway key in `x-tuneloop-key` so Codex's `Authorization` header carries your ChatGPT login credential:

```toml
[model_providers.tuneloop]
name = "tuneloop"
base_url = "https://gateway.example.com/v1"
env_http_headers = { "x-tuneloop-key" = "TUNELOOP_API_KEY" }
wire_api = "responses"
stream_idle_timeout_ms = 7200000
requires_openai_auth = true
```

When prompted by Codex, choose **Sign in with ChatGPT**. Unprefixed OpenAI model IDs (e.g., `codex -m gpt-6.2-astra`) and subscription-first `tuneloop-auto` turns will bill your ChatGPT subscription directly.

## Notes

- **Hosted web search:** Codex's provider-hosted web search tool works on native OpenAI API models. The gateway automatically strips hosted web search when translating to providers that do not offer an equivalent (such as Anthropic, Bedrock GPT models, or Fireworks), allowing the model to answer cleanly rather than failing with a `400`.
- **Synthetic / CI traffic:** To mark automated Codex runs as synthetic in `config.toml`, use static `http_headers = { "x-tuneloop-synthetic" = "eval" }` rather than `env_http_headers` (Codex's background app-server daemon does not inherit transient shell environment variables).
