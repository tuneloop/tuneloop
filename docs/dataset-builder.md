# The dataset builder: datasets filtered by signals

**Removed (2026-11-17).** The old Benchmarks tab, its datasets and task mining, and task replay runs were removed in favour of studies ([studies.md](studies.md)), whose tab took the Benchmarks name on 2026-12-01. No tables were dropped.

Status: **built** (2026-11-04), all four steps, on branch `dataset-builder`,
rebased onto main after `synthetic-traffic` (#115) merged. Part of
[session-analytics.md](session-analytics.md) E7 (Task Replay). It is the
builder's "plan of its own" that `task-replay.md` (branch
`task-replay-plan`) leaves to a separate document.

## Goal

"+ New dataset" should work the way enterprise's builder does
(`#/replay` → "+ New dataset"), with one difference: our builder can also
mine.

- **Filters on signals and a time range.** The person creating a dataset
  narrows it to some values of the organization's signals, for example
  `task_type: coding:plan` with `complexity: substantial, open-ended`, and to
  sessions started in a time range. Header signals count too, so an
  organization that defines `repo` as a header signal (`x-tuneloop-repo`) can
  filter by repo.
- **Frozen tasks first.** Tasks already frozen that match go in first,
  sampled as enterprise samples them.
- **Mining fills the rest.** Mining makes up the shortfall from sessions in
  the dataset's range, and only from candidates that match. When a round
  falls short, it mines again until the dataset is full or there is nothing
  left to mine.

## Where things stand

**Enterprise** (`~/projects/tuneloop-enterprise`, read-only reference)

- The builder is `apps/server/src/client/replay/builder.ts`, a modal that runs
  entirely in the browser:
  - It loads the whole pool from `GET /api/replay/pool`: every frozen v2
    task, with its type, complexity, repo and session
    (`packages/store/src/replay.ts` `pool()`), plus planning averages
    (`planning()`).
  - Filters are multi-selects for task type, complexity and repo. Each offers
    only the values present in the pool. There is no time range.
  - Size chips are 30/60/120/240/all, plus a number field, and **can't go
    above the pool**. Each chip shows the Elo interval it would give.
  - Tiles: Tasks, Gap interval, Slices with 10+ tasks, and Cost to run, plus
    "Cost for" model chips.
  - A sample table shows type × complexity, with the number of repos and
    sessions.
- The sample comes from `spread` (`apps/server/src/shared/replay.ts`). It
  groups tasks by type × complexity × repo and takes one from each group in
  turn, at most two per session, in a fixed hash order, so the same filters
  give the same sample.
- The client posts explicit task ids (`POST /api/replay/datasets
  {name, tasks}`). The server checks only that each id is a frozen v2 task.
- **It never mines.** Mining was a separate CLI run by hand.

**This repo**

- The form (`pages/benchmarks/DatasetList.tsx` `NewDataset`) is inline. It
  takes a name, a size, a window and one owner, and `POST /api/datasets`
  queues a `datasets` row.
  - The window is relative only: "Sessions from" 7d/30d/90d/All becomes
    `since = now − days`, with `until` null. `datasets.until` exists but
    nothing sets it.
- `mine.py` picks random sessions in the window until they hold
  `OVERSAMPLE` (2.5) times the size in candidates. The dataset then turns
  `ready`.
- **Every candidate of a picked session goes downstream.** The snapshot,
  draft, verify and fix claims all repeat one join: ready dataset →
  `dataset_sessions` → `tr_mining_candidates` under the dataset's question
  and segmenter. `add_to_datasets`, `attach_frozen`, `tr_task_progress`
  (039) and the control plane's counts repeat it too.
- **Frozen tasks reach a dataset only through its own sessions.**
  `add_to_datasets` runs on freeze and `attach_frozen` catches up in
  `worker.Tidy`. A task frozen from a session the dataset never picked never
  joins it.
- **A dataset that ends short stays short.** `close_datasets` marks it `done`
  once every one of its tasks has ended.
- **Mining resolves `not-enough-data` only where routing does.**
  - `router labels` re-runs a turn's continuations through
    `ClassifyWorker::recheck` (`crates/cli/src/classify.rs`).
  - It asks again only while `Routing::lacks_data` holds, which is true only
    for a signal some rule reads (`crates/core/src/routing.rs`).
  - It re-runs nothing at all for an organization with no routing
    configuration (`labels.rs`).
  - So a turn short of data on a signal no rule reads stays unlabelled. For
    `task_type` that means a missed split; for any other signal, a candidate
    that misses a filter on it.

