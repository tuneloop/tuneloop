# Connecting to the gateway

Mint a gateway key on your control plane's **Keys** page (or ask your
organization admin). In the examples below, replace
`https://gateway.example.com` with your gateway URL (or `http://localhost:4318`
for a local Docker Compose stack).

---

## Claude Code


```bash
unset CLAUDE_CODE_USE_BEDROCK
export ANTHROPIC_BASE_URL=https://gateway.example.com
export ANTHROPIC_CUSTOM_HEADERS="x-tuneloop-key: <your-gateway-key>"
export ENABLE_TOOL_SEARCH=true
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
export CLAUDE_CODE_SUBAGENT_MODEL=tuneloop-auto
export ANTHROPIC_MODEL=tuneloop-auto
```

### Telling the gateway which repo you are in

Optional, and only useful if you want per-repo numbers. Claude Code sends no
header naming your working directory, so the gateway cannot know it unless you
say so. Add `x-tuneloop-repo` alongside the key, on a line of its own. Claude
Code reads one header per line, so a comma-separated list arrives as one
`x-tuneloop-key` holding the rest of the string, and the gateway refuses the key:

```bash
export ANTHROPIC_CUSTOM_HEADERS="x-tuneloop-key: <your-gateway-key>
x-tuneloop-repo: $(basename "$PWD")"
```

Codex needs nothing here: it already sends the repo path, its latest commit and
whether the tree is dirty, in `x-codex-turn-metadata`.

Pick any model from your organization's [available models](#listing-available-models) with:
```bash
claude --model=bedrock/claude-opus-5
```

### Seeing what auto-routing chose

Only useful on `--model tuneloop-auto`. Auto-routing picks a model per turn, but
Claude Code displays the model you *set* — so the session reads `tuneloop-auto`
forever and the one thing that varies is the one thing you cannot see. The
statusline shows what actually served:

```
◆ auto → bedrock-claude-opus-5 · 3/3 · coding:plan
```

Model, then where its price sits among the prices your organization's routing
names (`3/3` is the dearest of three), then what the classifier called your
turn. The position is coloured — green cheapest, red dearest — so relative
spend is legible without reading it.

Copy the script and name it in your settings:

```bash
cp deploy/statusline.sh ~/.claude/statusline-tuneloop.sh
chmod +x ~/.claude/statusline-tuneloop.sh
```

Then in `~/.claude/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "~/.claude/statusline-tuneloop.sh",
    "refreshInterval": 2
  }
}
```

**No new environment variable.** The script reuses the `ANTHROPIC_BASE_URL` and
`ANTHROPIC_CUSTOM_HEADERS` you already exported above, replaying the header
string verbatim — so an `x-tuneloop-repo` line works unchanged, and
the key is never parsed out into a variable that could leak into a trace or a
`set -x`. It needs `jq` or `python3` on your `PATH`; most machines have one.

A session on a named model prints that model and never touches the network.

Two things worth knowing. The line is the decision your **next** call inherits,
not a receipt for the last one — the router records a decision after the
response, so it can lag by a turn. And after about five idle minutes the
decision expires and the line reads `◆ auto · no decision held`, which is not a
failure: it means the next thing you send will be routed afresh.

If the gateway cannot be reached the line degrades rather than disappearing —
`◆ auto · ?` — and there is deliberately no cost figure on it. Claude Code
prices a whole auto session against `tuneloop-auto`, which it has no rate for,
so the number it computes is wrong; showing it would spread a figure we know to
be false.

### Seeing what subagents are running on

The same blindness applies to every subagent Claude Code spawns: with
`CLAUDE_CODE_SUBAGENT_MODEL=tuneloop-auto` set above, a subagent's row in the
agent panel names `tuneloop-auto` too, unless the agent type pins its own
model — in which case there is nothing to disambiguate and this never touches
it. (If you want subagents to use auto-routing even when an agent type would
otherwise pin its own model, set `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`
alongside it.)

```bash
cp deploy/subagent-statusline.sh ~/.claude/subagent-statusline-tuneloop.sh
chmod +x ~/.claude/subagent-statusline-tuneloop.sh
```

