# Context windows — never route a session to a model that cannot hold it

> **Design record, not kept current** (2026-12-11). Built as written. A
> model's window is now declared in the provider catalog
> (`crates/core/data/providers.json`), not annotated in configuration. The
> code is authoritative.

Sources: [auto-routing.md](auto-routing.md) §2, §8, §10, [tier-fallback.md](tier-fallback.md)
§3, [litellm-notes.md](litellm-notes.md). The two reference gateways were
surveyed for this document at `~/projects/litellm` (@168a0055) and
`~/projects/router`; their file:line citations below come from that survey and
have not been re-verified line by line here. Every citation into *this* repo has.
§7's client-side table comes from a survey of the Claude Code docs
([model-config](https://code.claude.com/docs/en/model-config.md),
[settings-reference](https://code.claude.com/docs/en/settings-reference.md),
[env-vars](https://code.claude.com/docs/en/env-vars.md)) and carries per-row
confidence, because one row is not in the official docs at all.

Written as design only; **built as written**, alongside R7 and assuming R6
(classifier complexity) is done. The decisions §5 leaves open were taken as it
recommends: an undeclared window is unbounded (§5.1), and the configuration
annotates the one model that is not 1M. One thing is broader than described —
`divert`'s new check asks whether the pinned model can serve the request at all,
not only whether it fits, so it also catches the structured-output case §5 cites
as the precedent. §6's gateway-side 413 stays a follow-up.

## 1. What this is

Models in the routing lists do not have the same context window. Haiku 4.5 is 200K
and has no 1M variant; Sonnet 5, Opus 5 and Fable 5.1 run at 1M. Nothing in the
router asks whether the model it picked can hold the conversation it is about to
be sent, so a session past 200K routed to Haiku is a guaranteed upstream 400.

**In scope** — a per-turn size measurement, a filter that drops listed models too
small to hold it, escalation to the default list when the pinned model stops fitting, and
advertising both `tuneloop-auto` and `tuneloop-auto[1m]`.

**Out of scope, deliberately** — compaction, summarisation and any other
rewriting of the request body (§8), harvesting `/v1/messages/count_tokens` (§4),
and reactive recovery from an upstream context-length error (§8).

## 2. Why, and why it is not already biting

The gateway has never seen this fail, and the reason is a decision already taken
rather than luck. `registry.rs:226` advertises the routed id **without** a `[1m]`
suffix, whatever the listed models carry, and says why:

> a routed request's real window is whatever the tier it lands on has — which
> can change per turn. Under-claiming makes the client compact earlier than it
> needs to; over-claiming makes it overrun a window the model does not have, and
> only one of those is recoverable.

Claude Code sizes its context accounting from the model id alone, so it holds a
`tuneloop-auto` session to 200K and auto-compacts before the overflow can
happen. That is a real mitigation and it should be recognised as one.

It also costs the whole feature. A developer on `tuneloop-auto` can never use
Opus's 1M window, however much of the session is going to be served by Opus. The
suffix is withheld because we cannot currently keep the promise it makes. **This
document is how we come to be able to keep it.**

The second reason is narrower and applies today: not every client is Claude
Code. The OpenAI wire and OpenCode carry no equivalent convention, and
[opencode-go-provider.md](opencode-go-provider.md):§3 already records that
`count_tokens` degrades to an HTML 404 there — so those clients have no
window accounting of ours to trust and nothing stops them arriving oversized.

## 3. What the reference gateways do

Both solve it the same way, and the shape is worth copying: **filter the
candidate set before selection; do not correct the choice afterwards.**

| | LiteLLM | Weave Router (Go) |
|---|---|---|
| Window data | `model_prices_and_context_window.json`, `max_input_tokens` | static Go catalog, `ContextWindow` + per-binding override |
| Unknown model | `get_model_info` raises → swallowed → **treated as unbounded** | `DefaultContextWindow = 128_000` |
| Size estimate | tiktoken (`cl100k_base`) | request bytes ÷ 4 |
| Filter | `input_tokens > max_input_tokens` → drop deployment | `est + outputReserve > minWindow` → exclude |
| Output reserve | **none** | `max(8_000, requested max_tokens)` |
| Nothing fits | `ContextWindowExceededError` → `context_window_fallbacks` | compaction cascade, then HTTP 413 |
| Runtime 400 | ~10 substring-matched provider phrases → mapped → fallback | **not retryable; flushed to the client** |
| Default | **off** (`enable_pre_call_checks=False`) | always on |

LiteLLM marks deployments invalid in `Router._pre_call_checks` (`router.py:11870`)
and hands the survivors to the routing strategy; Weave builds an
`ExcludedModels` set (`service.go:926`) that the cluster scorer's argmax never
sees. In both, the size check sits upstream of the selection policy rather than
inside it. That is the property to preserve here: `pick` already declines
options that cannot serve, and this is one more reason to decline.

They are mirror images on everything else. LiteLLM has the real reactive path
and a weak proactive one — off by default, no output reserve, and it fails open
twice (a throwing token counter skips filtering for that call,
`router.py:11941`; an unmapped model is treated as unbounded, `router.py:11813`).
Weave is always-on and proactive with an 85%-trigger compaction cascade, and has
essentially no reactive path — a 400 "prompt is too long" matches no phrase list
and is flushed to the client.

**The lesson from having both side by side is that neither estimate is
trustworthy.** LiteLLM counts Claude 3+ with tiktoken — `elif model in
litellm.anthropic_models and "claude-3" not in model` (`utils.py:2197`) excludes
exactly the models we care about from the Anthropic tokenizer path, so a 200K
boundary is judged by an OpenAI BPE. Weave runs two different divisors (÷6 and
÷4, `features.go:53-76`) because each was tuned to fix an opposite production
incident: one over-counted base64 thought-signatures and falsely evicted Opus,
the other under-counted a 263K body to ~175K and let it 400 on a 256K model.

Weave also carries a live inconsistency worth not reproducing: compaction targets
`maxContextWindowForModel` while the filter checks `minContextWindowForModel`, so
compaction can leave a request the filter then excludes every candidate for.

## 4. Where the number comes from

We do not have to estimate, and that is the one place this design is ahead of
both references. Both re-derive size from the raw request body on every call and
never look at what the provider reported. Two authoritative signals are already
in hand here.

**Primary: the previous turn's reported usage.** `RoutingShadow::decide`
(`shadow.rs:99`) has the signature `decide(&self, captured: &Captured, usage:
&Usage)` — the provider-reported usage is already at the exact site where the
pin is written, and `record.rs:103` already parses all three components. Size is
`input_tokens + cache_read_input_tokens + cache_creation_input_tokens`. Exact,
provider-authoritative, no client cooperation, no new plumbing.

**Floor: `body.len() / 4`.** Free — `route_auto` already holds the `Bytes` — and
the only thing available on the first turn of a lineage, or where no usage has
been recorded yet. Weave's divisor, chosen for the same reason and with the same
known imprecision. It is a floor, not a substitute: take the **max** of whatever
is available, which is the conservative direction.

**Not used: `/v1/messages/count_tokens`.** This was considered and dropped. The
endpoint is exact and arrives pre-flight, and `app.rs:308` already proxies it —
but `carries_a_decision` (`shadow.rs:347`) deliberately excludes it from the
shadow path, because it carries the full conversation and every one would read
as a fresh developer ask. Harvesting it would need a *narrow* pin update
touching only the size field, since `pin.rs`'s last-write-wins correctness rests
on requests within a lineage being serial and `count_tokens` calls interleave
with real ones. Clobbering a decision with a `count_tokens` write would be a
real bug. Since the usage path needs none of that care and no client
cooperation, the endpoint keeps working exactly as it does now and we simply do
not read the answer.

**Reserve output out of the window.** The comparison is `size + reserve > window`,
with `reserve = max(default, requested max_tokens)`. LiteLLM's omission here is
a genuine bug — `input_tokens > max_input_tokens` (`router.py:11947`) subtracts
nothing — and Claude Code sends large `max_tokens`, so this is not a rounding
detail. Weave's `max(8_000, …)` is the shape to copy. This reserve is the safety
margin; no separate percentage buffer.

### Storage

The pin. `Pin` (`pin.rs:75`) is already per-lineage, TTL'd, already carries
classifier output, and already versioned — `VERSION` (`pin.rs:221`) went v1→v2
to add a field, with a documented rolling-deploy story where an unparseable
value is a miss and never a default. A size field is v3, and the precedent for
how to add one is written down.

## 5. Where the check goes

`capability.rs` is already "what a model declines to serve, and what a request is
asking for". A window is the same question with a number instead of a boolean:

- `Capabilities` gains a window (from config, per model).
- `Demands` gains a size and an output reserve.
- `Capabilities::unmet` (`capability.rs:186`) gains a variant for the overflow.
- `Capabilities::plan` (`capability.rs:239`) returns `None` for it — there is no
  remedy short of rewriting the conversation, which §8 puts out of scope. It
  behaves exactly like `Unmet::StructuredOutput`, the existing unremediable case.

That is the whole request-path change on the decide side: `pick`
(`routing.rs:1697`) already consults `serves`/`plan` and already declines
options, so an oversized turn stops being eligible for t1 without anything else
being taught about context.

### Polarity is a real decision here, not a default

`capability.rs`'s stated rule is that `None` means nothing was declared and is
permissive — only an explicit `Some(false)` removes a model. Applied to windows,
an undeclared model is unbounded, which is **precisely LiteLLM's fail-open bug**
(`router.py:11813`) that the same module doc already criticises them for.

Two defensible answers, and this needs a decision rather than a default:

1. **Follow the module's polarity.** Undeclared is unbounded; annotate `t1` with
   `max_input_tokens: 200000` and leave the 1M models silent. This matches the
   existing config idiom exactly — today only `claude-haiku-4-5` declares
   restrictions, for the same reason. Fails open on a new model.
2. **Follow Weave.** An undeclared window defaults to a conservative number.
   Fails safe, at the cost of a second polarity rule in a module whose entire
   design note is about having exactly one.

(1) is the recommendation, because a wrong `false` is unrecoverable in exactly
the direction §2 cares about and the file already reads this way — but it is
recorded here as a choice so the next reader knows it was made.

## 6. Continuations, and the ratchet

**Continuations are already not passthrough.** `route_auto` (`app.rs:1042`)
already does, on every routed request:

```rust
let parsed = serde_json::from_slice::<serde_json::Value>(body).ok();   // :1064
let demands = parsed.as_ref().map(Demands::of).unwrap_or_default();     // :1078
// ...
if turn.inherits() {
    let pin = read_pin(pins, in_flight).await;
    return (routing.resolve(basis, &models, &demands), demands);        // :1090
}
```

Full parse, demands extraction, pin read, and `resolve` — which runs the
capability filter and `divert`. The comment at `:1063` states the accepted cost:
*"one parse per routed request, not one per reader"*. What a continuation skips
is the **classifier call**, the blocking ~1.2s Haiku round trip, not the routing
logic. Adding a size to `Demands` is free: the parse already happened and
`body.len()` costs nothing.

So the cost model does not change. What changes is behaviour, and that is where
the work is.

### `divert` does not leave its list

`Routing::resolve` runs `divert` (`routing.rs:1754`) last and on every branch,
and the module doc says why: most of the table holds rather than chooses, so a
fallback wired only into list selection would leave every continuation to
discover the failure itself. That is exactly the property a window check needs —
and `divert` only re-picks **within** `route.list`.

The decide path gets escalation free: `route_to` (`routing.rs:1792`) → `pick`
returns `None` → `default_route(RouteReason::ListIncapable)` (`routing.rs:1606`),
which jumps straight to the `default` list. **That is the correct target and not a
compromise**, because window order is not price order: a Bedrock Sonnet is
200K unless flagged `context_1m`, so a hop to the next price up can land on
another 200K model. The safe default is also the 1M list.

The inherit path — every continuation — gets none of it. Teaching `divert` to
leave its list for the default is the one piece of genuinely new routing behaviour here.

### It must be a one-way ratchet

Context only grows within a lineage. Once a continuation has been moved up
because its pinned model stopped fitting, it must re-pin to the larger model and
stay there. Without that it oscillates at the boundary and rebuilds the prompt
cache every turn.

The move is not free: the cluster recorded a measured 39,233 tokens
written against a warm 38.8K read for a cache rebuild. It is unavoidable — the
pinned model genuinely cannot serve the turn — but it must be **loud**. The
`fell_back` machinery (`routing.rs:1837`) already exists for exactly this and
already sets `predicted_model` so a substitution is never silent.

Continuations re-pinning is close to new behaviour and is where the subtle bugs
should be expected.

### The terminus

`default_route` is documented as the terminus that must not recurse: a request
the default list also declines is sent anyway and allowed to fail upstream, on
the reasoning that being refused by the provider beats a gateway with no model
to name. Sound for capability refusals.

For an overflow it is the case where LiteLLM raises `ContextWindowExceededError`
and Weave returns 413 with *"Reduce the conversation (e.g. /compact or start a
new session)"*. A raw upstream 400 is less useful than either. Making this an
actionable gateway-side error is a small, separable follow-up, and is called out
here rather than folded in.

## 7. Two advertised ids

Both `tuneloop-auto` and `tuneloop-auto[1m]` are served.

**The suffix changes nothing about eligibility.** There is one filter and it runs
per turn against the measured size: any model whose window holds *this turn* is
eligible. A 40K session on `tuneloop-auto[1m]` has every listed model eligible,
Haiku included, and routes exactly as `tuneloop-auto` would. The suffix is not a
model restriction.

What it does is two things, neither of them a routing rule:

- **Tells the client what to believe.** Claude Code sizes its accounting from the
  id alone, so `[1m]` is what stops it compacting at 200K.
- **Makes a promise** — that we will not hand the session a model that cannot
  hold it. §5 is what lets us make it.

### The suffix never reaches us, and that is the important fact

**Claude Code strips `[1m]` before the id goes on the wire.** Both spellings
arrive at the gateway as `tuneloop-auto`, so the router cannot tell which one
the developer chose, and no design that behaves differently per id is possible.

That is not a problem. It is the same conclusion §7 opens with, arrived at
structurally rather than by choice: there is one filter, it runs per turn
against the measured size, and it is correct for both spellings *because* it
never learns which one it is serving. A design that tried to make the suffix a
model restriction could not have been implemented anyway.

`strip_1m_suffix` (`registry.rs:349`) already exists and is applied in `resolve`,
noting that Claude Code documents stripping the suffix itself but a client
sending it anyway must land on the same provider as the bare id. `Routing::routes`
(`routing.rs:1163`) is exact equality — `requested == self.model_id` — and is
consulted *before* the registry, so a literal `tuneloop-auto[1m]` would miss
`routes`, fall through to `resolve`, strip to `tuneloop-auto`, match no provider,
and 404. Teaching `routes` to strip is therefore **defensive rather than required**
— it matters for a client that does not strip, not for Claude Code — and it
matches the reasoning already written at `registry.rs:349`.

`registry.routed` (`registry.rs:107`) is an `Option<String>`; carrying both
entries is what advertises both. Note this buys less than it appears to (below).

Two consequences to expect rather than fix:

- `tuneloop-auto[1m]` contains neither `claude` nor `anthropic`, so Claude
  Code's `/model` picker will not surface it — the same as `tuneloop-auto`
  today. `--model` and settings still work.
- Under `[1m]`, sessions are *expected* to run past 200K, so a lineage on a
  cheap 200K model crossing out of it becomes the **common path rather than the edge
  case**. The §6 ratchet has to be solid before `[1m]` is safe to advertise;
  the two are not independently shippable in that order.

### What *does* reach us from a `[1m]` session, and what it cost

The id is stripped, but the session is not silent. Claude Code also attaches

    anthropic-beta: context-1m-2025-08-07

to **every request in a `[1m]` session**, whatever the turn actually weighs — the
suffix is decided once when the session opens and the header follows from it, not
from the conversation. The two facts are unrelated, which is the whole trap: a
trivial first turn carries it too.

That is not a second channel for the routing decision. Anything derived from it
would be exactly the per-id behaviour the subsection above rules out, arrived at
by a different route, and it would be wrong for the same reason — §7 opens by
saying the suffix is not a model restriction, and a beta that pinned every `[1m]`
session to a 1M-capable model would make it one, permanently, for a 12K turn.

It reached us as a 400. On 2026-09-21 a `tuneloop-auto[1m]` session opened with
"What's this repo about?", classified `coding:explore` / `trivial`, routed to t1
as it should have, and came back:

    400 The long context beta is not yet available for this subscription.

The wording names the subscription and means the **model**. The same refusal
arrived on a plain API key, and never on Sonnet or Opus through either credential
path — of roughly 17,000 captured requests carrying this beta, the only ones ever
refused for it were Haiku. §4's rule applies to error text as much as to token
counts: measure the scope before believing it.

**The fix is a removal, not a veto.** A model whose `max_input_tokens` is under
1M cannot honour the beta, so the gateway takes that one entry out of
`anthropic-beta` on the way to it and leaves the rest of the list intact
(`headers.rs::drop_long_context_beta`). Derived from the window rather than
declared beside it — `Capabilities::declines_long_context` — because a second
field saying "and also not 1M" could disagree with the number next to it, and the
disagreement would be invisible until the next 400.

The two halves compose, and neither is redundant:

| Turn size | What happens |
|---|---|
| Fits t1's window | Served on t1, beta removed. The case above. |
| Past t1's window | `Unmet::ContextWindow`, no remedy, escalated by §5 before any header is touched. |

So there is no path that strips its way into an oversized prompt — §5 has already
removed the model from the running by then.

Scoped to the Anthropic wire. Bedrock reads betas from the **body** as
`anthropic_beta`, rebuilt by `bedrock::betas_for` from a strict allowlist that
has never contained this one, so that path was never exposed. Worth stating
precisely, because the capture record makes it look otherwise: `record.betas` is
read from the *client's* headers, so Bedrock rows show the beta having been
**asked for**, not forwarded. The four Bedrock→Haiku 400s that carry it in the
record decode to `role 'system' is not supported`, `adaptive thinking is not
supported`, a `tool_addition` block and `output_config.effort` — §2's other
refusals, not this one.

### Client-side mechanisms

Surveyed against the Claude Code docs. Confidence is marked, because two of
these are load-bearing for what we tell developers and one of them is not
officially documented at all.

| Mechanism | What it does | Confidence |
|---|---|---|
| `[1m]` suffix | Assumes 1M for an unrecognised id. Stripped before dispatch. Any casing. Disabled by `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` | documented |
| `CLAUDE_CODE_MAX_CONTEXT_TOKENS` | Declares the real window as an integer. Global, not per-model | documented |
| `modelOverrides` | Maps a known Anthropic id to a provider id. Also silences the unrecognised-model diagnostic. **Does not set a window** | documented |
| `modelPicker` rows | Controls picker display and order | documented |
| `behavesAs` on a picker row | Allegedly silences the warning; allegedly does *not* set a window | **not in official docs** — community reports only |
| `CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1` | Reverts to compacting only after the API rejects the conversation | documented, absent from the changelog |

Three findings that matter more than the table:

**Nothing here is server-controllable.** `GET /v1/models` is read for the `id`
only; a `context_window` or `max_input_tokens` field in our response is ignored.
The id string is the entire channel, which is why the `[1m]` convention exists at
all. Advertising `tuneloop-auto[1m]` therefore does very little on its own — the
picker filters it out, and a developer who is going to use it is typing it or
putting it in settings either way.

**`CLAUDE_CODE_MAX_CONTEXT_TOKENS` and `[1m]` do not compose.** With `[1m]` in
the id the env var is reportedly ignored unless `CLAUDE_CODE_DISABLE_1M_CONTEXT=1`
is *also* set. A developer wanting a window that is neither 200K nor 1M — which
is every developer, once the honest answer is "whatever model holds you" — has to
set two variables and drop the suffix. Worth knowing before we recommend either.

**`DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1` is actively dangerous here.** The
docs warn that its reactive recovery does not fire when a gateway rewrites the
upstream error into wording Claude Code does not recognise — and we shape
upstream errors (`gateway/src/error.rs`). A developer setting this against our
gateway would get a hard failure instead of a compaction. This one should carry a
warning wherever we document setup.

The client-side options otherwise fail in the safe direction: a developer who
configures nothing gets 200K and compacts early, which §2 already argues is the
recoverable mistake. The suffix declares 1M for everyone on that id. That
asymmetry is the argument for keeping the router-side guarantee (§5) as the real
mechanism and treating everything in this subsection as documentation for
developers rather than as part of the design.

None of it helps non-Claude-Code clients.

## 8. Out of scope, and why

**Compaction and truncation.** Weave rewrites the conversation — clear stale
tool results, then an LLM summarisation into a 9-section structured summary,
then a progressive trim (`compaction.go`). LiteLLM ships `trim_messages` but
never calls it automatically. Rewriting a developer's conversation is a much
larger decision than routing it, it interacts with the prompt cache on every
turn, and the client already does it. Routing to a model that fits is the
cheaper correct answer and does not foreclose this later.

**Reactive recovery from an upstream context error.** Both references show the
cost of relying on it: LiteLLM's mapping is ~10 hardcoded substrings matched
against provider prose (`exception_mapping_utils.py:84-104`), fragile to any
wording change; Weave does not do it at all. With the size taken from
provider-reported usage rather than an estimate, the proactive path should be
accurate enough that this is dead code. Revisit if it turns out not to be — and
note `tier-fallback.md`'s health memo already covers the retryable classes, of
which this is not one.

## 9. Testing

The unit surface is ordinary: `capability.rs` gains the overflow case alongside
its existing ones, `routing.rs`'s branch table gains the escalation rows.

The part that needs real traffic is §6 — a lineage that crosses a window
boundary mid-session. **Whether the production corpus contains one is not yet
known** and should be checked before this is built, because it decides whether
the ratchet can be replayed against real sessions or only constructed
synthetically. The query is against Postgres directly, not through the gateway
pod.

Two properties worth asserting explicitly, both of which are the failure modes
the references actually shipped:

1. A lineage that crosses the boundary moves **once** and stays moved — no
   oscillation, no per-turn cache rebuild.
2. A turn that fits is routed identically whether or not the id carried a
   `[1m]` suffix. Claude Code strips it, so this holds for free on that client —
   the test is for the defensive strip in `routes` (§7) and for any client that
   does not strip, and it is the cheapest way to stop the suffix quietly
   becoming a model restriction it cannot be.
