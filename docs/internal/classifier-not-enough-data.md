# `not-enough-data`: classifying a turn once its pointer is read

> **Design record, not kept current** (2026-12-11). Merged and deployed as
> #114 on 2026-11-02. Measure 1 ran that day, on 393 prod turns with Haiku
> 5.5: the abstain rate was low (complexity 2.3–2.5%, task_type 0.3%), but the
> new prompt line moved other labels well past the noise floor (task_type
> agreement 90% against a 97.7% floor). Whether to reword the line is open.
> No doc records measures 2 and 3. §5's caller, task mining, was removed in #213;
> `router labels` is now called by study prep and by the control plane's
> analysis pass. The re-check settings live in `org_classifier`
> (control-plane migration 025). The code is authoritative.

Status: **built, not measured** (2026-11-02), as written before #114
merged; see above. One commit per step of "Order of work". It
extends [signals.md](signals.md) and [auto-routing.md](auto-routing.md), and
its outcome is folded into those and into session-analytics.md E7. The reserved value, its prompt line and the re-runs
all ship on every classifier, so measure 1 no longer gates turning re-runs on:
there is nothing to turn on.

## As built

Where the build settles what the design left open, or departs from it:

- **The count is read from the body, not kept on the pin.** A continuation's
  place in its turn is the number of tool-result rounds since the ask
  (`classify::Turn::rounds`). Re-runs come at rounds `every`, `2·every`, … up
  to `max` (`recheck::Recheck::due`). The pin keeps only the attempts that
  have reported, so a retried request doesn't ask twice and an attempt that
  never reported doesn't stop the schedule. An answer counts as reported even
  when the request it rode came back an error: its labels and attempt land on
  the pin, which otherwise keeps its model, size and lifetime. `router labels` counts the same
  way offline, where there is no pin. A counter written by the writer would
  lag the request path by a response.
