---
title: Claude Code
---

# Claude Code

Point Claude Code at your Tuneloop gateway to access any enabled model (Claude, OpenAI, Gemini, DeepSeek, AWS Bedrock, Fireworks, and more), use `tuneloop-auto` turn-level routing, and keep using your personal or team Claude subscription seamlessly.

## Basic Setup

Create a gateway key in **Gateway → Keys**, then export the following environment variables in your shell profile (replacing `https://gateway.example.com` with your gateway URL, or `http://localhost:4318` locally):

```bash
unset CLAUDE_CODE_USE_BEDROCK
export ANTHROPIC_BASE_URL=https://gateway.example.com
export ANTHROPIC_CUSTOM_HEADERS="x-tuneloop-key: <your-gateway-key>"
export ENABLE_TOOL_SEARCH=true
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
export CLAUDE_CODE_SUBAGENT_MODEL=tuneloop-auto
export ANTHROPIC_MODEL=tuneloop-auto
```

Why `x-tuneloop-key` instead of `ANTHROPIC_API_KEY`? Sending your gateway key in `ANTHROPIC_CUSTOM_HEADERS` leaves Claude Code's `Authorization` header intact so your **Claude subscription** credential can pass straight through to Anthropic when applicable.

To launch Claude Code on a specific model instead of `tuneloop-auto`:

```bash
claude --model=bedrock/claude-opus-5-5
# or a cross-wire model such as DeepSeek or GPT-6.2 Astra:
claude --model=fireworks/deepseek-v4.1-flash
```

::: info Note on Claude Code's `/model` picker
Claude Code's interactive `/model` menu filters out model IDs that don't contain `claude` or `anthropic`. Non-Anthropic models and `tuneloop-auto` work whenever passed via `claude --model <id>` or `ANTHROPIC_MODEL`, even though `/model` hides them inside the session.
:::

## Passing Repository Context (Optional)

Claude Code does not include a header naming your working repository by default. To get per-repository usage numbers on **Gateway → Usage** and repository context during turn classification, add `x-tuneloop-repo` on a **separate newline** inside `ANTHROPIC_CUSTOM_HEADERS` (Claude Code parses one header per line; comma-separating headers will fail authentication):

```bash
export ANTHROPIC_CUSTOM_HEADERS="x-tuneloop-key: <your-gateway-key>
x-tuneloop-repo: $(basename "$PWD")"
```

## Using Claude Subscriptions

If your organization enables a **Claude Subscription** provider in **Gateway → Providers**:
- Keep signed in to Claude Code normally (`claude login`). The gateway forwards your credential only to Anthropic subscription models and never sends it to third-party providers.
- With **Subscriptions first** enabled (the default), `tuneloop-auto` serves turns from your subscription first to maximize your flat-rate quota, and automatically falls back to your organization's metered API/Bedrock models when your subscription hits a usage window limit.

## AWS Bedrock Tier Aliases

If your organization serves Claude models via AWS Bedrock, developers need **no local AWS credentials** — the gateway handles Bedrock signing and authentication. You can optionally map Claude Code's built-in tier aliases to your Bedrock provider prefix:

```bash
export ANTHROPIC_DEFAULT_HAIKU_MODEL=bedrock/claude-haiku-4-5
export ANTHROPIC_DEFAULT_SONNET_MODEL=bedrock/claude-sonnet-5
export ANTHROPIC_DEFAULT_OPUS_MODEL=bedrock/claude-opus-5-5
```

## Live Terminal Statusline for `tuneloop-auto`

When running on `tuneloop-auto`, Claude Code's default footer always displays `tuneloop-auto` rather than the model chosen for each turn. Tuneloop includes a zero-config statusline script that displays the active routed model, its relative price rank, and the classified task type:

```text
◆ auto → bedrock/claude-opus-5-5 · 3/3 · coding:plan
```

Install the script from the repository (`jq` or `python3` required on `PATH`):

```bash
cp deploy/statusline.sh ~/.claude/statusline-tuneloop.sh
chmod +x ~/.claude/statusline-tuneloop.sh
```

Add `statusLine` to `~/.claude/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "~/.claude/statusline-tuneloop.sh",
    "refreshInterval": 2
  }
}
```

The script automatically reuses `ANTHROPIC_BASE_URL` and `ANTHROPIC_CUSTOM_HEADERS` without extra environment variables.

### Subagent Statusline

To see which model each spawned Claude Code subagent is running on when `CLAUDE_CODE_SUBAGENT_MODEL=tuneloop-auto` is set:

```bash
cp deploy/subagent-statusline.sh ~/.claude/subagent-statusline-tuneloop.sh
chmod +x ~/.claude/subagent-statusline-tuneloop.sh
```

Add `subagentStatusLine` to `~/.claude/settings.json`:

```json
{
  "subagentStatusLine": {
    "type": "command",
    "command": "~/.claude/subagent-statusline-tuneloop.sh"
  }
}
```

*(Tip: set `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` if you want subagents whose built-in agent definition pins a specific model to use `tuneloop-auto` as well.)*

## Importing Existing Local Transcripts

To import Claude Code transcripts already stored in `~/.claude/projects/` on your machine (for [Session Replay](/features/session-replay) before live traffic is captured), open **Sessions → Import transcripts** in the Control Plane UI and run the generated `npx` command. Re-running the import command is safe and deduplicates previously uploaded sessions.
