---
title: pi
---

# pi

Connect the `pi` coding agent to Tuneloop by adding a provider entry to `~/.pi/agent/models.json`.

## Setup

Create or edit `~/.pi/agent/models.json` (replace `https://gateway.example.com` with `http://localhost:4318` for local Docker Compose):

```json
{
  "providers": {
    "tuneloop": {
      "baseUrl": "https://gateway.example.com",
      "api": "anthropic-messages",
      "apiKey": "$TUNELOOP_API_KEY",
      "compat": {
        "sendSessionAffinityHeaders": true,
        "forceAdaptiveThinking": true
      },
      "models": [
        {
          "id": "tuneloop-auto",
          "reasoning": true,
          "contextWindow": 200000,
          "maxTokens": 32000,
          "input": ["text", "image"]
        },
        {
          "id": "bedrock/claude-opus-5-5",
          "reasoning": true,
          "contextWindow": 1000000,
          "maxTokens": 32000,
          "input": ["text", "image"]
        }
      ]
    }
  }
}
```

Then export your gateway key and launch `pi`:

```bash
export TUNELOOP_API_KEY=<your-gateway-key>
pi --provider tuneloop --model tuneloop-auto
pi -p "next prompt" -c   # continue the last session headlessly
```

## Important Configuration Flags

Both `compat` flags in `models.json` are essential:

- **`"sendSessionAffinityHeaders": true`** — Instructs `pi` to send its session ID in `x-session-affinity`. Without this flag, `pi` requests arrive anonymously, so `tuneloop-auto` cannot classify turns or pin models across a session and routes every request to `default`.
- **`"forceAdaptiveThinking": true`** — Makes `--thinking <level>` send adaptive thinking with `output_config.effort` (which the gateway translates automatically for models that expect a token budget or reasoning level). **Required for Claude 5+ models**, which reject legacy fixed thinking budgets with a `400`.
- **`"input": ["text", "image"]`** — Required on vision-capable models so `pi` does not strip screenshots and image reads client-side before sending the request. Omit `"image"` only on text-only models (such as `glm-5.3`).
- **`"api": "anthropic-messages"`** (or `"openai-responses"` with `baseUrl` ending in `/v1`) — Do not use `"openai-completions"`.
