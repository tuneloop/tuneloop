---
title: Antigravity
---

# Antigravity

Google Antigravity (`agy` CLI and the Antigravity 2.0 IDE) speaks the Google GenAI (`v1beta`, `genai`) wire protocol. Tuneloop serves `/v1beta/models` natively — relaying Gemini models directly and translating cross-wire to Claude, OpenAI, AWS Bedrock, Azure AI Foundry, Fireworks, Together, and DeepSeek models.

## CLI Setup (`agy`)

Export your gateway URL and key from **Gateway → Keys**:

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

::: warning HTTPS & `--effort` flag notes
1. **HTTPS required off localhost:** Antigravity requires `https://` for any non-loopback `AGY_LLM_GATEWAY_URL`. Plain `http://` is accepted only for `localhost`, `127.0.0.1`, or `::1`.
2. **Always pass `--effort` on startup:** Through a gateway, `/effort` inside `agy` reports *"Effort isn't adjustable"*, and omitting `--effort` defaults to a 1,024-token thinking budget (`low`). Pass `--effort` (`none`, `low`, `medium`, `high`, `xhigh`, or `max`) on the command line.
:::

### Model Discovery & the 32-Model Limit

`agy models` fetches available models from the gateway. Note that `agy` keeps only the **first 32 models** returned by a gateway and silently drops the rest. Tuneloop always lists routed models like `tuneloop-auto` first so auto-routing is never truncated.

If your organization enables more than 32 models and you need to select a specific model past the cutoff, set `AGY_LLM_GATEWAY_MODELS` explicitly:

```bash
export AGY_LLM_GATEWAY_MODELS="tuneloop-auto,anthropic/claude-sonnet-5,gemini/gemini-4-carbon"
```

*(Note: when `AGY_LLM_GATEWAY_MODELS` is set explicitly, `agy` applies its own client-side output token defaults rather than reading the gateway's advertised limits — keep `AGY_LLM_GATEWAY_MODELS` unset when using `tuneloop-auto` unless needed.)*

## Antigravity 2.0 Desktop IDE Setup

When launching the Antigravity desktop app outside a terminal shell, configure `admin_settings.json`:
- **macOS:** `~/Library/Application Support/Antigravity/admin_settings.json`
- **Linux:** `~/.config/Antigravity/admin_settings.json`

```json
{
  "gateway": {
    "url": "https://gateway.example.com",
    "apiKey": "<your-gateway-key>",
    "wireProtocol": "genai",
    "tiers": {
      "pro": "tuneloop-auto",
      "flash": "tuneloop-auto",
      "flashLite": "tuneloop-auto"
    }
  }
}
```

## Live Statusline for `agy`

To display the model and task type chosen by `tuneloop-auto` inside the `agy` CLI footer:

```bash
cp deploy/agy-statusline.sh ~/.gemini/antigravity-cli/statusline-tuneloop.sh
chmod +x ~/.gemini/antigravity-cli/statusline-tuneloop.sh
```

Add `statusLine` to `~/.gemini/antigravity-cli/settings.json`:

```json
{
  "statusLine": {
    "command": "~/.gemini/antigravity-cli/statusline-tuneloop.sh",
    "stack_with_default": true
  }
}
```
