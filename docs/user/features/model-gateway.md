---
title: Model Gateway
---

# Model Gateway

Tuneloop's data plane (`tuneloop-gateway`, written in Rust) gives your engineering team a single protocol-preserving endpoint connecting any supported coding agent to any model provider — with cross-wire translation, subscription pass-through, automatic fallbacks, and full session capture.

## Cross-Protocol Wire Translation

Different coding agents and model hosts speak incompatible API formats. Instead of forcing agents onto a lossy Chat Completions wrapper, Tuneloop serves native agent protocols inbound and translates across provider wires only when needed:

- **Inbound endpoints:**
  - Anthropic Messages (`/v1/messages`) — used by Claude Code, OpenCode, and pi
  - OpenAI Responses (`/v1/responses`) — used by Codex, OpenCode, and pi
  - Google GenAI (`/v1beta/models`) — used by Antigravity
- **Outbound upstreams:** Anthropic Messages, AWS Bedrock Converse/Invoke, OpenAI Responses, Google Gemini, Azure AI Foundry, and Chat Completions upstreams (DeepSeek, Fireworks, Together, Moonshot, Z.ai, OpenRouter, LiteLLM, and custom endpoints).

During translation, the gateway preserves tool schemas and tool calls, streaming deltas, reasoning effort levels / adaptive thinking budgets, structured output schemas, and prompt-cache breakpoints — and gracefully strips unsupported provider-specific fields (such as hosted web search when translating to a host without one) so turns succeed rather than failing with `400` errors.

## 15+ Built-In Providers & Subscriptions

Configure providers in **Gateway → Providers** without redeploying:

- **Developer subscriptions (pass-through):** **Claude Subscription** and **ChatGPT Subscription** forward each developer's own OAuth/login credential to Anthropic or OpenAI so teams keep their flat-rate plans while gaining session capture, routing, and fallback.
- **Direct model APIs & clouds:** **Anthropic API**, **OpenAI API**, **AWS Bedrock**, **Google Gemini**, **Azure AI Foundry**, **DeepSeek**, **Fireworks**, **Together**, **Moonshot**, **Z.ai**, **Meta**, **Typesafe**, and **OpenCode Go**.
- **Custom endpoints:** Connect internal gateways (such as **LiteLLM** or **OpenRouter**) or self-hosted inference servers (`vLLM`, `SGLang`) with custom base URLs and token pricing.

## Fallbacks & Health Cooldowns

Reliability is built into model resolution:

1. **Ordered fallback lists in routing rules:** Every rule in [Auto Model Routing](/features/auto-routing) takes an ordered list of `provider/model` IDs (for example, `[anthropic/claude-opus-5-5, bedrock/claude-opus-5-5]`). When the primary option returns `429`, `503`, `529`, or cannot be reached, the gateway immediately fails over to the next healthy model in the list and avoids the unhealthy upstream for `health_cooldown_ms` (default 60 seconds).
2. **Unprefixed model aliases:** When two providers serve the same canonical model (e.g., `claude-sonnet-5` on both Claude Subscription and AWS Bedrock), you control whether bare `claude-sonnet-5` requests fail over across **Same billing type** (default), **Any provider**, or **Off**.

## Drafts, Validation & Rollbacks

Configuration edits in **Gateway → Providers**, **Signals**, and **Routing** modify a draft until you click **Publish**:

- **Single source of validation:** Every edit and publish is dry-run validated by the gateway's own compiler, guaranteeing that invalid model references, uncomparable overlapping routing rules, or missing credentials are caught as a `422` in the UI before reaching live traffic.
- **Version history:** **Gateway → Versions** records every published snapshot with optional release notes, diff inspection, and one-click rollback.

## Spend & Usage Tracking

**Gateway → Usage** gives real-time visibility across `24h`, `7d`, `30d`, `90d`, or custom date ranges:

- **Pay-as-you-go spend vs. Subscription usage:** Metered API/cloud spend and estimated flat-rate subscription token value are tracked in separate KPI tiles and never summed together, so finance and platform teams always see exact cash API spend alongside subscription utilization.
- **Granular breakdowns:** Slice requests, tokens, cache hit rates, auto-routing decisions, and spend **by model** and **by gateway key** (user / repository).