- **The race is closed by holding the capture and by compare-and-set.** The
  due continuation is forwarded first, and its re-run starts beside it
  (`classifier::PendingRecheck`, a 5 s deadline of its own). `Capture::submit`
  holds that continuation's capture until the re-run answers, and the writer
  then refreshes the pin and lands the labels in one write. The labels apply
  only while the pin still holds the decision they are for (keyed on that
  decision's capture id). Otherwise nothing is written, neither the labels
  nor the stale refresh. The re-run's call is recorded on that continuation's
  row, with no `classifier_ms`.
  - Holding the capture orders the landing after its own continuation's
    refresh. Other gateways' writers still interleave, so every refresh and
    every landing goes through `PinTable::replace`, a compare-and-set (a Lua
    script on Redis) against the value it read. A landing that loses re-reads
    and tries again, up to 3 times. A plain refresh that loses is dropped:
    whatever landed renewed the pin, or is a re-run's labels or a new decision
    it must not undo. A decision is still a plain write.
  - Found in review (PR 114): the turn guard alone was checked against a read,
    then written with a plain `SETEX`, so a newer decision landing from
    another gateway between the two was undone, and a sibling's refresh could
    erase landed labels the same way.
- **Pin encoding.** A pin with an open recheck is v5; every other pin stays
  v4. During a rolling deploy, the previous build therefore misses only on
  turns being rechecked.
- **An opener is read as asked.** A deciding turn's last ask is usually its
  request's last message, but not when the newest user message is harness
  machinery: the open turn is then an earlier ask with its whole tool loop
  after it. `classify::extract` reads every deciding turn without the steps,
  so its prompt is main's plus the reserved value. Only the re-run paths read
  a turn so far (`extract_so_far`). Measure 1's dry run found this: 6 of 151
  deciding turns in the local spool would otherwise have carried a median
  5.5k bytes more, up to 30k, on the request path.
- **Tool output budget**: 48,000 characters, about 12k tokens. Results share
  it by water-filling: a short one keeps all of it, and a long one keeps its
  start and end. This is a starting value for measure 2.
- **Re-runs are always on** (the user's call, 2026-11-02: no flag an
  organization has to enable). Nothing existing changes, because only a turn
  labelled `not-enough-data` is ever re-run. `classifier.recheck: {every, max}`
  only moves the numbers; absent is every 2nd continuation, at most 3 times.
  In the control plane each number is a nullable column on `org_routing`
  (migration 013): null is the gateway's own number, and only what was set
  is compiled.
- **A rule naming `not-enough-data` doesn't stop re-runs.** It routes the turn
  until the labels resolve; the label it would have had is still unknown.
- **Mining**: a turn's label is its last classification (`StoredTurn::label`).
  `Worker::recheck` re-runs offline after the claim loop, and a continuation
  a live re-run answered counts as its attempt. The segmenter reads
  `not-enough-data` as no label (SEGMENTER_VERSION 2). A continuation's labels
  are only what was answered on it, never its header values, which every row
  records whether or not it was asked; otherwise an unasked continuation
  carrying one hid the re-run before it.

## The problem

The classifier labels a turn from its ask. When the ask is a pointer (a PR, a
ticket, an issue, a file), what decides `task_type` and `complexity` is the
thing pointed at, not the words. "Review PR 85" reads as routine; the PR was
2,400 lines across Rust, SQL and React.

The mining verifier rated that same task substantial after reading the diff
(`tds-2`, task `tr-0baf3999dc69`, 2026-11-02). Live routing labelled it
routine, sent it down the routine rule, and pinned the turn.

Prod sessions on 2026-11-02 had 441 turns whose ask mentions a PR, issue or
ticket (a loose regex). In the 40 sampled:

- where the agent fetched the thing with `gh` (12 turns), the fetch was the
  first tool call in 9 and the second in 3;
- in 28, the content came from local `git diff` and file reads instead.

## Decisions (the user's, 2026-11-02)

1. **A reserved label, `not-enough-data`, on every `llm` signal.**
   - The generated schema adds it; it is not one of an organization's values,
     so it can't be deleted.
   - The classifier chooses it when the contents that decide the answer
     aren't in the conversation yet.
   - Named for its purpose, so the classifier model reads why it exists (the
     user preferred it to `unknown`).
2. **Re-classify on continuations while any signal a rule reads is
   `not-enough-data`.**
   - Every Nth continuation of the turn, at most K attempts.
   - No size or content gating: the user judged it error-prone and
     unnecessary.
3. **A mid-turn re-decision is allowed. It's the point of the feature.** When
   the labels resolve, the turn is decided again, through the same arbitration
   as any decision. This lifts "continuations never decide" (auto-routing.md
   §5) for exactly this case.

## Where things are today

- **The classifier's view of a turn**: `crates/core/src/classify.rs`.
  - The conversation renderer (around lines 370-395) skips every user message
    that holds a `tool_result` ("a tool result is the harness answering the
    model, not a person asking"). It renders the assistant's tool calls by
    name only.
  - So today a re-run on a continuation would see `gh pr view 85`, never the
    diff. The renderer must change (below).
- **The schema**: `input_schema()` (around line 848) emits one string `enum`
  per signal from `s.value_names()`. Every field is required. The default user
  template is `DEFAULT_USER_TEMPLATE` ("Classify the LAST turn only.").
- **Turn kinds and inheritance**: `crates/core/src/turn.rs`: `decides()`,
  `pins()`, `inherits()`. A `Continuation` inherits; only `User` and
  `Subagent` decide and pin (auto-routing.md §5's table).
- **The decision on the request path**: `crates/gateway/src/app.rs`, around
  lines 1585-1650.
  - `turn.inherits()` → `read_pin` → `Basis::Inherited`.
  - `User | Subagent` → `classify_turn` (around line 2118) and `incumbent_of`
    (around line 2145) → `routing.resolve`.
- **Arbitration**: `crates/core/src/routing.rs` `arbitrate` (around line
  1680):
  - no pin, a cold cache, or an unmarked one → apply;
  - climb to a model with a higher rank price → apply, always;
  - the same model → hold;
  - an equal or lower rank price → apply only if the expected value is
    positive, priced against what the target already holds in cache. An equal
    price onto the caller's subscription, off a metered model, applies
    outright (tierless-routing.md).
- **The pin**: `crates/core/src/pin.rs` `Pin`. It holds `model`, `signals:
  Labels` (`BTreeMap<String, String>`, `signal.rs`), and the conversation's
  token count. It is refreshed on every request that inherits it
  (auto-routing.md, the pin's lifetime).
- **Route reasons**: `RouteReason` in `routing.rs` (`default_tier`,
  `rule_matched`, `no_rule`, `inherited`, `classifier_skipped`, …).
  - An unmatched label takes the `default` list, recorded as `default_tier`
    (PR #56).
  - When no rule reads an `llm` signal, the classifier is skipped
    (signals.md §8).
- **Costs**:
  - The classifier call blocks its request: p50 908 ms, p90 981 ms
    (signals.md §8).
  - A Claude Code turn averages 9.6 requests (median 3).

## Design

### 1. The value

- **Name**: `not-enough-data`, reserved.
  - `input_schema()` appends it to every `llm` signal's `enum`.
  - The prompt describes it in one line, roughly: "not-enough-data: the ask
    points at something (a PR, a ticket, a file) whose contents decide this,
    and they aren't in the conversation yet. Don't use it when the words are
    enough."
  - That last sentence matters: without it, the value becomes an easy way out
    for anything merely ambiguous. See the abstain-rate measurement.
- **Not an organization's value.**
  - The config validator (`crates/core/src/validate.rs`) refuses an org
    signal value with that name.
  - `header` signals don't get it.
- **Rules may name it**: `match: {complexity: not-enough-data}`. A turn whose
  label no rule names takes the `default` list, as any unmatched label does today.
- **Recorded**:
  - the label on the request row's `signals` and on the pin;
  - a new `RouteReason`, `not_enough_data`, when a rule-read signal was
    `not-enough-data` and no rule named it, so these turns can be counted
    apart from other `default_tier` turns.
- **Which signals count.** Only signals some rule reads keep the turn
  unresolved, matching how the classifier is skipped when no rule reads an
  `llm` signal. A signal no rule reads may stay `not-enough-data`.

### 2. What the classifier sees on a re-run

- The open turn, from its ask to now, rendered with its tool results.
- Each result is cut to its start and end, inside a token budget for the
  turn's tool output; pick a budget measured against classifier latency, in
  the 8-16k token range.
- Earlier turns render as they do today.
- The opening request is unchanged: it has no tool results yet.

### 3. When it re-runs

- **State, on the pin**: the open turn's recheck state. For example
  `recheck: {turn, seen, attempts}` with `seen` the continuations since the
  decision. A pin is per lineage and shared across replicas through Redis, so
  this is where every gateway sees it.
  - A `User` or `Subagent` decision resets it.
  - It is cleared once every rule-read signal is known, or after K attempts.
- **Schedule**: every Nth continuation of the turn, while a rule-read signal
  is `not-enough-data` and fewer than K attempts were made.
  - Start with N = 2 and K = 3, so the re-runs come at continuations 2, 4 and
    6. Fetches measured at the first or second call land before the first
    re-run.
  - Both are org config, e.g. `routing.classifier.recheck: {every: 2, max:
    3}`.
- **Off the request path.**
  - The Nth continuation is forwarded first, on the pin as it stands.
  - Then the classifier runs on that continuation's body and writes the
    labels (and `attempts`) to the pin.
  - The next continuation reads them. A one-call lag costs less than adding
    about 0.9 s to each re-run.
- **Pin writes race.** Inheriting requests refresh the pin concurrently. The
  recheck write must not clobber a newer decision. Key it on the turn, or
  compare-and-set; this needs care in `pin_redis`.

### 4. The mid-turn re-decision

- A continuation that finds newly resolved labels on its pin decides, as a
  `User` turn does: `routing.resolve` with the resolved labels, against the
  incumbent (the model the turn is running on) and its cache.
- `arbitrate` does the rest:
  - a resolved `substantial` climbs at once;
  - a resolved `trivial` drops only if the saving outweighs rebuilding the
    cache on the cheaper model.

  The PR's contents usually arrive within the first two calls, while the
  context is still small, which is when a move is cheap. Late in a long turn,
  arbitration will mostly hold, which is right.
- The new decision writes the pin (model and labels). The rest of the turn
  inherits it.
- auto-routing.md §5's table gains a row: `Continuation` whose turn's labels
  just resolved → decide (arbitrated) → pins.
- `Subagent` lineages get the same treatment as the main thread.
- Recorded: a re-decision is a decision. Its row carries its route reason,
  `predicted_model`, and which attempt resolved it (a new column, for example
  `recheck_attempt`), so a replay can score mid-turn moves on their own.

### 5. Mining

- Mining labels a dataset's sessions with `router labels`
  (`crates/cli/src/labels.rs`): the gateway's own classifier, prompt and turn
  reading, called from `mining/src/tuneloop_mining/mine.py`.
- Segmentation (`mining/src/tuneloop_mining/segment.py`) split a session
  where `task_type` changed (decided 2026-10-28; the mining model cuts since
  segmenter 3). `not-enough-data` is "not labelled yet", never a type of its
  own: a turn's label is its last classification, and it counts toward no
  majority. As a type it made false splits at every pointer turn.
- `router labels` should follow the same procedure as live routing: classify
  the ask, then re-run at the same N and K over the turn's continuations.
  Datasets must slice where live routing would (task-mining decisions,
  2026-10-28).
  - **Except which signals keep a turn open** (changed 2026-11-04,
    decision 5 of dataset-builder.md, since deleted). Live routing re-runs only while a signal
    some rule reads is short. `router labels` re-runs while any `llm` signal
    is, and does so for an organization with no routing too. Mining splits
    on `task_type` and filters datasets on every label, whatever the rules
    read.
  - Put the schedule and the rendering in `crates/core`, so the gateway and
    `router labels` share them, as they already share the classifier.
- **Related open decision** (asked 2026-11-02, not yet answered): whether a
  frozen task takes the verifier's complexity, as enterprise does, or keeps
  the classifier's label beside it. This feature narrows that gap: the live
  label now sees the PR too.

### 6. Control plane

- The rules editor offers `not-enough-data` as a matchable value of every
  `llm` signal. The vocabulary endpoint serves it.
- The signals page shows it as reserved: listed, not editable.

## Measure first

Run these in order; the first gates turning on the second half of the work.

1. **Abstain rate.** Replay the new prompt over the corpus
   (`crates/core/examples/routing-replay.rs`). How often each signal says
   `not-enough-data`, on pointer turns and on all others. A high rate off
   pointer turns means the description is too loose. Compare against the
   run-to-run noise floor, as for any prompt change.
2. **Resolution.** On pointer turns, classify at continuations N, 2N, 3N with
   the new rendering. How many resolve within K, and how the resolved labels
   compare with the ask-only label and, where a task was mined, with the
   verifier's rating.
3. **Moves.** How many re-decisions change the model, in which direction, and
   arbitration's expected value for each.

## Order of work (one PR each)

1. **The value.** Schema, prompt line, validator reservation, the
   `not_enough_data` route reason, recording. No re-runs yet: such a turn
   takes its rule or the `default` list. Measure 1.
2. **Rendering.** The open turn's tool results in the classifier's view.
3. **Re-runs.** Pin state, the N/K schedule, off-path classification, the
   race-safe pin write. Measure 2.
4. **The mid-turn re-decision** through `arbitrate`, and the §5 table row.
   Measure 3.
5. **Mining**: last-label-wins and the same schedule offline.
6. **Control plane**: the rules editor and signals page.

Tests are written first and seen to fail, for product code. Run the check
scripts once at the end (`scripts/*-check.py`; build release first, since they
exec the binaries). Expect the routing-check timing assertion to flip between
0 and 1 ms now and then.

## Docs to update when it ships

- signals.md:
  - §2 (the reserved value);
  - §3 (the schema and prompt);
  - §8 (which signals keep a turn unresolved);
  - §9 (the row and pin fields).
- auto-routing.md:
  - §5's table;
  - the pin's recheck state;
  - the new route reason.
- session-analytics.md E7: mining's labels.