## Decisions

Settled 2026-11-04:

1. **Top-up rounds.** When every task of a dataset has ended and it is still
   short, it goes back to mining for the shortfall, until it is full or its
   range has no session left to pick (see "Top-up rounds").
2. **Filters are signals only.** Every signal the published configuration
   defines can be filtered on, `llm` and `header` alike. A header signal such
   as `repo` (`x-tuneloop-repo`) therefore filters mining as well as reuse.
   There is no separate repo facet: for a session with no such header, the
   repo is known only once a snapshot has resolved its start against the
   mirror, too late to filter on.
   - **A header signal's values are typed, not picked.** It has no declared
     values and can take any number of them, so the dialog offers a text
     field rather than a list. Values are typed in full and matched exactly:
     no globs and no suggestions.
3. **No cap on tasks per session for mined tasks**, as today. Reused tasks are
   sampled by `spread`, which caps them at two per session as enterprise does.
4. **A time range.** Today's presets stay, and a custom from–to range is
   added. The range is on when the session started, as the session pick and
   the Sessions tab already use it. It limits reuse and mining alike.
5. **Mining resolves `not-enough-data` for every `llm` signal,** whatever the
   rules read and whether or not the organization routes. Live routing keeps
   its rule-read test: there, asking again only matters when it can change a
   route. In mining it changes the labels a task is split and filtered on.
6. **`synthetic-traffic` lands first** (it did, as #115). This plan takes
   its migration 041 and its rule, `s.synthetic is null` in place of the
   Mining-key exclusion, for the sessions it picks and the frozen tasks it
   reuses.
7. **No owner picker.** Today's "Whose" goes, and `POST /api/datasets` no
   longer takes `owners`. The `datasets.owners` column stays for the
   datasets that set it, and the session pick and the pool still honour it
   there. Nothing new sets it.

Defaults this plan takes (say if any is wrong):

8. **The time range limits reused tasks too.** One set of filters applies to
   both halves: a reused task's session must have started in the range.
9. **A frozen task matches on the labels it was frozen with.** `tr_tasks`
   doesn't record which question labelled it, and #114 changed every
   organization's question when it shipped, so requiring the current
   question would empty the pool after every republish. Values a republish
   renamed simply stop matching.
10. **The sample is chosen in the browser and posted as ids**, as in
   enterprise, so the reused half is the sample the person saw. The server
   checks every id against the dataset's filters.
11. **Cost estimates wait for replay.** "Cost for" and "Cost to run" average
    replay results, and there are none yet. Gap interval is shown at
    enterprise's default spread (`DEFAULT_SD`, 140 Elo), which is what
    enterprise shows before it has evidence too.
12. **"Add tasks" to an existing dataset is a follow-up**, not part of this
    plan.

## Design

### Labels: `not-enough-data` resolved for every signal (`router labels`)

- `ClassifyWorker::recheck` takes the signals to resolve instead of a
  `Routing`. `router labels` passes every `llm` signal of the published
  configuration.
- The schedule stays the organization's (`classifier.recheck`: every Nth
  continuation, at most K). `labels.rs` runs the re-runs whenever there is a
  classifier, routing or not.
- A continuation a live re-run already answered still counts as the
  attempt it was, with every label it gave: one classifier call answers
  every `llm` signal. Live routing stops asking again once its rule-read
  signals resolve, and mining carries on from the later continuations for
  the rest.
- This is a labelling change, not a segmenter change. A session is labelled
  again each time a dataset picks it, so candidates already cut get the new
  labels the next time their session is picked. Frozen tasks keep theirs.

### A dataset's filters

Gateway migration 042 (gateway ledger, like `datasets`; 041 is
`synthetic-traffic`'s; added to `MIGRATIONS` in `store.rs`):

- `datasets.filters jsonb`: `{signal: [values]}`. Null means every task. A
  task matches when, for every signal named, its label for that signal is one
  of the values listed. A task with no label for a filtered signal does not
  match: a turn still `not-enough-data` after its re-runs, or a Claude Code
  session that never sent `x-tuneloop-repo`.
- `tr_labels_match(labels jsonb, filters jsonb) returns boolean`, an
  immutable SQL function, is the one definition of "matches". The worker's
  claims, the views and the control plane all call it.
- `datasets.round integer not null default 1` and
  `datasets.round_started_with integer not null default 0` (tasks held when
  the round began), for top-ups.
- `datasets.short_reason text`: why a `done` dataset holds fewer tasks than
  its size.
- The range is the existing `since` and `until`. The API now sets both.

### Two views, so the filter is written once

- **`tr_dataset_candidates`**: a dataset's mined candidates. That is its
  sessions' `tr_mining_candidates` under its question and segmenter, where
  `tr_labels_match(c.labels, d.filters)`, with the dataset's status and
  creation time. The four claims, `tr_task_progress` and the control plane's
  counts read it instead of repeating the join. A candidate that matches no
  ready dataset's filter is cut and kept (`tr_candidates` is per session, so a
  later dataset reuses it) but never snapshotted.
