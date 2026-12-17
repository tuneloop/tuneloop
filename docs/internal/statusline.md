# Statusline — telling the developer what actually served

> **Design record, not kept current** (2026-12-11). S1–S4 are built (§5).
> Antigravity's statusline, `deploy/agy-statusline.sh` (#292, CONNECT.md), is
> not covered here. The code is authoritative.

Sources: [auto-routing.md](auto-routing.md) §3, §4, §7, §8, §13,
[tier-fallback.md](tier-fallback.md) §3.1, §3.11, [the client setup docs](../user/integrations/overview.md),
Claude Code's `statusLine` setting, and `~/projects/router` — an OSS router whose
statusline is the closest prior art and answers a narrower question than this one.
**S1, S2 and S3 are built** — see §5 for what each one landed and where the
implementation departed from the design below. The design text is left as it
was written, so the reasoning can still be read against the result. It depends
on auto-routing's R0–R5, which are done, and on nothing in tier-fallback.
**S4 — `predicted_complexity` joined the line** once auto-routing R6 gave the
pin a second label; see the note at the end of §5.

> **Tierless (2026-11-09):** `/v1/route` returns `rank: {position, of}` in
> place of `tier: {id, rank, of}`, which is now always `null`. Both statuslines
> print the rank as `position + 1` over `of`, so `3/3` is the dearest of three
> prices. See [tierless-routing.md](tierless-routing.md) and §3.3's note.

## 1. What this is

A Claude Code statusline that names the model auto-routing chose, the task type
it was classified as, and the tier that pair sits in:

```
◆ auto → bedrock-claude-opus-5 · t3 · coding:plan/substantial
```

with the tier coloured by rank, so relative spend is legible without reading it.

The data already exists. `Pin { model, task_type }` (`pin.rs:75-85`) is exactly
the pair, stored per lineage, written on every routed request. What is missing is
any way for the machine running Claude Code to reach it. So this feature is a
read path, not a new fact: one authenticated `GET` on the gateway, and a shell
script that renders what it returns.

**In scope** — the endpoint, the script, the degradation ladder when the gateway
does not answer, install instructions in `CONNECT.md`, and a response header on
the proxy path for every client that is not Claude Code.

**Out of scope, deliberately** — cost and savings figures (§3.9), subagent lines
(§3.10), anything that writes into the transcript (§3.8), and any mechanism that
requires a teammate to run a process other than `claude` itself.

## 2. Why

`/model` does not list `tuneloop-auto` — auto-routing §7 leaves it out of the
picker on purpose. A developer who sets it gets a session where the one thing the
harness displays about the model, `model.display_name`, says `tuneloop-auto`
forever, no matter what served. The router's whole premise is that the choice
varies per turn, and the choice is the only part the developer cannot see.

auto-routing §13 records that *every auto request so far has served Opus*. That
is a true and useful finding, and it was made by querying Postgres days later. A
developer on auto had no way to notice it while it was happening. A router whose
misbehaviour is only visible to whoever runs the query is one that gets trusted
for the wrong reasons.

There is a second symptom of the same blindness, already on disk. Claude Code's
`cost-state.modelUsage` in the session transcript is keyed on `tuneloop-auto`
with `hasUnknownModelCost` set — so the harness attributes an entire session's
tokens to a model id it has no price for, and the `cost.total_cost_usd` it hands
the statusline is computed from that. §3.9 explains why this feature does not try
to correct the number, but it is the reason the statusline must not display it
either.

And the timing argument. tier-fallback §3.1 concedes that a fallback is *"by
construction a silent substitution"*, offering as mitigation that it is *"never
silent in the data"*. §3.11 makes the stakes concrete: a tier holding both
`claude-opus-5` and `bedrock-claude-opus-5` moves spend from the developer's own
subscription to the org's AWS bill — *"and one that must be visible"*. Under R9
the pin is rewritten mid-turn to the fallback. A statusline reading the pin is
the surface on which that becomes visible **to the person it is happening to**,
rather than to whoever later runs the query. Built before R7, it is ready when
R9 lands.

