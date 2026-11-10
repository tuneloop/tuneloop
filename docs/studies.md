# Studies: a rule, the sessions it touches, and a run of each under each config

Status (2026-11-09): design, not built. It covers pieces 2 and 3 of
[session-config-replay.md](session-config-replay.md), and piece 4 up to the
run. Grading, judging and results (pieces 5 to 8) come later.

- **One action.** A study is created with a number of sessions and its run
  settings. It then picks its sessions and runs them under every config, with
  no second step.
- **Built on drafts.** Every config is a routing draft
  ([draft-routing-configs.md](draft-routing-configs.md)).
- **A shorter pipeline.** Runs go session snapshot → harness layer → run.
  Task mining's later stages are not used.

## What a study is

- **A rule:** entries, each a `match` as a routing rule writes one, plus the
  candidate models for it. `planning: [opus, sol]` is the entry
  `{match: {task_type: [coding:plan]}, candidates: [anthropic/claude-opus-5-5, openai/sol]}`.
  It may also set **the default**, the list for every turn no rule decides,
  with candidates of its own: `everything else: [sonnet, opus]`. The shape
  mirrors a routing block:
  `{rules: [{match, candidates}], default: [candidates] | null}`. A study
  sets at least one entry, or the default.
- **A baseline:** the published routing, or one model for the whole session.
- **Sessions:** how many, and a range on session start. The study picks them:
  sessions in the range that the rule touches. There are no signal filters,
  since the rule decides which sessions it touches.
- **Run settings:** the simulated user's, the environment agent's and the
  grader's models, and how many runs go at once. They are the Run models
  dialog's, without effort.
- **Its configs:** every combination of the entries' candidates, each a
  routing draft, plus the baseline.
- **Its runs:** one per kept session and config, the baseline's included.

## The rule becomes configs

- **The base** is the published routing block at the moment the study is
  made. Every config is the base with the rule's entries put in place, so
  configs differ from the base, and from one another, only where the rule
  says.
- **A combination** picks one candidate per entry, and one for the default if
  the study sets it. Every combination is a config. Two entries with two
  candidates each make four. A default with two candidates on top makes
  eight.
- **An entry is put in place** like this:
  - If the base has a rule whose `match` is the entry's (the same signals and
    values, in any order), that rule's `models` becomes `[candidate]`.
  - Otherwise the entry is added as a rule, with `models: [candidate]`.

  The narrowest match still wins, so a narrower rule already in the base
  keeps its turns. A config is what publishing the rule would serve, which is
  the question a study asks.
- **An entry that overlaps a base rule without nesting in it** is refused by
  the validator (`AmbiguousRules`, `crates/core/src/routing.rs:1324`). The
  study is not made, and the error names both rules.
- **The default's candidate goes first in the base's default list:** `default:
  [candidate, …base default without it]`. It is not alone, because the
  default is the safe list. It takes every turn another list can't serve, and
  when nothing in it can serve either, the request goes to its first model
  anyway (`Routing::default_route`, `crates/core/src/routing.rs:2087`). A
  default of one small-window model would send long-context turns to a model
  that refuses them, and the run would break on the configuration rather than
  measure it. With the base behind it, the candidate takes every turn it can
  serve, and the safe list takes the rest.
- **A rule's candidate is one model**, so the rule's list has no fallback of
  its own. A turn it can't serve goes to the default, as any rule's does.
- **A combination equal to the base** is one where every rule's candidate is
  the model the base already names, and the default's candidate, if any, is
  already the base default's first model. It is the baseline when the
  baseline is the published routing. It is not made twice, and the dialog shows it as "same as
  baseline". With a one-model baseline it is a config like any other: the
  routing in prod, compared with the one model.
- **Limits:**
  - at most 8 configs besides the baseline;
  - at most 1,000 runs (sessions × configs, the baseline included), the same
    limit a replay run has on cells (`MAX_CELLS`).

  These are guards. Cost and combinations are still deferred work.

## Drafts

- **The base is always frozen as a draft** (`routing: null`, which copies the
  published block), even with a one-model baseline, because picking sessions
  compares each config with it. With the published-routing baseline, that
  draft is the baseline's config.
- **Each combination is a draft**, labelled for the UI:
  `planning: opus · implement: deepseek · default: sonnet`.