```json
{
  "subagentStatusLine": {
    "type": "command",
    "command": "~/.claude/subagent-statusline-tuneloop.sh"
  }
}
```

Same reuse of `ANTHROPIC_BASE_URL` / `ANTHROPIC_CUSTOM_HEADERS`, same `jq` or
`python3` requirement, same degradation ladder — see `subagent-statusline.sh`'s
own header for what's different about this one: it overrides a subagent's
whole row rather than printing one line, so there is no colour on the rank yet
(untested whether the agent panel renders ANSI inside an overridden row), and
each subagent needing a decision costs its own `/v1/route` call per refresh
tick rather than sharing the main line's one.

### Subscription users

If you have your own Claude subscription, the gateway forwards your
credential to Anthropic — you keep your existing billing relationship.
It is sent to Anthropic subscription models and nowhere else: on
`tuneloop-auto`, a model your credential cannot pay for (an OpenAI
subscription, say) is skipped for the next one in its list. With
**Subscriptions first** on, which is the default when your organization has a
subscription provider, `tuneloop-auto` serves you from your subscription: the
cheapest subscription model the routing names, priced at or above the model the
rules picked. It falls back to the organization's models only once your
subscription's usage limit is reached.

Use Anthropic models as you normally would. You are also free to pick any other
model from your organization's [available models](#listing-available-models).

### Bedrock users

No AWS credentials needed — the gateway handles Bedrock authentication.

You can set optional default tier aliases if you use Anthropic models
exclusively via Bedrock (check `GET /v1/models` for your organization's exact
provider prefix and model IDs):

```bash
export ANTHROPIC_DEFAULT_HAIKU_MODEL=bedrock/claude-haiku-4-5
export ANTHROPIC_DEFAULT_SONNET_MODEL=bedrock/claude-sonnet-5
export ANTHROPIC_DEFAULT_OPUS_MODEL=bedrock/claude-opus-5
```

Open the model picker with `/model` to see the Bedrock models enabled for your
organization.

---

## Codex

