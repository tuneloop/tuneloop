# Draft routing configs

Status (2026-11-09): design, for implementation on branch `tierless-routing`.
Piece 1 of [session-config-replay.md](session-config-replay.md). It builds on
[tierless-routing.md](tierless-routing.md), which lands first: a draft is a
routing block in that shape.

## What a draft is

- **A routing block**: rules, the default list and the EV settings, compiled
  and validated. It has no providers, classifier or signals of its own. It is
  served with the organization's active ones.
- **Immutable.** A change is a new draft, as a change to a published config
  is a new version.
- **Served on one key**, the organization's Mining key, under
  `<routing.model_id>-<draft id>`, for example `tuneloop-auto-x7k2m9qd`.
- **`use_subscription_models_first` is always off.** The Mining key belongs to
  an admin, and with the flag on, a candidate like `planning: [opus]` would
  climb to that admin's subscription models. The run would then measure
  something other than the rule. Load refuses a draft with it on.
- A study's baseline is a draft too: the active routing block copied when the
  study starts, flag off. A publish mid-study then can't move it. A one-model
  baseline names the model and needs no draft.

## Storage

A gateway-ledger migration (`migrations/047_routing_drafts.sql`, listed in
`MIGRATIONS` in `crates/core/src/store.rs`):

```sql
create table if not exists routing_drafts (
    org_id     text        not null references organizations (id) on delete cascade,
    -- 8 random characters from [a-z0-9]; the served id is `<model_id>-<id>`.
    id         text        not null,
    -- The `api_keys` row it is served on: the Mining key when it was made.
    key_id     text        not null references api_keys (id),
    -- The compiled routing block, as the validator returned it, rank
    -- prices included (tierless-routing.md).
    routing    jsonb       not null,
    -- What it is, for the UI: "planning: opus, implement: deepseek".
    label      text,
    created_by text,
    created_at timestamptz not null default now(),
    -- Not served from the next reconcile on. Rows stay, so the request
    -- rows that name a draft can still be read against it.
    retired_at timestamptz,
    primary key (org_id, id)
);
```

- **The id is random, not a content hash.** A hash would let two studies
  share a draft, and then retiring it would have to count its users. Sharing
  belongs with the deferred cost work.
- **Bound to a key id**, not to "the org's current Mining key". A rotated key
  takes its drafts with it, but a rotation breaks running cells anyway. Binding
  by role would mean the gateway also reads `org_sandbox`.

## Who writes them

- **The control plane**, when a study is created in the Benchmarks V2 tab.
  Studies are piece 2. Piece 1 gives the control plane one store function and
  one internal route, to create a draft from a routing block and to retire
  one.
- **Validated by the gateway, before insert.** The control plane takes the
  organization's active compiled document, puts the draft's routing block in
  place of its own, and sends it to `/internal/config/validate`. The validator
  returns the compiled document. The draft stores its routing block, with the
  rank prices compile wrote. A refusal fails the study's creation with the
  validator's message, not a cell later.
- Creating a draft needs a Mining key (`org_sandbox.mining_key_id`), since
  that is the key it is bound to.
- The mining service only reads drafts: a study's list of draft ids is all it
  needs to run sessions under each.

## Serving

- **Reconcile loads them.** `ConfigSource` gains a `drafts()` query for live
  drafts, run with the other three. Each draft's `Routing` is built against its
  organization's registry and signals with `check` and `check_servable`, and
  rebuilt when the organization's snapshot changes, since a publish that drops
  a provider can orphan a draft. A draft that fails isn't served, and the
  failure is logged. There is no older version to fall back to.
- **Resolution takes the key.** `OrgRuntime::routing_for(model)`
  (`crates/gateway/src/orgs.rs:89`) becomes a question about the key and the
  model:
  - the exact `model_id` gets the active routing;
  - `<model_id>-<id>`, for a live draft bound to this key, gets the draft;
  - anything else takes the named-model path and 404s as an unknown model,
    so another key can't tell a draft exists.

  The `[1m]` suffix is stripped first, as `Routing::routes` does now.
