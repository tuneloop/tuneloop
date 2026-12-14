# Tier fallback — more than one option per tier

> **Design record, not kept current** (2026-12-11). R7–R11 were built on
> 2026-09-15 and 16 (af2ce43 to 438991a; `crates/core/src/health.rs`,
> migration 012). Since then routing went tierless
> ([tierless-routing.md](tierless-routing.md)), a health key's tenant is the
> organization (`HealthKey::new(&key.org_id, …)`) rather than
> `CacheScope::SELF_HOSTED`, and `first_servable` is `pick_among`. The code is
> authoritative.

Sources: [auto-routing.md](auto-routing.md) §8, §10, §13, [v0-plan.md](v0-plan.md)
§5 rule 6 and §10, `~/projects/newCo-X/docs/smart_router_launch_post_v2.md`.
It was written as the design, before any of it was built. It assumes
auto-routing.md's R5 (rules + EV) and R6 (turn shadow off) are done, and picks
up as R7.

> **Tiers are superseded** by [tierless-routing.md](tierless-routing.md)
> (2026-11-09). A tier's `options` became a rule's `models` or the `default`
> list, and the fallback within a list works as described here. §3.8 and §3.11
> note what changed.

## 1. What this is

A tier may list more than one option. When the first cannot serve — rate
limited, temporarily unavailable, unreachable, or refused before dispatch — a
later option in the same tier serves instead, the lineage follows it for the
rest of the turn, and every request records which option answered and why.

The configuration this repository shipped until R5 already declared the shape,
with a comment admitting the list was aspirational:

```yaml
# One model per tier for now; `options` is a list because choosing among
# them -- by price, by availability, by what is up -- is R5's problem.
tiers:
  - id: t1
    options: [{model: claude-haiku-4-5}]
```

Nothing reads past `.first()`. Two independent calls — `routing.rs:1137`
(`route_to`) and `routing.rs:1092` (`default_route`) — are the only places a
tier becomes a model, and both take the head of the list.

**In scope** — decision-time avoidance via a health memo, a single pre-first-byte
retry hop, the pin rewrite that makes a mid-turn failover stick, and recording
the attempts.

**Out of scope, deliberately** — within-tier cost optimisation and load
balancing (the config shape accommodates it; nothing here does it), failover
after the first byte (§3.4), and any timeout-driven trigger (§3.5).

## 2. Why

auto-routing.md §13: fourteen classifier failures, every one a Bedrock 503, all
inside a 33-minute window across three sessions, none before or since. Bursty
upstream unavailability rather than a background rate. On the request path each
one was a silent fall to `default_tier`. The same shape on the *serving* path is
worse — the developer's turn stops.

The headline use case is already written down in
[opencode-go-provider.md](opencode-go-provider.md):76-78 — a developer holding
both an Anthropic subscription and an OpenCode Go subscription, wanting
Anthropic traffic billed against the subscription and Go models available to
fall back to when it rate-limits.

## 3. Decisions taken, and what each one costs

| | |
|---|---|
| **Scope** | `tuneloop-auto` only. Named traffic never fails over, and its upstream errors pass through unchanged — `error.rs:3-6`. It is reshaped like any other request (since 2026-10-09): a remedy changes the body, not the model, so it is not a failover. |
| **What an option may be** | Anything the registry resolves. Same model on another provider, or a different model entirely. Not constrained at load. |
| **Mechanism** | Both halves: an in-gateway retry onto the next option, *and* a health memo so later requests skip a known-down option at decision time. |
| **Cooldown TTL** | A static configured value. Not derived from `anthropic-ratelimit-*`, which only one provider sends and which the §13 incident (Bedrock 503) does not carry at all. |
| **Mid-turn** | A continuation may fail over, and the pin is rewritten to the fallback so the rest of the tool loop follows it. |

### 3.1 This inverts §8's philosophy, so the recording has to carry the weight

