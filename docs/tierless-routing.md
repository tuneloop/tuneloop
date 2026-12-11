# Tier-free routing: rules name models, price ranks them

Status (2026-12-11): built, all five steps of the order of work below, in PR
#141, merged 2026-11-09. See [Implementation notes](#implementation-notes) for
what the design left open.
It replaces the tier ladder described in [auto-routing.md](auto-routing.md)
and [tier-fallback.md](tier-fallback.md). Those keep the reasoning behind
escalate-or-hold and fallbacks, which this keeps. [Draft routing
configs](draft-routing-configs.md) build on it (#142, merged 2026-11-10).

**Published configs are not migrated.** Prod is our own staging, so tiered
snapshots stop loading and each organization republishes.

## Why

- **A ladder is a second thing to author.** Beside the rules there are tiers,
  their order, which tier each rule names, and the constraint that a model
  sits in only one tier. The routing editor can't even reorder tiers today
  (TBD.md).
- **It makes studies a judgement call.** For [session config
  replay](session-config-replay.md), a candidate like "planning on sol" has to
  be placed in the ladder, and where it goes changes when the router moves
  and when it holds. Expanding a study into configs should be mechanical.
- **The ladder is mostly price order already.** The template is haiku,
  sonnet, opus, and `Routing::tiers` is documented as "cheapest first".

## The shape

```yaml
routing:
  model_id: tuneloop-auto
  default: [anthropic/claude-opus-5-5, bedrock/claude-opus-5-5]
  horizon_calls: 3
  output_tokens_per_call: 350
  switch_threshold_usd: 0
  health_cooldown_ms: 60000
  use_subscription_models_first: true
  rules:
    - match: {task_type: [coding:explore]}
      models: [anthropic/claude-haiku-4-5]
    - match: {task_type: [coding:implement], complexity: [trivial]}
      models: [anthropic/claude-sonnet-5, bedrock/claude-sonnet-5]
```

- **`rules[].models`** is an ordered fallback list, as a tier's `options` was.
  The first that is up and can serve the request does (`pick_among`,
  unchanged).
- **`default`** is the list for everything nothing else decides. That covers
  an unmatched label, no label, a classifier fall-through with nothing to
  hold, and a request the chosen model can't serve. It is still the safe
  choice, not the cheap one.
- **Gone:** `tiers`, `default_tier` and `rules[].tier`.
- **A model may appear in any number of lists.** Rank comes from its price,
  not from where it is listed, so `ModelInTwoTiers` has nothing left to
  protect.
- **Overlapping rules must still be comparable** (`check_comparable`), unless
  they name the same list: the same models in the same order.
- **A list entry is a model id**, so `effort:` has nowhere to go. Effort stays
  unimplemented, for the reason in `routing.rs`'s module doc, and an object
  entry fails to parse.
- **`rank_prices`** is written by compile and never authored. See below.

## Rank is price, frozen at publish

- **A model's rank is its output price** per million tokens, from the price
  list its provider uses: the same `price_key` that `Config::check_prices`
  checks.
- **Output price,** because it is the largest term in a downgrade's
  arithmetic (`Routing::output_tokens_per_call`'s doc) and tracks capability
  most closely within a vendor's lineup. Input and cache rates don't enter the
  rank. The EV still prices all five.
- **Compile writes it.** `compile::compile`, which the validator runs, writes
  `routing.rank_prices: {<model>: <usd per M output>}` for every model any list
  names. The control plane stores the document the validator returns, so it
  never needs prices.
- **The gateway ranks by the stored number, never by the binary's table.**
  A price change in a release reorders nothing until the organization
  republishes, and the publish diff shows the new numbers. This answers the
  reason `Routing::rank` gives for config order: a vendor's price change would
  silently reorder a ladder nobody edited. It also answers the reason
  `check_prices` gives for not checking at load: a release that drops a rate
  would otherwise take organizations out of service.
- **Load refuses a routing block** in which a listed model has no rank price.
- **Equal prices are equal rank.** There is no tiebreak, because the
  arithmetic decides between them (below).
- **A target's rank is the rank of the model its list picks**, not of the
  list's head. A rule whose first model is down is ranked by the fallback that
  serves.

## The decision

auto-routing.md §2's escalate-or-hold, with rank compared as numbers. The
table in `Routing::arbitrate`'s doc becomes:

```text
if pin is absent                                -> apply(target)
if warmth is Cold or Unmarked                   -> apply(target)   # a move is free
if price(target) > price(current)               -> apply(target)   # escalate, never cost-gated
if price(target) == price(current)
   and target is the caller's subscription
   and current is not                           -> apply(target)   # back from a metered fallback
otherwise                                       -> apply(target) iff EV is positive
```

- **Equal rank goes to the arithmetic** instead of holding by rule.
  - Two equally priced models on a warm cache hold: switching rebuilds the
    prefix and saves nothing.
  - Once the cache is cold, they move.
  - Two models with equal output price but different input or cache rates get
    a real comparison instead of an unconditional hold.
- **Unchanged:** the orphan rule (a pinned model no list names has no rank, so
  it is a pin miss), the classifier fall-throughs (hold, else default), and
  harness calls (rules, no pin, no arithmetic).
- **What price can't say:** that a cheaper model is better for a label. After
  a planning turn on opus, a debug turn whose rule names a cheaper model can
  stay on opus for up to a horizon, if the cache makes staying cheaper. A tier
  ladder could rank the cheaper model higher. If studies show that matters,
  a setting on the rule can add it back. Until then there is none.

## Fallbacks

- **Within a list:** `pick_among`, as now.
- **The route remembers its list**, a rule or `default`, in place of
  `Route::tier`. `divert` re-picks within it after a refused attempt.
- **A continuation's list** comes from the rules, run again on the labels the
  pin stores (`Pin::signals`). Today a continuation takes a sibling in its
  pinned model's tier.
  - If the pinned model is down, the continuation falls back within that
    list.
  - If the arithmetic had held the model under a different rule, the
    continuation moves to what the rules name now. The cache it was held for
    is lost either way.
- **A request the model can't serve** (window, schema, image) goes to the
  `default` list, as it does now (`divert`'s doc). This is unchanged.
- **Subscription-first is one rule** where it was two: a preference within a
  tier and a climb to tiers above. The new rule: among the models any list
  names that can serve the request and are priced at or above the pick, take
  the cheapest on the caller's subscription. The one change: a list that
  mixes prices no longer prefers a subscription model priced below its pick.
  Tiers made that impossible. Lists don't.

## Recorded, exposed and shown

- **`requests.route_tier` is no longer written.** It stays in the schema for
  old rows. What served and why is on `route_model`, `predicted_model` and
  `route_reason`. Which rule decided can be recovered from the row's labels
  and its `config_version` (added by draft-routing-configs.md).
- **`route_reason` strings stay as they are**, including `default_tier`,
  `tier_incapable` and `fell_back_in_tier`. Old rows hold them, and renaming
  them would make every reader accept both. The Rust variants can be renamed.
- **`GET /v1/route`** drops `tier: {id, rank, of}` for `rank: {position, of}`:
  the model's position among the distinct rank prices its config names,
  cheapest first. Old statuslines get `tier: null`, a shape they already
  handle, and show no tier until updated. `deploy/statusline.sh` and
  `deploy/subagent-statusline.sh` read `rank`.
- **Usage:**
  - the per-tier breakdown goes, and the per-model one stays;
  - the savings figure tests `route_tier = 't3'` (`usage.ts`), and tests
    whether `route_model` is the default model in force instead;
  - the per-request tier badge showed the reason instead, until #256
    dropped Usage's request list.

## What changes

The inventory, by area. Comments and test fixtures change with the code they
describe.

- **Core.**
  - `routing.rs`: the shape, `check`, rank, `arbitrate`, `divert`, the
    subscription climb, and `candidates()` (every model any list names).
  - `validate.rs`: the error kinds the control plane receives.
    - These go: `NoTiers`, `DuplicateTier`, `EmptyTier`, `UnknownDefaultTier`,
      `UnknownRuleTier`, `ModelInTwoTiers` and `EffortUnsupported`.
    - These are renamed: `TierNamesAlias`, `DuplicateTierOption` and
      `UnservableTierModel` became `ListNamesAlias`, `DuplicateListModel`
      and `UnservableListModel`. An error that names a list gives it as
      `rule: <index>`, or `null` for the default.
    - `EmptyList` and `MissingRankPrice` are new.
  - `compile.rs`: writes `rank_prices`. Its two subscription warnings are
    rewritten for lists.
  - `convert.rs`: renames ids in `rules[].models` and `default`.
  - `record.rs`, `store.rs` and `spool.rs`: stop writing `route_tier`.
  - The fixtures are `compiled-snapshots.json` (regenerated from
    `snapshots.ts`), `example-config.yaml` and `legacy-config.yaml`.
- **Gateway.**
  - `app.rs`: `/v1/route`, the in-tier failover, and the warmth probe set.
  - `capture.rs`: `InFlight.route_tier` goes.
  - `orgs.rs`: no change beyond types.
- **CLI:** the failover report's wording (`main.rs`).
- **Control plane, store.**
  - A migration drops `org_tiers`, `org_tier_options`, `org_routing.default_tier`
    and `org_routing_rules.tier_id`.
  - It adds `org_rule_models (rule_id, model, position)` and
    `org_default_models (org_id, model, position)`.
  - It converts the rows: each rule takes its tier's options and the default
    takes the default tier's. A republish then yields the new shape.
  - `system_routing_template` is rewritten in the new shape.
  - The code that changes: `config-routing.ts`, `config-rows.ts`,
    `config-import.ts`, `ids.ts` and `usage.ts`.
- **Control plane, config package:** `compile.ts`, `schema.ts`, `rows.ts`,
  `import.ts`, `public.ts` and `snapshots.ts`. Import refuses a YAML file in
  the old shape and names the change.
- **Control plane, server:** `/api/tiers*` go. `/api/rules` takes a model
  list, and the routing settings take the default list.
- **Control plane, web.**
  - The routing editor has no ladder. Each rule has an ordered model list,
    and there is one default list. Each model shows its rank price from the
    last validate, so the order the router will use is visible.
  - `Usage.tsx`, `Providers.tsx` (which tags models with their tiers),
    `ImportYaml.tsx` (gone since #184 took YAML paste out of the UI;
    `POST /api/config/import` stays), `ModelInput.tsx` and `model-suggest.ts`
    follow.
- **Deploy and scripts.**
  - Both statuslines and `CONNECT.md` change.
  - The check scripts assert on `route_model` and `route_reason` instead of
    `route_tier`: `routing-check.py`, `latency-check.py` and both statusline
    checks.
  - `shadow-report.py` drops its TIER column.
- **Docs.**
  - `auto-routing.md`, `tier-fallback.md`, `control-plane.md`,
    `statusline.md` and `signals.md` get a note at their tier sections
    pointing here.
  - `context-windows.md`, `classifier-not-enough-data.md` and
    `provider-types-and-catalog.md` get their tier wording updated.

## Order of work

Test first throughout: each step's tests fail before its code exists.

1. **Core routing**: the shape, `check`, rank by `rank_prices`, `arbitrate`,
   fallbacks and subscription-first. The branch-table tests in `routing.rs`
   are rewritten against lists.
2. **Compile and validate**: `rank_prices`, the error kinds, and the refusal
   at load.
3. **Gateway**: capture without `route_tier`, `/v1/route`'s `rank`, and the
   statuslines.
4. **Control plane**: the migration, store, config package, server and
   editor, and Usage.
5. **Check scripts and docs.**

Draft routing configs followed in a PR of their own, #142.

## Implementation notes

Where the code decided something this design did not say.

- **The same model holds without the arithmetic.** There is nothing to
  compare, and the row records no EV.
- **A hold keeps a list.** An EV hold keeps the target's list, so a later
  divert re-picks within the list the rules chose. A classifier fall-through
  hold takes the list the header labels pick, since there is no target.
- **A target hold doesn't move onto a model that can't serve.** A
  `target_unavailable` or `target_unresolvable` hold keeps its target's list,
  so a pick there that can't serve is the target it declined. Elsewhere
  `divert` is unchanged: with a whole list in cooldown the head still gets
  one try, which is R9's last hop after a refusal.
- **A capability move records `tier_incapable`** (`ListIncapable`) wherever
  it lands, and a health move records `fell_back_in_tier` (`FellBackInList`).
  On main, a capability move that stayed in its tier recorded
  `fell_back_in_tier`. It changed because a continuation's list now comes
  from its labels, so "stayed in the list" no longer says the model came from
  it.
- **The rank check runs after resolve** (`check_servable`), so a model that
  can't be served is reported as unservable, not as unpriced.
- **The statuslines print `position + 1` over `of`**, e.g. `3/3`: green for
  the cheapest, red for the dearest.
- **The check scripts add a rule that never fires** so that the model a
  session is pinned to has a rank, and so that three prices exist where a
  check needs a middle one. A model no list names is an orphan, and its pin a
  miss.
- **The routing editor validates to show rank prices.** The control plane
  holds no prices, so it validates the draft on each change and shows the
  prices from the last check that passed. A draft that fails keeps the
  previous ones.
- **Migration 014 converts the rows in SQL**, renumbering positions, and
  rewrites the template keeping its signals. An organization with no default
  tier gets an empty default, which publish refuses as `EmptyList`.

## Open questions

- **Output price as the rank.** A model with cheap output and dear input
  ranks low. Measured 2026-11-09 against `example-config.yaml`:
  - None of the models its lists name disagree. They are Claude's haiku,
    sonnet and opus, which keep the same order by either price.
  - Across all 53 priced models it enables, 24 pairs disagree. All but one
    are across vendors, e.g. `claude-haiku-4-5` ($1 in, $5 out) ranks above
    `glm-5.3` ($1.4, $4.4), and `gpt-5.3-codex` ($1.25, $10) above
    `qwen3.8-max` ($2, $6). The one within a vendor is `gpt-5.2` ($1.75, $14)
    above `gpt-5.6-terra` ($2, $12).
  - What a disagreement costs: a move to the model with the lower output
    price is EV-gated, and the EV prices input, so its cost is computed
    correctly. What's lost is only "escalation is never cost-gated" toward
    the model with the dearer input. Cross-vendor rank was a weak proxy for
    capability anyway.
- **A rule that always wins.** "Move to this cheaper model, never hold
  against it" isn't expressible. Add it only if studies show holds on a
  dearer model cost quality.
