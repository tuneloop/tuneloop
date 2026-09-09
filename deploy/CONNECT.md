# Connecting to the gateway

Ask Bharath for the gateway key if you don't have one.

---

## Claude Code (Anthropic subscription)

If you have your own Claude subscription, the gateway forwards your
credential to Anthropic — you keep your existing billing relationship.

```bash
unset CLAUDE_CODE_USE_BEDROCK
export ANTHROPIC_BASE_URL=https://gateway-int.tuneloop.io
export ANTHROPIC_CUSTOM_HEADERS="x-tuneloop-key: <your-gateway-key>"
export ENABLE_TOOL_SEARCH=true
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
```

Use Anthropic models as you normally would. The gateway routes them through
and captures traffic for observability.

---

## Claude Code (via Bedrock)

No Anthropic subscription or AWS credentials needed — the gateway handles
Bedrock authentication.

```bash
unset CLAUDE_CODE_USE_BEDROCK
export ANTHROPIC_BASE_URL=https://gateway-int.tuneloop.io
export ANTHROPIC_AUTH_TOKEN=<your-gateway-key>
export ENABLE_TOOL_SEARCH=true
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
```

Open the model picker with `/model` — the Bedrock models show up as:

- `bedrock-claude-haiku-4-5`
- `bedrock-claude-sonnet-5`
- `bedrock-claude-opus-5`
- `bedrock-claude-opus-4-8`

---

## Codex

Set the gateway key:

```bash
export TUNELOOP_API_KEY=<your-gateway-key>
```

Add a model provider to `~/.codex/config.toml`:

```toml
model_provider = "tuneloop"

[model_providers.tuneloop]
name = "tuneloop"
base_url = "https://gateway-int.tuneloop.io/v1"
env_key = "TUNELOOP_API_KEY"
wire_api = "responses"
```