auto-routing.md §8: *"A routing decision that fails silently is worse than one
that fails loudly, because the symptom is a bill rather than an error."* A
fallback is by construction a silent substitution. The mitigation is that it is
never silent in the data: a new `RouteReason` variant and the existing
`predicted_model` column both say the first option was not what served.

### 3.2 Failing over is expensive, and the cost is the one the router exists to avoid

A fallback changes `CacheScope` (`cache.rs`, keyed on tenant, provider_id,
upstream_model), so the prompt-cache prefix is rebuilt from scratch: measured at
39,233 tokens written against a warm 38.8k read. The pin, the warmth probe and
the whole EV comparison exist to prevent exactly this move. Failover does it
anyway, for a possibly-transient reason.

That is why the health memo matters more than the retry. The retry pays the
rebuild *and* a wasted round trip; the memo pays only the rebuild, and only
until the cooldown lapses.

### 3.3 Without the pin rewrite, the rebuild is paid per request, not per turn

`shadow.rs:179` writes a pin only when `turn.pins()` (`User | Subagent`). A
continuation takes the `inherits()` branch at `shadow.rs:219-247`, which
refreshes the TTL of the pin *as read* and keeps its model. So a continuation
that fails over succeeds, and the next continuation inherits the dead model,
fails over again, and rebuilds again.

The fix is small and local: in the `inherits()` branch, write
`Pin { model: in_flight.gateway_model(), ..existing }` rather than `existing`
unchanged. Spreading `existing` preserves `task_type`, which is right — no
classifier ran on a continuation.

This does not violate §4's invariant (*a request pins iff its routing decision
is stored under its own pin key*): a continuation's key **is** its own lineage's
key. The `pins()` exclusion exists for harness prompts that share *someone
else's* key, and those must stay excluded. `count_tokens` stays excluded too,
via `carries_a_decision` at `shadow.rs:303-307`.

### 3.4 Post-first-byte is a hard boundary

`forward.rs:107-123` splits the response into `Relay::Stream` (live `Incoming`,
committed) and `Relay::Failed` (fully drained `Bytes`, nothing written to the
client). Only the second is retryable, plus the `Err(ForwardError::Unreachable)`
arm. This matches v0-plan.md §5 rule 6 and costs almost nothing, because a 429 or
503 arrives before the first byte by definition.

Worth knowing: a mid-stream error is currently recorded as a **success** —
`capture.rs:767` sets `finished = true` on `Err`, so the row carries the
upstream's 200 and `error_kind: None`. Not this feature's bug, but it means
"failures after first byte" is a class we cannot currently count, so we cannot
argue from data about whether it is worth handling later.

### 3.5 There is no request deadline to hang a timeout-based failover on

`client.rs:15-18` is explicit: a short connect timeout, and *no* total request
timeout, because long agentic turns legitimately run for minutes. So a hung
upstream after connect hangs forever and no failover can fire.

Do not add one. Thinking turns are slow by design, `SO_KEEPALIVE` exists for
exactly this, and a TTFT-based trigger would fail over healthy Opus turns.

### 3.6 Not every failure should fail over

429, 529, 503 and connection errors, yes. A 400 fails identically on the
sibling, having paid a rebuild first. A 401/403 is a misconfiguration, and
silently routing around it is precisely what §8 forbids — the operator would see
a working gateway and a mysterious bill. The taxonomy belongs in one named
predicate so it can be tested and pointed at.

### 3.7 But some pre-dispatch failures *should* fail over — and today they vanish

`relay` has four early returns before any `capture.submit`: `uri_for`
(`app.rs:1133`), `credential_plan` (`app.rs:1138`), `sign_bedrock`
(`app.rs:1157`), and the non-streaming-translation 501 (`app.rs:1063-1068`).
This is auto-routing.md §13's "a refused routed request records nothing".

