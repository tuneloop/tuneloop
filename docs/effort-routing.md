# Effort-aware routing (R12)

Sources: [auto-routing.md](auto-routing.md) §10's effort punt, the R5–R6 rules
mechanism, [signals.md](signals.md)'s dimension discipline, and a design
conversation held 2026-09-30. This is the design for the milestone that closes
§10's first punt row; the punt's cache-key objection is answered by the pin, not
by avoidance, and the mechanics are §2–§3.

**Status: built (2026-10-19), R12a–R12d**, on branch `effort-routing`. Three
places where the build departs from the text below are marked inline and
collected in §13; each was a contradiction found while implementing, not a
change of semantics.

The milestone numbering continues [tier-fallback.md](tier-fallback.md)'s
R7–R11.

## 1. What this is

A tier option may name an effort rung, a routed request's reasoning ask is read
from every client wire, and the lineage is served at

```
effective = max(tier option effort, client ask)
```

where the option declares a floor, and at the client's own ask where it does
not. The applied rung rides the pin beside the model, so continuations re-apply
it — which is the whole answer to §10's cache-key objection. When the ask
*rises* past what the current model can serve, the router walks up the tier
ladder automatically. And the rung actually served is visible: on the row, in
`GET /v1/route`, in a response header, and in the statusline.

```yaml
tiers:
  - id: t1
    options: [{model: claude-haiku-4-5, effort: medium}]
  - id: t3
    options: [{model: claude-opus-5, effort: high}]
```

**What this is not.** It is not a routing *dimension* — no rule matches on the
ask (`requested_effort` was designed and dropped; §7), so the rules surface is
exactly what it is today. And it is not a budget translator — a legacy
`thinking: {budget_tokens}` request is not an ask and gains no new behavior
(§4).

## 2. The decisions, each with its reason

| Decision | Choice | Why |
|---|---|---|
| Effective rung | `max(tier effort, client ask)`; the ask as sent where no floor is declared | The ask is the client's own escalation gesture (`/effort xhigh`) — swallowing it below the floor is the counterintuitive behaviour that ruled out "tier wins". A floor below the ask would also make every cheap tier run at the ambient default, defeating the floor. |
| Explicit `none` | Participates in `max` like any rung — a floor may re-enable thinking | Users escalate; an explicit off-switch request is the rare case, and §5's applied-vs-requested columns make the override visible. |
| Ask spellings | `output_config.effort` (Anthropic), `reasoning.effort` / `reasoning_effort` (OpenAI). **Legacy `budget_tokens` is not an ask** | The legacy spelling is haiku-only and on its way out; normalizing it would spend mechanism on a corner. Haiku still participates via `output_config.effort` asks, restated by the existing remedy layer. |
| Unset ask | No ask — the tier floor applies as-is; nothing routes on it | Codex unset means the model's own default; Claude Code's `auto` effort setting is unset in the same sense. |
| Ask→tier movement | **Automatic bump on a rising unservable ask** (§6), never operator policy | The bump is the deliberate gesture, detected by the pin (§6); nothing else moves on the ask. |
| Where the bump is decided | Decision turns only — the ones that pin (`User` / `Subagent`) | Continuations apply the pin; they do not re-decide, mirroring the model. |
| Cost gating | A bump is an escalation — never EV-gated, like every other escalation | §2 of the design doc; escalation is the product's quality claim. |
| Recording | `route_effort_requested` / `route_effort_applied` on the row; applied in `/v1/route`, a response header, the statusline | "Show what effort tier we are using" is a stated requirement; requested≠applied is the clamp made visible. |

## 3. Servability — the one question the whole feature asks

Everything that needs to know whether a model can serve a rung asks one
helper, new on `Capabilities`:

```rust
fn serves_rung(&self, rung: Effort, wire: Wire) -> bool
```