Codex speaks only the OpenAI Responses API. The gateway translates it onward,
so every model your organization enables ([listing available models](#listing-available-models))
is reachable, `tuneloop-auto` included.

Set the gateway key:

```bash
export TUNELOOP_API_KEY=<your-gateway-key>
```

Add a model provider to `~/.codex/config.toml`:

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

`env_key` sends the gateway key as the bearer token, so there is no login
prompt.

Then generate the model catalog the config names:

```bash
codex debug models --bundled > /tmp/codex-bundled.json
deploy/codex-models.py --gateway https://gateway.example.com \
  --bundled /tmp/codex-bundled.json > ~/.codex/tuneloop-models.json
```

Codex only knows the models in its catalog. Without this file every gateway id
prints `Model metadata for '<id>' not found`, and Codex refuses to start a
subagent on any id that isn't OpenAI's. The script writes one entry per model
`GET /v1/models` serves. Re-run it when the model list changes.

Codex's hosted web search is a tool the provider runs. It works on OpenAI's
models. The gateway drops it for Bedrock's GPT models, which refuse it, and for
every translated model, which has no equivalent. There the model answers
without searching.

```bash
codex -m tuneloop-auto                    # auto-routing
codex -m openai-platform-gpt-6-astra      # a named model
codex exec resume --last "next prompt"    # continue a session headlessly
```

Codex states its session, thread and turn in `x-codex-turn-metadata`, so auto
routing keeps a decision per session and per subagent with nothing to set.

Subagents take their model from `[agents] default_subagent_model`, or from a
role file's `model`, and can be spawned from a session on any model.

### Subscription users

If you have a ChatGPT subscription, the bare OpenAI model ids below bill your
subscription (same pattern as `claude-*` above). This needs the provider to
carry the gateway key in its own header, so Codex's `Authorization` is your
ChatGPT credential:

```toml
[model_providers.tuneloop]
name = "tuneloop"
base_url = "https://gateway.example.com/v1"
env_http_headers = { "x-tuneloop-key" = "TUNELOOP_API_KEY" }
wire_api = "responses"
stream_idle_timeout_ms = 7200000
requires_openai_auth = true
```

```bash
codex -m gpt-6-astra
```

When Codex asks for authentication, choose "Sign in with ChatGPT" and
authenticate with your paid plan. The gateway forwards your credential to
OpenAI, so your subscription is what is billed.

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
  "model": "tuneloop/tuneloop-auto",
  // Title generation. Without this opencode sends it to a model of its own
  // choosing, outside the gateway.
  "small_model": "tuneloop/gemini/gemini-3.8-flash",
  "provider": {
    "tuneloop": {
      "name": "Tuneloop",
      // `@ai-sdk/anthropic` speaks the Anthropic Messages API.
      "npm": "@ai-sdk/anthropic",
      "options": {
        // The /v1 matters: the SDK appends `/messages` to this.
        "baseURL": "https://gateway.example.com/v1",
        "apiKey": "{env:TUNELOOP_API_KEY}"
      },
      "models": {
        "tuneloop-auto": {
          "name": "auto", "reasoning": true, "limit": { "context": 200000, "output": 32000 },
          "modalities": { "input": ["text", "image"], "output": ["text"] }
        },
        "bedrock/claude-opus-5-5": {
          "reasoning": true, "limit": { "context": 1000000, "output": 32000 },
          "modalities": { "input": ["text", "image"], "output": ["text"] }
        }
      }
    }
  }
}
```

The npm package decides which API opencode speaks. Use `@ai-sdk/anthropic`.
`@ai-sdk/openai` (the Responses API) also works. Don't use
`@ai-sdk/openai-compatible`: the gateway doesn't support chat completions from
clients.

opencode only offers what the config names, so the `models` block is the whole
picker. Give each model `reasoning: true` so `--variant` (effort) is offered, and
a `limit`, which opencode otherwise takes as zero. Every id the gateway serves
works.

Also give each model that reads images
`"modalities": { "input": ["text", "image"], "output": ["text"] }`. A model
opencode doesn't know from models.dev, which is every model under a provider of
your own, is text-only unless its config says otherwise. opencode then swaps an
image you attach for "ERROR: Cannot read image (this model does not support
image input)" before the request leaves your machine, so the gateway never sees
the image. Images a tool reads, such as a screenshot opened with Read, reach the
model either way. Leave the field off a text-only model like GLM 5.3. The
gateway passes a named model the image as sent, and GLM 5.3 answers as if
there were no image, which is worse than opencode's error. Leave `pdf` out too:
the gateway drops a PDF when it translates a Responses request to Messages.

To generate the full block rather than maintaining it by hand:

```bash
curl -s https://gateway.example.com/v1/models \
  -H "authorization: Bearer $TUNELOOP_API_KEY" \
  | python3 -c 'import sys,json
text_only = ("glm-5.3",)  # declared `supports_vision: false` in crates/core/data/providers.json
models = sorted({m["id"].removesuffix("[1m]") for m in json.load(sys.stdin)["data"]})
def entry(m):
    e = {"reasoning": True, "limit": {"context": 200000, "output": 32000}}
    if not m.endswith(text_only):
        e["modalities"] = {"input": ["text", "image"], "output": ["text"]}
    return "        %s: %s" % (json.dumps(m), json.dumps(e))
print(",\n".join(entry(m) for m in models))'
```

opencode sends its session id on every request (`x-session-id`), so auto routing
keeps one decision per session. A Task subagent is a session of its own.

opencode rewrites its system prompt when its skills change, and Claude 5.1 and
later refuse an earlier thinking block once the prompt above it has changed.
opencode guards against that itself, sending `thinking.block_binding` to drop
such a block, but only for a model id it recognises as Claude 5.1 or later
(`bedrock/claude-opus-5-5`). `tuneloop-auto` names no Claude version, so there
it leaves the field out, and the turn after a skills change fails on a model
that enforces the binding (Azure's Opus 5.5 does; Bedrock's does not yet). The
gateway passes the request on as sent. opencode 2.x can force the field per
model with `"compatibility": { "supportsThinkingBlockBinding": true }`; that
1.x can is not verified.

`opencode debug config` prints the resolved config with `{env:…}` expanded,
so it shows your key. Don't paste its output anywhere.

---

## pi

pi has no environment variable for a base URL. Add a provider to
`~/.pi/agent/models.json`:

```json
{
  "providers": {
    "tuneloop": {
      "baseUrl": "https://gateway.example.com",
      "api": "anthropic-messages",
      "apiKey": "$TUNELOOP_API_KEY",
      "compat": { "sendSessionAffinityHeaders": true, "forceAdaptiveThinking": true },
      "models": [
        { "id": "tuneloop-auto", "reasoning": true, "contextWindow": 200000, "maxTokens": 32000, "input": ["text", "image"] },
        { "id": "bedrock/claude-opus-5-5", "reasoning": true, "contextWindow": 1000000, "maxTokens": 32000, "input": ["text", "image"] }
      ]
    }
  }
}
```

```bash
export TUNELOOP_API_KEY=<your-gateway-key>
pi --provider tuneloop --model tuneloop-auto
pi -p "next prompt" -c        # continue the last session headlessly
```

- `apiKey: "$TUNELOOP_API_KEY"` is read from the environment, so the key stays
  out of the file.
- **`sendSessionAffinityHeaders: true` is what gives auto routing a session.**
  It makes pi send its session id as `x-session-affinity`. Without it pi names
  no session, and auto routing sends every request to the default, or to the
  models an `x-tuneloop-*` header rule names. Nothing is classified.
- **`forceAdaptiveThinking: true` makes `--thinking <level>` an effort.** pi
  then sends adaptive thinking with `output_config.effort`, the shape Claude
  Code sends, and the gateway restates it where a model needs another (a
  budget on Haiku 4.5, a lower level on Gemini). **It is required for the
  Claude 5 models.** Without it pi takes a gateway model for an older Claude
  and sends a thinking budget, which Opus 5.5 and the other Claude 5 models
  refuse with a 400, and the gateway passes that refusal on.
- pi lists only the models `models.json` names. Any id from
  `GET /v1/models` ([listing available models](#listing-available-models)) works.
- **`"input": ["text", "image"]` is what lets a model see images.** pi takes a
  model without it as text-only, and before each request it swaps every image
  for "(image omitted: model does not support images)". That includes a
  screenshot the read tool opens, so the gateway never sees it. Leave it off a
  text-only model like GLM 5.3: the gateway passes a named model the image as
  sent, and GLM 5.3 answers as if there were no image.
- Use `api: "openai-responses"` with `baseUrl` ending in `/v1` if you prefer the
  Responses API. Don't use `openai-completions`: the gateway doesn't support
  chat completions from clients.

pi has no subagents. Its compaction calls ("summarize this conversation") are
recognised and kept out of routing decisions.

---

## Marking traffic that isn't developer work

A benchmark replay, an eval run or a test harness sends real requests through
the gateway, but it isn't a developer at work. Say so with one header:

```
x-tuneloop-synthetic: <reason>
```

The reason is a short word such as `replay`, `eval` or `test`. Any non-empty
value marks the request, and a session is marked once any of its requests
carries it. A marked session is still routed, priced and counted on Usage.
It's left out of analysis of developer work: the Sessions list hides it unless
`?synthetic=1` is in its URL, a benchmark study never picks it, and PR and
ticket links, cost per artifact, line attribution and metrics skip it
([synthetic-traffic.md](../docs/internal/synthetic-traffic.md)).

Send it on every request, as a static header:

- **Claude Code:** add it to the custom headers, one header per line (not
  comma-separated: see [above](#telling-the-gateway-which-repo-you-are-in)).
  These reach subagents and Claude Code's side calls too:

  ```bash
  export ANTHROPIC_CUSTOM_HEADERS="x-tuneloop-key: <your-gateway-key>
  x-tuneloop-synthetic: replay"
  ```

- **Codex:** `http_headers` in the provider block, beside what's already there:

  ```toml
  [model_providers.tuneloop]
  # name, base_url, … as above
  http_headers = { "x-tuneloop-synthetic" = "replay" }
  ```

  Not `env_http_headers`: that maps a header to an environment variable, and
  the Codex app-server daemon never sees the terminal's environment.

- **opencode:** `headers` in the provider's `options`:

  ```jsonc
  "options": {
    "baseURL": "https://gateway.example.com/v1",
    "apiKey": "{env:TUNELOOP_API_KEY}",
    "headers": { "x-tuneloop-synthetic": "replay" }
  }
  ```

- **pi:** `headers` on the provider in `models.json`:

  ```json
  "tuneloop": {
    "baseUrl": "https://gateway.example.com",
    "headers": { "x-tuneloop-synthetic": "replay" },
    …
  }
  ```

- **Antigravity (`agy` CLI / Antigravity IDE):** add it to `AGY_LLM_GATEWAY_HEADERS`:

  ```bash
  export AGY_LLM_GATEWAY_HEADERS="x-tuneloop-synthetic: replay"
  ```

- **A pipeline running one of these in a container:** set it in the
  container's environment or config, the same way.

The mining service marks its own calls `x-tuneloop-synthetic: mining`.

---

## Google Antigravity (`agy` CLI, Antigravity IDE, Antigravity 2.0)

Antigravity speaks Google GenAI (`v1beta`, `genai` wire protocol) natively against the gateway's `/v1beta/models` endpoints, relaying Gemini models directly and translating cross-wire to Claude, OpenAI, Bedrock, Azure, Together, and Fireworks models.

```bash
export AGY_LLM_GATEWAY_URL=https://gateway.example.com
export AGY_LLM_GATEWAY_API_KEY="<your-gateway-key>"
export AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai
export AGY_LLM_GATEWAY_TIER_PRO=tuneloop-auto
export AGY_LLM_GATEWAY_TIER_FLASH=tuneloop-auto
export AGY_LLM_GATEWAY_TIER_FLASH_LITE=tuneloop-auto
export AGY_LLM_GATEWAY_HEADERS="x-tuneloop-repo: $(basename "$PWD")"

agy --model tuneloop-auto --effort high
```

agy reads its list of models from the gateway; `agy models` prints it. Pick one with `--model`.

**Always pass `--effort`** (`none`, `low`, `medium`, `high`, `xhigh` or `max`). Through a gateway, `/effort` inside agy answers "Effort isn't adjustable" for every model, and without the flag agy asks for a fixed 1,024-token thinking budget, which the gateway reads as `low`.

**agy keeps only the first 32 models the gateway lists** and drops the rest without an error. `agy --model` then refuses a dropped one as "not recognized as a known model or custom model in settings". The gateway lists routed models such as `tuneloop-auto` first and the rest alphabetically, so a routed model is always there. Keep the `AGY_LLM_GATEWAY_TIER_*` models to ones `agy models` prints.

To reach a model past the first 32, name your models instead:

```bash
export AGY_LLM_GATEWAY_MODELS="tuneloop-auto,anthropic/claude-sonnet-5,gemini/gemini-4-carbon"
```

agy then applies its own per-model defaults instead of the gateway's. `tuneloop-auto` and OpenAI models such as `openai-platform/gpt-6.2-sol` get at most 4,096 output tokens with thinking off, and `--effort` is refused for them; a Claude model gets at most 8,192. Long edits and file writes can be cut off at those limits.

These limits were measured on agy 1.5.29.

> **HTTPS requirement:** Antigravity requires `https://` for non-loopback `AGY_LLM_GATEWAY_URL` addresses. Plain `http://` is accepted only for `localhost` / `127.0.0.1` / `::1`.

For the **Antigravity 2.0 desktop application** (when launched outside a shell environment), configure `admin_settings.json` (`~/Library/Application Support/Antigravity/admin_settings.json` on macOS, `~/.config/Antigravity/admin_settings.json` on Linux):

```json
{
  "gateway": {
    "url": "https://gateway.example.com",
    "apiKey": "<your-gateway-key>",
    "wireProtocol": "genai",
    "models": ["tuneloop-auto", "anthropic/claude-sonnet-5", "gemini/gemini-4-carbon"],
    "tiers": {
      "pro": "tuneloop-auto",
      "flash": "tuneloop-auto",
      "flashLite": "tuneloop-auto"
    }
  }
}
```

### Seeing what auto-routing chose in `agy`

```bash
cp deploy/agy-statusline.sh ~/.gemini/antigravity-cli/statusline-tuneloop.sh
chmod +x ~/.gemini/antigravity-cli/statusline-tuneloop.sh
```

Then in `~/.gemini/antigravity-cli/settings.json`:

```json
{
  "statusLine": {
    "command": "~/.gemini/antigravity-cli/statusline-tuneloop.sh",
    "stack_with_default": true
  }
}
```

---

## Seeing what served, from any other client

Codex, opencode and anything else pointed at the gateway have no statusline, so
the routing decision rides back on the response itself. Every response carries:

| Header | |
|---|---|
| `x-tuneloop-route-model` | the model that served this request — never `tuneloop-auto`, which is what was *asked for* |
| `x-tuneloop-task-type` | what the classifier called this turn, absent when nothing classified it |

Unlike the statusline's endpoint these describe the request they are attached
to, with no lag at all:

```bash
curl -sD - -o /dev/null https://gateway.example.com/v1/messages \
  -H "x-tuneloop-key: $TUNELOOP_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"model":"tuneloop-auto","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}' \
  | grep -i x-tuneloop
```

---

## OpenCode Go models

The model plan, not the agent — when your organization configures an
[OpenCode Go](https://opencode.ai/docs/go) provider in the control plane, its
models route through the gateway like any other provider. The gateway holds the
OpenCode key, so individual developers do not configure one.

These ids do not appear in Claude Code's `/model`, which only lists ids
containing `claude` or `anthropic`. Set one explicitly (check `GET /v1/models`
for your organization's provider prefix, for example `opencode-go/`):

```bash
claude --model opencode-go/deepseek-v4.1-flash
```

Notes for OpenCode Go providers:

- Some models hosted in China require the "models hosted in China" opt-in on
  your workspace's OpenCode Go page.
- Models that stream reasoning as inline `<think>` tags rather than in a
  structured thinking field currently show their chain-of-thought as visible
  text (see [docs/internal/chat-completions-adapter.md](../docs/internal/chat-completions-adapter.md) §4).
- **Usage limits are the subscription's, not per user.** The plan has 5-hour,
  weekly and monthly caps shared across everyone pointed at the same provider.
  Captures carry your key prefix, so consumption is still attributable per
  person in Usage.

---

## Listing available models

The models available to you depend on the providers configured for your
organization in the control plane. Query `GET /v1/models` with your gateway key
for the exact list:

```bash
curl -s https://gateway.example.com/v1/models \
  -H "authorization: Bearer $TUNELOOP_API_KEY" \
  | python3 -c 'import sys, json; print("\n".join(m["id"] for m in json.load(sys.stdin)["data"]))'
```

An unknown model id is not refused — it falls through to the default provider
for the wire and reaches an upstream that may not recognise it, so copy ids
from `GET /v1/models` rather than guessing.

Common model id patterns:

- **`tuneloop-auto`** (and any custom routing models your organization defines):
  routes each turn according to your organization's routing configuration.
- **Bare `claude-*` / `gpt-*` ids** (when your organization enables an
  Anthropic or OpenAI subscription provider): forward your own Claude or
  ChatGPT subscription credential to Anthropic or OpenAI so you keep your
  existing billing relationship. Without a matching subscription credential,
  requests return `403`.
- **Provider-prefixed ids** (for example `bedrock/claude-opus-5`,
  `openai-platform/gpt-6-astra`, `anthropic/claude-sonnet-5`): billed to the
  provider credentials your organization published in the control plane.
  Models with a 1M context window may also appear with a `[1m]` suffix for
  Claude Code; either spelling routes to the same upstream model.
