# Draft routing configs

Status (2026-12-11): built, all five steps of the order of work below, in PR
#142, merged 2026-11-10. See [Implementation notes](#implementation-notes)
for what the design left open. Studies make drafts since #143
([studies.md](studies.md)). Since #291 (2026-12-07) an organization that
publishes signals and a classifier but no routing can run a signal-routed
study too: its drafts start from `model_id: tuneloop-auto`.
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
  `<routing.model_id>-<draft id>`, for example `tuneloop-auto-x7k2m9qd`. With
  no published routing, a study's drafts take `tuneloop-auto` as their
  `model_id` (`studies.ts`, #291).
- **`use_subscription_models_first` is always off.** The Mining key belongs to
  an admin, and with the flag on, a candidate like `planning: [opus]` would
  climb to that admin's subscription models. The run would then measure
  something other than the rule. Load refuses a draft with it on.
- A study's baseline is a draft too: the active routing block copied when the
  study starts, flag off. A publish mid-study then can't move it. That
  baseline needs a published routing block. A one-model baseline names the
  model and needs no draft, and then the study's signal-routed candidates
  need only the published signals and classifier: the gateway builds the
  classifier for an organization that serves a draft, routing or not
  (`crates/gateway/src/reconcile.rs`).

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

- **The control plane**, when a study is created in the Benchmarks tab.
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
- **Resolution takes the key.** `OrgRuntime::routing_for(model)` becomes a
  question about the key and the model (`routing_for(key_id, model)`,
  `crates/gateway/src/orgs.rs:150`):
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
  too (`window_of`, `mining/src/tuneloop_mining/replay/cell.py:131`).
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
  probes on the request path (`crates/gateway/src/app.rs`, around 2863 and
  2891) and the shadow's observe after the response
  (`crates/gateway/src/shadow.rs`, around 121). All three must agree, so the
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

## Implementation notes

Where the code decided something this design did not say.

- **The served id is the block's own `model_id`.** The control plane writes
  `model_id: <model_id>-<id>` into the block it validates and stores, so the
  gateway routes a draft with `Routing::routes` unchanged. `check_servable`
  then refuses a served id that a provider model or alias uses
  (`ModelIdIsAProviderModel`), both at validation and at load. Load also
  refuses a block whose `model_id` does not end in `-<id>`. Since the id is
  the table's key, that keeps served ids unique within an organization. The
  base is the published `model_id` when the draft is made, so renaming the
  published `model_id` later does not change a draft's served id. With no
  published routing, the base is `tuneloop-auto` (#291).
- **Ids** use the control plane's alphabet (`ids.ts`, Crockford's without
  `i l o u`), a subset of `[a-z0-9]`.
- **Change detection is by row.** A runtime keeps every draft row it was
  built with, served or refused (`orgs::Drafts`). Reconcile fetches the
  snapshot again and rebuilds an organization when the table's rows differ
  from those, so a refused draft is not rebuilt on every pass. The query is
  `ConfigSource::routing_drafts`.
- **A failed draft query** keeps each organization's drafts, and a publish on
  that pass is built with them rather than held back.
- **A `Stale` organization's drafts change once its publish loads.** The
  rebuild is of the pointer's version, which is the one failing.
- **Load makes two refusals the validator cannot**: subscription-first on,
  and a served id that does not end in the draft's id. The control plane
  makes both impossible, so they guard rows written another way.
- **Everything after the decision uses the draft's routing too**: the
  fall-back for a pin that no longer resolves, the failover, and a re-run's
  `lacks_data` (`PendingRecheck::start` takes the draft id). `/v1/route` still
  ranks against the published routing. It serves developers' statuslines,
  and replays have none.
- **A draft's `health_cooldown_ms` is ignored.** The health memo is shared
  with every developer in the organization, so a refusal parks a model for
  the organization's cooldown on every path, a draft's failover included.
- **The classifier is built when a draft routes**, not only when the
  published configuration does. A draft routes with the organization's
  classifier, so without it a draft's rule on an `llm` signal would never
  fire.
- **A draft request with no session** has no partition
  (`capture::partition`). The request path never probes for it, since it has
  no pin, and the shadow neither probes nor writes, so its `cache_warmth` is
  null.
- **The control plane drops an authored `rank_prices`** before validating.
  Compiling writes the real ones.
- **No block means the published one**, which is how a study freezes its
  baseline.
- **The routes** are `POST /api/routing-drafts` and
  `POST /api/routing-drafts/:id/retire`, for owners and admins. A refusal for
  nothing published, or no working Mining key, is a 409 before the validator
  is asked. A validator refusal is a 422 with its errors, and an unreachable
  validator is a 503. Neither writes a row. Nothing in the UI calls them: a
  study makes its drafts through the store as it is created, so any role that
  may create a study (all four since #297) has drafts made for it.
- **`requests.config_version` is migration 048**, its own file. It is taken
  where the request path snapshots the health cooldown, from the runtime the
  request is served by.
- **The key binding is not checked against the organization.** The foreign
  key says only that the key exists. A draft bound to another
  organization's key cannot be reached, because a key authenticates as its
  own organization and sees only that organization's drafts.

## Out of scope

- Studies, their expansion into drafts and the Benchmarks tab: piece 2.
- Session selection: piece 3.
- Session runs: piece 4. They must set the simulated user's and the
  environment agent's models explicitly. Both default to `cell.model` today
  (`cell.py`), and with a draft id there, their calls would be routed,
  classified and billed to the draft.

All three are built in [studies.md](studies.md). A study's settings always
name the simulated user's and the environment agent's models (the mining
model by default). `createRoutingDraft` is split there into `draftBase`,
`validateRoutingDraft` and `insertRoutingDraft`, so a study validates all its
drafts before writing any. `build_draft` moved to core as
`RoutingDraft::build`, for `router labels --drafts`.