- `supports_effort == Some(false)` → restatement is the only path
  (`Remedy::LegacyThinking`): true where the budget fits `max_tokens` (reuse
  `restated_reasoning`'s fit logic). *As built, on either client wire* — see
  §13.1; the helper is `serves_rung(rung, max_tokens)`.
- `reasoning_effort_levels` declared → `levels.contains(rung)`.
- Slot taken, no levels declared → true — the module's one polarity rule,
  absent-is-permissive.
- Nothing declared → true.

This is why the shipped config's haiku never bumps: it serves every rung by
restatement, which is the existing remedy layer doing exactly its job. A model
with a declared ceiling below the rung does not serve it — that is the bump's
trigger, and it is operator-controllable by declaring `reasoning_effort_levels`.
The same helper answers the load-time validation (§5) and the clamp.

## 4. The ask, read and applied

**Read.** `Demands::of` (`capability.rs:221`) today reads only
`output_config.effort` — so a routed **Codex request's ask is invisible today**,
a live bug this milestone fixes. It gains the OpenAI spellings via
`effort_from_openai` (`translate.rs:711`, which already reads both
`reasoning.effort` and `reasoning_effort`). The spellings never co-occur on one
body, so reading both is safe. **`thinking.budget_tokens` is not read** —
deliberately, §2.

**Applied.** The effective rung is computed where `route_to` /
`default_route` / `inherit` build a `Route`, and `reshape` (`app.rs:~1750`)
sets `demands.effort` to the applied rung before `capabilities.plan(&demands)`
— so the existing remedies translate the *effective* rung, not the client's
raw ask:

- `Remedy::ClampEffort` clamps down when the rung is above the model's declared
  `reasoning_effort_levels` (never when the model declares nothing —
  absent-is-permissive). The post-clamp rung is what the row records as
  `route_effort_applied`.
- `Remedy::LegacyThinking(budget)` restates for a model that takes only the
  legacy vocabulary: the budget is the existing per-rung lookup,
  `Effort::to_thinking_budget()` (`translate.rs:221` — minimal→512, low→1024,
  medium→2048, high→4096, xhigh→8192, max→16384), floored at 1024 and clamped
  to `max_tokens − 1` by `restated_reasoning` (`capability.rs:497`). So the
  budget a legacy-vocabulary model receives is `to_thinking_budget(effective)`:
  the client's ask moves the budget exactly when it exceeds the tier's floor.
- `Remedy::DisableThinking` for an effective `none`.

**Wire-aware apply.** `Plan::apply` / `Remedy::ClampEffort` are Anthropic-shaped
today (`output_config.effort`). On an OpenAI-shaped client body the apply
writes `reasoning.effort` (Responses) / `reasoning_effort` (chat);
`LegacyThinking` / `DisableThinking` stay Anthropic-only — an OpenAI-native
model takes named rungs natively and never needs them. `reshape` needs the
client wire for this (the caller has `protocol`). This is the one genuinely new
remedy code path.

**Vocabulary edges, from `Effort`:** OpenAI has no `max` (`openai_label`
clamps Max→xhigh), so **a Codex ask can never trigger a `max`-rung bump**; the
extreme end of the ladder is reachable only from Anthropic-wire clients. The
recorded columns hold the normalized rung (`Effort::as_str`), never the raw
client string — `Shape.reasoning_effort` keeps the raw string, as today. The
applied rung is the one the **upstream** was sent: a Claude Code `max` translated
onto an OpenAI model records `xhigh`, on the row, the header and the pin.

## 5. Load validation

`TierOption.effort` parses today only to be **refused** —
`RoutingError::EffortUnsupported` (`routing.rs:1037`), the convention §10 set
against a field that parses and does nothing. This milestone spends that
refusal:

- The field becomes `Option<Effort>` (serde via the existing lowercase rename).
- The `EffortUnsupported` variant and its check are **deleted**, replaced by a
  validation in `check_servable` (it has the registry, therefore capabilities):
  an option's declared effort must `serves_rung` on **both** wires it resolves
  on, else `RoutingError::EffortUnservable { tier, model, effort }` —
  `ValidationError::EffortUnservable` on the publish endpoint.
  The convention survives — the field now does something, so the refusal is
  about *capability*, not existence.

## 6. The bump — a rising ask the model cannot serve

The user's worked example is the contract:

```
tier default: medium; ask medium  → same model at medium
/effort high                      → same model at high   (pin rewritten, in place)
/effort xhigh past the ceiling    → ask ROSE above the last decision's recorded
                                    level and the model cannot serve it → tier up
```

Mechanically, in `decide`, after `by_rules` produces the target and before
`arbitrate` — *as built, after `decide` settles on a route, whichever branch
produced it (§13.2)*:

1. The ask rose: the incumbent's `effort_asked` (from the pin) is `Some(level)`
   strictly below the current ask. A first turn has no recorded level — **no
   rise, no bump, clamp in place** (a session *opening* at `xhigh` is a session
   default, not a deliberate gesture; the statusline still shows the clamp).
   Equal or lower: never.
2. The target's pick does not `serves_rung(effective, wire)`.
3. Walk `tiers` above the target's rank; take the first option that serves the
   rung (through the `pick`/`pick_among` shape so health and credential checks
   hold). Route there with a new `RouteReason::AskEscalated`
   (`ask_escalated`), `predicted` naming the pre-bump target.
4. No tier serves it: stay on the target; `reshape` clamps to the ceiling and
   the row records requested≠applied.

`AskEscalated` is **not** in `yields_to_fallback()` — the escalation is the
scarcer fact on the row (a fallback remains legible from `predicted_model`).
It is an escalation in the §2 sense: **never cost-gated**; it bypasses the EV
comparison like `arbitrate`'s escalation branch.

**Continuations** apply the pin's `effort_applied` through the same remedy
layer — no re-decision, mirroring how the pin's model is inherited. A config
edit that makes the pinned model refuse the applied rung flows through the
existing `divert` (`TierIncapable` → `default_tier`).

**The cache key.** §10's objection — effort is part of the cache key, so
applying it at a seam and not on continuations misses cache on every one — is
answered by pinning the applied rung. Within one decision the rung never
changes, so warmth probes and the EV arithmetic are unaffected. A changed
effective rung is the same rebuild a model switch already prices; a rung rise
on the same model prices no rebuild at all (same scope, same prefix).

## 7. What was dropped, and what it cost

A `requested_effort` rule dimension was designed and **dropped**: no rule
matches on the ask, ever. What it would have bought, honestly:

1. **Deliberate-but-servable ask → tier by policy.** An org that believes
   "`/effort xhigh` wants Opus-grade thinking even though haiku could restated-
   serve it" cannot express that. The bump only fires when the model genuinely
   cannot serve the rung.
2. **Per-org experimentation.** Rules are measurable and one-at-a-time
   revertible (R6); the bump is uniform across orgs.
3. **Composition with signals** (`xhigh` ask *and* open-ended complexity → t3)
   is unwritable.

Accepted, because the dimension was the wrong instrument for the thing it was
wanted for: Claude Code's ask is a session default (`xhigh` on essentially
every turn), so a rule on it would fire on ambient traffic — exactly the
"hard to reason about what model the user gets" objection. The *deliberate*
case is only distinguishable by the rise, and the pin-based bump reads precisely
that. Dropping it also removes the whole Match/footprint-algebra cost and one
more thing an operator must hold in their head. Ask→model movement stays
mechanical: unservable ⇒ escalate.

