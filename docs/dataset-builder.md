# The dataset builder: datasets filtered by signals

Status: **planned** (2026-11-04). Part of
[session-analytics.md](session-analytics.md) E7 (Task Replay). It is the
builder's "plan of its own" that `task-replay.md` (branch
`task-replay-plan`) leaves to a separate document.

## Goal

"+ New dataset" should work the way enterprise's builder does
(`#/replay` → "+ New dataset"), with one difference: our builder can also
mine.

- **Filters on signals.** The person creating a dataset narrows it to some
  values of the organization's signals, for example `task_type: coding:plan`
  with `complexity: substantial, open-ended`. Header signals count too, so an
  organization that defines `repo` as a header signal (`x-tuneloop-repo`) can
  filter by repo.
- **Frozen tasks first.** Tasks already frozen that match go in first,
  sampled as enterprise samples them.
- **Mining fills the rest.** Mining makes up the shortfall from sessions in
  the dataset's window, and only from candidates that match. When a round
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
    only the values present in the pool.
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

## Decisions

Settled 2026-11-04:

1. **Top-up rounds.** When every task of a dataset has ended and it is still
   short, it goes back to mining for the shortfall, until it is full or its
   window has no session left to pick (see "Top-up rounds").
2. **Filters are signals only.** Every signal the published configuration
   defines can be filtered on, `llm` and `header` alike. A header signal such
   as `repo` (`x-tuneloop-repo`) therefore filters mining as well as reuse.
   There is no separate repo facet: for a session with no such header, the
   repo is known only once a snapshot has resolved its start against the
   mirror, too late to filter on.
3. **No cap on tasks per session for mined tasks**, as today. Reused tasks are
   sampled by `spread`, which caps them at two per session as enterprise does.

Defaults this plan takes (say if any is wrong):

4. **The window and "Whose" limit reused tasks too.** One set of filters
   applies to both halves: a reused task's session must have started in the
   window, on an owner's key.
5. **A frozen task matches on the labels it was frozen with.** `tr_tasks`
   doesn't record which question labelled it, and #114 changed every
   organization's question when it shipped, so requiring the current
   question would empty the pool after every republish. Values a republish
   renamed simply stop matching.
6. **The sample is chosen in the browser and posted as ids**, as in
   enterprise, so the reused half is the sample the person saw. The server
   checks every id against the dataset's filters.
7. **Cost estimates wait for replay.** "Cost for" and "Cost to run" average
   replay results, and there are none yet. Gap interval is shown at
   enterprise's default spread (`DEFAULT_SD`, 140 Elo), which is what
   enterprise shows before it has evidence too.
8. **"Add tasks" to an existing dataset is a follow-up**, not part of this
   plan.

## Design

### A dataset's filters

Gateway migration 041 (gateway ledger, like `datasets`; added to
`MIGRATIONS` in `store.rs`):

- `datasets.filters jsonb`: `{signal: [values]}`. Null means every task. A
  task matches when, for every signal named, its label for that signal is one
  of the values listed. A task with no label for a filtered signal does not
  match. That includes a `not-enough-data` turn, which the segmenter treats
  as no label, and a Claude Code session that never sent `x-tuneloop-repo`.
- `tr_labels_match(labels jsonb, filters jsonb) returns boolean`, an
  immutable SQL function, is the one definition of "matches". The worker's
  claims, the views and the control plane all call it.
- `datasets.round integer not null default 1` and
  `datasets.round_started_with integer not null default 0` (tasks held when
  the round began), for top-ups.
- `datasets.short_reason text`: why a `done` dataset holds fewer tasks than
  its size.

### Two views, so the filter is written once

- **`tr_dataset_candidates`**: a dataset's mined candidates. That is its
  sessions' `tr_mining_candidates` under its question and segmenter, where
  `tr_labels_match(c.labels, d.filters)`, with the dataset's status and
  creation time. The four claims, `tr_task_progress` and the control plane's
  counts read it instead of repeating the join. A candidate that matches no
  ready dataset's filter is cut and kept (`tr_candidates` is per session, so a
  later dataset reuses it) but never snapshotted.
- **`tr_dataset_pool`**: the frozen tasks a dataset may hold. That is the
  latest freezing of each `task_key` in the organization, where
  `tr_labels_match(t.labels, d.filters)`, the session started in
  `[since, until)` and, when `owners` is set, it ran on an owner's key. A
  dataset's own mined tasks are a special case: they match by construction.

### Creating a dataset (control plane)

- **`GET /api/datasets/pool?days=N`** returns three things:
  - **The frozen tasks in the window:** id, title, `task_type`, labels, repo,
    session, session start, and the owner's user id.
  - **The published signals,** read from `org_config_versions.compiled.signals`
    at the active version. Each comes with its values: an `llm` signal's
    declared ones in order, and a header signal's distinct values on the
    window's requests (`record -> 'request_headers' ->> 'x-tuneloop-<name>'`).
  - **How many sessions in the window no dataset has mined yet,** so the
    dialog can say whether mining has anything to find.

  The client filters by owner and signals itself, as enterprise's does.
