---
title: OpenCode
---

# OpenCode

Connect the [OpenCode](https://opencode.ai) coding agent to your Tuneloop gateway by adding a custom provider in `~/.config/opencode/opencode.jsonc`.

*(Looking for **OpenCode Go** models instead of the OpenCode coding agent? Configure an `OpenCode Go` provider in **Gateway → Providers** — every connected agent can then use its models through the gateway.)*

## Setup

Export your gateway key from **Gateway → Keys**:

```bash
export TUNELOOP_API_KEY=<your-gateway-key>
```

Add the `tuneloop` provider to `~/.config/opencode/opencode.jsonc` (replace `https://gateway.example.com` with `http://localhost:4318` for local Docker Compose):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "model": "tuneloop/tuneloop-auto",
  // Route background title generation through the gateway too
  "small_model": "tuneloop/anthropic/claude-haiku-4-5",
  "provider": {
    "tuneloop": {
      "name": "Tuneloop",
      "npm": "@ai-sdk/anthropic",
      "options": {
        // Keep /v1: @ai-sdk/anthropic appends /messages to baseURL
        "baseURL": "https://gateway.example.com/v1",
        "apiKey": "{env:TUNELOOP_API_KEY}"
      },
      "models": {
        "tuneloop-auto": {
          "name": "auto",
          "reasoning": true,
          "limit": { "context": 200000, "output": 32000 },
          "modalities": { "input": ["text", "image"], "output": ["text"] }
        },
        "bedrock/claude-opus-5-5": {
          "reasoning": true,
          "limit": { "context": 1000000, "output": 32000 },
          "modalities": { "input": ["text", "image"], "output": ["text"] }
        }
      }
    }
  }
}
```

::: warning Use `@ai-sdk/anthropic` or `@ai-sdk/openai`
Set `"npm": "@ai-sdk/anthropic"` (Anthropic Messages wire) or `"@ai-sdk/openai"` (OpenAI Responses wire). **Do not** use `"@ai-sdk/openai-compatible"`, which speaks legacy inbound Chat Completions.
:::

## Generating Your Full Models Block

OpenCode's model picker only lists models declared in `opencode.jsonc`. Every entry should set:
- `"reasoning": true` so `--variant` (reasoning effort) is available
- `"limit"` (otherwise OpenCode assumes a `0`-token context limit)
- `"modalities": { "input": ["text", "image"], "output": ["text"] }` for vision-capable models *(without this, OpenCode strips attached images client-side before sending the request; omit `image` only on text-only models such as `glm-5.3`)*

Generate the `models` entries directly from your gateway's `GET /v1/models`:

```bash
curl -s https://gateway.example.com/v1/models \
  -H "Authorization: Bearer $TUNELOOP_API_KEY" \
  | python3 -c 'import sys, json
text_only = ("glm-5.3", "amazon-ergo-1.0")
models = sorted({m["id"].removesuffix("[1m]") for m in json.load(sys.stdin)["data"]})
def entry(m):
    e = {"reasoning": True, "limit": {"context": 200000, "output": 32000}}
    if not m.endswith(text_only):
        e["modalities"] = {"input": ["text", "image"], "output": ["text"]}
    return f"        {json.dumps(m)}: {json.dumps(e)}"
print(",\n".join(entry(m) for m in models))'
```

## Notes

- **Session tracking:** OpenCode sends `x-session-id` on every request (and gives each `Task` subagent its own session ID), so `tuneloop-auto` maintains independent turn pins for the main session and each subagent automatically.
- **Debugging config safely:** `opencode debug config` prints your resolved config with `{env:TUNELOOP_API_KEY}` expanded in plaintext — avoid pasting its raw output into public issues or logs.
