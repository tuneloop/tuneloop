# Adding a model

Every capability in the catalog fails open: a field left out means "serves it"
(`capability.rs`, *Polarity*). A model that **refuses** something it was not
declared to refuse shows up fast, as a 400 in `scripts/live-smoke.py`. A model
that **accepts and silently drops** it shows up nowhere. Gemini's endpoint kept
only the last `system` message for as long as it was in the catalog. There was
no error, Claude Code's own system prompt never reached the model, and the
implicit cache hit about 30% of the time (2026-10-14). MiniMax on Bedrock drops
a mid-conversation `system` the same way.

So a new model goes through every item below. Each item ends in either a
declaration or "measured, nothing to declare", and the PR says which.

## 1. The entry

- **`providers.json`.** Add `id` (canonical across hosts) and `upstream_id` where
  the host names it differently. Add `wire` where it differs from the type's.
  A host that serves the model over more formats lists them in `other_wires`.
  An entry that sits at another address than `base_url` names it:
  `{"wire": "anthropic_messages", "base_url": "https://api.moonshot.ai/anthropic"}`.
  Probe each path unauthenticated first, since a 404 and a 401 tell them apart.
  Some hosts check the key before the path (DeepSeek 401s on a made-up path),
  so if every path 401s, probe again with a key. Some put the status in the
  body: z.ai's Responses endpoint answers a missing key, and a made-up path,
  with HTTP 200 and `"success": false`, so read the body too.
  The type's list covers every model, and a model served over fewer names its
  own (`[]` opts out). Each format is its own set of measurements: run §2 and §3
  over every one the model is served over.
  Set `context_1m` only when the model has a native 1M window upstream, since
  Claude Code sizes its local accounting from it.