It is a prerequisite, not a nicety. `check_servable` (`routing.rs:728-747`)
proves every option *resolves* on both wires, but proves nothing about whether
its credential is present at request time. A fallback option that 403s on a
missing credential is exactly the case this feature is for, and right now it
produces neither a fallback nor a row.

### 3.8 A model in two tiers corrupts `rank_of`, and rank is what R5 is made of

> **Tierless (2026-11-09):** this no longer applies. Rank comes from a model's
> price, not from where it is listed, so a model may sit in any number of lists
> and `ModelInTwoTiers` is gone.

`tier_of` (`routing.rs:1114`) is first-tier-wins, `rank_of` (`routing.rs:1131`)
reads through it, and `check` (`routing.rs:656-717`) does not reject the
duplicate. Put `claude-sonnet-5` in both t2 and t3 as a fallback and the lineage
reads as t2, a t3 target reads as an escalation, escalation is never cost-gated,
and it snaps back — paying another rebuild.

Reject at load, which is the convention the `effort:` error
(`routing.rs:592-598`) already sets: refuse rather than accept and ignore. Same
for a duplicate model within one tier, which is a typo that silently shortens
the fallback list.

### 3.9 Every per-attempt artifact must be rebuilt, and one of them silently must be

The body rewrite (`app.rs:1049-1129`) is a pure function of
`(&client_body, resolved)` and is re-callable. But `sign_bedrock`
(`app.rs:1355-1436`) signs a SHA-256 of the exact body against the exact path,
and the path embeds the model — a reused signature 403s. `upstream_headers`
(`headers.rs:78-100`) attaches the credential in the shape the *wire* wants. And
`in_flight.response_wire` / `in_flight.custom_tools` (`app.rs:1069-1070`) are set
from the translation and must be **reset**, including back to `None` when the
fallback is same-wire and the first attempt was not.

### 3.10 An unconstrained option list can change quality, not just availability

auto-routing.md §10 punts reasoning-state affinity — *"a notion of a safe switch
point ... none exists"*. A cross-family switch drops thinking-block signatures
and OpenAI reasoning ciphertext through the conversion, silently.

This is accepted: the operator chooses the list. But it belongs in the config
comment, because a reliability measure that quietly degrades output is the kind
of thing nobody looks for.

### 3.11 A tier mixing credential modes moves money

