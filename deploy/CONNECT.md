# Connecting to the gateway

Ask Bharath for the gateway key if you don't have one.

---

## Claude Code


```bash
unset CLAUDE_CODE_USE_BEDROCK
export ANTHROPIC_BASE_URL=https://gateway-int.tuneloop.io
export ANTHROPIC_CUSTOM_HEADERS="x-tuneloop-key: <your-gateway-key>"
export ENABLE_TOOL_SEARCH=true
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
```

### Telling the gateway which repo you are in

Optional, and only useful if you want per-repo numbers. Claude Code sends no
header naming your working directory, so the gateway cannot know it unless you
say so. Add `x-tuneloop-repo` alongside the key — separate headers with a comma:

```bash
export ANTHROPIC_CUSTOM_HEADERS="x-tuneloop-key: <your-gateway-key>, x-tuneloop-repo: $(basename "$PWD")"
```

Codex needs nothing here: it already sends the repo path, its latest commit and
whether the tree is dirty, in `x-codex-turn-metadata`.

Pick any model from the [models](#complete-list-of-supported-models) list below with:
```bash
claude --model=bedrock-claude-opus-5
```

### Subscription users

If you have your own Claude subscription, the gateway forwards your
credential to Anthropic — you keep your existing billing relationship.

Use Anthropic models as you normally would. You are also free to pick any other
model from the [models](#complete-list-of-supported-models) list below.

### Bedrock users

No AWS credentials needed — the gateway handles Bedrock authentication.

You will want the following optional configuration if you are using Anthropic
models exclusively via Bedrock

```bash
export ANTHROPIC_DEFAULT_HAIKU_MODEL=bedrock-claude-haiku-4-5
export ANTHROPIC_DEFAULT_SONNET_MODEL=bedrock-claude-sonnet-5
export ANTHROPIC_DEFAULT_OPUS_MODEL=bedrock-claude-opus-5
```

Open the model picker with `/model` — the Bedrock models show up as:

- `bedrock-claude-haiku-4-5`
- `bedrock-claude-sonnet-5`
- `bedrock-claude-opus-5`
- `bedrock-claude-opus-4-8`
- `bedrock-claude-fable-5-1`

### Statusline: what model actually served

When auto-routing is selected, Claude Code's one-line statusline shows `tuneloop-auto`
but cannot show what the router chose. The statusline script reads the gateway's
decision and displays the model, task type, and tier, so you can see what actually served
without waiting for the transcript:

```
◆ auto → bedrock-claude-opus-5 · t3 · coding:plan
```

Copy the script and name it in Claude Code settings:

```bash
cp deploy/statusline.sh ~/.claude/statusline-tuneloop.sh
```

Then in Claude Code's `settings.json`:

```json
{
  "statusLine": "~/.claude/statusline-tuneloop.sh"
}
```

That's it — it inherits the same `ANTHROPIC_BASE_URL` and `ANTHROPIC_CUSTOM_HEADERS`
you already have for the gateway. No new environment variables to set. The script
reads your current decision from the gateway's `/v1/route` endpoint and caches it
locally so the statusline stays under 10ms.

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

Pick any model from the [models](#complete-list-of-supported-models) list below with:
```bash
codex -m gpt-6-astra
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

These ids do not appear in `/model`, which only lists ids containing `claude` or
`anthropic`. Set one explicitly:

```bash
claude --model opencode-go-deepseek-v4.1-flash
```

All 28 models on the plan are reachable. The id is always `opencode-go-` plus
OpenCode's own model id; the [models](#complete-list-of-supported-models) list below spells each one out, and
`GET /v1/models` on the gateway serves the same set:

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


Two ids want a word of warning. `opencode-go-deepseek-v4-flash` needs the
"models hosted in China" opt-in on your workspace's Go page. The two MiMo models
stream their reasoning as inline `<think>` tags rather than in the field
everything else uses, so their chain-of-thought currently shows up as visible
text — tracked in [docs/chat-completions-adapter.md](../docs/chat-completions-adapter.md) §4.

Two known rough edges:

- **Usage limits are the subscription's, not yours.** The plan has 5-hour,
  weekly and monthly caps that everyone pointed at this gateway shares. Captures
  carry your key prefix, so consumption is attributable per person even though
  the limit is not.

---

## Complete list of supported models

These are the exact IDs you will use to connect to the gateway. `GET /v1/models`
serves this same set — an id that is not here is not refused, it falls through
to the default provider for the wire and reaches an upstream that has never
heard of it, so copy rather than guess.

### Anthropic — your own subscription

Only if you have a Claude subscription: the gateway forwards your credential to
Anthropic and you keep your billing relationship. It holds no Anthropic key of
its own, so without a subscription these come back as a 403 asking you to send
yours.

- `claude-opus-5`
- `claude-sonnet-5`
- `claude-haiku-4-5`
- `claude-fable-5-1`

Any other `claude-*` id reaches Anthropic too — the four above are what the
`/model` picker lists, but a newer id routes the day Anthropic ships it.
`claude-*` is a routing pattern rather than a model, so asking for it literally
is refused.

### OpenAI — our API key, use sparingly

These bill to our OpenAI account.

- `gpt-6-astra`
- `gpt-5.6-sol`
- `gpt-5.6-terra`
- `gpt-5.6-luna`
- `gpt-5.5`
- `gpt-5.2`

Legacy ids such as `gpt-5.3-codex` still route via `codex -m` even though they
are not advertised.

### Claude via Bedrock — our API key, and we have credits

- `bedrock-claude-haiku-4-5`
- `bedrock-claude-sonnet-5`
- `bedrock-claude-opus-5`
- `bedrock-claude-opus-4-8`
- `bedrock-claude-fable-5-1`

The `/model` picker shows every one but Haiku with a `[1m]` suffix — a Claude
Code context-window hint. Either spelling routes to the same place.

### OpenCode Go — one shared $10 subscription

All 28 models on the plan. These do not appear in `/model`, so set one with
`--model`. The usage caps and the two rough edges are described under
[OpenCode Go models](#opencode-go-models) above.

- `opencode-go-deepseek-v4.1-flash`
- `opencode-go-deepseek-v4-pro`
- `opencode-go-deepseek-v4-flash`
- `opencode-go-deepseek-v4-flash-vision-exp`
- `opencode-go-kimi-k3`
- `opencode-go-minimax-m3`
- `opencode-go-minimax-m2.7`
- `opencode-go-minimax-m2.5`
- `opencode-go-qwen3.8-max`
- `opencode-go-qwen3.8-flash`
- `opencode-go-qwen3.7-max`
- `opencode-go-qwen3.7-plus`
- `opencode-go-qwen3.6-plus`
- `opencode-go-gpt-5.6-luna`
- `opencode-go-grok-4.6`
- `opencode-go-muse-spark-1.3-contributor`
- `opencode-go-muse-spark-1.2-contributor`
- `opencode-go-glm-5.3`
- `opencode-go-glm-5.3-flash`
- `opencode-go-glm-5.2`
- `opencode-go-glm-5.1`
- `opencode-go-kimi-k2.7-code`
- `opencode-go-kimi-k2.6`
- `opencode-go-mimo-v2.5-pro`
- `opencode-go-mimo-v2.5`
- `opencode-go-hy4-preview`
- `opencode-go-hy3`
- `opencode-go-longcat-2.0`
