# Studies: a rule, the sessions it touches, and a run of each under each config

Status (2026-12-28): built in PR #143, merged 2026-11-10, and running in prod
since then. See [Implementation notes](#implementation-notes) for the calls
the design left open. It covers pieces 2 to 4 of
[session-config-replay.md](session-config-replay.md). Grading, judging and
results (pieces 5 to 8) are in [session-grading.md](session-grading.md),
built under AL-212. Built since, each in its section below:

- reusing runs (AL-245, #182), sessions chosen by hand (AL-258, #187),
  effort (AL-270, #201) and a run's progress (AL-268, #204), all 11-13 to
  11-16; a prep's progress (AL-274, #212, 11-17);
- on main with #196 (2026-11-20): studies of models alone (#205), adding to a
  study (AL-286, #216), the study's steps (AL-295, #230; AL-296, #231) and
  the live call list (AL-297, #232);
- each study's own grading and judging (#240, 11-20);
- Kubernetes sandboxes (#239, 11-27);
- Antigravity as a fifth harness (#292 to #295, migration 076, 12-09);
- the tab opened to every role, each study held to the sessions its maker
  may open (#297, 12-09);
- skipping long sessions when sampling at random (#364, migration 078, 12-28);
- sessions judged as their own runs end, behind due preps and runs
  (AL-368, 12-28).

Task mining and the old Benchmarks tab were removed in #213 (2026-11-17), so
studies are the only replay. The tab's pages were reworked in #290 and #299;
their layout is in [benchmarks-ux.md](benchmarks-ux.md), and this doc keeps
the decisions.

- **One action.** A study is created with its sessions (chosen by hand, a
  number to pick at random, or both) and its run settings. It then picks its
  sessions and runs them under every config, with no second step.
- **Built on drafts.** Every config is a routing draft
  ([draft-routing-configs.md](draft-routing-configs.md)).
- **A shorter pipeline.** Runs go session snapshot (with the harness image
  mounted) → run.
  Task mining's later stages were never used, and task mining is gone (#213).
- **Two paths** (#205, on main with #196 on 2026-11-20:
  docs/internal/local-session-import.md, piece 9 and Status, step 5). A whole-session
  study, models to try against a baseline model with no rule entries, runs
  each model as itself with no draft, needs no signals, classifier or
  published routing, and is the dialog's first form. A rule with entries, as
  below, is the advanced path.

## What a study is

- **A rule:** entries, each a `match` as a routing rule writes one, plus the
  candidate models for it. `planning: [opus, sol]` is the entry
  `{match: {task_type: [coding:plan]}, candidates: [anthropic/claude-opus-5-5, openai/sol]}`.
  It also sets **Everything else**, the default: the list for every turn no
  entry matches, with candidates of its own: `everything else: [sonnet, opus]`.
  The shape mirrors a routing block:
  `{rules: [{match, candidates}], default: [candidates]}`. Everything else is
  required; entries are not, so Everything else alone routes every turn to
  one model. An entry for all signals (a match that states nothing) is
  Everything else (AL-253): it takes every turn no other entry matches, so
  it is kept as the default, and Everything else then has no candidates of
  its own. Both at once, or two such entries, are refused.
- **A baseline:** the current routing, or one model for the whole session.
- **A base routing,** with a current-routing baseline only: the lists that
  baseline runs, `{default: [models], rules: [{match, models}]}`. It is the
  published routing's unless the study gives its own, for instance with
  subscription models swapped for Bedrock ones. The configs don't use it.
- **Sessions:** those chosen by hand (AL-258), and how many more to pick at
  random, with a range on session start. The study picks the random ones:
  sessions in the range that the rule touches. There are no signal filters,
  since the rule decides which sessions it touches. A chosen session runs
  wherever it started, touched or not ("Sessions chosen by hand"). Either
  part may be empty, not both.
- **Effort** (AL-270): the effort the baseline's runs start their harness
  at, and the one every candidate's do ("Effort", below).
- **Run settings:** the simulated user's, the environment agent's and the
  grader's models, each the organization's mining model unless set, and how
  many runs go at once (the organization's `max_sandboxes` unless set, at
  most 32). Effort is not one of them: it is each config's own.
- **Grading:** what its grader and judge are told and asked, a copy of the
  mining service's defaults with any criteria the user edited, fixed once the
  study is made ("Grading", below).
- **Its configs:** every combination of the entries' and Everything else's
  candidates, each a routing draft of its own, plus the baseline.
- **Its runs:** one per kept session and config, the baseline's included.

## The rule becomes configs

- **A combination** picks one candidate per entry, and one for Everything
  else. Every combination is a config. Two entries with two candidates each
  make four. Everything else with two candidates on top makes eight.
- **A config is exactly its entries plus Everything else** (AL-240): a rule
  per entry, `{match, models: [candidate]}`, in the rule's order, and
  `default: [Everything else's candidate]`. None of the published routing's
  rules are in it. A turn no entry matches goes to Everything else, harness
  prompts included (Claude Code's titles and security monitor), however the
  published routing sends them. So the arms of a study differ only where the
  rule says, and a config is what publishing the rule as the whole routing
  would serve.
- **A config with no entries is its one model** (#205, on main 2026-11-20):
  it runs as that model, as a one-model baseline does, with no draft, and
  its identity is `model:<m>`. One equal to a one-model baseline, at the
  baseline's effort, is left out, as one equal to the base is with a
  current-routing baseline; the baseline's model at another effort is a
  config of its own.
- **Nothing stands behind Everything else.** Its list is the one model, with
  no fallback. A request that model can't serve, such as a long-context turn
  past a small window, fails visibly, as it would if the config were
  published. Before AL-240 the base's default went behind it, which hid such
  failures and mixed in models the study never named.
- **A rule's candidate is one model**, so the rule's list has no fallback of
  its own. A turn it can't serve goes to Everything else, as any rule's does.
- **The block's other settings are the published ones**: `model_id`, the
  horizon, the switch threshold, the cooldown and the rest of the EV
  settings. With no routing published, a study with entries and a one-model
  baseline starts its drafts from `model_id: tuneloop-auto`, the other
  settings at their defaults (#291). Rank prices are written when the draft
  is validated, and `use_subscription_models_first` is off, as for every
  draft.
- **Two entries that overlap without nesting** are refused by the validator
  (`AmbiguousRules`, `crates/core/src/routing.rs:1351`). The study is not
  made, and the error names both rules.
- **The base routing is the baseline's alone.** With a current-routing
  baseline, the baseline runs the published routing block, with the study's
  lists in place of its default and rules when it gives them. The only use
  of giving them is swapping out models the Mining key can't be served
  (below). With a one-model baseline there is no base routing.
- **Every model a run routes on must be one the Mining key is served**
  (`miningModels`): each config's, the baseline's model, and the base's
  lists with a current-routing baseline. A study's runs call on that key
  alone. A provider that only passes the caller's own login through
  (`anthropic-subscription`) holds no credential to serve it with, so the
  gateway answers 403 for every turn routed there. Once a session has an
  incumbent, those turns hold on it through `target_unavailable` instead.
  The study is refused with a 400 that names each such model and where it
  sits: `anthropic-subscription/claude-opus-5-5 (default, rule coding:review)`.
  The candidates are offered models already, so in practice only the base
  is ever refused, and only when it is the baseline.
- **A combination equal to the base** has the base's default and the base's
  rules, in any order, each with the same models, and the baseline's effort.
  With a current-routing baseline it is that baseline, so it is not made
  twice, and the dialog shows it as "same as baseline". Since the base's
  default may name several models and a config's names one, few
  combinations are. At another effort it is a config of its own.
- **Limits** (`study-rule.ts`):
  - at most 8 configs besides the baseline;
  - at most 1,000 runs (sessions × configs, the baseline included,
    `MAX_STUDY_RUNS`), the limit task replay had on a run's cells;
  - a study made by someone below admin: at most 100 runs
    (`MAX_NON_ADMIN_STUDY_RUNS`), kept when sessions or configs are added
    to it later, and its maker has at most 2 studies selecting, running or
    judging at once (`MAX_NON_ADMIN_ACTIVE_STUDIES`, a 409) (#297).

  These are guards. Cost and combinations are still deferred work.

## Effort

A study sets two efforts (AL-270): the baseline's, and one that every
candidate runs at. Each is a rung, `low`, `medium`, `high`, `xhigh` or `max`,
or null for the harness's own default. The New study dialog starts both at
`high`.

- **Each config keeps its own** (`study_configs.effort`, migration 058). A
  run's claim reads it into the cell's settings, and the cell starts every
  agent run with it (`replay/harness.py`): `--effort` for Claude Code,
  `model_reasoning_effort` (and its subagents') for Codex, `--variant` for
  opencode, `--thinking` for pi, `--effort` for Antigravity's `agy` (#295).
  Claude Code's subagents are sent it too, and pinned Codex 0.166 sends
  `max` as given (both checked against a stub, 2026-11-16).
- **One rung for every harness, and for the whole run.** The harness asks
  every turn at it, whatever model the turn routes to, and the gateway
  rounds it to the rungs that model declares (`rung_for`). A custom
  provider's model declares none, so it gets the effort unrounded
  ([custom-providers.md](custom-providers.md)). A different effort per
  routed model would be routing's to set, not the harness's.
- **Efforts make no configs.** Candidates differ by what they route; the
  efforts only set how each config is asked.
- **The harness's own default isn't neutral,** which is why the dialog
  doesn't start there. With no `--effort`, Claude Code 2.1.318 sends
  `medium` for an id it knows as Claude (`bedrock/claude-opus-5-5`, a
  one-model baseline) and `high` for any other (every draft's served id).
  Before AL-270 a one-model Claude baseline ran at `medium` and its
  candidates at `high`. Codex gives every id its catalog default, `medium`.
- **A candidate at another effort than the baseline touches every turn**
  when picking (`pick.touch`), whatever it routes to: each turn is asked
  otherwise. A study of effort alone, Everything else on the baseline's
  model, picks from every session in its range.
- **It is part of a config's identity** when set (`|effort:<rung>`), so a
  run made at one effort is never reused for another. A config at the
  harness's own has the identity it had before, and still reuses runs made
  then.
- **Labels carry it:** `… · effort max`, and `Base routing · effort high`.
  The study, session and run pages show it that way, and the run page's
  settings show the effort the run was started with.

## Grading

A study keeps its own grading and judging (`studies.settings.rubrics`), made
when it is and fixed from then on, wording and weights alike. The user's calls
(2026-11-20):

- **It starts as the mining service's defaults.** The replay loop writes them
  to `mining_defaults` (`study_rubrics`, migration 070) as it starts:
  `{grading: grade.defaults(), judging: judge.defaults()}`. The control
  plane, whose image holds none of that code, offers them in New study and
  copies them into the study.
- **Grading** (`study/grade.py`): the rules every grader is told, the
  environment question, and the two rubrics, `session` (a session whose own
  calls changed files) and `session_answer` (one whose calls changed none).
  Each rubric is `{decisions: {weight}, cap: {criterion, label, value} | null,
  criteria: [{name, weight, question, na, items, labels: [{label,
  meaning}]}]}`. A criterion has 2 to 5 labels, best first, each valued by its
  place, evenly from 1 to 0 to two places (`rubrics.values`): 4 labels are
  1 / .67 / .33 / 0, as before.
- **Judging** (`study/judge.py`): the rules every judge is told, and each
  rubric's criteria, `{name, question}`. They have **no weights**: the judge
  picks a side for each, then an overall winner, and only that is rated.
- **The user edits the criteria, never the rules.** In New study's Grading
  section: each grader rubric's criteria (added, removed, reworded,
  relabelled, weighted), its decisions' weight and its cap, and the judge's
  criteria. The rules and the environment question are shown, not edited;
  whatever is sent for them, the study keeps the defaults'. The checks
  (`checkRubrics` in `study-rubrics.ts`, shared with the dialog): names in
  lowercase letters, digits and `_`, none shared, `decisions` not a grader
  criterion's; a question each; 2 to 5 labels, none shared, none `n_a`;
  weights 0 or more with one above 0; a cap on a criterion and label the
  rubric has, from 0 to 1. Edits while there are no defaults are a 409.
- **Each study's runs are graded by its own** (`run.py` puts its grading on
  the task's host; `grade.phase`), and scored by the rubric they were asked
  by, which `grade.json` carries (`score.check_grader`). **Its pairs are
  judged by its own judging** (`Judged.judging`, `Comparison.judging`).
- **What it changed is marked** (`changed: {grading, judging}`), for its
  Grading tab's "Default" or "Customized for this study" (#299). A study
  made before has none, and reads as the default.
- **Reuse follows the grading, not the judging** ("Reusing runs"). A
  comparison is reused only under the same judging: `judge.version` hashes
  the judging's rules and criteria the way it hashed the code's, so the
  defaults' comparisons are still read.
- **Studies made before a study kept its own are given the defaults once**
  (`db.note_defaults`, as the replay loop starts): their runs were graded and
  judged by them. The grading at `grade.VERSION` 2 is the defaults', checked
  2026-11-20.
- **`grade.VERSION` is for what the rubrics don't hold.** A change to the
  rules or the default criteria makes another copy, which ends reuse by
  itself.

## Drafts

- **The base is frozen as a draft with a current-routing baseline**, and that
  draft is the baseline's config. A one-model baseline has no base, and no
  draft is made for one (migration 054 lets `studies.base_draft_id` be
  null). Before AL-240 the base was always a draft, because picking compared
  each config with it.
- **Each combination is a draft of its own**, labelled for the UI:
  `planning: opus · implement: deepseek · default: sonnet`.
- **Nothing is written until every draft has validated.** `createRoutingDraft`
  splits into validating (the gateway call) and inserting. The study inserts
  its drafts, its configs and itself in one transaction, so one refused
  combination leaves no orphan drafts behind. The draft ids are drawn first,
  because the served id (`<model_id>-<id>`) is part of what is validated.
- **Cancelling a study retires its drafts.** A finished study keeps its own:
  its request rows name them.

## Picking sessions

The mining worker claims a `selecting` study with a lease, as it claimed a
dataset, and works through it a few sessions at a time:

1. **Pick** the sessions it was given by hand first, then sessions at random
   from `tr_mineable_sessions(org, since, until)`
   (`migrations/042_dataset_filters.sql:35`): session start in the range,
   rebuilt, and not synthetic. Only sessions whose `source` is a harness that
   replay runs are picked (`claude-code`, `codex`, `opencode`, `pi`, and
   `antigravity` since #295; `study/db.py` `HARNESSES`), and none the study
   already picked. A study made by someone below admin picks at random only
   from the sessions its maker may open, their own and, for a team lead,
   their team's at the session's start (`studies.settings.scope`,
   `study/db.py` `_pick_sql`; #297).
2. **Skip long random picks, then label** the rest. When `studies.max_messages`
   is set (15 by default under random sampling; null turns the cap off), a
   random pick whose main thread has more developer messages
   (`Document.turns` over `Document.asks`) than `max_messages` is dropped at
   once as `too_long`, before `router labels` is asked, and replaced by another
   random pick while the range has any left. Sessions chosen by hand ignore
   `max_messages`. The remaining sessions' turns are labelled with
   `router labels --org … --sessions … --drafts <config>,…`, the base's
   draft first with a current-routing baseline. The labels come back as
   without drafts, and for each turn, so does the list each draft's routing
   picks (`Routing::list_for`). The classifier and the routing are the gateway's
   own, so there is no second implementation of either to drift.
3. **Keep** a session when both hold:
   - some turn is routed to a different list of models under some candidate
     than under the baseline (`pick.touch`): the base's list for the turn
     with a current-routing baseline, or `[model]` with a one-model one.
     Lists are compared as models, so a routine implement turn the published
     routing already sends to Sonnet is touched by a Sonnet candidate against
     an all-Opus baseline. Every turn is touched when a candidate's effort
     isn't the baseline's ("Effort");
   - its start resolves (`start.resolve`, against the organization's mirror),
     because a session with no start can't be run.

   The session's touched turns over its labelled turns is its **exposure**,
   kept on its row.
4. **Queue its runs** at once, one per config. Runs start while picking goes
   on.
5. **Stop** once every chosen session is labelled and N random ones are
   kept. If the range runs out first, the shortfall is stated
   (`short_reason`, "2 of 5 at random: …" when it has chosen ones too), or
   the study fails if it kept none.

Notes:

- **A turn with no labels** (a failed classification, or not enough data)
  takes Everything else under every config. So it counts as touched when
  Everything else's model is not the baseline's list for it. Against a
  one-model baseline of another model, that touches nearly every session.
- **Labelling spends the organization's classifier** on turns that no request
  labelled before. The study records what it spent.
- **A study with no draft labels nothing** (#205): models alone
  against a one-model baseline. Each session's turns come from its document,
  every one touched, so its exposure is 1 and nothing is spent.
- **A draft's `Routing` is built in core** (`RoutingDraft::build`,
  `crates/core/src/store.rs:473`), the one definition the gateway serves it
  by (`build_drafts`, `crates/gateway/src/reconcile.rs:490`), so
  `router labels` builds it exactly as the gateway serves it.
- **The `--drafts` answer is a key of its own** in `router labels`' JSON,
  present only when drafts are asked for. The pinned fixture
  (`mining/tests/fixtures/router_labels.json`) was unchanged, and so was the
  task segmenter's reading until #213 removed it (`labels.py` reads it
  now).
- **A publish while sessions are being picked** moves no config, since the
  configs and the base are frozen drafts. It can change the classifier that
  labels the rest, as it could while a dataset mined. That is the accepted
  classifier noise.
- **An organization that can't be labelled** (`router labels` answers
  `refused`) fails the study with the reason. The dialog checks for this
  first, so it only happens when a publish lands after creation.

### Sessions chosen by hand

AL-258: a study can be given sessions besides, or instead of, those it picks
at random. The user's calls (2026-11-13): chosen sessions plus N at random,
N possibly 0; a chosen session the rule doesn't touch is run anyway; they are
chosen from a search list in the dialog.

- **Written with the study** (`createStudy`), in the same transaction: a
  `study_sessions` row each, `chosen` (migration 057) and unlabelled, as a
  random pick is before it is labelled. `studies.sessions_wanted` is the
  random ones alone, so it may be 0 (057 relaxes its check). Before 057 a
  study had no chosen sessions, so the old rows read the same.
- **Refused when a study can't run one,** with a 400 that names each and why:
  no such session (another organization's included, and, for a maker below
  admin, one they may not open: #297), not rebuilt yet, a replay's own
  (`synthetic`), or run in a harness replay doesn't run. These
  are `tr_mineable_sessions`' conditions and the harness check, without the
  range. Nothing is written.
- **Anywhere in time.** The range is the random picks' alone.
- **Labelled first** (`db.pick_sessions` hands back unlabelled chosen rows
  before anything else), so the classifier and `--drafts` see them as they
  see a random pick, and their exposure is recorded.
- **Kept touched or not.** Only a start that won't resolve (`no_start`)
  drops one, since then it can't run. An untouched one runs every config the
  same way as the baseline, which costs runs and shows as 0 touched turns.
- **Counted in the limits:** (chosen + random) × configs is at most the
  study's run limit (1,000, or 100 below admin: "Limits", above).
- **The read's `sessionsWanted`** is chosen + random, so "kept / wanted"
  still reads as before; `sessionsChosen` is the chosen count, and each kept
  session says whether it was chosen.

## From a kept session to its runs

Every run goes **session snapshot (with the harness image mounted) → run**,
split between the
two loops the way task mining and replay split:

- **The mining worker** claims a kept session's prep, as it claimed a task's
  snapshot. It makes the session snapshot and the prep. It has to be this
  loop, because only the mining Deployment mounts the repo mirrors
  (`deploy/k8s/mining.yaml`) that a session snapshot's checkout is built
  from.
- **The replay loop** (`python -m tuneloop_mining replay`) claims a queued
  run once its session's prep is ready, as it claimed a cell. It is held to
  the organization's `max_sandboxes` and the study's parallel setting, makes
  or waits for the organization's harness image, and runs.

- **The session snapshot, as task mining made it:**
  `image.session_snapshot`, claimed through `tr_session_snapshots` by its
  key (`worker._session_snapshot`). Two sessions that start the same way
  share one.
- **The harness image, mounted into the session snapshot's sandbox**
  (AL-284, [sandbox-images.md](sandbox-images.md)).
  - Made once per organization, provider and harness bundle, when a study
    starts (`harness_image.prebuild`, while its sessions are prepped); a run
    that finds none makes it then.
  - Pulled on Docker and Kubernetes: the image CI publishes for the bundle
    (`ghcr.io/tuneloop/harness`, AL-288). Docker builds it from
    `replay/harness.Dockerfile` only when the pull fails; Kubernetes, which
    has no image builder, only pulls. Modal builds it in the organization's
    workspace (`harness_image.PULLS`, `BUILDS`).
  - Every config and every repeat of a session starts from the same snapshot
    with the same harness image, so the sandbox is byte-identical across arms,
    which is what a comparison needs.
- **The session's prep, made once and kept per session:**
  - `draft.draft` over the whole main thread, from its first user turn to its
    last, against the session snapshot. A user turn is one the developer sent
    something in (`Document.asks`): a Claude Code background task's event,
    which older rows record as a `user` turn, is part of the turn before. It
    gives:
    - the first message;
    - the simulated user's script (every later message, with the answers the
      developer gave);
    - the environment agent's captured calls.
  - The session's calls are classified first (`outside.classify`). Its
    findings are kept per session and version (`db.findings`), so a session
    already classified isn't asked again.
  - The test command is `prep.tests_of`'s guess from the checkout's root
    markers, with its baseline at the start. No verifier picks tests. For
    now a study's runs run no tests (`SESSION_LIMITS.tests`, AL-277), so
    none is guessed or measured.
  - It is stored in the halves a cell reads (`replay/task.py`'s `sandbox` and
    `host`). It is keyed by session and prep version, not by study, so a
    session in two studies is prepped once.
  - Its task id is `ses:<session id>`. A cell's per-task tables
    (`replay_task_prep` for the tests and their baseline, `replay_env_cache`
    for the environment agent's decisions) then serve every run of the
    session unchanged.
  - Its reference, below, made last. A replay that can't finish (a sandbox
    failure, `snapshot.RunError`) fails the prep, which is tried again, as
    any prep failure is.
- **The run** is the cell (`replay/cell.py`), the engine task replay ran,
  with the session's prep in place of a frozen task:
  - no history, since it starts where the session started;
  - the session's own harness (`sessions.source`);
  - the config's served id as the candidate model, or the one-model
    baseline's model;
  - the simulated user and the environment agent on the study's models, named
    explicitly so that neither is routed by the draft;
  - as many agent runs as the session has user turns: the first message, then
    one per message in the simulated user's script, and a run for each of the
    simulated user's answers besides, so an answer never takes a later
    message's run nor goes unsent after the last (AL-243). `ANSWERS_BLOCKED`
    bounds the answers, and `(turns) × ANSWERS_BLOCKED` the runs. The
    simulated user may still end sooner. This replaced a task cell's 8 agent
    runs. A candidate that finished and only offers more (a PR, a deploy,
    more changes) is not answered: the simulated user moves on or ends.
  - once no message is left, the final decision reads both sessions
    (AL-264). It may nudge a candidate that has changed nothing where the
    session did, once, and send a message it skipped earlier once that
    message applies. It ends only when neither applies and the candidate
    isn't waiting on the user (`docs/internal/task-replay.md` §5.4).
  - a candidate blocked on its environment (a branch, a credential, a tool
    the sandbox lacks, which nothing the user said supplies) is ended by the
    simulated user (`blocked`), or by the cell after its third answer in a
    row to one message (`cell.ANSWERS_BLOCKED`, unsent). Either way the run
    stops with a reason starting `blocked:` (AL-214). Before, 826f2adf's
    candidate asked about its missing branch for all 13 of its agent runs.
  - a run whose support (the simulated user and the environment agent) has
    spent more than $100 stops before its next decision with a reason
    starting `support spend:`, and is graded on what it did
    (`cell.SUPPORT_CEILING_USD`, AL-220). In the second study, one
    candidate's support cost $182.61 beside its own $34.88. The ceiling is
    never measured against the candidate's own spend: that stopped only
    candidates cheaper than their support, so the comparison graded them on
    less of the session than the run beside them.
  - generous time limits, since a whole session is longer than a task: 2
    hours per agent run (a task cell's was 30 minutes) and a 24-hour sandbox
    (a task cell's was 3 hours), in `cell.SESSION_LIMITS`. A kept session
    runs to completion whatever its length (random picks above the study's
    message cap are skipped at pick time). The lease is 4 hours
    (`STUDY_RUN_LEASE_S`): it is renewed after every agent run, so it
    outlasts any one run.

  - the verifier phase runs: the candidate's patches, and the tests on the
    final tree, which piece 5 hands the grader. For now it takes the patches
    only (AL-277): the grader is told the tests weren't run. The session
    grader runs in place of the task grader, which #213 removed
    ([session-grading.md](session-grading.md)).

  Per-run files are written as a task cell's were. The candidate makes its
  own worktrees, branches and commits.

### The session's reference

What a run is graded against (the user, 2026-11-10): the prod session's own
changes, rebuilt by replaying its calls. It replaces comparing each run with
a fresh re-run of the original. The prep (`study/prep.py`'s `reference`)
runs the snapshot step task mining used (`snapshot.py`) over the **whole
main thread**:

- `build_plan` over the span the prep already drafts, from its first turn to
  its last, from the session's start. Every call replays in order: shell
  commands with their `cd`s, worktrees, edits and reads, so each edit lands
  in the directory the session made it in.
- `image.needs_pack` and `snapshot.run` from the session snapshot. There is
  no "before" phase: the session starts where the snapshot does. Nothing is
  snapshotted after the replay (`task_image=False`), because a run starts
  from the session snapshot.
- `snapshot.verdict` with no task type: **a patch per branch the calls
  moved** (AL-219, 2026-11-11; AL-211 had one per checkout, which lost work
  on a branch the checkout left and folded stacked branches together). The
  driver follows every branch through the run (`Trees.follow`) and writes one
  per branch, and per checkout with a detached HEAD (`write_patches`:
  `patch-<n>.patch`, labelled in `task.json`'s `patches`), the most changed
  first. A branch ends at the tree of the checkout that has it, its
  uncommitted work included; else at its tip; deleted, at its last tip. It
  is diffed from where the session's own commits on it begin (`own_start`):
  `made`, the commit it was made at (its own reflog, which outlives a
  worktree removed and added again); `start`, its tip when the session
  started; or `upstream`, a commit from origin it took in later (a merge, a
  pull, a rebase), since what came from origin is not the session's work.
  A stacked branch that also merged a moved origin/main has both, on two
  lines: it is diffed from the two merged (`git merge-tree`; the base alone
  when they conflict). What a checkout held uncommitted at the start (an
  install's leftovers) is laid over the base, so it is no branch's. Each label has its checkout
  (null for a branch no checkout has), branch, `from`, `base`, files, and its
  own landing evidence (`snapshot.evidence`). Patches are kept whatever the
  session's labels; task mining kept one only for its code types, of one
  checkout. A session that changed nothing gets an empty
  reference saying why (`empty`). Each label also names its repo (`repo`): a
  session's other repos are checkouts too (below), and each patch's landing
  evidence and coverage come from its own repo's mirror.
- Each fetch takes origin as it stood at its own call (`build_plan(reference=
  True)`, AL-218): a reference is the session's own replay, so a worktree it
  made late from origin/main starts with what was merged meanwhile. A
  candidate's plan keeps the clamp to the start.
- **Coverage** (`snapshot.coverage`, AL-222): the other way from landing, how
  much of what the session's branches changed on GitHub in its time the
  reference holds: each branch as GitHub had it at the session's end, its
  first-parent commits from the session's time down to the default branch's
  own line, each run between merges diffed whole, a line stacked branches
  share counted once. Below 0.7 it is flagged `uncovered`; the figure is in
  the summary (`coverage`).

Each patch goes to the blob store. `session_prep.reference` (migration 050)
keeps `{patches: [{checkout, branch, from, base, files, patch_blob,
evidence, files_without_evidence}], empty, flags, summary}`, the summary as
`tr_snapshots` keeps it (steps by kind and status, first divergences,
seconds). The run's own patches (`changes.py pick`) are kept the same way,
a patch per place, since AL-212. `steps_blob` (AL-282) is every step's
record as the driver logged it, a JSON line each, a shell step's with its
whole command (`snapshot.step_log`): its seconds, the files it changed
(`changed`), the branches it made, moved or deleted and where it left HEAD
(`refs_moved`), and the shell's folder after it (`cwd`). It is kept so that
where a reference's time goes, and which commands change nothing, can be
measured later. Since 2026-11-28 each step's record also holds the lines it
changed (`lines`, hashed), from which each line of the patches gets the step
that wrote it ([artifacts.md](artifacts.md) §5).

**Every session's reference, and a study's reuse of it** (2026-11-28,
[artifacts.md](artifacts.md) §5). The mining service now makes the same
reference for every recent session, not only the ones a study keeps, on
sandboxes no study is waiting for (`session_references`). A study's prep uses
a current one (the same `REFERENCE_VERSION` and document) instead of replaying
the session again, and a reference a prep makes itself is kept as the
session's too.

**Gates are flags, never drops.** Every kept session is run. Each condition
that drops a task is recorded as a flag `{kind, why, …}`, with what it found:

- `misfit`: the session's own reads or edits that don't fit the tree before
  it wrote the file (`start_gate`'s), in any checkout the replay saw, with
  the steps;
- `diverged`: its own steps that diverged in any of its checkouts, with the
  steps;
- `unlanded`: too few of its changed lines, over every patch, are in a
  commit within 14 days (`unlanded`), with the share and the line count;
- `unreplayable`: calls the plan can't replay, which `build_plan(…,
  skip=True)` leaves out and lists rather than dropping the session: some
  Codex programs and calls (`_unread`, `write_stdin` that types input), and
  the calls of a subagent in a worktree of its own. The rest still replays.
- `still_wrong` and `start_missing`, the other start gates task mining had,
  can't fire with nothing before the session, but are kept as flags if they
  do.
- `missing_ref` (AL-214), a session's own: refs its git commands named that
  the snapshot lacks, from git's own words when a command that succeeded when
  recorded fails replayed (`snapshot.missing_refs`), with the steps. It
  catches the branches the mirror can't recover from pull requests
  (`docs/internal/replay-git-gaps.md` §1): never pushed, or deleted with no pull
  request.

A flag lists at most 12 steps. `verdict` still drops a task on any flag, but
since #213 only a study's prep calls it, with no task type.

**Baseline from task snapshots in prod:** 63 ok, 36 dropped (14 misfit, 9
unlanded, 7 diverged, 4 still wrong, the rest unreplayable calls). The 18
start failures came from replaying the steps before a task, which a whole
session doesn't have, so they should be rarer here. The flags will show it.

**Not used by studies:** task snapshots (`tr_snapshots`, the snapshot taken
between the phases), per-task spans and segmenting, and mining's verify, fix
and freeze stages.

- Far fewer images are kept, which shrinks the snapshot-retention follow-up.
- The driver and the planner are used once per session, for the reference.
  Section 3 of [replay-git-gaps.md](replay-git-gaps.md), the candidate's run,
  still applies.
- These stages stayed in the code for the Benchmarks tab, until it was
  removed (#213, 2026-11-17).

### The session's title

A kept session gets a short title (AL-216), written by the mining model. It
is shown on every page that shows the session: the Sessions list and drawer,
and the study, session and run pages.

- **Its own claim in the mining worker** (`title_one`), not part of the prep.
  So a title shows up before the snapshot and the reference are done, a
  failed prep doesn't leave the session untitled, and the sessions of studies
  that have already ended get titled too. It claims a session some study
  kept, the newest study first, in an organization that has chosen its
  mining model. It is tried up to three times.
- **What the model reads:** the session's conversation from its main
  thread's first turn (`decisions.conversation`), each agent reply cut to
  600 characters and the whole cut in the middle to 12,000. One low-effort
  call (`titles.of_session`), with the prompt task titles used
  (`titles.write`), reworded for a whole session.
- **Kept in `session_titles`** (migration 052), beside `sessions`, since the
  gateway's rebuild owns that row. The row is also the claim: its `title` is
  null while a try is under way. `produced_by` names the prompt's version.
- **Read through `sessionTitle`** (`store/sessions.ts`): the title, else the
  first prompt. Every reader also returns `firstPrompt`, which the pages show
  on hover. The Sessions search matches either.
- **Not done:** sessions no study kept get no title; a session still going
  when it was titled keeps that title.

### The developer's images and files

A screenshot the developer pasted reaches the run as a file in the sandbox
that the message points at (AL-215). The candidate reads it with its own
tools, so this works in every harness and needs nothing of the harness's
input format.

- **The document keeps a marker** (`crates/core/src/session/attachment.rs`,
  PARSE_VERSION 8): an `image` or `document` block with its media type and
  the sha256 of its bytes, never the bytes. Messages' `image` and `document`
  blocks and Responses' `input_image` and `input_file` parts are read alike.
  One sent by URL or file id has no hash. A marker is not part of what a
  message is found by, so a client that stops re-sending an old image doesn't
  read as a rewind.
- **The prep fetches the bytes** (`study/prep.attachments`, prep VERSION 7)
  from the captured request that carried the message (the event's
  `requestId`), by hash, whatever the wire spelled them as. It puts them in
  the blob store, whose name for them is the same hash. The first message's
  go in the sandbox half (`input_attachments`), a later message's on its
  script entry (`attachments`): `{type, media_type, blob}`, `blob` null for
  one no request held.
- **The run writes each one** at `/tr/attached/<hash>.<ext>`
  (`replay/attachments.py`) when its message is sent, never before, since
  until then it is the session's future. Each `[Image #N]` mark in the
  message is pointed at its file (`[Image #1: /tr/attached/….png]`). One no
  mark names gets a line of its own, so an image-only message is
  `[Image: …]`. One the replay doesn't have says `not available`.
- **An image-only message is a turn:** `Document.asks` keeps it, the script
  has its entry, and the simulated user is told the message carried images
  it can't see, which go with the message whether it sends or rewrites it.
- **The grader and the judge** get every one of the session's attachments at
  the same paths, and `session.txt` points at them
  ([session-grading.md](session-grading.md)).
- **Not done:** the simulated user and the environment agent never see the
  images.

### The session's other repos

A session can use repos besides the one it started in: read one to port
from it, run its scripts or tests, change it (AL-223; d2d481d9 ported
tuneloop-enterprise's replay into tuneloop-router with scripts that opened
enterprise's files). Each such repo the organization mirrors is a checkout
of its own everywhere the session is replayed; the start's repo stays the
primary.

- **Found from the session's calls** (`start.others`): every path a call
  names outside the start's checkout (a file tool's, a working directory,
  the paths in a command and in a script it runs inline, and the folders
  its `cd`s and `git -C`s go to, a relative one from where the call ran:
  `rules.folders`). A folder the shell expands (`git -C $w`, `cd $(…)`),
  and a relative one after a `cd` to it, names nothing: the recording
  doesn't say where it went (AL-234). The shallowest
  folder below the home folder named like a mirrored repo other than the
  start's, that holds the folder or a file the session named in it, is that
  repo. It is checked out at its default branch where it stood when the
  session started (`guessed`), unless the session's own Reads of it fit
  another commit (the developer's copy was behind): then the first of its
  anchors over all the session's calls (`plan.anchored`). That is decided
  before the snapshot is made, so the snapshot, the reference and every run
  start the repo at the same commit. A later anchor (a pull in another repo)
  is not applied.
- **The session snapshot holds it** (`image.session_snapshot`), at the
  session's path for it, installed and tagged `start` as the start's is. Its
  installs run first, so the start's toolchain is the one left as the
  default. The snapshot's key names the other repos; a session with none
  keeps the key it always had.
- **Its paths are the project's:** classify-calls, drafting and the
  environment agent take them as inside the sandbox, so reads, scripts,
  builds and edits there run for real instead of being played back.
  Classify-calls' VERSION 2 asks every call again, since a call it found
  outside before may read a repo that is now a checkout. A run's
  sandbox lists each checkout with its own repo.
- **The reference** resets each checkout to that commit. A fetch, pull or
  push that runs in another
  repo (by its `-C`, the `cd`s before it on its line, its working directory)
  is left out and listed (`unreplayable`): the offline fetch and push take
  the start repo's branches. A bare `git fetch` after a `cd` there in an
  earlier call isn't caught, since the planner doesn't follow a shell's
  folder across calls.
- **A run's work there** is the candidate's too: `changes.py` records,
  follows and picks every repo's places, ranked together, each labelled with
  the repo its `origin` names; agent.patch, where the tests run, is still the
  start repo's. An other repo's bases go in `bases.<owner>.<name>.bundle`.
  The grader and the judge name each place's repo when there are several,
  and the judge adds each place's worktree from its own repo's checkout.
- **A repo no mirror holds** is flagged `unmirrored_repo`, with its folders:
  one below the home folder the session ran git in (`git -C <dir>`,
  `cd <dir> && git …`, a Codex `workdir`), since a plain read doesn't say a
  folder is a repo, and scratch space (`/tmp`) is no developer's repo. Its
  reads stay outside-file reads, as before.
- **A worktree of the start's own repo, made before the session** (AL-230),
  is a checkout too: a sibling such as `../repo-x` that the developer works
  in from the main checkout (26abd7a1 did all of PR #141 in one an earlier
  session made). It is a folder a `git worktree list` of the start's checkout
  names, or one below the home folder where a `git push`, `git fetch` or
  `git pull` printed the start repo's remote (`To github.com:org/repo.git`,
  `From …`) and no other, from a call that ran them in that folder alone. A
  folder's files are no evidence: any repo can hold a `README.md`. A push
  from a folder below the worktree's root takes that folder for its root.
  One inside the start's checkout (Claude Code's `.claude/worktrees/<name>`)
  counts only when a listing names it, since every folder there prints the
  start's remote. The snapshot's `start` tag and the driver's trees of a
  checkout leave out the worktrees inside it, which `git add -A` would take
  for embedded repositories where the repo doesn't ignore them.
  It is on the branch git's own
  output first showed it had (the listing, or a `git status` there and
  nowhere else on its line), where that branch stood when the session
  started; else at the commit the listing showed (a detached HEAD, or a
  branch GitHub never had by that name). Then `plan.anchored`, as for
  another repo. The snapshot makes it from the start's checkout once that is
  in (`git worktree add -B <branch>`, `--detach` without one) and installs
  it, but tags nothing there: a repo's worktrees share their tags. The plan
  resets it like any checkout, and its fetches and pushes are the start
  repo's, taken offline. A run's sandbox lists it with the start's repo, and
  `changes.py` finds the candidate's work there as a worktree of the home
  repo. Classify-calls' VERSION 3 asks every call again. One git showed no
  branch or commit of stays flagged `unmirrored_repo`.
- **A worktree the session made** (`git worktree add ../x`, or Claude Code's
  EnterWorktree) is its own: the replay makes it as the session did, so it
  is neither laid in nor flagged.
  One the session used before its own add (removed and made again) was
  there at its start.
- **Left as it was:** a second checkout of the start's own repo elsewhere
  (a folder named like it outside its root) is no other repo.
- **Known gap: classify-calls' cache is per session and VERSION, whatever
  the checkouts** (`tr_call_classes`). Every prep of a session finds the
  same checkouts, unless the organization starts mirroring another repo
  between two preps; then a call reading it keeps the answer it was given
  before. Until #213 the cache was shared with task mining too, so a session
  in both a dataset and a study could have a call reading another repo kept
  as a recording in the study's runs, or left unrecorded in task replay's.

### Files a checkout ignores

A snapshot is made from git, so it lacks every file a checkout ignores or
never tracked. A run's read of one is local, so it finds nothing. This
developer keeps handoffs in gitignored `.claude/experiments/<topic>/`, and
"implement the design from …/HANDOFF.md" is a usual first message
(d980b8e6 stopped `blocked` asking for it, AL-235).

- **Recorded when the session found it there** (`draft.start_files`): a
  file in a checkout that git lacks at the commit it started on
  (`study.prep.untracked_of`, per checkout from its own mirror; a commit the
  mirror lacks says nothing is) whose first call by name is a read that
  worked. Its reads (Read, and a plain shell read of an absolute path) and
  the writes to it after them are captured as an outside file's are, with
  the same window, so a read after the session's own write is withheld. A
  file a call wrote first is the session's own and is not recorded. Nor is
  one in a worktree the session made (its `git worktree add`, an
  EnterWorktree; `start.others`), though inside a checkout that ignores it
  (`.claude/worktrees/x`): laid in, the folder would be there before the
  session's `git worktree add`, which then fails (4f88c181, AL-242).
- **A run starts with it** (`stand_ins.make`): read whole (every line to a
  known end), it is written as the recordings show it, dated the session's
  start; read in part, it is a stand-in whose recorded lines the environment
  agent plays back, as outside the checkouts. Either is made only where the
  sandbox lacks the path, and listed in its repo's `info/exclude`, so it is
  never the candidate's work.
- **So does the reference:** the driver writes the same whole files once it
  has reset the checkouts (the plan's `files`), excluded the same way.
- **Known gap:** a file a command makes without naming it (a script's
  output), then read whole, counts as found there.

### What Claude Code loaded at the start

Claude Code loads its user's instruction files itself when a session starts:
`~/.claude/CLAUDE.md` and rules, the auto-memory index (`MEMORY.md`), a
`CLAUDE.local.md`, a `CLAUDE.md` above the checkout. None of them reaches the
gateway as a file, and a run's Claude Code, with its own config folder
(`/root/.claude`), found none of them: the candidate never learned the
memories existed (AL-269).

- **Kept at prep** (`study.prep.instructions`, prep VERSION 18): the first
  request's instructions block ("Contents of <path> (<what it is>):", Claude
  Code 2.1.288 to 2.1.325 alike) is the only copy, so each file's text is
  read from it (`replay/instructions.py`), with its kind. An organization's
  managed file, one Claude Code quotes as unverified, and a kind it doesn't
  name yet are left out. Claude Code loads only the first 200 lines of
  `MEMORY.md` and drops the rest silently, so the index shown is what a
  laid-in copy loads again.
- **A run starts with them** (`stand_ins.make`), where the sandbox lacks
  them: a user file from `~/.claude` at the same place in `/root/.claude`
  (one from a config folder of another name is not placed); every other file
  where the session had it, in a checkout excluded as above. Its Claude Code
  keeps its memory in the session's memory folder (`autoMemoryDirectory` in
  its user settings), so the index it loads, and the memory files the
  recordings read, are where the session had them. A recorded read of the
  index reads that file; each memory file the session read stays a
  stand-in, and one it never read is asked about as any file the sandbox
  lacks.
- **Antigravity's rules too** (#295): the `<user_rules>` block of its first
  request's system instruction is read the same way
  (`replay/instructions.py`), each rule laid in as the run's `GEMINI.md`
  (the user's global one) or a file under `.gemini/config/rules/`.
- **Not covered:** a session whose Claude Code showed no index (no
  `MEMORY.md` yet) keeps Claude Code's own memory folder; Codex, opencode
  and pi have instruction files of their own, still missing.

## Adding to a study

AL-286: a study can be given more sessions, or more configs, after it was
made, unless it was cancelled or failed. The user's calls (2026-11-18):

- **Configs are a study's own, and a rule is shorthand for them.** Several
  models on one entry are a way of making each combination, not what the
  study is. So the pages show its configs, never its rule, and configs can be
  added with entries no config has yet (a `coding:review` entry on a study of
  `coding:plan` ones). `studies.rule` stays the rule it was made with. The
  pages read it only to tell a study of models alone from one routed by
  signals (`isSignalStudy`, #290).
- **Add sessions** takes sessions chosen by hand (from any time, kept touched
  or not and whatever their length, as a new study's are) and how many more to
  pick at random from the study's own range, with the same `maxMessages` option
  (defaulting to the study's cap, or 15 when random sampling wasn't used yet).
  Raising or clearing `maxMessages` returns sessions previously dropped only as
  `too_long` that fit within the new cap back to the random pool. A session it
  dropped before is also taken back when chosen by hand; one it holds is
  refused, named by its title.
- **Add configs** takes a rule, as New study does, and adds the combinations
  it makes, less those the study runs already (the same identity) and any that
  is its baseline. The dialog previews which, by `runsAlready` and
  `sameAsBaseline`. The limits are the study's as a whole: 8 configs besides
  the baseline, and 1,000 runs (100 for a study made below admin).
- **Configs are refused for a study whose runs were made at older versions**
  of the prep or the grading than the mining service makes runs at now: new
  runs would be compared with them on another script, reference or rubric.
  Sessions can still be added, since every config runs a new session at the
  same version. The control plane can't read the mining service's versions
  (its image holds none of that code), so the replay loop writes them to
  `mining_versions` as it starts (migration 063), and the control plane
  compares the study's runs' `prep_version` and `grade_version` with them. No
  row yet is refused too, since it can't be told.

How it runs:

- **Either one sends the study back to picking** (`reopen` in `studies.ts`):
  `selecting`, its claim cleared and its attempts at 0, so a claim a worker
  held lapses and the next is a fresh one. Picking keeps the new sessions as
  ever, then, before it moves the study to `running`, queues every run a kept
  session lacks (`db.queue_missing`): an added config has none. Those reuse
  another study's run made the same way, as a keep's do.
- **Judging takes only what is new.** `judging.queue` already leaves out pairs
  judged under this judge version, so the study judges the new pairs, and
  `rate` refits its pool from every comparison. The earlier configs' ratings
  move a little. Until then the page shows the ratings from before, saying so.
- **Added drafts take the study's own routing settings,** its base draft's,
  else a candidate draft's, not the routing published since: the configs then
  differ by their lists alone. They run at the study's candidates' effort, and
  with its simulated user, environment agent and grader.
- **A reopened study preps a session again** at a newer version only when the
  session has runs to make, or no comparison judged yet (`close_studies`). One
  whose runs all ended and were judged needs no newer prep, so adding sessions
  to a study made on an older version doesn't prep its old sessions again.

## Reusing runs

A study runs only what no study has run yet (AL-245). When picking keeps a
session, each config either gets a run queued or **reuses** a run another
study made of that session the same way. "The same way" means all of these
match:

- the session and its harness;
- the config's **identity** (`study_configs.identity`, written by
  `configIdentity` in `studies.ts`). For a one-model baseline that is
  `model:<model>`. Otherwise it is a hash of the draft's compiled routing
  without its served `model_id`, with rules compared in any order. Each study
  writes new drafts, so the draft id can't be the identity. A config's
  effort follows when it has one, `|effort:<rung>` (AL-270);
- the studies' simulated user, environment agent and grader;
- the studies' grading (`settings.rubrics.grading`, compared whole; "Grading").
  Their judging doesn't count: a study's judge judges the runs it reuses
  under its own;
- the prep version and the grade version (`grade.VERSION`) the run was
  claimed at. Every prep or grade bump ends reuse. A grade is made inside the
  run's sandbox, so it can't be redone for another study.

Only an `ok`, graded run is reused. A queued or running run of another study
is not shared, and neither is one that failed. A study made with **Re-run
existing runs** (`studies.force`) queues every run again.

Which run a study reads is **fixed when it keeps the session.** The row is
`reused` and names its run (`study_runs.reuses`). That is the latest such run
at that moment. A later forced study never changes an earlier study's page or
ratings, though a later unforced study picks up its new runs. The study
page, grades, judging and ratings read through the pointer: a reused run is
the study's own config's side.

A comparison between two runs a study reads is judged once, whichever study
queued it. A study judging while another's comparison of the same pair is
still on its way waits for it. The run page lists every comparison of a run,
naming the study when it isn't the run's own.

## The cost estimate

The dialog shows it before anything is made, as a range:

- **Agents:** a mean session cost × sessions, for each config (the baseline
  included) at its models' prices, × the replay factor.
  - The mean weighs the chosen sessions at their own `cost_usd` and the random
    ones at the mean of those that could be picked (in the range, in a
    replayable harness, and below admin, among the sessions the maker may
    open): `meanSessionCost` in `study-rule.ts`, which the study page uses too
    until a session is kept.
  - A model's prices count as what the gateway (`/internal/price`) charges for
    the sessions' own tokens over what they cost, so the token mix weighs in
    (`plannedMix`, `priceRatios`). The tokens are of the sessions the mean is
    over, weighed alike: the chosen ones' own, and the range's for the random
    ones. A
    config of lists is the mean of its lists' first models. A current-routing
    baseline, or a model without a price, counts at the sessions' own cost.
  - A replay costs less than its original at the same prices: the simulated
    user leaves out messages that no longer apply, contexts stay smaller, and
    no break lets the cache lapse. The factor (`REPLAY_FACTOR`) starts at 0.5,
    above what studies have come to, so that an estimate errs high. The
    organization's past runs can raise it, never lower it.
- **Support agents and grading:** the organization's mean grader cost and
  mean support cost per study run, over its study runs that came out ok
  (`supportMeans`; `planningOf` over replay cells before #213), × runs. When it
  has none yet, the estimate says the agents' cost is all it covers.
- **The range** is the agents' part 1.5 times lower and higher
  (`ESTIMATE_SPREAD`).

The study page re-estimates as the study runs (`estimateStudy`): what it has
spent, plus the same for the runs still to make, from their own sessions'
costs. The factor moves to what the study's own finished runs show, and the
range narrows to what was spent. Judging counts once spent; it isn't estimated.

Sessions are picked after the study is made, so the dialog can't know which
runs will be reused (AL-245). It shows the most a study makes ("up to N
runs"). The study page counts only the runs it makes, leaving out those it
reuses, which cost it nothing.

## A run's progress

A run writes what came of it only when it ends, and one can take hours. So
while it runs, its worker writes what it is doing (AL-268) to
`study_runs.progress`, and the time it wrote it to `progress_at` (migration
059). The cell's `Progress` (`replay/cell.py`) holds it:

- **The phase:**
  - `setup`;
  - `agent`, with its agent run and the session's user message it is on, of
    how many (an answer to the candidate stays on the message it answers);
  - `simulator`, deciding what follows that agent run;
  - `verifier`;
  - `grader`.
- **The calls of the phase:** the model calls the relay passed on in its part
  (the agent run's, or the grader's), and when the latest of any came. The
  relay stamps each call as it arrives, so none of this reads `requests`.
- **The environment agent's answers** so far, and when this attempt began.

It is written at once as each phase starts, then every `PROGRESS_S` (30
seconds) from a thread of its own, whether or not it changed. A run's lease
is renewed only between agent runs, so a dead worker's run reads `running`
until the lease lapses, up to 4 hours. Instead, a `progress_at` gone three
minutes stale marks the run quiet on its pages. A write is
dropped once the claim is no longer the worker's (`note_progress`). A write
that fails is left for the next one and never becomes the run's error. Only
study runs write it; a task replay cell had no `Progress` to write.

The control plane reads `progress` only while the run is `running`. What an
ended run last wrote stays in the row, unread.

### Its live call list

A run's transcript is rebuilt from capture only once the run ends, so while
it runs, its page lists its latest model calls instead (AL-297). One row per
call: when it came, the session's message it was on (or "grading"), how long
its answer took and its output tokens, and what the reply asked for: the
tools it called, each by the input that names its target, or the first line
of its text. A call still being answered is the last row, "answering since".
Tool results aren't in it: they reach the model only inside the next call.

**Read in the relay, never from capture.** The relay's worker half
(`replay/relay.py`) streams each reply back to the harness. After each part
has gone on, it feeds the part to a `Tap` (`replay/tap.py`), which reads the
harness's own wire: Messages for Claude Code, pi and OpenCode, Responses for
Codex, Gemini `generateContent` for Antigravity (#295), or a reply sent whole
as JSON (Claude Code's retry without streaming). The relay stamps each call
with when it ended. A refusal is stamped but not read. The tap never raises
and holds at most one line of the stream: a Responses stream's events that
restate the request are passed over unparsed. It runs in the mining worker,
so it reads the same under Docker, Modal and Kubernetes; nothing of it runs
in the sandbox or the gateway.

**Written with the progress, apart from it.** `Progress` adds the run's
count of model calls (`model_calls`; a token count isn't one) and its latest
`RECENT_CALLS` (100) as `recent_calls`. `note_progress` writes the list to a
column of its own, `study_runs.recent_calls` (migration 069), on the same
30-second tick: no write of its own. The study's page reads every run's
`progress`, never the list. Only the run's own page reads it, while the run
is `running`. Ending the run clears it (`finish_run`, the lapsed-lease
close), and so does claiming it again.

**On the page,** the list takes the Replay section's place while the run
runs, in a box of fixed height that keeps the newest row in view. If the
reader scrolls up, the box stays on the row they are reading as older rows
drop off. Once the run ends, the page's last read carries no list, and the
transcript shows in its place.

## A prep's progress

A prep writes what came of it only when it ends, and one can take many
minutes: a session snapshot, then mining-model calls with nothing to show
for them. So while it runs, the mining worker says which step it is on
(AL-274). `study/prep.py`'s `Steps` holds it. The steps, in order:

- `snapshot`: the session snapshot, with placing its start and its other
  repos in their mirrors;
- `classify`: its calls classified (`outside.classify`);
- `draft`: `draft.draft`, and the halves its runs read;
- `reference`: the reference replay;
- `decisions`: the decision list.

**The worker's log** has a line as each step finishes, with how long it took
("session prep o1 s1: reference replay took 150.0s"). A failure's line names
the step it was in ("failed in the reference replay after 63.0s (…)").

**The study page** reads the step from `session_prep.progress`
(`{step, since}`, `since` being when the step began) and the time it was
written from `progress_at` (migration 062). They are written as each step
starts, then every `PROGRESS_S` (30 seconds) from a thread of its own, as a
run's progress is, so a `progress_at` gone three minutes stale marks the prep
quiet. A write is dropped once the claim is no longer the worker's
(`note_prep_progress`). A write that fails is left for the next one and
never becomes the prep's error. The control plane reads `progress` only while
the prep is `running`. What an ended prep last wrote stays in the row, unread.

## A study's steps

Before its first run, a first study on a new machine waits on several things
the page used to cover with one line: the harness image, the base image, the
recipe agent and its repo's image build (docs/internal/sandbox-images.md), then the
session preps. Most are made once and kept, so a second study of the same
repos skips straight to its preps and runs. The study page lists them as
steps, in order (AL-295), through its runs and their pairwise judging
(AL-296), each with:

- **where it stands**: to come, running, done, failed, or skipped (made before
  the study began: "already on this machine", "already built", …);
- **its time** once it has ended, or since when while it runs. No estimate of
  the wait (the user's call, 2026-11-19);
- **what it costs**: one-time (the harness and base images), once per repo
  (the agent, the build), once per session (preps), or every study (runs,
  judging).

The steps stay on the page once the study ends, as the record of where its
time went.

**What each reads** (`cp-store` `study-steps.ts`; migrations 067 and 068 add
the times the mining service didn't keep):

- **Harness image**: the organization's latest `harness_images` row for its
  provider, with `started_at`, `finished_at` and `how` (`pull`, or `build` on
  Modal or after a pull failed, set as the build starts). Its provider says
  where it is kept: one made before the study is "already on this machine"
  on Docker, "already in your Modal workspace" on Modal (AL-299). Kubernetes
  pulls one too (#239), but the step is read only for Docker and Modal
  (`HARNESS` in `study-steps.ts`), so a Kubernetes study shows none.
- **Base image** (Docker only): the `base` step of the first recipe request
  below (`recipe_requests.steps`, `{since, until, pulled}`). `pulled: false`
  is a base already on the engine: skipped.
- **Work out the tools**: each recipe request naming one of the study's repos,
  made since the study began or still queued or running, and before the
  study's first prep of that repo started (a request made later held none of
  its preps: a person's "Write it again" while the runs go). Its time runs from
  its `agent` step to `finished_at`. A second round (after a failed build)
  reads "Work out the tools again".
- **Build the image**: each version of those repos, by the same rule, from
  `started_at` (its claim) to `finished_at`. While a request is queued or
  running, each repo it names with no version made since the request gets a
  build to come after it, so the page shows a build follows before the agent
  is done. The agent writes its versions as the request ends, so a version
  made since the request is that build, read before the request's end. A
  version that adds nothing to the base image is ready with the base as its
  image and no build (`image_ref = base_image`): skipped, as "nothing to add
  to the base image" (AL-299).
- **Prepare N sessions**: each kept session's latest prep, from `started_at`
  (its claim; the row is written, queued, when the session is kept). A prep
  that ended before the study began was made for another study: counted as
  already prepared.
- **Run N configs on M sessions**: the study's `study_runs`, those it reuses
  included.
- **Pairwise judging**: the study's own `study_comparisons` (cancelled ones
  aside), from the first's `started_at` (migration 068: its first claim, kept
  across claims; `claimed_at` is renewed while the judge runs and cleared at
  its end) to the last `finished_at`. Plus each pair between two graded runs
  the study reads that another live study judged or is judging, which the
  mining service never queues again (`study/db.py` `judged`): counted as
  already judged. Sessions are queued as their own runs end while the study
  still runs (AL-368), so the step is `running` once a comparison of its own
  has begun and does not end until the study has moved past `running`
  (including after sessions or configs are added to it). Skipped as "already
  judged" when every pair was judged before, or as "nothing to compare" when a
  done study had no two graded runs of any session.

A request claimed again (a lapsed lease) starts its `steps` over. None of the
image steps show for an organization that can't run the agent, or a study
whose sessions start in no repo. The agent runs only on a provider that
builds images, Docker or Modal (`recipe_job.writes`), so on Kubernetes a
study's steps start at its preps.

## Storage: migration 049

Gateway ledger, as datasets and replay runs were: the control plane creates
the rows and the mining service works them. The migration is
`migrations/049_studies.sql`, listed in `MIGRATIONS`
(`crates/core/src/store.rs`). It holds:

- **`studies`**: the rule as authored, the base draft (null with a one-model
  baseline since 054), the baseline's model (null for the current routing),
  sessions wanted, the range, the run
  settings, the status (`selecting` → `running` → `done`; `failed`;
  `cancelled`; `judging` comes between running and done since 051), the
  shortfall, labelling spend, the picking's lease, and who made it
  (`created_by`). Its `settings` JSON also holds its grading (`rubrics`,
  #240) and, for a study made below admin, its maker's `scope` (#297).
- **`study_configs`**: the baseline and each combination, each on a draft or
  (the one-model baseline) a model, with what each entry took, a label and a
  position.
- **`study_sessions`**: every session picked, kept or not, with why it was
  dropped (`untouched`, `no_start` or `too_long`, plus the detail), its turns
  and its touched turns.
- **`session_prep`**: a session's prep per version, shared by every study:
  the snapshot key, the two halves and (migration 050) its reference, a
  patch per branch, with its flags. The row is its own claim (status, lease, attempts), as a
  session snapshot's is. Prep version 2 added the reference, so a session
  kept by a live study is prepped again. A finished study's sessions keep
  their version 1 prep and show no reference (the user, 2026-11-10: only
  live studies' sessions are prepped). Since 053 the row starts `queued`,
  written at the current version when a study keeps the session, so the
  control plane's latest prep is the one being waited for, never an older
  version's: queued → running → ok | failed.
- **`study_runs`**: one per kept session and config, with a cell's result
  columns (status, why it stopped, seconds, costs, detail, blobs) and its
  lease. Since 056 it also records the prep and grade versions it was claimed
  at. A row that reuses another study's run is `reused` and names it in
  `reuses` ("Reusing runs"). 056 also added `studies.force` and
  `study_configs.identity`.
- **057** adds `study_sessions.chosen` and lets `studies.sessions_wanted` be
  0 ("Sessions chosen by hand").
- **062** adds `session_prep.progress` and `progress_at` ("A prep's
  progress").
- **063** adds `mining_versions`, the prep and grade versions the replay loop
  makes runs at ("Adding to a study").
- **064 to 066** are the harness image (`harness_images`) and the repos'
  sandbox images ([sandbox-images.md](sandbox-images.md)); 066 adds
  `study_sessions.repo`, the repo a kept session starts in, which its study
  asks the recipe agent for and its prep waits on.
- **067** adds the times a study's steps read (`harness_images.started_at`,
  `finished_at` and `how`; `recipe_requests.steps`;
  `sandbox_recipes.started_at`; `session_prep.started_at`), and **068**
  `study_comparisons.started_at` ("A study's steps").
- **069** adds `study_runs.recent_calls` ("Its live call list").
- **070** adds `mining_defaults`, the grading and judging a new study starts
  from ("Grading").
- **071** adds `session_references`, every recent session's reference, which
  a study's prep reuses ("Every session's reference";
  [artifacts.md](artifacts.md) §5).
- **076** lets `study_runs.harness` be `antigravity` (#295).
- **078** adds `studies.max_messages`, the random-sampling message cap ("Picking
  sessions").

## Control plane

### API

Every query is scoped by organization. Who may do what is
`packages/store/src/policy.ts`'s, opened to every role in #297 (until then
making and cancelling a study needed `canEditConfig`, and reading it the
right to read every session):

- **Reading and making studies:** every role, member and up
  (`canReadStudies`, named `canMineDatasets` until 2026-11-17). A study's
  drafts are made and retired with it, whoever makes it.
- **Cancelling a study, or adding sessions or configs to it:** its maker, or
  an owner or admin (`canManageStudy`); 403 otherwise.
- **A maker below admin** (a member, or a team lead) is held to the
  sessions they may open (`sessionVisibilityOf`: their own, and a team
  lead's team's). Chosen sessions outside them are refused as no such
  session, random picks are drawn from them (`studies.settings.scope`), and
  the study's runs are capped lower ("Limits", above). Re-running existing
  runs (`force`) is refused (403).
- **Every role sees every study's configs, results and per-session scores.**
  A kept session the viewer can't open (`canOpenSession`) comes with
  `openable: false` and without its title, first prompt, prep error, the
  reference's reason for being empty, its flags' reasons and its runs'
  reasons for stopping. Its run's page, blobs and transcript, and its
  reference, are 404s.

- **`GET /api/studies/options?since&until`** returns:
  - the published signals a rule may name, each `llm` signal with its
    declared values (`publishedSignals`, `studies.ts:715`);
  - the models offered, from `miningModels` (`sandbox.ts:160`);
  - the published routing's lists (`base`), for a current-routing baseline;
  - the default run settings (`defaults`: parallel runs, the support models,
    `rubrics`);
  - how many sessions in the range could be picked, and their mean cost,
    among those the viewer may open when below admin;
  - `supportMeans`' means (`planning`);
  - the limits (`limits`: configs, and runs at the viewer's cap);
  - `unready`, a sentence or null: nothing published, no sandbox setup, no
    mining model or its key, or no repos;
  - `unreadySignals`, a sentence or null: what routing by signals needs
    besides, a published classifier (#291; it needed a published routing
    too before);
  - `defaults.rubrics`: the grading and judging a study starts from
    (`mining_defaults`), null until the mining service has started.
- **`POST /api/studies`** takes
  `{label, rule, base?: {default, rules}, baseline: {routing: true} | {model}, sessions, maxMessages?, chosen?, since, until, settings, effort?: {baseline?, candidates?}, force?, rubrics?: {grading: {session, session_answer}, judging: {session, session_answer}}}`
  and answers 201 with `{study}`. `base` is the lists a current-routing
  baseline runs; without it, the published routing's. `sessions` is how many
  to pick at random (0 or more), `maxMessages` caps random picks by user
  message count (defaulting to 15 when `sessions > 0`, null to disable, and
  ignored when `sessions` is 0), and `chosen` is the session ids chosen by hand.
  An effort left out or null is the harness's own; one that isn't a rung is
  a 400.
  - It is a **400** when the body is malformed, when an entry's `match` fails
    `checkFilters` (`signal-filters.ts:24`: an `llm` signal takes only its
    declared values, and a header signal printable text), when the rule has
    no Everything else (nor an entry for all signals) or both, when a model
    is not offered, when a list a run routes
    on names a model the Mining key can't be served, when `base` comes with a
    one-model baseline, when it asks for no sessions at all, when a chosen
    session is one a study can't run, or when a limit is passed.
  - It is a **403** for `force` below admin.
  - It is a **409** for an organization that is `unready`; for a study that
    routes by signals while `unreadySignals` says why not; for a
    current-routing baseline with no routing published; for edited rubrics
    before the mining service has written its defaults; and for a maker
    below admin who has 2 studies live already.
  - It is a **422** with the validator's errors, naming the combination
    refused.
  - It is a **503** when the validator is unreachable.

  None of these writes anything.
- **`GET /api/studies`** lists the studies for the list page.
- **`GET /api/studies/:id`** returns:
  - the study;
  - its configs, each with its served id, its label, and the model each
    entry took;
  - its kept sessions, each with its title (its first prompt until one is
    written, "The session's title") and first prompt, harness, repo,
    start, whether it was chosen by hand, turns, touched turns, its prep's
    status and error, and the step it is on while it runs ("A prep's
    progress"), its reference in brief (checkouts changed,
    files across them, why it's empty, and each flag's kind and why; null
    until a prep makes one)
    and its run under each config (id, status, why it stopped, time, its
    agent and support costs, and what it is doing while it runs: "A run's
    progress");
  - how many sessions were dropped, and why;
  - the spend so far, and the re-estimate.
- **`POST /api/studies/:id/cancel`** marks the study `cancelled`, cancels its
  queued runs and comparisons (a running run stops at its next lease
  renewal), and retires its drafts.
- **`GET /api/studies/:id/options`** is what adding to a study can take
  (AL-286): the New study options over its range, how many sessions in it the
  study hasn't picked (`sessionsLeft`), the message counts of sessions
  previously skipped only for length (`tooLongTurns`), and why configs can't be
  added (`configsRefused`), or null.
- **`POST /api/studies/:id/sessions`** takes `{chosen, sessions, maxMessages?}`
  and **`POST /api/studies/:id/configs`** takes `{rule}` ("Adding to a study"),
  each answering `{study}`. A 404 for no such study; a 409 for a cancelled or
  failed one, for configs on runs made at older versions, and for an
  organization that is `unready`; a 400 for what was asked (a session the
  study holds or can't run, nothing new, a limit passed); a 422 or 503 from
  the validator, as making a study is.
- **`GET /api/study-runs/:id`** returns one run for its page: its study,
  session and config, how it ended, its costs, its `detail`, the names of
  its blobs, its progress and latest calls while it runs, and its
  `siblings`: each of the study's configs, in order, with its run of the
  same session.
  `?study=<id>` reads a reused run as the study that reuses it sees it: that
  study's config, settings and siblings (#290).
  **`GET /api/study-runs/:id/blob?name=`** reads one of them as
  text, and **`/transcript`** serves the candidate's session as the session
  viewer's transcript. These began as the replay-cell routes, moved over
  `study_runs`, and share their blob reading (`routes/blob-reads.ts`): a blob
  is read only when the run's own row names it.
- **`GET /api/studies/:id/sessions/:session/reference`** returns a kept
  session's reference from its latest prep: each patch's label, files and
  evidence, and each flag with its detail; or `null` when that prep made
  none (running, failed, or from before references). It is a 404 for a
  session the study didn't keep. **`…/reference/patches/:n`** reads the nth
  patch as text, when the prep names one.
- **`GET /api/sessions?runnable=1`** is the Sessions tab's list, limited to
  sessions a study can run, for the dialog to choose from. A viewer below
  admin gets only the sessions they may open, as on the Sessions tab.

### Pages

The layout of the list, the New study, Add sessions and Add configs dialogs,
and the study, session and run pages is in
[benchmarks-ux.md](benchmarks-ux.md) (#290, #299). What is decided:

- **A tab of its own, for every role:** `/benchmarks`, "Benchmarks", in
  `App.tsx`'s `TABS`, shown to every role since #297 (admins only before).
  It was `/benchmarks-v2` and "Benchmarks V2" until 2026-11-17, when the old
  Benchmarks tab (task mining) was removed, then `/session-replay` and
  "Session Replay" until 2026-12-01, when it took the Benchmarks name;
  `/session-replay` links land on it (`tabFor`).
- **Sub-routes by query** (`pages/SessionReplay.tsx`): `/benchmarks` is the
  list, `?study=<id>` is a study (`&tab=grading` its Grading tab),
  `?study=<id>&session=<id>` one of its sessions, and `?study=<id>&run=<id>`
  one run. The Sessions tab hands the sessions picked there to New study as
  `?sessions=<id>,…` (the first 50 are read), and onboarding opens the study
  it made with `&welcome=1`. Each handoff is dropped from the address once
  read.
- **What each role sees** follows the API ("API", above): every study and
  its results for everyone; a session the viewer can't open shows as
  "Teammate session", with nothing of its prompts, reference or runs to open.
  Add sessions, Add configs and Cancel show for the study's maker and for
  admins. The sandbox setup above the list is edited by admins only, and
  shown read-only to everyone else (#297; its reads are `canReadConfig`).
  Re-running existing runs is offered to admins only.
- **New study opens on a study of models alone** (docs/internal/local-session-import.md,
  piece 9), its baseline model prefilled from the chosen sessions; routing
  by signals, with the current-routing baseline and its base routing, is
  the other form. Effort starts at `high` ("Effort"). It sends `rubrics`
  only when they differ from the defaults ("Grading").
- **Grading** (`pages/studies/Rubrics.tsx`): the study page's Grading tab
  shows the study's copy, read-only, each half marked as the default or
  customized for this study. The run page takes each label's tone from its
  study's rubric, best first, before the defaults' list.
- **Polling:** the list, study and session pages poll while a study they
  show is live (`POLL_MS`, 4 seconds); a run's page, while the run is queued
  or running.
- **What runs and preps say while they run** is in words a new user knows,
  not ours (AL-274; `pages/studies/progress.ts`). The agent run is never
  named: "agent run 3" reads as the whole session run three times over, so a
  run says the session's message the agent is on instead, with its model
  calls, the commands answered from the original session and its time so
  far. A prep says the step it is on and for how long. Either, unheard from
  for three minutes, says it has had no update and may have stopped.

## Order of work

Test first throughout.

1. Migration 049, and `createRoutingDraft` split into validating and
   inserting.
2. Expansion: the rule into configs, deduplicated against the base when that
   is the baseline, with the limits. A pure function, in the store.
3. The control plane routes: options with the estimate's inputs, create (with
   every draft validated, then one transaction), list, read, and cancel.
4. `build_draft` to core, and `router labels --drafts`.
5. Mining: claim a `selecting` study, then pick, label, keep, resolve the
   start, queue runs, and stop.
6. The session's prep: `draft.draft` over the main thread, and the halves
   without the verifier's fields.
7. The session run: the replay loop claims a study run and goes session
   snapshot → layer → prep → cell (the layer became the mounted harness
   image in AL-284). Results go to `study_runs`, and the study closes once
   its runs are final.
8. The Benchmarks V2 tab (now Benchmarks): the list, the dialog and the study page.

## Decisions (the user's, 2026-11-09)

- **One action:** creating a study starts its runs. The estimate comes from
  the mean session cost.
- **No verification step,** and runs go session snapshot (with the harness
  image mounted) → run.
- **No signal filters.** The range is on session start.
- **Random among touched sessions.** Exposure is recorded, not picked on.
- **Agent runs: one per user turn,** with generous time limits. No session
  was dropped for its length at first; since migration 078, random sampling
  skips sessions over 15 messages by default (editable, or turned off), while
  hand-chosen sessions always run.
- **The old code stays.** The Benchmarks tab and task mining are untouched.
  (Both were removed on 2026-11-17, and this tab renamed Session Replay,
  then Benchmarks on 2026-12-01.)
- **A rule's candidate is one model,** not a fallback list.
- **A study can set the default** too.
- **A candidate stands alone (the user's, 2026-11-11, AL-240):** its entries
  plus Everything else, with no base rules and no fallback behind Everything
  else. Picking compares candidates with the baseline, not the base. The
  base routing is shown only with a current-routing baseline, after the
  rule, for swapping subscription models. Not now: a "start from current
  routing" button that fills a candidate's entries from the published rules.
  Everything else being required follows from there being nothing behind
  it (my call, in the ticket).

## Implementation notes

Where the code decided something this design did not say.

- **Where things live.**
  - The control plane: `packages/store/src/studies.ts`, `study-rule.ts`,
    `study-rubrics.ts`, `study-steps.ts` and `signal-filters.ts`, the
    permissions in `policy.ts`, and `apps/server/src/routes/studies.ts`.
  - Mining: `mining/src/tuneloop_mining/study/` (`db.py`, `pick.py`,
    `prep.py`, `run.py`, and grading and judging: `decisions.py`,
    `grade.py`, `judge.py`, `judging.py`), with `worker.prep_one` and
    `worker.start_resolver`.
  - The UI: `web/src/pages/SessionReplay.tsx` (`BenchmarksV2.tsx` until
    #213) and `pages/studies/`.
- **`study-rule.ts` is the one expansion.** The dialog imports it
  (`web/src/lib/study-rule.ts`, which re-exports the store's module), so the
  preview, the checks and the estimate are the server's own.
- **Configs over the cap** are counted after the combination equal to the
  base is dropped.
- **"Equal to the base" is block equality**: the same default and the same
  rules, matches compared as sets and rules in any order, since the
  narrowest match wins whatever the order.
- **Drafts are labelled** `<study> · <config>`, and the base, when there is
  one, `<study> · base routing` (`published routing` before AL-209). A failed
  or finished study keeps its drafts. Only cancelling retires them.
- **The Mining key check** (`unservedModels`, in `study-rule.ts`, so the
  dialog says the same before anything is sent) runs over every combination,
  and the base with a current-routing baseline, before any draft is
  validated. A one-model baseline's model is checked against the same
  `miningModels` on its own. The candidates are offered models, so it only
  ever catches the base's lists.
- **The dialog sends its base with a current-routing baseline**, the
  published lists unless edited, so what the preview expanded is what is
  made even if a publish lands between loading the dialog and starting the
  study. A base that differs from the published routing has nothing of its
  own on the study page yet. The base draft holds its lists.
- **Picking reads the baseline from the study** (`baseline_model`, else
  `base_draft_id`), and every candidate config's draft is compared with it.
  Before AL-240 a candidate equal to the base ran on the base draft and was
  left out of the comparison.
- **A swapped base is not quite what the organization runs.** Subscription
  Opus and Bedrock Opus are the same model on different providers, so
  caching and latency may differ.
- **Picking** labels 5 sessions at a time. Once the study has its sessions,
  the rest of a batch is handed back unlabelled (`db.unpick`), so it isn't
  counted as dropped. Kept sessions can't exceed the wanted count.
- **Run ids** are the (study, session, config) hashed, so keeping a session
  twice queues nothing new.
- **The prep is its own claimable row**, so the mining worker's and the
  replay loop's sandbox caps (`_SANDBOXES`, in both `db.py`s) and both busy
  guards count preps and study runs. A prep waiting on another worker's
  session snapshot is handed back without spending an attempt.
- **A prep's task id is `ses:<session id>`**, so `replay_task_prep` (tests
  and baseline) and `replay_env_cache` (the environment agent's decisions)
  serve every run of a session unchanged.
- **`cell.run` takes `task`, `limits`, `renew` and `grade`.** Task replay
  cells passed none and kept `TASK_LIMITS` (8 runs, 30 minutes, 3 hours,
  graded); since #213 every caller passes them. Study runs pass the prep,
  `SESSION_LIMITS` (a run per user turn and per answer, 2 hours a run, a
  24-hour sandbox, graded by the session grader since AL-212, no tests since
  AL-277), their own lease, `STUDY_RUN_LEASE_S` (4 hours), and the session
  grader's phase. Their effort is their config's (AL-270, "Effort"); before,
  it was the harness's own.
- **Closing** happens in the replay loop's pass (`db.close_studies`). The
  queued runs of a session whose prep failed for good, and runs whose last
  attempt stopped without finishing, become errors. A study that is done
  picking with no run left becomes `done` (`judging` since AL-212, then
  `done` once rated: [session-grading.md](session-grading.md)).
- **The estimate's total** sums the parts with a mean, so before any study
  run has come out ok it is the sessions' own cost, said as such.
- **Combinations are counted before any is made.** The product of the
  candidate counts is checked against the cap plus one in `checkStudyRule`,
  in the server and the dialog alike. Making them first let one request run
  the control plane out of memory.
- **Claims held to the sandbox cap take turns** (`mining_db.claiming`): a
  transaction holding one advisory lock, across both loops and every kind
  it covers: preps, sessions' references, study runs and comparisons (task
  snapshots, verifications and cells too, until #213). A harness image being
  made counts toward the cap, but is claimed by its own row. Row locks alone
  let two claims at once both pass a cap.
- **A prep whose last attempt dies** is failed by `close_studies`, and its
  runs with it, rather than staying `running` with no claim left to take it.
- **A prep is queued where it is waited for** (053, AL-224). A keep writes it
  (`db.record_session`). `close_studies` also queues the current version for
  every kept session of a live study, so a prep version deployed mid-study
  shows as waiting too. It drops a queued prep no live study keeps (a
  cancelled study's), since no claim takes it and it would stand in for the
  prep an ended study's runs read. A released first attempt goes back to
  `queued` rather than being deleted. A run's decisions are its session's
  latest *made* prep's, so a newer one waiting doesn't empty them.
- **A run whose draft the gateway hasn't loaded yet waits** for up to 10
  minutes from the draft's creation (`run.DRAFT_LOAD_WAIT_S`). The gateway
  loads drafts on its 30-second reconcile. After that, it is an error.
- **Picking failures are the study's, never the worker's.** A labelling crash
  or a GitHub error hands the study back for another attempt, and fails it
  with the reason once its attempts are spent.
- **A kept session and its runs are one write** (`db.record_session`). A
  session kept without its runs was counted as kept and never looked at
  again, so its study could end done with no run.
- **Labelling's spend is added as soon as labelling returns**
  (`db.add_select_cost`), before any start is resolved and whether or not the
  lease still holds. A retry's labels come from the cache at no cost, so
  spend not added then was lost.
- **The dialog leaves out an entry with nothing picked** (`ruleOf`), and any
  entry can be removed, so a study can change the default alone.
- **Readiness** (`readiness` in `studies.ts`; `unready`, and a 409 on
  create): something published, a sandbox setup with the mining model and
  its key, and its repos: an installed GitHub App, or a repo imported from a
  developer's machine (docs/internal/local-session-import.md, step 4). A study that
  routes by signals (an entry that matches something, or a current-routing
  baseline) needs a published classifier too (`unreadySignals`), and a
  current-routing baseline needs a published routing. Before #291 every
  study that routed by signals needed a published routing as well.
- **Checked in a browser** against a local control plane, with a stub
  validator and seeded rows: the New study dialog (entries, the default,
  preview, estimate, create), the study page with picked sessions, preps and
  runs in every state, and Cancel.
- **Tests:** the picking, prep and run code is covered by Postgres-backed
  tests with scripted labelling, sandboxes and harnesses. The Docker cell
  tests are marked `slow`: CI skips them, and they run nightly
  (`.github/workflows/nightly.yml`, `pytest --slow -m slow`). Studies have
  run in prod since 2026-11-10.

## Out of scope

- Running a candidate more than once, and combination pruning.