## 8. The pin, v5

`Pin` gains `effort_asked: Option<Effort>` and `effort_applied:
Option<Effort>` — the bump's two inputs and the continuation's instruction. The
encoding follows the module's documented version-tag discipline (`pin.rs:199`):
length-prefix both, bump `VERSION` to `v5`, keep the v4 decoder as the
miss-path test. An older build reading a v5 value **misses rather than
misreads** and re-decides — the safe behavior a rolling deploy needs, already
tested as the v2→v3→v4 property. The pin write (`shadow.rs`, on `turn.pins()`
turns) carries the route's asked/applied.

## 9. Recording and visibility

- **Migration 026** (025 went to `remedies_applied`) — `route_effort_requested`,
  `route_effort_applied` on `requests`: normalized rung labels, null on named
  traffic and wherever nothing applied.
- **`/v1/route`** — a nested `"effort": {requested, applied}`; the statusline's
  `json_fields` reads dotted paths, so no top-level aliases are needed (unlike
  `task_type`, kept for scripts on developer machines — those scripts read the
  new field as a dotted path, which they already support).
- **Response header** — `x-tuneloop-route-effort` beside
  `x-tuneloop-route-model` (`app.rs:3099`).
- **Statusline** — the applied rung beside the tier:
  `◆ auto → claude-haiku-4-5 · t1 · medium`. `deploy/statusline.sh`,
  `deploy/subagent-statusline.sh`, `docs/statusline.md`.

## 10. Control plane

`org_tier_options` gains nullable `effort` (store migration 012 in
`control-plane/packages/store/migrations/`; 009 was taken); `TierOptionRow`, `config-routing`,
`config-import` and `compile.ts` carry it (omitted when null, the compiler's
omission discipline). The TS validator checks the rung against the vocabulary
endpoint's `reasoning_effort` list (already served); the
capability-compatibility refusal is the Rust validator's at publish — the
same document, the same rules, the control-plane.md split. `Routing.tsx` gains
an effort select per tier option. **No rules-table change** — the dimension
was dropped.

The `compiled-snapshots.json` fixtures gain documents exercising `effort:` on
tier options. This also retires the one invariant the control plane
structurally could not cover (`docs/control-plane.md:468`: `EffortUnsupported`
fired on a field no column could publish) — from this milestone the field is
publishable and the fixture can say so.