- **`tr_dataset_pool`**: the frozen tasks a dataset may hold, each
  `task_key`'s latest freezing. That is the union of:
  - **its own candidates' tasks**, as before;
  - **any other frozen task in the organization** with all of these true:
    - `tr_labels_match(t.labels, d.filters)`;
    - its session started in `[since, until)` and is not synthetic;
    - when `owners` is set (only datasets created before this plan), the
      session ran on an owner's key.

  The first is not a case of the second (found while building step 2). A
  candidate is labelled under its dataset's question, while a task frozen
  under another question keeps that question's labels. So a dataset's own
  candidate can pass its filters even when the task frozen from it, for
  another dataset, would not. Without the first branch that task would wait
  at `freeze` forever and the dataset would never close.

### Creating a dataset (control plane)

- **`GET /api/datasets/pool?since=&until=`** returns three things:
  - **The frozen tasks in the range:** id, title, `task_type`, labels, repo,
    session, and session start.
  - **The published signals,** read from `org_config_versions.compiled.signals`
    at the active version. Each has its name and method, and an `llm` signal
    also has its declared values, in order.
  - **How many sessions in the range no dataset has mined yet,** so the
    dialog can say whether mining has anything to find.

  The client filters by signals itself, as enterprise's does.
- **`POST /api/datasets`** takes `since` and `until` (each optional;
  `until` absent means open-ended) in place of `days`, and no longer takes
  `owners`. It also gains two fields:
  - `filters`: only published signals. An `llm` signal takes only its
    declared values. A header signal takes any typed values, under the rule
    the gateway applies to the header itself (signals.md §7): trimmed, at
    most 200 characters, printable ASCII. A value the gateway would never
    record can never match.
  - `tasks`: the ids of the reused sample, at most `size`.

  In one transaction it inserts the `datasets` row, then `dataset_tasks` from
  `tr_dataset_pool` for those ids. If fewer rows go in than ids were posted,
  the request is a 400, because some id was not frozen, not this
  organization's, or did not match.
- **If the reused tasks fill the dataset,** it is `done` at once: no mining,
  and no `fingerprint`. Otherwise it is `queued` with `round_started_with`
  set to the reused count.
- **GitHub and sandboxes are required only if the dataset will mine.** Today
  every create without them is a 409. Now only a dataset with a shortfall
  needs them.

### Mining the shortfall (`mine.py`)

- **Target.** `need = size − held`. A round mines until the dataset's open
  candidates reach `ceil(need × factor)`. Open candidates are rows of
  `tr_task_progress` from `tr_dataset_candidates` that have not ended.
  - In round 1, `factor` is `OVERSAMPLE` (2.5).
  - In later rounds, `factor` comes from the dataset's own yield: its mined
    tasks held, divided by its mined candidates that ended. It is clamped to
    `[OVERSAMPLE, MAX_OVERSAMPLE]`, with `MAX_OVERSAMPLE` set at 10.
  - Candidates already dropped by an earlier dataset show as ended, so they
    don't count.
