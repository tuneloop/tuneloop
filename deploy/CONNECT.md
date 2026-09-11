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

---

## opencode

Not to be confused with the OpenCode Go *models* below — this is opencode the
agent, pointed at the gateway.

```bash
export TUNELOOP_API_KEY=<your-gateway-key>
```

Add a provider to `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "tuneloop": {
      "name": "Tuneloop",
      // `@ai-sdk/openai` is the Responses API, so this provider speaks
      // openai_responses to the gateway, which translates onward.
      "npm": "@ai-sdk/openai",
      "options": {
        // The /v1 matters: the SDK appends `/responses` to this.
        "baseURL": "https://gateway-int.tuneloop.io/v1",
        "apiKey": "{env:TUNELOOP_API_KEY}"
      },
      "models": {
        "claude-sonnet-5": { "name": "Claude Sonnet 5" },
        "opencode-go-deepseek-v4.1-flash": { "name": "OpenCode Go DeepSeek V4.1 Flash" }
      }
    }
  }
}
```

opencode only offers what the config names, so the `models` block is the whole
picker. Every id the gateway serves works — generate the full block rather than
maintaining it by hand:

```bash
curl -s https://gateway-int.tuneloop.io/v1/models \
  -H "authorization: Bearer $TUNELOOP_API_KEY" \
  | python3 -c 'import sys,json
models = sorted(m["id"].removesuffix("[1m]") for m in json.load(sys.stdin)["data"])
print(",\n".join("        \"%s\": {}" % m for m in models))'
```

Paste the result into `"models"`. Names are optional — opencode falls back to
the id, which is already readable.

Two things worth knowing. The `[1m]` suffix on some Bedrock ids is a Claude Code
context-window hint and is stripped above; the gateway strips it too, so either
form routes. And a model the gateway does not serve is not refused — it falls
through to the default provider for the wire and reaches an upstream that has
never heard of it, so generate the list rather than guessing at ids.

---

## OpenCode Go models

The model plan, not the agent — these are reachable from any client above.
Models from an [OpenCode Go](https://opencode.ai/docs/go) subscription route
through the gateway like any other provider. The gateway holds the OpenCode key,
so you do not configure one.

Use the **Anthropic subscription** setup above — the one that puts the gateway
key in `ANTHROPIC_CUSTOM_HEADERS`. That is what lets both halves work at once:
`claude-*` requests forward your own subscription credential, and OpenCode
requests have it stripped and the gateway's OpenCode key substituted.

Do **not** use `ANTHROPIC_AUTH_TOKEN=<gateway-key>` for this. That variable
replaces the `Authorization` header, which is where Claude Code carries your
subscription token — so the gateway has nothing of yours to forward and your
Anthropic traffic stops billing against your subscription.

These ids do not appear in `/model`, which only lists ids containing `claude` or
`anthropic`. Set one explicitly:

```bash
claude --model opencode-go-deepseek-v4.1-flash
```

All 28 models on the plan are reachable. The id is always `opencode-go-` plus
OpenCode's own model id, and `GET /v1/models` on the gateway lists them:

| Family | Ids (`opencode-go-` + …) |
| --- | --- |
| DeepSeek | `deepseek-v4.1-flash`, `deepseek-v4-pro`, `deepseek-v4-flash`, `deepseek-v4-flash-vision-exp` |
| GLM | `glm-5.3`, `glm-5.3-flash`, `glm-5.2`, `glm-5.1` |
| Kimi | `kimi-k3`, `kimi-k2.7-code`, `kimi-k2.6` |
| MiniMax | `minimax-m3`, `minimax-m2.7`, `minimax-m2.5` |
| MiMo | `mimo-v2.5-pro`, `mimo-v2.5` |
| Qwen | `qwen3.8-max`, `qwen3.8-flash`, `qwen3.7-max`, `qwen3.7-plus`, `qwen3.6-plus` |
| Hunyuan | `hy4-preview`, `hy3` |
| Other | `grok-4.6`, `gpt-5.6-luna`, `longcat-2.0` |
| Contributor | `muse-spark-1.3-contributor`, `muse-spark-1.2-contributor` |

OpenCode serves each model over exactly one API format, so the gateway spreads
them across three providers and translates where it has to. That is invisible
from the client: every id above is asked for the same way.

Two ids want a word of warning. `opencode-go-deepseek-v4-flash` needs the
"models hosted in China" opt-in on your workspace's Go page. The two MiMo models
stream their reasoning as inline `<think>` tags rather than in the field
everything else uses, so their chain-of-thought currently shows up as visible
text — tracked in [docs/chat-completions-adapter.md](../docs/chat-completions-adapter.md) §4.

Two known rough edges:

- **`count_tokens` is not served by OpenCode** and returns a 404. Claude Code
  calls it internally, so context accounting may be off on these models. Being
  measured before it is fixed — see
  [docs/opencode-go-provider.md](../docs/opencode-go-provider.md).
- **Usage limits are the subscription's, not yours.** The plan has 5-hour,
  weekly and monthly caps that everyone pointed at this gateway shares. Captures
  carry your key prefix, so consumption is attributable per person even though
  the limit is not.
