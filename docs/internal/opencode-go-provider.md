# OpenCode Go as a provider

> **Design record, not kept current** (2026-12-11). §1, §4 and §5 were
> built on 2026-09-11. The configuration below (untyped YAML, `api_key_env`,
> one plan as two providers) was replaced by the catalog's `opencode-go`
> provider type, with `opencode-go/<id>` model ids
> ([provider-types-and-catalog.md](provider-types-and-catalog.md) §3, #35).
> Provider credentials are now sealed in the control plane, and the cost
> question is settled by `cost_basis` (migration 005). The code is
> authoritative.

Status: **§1, §4 and §5 built** (2026-09-11); `count_tokens` and per-developer
credentials deferred with reasons below. Not yet dogfooded through a real
session, which is the one remaining step that needs live traffic. Referenced from [v0-plan.md](v0-plan.md)
§4. Findings below marked *verified* were checked against the live endpoint; the
probing was deliberately minimal, because Go's terms expect coding-agent traffic
and hand-rolled request loops are what they discourage. Validate the rest by
driving a real session through the gateway, as §1a already does for every other
path.

OpenCode Go is a $10/month subscription serving open coding models — DeepSeek,
GLM, Kimi, MiniMax, Qwen and others — from an endpoint that speaks Anthropic
Messages, OpenAI chat-completions and Responses at three paths under one host.

It is the first provider we configure that is neither metered API credit nor a
first-party subscription, and that is what makes it interesting: it forces the
per-provider price matrix, a cost basis for subscription turns, and per-principal
credentials, each of which v0-plan.md holds open as a seam.

---

## 1. The provider entry

This is the whole integration on the happy path:

```yaml
  - id: opencode-go
    wire: anthropic_messages
    base_url: https://opencode.ai/zen/go
    api_key_env: OPENCODE_GO_API_KEY
    models:
      - id: opencode-go-deepseek-v4.1-flash
        upstream_id: deepseek-v4.1-flash
```

Structurally it is the `zai` row in §4. Three properties of the existing design
carry it with no new code on the hot path:

- **`apply_credential` keys on wire, not vendor**, so `anthropic_messages` sends
  `x-api-key` — the only credential header OpenCode's `/v1/messages` accepts. Its
  chat-completions path wants a bearer token instead; the wire split lands on the
  correct one with no special case. *Verified: a bearer-only request returns
  `AuthError: Missing API key`.*
- **Header hygiene is default-forward.** OpenCode requires a stable session id
  and rejects requests without one, and their docs list Claude Code as a
  validated client whose native session header is recognised. Because §5
  forwards `user-agent`, `x-app` and `x-claude-code-*` untouched, that header
  arrives intact and this costs us nothing.
- **The real request shape round-trips.** *Verified:* a Claude Code turn with a
  `system` array carrying `cache_control`, a replayed `thinking` block,
  `tool_use`/`tool_result`, an `anthropic-beta` header, and streaming
  `input_json_delta` tool calls. Thinking-block signatures are **not** verified
  upstream, so replayed history is safe here — unlike the affinity problem in §10.

**No second entry for Codex.** `resolve()` tries native then translated, so an
`openai_responses` caller reaches these models through the Responses→Messages
adapter M2b already built. A second entry would not work in any case: `exact` is
one global map with documented first-writer-wins, so the same model id declared
under two providers binds to whichever appears first in the file.

### Requests the gateway originates

Everything above holds because we relay the client's headers. Anything the
gateway *sends itself* — a synthesized `count_tokens`, a model-list refresh, a
usage poll — carries no session header and no meaningful user agent, and
OpenCode's Cloudflare 403s HTTP-library user agents outright (*verified:
`Python-urllib` is blocked; `reqwest/0.12` passes today*). Their docs ask for a
client's own name rather than a library's. Any such call needs both set
deliberately.

---

## 2. Which credential reaches which upstream

The use case: a developer holding **both** an Anthropic subscription and an
OpenCode Go subscription, who wants Anthropic traffic billed against their Claude
subscription, and Go models available to fall back to when it rate-limits.

This already works. The setup is the one in `deploy/CONNECT.md` under "Claude
Code (Anthropic subscription)":

```bash
export ANTHROPIC_CUSTOM_HEADERS="x-tuneloop-key: <gateway-key>"
```