- **`POST /api/datasets`** gains two fields:
  - `filters`: only published signals, and for an `llm` signal only its
    declared values.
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
  3. random sessions in the window, as today.

  Labelling a session that live routing already labelled under the same
  question asks no model (`router labels` reuses `requests.signals`), so a
  narrow filter costs mostly time, not classifier spend.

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
  setup (say, every snapshot failing) from going through the whole window.
- **Short, and no session in the window is left to pick:** `done`, with
  `short_reason` "no sessions left in its window". The pick's `where` clause
  is shared with this check, so the two can't disagree.
- **Otherwise:** back to `queued`, with `round + 1`,
  `round_started_with = held`, `attempts = 0` and the lease cleared. The
  dataset claim takes it as it takes a new dataset.

`until` is null for windows like "last 30 days", so sessions that arrive
later are available to later rounds.

### The dialog (control plane)

This is enterprise's builder in the control plane's look. The inline panel
becomes a dialog; `components/ui` has no dialog yet, so a small one is added.

From top to bottom:

- Name.
- **Sessions from** (7d/30d/90d/All) and **Whose** (Everyone or one person),
  kept from today's form, since they now limit reuse as well as mining.
- **One multi-select per published signal,** named after the signal,
  defaulting to all values. `llm` values appear in declared order (task types
  in `typeOrder`), header values as seen in the window.
- **The tally:** "N frozen tasks match", and "S sessions in the window not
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

The datasets list and a dataset's page show its filters as chips. Their
progress line reads "reused N", plus "round K" from the second round on. A
dataset that ended short shows its `short_reason`.

## Steps

Each step is one PR, tested red→green.

1. **Worker and schema** (migration 041, `db.py`, `mine.py`).
   - **Tests:**
     - `tr_labels_match`, including a missing label and a header signal;
     - no `tr_snapshots` row is made for a candidate the filter excludes;
     - attach takes a matching task frozen by another dataset, and refuses
       one outside the window or filter;
     - the three ways a short dataset can end (another round, nothing
       added, window empty);
     - round 2's factor comes from round 1's yield.
   - **Behaviour changes for datasets without filters:** they too reuse
     frozen tasks in their window, and they too top up when short.
2. **Control plane API** (the pool endpoint, create with `filters` and
   `tasks`, counts through the views).
   - **Tests:**
     - a non-matching id, another organization's id, and an unpublished
       signal or undeclared value are each a 400;
     - a dataset the pool fills is `done` and needs neither GitHub nor
       sandboxes;
     - the pool never shows another organization's tasks (an isolation
       test).
3. **The dialog, and filters on the list and page.** `spread` gets unit tests
   ported from enterprise's `shared/replay.test.ts`.

## Exit

- **Signal filter:** a dataset filtered to one `task_type` value has no
  snapshot, draft or frozen task of another type.
- **Reuse:** a dataset whose filters match at least its size in frozen tasks
  is `done` on creation, with no `dataset_sessions` rows.
- **Top-ups:** a dataset short after round 1 mines a round 2. It ends at its
  size, or with a `short_reason`.
- **Header signal:** an organization with a header signal `repo` can create a
  dataset for one repo. Its mined tasks all carry that label.

## Known effects and open points

- **A complexity filter can under-match.** Mining re-runs a
  `not-enough-data` turn only when a routing rule reads that signal
  (classifier-not-enough-data.md, "Which signals count"; `labels.rs` re-runs
  only with routing configured). An organization with no rule on
  `complexity` keeps such turns unlabelled, and their tasks then miss a
  `complexity` filter.
- **Filters use the classifier's labels, not the verifier's.** The verifier
  records its own reading of type and complexity, and nothing applies it
  (E7, "Verify").
- **Prod's frozen tasks are replays.** The 14 tasks `tds-3` froze come from
  enterprise replay sessions of 2026-10-09 to 10-22. A window that covers
  those dates offers them for reuse.
- **The header-value query needs a timing check.** The pool endpoint's
  distinct scan of header values over a window of `requests` should be timed
  on prod's row counts before the dialog relies on it.
- **Overlap with the synthetic-traffic branch.** The `synthetic-traffic`
  branch (`x-tuneloop-synthetic`) changes the same pick query: mining stops
  excluding sessions by the Mining key. Whichever lands second rebases onto
  the other.
- **Not planned:**
  - preferring uncut sessions whose live labels already match. This is only
    worth doing if a narrow dataset turns out to mine slowly;
  - "Add tasks";
  - cost estimates.