- **Nothing is written until every draft has validated.** `createRoutingDraft`
  splits into validating (the gateway call) and inserting. The study inserts
  its drafts, its configs and itself in one transaction, so one refused
  combination leaves no orphan drafts behind. The draft ids are drawn first,
  because the served id (`<model_id>-<id>`) is part of what is validated.
- **Cancelling a study retires its drafts.** A finished study keeps its own:
  its request rows name them.

## Picking sessions

The mining worker claims a `selecting` study with a lease, as it claims a
dataset, and works through it a few sessions at a time:

1. **Pick** sessions at random from `tr_mineable_sessions(org, since, until)`
   (`migrations/042_dataset_filters.sql:35`): session start in the range,
   rebuilt, and not synthetic. Only sessions whose `source` is a harness that
   replay runs are picked (`claude-code`, `codex`, `opencode`, `pi`), and none
   the study already picked.
2. **Label** their turns with
   `router labels --org … --sessions … --drafts <base>,<config>,…`. The
   labels come back as today, and for each turn, so does the list each
   draft's routing picks (`Routing::list_for`). The classifier and the
   routing are the gateway's own, so there is no second implementation of
   either to drift.
3. **Keep** a session when both hold:
   - some turn is routed to a different list of models under some config than
     under the base (compared as models, so a turn the default takes under
     both is touched when the study sets the default);
   - its start resolves (`start.resolve`, against the organization's mirror),
     because a session with no start can't be run.

   The session's touched turns over its labelled turns is its **exposure**,
   kept on its row.
4. **Queue its runs** at once, one per config. Runs start while picking goes
   on.
5. **Stop** at N kept sessions. If the range runs out first, the shortfall is
   stated (`short_reason`), or the study fails if it kept none.

Notes:

- **A turn with no labels** (a failed classification, or not enough data)
  takes the default under every config. So it counts as touched only when the
  study sets the default. A study that does will touch nearly every session.
- **Labelling spends the organization's classifier** on turns that no request
  labelled before. The study records what it spent.
- **`build_draft` moves to core** (`crates/gateway/src/reconcile.rs:451`), so
  `router labels` builds a draft's `Routing` exactly as the gateway serves
  it.
- **The `--drafts` answer is a key of its own** in `router labels`' JSON,
  present only when drafts are asked for. The pinned fixture
  (`mining/tests/fixtures/router_labels.json`) and the segmenter's reading are
  unchanged.
- **A publish while sessions are being picked** moves no config, since the
  base and the configs are frozen drafts. It can change the classifier that
  labels the rest, as it can while a dataset mines. That is the accepted
  classifier noise.
- **An organization that can't be labelled** (`router labels` answers
  `refused`) fails the study with the reason. The dialog checks for this
  first, so it only happens when a publish lands after creation.

## From a kept session to its runs

Every run goes **session snapshot → harness layer → run**, split between the
two loops the way task mining and replay split today:

- **The mining worker** claims a kept session's prep, as it claims a task's
  snapshot. It makes the session snapshot and the prep. It has to be this
  loop, because only the mining Deployment mounts the repo mirrors
  (`deploy/k8s/mining.yaml`) that a session snapshot's checkout is built
  from.
- **The replay loop** (`python -m tuneloop_mining replay`) claims a queued
  run once its session's prep is ready, as it claims a cell. It is held to
  the organization's `max_sandboxes` and the study's parallel setting, makes
  or waits for the layer, and runs.

- **The session snapshot, as today:** `image.session_snapshot`, claimed
  through `tr_session_snapshots` by its key (`worker._session_snapshot`). Two
  sessions that start the same way share one.
- **The harness layer, built directly on the session snapshot.**
  - `layer.ensure` takes a snapshot's `{key, ref}`, so it works unchanged.
  - There is one layer per session start and harness bundle. Every config and
    every repeat of a session that starts there shares it, so the image is
    byte-identical across arms, which is what a comparison needs.