> **Tierless (2026-11-09):** a list can still mix credential modes, and it
> fails over the same way. Subscription-first is now one rule: the cheapest
> subscription model priced at or above the pick, across every list. See
> [tierless-routing.md § Fallbacks](tierless-routing.md#fallbacks).

`t3: [claude-opus-5, bedrock-claude-opus-5]` fails over from the developer's
Anthropic subscription to the org's AWS bill on a rate limit — arguably the most
compelling use of the feature, and one that must be visible. `credential_mode`
is already a column (`app.rs:1140-1142`), so it is, as long as §3.7 is fixed and
refused attempts get rows.

### 3.12 Health is small and in-process — unlike the pin

A pin is per-lineage and must be shared across pods, hence Redis. Health is a
handful of model ids and a timestamp each. It can be an in-process snapshot,
keeping the inherit path free of a new Redis round trip — which auto-routing.md
§4 guards jealously. `replicas: 1` today, and the cache table already set the
precedent of going in-process first and Redis later.

This heading said *global* until R11, and the word was doing real work: the
entries were keyed on the model id alone, with neither the credential nor the
tenant this paragraph's own comparison — the pin — already carries. §10 is why
that was wrong and what the key is now. Small and in-process both survive it.

## 4. Approach

### 4.1 Decision time — pure, in `routing.rs`

`applied` at `routing.rs:1011` is already the function that asks "can this
target actually be served" and falls back when it cannot. Today it holds on the
incumbent or takes `default_tier` without re-checking that tier's own first
option. It becomes: walk this tier's options in order, take the first that
`Models::look_up` says is both resolvable and healthy, and only then fall
through to the existing hold/default behaviour.

`route_to` and `default_route` stop being `.first()` calls and share one

```rust
fn first_servable(&self, tier: &Tier, models: &dyn Models) -> Option<&TierOption>
```

`predicted` keeps its current meaning — the head of the list, what the rules
named (`routing.rs:570-579`) — so `predicted_model != route_model` continues to
mean "something overrode the rules", now disambiguated by `route_reason`.

This keeps the whole selection a pure function of (tier list, health snapshot)
and testable in `routing.rs`'s existing exhaustive style, with no gateway
plumbing in the test.

### 4.2 Dispatch time — the loop goes in `proxy`, not `relay`

The deciding reason is `count_tokens`. It calls `relay` **directly**
(`app.rs:168-239`) with `Basis::Inherited` and must never fail over: Claude Code
calls it constantly, it carries the full conversation, and `carries_a_decision`
already excludes it from pinning for the same reason. A loop inside `relay`
would hand it failover for free. A loop in `proxy` cannot.

`proxy` also already owns everything the retry needs — `protocol` (which `relay`
does not receive, and which neither `resolved.wire` nor `in_flight.wire` is a
substitute for), the registry, the routing config, the `Route` — and the
pre-dispatch re-resolve at `app.rs:638-667` is the template sitting right there.

### 4.3 One helper carries both halves

Lift `app.rs:1049-1166` — body rewrite, URI, credential plan, headers, Bedrock
signing, `Outbound` — into

```rust
fn outbound_for(
    resolved: &Resolved,
    client_body: &Bytes,
    inbound: &Inbound,          // method, uri, headers, client_credential_available
    in_flight: &mut InFlight,
) -> Result<Outbound, Refusal>
```

where `Refusal` carries the client `Response` *and* whether another option could
plausibly do better. One helper, two jobs: the per-attempt rebuild R9 needs
(re-signing Bedrock, re-deriving headers per wire, resetting
`response_wire`/`custom_tools`), and the single funnel that makes §3.7's four
early returns recordable instead of silent.

### 4.4 One hop, not a walk

The memo means a second failure is rare — the first request that hits it marks
the model down and everything after avoids it. A walk mostly buys latency on the
pathological case while making the capture story (how many rows? which attempt
is "the" request?) much harder.

### 4.5 The health memo

Small and in-process, and the pattern already exists: `auth.rs:34-36`'s `KeySet`
is an `Arc<RwLock<HashSet<String>>>` read on every request and swapped wholesale
by `replace_hashes`. The memo is the same shape — model id → "down until"
instant — behind a trait so a Redis implementation can replace it later exactly
as `PinTable` (`pin.rs:121-142`) did for the pin, and for the reason stated
there: every pod must answer alike, while tests and the replay harness run in
memory.

Read synchronously on the decision path and fed into `ModelFacts` so
`routing.rs` sees one notion of "cannot serve". But as its **own field**, not
folded into `unavailable`: `routing.rs:513-515` documents that one as *the
provider resolves and is missing the credential it asked for*, a permanent
config fact. Health is transient and has a different right answer — and telling
them apart is exactly what the new `RouteReason` has to report.

Written from the capture side of the failure arms, from the same predicate that
decides whether to retry.

### 4.6 Config

`constants.rs` is where every tunable lives with a `DEFAULT_` prefix and nothing
reads the environment — so the cooldown's default goes there beside
`DEFAULT_KEY_CACHE_TTL`, with an override under `routing:` and a serde default
so no existing config breaks.

Three mirrors had to move together: `router.config.yaml`, its copy in
`deploy/k8s/gateway.yaml`, and `scripts/routing-check.py`. **R5 removed the
first two**: configuration is published per organization now, and the harness
compiles its own. One mirror is left, and the drift tests that guarded the
other two are gone with them — see `docs/control-plane.md`'s R5 notes for what
that costs.

## 5. Milestones

Each independently shippable and observable, smallest first.

- **R7 — record what is refused.** Fix the four early returns in `relay` so a
  refused routed request produces a row. Pure prerequisite; no behaviour change
  for anything that currently succeeds. Makes the failure class this feature
  targets countable *before* it is acted on, which is how R0–R6 were sequenced.
- **R8 — decision-time avoidance.** The health memo, `first_servable`, the new
  `RouteReason`, the load-time duplicate rejection, the config field. No retry
  yet: the client's own backoff (Claude Code's, Codex's
  `stream_max_retries = 5`) provides the second attempt, and by then the model
  is marked down. Shippable and useful on its own.
