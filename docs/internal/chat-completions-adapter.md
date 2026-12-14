# Anthropic ⇄ chat-completions: the third wire

> **Design record, not kept current** (2026-12-11). Built on 2026-09-11.
> Since then the provider catalog holds the model lists: OpenCode Go is one
> `opencode-go` type ([provider-types-and-catalog.md](provider-types-and-catalog.md)),
> eleven of its models are chat-completions only (grok-4.6 and the Muse Spark
> models moved to Responses), and opencode and pi sessions have run through
> this adapter ([clients.md](clients.md)). A fourth wire, Gemini's
> `generateContent` (#292), arrived with its three pairs written directly, as
> §7 asks. The code is authoritative.

Status: **built and dogfooded against the live provider** — 2026-09-11.
Steps 1-4 of §8 are done; the `<think>` splitter and a real Claude Code session
remain. Referenced from
[v0-plan.md](v0-plan.md) §10. The motivating case is in
[opencode-go-provider.md](opencode-go-provider.md) §4.

Fourteen models on the OpenCode Go plan — the whole GLM family, `kimi-k2.7-code`,
`kimi-k2.6`, both MiMo models, `hy3`, `hy4-preview`, `longcat-2.0`, both Muse
Spark models and `grok-4.6` — speak only `/v1/chat/completions`. OpenCode serves
each model over exactly one API shape and returns a generic 500 on the others,
so these are not reachable by translation today: `Wire::OpenaiChatCompletions`
is relayed and never converted, because until now no client we serve needed it.

---

## 1. Scope

**One adapter, one direction, streaming only.**

- **Anthropic Messages → chat/completions** on the request.
- **chat-completions SSE → Anthropic SSE** on the response.

The reverse is not needed: no client we serve speaks chat-completions, since
Codex dropped it in v0.153.4 (§2). And there is no buffered path to write: a
non-streaming Anthropic request still streams from the upstream, and the
gateway folds the converted stream into one message (`core/src/fold.rs`).

`upstream_path()` already returns `/v1/chat/completions`. `adapter_exists` is
two lines.

---

## 2. The refactor that has to come first

Both entry points infer the *source* wire from the target:

```rust
// Encoder::for_target
// Converting *to* Anthropic means the client wanted Responses.
Wire::AnthropicMessages => Some(Encoder::ToResponses(...))
```

`translate::request(body, to, model)` does the same. That inference is sound
only while each target has exactly one possible source. A third wire breaks it —
converting *to* Anthropic could now mean the client spoke Responses **or**
chat-completions — and it breaks **silently**: a chat-completions body fed to
the Responses reader produces a plausible-looking Anthropic request rather than
an error.

So both take a `Translation` (from *and* to) rather than a `Wire`, and an
unsupported pair is an error rather than a fallthrough. This lands before any
conversion code, because afterwards the wrong dispatch is indistinguishable
from a translation bug.

---

## 3. Request: Anthropic → chat/completions

Mechanical, with one exception (§5).

| Anthropic | chat/completions |
| --- | --- |
| `system` (string or blocks) | leading `{role: "system"}` message |
| text block | `content` string, or a part in the array |
| image block | `{type: "image_url", image_url: {url}}` |
| `document` block (base64 PDF) | `{type: "file", file: {filename, file_data}}`, the only file type the part takes; any other document is dropped, recorded in `Translated.dropped` |
| `tool_use` block | `assistant.tool_calls[]`, arguments as a **JSON string** |
| `tool_result` block | a separate `{role: "tool", tool_call_id, content}` message |
| `thinking` block | `reasoning_content` — see §5, this is not optional |
| `tools` | `{type: "function", function: {name, description, parameters}}` |
| `output_config.effort`, `thinking.type` | `reasoning_effort` — see below |
| `output_config.format` | `response_format: {type: "json_schema", json_schema: {name, schema, strict: true}}` |
| `tool_choice` | `auto` / `required` / `{type:"function",function:{name}}` |
| `cache_control` | dropped, recorded in `Translated.dropped` |

**Effort and tool choice are carried, not dropped**, and that applies to all
three converters rather than this one. Claude Code sends
`{"thinking":{"type":"adaptive"},"output_config":{"effort":"xhigh"}}` on every
turn; Codex says the same thing as `reasoning.effort`. Dropping either is not
the conservative choice it looks like — the upstream answers at its own default,
which is a different request than the client made, and nothing records that it
happened. `tool_choice` is worse: dropping it turns a *forced* call into an
optional one. One internal ladder normalises the three vocabularies; they are
not congruent (OpenAI has no `max`, Anthropic has no `minimal` and says "none"
with `thinking: {type: "disabled"}`), so the conversions clamp explicitly.

`role: "tool"` content is text-only, so an image or a document inside a
`tool_result` has to be hoisted into a trailing user message or it is silently
lost. The Go router does this explicitly for images (`emit_openai.go:600`).
Claude Code's Read of a PDF returns the file as a `document` in the result.

---

## 4. Response: chat-completions SSE → Anthropic SSE

Where the real work is. Four gotchas, all from the Go router, which supports
these exact providers and whose comments name them:

1. **Reasoning arrives under two different keys.** `delta.reasoning_content`
   (DeepSeek, Qwen, GLM) or `delta.reasoning` (OpenRouter). Their note: *without
   handling it, "reasoning leaks into the visible text channel"*.

2. **Whitespace-only deltas must be buffered.** *"DeepSeek-v4 et al emit a bare
   `\n\n` between reasoning and tool_calls; opening a text block for it would
   render as an empty block."* Buffer, flush on real text, drop if nothing else
   arrives.

3. **Tool-call identity is fragmented.** Key by the chunk's `index`, never the
   id: *"several providers omit IDs on initial deltas and some reuse an ID for
   parallel calls."* First id seen wins and is client-visible; later ids alias
   it, so a late identifier can never invalidate one already emitted. Arguments
   accumulate as a string across deltas.

4. **`finish_reason` → `stop_reason`**: `stop` → `end_turn`, `length` →
   `max_tokens`, `tool_calls` → `tool_use`.

Usage maps `prompt_tokens` → `input_tokens`, `completion_tokens` →
`output_tokens`, `prompt_tokens_details.cached_tokens` →
`cache_read_input_tokens`.

**Deferred:** some models stream chain-of-thought as inline `<think>…</think>`
in `content` rather than as `reasoning_content` — the Go router names
`mimo-v2.5-pro`. That needs a stateful splitter which treats only a *leading*
tag as reasoning, so mid-prose mentions do not trip it. One model, so it waits,
and lands as a per-provider opt-in when it comes.

**Not building:** the Go router repairs double-escaped `\n` in file-edit tool
arguments, and keeps it **off by default** because the transform corrupts
legitimate source containing a literal `\n`. Worth knowing exists; not worth
inheriting.

---

## 5. `reasoning_content` must round-trip, or turn two fails

The two references disagree here. LiteLLM converts Anthropic thinking blocks
into `reasoning_content` on the assistant message
(`transformation.py:573`). The Go router drops them: its assistant emitter
switches on `text` and `tool_use` only (`emit_openai.go:506`), and the only
reasoning field it writes on a request is `chat_template_kwargs.enable_thinking
= false`, which *disables* thinking for GLM-5.1 on vLLM-backed hosts.

**The evidence says convert.** DeepSeek V4 in thinking mode requires
`reasoning_content` to be replayed in assistant history, and returns
`400 The "reasoning_content" in the thinking mode must be passed back to the
API` otherwise. The documented rule is that between two user messages, if the
model made a tool call, the intermediate assistant's `reasoning_content` must
participate in context concatenation on every later turn. The failure is
specifically **multi-turn with tool calls**, which is every coding session
rather than an edge case. It is reported independently against Codex, OpenCode,
spring-ai, qwen-code and hermes-agent, with the same root cause each time:
clients that strip unknown fields while rebuilding history.

This path is live for us — a captured Claude Code request shows `thinking true`.

So it is one round trip that must close, not two independent choices:

- response: `delta.reasoning_content` → Anthropic thinking block
- request: thinking blocks → `reasoning_content`

Doing only the first is the worst option on the table. We would hand Claude Code
thinking blocks, it would faithfully replay them, and we would strip them on the
way out — manufacturing exactly that 400. Either both halves or neither.

The `signature` on an Anthropic thinking block is not a problem here: the
upstream never sees it, and OpenCode does not validate signatures (a replayed
`"abc-123"` was accepted). What must survive is the thinking *text*.

This is the first concrete instance of v0-plan.md §10's "reasoning-state affinity"
seam where getting it wrong is a hard 400 rather than degraded quality.

---

## 6. What gets reused

`AnthropicEncoder` is already a *writer*: model, message id, block index, open
block, usage, `saw_tool_call`, started/finished. Only its `push()` is
Responses-specific. So this needs a **new reader, not a new writer** — a second
front-end feeding the same emission state machine. `AnthropicBlock` gains a
`Thinking` variant.

---

## 7. Pairwise adapters, still

[litellm-notes.md](litellm-notes.md) records the decision to diverge from
LiteLLM's Responses → chat-completions → Anthropic hub and take direct pairwise
adapters, accepting a per-pair cost to avoid a lossy middle hop.

That still holds, and it is now a standing rule rather than a threshold:
**adapters are written directly, not composed.** A fourth pair —
`(OpenaiResponses, OpenaiChatCompletions)` — was briefly built by running the
two neighbouring converters back to back, and that was reverted. The reasons are
worth keeping, because composing is the tempting option every time:

- **A middle hop loses what the middle cannot say.** Routing Responses through
  Anthropic to reach chat-completions drops anything Anthropic has no word for,
  even where both ends could carry it. The two OpenAI formats agree about more
  with each other than either does with Anthropic; going via Anthropic discards
  that agreement on purpose.
- **It makes a pair answerable to its neighbours.** A change to the
  Anthropic → chat-completions converter would silently alter Responses →
  chat-completions, in ways no test of either names.
- **The cost it saves is smaller than it looks.** The writer is the expensive
  half, and a writer is already shared: `ResponsesEncoder` now has two readers —
  one for Anthropic events, one for chat-completions chunks — sharing the item
  ids, sequence numbering and envelope. What a direct adapter actually adds is
  the reading, which is the part that has to be specific anyway.

So the shape to copy is "new reader, shared writer", not "new pipeline". That is
how `ChatEncoder` and `ResponsesEncoder` are both arranged, and it keeps every
pair's behaviour written down in one place.

Four pairs exist now:

| From | To | Reader | Writer |
| --- | --- | --- | --- |
| `openai_responses` | `anthropic_messages` | Responses items | Anthropic body |
| `anthropic_messages` | `openai_responses` | Anthropic SSE | `ResponsesEncoder` |
| `anthropic_messages` | `openai_chat_completions` | Anthropic SSE → `ChatEncoder` | Anthropic SSE |
| `openai_responses` | `openai_chat_completions` | chat chunks → `push_chat` | `ResponsesEncoder` |

A fifth wire (Gemini) is the point to re-open the question properly — twelve
directions is a different argument from six — but the answer for now is to write
each one.

---

## 8. Sequencing

1. ~~Direction-explicit refactor~~ (§2) — **done**.
2. ~~Request conversion~~ (§3), including `reasoning_content` (§5) — **done**,
   verified by converting a real 130KB captured Claude Code turn and having
   glm-5.3 accept it.
3. ~~The encoder~~ (§4) — **done** as `ChatEncoder`: reasoning under both
   spellings, whitespace buffering, the tool ledger, stop reasons and usage.
4. ~~Config~~ — **done**, `opencode-go-oai` carries the 14 ids.
5. A real Claude Code session on GLM — **not yet**.

End to end through the gateway, a glm-5.3 tool call returns well-formed
Anthropic SSE: `message_start`, a `tool_use` block whose `input_json_delta`
chunks accumulate `{"command": "ls -la"}`, `stop_reason: "tool_use"`, and usage
that prices correctly at `notional` basis. The provider omitted the tool id on
every delta after the first, which is the ledger's whole reason for existing.

Verification is unusually cheap: fourteen real models behind one key, and the
families split along the gotchas — GLM for `reasoning_content`, DeepSeek for
whitespace deltas, MiMo for the `<think>` case we are deferring.
