---
title: Auto Model Routing
---

# Auto Model Routing

Not every turn in a coding session needs your most expensive frontier model. Codebase exploration, summarizing files, formatting, and background agent housekeeping often run just as well on fast models costing 10–30× less, while architectural planning, security-sensitive code, and subtle debugging benefit from stronger reasoning.

Point your coding agent at `tuneloop-auto`, and Tuneloop routes **every turn** dynamically based on rules and ordered fallback chains you control:

```yaml
default: [anthropic/claude-opus-5-5, bedrock/claude-opus-5-5]
rules:
  - match: {harness_prompt: [security_monitor, conversation_title]}
    models: [anthropic/claude-haiku-4-5, bedrock/claude-haiku-4-5]
  - match: {task_type: [coding:explore]}
    models: [fireworks/deepseek-v4.1-flash, anthropic/claude-haiku-4-5]
  - match: {task_type: [coding:implement, coding:debug, coding:testing]}
    models: [anthropic/claude-sonnet-5, bedrock/claude-sonnet-5]
```

## Define Your Own Signals, Enums & Classifier Prompts

Nothing in Tuneloop's signal taxonomy is hardcoded. Under **Gateway → Signals**, your organization owns the signal dimensions, their allowed enum values, and the exact prompt instructions handed to your classifier model.

*(Signals and the classifier are decoupled from live routing. You can define custom signals, publish them, and benchmark rules on them in [Session Replay](/features/session-replay) before turning `tuneloop-auto` on for live traffic.)*

### 1. Custom & Editable LLM Signals

Tuneloop seeds two default signals: `task_type` (`coding:plan`, `coding:explore`, `coding:implement`, `coding:debug`, `coding:testing`, `coding:review`, `writing:*`, etc.) and `complexity` (`trivial`, `routine`, `substantial`, `open-ended`). Both are editable: you can rename or delete default values, rewrite their classifier instructions, or add new signals tailored to your engineering stack.

For example, suppose you want turns touching authentication, billing, or database migrations to always stay on a frontier model, even during exploration or routine implementation. You can define a custom **`risk_area`** LLM signal in **Gateway → Signals**:

| Signal Setting | Example Value |
|---|---|
| **Signal name** | `risk_area` |
| **Method** | `LLM classifier` |
| **Prompt instructions** | *"Classify whether the developer's current turn touches security/billing infrastructure, schema migrations, or general application code."* |
| **Enum values** | `auth_or_billing`: Authentication, permissions, secrets, or payment flows<br>`db_migration`: SQL migrations, schema changes, or data backfills<br>`general`: Standard product, UI, or tooling work |

Once published, your routing rules can match on `risk_area` alongside any other signal:

```yaml
default: [anthropic/claude-opus-5-5]
rules:
  - match: {task_type: [coding:explore], risk_area: [general]}
    models: [fireworks/deepseek-v4.1-flash, anthropic/claude-haiku-4-5]
  - match: {risk_area: [auth_or_billing, db_migration]}
    models: [anthropic/claude-opus-5-5, bedrock/claude-opus-5-5]
```

- **Fast, bounded classification:** Every configured LLM signal is evaluated together in a single structured tool call to your chosen classifier model (typically a fast sub-second model such as `claude-haiku-4-5`), guarded by a `timeout_ms` deadline so slow responses fall back immediately to holding the session's current model.
- **Built-in `not-enough-data` safety net:** Every LLM signal automatically includes a reserved `not-enough-data` value for early turns that reference a file, PR, or ticket whose contents haven't been read into context yet. That keeps the classifier from guessing a cheap model before seeing the problem.

### 2. Request-Header Signals & Built-In Housekeeping Detection

Alongside LLM signals, rules can match on two zero-latency sources:

- **Request-header signals (`x-tuneloop-<name>`):** Add a header signal such as `repo` (reading `x-tuneloop-repo`) to route specific repositories or environments differently without enumerating every repo in an LLM prompt.
- **Agent housekeeping turns (`harness_prompt`):** Tuneloop automatically recognizes background non-developer calls made by coding agents (such as `conversation_title` and `security_monitor`), routing ~30%+ of background requests directly to fast models without paying for a classifier call.

When multiple rules match a turn, the **most specific matching rule** wins; unmatched turns route to `default`.

