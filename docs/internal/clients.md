# Clients

Which coding agents the gateway serves, what each sends, and what the gateway
does with it. Configuration is in [docs/user/integrations/](../user/integrations/overview.md).

Supported: Claude Code, Codex, opencode, pi, and Google Antigravity (`agy` CLI,
Antigravity IDE, and Antigravity 2.0), on the Anthropic Messages, OpenAI
Responses, and Google GenAI (`v1beta`) APIs. Chat completions from a client is
not supported, and Hermes is not yet: it sends no session id to a
custom endpoint.

## 1. Formats

| Client | Sends | Configured by |
|---|---|---|
| Claude Code | Anthropic Messages | fixed |
| Codex | OpenAI Responses | fixed (`wire_api = "responses"` is the only value) |
| opencode | Messages with `@ai-sdk/anthropic` (recommended), Responses with `@ai-sdk/openai` | the provider's `npm` package |
| pi | Messages with `api: "anthropic-messages"` (recommended), Responses with `openai-responses` | `api` per provider |
| Antigravity | Google GenAI `v1beta` (`AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai`) | `AGY_LLM_GATEWAY_*` or `admin_settings.json` |

Each model has one upstream format (plus `other_wires` where a host serves two
natively, such as Gemini's native `v1beta` alongside `/v1beta/openai`), and the
gateway converts between them (`translate::adapter_exists`):

| Client sends ↓ / model takes → | Anthropic | Responses | Chat completions | Gemini `v1beta` (`other_wires`) |
|---|---|---|---|---|
| Anthropic Messages | relayed | converted | converted | converted via Chat completions |
| OpenAI Responses | converted | relayed | converted | converted via Chat completions |
| Gemini `v1beta` (`genai`) | converted | converted | converted | relayed |

So all three client formats reach every model. Messages is recommended for opencode
and pi because it is the format turn detection, remedies and prompt caching are
exercised on most (Claude Code's), and because those clients mark cache
breakpoints themselves on it.

What changes on a converted request:

- **Anthropic's version header.** A request converted onto Anthropic's wire for
  an HTTP upstream (Azure's `/anthropic`, Anthropic's API) gets
  `anthropic-version: 2023-06-01` when the client sent none, as a Responses
  client never does. Bedrock reads the version from the body.
- **Remedies run twice**: on the client's body, and on the converted one,
  because some fields only exist once converted. Codex's `reasoning.effort`
  becomes the `output_config.effort` Haiku refuses, and pi's thinking budget
  becomes the `reasoning_effort: xhigh` Gemini refuses. See
  [provider-types-and-catalog.md](provider-types-and-catalog.md) §5 for the
  table.

## 2. Sessions

Auto routing keeps one decision (the pin) per session and thread, so each client
has to name its session. `lineage.rs` reads:

| Client | Session | Thread |
|---|---|---|
| Claude Code | `x-claude-code-session-id` | `x-claude-code-agent-id` |
| Codex | `session_id` in `x-codex-turn-metadata` | `thread_id` in the same, for a subagent |
| opencode | `x-session-id` / `x-session-affinity` (`ses_…`) | none: a Task subagent is its own session |
| pi | `x-session-affinity` on Messages (needs `sendSessionAffinityHeaders`), `session_id` on Responses | none: pi has no subagents |
| Antigravity | `x-aicode-trajectory-id`, or `Conversation ID` in `<user_information>` (linked to parent `sender=` for subagents) | subagent's own `Conversation ID` when `contents[0]` is a `<SYSTEM_MESSAGE>` from a parent conversation |

Each id is stable across the client's resume and distinct per session. A request
that names no session has no pin at all ([auto-routing.md](auto-routing.md),
the lineage table), so it can neither inherit nor overwrite another session's
decision. It is routed by its `header` rules alone, on every call, and takes
the `default` list (`no_session`) when none matches; the classifier is not
asked.
`prompt_cache_key` is not read as a session: some clients hash their
instructions and tools into it, which is the same value for every session.

## 3. Calls the client makes for itself

| Client | Call | Recognised as |
|---|---|---|
| Claude Code | security monitor, title, suggestion, activity summary, quota probe | the matching `harness_prompt` |
| Claude Code | the away-notification check: whether to notify a developer who walked away | `away_notification` |
| Claude Code | a background task's event (a background command finishing, a Monitor's event or expiry): a message that is only a `<system-reminder>` | `background_event`, which serves on the turn's model as a continuation does |
| Codex | its own turns (`thread_source: system`) | `harness_thread` |
| Codex | its auto-review of an action waiting on approval (`thread_source: guardian_review`), every request of its thread | `guardian_review` |
| Codex | a subagent's result returned to the waiting parent (`<subagent_notification>`) | continuation of the parent's turn |
| opencode | title, sent to `small_model` | `conversation_title` |
| pi | compaction: history summary and split-turn summary | `conversation_summary` |
| Antigravity | `PolicyGuardian` command safety / destruction auditor | `security_monitor` |
| Antigravity | conversation title / summary generation | `conversation_title` |
| Antigravity | context compaction (`<CONTEXT_SUMMARY>`) | `conversation_summary` |
| Antigravity | background command, timer, or subagent `<SYSTEM_MESSAGE>` wakeup | `background_event`, which serves on the turn's model as a continuation does |

pi's compaction calls drop the session header, so they route on their own by
rule, with no pin read or written.

## 4. Codex's tools on a translated model

Codex declares some tools in shapes only OpenAI's API has, and checks the shape
of every call that comes back. The conversion carries each one both ways:

| Codex sends | The model sees | Codex gets back |
|---|---|---|
| `type: tool_search` (no name), executed by Codex | a function `tool_search` | a `tool_search_call` with object `arguments` |
| a `tool_search_output` carrying the tools it found | a tool result naming them, and their definitions in `tools` | — |
| a function inside a `namespace` group (`multi_agent_v1.spawn_agent`) | the function, flattened | a `function_call` with `namespace` set |
| `type: web_search` | nothing on a translated model, which has no equivalent; relayed to a Responses-served model unless the catalog says it refuses one (Bedrock's GPT) | — |

Codex defers its subagent tools behind `tool_search`, so without the first two a
translated model never sees `spawn_agent`, and without the third Codex refuses
the call (`unsupported call: spawn_agent`).

A chat model's tool-call ids are kept unless they only number calls within one
response by tool name (Kimi K3's `Read_0` on Together), which repeat across turns
and are replaced with ids minted from the response.

## 5. Effort

| Client | How it asks | What reaches the model |
|---|---|---|
| Codex | `model_reasoning_effort` → `reasoning.effort` | relayed to OpenAI; converted to `output_config.effort` for Claude, or a thinking budget where effort is unsupported (Haiku) |
| opencode 2.x (Messages) | `--variant high` → adaptive thinking plus `effort`, read from the model id: a budget only for an id that parses as Claude 3.7 or 4.0–4.5 | as sent; a budget on Haiku 4.5 |
| opencode 1.17 (Messages) | `--variant high` → `thinking.budget_tokens` (captured) | the budget as sent, which the Claude 5 models refuse |
| pi (Messages), `forceAdaptiveThinking: true` | `--thinking <level>` → adaptive thinking plus `output_config.effort` | as sent; a budget on Haiku 4.5, the effort lowered to `high` on Gemini |
| pi (Messages), without it | `--thinking <level>` → `thinking.budget_tokens` (8192 at the default) | the budget as sent, which the Claude 5 models refuse |
| pi (Responses) | `reasoning.effort` | as Codex |
| Antigravity (`agy` 1.5.29) | `generationConfig.thinkingConfig`: `--effort` sends a `thinkingLevel`; without it, a `thinkingBudget` of 1,024, which the gateway reads as `low`. With `AGY_LLM_GATEWAY_MODELS`, agy's own per-model budgets instead: 0 for `tuneloop-auto` and GPT, which the gateway reads as no effort stated (`effort_from_gemini`, `gemini.rs`) | relayed to Gemini, an undeclared level rounded to a declared one (`remedy_gemini`); converted to adaptive thinking plus `output_config.effort` for Claude, `reasoning.effort` on Responses, `reasoning_effort` on chat completions |

An Anthropic thinking budget (`thinking.budget_tokens`) is not converted for
a model that refuses one. Opus 5.5,
Sonnet 5.5, Haiku 5.5, Opus 5, Sonnet 5, Fable 5.2, Fable 5.1 and Opus 4.8 take
only adaptive thinking, and a client that sends them a budget gets their 400:
"`thinking.type.enabled` is not supported for this model". The fix is the
client's setting, above.

pi decides between a budget and adaptive thinking by `compat.forceAdaptiveThinking`
alone, which its built-in Claude 5 entries set and a `models.json` provider does
not (`packages/ai/src/api/anthropic-messages.ts`, pi 1.1). opencode decides from
the model id (`packages/core/src/variant.ts`, 2.0.29), so `tuneloop-auto`, which
names no Claude version, gets adaptive thinking.

## 6. Verified

Each client ran the same auto session against a local gateway on 2026-10-09:
explore → plan → "ok go ahead" → email, resumed headlessly. Tiers: explore t1
(Gemini Flash), plan t4 (Opus 5.5 on Azure), email t2 (GLM 5.3), default t3.

| | Codex 0.162 | opencode 1.17 (Messages) | pi 1.1 (Messages) |
|---|---|---|---|
| Explore → t1 | ✓ | ✓ | ✓ (effort clamped to `high`) |
| Plan → t4, 200 | ✓ (converted from Responses) | ✓ (budget → adaptive) | ✓ (budget → adaptive) |
| "ok go ahead" holds t4 | ✓ | ✓ | ✓ |
| Email | stayed on t4: a downgrade against a warm cache did not pay (auto-routing.md §2) | ✓ t2 | ✓ t2 |
| Session id on every turn | Codex's | opencode's `ses_…` | pi's UUID |

Named models on each upstream path (Bedrock Claude, Bedrock GPT, Together,
Azure chat, Gemini) served from all three.

The "budget → adaptive" cells were served by a conversion that has since been
removed (§5). Run again, that plan turn fails on Opus 5.5 for opencode 1.17,
and for pi unless it sets `forceAdaptiveThinking`.
