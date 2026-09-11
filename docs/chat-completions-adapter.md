# Anthropic ⇄ chat-completions: the third wire

Status: **built and dogfooded against the live provider** — 2026-09-11.
Steps 1-4 of §8 are done; the `<think>` splitter and a real Claude Code session
remain. Referenced from
[PLAN.md](../PLAN.md) §10. The motivating case is in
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
Codex dropped it in v0.153.4 (§2). And the translated path already refuses
non-streaming requests, so there is no buffered path to write.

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
| `tool_use` block | `assistant.tool_calls[]`, arguments as a **JSON string** |
| `tool_result` block | a separate `{role: "tool", tool_call_id, content}` message |
| `thinking` block | `reasoning_content` — see §5, this is not optional |
| `tools` | `{type: "function", function: {name, description, parameters}}` |
| `output_config.effort`, `thinking.type` | `reasoning_effort` — see below |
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

`role: "tool"` content is text-only, so an image inside a `tool_result` has to
be hoisted into a trailing user message or it is silently lost. The Go router
does this explicitly (`emit_openai.go:600`).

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

This is the first concrete instance of PLAN.md §10's "reasoning-state affinity"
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

That held at three wires: the adapter above was one new pair, not three.

**The fourth pair reached the threshold, and it was composed rather than
written.** opencode speaks Responses, and the eleven chat-completions-only
models were unreachable from it — `(OpenaiResponses, OpenaiChatCompletions)` had
no adapter, so those requests fell through to the wire's default provider and
reached an upstream that had never heard of them. Rather than hand-write a third
path between two OpenAI shapes, `responses_to_chat_completions` runs the two
existing converters back to back, and `ChatToResponses` does the same for the
stream: chat chunks become Anthropic events, which the Responses encoder already
knows how to write.

Both halves are separately tested, which is the argument for the arrangement.
The cost is the middle hop, and it is worth naming rather than hiding: anything
Anthropic cannot express is lost even though both ends could carry it. Effort
survives (`reasoning.effort` → `output_config.effort` → `reasoning_effort`), as
do tools and tool choice; reasoning *content* does not, because the
Anthropic → Responses encoder already drops thinking blocks. There is also a
serialise-and-reparse between the halves, which is real work on a streaming path
and buys not maintaining a fourth state machine.

So the rule that emerged: write an adapter when a pair reaches a format nothing
else does; compose when both halves already exist. A fifth wire (Gemini) is
still the point to re-open the decision properly rather than absorb it again.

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