## 3. Decisions taken, and what each one costs

| | |
|---|---|
| **Source of truth** | The pin, via a new authenticated `GET /v1/route`. Not the transcript (§3.2), not a response header (§3.7). |
| **What is shown** | Model, task type, tier. No dollar figures, in v1 or later, until R5's EV replay has run (§3.9). |
| **Scope** | Main-thread lineage by default (`agent_id` unset or blank), with an optional `agent_id` now wired for subagents — see the update at the end of §3.10. |
| **Tier** | Derived at read time from `routing.tier_of`, never stored — preserving `pin.rs`'s reason for leaving it out (§3.3). |
| **Auth** | `ANTHROPIC_CUSTOM_HEADERS`, replayed verbatim into `curl`. No new environment variable, and no key ever extracted into one (§3.6). |
| **Failure mode** | Degrade to a shorter honest line. Never blank, never a stale model presented as current (§3.5). |

### 3.1 The pin already is the answer, so the read side adds no state

`AppState` (`app.rs:36-62`) already carries `pins: Arc<dyn PinTable>` and
`routing: Option<Arc<Routing>>` into every handler. The key is fully determined
by the caller's own `session_id`: `PinKey::new` (`pin.rs:96-111`) takes a tenant
and a lineage, the tenant is the hardcoded constant `CacheScope::SELF_HOSTED`
(`cache.rs:247`) at every call site, and `Lineage::key_part` (`lineage.rs:160-172`)
renders a `None` `agent_id` as the literal `1:-`. So a Claude Code main thread is

```
pin:11:self-hosted:8:sess-abc:1:-
```

and the handler is `PinKey::new` plus one `read`. No scan, no new table, no
migration — which matters, because `PinTable` (`pin.rs:120-142`) deliberately
offers only `read` and `write`, and §3.10 argues it should stay that way.