**Not `ANTHROPIC_AUTH_TOKEN=<gateway-key>`.** That variable *replaces* the
`Authorization` header, which is exactly where Claude Code carries its OAuth
token — so setting it means the subscription credential never leaves the client
and there is nothing to forward. `auth.rs` encodes precisely this: a gateway key
found in its own header sets `client_credential_available: true`, while a key
found in `Authorization` or `x-api-key` sets it false, "in which case there is
nothing of the caller's to forward". The `ANTHROPIC_AUTH_TOKEN` recipe in
CONNECT.md is the *Bedrock* one, where giving up the subscription is the point.

With the key in its own header both halves already behave: an Anthropic model
forwards the caller's OAuth via `allow_client_credential`, and an OpenCode model
substitutes the provider credential. Routing picks which; the credential path
needs no change.

### What the gateway sees, and what it keeps

This shape means the gateway receives a developer's Anthropic OAuth token on
**every** request, including the ones bound for a provider that will never use
it. Both halves of that are handled, and both are worth stating rather than
assuming — *verified in code*:

- **Refused when unconfigured.** The provider is marked `optional:`, so a
  gateway with no OpenCode key still boots and still serves every other
  provider. It stays *routable* rather than being dropped: a dropped provider
  would let `resolve()` fall through to the wire's default and send these
  requests to Anthropic on the org account. Instead `credential_plan` returns a
  403 naming the unset variable.
- **Not forwarded.** On an OpenCode-bound request the plan is
  `CredentialPlan::Provider` (`app.rs:560`), so the `forwarding` early-continue
  in `upstream_headers` does not fire and `authorization` falls through to
  `NEVER_FORWARD`. The token is dropped; `apply_credential` then inserts the
  OpenCode key. `x-tuneloop-key` and any client-sent `x-api-key` are on that same
  list, so neither the gateway key nor a client override ever reaches an
  upstream, and `apply_credential` uses `insert` rather than `append`, so exactly
  one credential goes out.
- **Not stored.** `authorization` is in `SENSITIVE_HEADERS` alongside
  `x-tuneloop-key`, `x-api-key` and the cookie headers, and `redact_headers` runs
  on both capture paths — inbound request headers (`capture.rs:162`) and upstream
  response headers (`app.rs:846`). Redaction preserves the auth scheme and the
  value's length and nothing else, which is what lets you tell an OAuth bearer
  from an API key while reading a record. A test asserts this against an
  `sk-ant-oat01-` token specifically.

What remains is a trust boundary rather than a leak: a forwarding proxy
necessarily holds the caller's credential in memory for the life of a request.
That is already true of the Anthropic path today, and a provider whose requests
*discard* that credential does not widen the exposure — but it does widen who is
being asked to accept it. Worth saying plainly before a second developer is
pointed at a shared gateway, because it is the same conversation as shape (3)
below, which asks them to hand over a second credential permanently.

### Pooling is the open problem

A single `api_key_env` on the provider means every developer's traffic burns one
subscription's 5-hour, weekly and monthly limits — and Go permits one subscriber
per workspace, so this is not a plan we can simply buy more of. Per-developer
credentials are required before this is offered beyond one person. Three shapes,
in preference order:

1. **One gateway per developer**, each with its own config. No new code, correct
   by construction, right for dogfooding now.
2. **Credential carried by the client**, in a dedicated header alongside
   `x-tuneloop-key`. Preserves the property that the database holds no
   recoverable secret — today it stores only key hashes, and `002_api_keys.sql`
   names that as what makes losing the database not a disclosure.
3. **Credential stored per gateway key**, looked up at routing time. The most
   convenient, and the only one that forfeits that property: it makes the gateway
   a custodian of other people's subscription keys.

(3) is where a hosted product lands, and it is the `CredentialProvider` seam in
§4 — a credential becomes a function of principal *and* provider rather than a
static env lookup. The security posture change is the decision here; the code is
the easy part.

Per-developer *attribution* already works either way: captures carry
`key_prefix`, so consumption per developer is a query rather than a new column.

---

## 3. `count_tokens` degrades, deliberately

OpenCode serves no `/v1/messages/count_tokens` — the path returns an HTML 404
page. Today's dispatch forwards verbatim for any non-Bedrock provider
(`app.rs:155`), so Claude Code receives HTML where it expects JSON.

**Letting this degrade for now.** What we do not know is where each agent calls
the endpoint and what it does when the call fails: whether context accounting
silently skews, compaction fires at the wrong point, or the turn fails outright.
That is worth answering from captured traffic before choosing a fix, because
every fix is otherwise a guess at a tokenizer — DeepSeek's is not Claude's, and a
wrong estimate causes bad compaction decisions rather than an honest error.