- **R9 — in-gateway retry.** The pre-first-byte hop, the per-attempt rebuild
  helper, the capture attribution, the pin rewrite in `shadow.rs`'s `inherits()`
  branch. This is the half that removes the client's `retry-after` wait.
- **R10 — let the refusal set its own cooldown.** Added after R9 shipped; see
  §9. `AnthropicLimits::recovers_at_ms` and `health::cooldown_ms` turn the
  configured value into a floor rather than an answer, capped at a day.
  (2026-10-19: `record::recovers_at_ms` now reads Anthropic's generic
  `-unified-reset`, which covers model-scoped windows like `seven_day_opus`,
  and the ChatGPT backend's reset, which arrives as `error.resets_at` in a
  `usage_limit_reached` body or, failing that, as the spent window's
  `x-codex-*-reset-at`. Before that, a ChatGPT 429 got the flat configured
  cooldown.) Also
  puts the memo on `/healthz`, which `LocalHealth::down`'s doc had claimed since
  R8 without it being true.
- **R11 — key the memo on the credential, not just the model.** Added after R10
  shipped; see §10. An entry becomes *(tenant, credential, model)*, where the
  credential is the caller's key prefix when the request forwards their own
  `Authorization` and a shared slot when the gateway's own credential serves.
  The tenant is `SELF_HOSTED` at every callsite, carried for the reason
  `PinKey` carries it.

## 6. Files

| File | Change |
|---|---|
| `crates/core/src/routing.rs` | `first_servable`; `applied` walks the tier; `route_to`/`default_route` stop calling `.first()`; new `RouteReason` variant; `check` rejects a model in two tiers and a duplicate within one; health on `ModelFacts`; cooldown config field |
| `crates/gateway/src/app.rs` | `outbound_for` helper, replacing the early returns in `relay` (R7); the retry loop in `proxy` and the memo writes (R9); `caller_of`/`health_scope_for` and the `caller` on `RegistryModels` (R11) |
| `crates/gateway/src/shadow.rs` | `inherits()` branch writes the served model, not the pin as read (R9) |
| `crates/gateway/src/capture.rs` | failover timing; attribution for the failed attempt; `InFlight::health_scope` reading `credential_mode` (R11) |
| `crates/core/src/health.rs` (new) | the memo type and trait, shaped like `pin.rs`'s `PinTable`; `CredentialScope` and the `(tenant, credential, model)` `HealthKey` (R11) |
| `crates/core/src/constants.rs` | `DEFAULT_` cooldown, beside `DEFAULT_KEY_CACHE_TTL` |
| `scripts/routing-check.py` | the cooldown field and multi-option tiers. Was three files until R5, two of which no longer exist |
| `migrations/` | only if attribution needs a column; `011_predicted.sql` is still untracked, so the next number may shift |

## 7. Verification

- **Unit, in `routing.rs`** — the crate's existing style: a config with a
  two-option tier, a `Models` closure returning health, and a table walking
  every combination of (first healthy / first down / both down) × (incumbent
  present / absent). Plus the two new `check` rejections, red first.