- **Where a declaration goes.** Under `models` if the behaviour is the model's,
  on every host (Qwen's chat template refuses a mid-conversation `system`
  wherever it runs). On the type's entry if it is the host's (Gemini's
  endpoint, Bedrock's hosted search). Declare at the scope you measured.
  Before widening one model's result to a host or a family, measure a sibling.
- **`models.json`, the same day.** A test requires every catalog entry to
  resolve to a price. Read the rate off the provider's own page and say when in
  the file's comment. Note any long-context tier, peak pricing or promotional
  rate it cannot express.
- **Snapshots.** A catalog change reaches an org only when it republishes. A
  model added to fix live traffic is not live until then.

## 2. Each capability

Measure every field, including the ones you expect to be absent. Check two
things on each: whether the field is refused, and whether it is silently
dropped. `prompt_tokens` and a secret-word question are the two cheap witnesses
for a drop.

| Field | What it gates | How to measure |
|---|---|---|
| `max_input_tokens` | A conversation that will not fit has no remedy, so routing passes the model over. Absent is unbounded. | The provider's documented window. Declare it whenever it is under the ladder's largest. |
| `supports_adaptive_thinking` | `thinking: {type: "adaptive"}`. Declining it restates the reasoning request as `legacy_thinking` or `disable_thinking`. | Send it. A 400 means `false`. |
| `supports_effort` | `output_config.effort`. Declining it takes the same restatement as adaptive thinking. | Send it alone. |
| `reasoning_effort_levels` | Which rungs the model takes. A rung outside the list rounds up to the cheapest one over it (`clamp_effort`), or down to the dearest under it when none is over. `none` is not rounded, so a model that cannot stop thinking is passed over for it. The rung is written as the list names it, on Anthropic's `output_config.effort` and on an OpenAI wire's `reasoning.effort`, native or translated, and as Gemini's `thinkingLevel` (`HIGH`, …) on a body in Gemini's own format (`remedy_gemini`). | Send each rung: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. |
| `supports_native_structured_output` | `output_config.format`, which Claude Code's title calls use. Orthogonal to `effort`. No remedy: routing passes the model over. A translated request carries it as a strict `text.format` or `response_format`. | Send `format` alone, through the gateway on a translated wire. Haiku 4.5 takes it and refuses `effort`. A silent drop answers in prose with the same prompt tokens as without the schema: DeepSeek's Messages endpoint does this while its Responses endpoint follows `text.format`. |
| `supports_mid_conversation_system` | A `role: "system"` message after the conversation starts, which Claude Code and agent harnesses send every turn. Declining it triggers `system_as_user_turn`, which sends the message as a `<system-reminder>` user turn. | Refusal: Claude Code's shape (top-level `system`, a `system` message after the first `user`) 400s. Silent drop: compare `prompt_tokens` for `[sysA, user]`, `[sysB, user]`, `[sysA, sysB, user]` and `[sysA, user, sysB]`. They should add up; Gemini's last three were all equal. Or tell the model a secret word in a later `system` message and ask for it. Either failure means `false`. |
| `verifies_thinking_signatures` | Anthropic-format hosts only: whether a `thinking` block the host did not sign is refused. Absent strips such blocks. | Send a conversation with another model's thinking block. `false` only for a host measured to accept it (OpenCode Go, Fireworks, Meta, Moonshot, DeepSeek, z.ai). On such a host the strip would drop the model's own reasoning. |
| `supports_hosted_search` | A search the provider runs: Anthropic's `web_search_<date>` server tool, Responses' `web_search`, Gemini's `googleSearch` tool. Declining it drops the tool, on every wire (`remedy_gemini` on Gemini's). Absent, a translated request carries it across as the target wire's own search. | Send Claude Code's WebSearch request through the gateway, on every wire the model is reached over, translated ones included. Send it with Claude Code's `User-Agent` and `x-app`: Fireworks runs the search only for a caller that looks like Claude Code. A 400 naming the tool means `false`. A `web_search_tool_result_error` is the account, not the model. |
| `supports_web_search_max_uses` | The `max_uses` cap Claude Code puts on its search (8). Declining it takes the cap off and keeps the search. | The same request with and without `max_uses`. Meta refuses the cap and runs the search. |
| `supports_vision` | An image in the conversation: a Messages `image` block, in a turn or a `tool_result` (Claude Code's Read tool returns screenshots there), or a Responses `input_image`. No remedy: routing passes the model over. | Send a small image of one solid colour and ask what colour it is, or to say if there is no image, on every wire. A refusal is `false`, and so is a wrong colour or "no image": z.ai's GLM 5.3 takes the image without an error and answers as if blind. The host's model list may say (`input_modalities`). A text-only model is text-only on every host, so the declaration is shared. |
| `serves_traffic`, `decisions` | Decision-only models (the classifier's). | Only if the model has no chat endpoint, or answers a decision API. |

## 3. What the wire has to get right

These are not catalog fields, but each one bit a model added without checking.
`live-smoke.py` covers the first two. The third needs a direct look.

- **Usage arrives and is priced.** Every captured record has a non-zero
  `cost.usd`. Check that reasoning tokens are counted: Gemini reports thought
  tokens only inside `total_tokens`.
- **The second turn of a tool call works.** The first turn's call and its
  reasoning have to survive the round trip. That means thought signatures,
  `reasoning_content`, Responses reasoning items and interleaved items.
- **The cache works across turns, on Claude Code's shape.** Send three turns of
  a conversation shaped like Claude Code's: a large top-level system prompt, a
  mid-conversation `system` note that changes every turn, and a tool call.
  Each turn's cache read should be close to the previous turn's whole prompt.
  Two failures to tell apart:
  - Zeros on every turn mean the head of the prompt changes from turn to turn.
    Check what the host does with `system` messages before blaming its cache.
  - Hits only on a byte-identical resend mean the host caches but your turns
    do not share a prefix.

  Also note whether the host reports cache *writes*, since pricing and
  `cache_warmth` read them.

## 4. Recording it

- A declaration gets a test in `catalog.rs` that says what was measured, when,
  and with what probe. `gemini_declines_a_mid_conversation_system_on_every_model`
  and `qwen_declines_a_mid_conversation_system_on_every_host` are the pattern.
- A behaviour the adapter handles goes in the type's section of the provider
  docs (for example `providers-together-gemini-bedrock-azure.md` §5).
- The PR lists every field in §2 with its result, "nothing to declare"
  included, so a later reader can tell measured from forgotten.