This also rules out the obvious shortcut of reading Redis directly from the
laptop. Redis and Postgres are both headless ClusterIP services with no ingress;
the spool is an `emptyDir` inside the gateway pod. There is no path from a
developer's machine to the routing state except HTTP to the gateway. `router
tail` and `router show` read a *local* `./spool` and would see nothing at all.
And `Pin`'s `encode`/`decode` are `pub(crate)`, so even a reachable Redis would
mean reimplementing the parse against a format whose docstring
(`pin.rs:168-173`) exists because **`task_type` contains a colon**.

### 3.2 The transcript can name a model but can never name the task type

The prior art goes the other way, and it is worth being precise about why. The
OSS router's `install/cc-statusline.sh` reads only `.transcript_path` from stdin
and takes `message.model` off the newest assistant entry — its header comment is
*"no sidecar, no DB, no auth."* That works for them because they rewrite the model
id before forwarding, so the upstream echoes their choice back.

Tempting, and genuinely zero-infrastructure. It fails here for two reasons.

The model string is **ambiguous by path**. auto-routing §11 R2 finding #4: a
translated response names the gateway id, a passthrough response echoes the
upstream's. Empirically, one session's transcript reads `claude-opus-5` and
another's `claude-haiku-4-5-20251001`. So the transcript cannot distinguish
`claude-opus-5` from `bedrock-claude-opus-5` — which is exactly the distinction
tier-fallback §3.11 says moves money.

And `task_type` is **not on the wire at all**. It is a label the classifier
produced on the request path and stored in the pin; nothing in the response
carries it. Half of what was asked for is simply not recoverable from the
transcript, at any effort.

Worth noting what the prior art confirms rather than contradicts: that router
*has* a `session_pins` table carrying `Model, Provider, Reason, PolicyGroup`, and
no HTTP endpoint exposes it. Their statusline cannot see their own router's
reasoning either. Building the endpoint is the difference between the two
designs, not an accident of ours.

### 3.3 The tier is derived at read time, which is the only way to keep §3's promise

> **Tierless (2026-11-09):** the rank is still derived at read time, now from
> the snapshot's frozen `rank_prices`. It is the pinned model's position among
> the distinct prices its config names. A model no list names has no rank, and
> the line shows none. See [tierless-routing.md](tierless-routing.md).

`pin.rs`'s module doc says the tier is deliberately not stored. The reason holds
here: a tier is a config fact, and a pin outliving a config edit would name a
tier that no longer means what it did. `Routing::tier_of` (`routing.rs:1183-1187`)
and `rank` (`routing.rs:1195-1197`) answer it fresh from the tier list the
gateway is currently running.

Two consequences the renderer has to respect. `tier_of` returns `None` for a
model in no tier — which is the honest answer, not an error, and must render as a
line with no tier rather than an invented one. And rank is *config order, not
price* (`routing.rs:1189-1194`, explicitly so that a vendor's price change cannot
silently reorder a ladder nobody edited). So the colour must be computed from
rank against `tiers.len()` — first is green, last is red, the rest yellow — never
from hardcoded `t1`/`t2`/`t3` strings, or a gateway configured with four tiers
would paint its most expensive one as cheap.

### 3.4 The pin answers "what the next call inherits", not "what just served"

auto-routing §4 splits the halves: the request path reads the pin, the capture
task writes it, *after* a dispatch that succeeded. So there is a window after
each response in which the endpoint returns the previous decision. Claude Code's
"new assistant message" trigger fires inside that window.

This is a lag of one turn in the worst case, and it is tolerable — but only
because the line is a *state* display, not a receipt. It must never be captioned
as "what just served". "auto →" reads as the standing decision, which is what it
is.

The floor cuts the other way. `MIN_PIN_TTL_MS` is five minutes (`pin.rs:166`) and
`pin_ttl_ms` (`pin.rs:155-162`) extends it only to the longest prefix lifetime
the request left behind. A developer who reads for twenty minutes and comes back
finds the pin expired, and the endpoint correctly returns a miss. A miss is not a
failure and must not render as one — the next request will decide afresh, which
is precisely what the pin expiring *means*. `— no decision held` is honest;
showing the last model we happened to remember is not.

### 3.5 The foreground path cannot afford a round trip

The `statusLine` contract is unforgiving in a specific way: 300ms debounce, a new
trigger **cancels the script already running**, and a non-zero exit or empty
stdout yields a **blank** statusline. A script that blocks on a call to
the gateway will, on a slow link, be killed mid-flight by the next
keystroke-driven trigger and render nothing.

So the structure the prior art arrived at is the right one, and is worth copying
exactly: the foreground path reads a cache file and prints, unconditionally and
in single-digit milliseconds; a *detached background* fork refreshes that file.
Serve stale, refresh behind. Cache keyed on `session_id`, which is the key Claude
Code's own documented caching example uses.

Three things to copy with modifications, and one not to copy at all. Copy the
stamp-file freshness check and the `mkdir` mutex that keeps concurrent triggers
from stampeding the refresh. Do *not* copy the absence of a timeout — the prior
art's dominant cost is three full transcript passes per tick with no memoization
and no `timeout`, against a file that grows all session; every one of our
external calls gets `curl --max-time`. Do not copy the hard `jq` dependency
without a check, since a missing `jq` there means a permanently blank line. And
do not copy the self-update path, where the script `curl`s itself from GitHub and
`mv`s over `$0`: that is a supply-chain surface on every developer's machine, and
we are shipping a file from a repo we control.

### 3.6 The credential is already in the environment, in the form the request needs

The statusline command inherits the environment of the `claude` process, so both
halves are in hand. `ANTHROPIC_BASE_URL` already points at the gateway — if it did
not, there would be nothing to display. And `ANTHROPIC_CUSTOM_HEADERS` is how
`CONNECT.md:13` has every Claude Code user present the gateway key:

```bash
export ANTHROPIC_CUSTOM_HEADERS="x-tuneloop-key: <your-gateway-key>"
```

The script **replays that string as headers rather than parsing a key out of
it**. Split on commas, pass each field to `curl` as a `-H`. `CONNECT.md:25`'s
two-header form falls out for free — `x-tuneloop-repo` rides along and the
gateway ignores it on this route — and so does any header a developer has added
for their own reasons.

This is not only less code. The script never extracts, assigns, or interpolates
the key value, so there is no variable holding a credential to leak into a trace,
a log line, or a `set -x`. It moves an opaque header list from one environment
variable to one process argument. Introducing a second variable to hold the same
secret in a second form would be strictly worse on every count, and would make
the statusline the one thing in `CONNECT.md` needing setup beyond the block
already there.

The single fallback is `$ANTHROPIC_AUTH_TOKEN` as `Authorization: Bearer`, which
is the form `.claude.env.example` uses. Nothing else; if neither is set, the
bottom rung of §4.4 applies.

That the canonical path uses the dedicated header is also the best case for the
gateway. `presented_key` (`auth.rs:124-150`) checks `x-tuneloop-key` first,
ours-before-theirs, so that a subscription developer's OAuth token in
`Authorization` is neither validated nor consumed (`auth.rs:91-97`). The
statusline inherits that property by inheriting the header.

Authorisation itself is free: `ApiKey` is a `FromRequestParts` extractor
(`auth.rs:152-178`), so a handler opts in by naming it in its signature. `models`
(`app.rs:107`) is the precedent — `async fn models(State(state): State<AppState>, _key: ApiKey)`
— and the new handler has the same shape.

### 3.7 A response header is the freshest possible signal, and Claude Code cannot read it

Every other client — Codex, opencode, a script — sees response headers. The
gateway sends no `x-tuneloop-*` on the way out today: `downstream_headers`
(`headers.rs:152-167`) is a pure filter that adds nothing.

Adding them is nearly free and strictly better than the endpoint, where it can be
used: the header describes the request it is attached to, with no capture-task
lag (§3.4) and no round trip. `build_response` (`app.rs:1453-1458`) is a single
seam covering streaming and non-streaming both, called from `app.rs:353`, `:430`,
`:1242` and `:1327`. One caveat for the implementer: it replaces the header map
wholesale, so the addition goes inside it, not at a call site.

It is not the mechanism, because Claude Code's statusline never sees a response
header. Ship it alongside as the thing every non-Claude-Code client should use,
and as the check that the endpoint and the proxy agree.

### 3.8 Nothing is written into the transcript

The prior art injects synthetic assistant turns with `model: "weave-router"` to
announce its decisions in-band. Attractive, and wrong here. A synthetic turn
persists in client history, enters the next request body, and shifts the cache
prefix — corrupting the anchors (`Anchors`, `cache.rs`) that `pin_ttl_ms` and the
entire EV comparison are computed from. The router would be paying a prefix
rebuild to tell you it avoided one.

### 3.9 No savings figure, and not because of effort

The prior art spends most of its 844 lines here: a codegen'd price table
(`cmd/genprices`, CI-enforced), client-side arithmetic, negatives clamped, and
`$0.00` for anything unpriced. We could do better than that server-side, since
`pricing.rs` and the captured token counts are both ours.

The reason not to is auto-routing R5's own exit criterion: nothing should quote a
savings number until the EV replay runs against real cluster horizons. Putting
one on every developer's statusline would publish an unvalidated figure to the
whole team and make it the number people quote. The tier colour (§3.3) conveys
relative spend without asserting a quantity.

The corollary for Claude Code's own `cost.total_cost_usd`, arriving on stdin: it
is computed from the `hasUnknownModelCost` attribution described in §2 and is
therefore wrong. The script must not pass it through. Correcting the harness's
cost accounting is a real problem and a different one.

### 3.10 The endpoint must not become a way to enumerate lineages

The caller names its own `session_id` and gets one pin. It cannot list, because
`PinTable` has no `scan` and this feature adds none.

That restraint is doing real work. The gateway is single-tenant with a shared key
set — `KeySet::accepts` (`auth.rs:170`) answers yes or no, and there is no
per-key identity to scope a pin to. So any valid key can read any session's pin
*if it knows the session id*, and session ids are unguessable but not secret. A
`list` would turn that from "you can check a session you are in" into "you can
enumerate what everyone on the team is running", which is a different thing to
have built. If per-key scoping ever arrives, this endpoint is where it would
first matter.

Subagent lines were punted for the same reason from the other side: `agent_id` is
`None` on the main thread on every harness, so v1 needed no parameter at all.

**Update, for the `subagentStatusLine` feature now underway (§8):** the optional `agent_id`
predicted above is now `app.rs`'s `RouteQuery.agent_id`, folded to `None` when
absent or blank — the same rule `Lineage::read` applies to the header it
mirrors, so a caller that states nothing and a caller that states an empty
string ask about the same lineage. The no-enumeration property above is
unchanged: the caller still has to *name* both halves of a lineage it already
knows about (`session_id` from `subagentStatusLine`'s payload, `agent_id` from
the task row it is rendering), and `PinTable` still offers no `scan`. This was
additive exactly as predicted — no new capability, no change to the main-thread
callers already using the endpoint.

## 4. Approach

### 4.1 The endpoint

`GET /v1/route?session_id=…&agent_id=…`, registered in the route table at
`app.rs:70-85` beside `/v1/models`. Path chosen over `/v1/route/status` because
the query parameter already says what is being asked, and a bare noun leaves
room for `/v1/route/…` later without a rename. `agent_id` is optional; see the
update in §3.10 for what it does and why it cost nothing to add.

```rust
async fn route(
    State(state): State<AppState>,
    Query(params): Query<RouteQuery>,
    _key: ApiKey,
) -> Response
```

Body: `PinKey::new(CacheScope::SELF_HOSTED, &lineage)`, one `pins.read`, then
`state.routing.as_ref().and_then(|r| r.tier_of(&pin.model))` for the tier and its
rank. Three outcomes, all `200`: a pin, a miss, or a table error. The last is
distinct from a miss for the reason `pin.rs:122-128` gives — *"we don't know" and
"there is nothing" price a switch differently* — and the renderer shows them
differently too.

### 4.2 The shape it returns

```json
{
  "model": "bedrock-claude-opus-5",
  "task_type": "coding:plan",
  "predicted_complexity": "substantial",
  "tier": { "id": "t3", "rank": 2, "of": 3 },
  "state": "pinned"
}
```

`state` is one of `pinned`, `no_decision`, `unavailable`. `tier` is `null` for a
model in no tier (§3.3). `rank` and `of` travel together so the script colours by
position rather than by a tier id it would otherwise have to know the meaning of.

### 4.3 The script

`deploy/statusline.sh`, beside `CONNECT.md`, copied by the developer to
`~/.claude/statusline-tuneloop.sh` and named in `settings.json`.

Foreground, always under ~10ms: read stdin, take `.session_id` and `.model.id`.
If `model.id` is not `tuneloop-auto`, print `model.display_name` and exit — a
session on a named model has nothing to disambiguate, and this skips the network
entirely. Otherwise print the cache file for this `session_id` if present, and
fork the refresh.

Background, detached, `curl --max-time 3` with `ANTHROPIC_CUSTOM_HEADERS` split
on commas into `-H` arguments (§3.6): fetch, render, write the cache file
atomically, write the stamp. Guarded by a `mkdir` mutex and a staleness check so
concurrent triggers do not stampede.

### 4.4 The degradation ladder

Each rung is a shorter true statement, and the bottom rung is still not blank:

| Condition | Line |
|---|---|
| Pin read | `◆ auto → bedrock-claude-opus-5 · t3 · coding:plan/substantial` |
| Model in no tier | `◆ auto → gpt-6-astra · coding:plan/substantial` |
| No classifier label yet | `◆ auto → claude-haiku-4-5 · t1` |
| `no_decision` (§3.4) | `◆ auto · no decision held` |
| `unavailable`, or curl failed | `◆ auto · ?` |
| Neither env var set (§3.6) | `◆ auto` |

Never a non-zero exit, never empty stdout — both blank the line, which reads as
"the statusline is broken" rather than "the gateway did not answer".

## 5. Milestones

Numbered on their own track rather than continuing R7–R9, because nothing here
depends on tier-fallback and the two can be built in either order.

- **S1 — the endpoint.** *Done.* `GET /v1/route`, the response shape, and eleven
  tests through the real `router()` rather than against the handler — the auth
  property lives in the handler's *signature*, so a test handed a constructed
  `ApiKey` cannot fail when someone deletes the argument.
- **S2 — the script and the install.** *Done.* `deploy/statusline.sh`, the cache
  and background refresh, the degradation ladder, the `CONNECT.md` section.
- **S3 — the response header.** *Done.* `x-tuneloop-route-model` and
  `x-tuneloop-task-type` at the `build_response` seam, plus §7's agreement
  check. Emitted on every response, named traffic included: the header answers
  "what served", which is a question named traffic has an answer to.
- **S4 — `predicted_complexity` on the line.** *Done.* auto-routing R6 gave the
  classifier a second field and the pin a second label (`pin.rs`'s `v2:`
  encoding); the endpoint already returned it (§4.2). The script joins it to
  the task type with `/` rather than another `·` — `coding:plan/substantial` —
  because the two come from one classifier call (`classify.rs`'s `Labels`) and
  are either both present or both absent, never one without the other. No new
  response header: S3 shipped before R6, and widening it is a smaller, separate
  change than this one.

### What the implementation did differently, and why

- **`jq` *or* `python3`.** §3.5 says not to depend on `jq` without a check. The
  check alone turned out not to be enough — the machine this was written on has
  no `jq`, so the honest degraded line would have been the *only* line that
  developer ever saw. Both readers are real, `jq` is preferred, and the
  two-parser path costs about fifteen lines. Fields are read in one batched
  invocation rather than one per field, which is what keeps the foreground at
  ~20ms warm rather than the ~10ms §3.5 assumed for three `jq` calls. Both are
  far inside the 300ms debounce.
- **No `trap ... EXIT` for the lock.** The obvious way to release the `mkdir`
  mutex does not work: bash does not fire an EXIT trap registered inside a
  background subshell, which is exactly where the refresh runs. Verified on bash
  3.2, the `/bin/bash` macOS ships. It looks right, never runs, and leaks the
  lock on every refresh. The lock is released explicitly, with a 60-second sweep
  as the backstop for a refresh that is killed outright.
- **A blank `session_id` is a 400.** §4.1 names three outcomes, all `200`, and
  all three are about the *pin read*. An empty session id never gets that far:
  `Lineage`'s own rule folds `Some("")` into the anonymous lineage — the bucket
  every client that states no identity shares — so answering from it would show
  one developer a decision taken by a smoke test.
- **`no_decision` and `unavailable` carry every field as `null`** rather than
  omitting them, so a reader never has to tell "absent" from "unset".

## 6. Files

| File | Change |
|---|---|
| `crates/gateway/src/app.rs` | the `route` handler and its route-table entry (S1); the two headers inside `build_response` (S3) |
| `crates/gateway/src/headers.rs` | nothing — `downstream_headers` is a filter over *upstream* headers; ours are added after it |
| `deploy/statusline.sh` (new) | the script |
| `deploy/subagent-statusline.sh` (new) | the `subagentStatusLine` companion — one `/v1/route?agent_id=…` call per visible task per tick (§3.10's update) |
| `deploy/CONNECT.md` | a statusline section under Claude Code — copy the script, name it in `settings.json`, no new environment variable to set (§3.6); a second section for the subagent script, including `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` |
| `scripts/statusline-check.py` (new) | end-to-end, in the style of `routing-check.py` |
| `scripts/subagent-statusline-check.py` (new) | the same round-trip, but for `agent_id`: a main thread and a subagent routed under one session, each read back only under its own lineage |

No migration, no new crate, no change to `core`. `tier_of` and `rank`
(`routing.rs:1183-1202`) are already `pub`.

## 7. Verification

- **Unit, in `app.rs`** — the three outcomes against an in-memory `PinTable`: a
  pin present, a miss, and a table error, asserting they are distinguishable in
  the body and all `200`. Red first. Plus a `tier_of` miss rendering `tier: null`
  rather than a fabricated rank.
- **Auth, reusing `auth.rs`'s own tests** — the endpoint refuses with no
  credential, and accepts all three presentation forms (`auth.rs:264-279` already
  exercises two). This is the one property that must not regress, because the
  endpoint reads state the proxy path otherwise never exposes.
- **End-to-end, `scripts/statusline-check.py`** — run the gateway against the
  mock upstream `routing-check.py:264+` already stands up, send a routed request
  with a known `x-claude-code-session-id`, then `GET /v1/route` with that session
  id and assert the model and task type match the row the request wrote. This is
  the assertion that catches a lineage-key or tenant-constant drift, which is the
  failure mode most likely to ship silently.
- **Agreement, once S3 lands** — the header on the proxy response and the
  endpoint's `model` name the same thing for the same request. They come from
  different halves of §4's split, so this is a real check, not a tautology.
- **The script, by hand** — the six ladder rungs in §4.4, forced by pointing
  `ANTHROPIC_BASE_URL` at a closed port, unsetting both credential variables, and
  letting a pin expire past its five minutes. Confirm none of them blanks the
  line. Also the `CONNECT.md:25` two-header form, which must work unchanged —
  that is the case a key-parsing script would have got wrong.
- **`agent_id`, end-to-end, `scripts/subagent-statusline-check.py`** — the
  property a unit test with a fake `PinTable` cannot see: a main thread and a
  subagent routed under the *same* `session_id` but different `agent_id` must
  land on two different pins, not one overwriting the other. Routes both
  through a real gateway to different tiers, asserts each `GET /v1/route`
  reads back only its own, asserts an unrouted `agent_id` under an otherwise
  pinned session is still a miss, then runs `deploy/subagent-statusline.sh`
  for real and asserts the row it emits names the model that actually served.
- **Build release first** — `cargo test` does not refresh the binaries the check
  scripts exec, and a stale one reads as a real regression.

## 8. Punted, with reasons

- **Cost and savings.** §3.9. Blocked on R5's EV replay, not on effort.
- **The harness's own cost accounting.** `hasUnknownModelCost` against
  `tuneloop-auto` means Claude Code's session cost is wrong for every auto user
  (§2). Fixing it means making the harness price a model it does not know, which
  is a conversation with Claude Code, not a change here. Worth filing separately;
  this document deliberately does not paper over it with a number of our own.
- **Subagent lines.** §3.10. Done: `agent_id` is wired and tested on the
  endpoint, `deploy/subagent-statusline.sh` calls it once per visible task per
  tick and is installed via `CONNECT.md`, and
  `scripts/subagent-statusline-check.py` proves the round trip — a main thread
  and a subagent routed under the same session land on two different pins, and
  each is readable only under its own `agent_id`. What is still open: no batch
  form of `/v1/route` (one call per subagent per tick, accepted rather than
  built — see the script's own header), and whether the agent panel's
  `content` field renders ANSI, which is why the tier ships uncoloured.
- **Codex and opencode.** Neither has a statusline. Both get S3's header, which
  is the whole of what they can use today.
- **Serving the script from the gateway.** Teammates who have `CONNECT.md` have
  the repo. A `GET /statusline.sh` would help whoever does not, but §3.5's last
  paragraph is the argument against building a fetch-and-run install path at all.
- **`route_reason` on the line.** §8's taxonomy would explain *why* this model —
  `inherited`, `rule_matched`, `pin_missed`, `default_tier`. It is genuinely the
  most interesting field and it is not in the pin, which stores only `{model,
  task_type, complexity}` (§5's S4). Adding it means widening what the capture
  task writes, which is a change to `pin.rs`'s encoding and its
  `task_type`-contains-a-colon discipline (`pin.rs:168-173`). Worth doing, and
  worth doing deliberately rather than as a
  rider on a display feature.