## 11. Order of work

Each step independently shippable, smallest first:

- **R12a — read and record the ask.** `Demands::of` gains the OpenAI spellings
  (the Codex bug); migration 025's requested column; the row carries it. No
  behavior change — a pure observability step, in the R7 mold of making the
  failure class countable before acting on it.
- **R12b — the floor and the pin.** Tier option effort (validated, §5),
  `effective_effort`, pin v5, the applied column, `/v1/route`, the header, the
  statusline. The user's example up to `/effort high` works end to end.
- **R12c — the bump.** `serves_rung`, the rise test, the ladder walk,
  `AskEscalated`. The `/effort xhigh` step of the example works.
- **R12d — control plane.** Store migration, rows, compiler, validator, UI,
  snapshot fixtures.

## 12. Verification

Per repo discipline — no CI, everything run by hand, whole suites, exit codes
checked; build the release binaries **before** the check scripts (they exec
them, and a stale run reads as a regression):

1. `cargo test --workspace` — exhaustive unit tests: the rise matrix
   (medium→high in place; →unservable bumps; first-turn unservable clamps
   without bumping; equal/lower never bumps; no tier serves → stay at
   ceiling), the `effective_effort` table including `none` under a floor, the
   pin v5 round-trip and v4-vs-v5 miss.
2. `scripts/effort-check.py` (a script of its own rather than a phase of
   `routing-check.py`, whose EV arithmetic is choreographed to its ladder) — a
   mock upstream asserting the effort that actually arrived, spelling by client
   wire (`output_config.effort` vs `reasoning.effort`); steps for the worked
   example's three moves, the clamp path, a Codex body, and the
   header/`/v1/route`/column assertions. Red-green: each step written failing
   first.
3. `scripts/statusline-check.py` for the effort segment; `scripts/compat.py`
   asserts no behavior change on named traffic.
4. The control plane's `pnpm` suites; the snapshot fixtures must pass the Rust
   validator round-trip.
5. A real dogfood session on `tuneloop-auto` with Claude Code's `/effort` — the
   statusline showing the applied rung beside the tier is R12b's exit
   criterion.

## 13. As built: where the implementation departs from the text

Each of these was found while implementing, as a contradiction between this
document and the code or between two parts of this document. None changes a
settled semantic in §2.

1. **Restatement is servable on both client wires (§3).** The text has it false
   on an OpenAI client wire. But a Codex body bound for an Anthropic model is
   remedied again once translated (`app::reshape_translated`), so Haiku restates
   a Codex ask exactly as it restates Claude Code's. Taken literally, §3 would
   have made `check_servable` refuse §1's own example config,
   `{model: claude-haiku-4-5, effort: medium}`, on the Responses wire. The wire
   is therefore not an input: `serves_rung(rung, max_tokens)`. What the client
   wire does decide is where the rung is *written* — `Plan::apply` and
   `capability::ask_effort` take it, and skip the Anthropic-only restatements
   on an OpenAI-shaped body.
2. **The bump lifts the decided route, not the rules' target (§6).** A decision
   with no label to match on holds before `arbitrate` runs, which is every turn
   of an organization with no classifier and every classifier fall-through.
   Placed between `by_rules` and `arbitrate`, the bump could not fire on any of
   them, so the worked example's `/effort xhigh` step would do nothing for a
   classifier-less organization. `Routing::lift` runs on whatever route
   `decide` settled on and walks only up from it — still never cost-gated, and
   never a move below what the decision chose. `predicted_model` names the
   pre-bump route's model.
3. **A body stating legacy `thinking` is left alone by the floor (§2, §4).**
   "Legacy `budget_tokens` is not an ask and gains no new behavior" leaves open
   whether the floor is written beside it. It is not: on Haiku the written rung
   would be restated over the client's own budget, lowering a 31,999 to 2,048.
   The same goes for `thinking: {type: disabled}`. Such a request is served as
   sent and records no applied rung.

One gap is left open on purpose. A floor that a restating model cannot fit
into the request's `max_tokens` — Haiku, `max_tokens` ≤ 1,024, where no thinking
budget fits at all — is not applied: the body goes as sent and the row records
no applied rung. Selecting each option against its floor instead would move such
a request off the floored tier to the default one, usually Opus, to honour a
reasoning floor the cheap model could never have met. No captured Claude Code
body is that small (every one in the corpus sends 32,000), so neither side of
the trade is common, and the cheaper answer stands.

And two numbers moved: migration 026 rather than 025 (§9), store migration 012
rather than 009 (§10).