- **The session's prep, made once and kept per session:**
  - `draft.draft` over the whole main thread, from its first user turn to its
    last, against the session snapshot. It gives:
    - the first message;
    - the simulated user's script (every later message, with the answers the
      developer gave);
    - the environment agent's captured calls.
  - The session's calls are classified first (`outside.classify`). Its
    findings are kept per session (`db.findings`), so a session that task
    mining already classified isn't asked again.
  - The test command is `prep.tests_of`'s guess from the checkout's root
    markers, with its baseline at the start. No verifier picks tests.
  - It is stored in the halves a cell reads (`replay/task.py`'s `sandbox` and
    `host`). It is keyed by session and prep version, not by study, so a
    session in two studies is prepped once.
  - Its task id is `ses:<session id>`. A cell's per-task tables
    (`replay_task_prep` for the tests and their baseline, `replay_env_cache`
    for the environment agent's decisions) then serve every run of the
    session unchanged.
- **The run** is the cell, with the session's prep in place of a frozen task:
  - no history, since it starts where the session started;
  - the session's own harness (`sessions.source`);
  - the config's served id as the candidate model, or the one-model
    baseline's model;
  - the simulated user and the environment agent on the study's models, named
    explicitly so that neither is routed by the draft;
  - as many agent runs as the session has user turns: the first message, then
    one per message in the simulated user's script. The simulated user may
    still end sooner. This replaces the cell's `MAX_RUNS` of 8.
  - generous time limits, since a whole session is longer than a task: 2
    hours per agent run (the cell's is 30 minutes) and a 24-hour sandbox (the
    cell's is 3 hours). Each is one constant. No session is dropped for its
    length. The lease stays at 3 hours: it is renewed after every agent run,
    so it outlasts any one run.

  - the verifier phase runs: the candidate's patch, and the tests on the
    final tree, which piece 5 hands the grader. The task grader does not run,
    because piece 6's session grader replaces it. Until then, a run is `ok`
    and ungraded.

  Per-run files are written as today. The candidate makes its own worktrees,
  branches and commits.

**Not used by studies:** task snapshots (`tr_snapshots`, `snapshot.run`), the
driver (`driver.py`) and the planner's steps (`plan.py`), `start_gate` and
`unlanded`, per-task packs (`image.needs_pack`), segmenting, and mining's
verify, fix and freeze stages.

- Far fewer images are kept, which shrinks the snapshot-retention follow-up.
- Rebuilding the session's git state was most of the driver's work, and most
  of the gaps in [replay-git-gaps.md](replay-git-gaps.md). Section 3 of that
  doc, the candidate's run, still applies.
- These stages stay in the code for the Benchmarks tab, which keeps working
  as it does. Nothing is deleted here.

## The cost estimate

The dialog shows it before anything is made:

- **Agents:** the mean `cost_usd` of the sessions that could be picked (in
  the range and in a replayable harness), × sessions × configs (the baseline
  included).
- **Support agents and grading:** the organization's means per cell from
  replay so far (`planningOf`, `replay.ts:183`), × runs. When it has no
  replays yet, the tile says so.

Touched sessions may run longer than the range's mean, so the study page
re-estimates from the kept sessions' own costs as they are picked, and shows
what has been spent.

## Storage: migration 049

Gateway ledger, as datasets and replay runs are: the control plane creates the
rows and the mining service works them. The migration is listed in
`MIGRATIONS` (`crates/core/src/store.rs`).

```sql
create table if not exists studies (
    org_id          text        not null,
    id              text        not null,
    label           text        not null,
    -- As authored: {rules: [{match: {signal: [value]}, candidates: [model]}],
    -- default: [model] | null}.
    rule            jsonb       not null,
    -- The published routing, frozen (routing_drafts.id). Every config is compared with it.
    base_draft_id   text        not null,
    -- Null: the base is the baseline. Otherwise the one model the baseline runs.
    baseline_model  text,
    sessions_wanted integer     not null check (sessions_wanted > 0),
    -- On sessions.started_at, as tr_mineable_sessions takes them.
    since           timestamptz,
    until           timestamptz,
    -- {parallel, grader, simulator, environment}: a replay run's, without effort.
    settings        jsonb       not null,
    -- selecting → running → done; failed; cancelled. Pieces 5 on add judging.
    status          text        not null default 'selecting'
                    check (status in ('selecting', 'running', 'done', 'failed', 'cancelled')),
    short_reason    text,
    error           text,
    -- What labelling the picked sessions spent: router labels' spent_usd, summed.
    select_cost_usd numeric     not null default 0,
    attempts        integer     not null default 0,
    claimed_at      timestamptz,
    created_by      text        not null,
    created_at      timestamptz not null default now(),
    finished_at     timestamptz,
    primary key (org_id, id),
    foreign key (org_id, base_draft_id) references routing_drafts (org_id, id)
);

-- What a study runs: the baseline and each combination.
create table if not exists study_configs (
    org_id   text not null,
    study_id text not null,
    id       text not null,
    role     text not null check (role in ('baseline', 'candidate')),
    -- Exactly one: a draft, or the one-model baseline's model.
    draft_id text,
    model    text,
    -- {rules: [model per entry, in order], default: model | null}. Null for the baseline.
    choice   jsonb,
    label    text not null,
    primary key (org_id, study_id, id),
    foreign key (org_id, study_id) references studies (org_id, id) on delete cascade,
    foreign key (org_id, draft_id) references routing_drafts (org_id, id),
    check ((draft_id is null) <> (model is null))
);

-- Every session a study picked, kept or not, so that none is picked twice.
create table if not exists study_sessions (
    org_id      text        not null,
    study_id    text        not null,
    session_id  text        not null,
    -- Null until labelled.
    kept        boolean,
    -- Why it wasn't kept: untouched, or its start would not resolve.
    dropped     text,
    turns       integer,
    touched     integer,
    picked_at   timestamptz not null default now(),
    labelled_at timestamptz,
    primary key (org_id, study_id, session_id),
    foreign key (org_id, study_id) references studies (org_id, id) on delete cascade
);

-- A session's prep (`draft.draft` over its main thread): the two halves a
-- run reads, made by its first run, for every study that runs it.
create table if not exists session_prep (
    org_id     text        not null,
    session_id text        not null,
    version    integer     not null,
    -- tr_session_snapshots.key: the start it is drafted against.
    snapshot_key text      not null,
    sandbox    jsonb       not null,
    host       jsonb       not null,
    test_cmd   text,
    baseline   jsonb,
    created_at timestamptz not null default now(),
    primary key (org_id, session_id, version)
);

-- One session run under one config, and what came of it: a cell's columns,
-- without a task.
create table if not exists study_runs (
    org_id          text        not null,
    id              text        not null,
    study_id        text        not null,
    session_id      text        not null,
    config_id       text        not null,
    harness         text        not null,
    status          text        not null default 'queued'
                    check (status in ('queued', 'running', 'ok', 'error', 'cancelled')),
    stopped_reason  text,
    seconds         real,
    agent_cost_usd  numeric,
    replay_cost_usd numeric,
    detail          jsonb       not null default '{}',
    blobs           jsonb       not null default '{}',
    error           text,
    attempts        integer     not null default 0,
    claimed_at      timestamptz,
    created_at      timestamptz not null default now(),
    started_at      timestamptz,
    finished_at     timestamptz,
    primary key (org_id, id),
    unique (org_id, study_id, session_id, config_id),
    foreign key (org_id, study_id) references studies (org_id, id) on delete cascade,
    foreign key (org_id, study_id, config_id) references study_configs (org_id, study_id, id)
);
```

## Control plane

### API

Every query is scoped by organization. Making and cancelling a study need
`canEditConfig`, since that makes and retires drafts. Reading needs
`canMineDatasets`, as the Benchmarks tab does.

- **`GET /api/studies/options?since&until`** returns:
  - the published signals a rule may name, each `llm` signal with its
    declared values (`publishedSignals`, `datasets.ts:345`);
  - the models offered, from `miningModels` (`sandbox.ts:149`), as Run models
    offers them;
  - the default run settings (`runOptions`' defaults);
  - how many sessions in the range could be picked, and their mean cost;
  - `planningOf`'s means;
  - `unready`, a sentence or null: nothing published, no routing, no
    classifier, no working Mining key, or no sandbox setup (`unreadyFor`).
- **`POST /api/studies`** takes
  `{label, rule, baseline: {routing: true} | {model}, sessions, since, until, settings}`
  and answers 201 with `{study}`.
  - It is a **400** when the body is malformed, when an entry's `match` fails
    `checkFilters` (`datasets.ts:377`: an `llm` signal takes only its
    declared values, and a header signal printable text), when the rule sets
    neither an entry nor the default, when a model is not offered, or when a
    limit is passed.
  - It is a **409** for an organization that is `unready`.
  - It is a **422** with the validator's errors, naming the combination
    refused.
  - It is a **503** when the validator is unreachable.

  None of these writes anything.
- **`GET /api/studies`** lists the studies for the list page.
- **`GET /api/studies/:id`** returns:
  - the study;
  - its configs, each with its served id, its label, and the model each
    entry took;
  - its kept sessions, each with title (`first_prompt`), harness, repo,
    start, turns, touched turns and its runs' statuses;
  - how many sessions were dropped, and why;
  - the spend so far, and the re-estimate.
- **`POST /api/studies/:id/cancel`** marks the study `cancelled`, cancels its
  queued runs (a running one stops at its next lease renewal, as a cell
  does), and retires its drafts.

### Pages

- **A tab of its own:**
  `{path: '/benchmarks-v2', label: 'Benchmarks V2', admins: true}` in
  `App.tsx`'s `TABS`.
- **Sub-routes by query, as `Benchmarks.tsx` does them:** `/benchmarks-v2`
  is the list, and `?study=<id>` is a study.
- **Built from the Benchmarks parts:**
  - `pages/benchmarks/parts.tsx`: `PageHead`, `Section`, `TableCard`,
    `StatusBadge`, `rangeText`, `sessionHref` and `POLL_MS`;
  - `components/ui`: `Dialog`, `MultiSelect`, `Seg`, `Tile` and
    `ConfirmButton`;
  - `ModelInput`.
- **Polling:** pages poll while a study is live, as `DatasetList` does.

**Studies list.** Columns: Name; Rule (`planning: opus | sol · implement:
deepseek`); Baseline (Published routing, or the model); Configs; Sessions,
as kept / wanted; Runs, as done / total; Spent; Status; Created. It has a
"+ New study" button.

**New study dialog:**

- **Name.**
- **Rule:** a row per entry, and "+ Add entry".
  - **When:** the dataset dialog's signal widgets. An `llm` signal is a
    multi-select of its declared values, and a header signal is a text field
    matched exactly.
  - **Try:** a multi-select of the models offered.

  Below the entries is an **Everything else** row, with Try alone. Left
  empty, the default stays the published one. If the When widgets are inline
  in `NewDataset.tsx`, they are lifted out so both dialogs share them.
- **Baseline:** Published routing, or One model with a model picker.
- **Sessions:** a count, and a range on session start. The range is the
  dataset dialog's control: presets, or a custom from–to. Beneath it: "312
  sessions started in this range".
- **Run settings:** Simulated user, Environment and Grader, each defaulting
  to the mining model, and Parallel runs. They are laid out as in Run models.
- **Preview:** the configs by label, with any that are "same as baseline"
  marked.
- **Tiles:** Configs, Runs, Agents, Support and grading, and Total.
- **The button:** "Start study · N runs".

**Study page:**

- **Header:** the name, status, rule, baseline and created date. Facts:
  - sessions kept of wanted, and sessions labelled;
  - runs done of total;
  - spent against the re-estimate;
  - the shortfall or the error, if there is one.
- **Configs:** Label, Served as, and the model per entry. The baseline is
  first.
- **Sessions,** the kept ones: Session (its first prompt, linking to the
  Sessions drawer), Harness, Repo, Started, Turns, Touched (as a count and as
  exposure), and a status per config. Beneath: how many were dropped, by
  reason.
- **Cancel.**

## Order of work

Test first throughout.

1. Migration 049, and `createRoutingDraft` split into validating and
   inserting.
2. Expansion: the rule and the base into configs, deduplicated against the
   base, with the limits. A pure function, in the store.
3. The control plane routes: options with the estimate's inputs, create (with
   every draft validated, then one transaction), list, read, and cancel.
4. `build_draft` to core, and `router labels --drafts`.
5. Mining: claim a `selecting` study, then pick, label, keep, resolve the
   start, queue runs, and stop.
6. The session's prep: `draft.draft` over the main thread, and the halves
   without the verifier's fields.
7. The session run: the replay loop claims a study run and goes session
   snapshot → layer → prep → cell. Results go to `study_runs`, and the study
   closes once its runs are final.
8. The Benchmarks V2 tab: the list, the dialog and the study page.

## Decisions (the user's, 2026-11-09)

- **One action:** creating a study starts its runs. The estimate comes from
  the mean session cost.
- **No verification step,** and runs go session snapshot → harness layer →
  run.
- **No signal filters.** The range is on session start.
- **Random among touched sessions.** Exposure is recorded, not picked on.
- **Agent runs: one per user turn,** with generous time limits. No session
  is dropped for its length yet.
- **The old code stays.** The Benchmarks tab and task mining are untouched.
- **A rule's candidate is one model,** not a fallback list.
- **A study can set the default** too. Keeping the base's default behind the
  candidate is my call; the reason is above.

## Out of scope

- The session grader, its inputs, the pairwise judge, and results with the
  chart: pieces 5 to 8.
- Running a candidate more than once, and combination pruning.