- **A draft id that a provider model or alias already uses is refused**, as
  `model_id` itself is (`ModelIdIsAProviderModel`). With random ids this
  should never happen, but it is checked.
- **`/v1/models` lists a draft only to its key**, in both spellings, as it
  lists `model_id`. Claude Code's `/model` picker reads this list, so an
  unscoped draft would show up for every developer. The replay cell reads it
  too (`window_of`, `mining/src/tuneloop_mining/replay/cell.py:64`).
- **Pins and health are shared as they are.** Pins are keyed by org, session
  and agent, and replays start new sessions, so a draft never reads a
  developer's pin. Health cooldowns stay per organization: they are facts
  about providers, and a run should see them.

## Cache warmth is per session for draft traffic

The prefix table is keyed by `(org, provider, upstream model)` and a prefix
digest (`crates/core/src/cache.rs`, `CacheScope`). Runs of one session share
an opening: system prompt, tools and first user message. A downgrade's
arithmetic credits what the target already holds (`Routing::arbitrate`), so
a run on model X makes a downgrade to X look cheaper in every later run of
that session. Developers' sessions warm the same system prompt too. The study
would then depend on the order its runs went in.

- **For a request served by a draft, the scope includes the session**:
  `(org, provider, upstream model, session)`. Draft traffic reads and writes
  only its own session's entries. It gets credit only for what its own run
  warmed, subagents included, since they share the session id on every
  harness (`crates/core/src/lineage.rs`). Nothing it writes reaches the
  organization's scope.
- **Three places build the scope**: the incumbent's probe and the candidate
  probes on the request path (`crates/gateway/src/app.rs`, around 2338 and
  2366) and the shadow's observe after the response
  (`crates/gateway/src/shadow.rs`, around 115). All three must agree, so the
  in-flight record carries the draft id.
- **A draft request with no session** has no pin, so it never reaches a
  warmth read. The shadow writes nothing for it.

Two consequences, both accepted:

1. **Runs switch somewhat less than prod would.** In prod, other sessions keep
   the system prompt warm on most models, which makes downgrades cheaper.
   Every arm has the same bias, so comparisons stand. But it is one more
   reason the fresh baseline may switch less than the original session did
   (session-config-replay.md, idle gaps).
2. **The bill still crosses runs.** The provider's own cache is shared
   whatever our key says, so a run can still be billed a cache read on an
   opening another run warmed. It is bounded by the shared opening, about once
   per model per run. It is also measurable: on draft traffic,
   `cache_warmth` and `cache_prefix_tokens` are the session's own prediction,
   so a provider-reported `cache_read_tokens` above it is credit from another
   run. Measure it on the first study before deciding whether results should
   reprice.

## Recorded on each request

- `model_requested` already holds the draft's served id, so a run's cost per
  config needs no new column. Usage groups by `route_model`, so drafts don't
  appear there as models.
- **New: `requests.config_version`**, the active snapshot version the request
  was served under, for all traffic. A draft runs on the active classifier and
  providers, so a publish mid-study changes them under the runs. With this
  column a study can flag runs that mixed versions.

## Order of work

Test first throughout: each step's tests fail before its code exists.

1. Migration and the store query; reconcile loads drafts and builds their
   `Routing`, refusing a bad one.
2. Resolution by key and model, and the listing per key.
3. The session-scoped cache key for draft traffic, on all three paths.
4. `requests.config_version`.
5. Control plane: the store function and internal route to create and retire
   a draft, validating through the gateway.

## Out of scope

- Studies, their expansion into drafts and the Benchmarks V2 tab: piece 2.
- Session selection: piece 3.
- Session runs: piece 4. They must set the simulated user's and the
  environment agent's models explicitly. Both default to `cell.model` today
  (`cell.py`), and with a draft id there, their calls would be routed,
  classified and billed to the draft.