When it is answered, the seam is a **provider capability, not a transport
property**. The current check keys on `Transport`, which is the wrong axis:
Bedrock needed a different URL, OpenCode needs a synthesized answer, and both are
facts about the provider rather than about how we reach it.

---

## 4. Pricing — the [provider, model, price] matrix

`Wire::price_list()` returning one vendor name per wire is the stand-in that
breaks here: DeepSeek Flash at $0.14/$0.28 per Mtok would be priced at Claude
rates. v0-plan.md already names z.ai as the case that breaks it; OpenCode makes it
real.

**Built.** A provider now names its own list with `price_list:`, defaulting to
the wire's when unset so every provider configured before the field existed keeps
its behaviour. It is carried on `Resolved` rather than derived at the capture
site, and `data/models.json` gains an `opencode-go` list.

One mechanical detail worth knowing, because it differs from how this section was
first drafted: the lookup key is **`price_list` plus the *upstream* model id**,
not the configured id — `cost_of` is handed `model_upstream`. The separation we
wanted still falls out, because the price list differs per provider: the same
`deepseek-v4.1-flash` upstream id prices differently under `opencode-go` than it
would under an `openrouter` list. The configured-id convention
(`opencode-go-deepseek-v4.1-flash`) is still worth keeping — it is what makes
`GET /v1/models` and a capture readable — but it is not what prices a turn.

Wildcard-routed models stay unpriced: a pattern routes names the matrix has never
seen, and `CostAbsent::UnknownModel` is the honest answer. That is also why the
shipped config lists concrete OpenCode models and no glob.

### Which models are configured, and why it is not all of them

**One model, one format.** OpenCode serves each model over exactly one API
shape and returns a generic 500 on the others. That is the single fact this
section exists to record, and it was learned the hard way: `glm-5.3` answers on
`/v1/chat/completions` and 500s on both `/v1/messages` and `/v1/responses`;
`gpt-5.6-luna` answers on `/v1/responses` and 500s on `/v1/messages`. The
`AI SDK Package` column in their Endpoints table is therefore not decoration --
it says which wire the model actually speaks.

An earlier draft of this document got that wrong. DeepSeek is documented as an
`openai-compatible` model and *does* answer on `/v1/messages`, which looked like
evidence that the table was stale and the gateway translated internally for
everyone. It is not: cross-format access happens to work for a few models and
fails with a 500 for most. Only `grok-4.6` refuses honestly, with
`not supported for format anthropic` -- OpenCode gates that one explicitly, and
the rest simply fall over.

So the split is verified per model against the live endpoint rather than read
off the docs, and it lands as two providers:

| Wire | Count | Models |
| --- | --- | --- |
| `anthropic_messages` | 13 | DeepSeek x4, `kimi-k3`, MiniMax x3, Qwen x5 |
| `openai_responses` | 4 | `gpt-5.6-luna`, `grok-4.6`, Muse Spark x2 — through the M2b adapter |
| `openai_chat_completions` | 11 | GLM x4, `kimi-k2.7-code`, `kimi-k2.6`, MiMo x2, `hy3`, `hy4-preview`, `longcat-2.0` — through the adapter in [chat-completions-adapter.md](chat-completions-adapter.md) |

All 28 are reachable.

`grok-4.6` is the only model OpenCode gates by format explicitly, and it is
gated to `openai` alone: it refuses `anthropic` *and* `oa-compat` by name, which
is how it ended up misfiled under chat-completions until a real session said
otherwise.

**Passing the format check does not mean a model is served there**, and that
cost a wrong call. Muse Spark accepts a request on all three endpoints and 500s
on two of them, which read as "no wire reaches it" — so it was briefly dropped
as broken upstream. It is not broken: the docs' `AI SDK Package` column said
`@ai-sdk/openai` all along, and it answers on `/v1/responses`. The column is the
authority on where a model lives; a probe only tells you where it is *refused*.

The chat-completions eleven were unreachable until the adapter in
[chat-completions-adapter.md](chat-completions-adapter.md) existed, since
`Wire::OpenaiChatCompletions` was relayed but never converted. They are the
thing that motivated it.

Their prices stay in `data/models.json`. The rates are correct whether or not we
can currently route to them, and removing them would mean rediscovering them
when the adapter lands.

Note that the routing data itself is *not* in the repo: `ZenData.list` reads it
from SST secrets (`Resource.ZEN_MODELS1..30`), so the docs table is a
hand-maintained mirror and can lag. The live `GET /zen/go/v1/models` lists 37
ids -- the 28 documented plus nine undocumented, unpriced aliases that are also
not configured.

---

## 5. Subscription cost — notional, not absent