- **Which sessions are picked, in this order:**
  1. sessions in hand (picked by an attempt that didn't finish), as today;
  2. sessions already cut under the dataset's question and segmenter that
     have a matching candidate not yet frozen or dropped. They need no
     labelling and are known to match;
  3. random sessions in the range, as today.

  All three keep `synthetic-traffic`'s rule: no synthetic session.
  Labelling a session that live routing already labelled under the same
  question asks no model (`router labels` reuses `requests.signals`). Only
  the `not-enough-data` re-runs for signals no rule reads are new calls.

### Holding frozen tasks (`db.py`)

- **`add_to_datasets` (on freeze) and `attach_frozen` (in `worker.Tidy`)
  read `tr_dataset_pool`.** A ready dataset with room takes any matching
  frozen task it lacks, whichever dataset froze it, oldest first, at most one
  per `task_key`. Frozen tasks then flow between datasets that want the same
  slice, and a dataset mined after another reuses what that one froze.
- **`tr_task_progress` lists reused tasks too:** its mined candidates, plus
  the held tasks that are not among them, as stage `frozen`, status `frozen`,
  ended.

### Top-up rounds (`close_datasets`)

A ready dataset whose tasks have all ended:

- **Full:** `done`, as today.
- **Short, and this round added nothing** (`held = round_started_with`):
  `done`, with `short_reason` "round N added no tasks". This keeps a broken
  setup (say, every snapshot failing) from going through the whole range.
- **Short, and no session in the range is left to pick:** `done`, with
  `short_reason` "no sessions left in its range". The pick's `where` clause
  is shared with this check, so the two can't disagree.
- **Otherwise:** back to `queued`, with `round + 1`,
  `round_started_with = held`, `attempts = 0` and the lease cleared. The
  dataset claim takes it as it takes a new dataset.

With `until` null ("last 30 days", or a custom range with no end), sessions
that arrive later are available to later rounds. With `until` set, the range
is fixed, and once it is used up the dataset is done.

### The dialog (control plane)

This is enterprise's builder in the control plane's look. The inline panel
becomes a dialog; `components/ui` has no dialog yet, so a small one is added.

From top to bottom:

- Name.
- **Sessions started:** 7d/30d/90d/All presets, plus "Custom" with
  from and to dates (to may be left open).
- **One multi-select per published `llm` signal,** named after the signal,
  defaulting to all values, in declared order (task types in `typeOrder`).
- **One text field per header signal,** named after it and empty by default,
  which means any value. Each value is typed in full, and Enter adds it as a
  chip.
- **The tally:** "N frozen tasks match", and "S sessions in the range not
  mined yet".
- **Tasks:** 30/60/120/240 chips plus a number field. They are **not capped
  by the pool**: anything above it is mined. Each chip shows its Elo
  interval, as in enterprise.
- **Tiles:**
  - **Tasks:** "12 reused + 48 to mine".
  - **Gap interval:** ±Elo at the default spread, for the whole size.
  - **Slices with 10+ tasks:** over the reused sample, since what mining
    yields isn't known ahead.
  - **To mine:** about `need × 2.5` candidates, which is today's hint.
    Shown only when there is a shortfall.
- **The reused sample:** `spread` ported to `web/src/lib/spread.ts`. Its
  groups are the values of every published `llm` signal, plus repo, which for
  the default signals is enterprise's type × complexity × repo. Beneath it is
  a table of type × complexity (or the second `llm` signal, if there is no
  `complexity`), titled "Reused · R repos · S sessions".
- **The button:**
  - "Create dataset" when the pool fills it;
  - "Create and mine M" otherwise;
  - disabled, with the reason, when mining needs GitHub or sandboxes that
    aren't set up.

The datasets list and a dataset's page show its filters as chips, along with
its range. Their progress line reads "reused N", plus "round K" from the
second round on. A dataset that ended short shows its `short_reason`.

## Steps

Each step is a commit, tested red→green, on top of `synthetic-traffic`.

1. **Labels** (`crates/cli`: `classify.rs`, `labels.rs`).
   - **Tests:** a turn `not-enough-data` on a signal no rule reads, in an
     organization with routing and in one without, is asked again on its
     continuations and takes the later answer.
   - Live routing's rule-read test is unchanged, and its tests show it.
2. **Worker and schema** (migration 042, `db.py`, `mine.py`).
   - **Tests:**
     - `tr_labels_match`, including a missing label and a header signal;
     - no `tr_snapshots` row is made for a candidate the filter excludes;
     - attach takes a matching task frozen by another dataset, and refuses
       one outside the range or filter;
     - the three ways a short dataset can end (another round, nothing
       added, range empty);
     - round 2's factor comes from round 1's yield.
   - **Behaviour changes for datasets without filters:** they too reuse
     frozen tasks in their range, and they too top up when short.
   - **As built** (2026-11-04):
     - All four claims (snapshot, draft, verify, fix) read
       `tr_dataset_candidates`. So do `tr_task_progress`, which gains a
       `reused` column, and the counts mining stops on.
     - "Enough" counts only open candidates the segmenter cut, not the spans
       fixes made of them, as before.
     - The preferred sessions are those with a matching candidate that has no
       `tr_tasks` row and was not dropped at any snapshot, draft or verify
       version.
     - Built before `synthetic-traffic` landed, and rebased onto it. At the
       rebase, the picks and the pool took its `s.synthetic is null` in
       place of the Mining-key exclusion. Migration 042 follows its 041.
3. **Control plane API** (the pool endpoint, create with `since`/`until`,
   `filters` and `tasks`, counts through the views).
   - **Tests:**
     - a non-matching id, another organization's id, and an unpublished
       signal or undeclared value are each a 400;
     - a dataset the pool fills is `done` and needs neither GitHub nor
       sandboxes;
     - the pool never shows another organization's tasks (an isolation
       test).
   - **As built** (2026-11-04):
     - **Two SQL functions in 042, shared so there is one definition each:**
       - `tr_mineable_sessions(org, since, until)`: the sessions mining could
         pick. The worker's picks (`db._PICKABLE`) and the pool's "not mined
         yet" count both use it.
       - `tr_frozen_in_range(org, since, until)`: each task's latest freezing
         whose session started in the range. `tr_dataset_pool` and the pool's
         task list both use it.

       Each also leaves out sessions marked synthetic (041), so a task
       frozen from a replay is never reused. That rule lives only in these
       two functions.
     - **Published signals** come from the active version's
       `compiled.signals`. A version without them published the gateway's
       seed (`drop_defaults` leaves a seed-equal list out), so the
       organization's own signal rows are read instead. Those are the
       control plane's record of signals (signals.md §11). They can be ahead
       of what was published if someone edited them since.
     - **The order of checks in `POST /api/datasets`:** body, then range,
       then tasks against size, then filters. GitHub and sandboxes are
       checked only when the reused tasks leave the dataset short. The
       tasks are held in the same transaction as the insert, so a refused id
       creates nothing.
     - **The current inline form** sends `since` in place of `days` and has
       no owner picker. Step 4 replaces it.