- **End-to-end, via `scripts/routing-check.py`** — it already runs the gateway
  against a mock upstream on `127.0.0.1` (`routing-check.py:264+`), so the mock
  can be taught to answer 429 for one model. Assert: the client gets a 2xx, the
  row names the second option, `route_reason` says fallback, `predicted_model`
  names the first, and the *next* request skips the first option without a
  wasted round trip.
- **Latency identity** — `scripts/latency-check.py` asserts
  `dispatch_ms + upstream_ttft_ms == ttft_ms`. A retried request must not
  silently bury the failed attempt's round trip in `upstream_ttft_ms`; whatever
  attribution is chosen has to keep that assertion true, the way `classifier_ms`
  nests inside `dispatch_ms` rather than sitting beside it.
- **Build release first** — `cargo test` does not refresh the binaries the check
  scripts exec, and a stale one reads as a real regression.
- **Two callers, one model (R11)** — the test that had to fail first: two key
  prefixes against a tier whose first option forwards the caller's credential,
  a subscription 429 on one, and the other still routed to that first option.
  Paired with its opposite, so the fix cannot be "never share": a refusal on the
  gateway's own credential is still seen by every caller at decision time.

## 8. One thing worth measuring before R8

The shipped configuration flagged it, as the reason `quota_probe` was absent
from the rules: *"if rate-limit headers turn out to be per-model, routing the
probe changes what it measures."* The same unknown decides how much of this
feature works.

If Anthropic's rate limits are **account-wide**, then a tier holding
`claude-opus-5` and `claude-sonnet-5` fails over into the same 429, and the only
options that help are ones on a different account or provider — which the
unconstrained option list permits, but which an operator would have to know to
configure. If they are **per-model**, a same-provider sibling is enough.

`AnthropicLimits` (`record.rs:299-376`) already captures the headers as jsonb on
every row and nothing but `cli/src/main.rs:584` reads them. So this is a query
against data already on disk, not an experiment — and worth running before R8,
because it changes what a published routing ladder should say.

## 9. What R8's cooldown got wrong

`DEFAULT_HEALTH_COOLDOWN_MS` is sixty seconds, and §3.12 defended it partly like
this: *Anthropic's own `anthropic-ratelimit-*` reset lands within the same second
as the request, so a longer one would keep avoiding a model that recovered
immediately.*

That is true of `anthropic-ratelimit-tokens-reset`, the **API key** shape — a
continuously refilling token bucket. It is false for the other shape this
gateway sees. A **subscription** reports `-unified-5h-reset` and `-7d-reset`,
epochs hours or days out, and §8's own measurement had already established that
those windows are account-wide. The rationale reasoned about one shape and
applied its conclusion to both.

The cost is not catastrophic and is worth stating honestly: a sixty-second
cooldown against an exhausted five-hour window means roughly one request a
minute walks back into the 429, pays a failover hop, and lands on the sibling
anyway — about three hundred requests paying a doubled TTFT to rediscover a fact
that was in the first refusal's headers.

The headers were already parsed. `anthropic_limits_from` has read all of them
since R1, and `router show` prints them; nothing consulted them when *deciding*.
R10 is that wire, and it is deliberately narrow:

- **Subscription only.** The API-key reset is the case the flat sixty seconds
  already handles correctly, and declining it keeps an RFC-3339 parser out of a
  crate with no other use for one.
- **A floor, never a ceiling.** A stated reset may only lengthen the cooldown.
  A header claiming recovery in ten seconds would otherwise shorten an
  operator's deliberate number on the say-so of the party that just refused us.
- **Capped at a day.** The 7-day window is the only stated reset that can exceed
  it, and parking a model for a week on one misread header is the mistake worth
  refusing outright. A cooldown *configured* above the cap is honoured as
  written — the cap guards against a header we misread, not an operator who
  meant it.
- **`binding_window` is trusted rather than re-derived** from the two `*_status`
  fields. It is the upstream naming which window is about to bite; a value we do
  not recognise yields `None` and falls back to the configured cooldown.