## Cache-Aware Turn Arbitration

Naively switching models on every turn can increase your bill if switching throws away a 100k-token warm prompt cache on the current model just to save a few cents of output tokens on one call.

Tuneloop solves this with **price-ranked, cache-aware arbitration**:

- **Models are ranked automatically by output token price** (frozen into the snapshot at publish time).
- **Escalations always happen immediately:** When a turn's rule selects a higher-ranked (stronger) model than the session's currently pinned model, or when the prompt cache has expired, Tuneloop switches right away. Escalations are never blocked by cache cost.
- **Downgrades switch only when expected savings beat the cache rebuild:** When a rule suggests moving down from a warm frontier model to a cheaper model, the gateway compares the cost of keeping the warm cache against paying to rebuild the prefix on the cheaper model over the expected call horizon (`horizon_calls`, `output_tokens_per_call`, and `switch_threshold_usd` under **Gateway → Routing → Advanced**). If rebuilding the cache costs more than the projected savings, the session stays on the warm model.

## Works with Subscriptions

Many engineering teams pair individual **Claude / ChatGPT subscriptions** with organization **API keys or AWS Bedrock credits**:

- With **Subscriptions first** enabled (the default whenever a subscription provider is configured), `tuneloop-auto` routes subscription-carrying developers to an eligible model on their flat-rate subscription first (at or above the price rank chosen by the rules), avoiding metered API spend while subscription quota remains.
- Once a developer exhausts their 5-hour or weekly subscription window (`429`), Tuneloop spills over to the metered API or cloud models in your routing rules without interrupting the session.

## Developer Visibility: Live Statuslines & Headers

When an agent is configured with `--model tuneloop-auto`, the agent's built-in UI displays `tuneloop-auto` rather than the concrete model picked for each turn. Tuneloop keeps routing transparent for developers in two ways:

1. **Live terminal statuslines:** Install the statusline scripts for [Claude Code](/integrations/claude-code#live-terminal-statusline-for-tuneloop-auto) (including spawned subagents) and [Antigravity](/integrations/antigravity#live-statusline-for-agy) to see the active model, its relative price tier, and the classified task type in real time:
   ```text
   ◆ auto → fireworks/deepseek-v4.1-flash · 1/3 · coding:explore
   ```
2. **Response headers on every call:** Every gateway response includes `x-tuneloop-route-model` (the concrete `provider/model` that served the request) and `x-tuneloop-task-type` (the classifier's label), giving Codex, OpenCode, pi, and custom tooling immediate per-request visibility.

## Auto-Routing Analytics & Outcome Verification

Once `tuneloop-auto` is serving traffic, Tuneloop lets you audit both **turn-level routing behavior** and **shipped engineering outcomes**:

### Gateway → Usage (`Auto-routing` panel)

![Tuneloop Auto-routing analytics: counterfactual savings, served model mix, routing decisions, and custom signal distributions](/images/auto-routing-usage.png)

- **Estimated savings & counterfactual cost:** Measures actual spend across priced turns against what those exact turns would have cost on your baseline frontier model (e.g., sending 100% of turns to `claude-opus-5-5`).
- **Served model mix:** Breaks down request count, request share (`%`), usage value, and cost share (`%`) across every model selected by `tuneloop-auto` (alongside an `Auto-routed` share column in the full **By model** table).
- **Routing decision breakdown:** Tracks how many turns hit **Rule matched**, **No rule matched** (fell through to `default`), **Context pending** (`not-enough-data` guard), and **Kept session model** (reused the pinned model / warm prompt cache).
- **Signal distribution histograms:** Shows live volume and percentage distributions across every value of your default and custom signals (`task_type`, `complexity`, `risk_area`, `repo`, etc.), making it easy to spot high-volume turn categories ready for a cheaper routing rule.

### Closing the Loop: Replay → Route → Engineering Metrics

1. **Benchmark offline first:** Test candidate routing configs in [Session Replay](/features/session-replay) to verify Elo quality holds steady while cost per session drops.
2. **Monitor shipped outcomes live:** Track [Engineering Metrics](/features/engineering-metrics) (**Cost per shipped artifact**, **Time to ship**, and **Defect rate**) after rollout to confirm lower turn costs translate directly into cheaper merged PRs and tickets with zero rise in defects or cycle time.