4. **The dialog, and filters on the list and page.** `spread` gets unit tests
   ported from enterprise's `shared/replay.test.ts`.
   - **As built** (2026-11-04):
     - **New files:** `pages/benchmarks/NewDataset.tsx` (the dialog),
       `components/ui/dialog.tsx`, `components/ui/multi-select.tsx`
       (enterprise's `msSelect`), and `lib/spread.ts`. The last holds
       `spread`, `halfWidth`, `slices`, and `labelsMatch`, the dialog's
       preview of `tr_labels_match`. Its tests are ported from enterprise.
     - **"+ New dataset" no longer waits on mining's setup.** A dataset the
       frozen tasks fill needs none of it. When the size asks for mining,
       the dialog's footer names what mining needs and the largest size
       that only reuses.
     - **Range presets** count back from when the dialog opened, so the
       range holds still while it is open. A custom "to" date is
       inclusive: `until` is the next day's midnight.
     - **Looked at in a browser** against a seeded throwaway database: the
       filters, a typed repo, a custom range refetching the pool, a dataset
       the pool filled created and opened, and the list and page showing
       filters, range, reused, round and short reason.
     - **Not looked at:** creating a dataset that mines (the throwaway
       organization had no GitHub or sandboxes), and an organization whose
       published configuration names no signals.

## Exit

- **Signal filter:** a dataset filtered to one `task_type` value has no
  snapshot, draft or frozen task of another type.
- **Reuse:** a dataset whose filters match at least its size in frozen tasks
  is `done` on creation, with no `dataset_sessions` rows.
- **Top-ups:** a dataset short after round 1 mines a round 2. It ends at its
  size, or with a `short_reason`.
- **Header signal:** an organization with a header signal `repo` can create a
  dataset for one repo by typing its name. Its mined tasks all carry that
  label.
- **Time range:** a dataset with a closed range holds no task whose session
  started outside it.
- **Re-runs:** in an organization with no rule on `complexity`, a turn
  `not-enough-data` on `complexity` is re-run during mining.

## Known effects and open points

- **More classifier calls in mining.** Turns short of data on signals no
  rule reads are now asked again, up to K times each, at the organization's
  classifier price. That spend shows on the dataset as labelling spend, as
  today.
- **Filters use the classifier's labels, not the verifier's.** The verifier
  records its own reading of type and complexity, and nothing applies it
  (E7, "Verify").
- **Prod's frozen tasks are replays.** The 14 tasks `tds-3` froze come from
  enterprise replay sessions of 2026-10-09 to 10-22. `synthetic-traffic`
  doesn't mark past replays, so a range that covers those dates offers them
  for reuse.
- **Not planned:**
  - preferring uncut sessions whose live labels already match. This is only
    worth doing if a narrow dataset turns out to mine slowly;
  - "Add tasks";
  - cost estimates.