Every failure carrying no such header — which is every Bedrock 503, the incident
this whole feature was built for — lands exactly where it did before.

## 10. What the memo's key got wrong

R8 keyed an entry on the gateway model id alone, and §3.12 called that global.
The word is right only if every entry is a fact about the *model*. It is not.

`allow_client_credential` exists, `credential_plan` forwards the caller's own
`Authorization` upstream when it is set, and §3.11 is built on that: several
developers bill separate Anthropic subscriptions through one gateway. A 429 on
that path is a fact about **one account**, and §9 already established that the
window behind it is account-wide. Marking the model down marked it down for
everyone.

`CacheScope` had already reached the opposite conclusion about the same traffic
— it is keyed on tenant precisely so one caller's prefix is not another's — and
the memo is the thing whose whole job is to keep §3.2's rebuild from being paid.
It was causing it instead: every other caller failed over, rebuilt 39,233
tokens, and did so because someone else was out of quota.

R10 widened the blast radius rather than opening it. Before it, a
misattributed cooldown expired in sixty seconds. After it, `cooldown_ms` reads
`recovers_at_ms` out of *the refusing caller's own* `-unified-5h-reset` — so one
developer's personal five-hour window parks the model for every caller, capped
only by R10's day. The more accurately the cooldown described that one account,
the more expensive sharing it became.

The key is now `(credential, model)`:

- **Shared is still the default, and still the point.** When the gateway's own
  credential serves, a 429 genuinely is everyone's and pooling it is the entire
  §3.2 saving. Scoping unconditionally on the key prefix would have thrown that
  away to fix the other half.
- **Per option, not per request.** §3.11's mixed tier wants *different* scopes
  down one tier: the subscription leg is the caller's, the Bedrock leg is the
  org's. The scope is computed per model as the tier is walked, not once for the
  request.
- **Both sides derive it, and must agree.** The write side reads
  `credential_mode` — what the dispatch actually did. The decision side runs
  before dispatch and cannot, so it asks `forwards`, the predicate
  `credential_plan`'s `ForwardClient` comes from: the provider's type, and
  whether the caller brought a credential that type is sent (since
  2026-10-19; before that, any `Authorization` at all). If those two ever disagree,
  a caller marks an entry they will never read.
- **`/healthz` reports `shared`, not who.** The endpoint is unauthenticated.
  That a model is down for a single account is the operator's business; *which
  developer is out of quota* is not something to hand to whoever reaches the
  port.
- **The tenant is in the key, and is one constant today.** `CacheScope`
  partitions on tenant and this table has to partition the same way, so the key
  is `(tenant, credential, model)` — `HealthKey::new`, taking the tenant the way
  `PinKey::new` does, with `CacheScope::SELF_HOSTED` at both callsites. Nothing
  in the running gateway can produce a second one: every production `CacheScope`
  and `PinKey` passes the same constant, and the key that authenticates a
  request carries no account.

  It is a parameter rather than an assumption because of what `Shared` is
  *claiming*. Not *no account is involved* — *the one account involved is the
  same for every caller*, which holds only while the gateway's own credential is
  per-provider config (`credential_plan` returns `Provider(&resolved.credential)`,
  with no caller and no tenant in the derivation). Let a tenant supply their own
  key in config rather than per-request and `Shared` stops meaning
  deployment-wide — the same bug one level up, on the arm that looks safest. The
  caller arm never needed this: a key prefix belongs to one key and cannot span
  tenants, so it is already the narrower identity.

  The tenant's test is written now rather than later, and deliberately asserts
  on two `Shared` entries, which is the exact pair that aliases if the tenant is
  ever dropped from the key. It should be passing on the day someone first
  passes a real tenant, not written by whoever notices it was missing.

A model down for everyone still looks exactly as it did — one entry, shared,
reported the same way. What changed is that a subscription refusal no longer
claims to be one.