`003_cost.sql` states that "a subscription turn has no per-token price at all".
**Revising that.** A Go subscription's limits are denominated in dollars, and its
published per-model rates are what its credits burn against — so the equivalent
API price is a real and meaningful number for a subscription turn. The same holds
for subscription plans generally.

**Built.** A subscription turn records `cost_usd` at list price, and
`cost_basis` states what that number *is*: `billed` or `notional`.
`credential_mode` already records *whose* credential paid; how that credential
is billed is a separate fact and gets its own column rather than overloading
either.

A provider declares which it is with `billing: metered | subscription`
(defaulting to metered, so nothing configured earlier changed). `cost_of` takes
the flag and sets the basis; unlike `client_credential` it does **not**
short-circuit, because these tokens are ours to price. The basis is null exactly
when `cost_usd` is null — a basis on an absent cost would be a claim about a
number that is not there. Migration `005_cost_basis.sql` backfills existing
priced rows to `billed`, since every provider configured before the column
existed was metered.

### Caller-subscription turns are priced too

A turn paid for with the **caller's** own claude.ai subscription used to record
no cost at all, on the grounds that a dollar figure would be an invention. That
is now reversed as well, and for a reason that has nothing to do with OpenCode:
**routing savings are unmeasurable without it.** Comparing what ran against what
`auto` would have chosen (§9 M3) needs both priced on the same scale, and
subscription traffic is exactly the traffic we route.

The figure is not an invention — the model and token counts are known and the
list rate is published. What is true is that nobody was invoiced, which is what
`notional` records. `credential_mode` still says whose credential paid, so a
claude.ai plan stays distinguishable from our own flat-rate provider without a
third basis value.

`CostAbsent::ClientCredential` is therefore no longer produced. It is kept
because rows written before the change still carry it; those keep their null
cost, and pricing them is a recompute from the captured bodies rather than
something a migration can state. Until that runs, subscription history is
under-counted against traffic recorded after it.

One nuance worth recording: a claude.ai plan's limits are *utilization
percentages* (the `anthropic-ratelimit-unified-*` headers in §7), not dollars,
so its notional figure is a counterfactual API price rather than literal credit
burn. OpenCode Go's limits really are dollar-denominated. Both are "a price
nobody was invoiced", which is why one basis value covers them, but the two are
not quite the same claim.

Windowed consumption — "what did this burn in the last five hours" — then needs
no new columns. `received_at` is already indexed alongside `cost_usd`, so the
5h/weekly/monthly question is a query, grouped by `key_prefix` for per-developer
figures.

**Out of scope:** integrating OpenCode's own `/v1/usage` endpoint, which reports
rolling, weekly and monthly utilization. It is a second source of truth for a
number we can compute ourselves, and it costs a credential round-trip on a path
that has none today.

Note also that the response body carries `"cost":"0"` on subscription traffic,
which is literally true and analytically useless. It is not a substitute for the
matrix.

---

## 6. Model naming and the picker

Claude Code's `/model` picker keeps only ids containing `claude` or `anthropic`,
so `opencode-go-deepseek-v4.1-flash` will not appear in it. Setting the model
explicitly works — `resolve()` matches exact ids ahead of patterns — and that is
the accepted answer here.

Deliberately **not** borrowing the `bedrock-claude-*` trick of bending a name to
satisfy the picker. There the name was still a Claude model; calling a DeepSeek
model "claude" would corrupt captures, pricing and any comparison built on them.
The end state is `auto` (§9 M3), where the picker stops being how a model gets
chosen at all.

---

## 7. Sequencing

1. ~~Provider entry~~ — **done**; still wants one real Claude Code session to
   confirm end to end, which is the only step live traffic is needed for.
2. ~~Per-provider price matrix~~ — **done**: `price_list:` on a provider, an
   `opencode-go` list in `data/models.json`, threaded through `Resolved`.
3. ~~Cost-basis column and the subscription pricing revision~~ (§5 here) —
   **done**: `billing:` on a provider, `CostBasis` on `Cost`, `cost_basis` on
   `requests` via migration 005.
4. `count_tokens` capability — only after captured traffic says what breaking it
   actually costs.

Deferred with reasons above: OpenCode's usage API, per-principal credential
storage, a `count_tokens` estimator.

## 8. Open questions

- Where do Claude Code and Codex call `count_tokens`, and what degrades when it
  404s? Answer from captures before building anything.
- Does a subscription turn's cost basis belong in a new column or in a widened
  `credential_mode`? Written above as a new column; not settled.
- Which of the three credential shapes in §2 do we commit to, and when?
