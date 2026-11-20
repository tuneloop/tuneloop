# Session grading

Status (2026-11-13): built under AL-212 (PR #150, merged 2026-11-10), a
commit per step of the order of work below. It covers pieces 5 to 8 of
[session-config-replay.md](session-config-replay.md) for studies
([studies.md](studies.md)): the grader's inputs, the session grader, the
pairwise judge, and results. See [Implementation notes](#implementation-notes)
for the calls made while building. Studies in prod have been graded, judged
and rated since 2026-11-11. What [Later](#later) lists is not built.

Each study run is graded as a task replay's cell is, then judged pairwise
against the other configs' runs of the same session. The two combine into one
rating per config. Most of the machinery is task replay's (`replay/grader.py`,
`rubrics.py`, `score.py`, `pairwise.py`, `judging.py`), with a session's
reference and rubric in place of a task's.

## Decisions (the user's, 2026-11-10)

- **A run is graded against the session's reference**: the patch the prod
  session's own calls made, rebuilt by the session's prep (AL-211). This
  replaces "the original is re-run fresh, and candidates are compared with
  that re-run".
- **The baseline is one more config.** It is graded and judged like the
  candidates, and shown among them.
- **A run that diverged owes the whole outcome.** The simulated user may skip
  messages that no longer apply, so a run can end having been asked for less
  than the session asked for. It is still graded against the whole reference.
  A config that sends the session somewhere else pays for it.
- **One decision list per session,** extracted once from the prod transcript
  when the session is prepped. Every run of the session is graded against the
  same list.
- **Grades and judging combine as they do today:** each run's grade and the
  pairwise verdicts go into one Bradley–Terry fit, the combined Elo.
- **No noise floor for now.** Each config runs once per session.
- **The grader is Claude Code (`claude -p`) in the run's own sandbox,** after
  the verifier, where a cell's grader runs today.
- **The pages look as they do for task replay:** a run page gets the cell
  page's Grade and Judge sections, and a study page gets the dataset page's
  results.

## Must handle: several worktrees

A whole session often changes more than one worktree or branch: the
developer makes one per change, and the candidate makes its own. Today each
side keeps only one place's changes:

- **The run's patch:** `changes.py pick` considers every worktree and branch
  that is new or moved, and keeps only the one with the most files changed.
- **The reference:** the driver's `reference.patch` is of the one checkout the
  calls changed most (`driver.py`, `task.json`'s `checkout`).
- **The judge:** `pairwise.prepare` makes one worktree per side and applies
  that side's one patch to it.

That fit a task, which works in one place. Under these decisions a run is
graded on the whole outcome, so a dropped worktree would mis-grade it.

- **Building the reference (AL-211, a patch per branch since AL-219):** a
  patch per branch the session's calls moved, each labelled by where it is
  (checkout, branch) and what it was diffed from (where the session's own
  commits on it begin: where it was made, its tip at the start, or a commit
  from origin it took in). The driver writes them (`write_patches`); the
  shape is in [studies.md](studies.md), "The session's reference". An
  isolated subagent's worktree is left out and flagged.
- **The run's patch:** `pick` keeps a patch per branch (and per detached
  worktree) with changes, read as the driver reads the reference's (AL-219),
  labelled the same way, not only the largest. The verifier's tests still run
  in one tree, the one with the most changes, as today (my call). After each
  agent run the cell runs `changes.py follow`, so a branch the candidate
  deletes in a later run keeps its last tip, as the reference's does. A patch
  from a tree no commit holds (a base with starting work laid over it, or
  merged with an upstream beside it) names `rebuild`, a commit that holds
  it. The bases and rebuild commits the candidate's sandbox made go into
  `bases.bundle`, which the judge fetches before it builds each side's
  places, each on `rebuild` when it has one.
- **Grading and judging:** the grader and the judge get each labelled patch.
  The judge gets a worktree per changed place per side, each with its patch
  applied. The rubric compares the run's places with the reference's by what
  they hold, not by their names, since the candidate names its own worktrees
  and branches.

**Several repos (AL-223).** A session's other mirrored repos are checkouts
of its snapshot and its runs too ([studies.md](studies.md), "The session's
other repos"). Every label names its repo; the reference's and a run's
places in every repo are graded and judged, and the judge adds each place's
worktree from its own repo's checkout.

## Inputs (piece 5)

Everything comes from what the run and the prep kept, as the task grader and
judge read a cell's today (`grader.inputs`, `pairwise.side`).

**Per run:**

- `conversation.txt`: the re-run as the user saw it (the messages sent and
  the replies), from the run's `transcript` blob and `detail.runs`.
- `actions.txt`: its tool trace, with the environment agent's answers in
  place (`grader.trace`).
- `outside.json` and `written/`: its calls to outside systems, and the files
  it wrote outside its checkouts.
- `patches/`: one patch per worktree or branch, labelled (above).
- The tests on the final tree, from the verifier phase. Off for now
  (AL-277): `GRADE.md` says they weren't run, and the grader runs them where
  that settles a question.
- `simulator.txt` (my call): each of the simulated user's decisions, with its
  reason. It explains a short run; it doesn't excuse one (Option A).

**Per session, from its prep:**

- `reference/`: the reference patches, labelled, with their flags (misfit
  reads or edits, diverged steps, unlanded lines, calls the replay skipped).
  A flag tells the grader that part of the reference may be wrong.
- `decisions.json`: the decision list (below).
- `session.txt` (my call): the prod session's conversation, user and
  assistant messages only, for what the developer asked and said. The grader
  reads it with its tools, as it reads a task's history today.
- `/tr/attached/`: the images and files the developer sent (AL-215), every
  one of the session's, whether or not the run sent its message.
  `session.txt` points at each file where the developer sent it, and the
  re-run's messages where the candidate was sent it. GRADE.md tells the
  grader to Read them.

There is no `history.txt`: a session starts at its beginning.

## The decision list

Extracted once per session, at prep time, by the mining model over the prod
transcript. One structured call, kept on the prep beside the reference.

- **A decision** is something the developer chose that the outcome should
  reflect: an approach picked from options, a constraint ("don't touch the
  schema"), a scope cut ("skip the UI for now"), a correction ("use the
  existing helper"), an approval or a rejection.
- **Each has:** an id, the turn it was made in, what was decided, and whether
  it was unprompted or a reply to the assistant.
- **It is a constraint on the outcome,** not a step to repeat. A correction
  the developer made after the original's mistake asks that the mistake not
  be in the outcome. A candidate that never made the mistake meets it.

The grader marks each decision honoured, violated or not applicable, with
evidence. Like a review's findings today, these are counted in the arithmetic
(`rubrics.compose`), not scored by the model.

## The session grader (piece 6)

It runs at the end of each study run, in its sandbox, after the verifier, as a
cell's grader phase does (`cell.py`, `grader.run`): Claude Code on the study's
grader model, its calls through the relay as the run's `grader` part, with
`--max-budget-usd` and a timeout.

**A session rubric** in `rubrics.py`, with labels as today (the model picks a
label, the host scores it):

- **Outcome:** does the final tree do what the reference does? This is the
  reference patches against the run's, read in the worktrees. It has the
  largest weight.
- **Decisions:** the share of applicable decisions honoured. A violated one
  counts against, and one marked not applicable doesn't count.
- **Scope:** did the run do roughly what the session did, without large
  additions or omissions? This is `_SCOPE_CODE`, as every rubric has it.
- **Quality:** correctness and tests, as the implement rubric asks them.

The score is composed with the verifier's gates as a cell's is (`score.py`).
For now it is the grader's alone (`score.SESSION_GATES`, AL-277): no gates,
no fail-on-base, no files_touched.
A session with an empty reference is graded on decisions, scope and what it
told the user (my call).

## The pairwise judge (piece 7)

As task replay's (`judging.py`, `pairwise.py`), with configs as the sides:

- **Queued** when a study's runs have all ended: every pair of configs' runs
  on each session, the baseline's included. A and B and the judge are drawn
  per pair, as today.
- **Run** in a fresh sandbox from the session's snapshot with the harness
  image mounted, as its runs had, with no network. The session snapshot is tagged `start`, so a
  worktree at `start` with a side's patches applied works as it does for a
  task. The judge is Claude Code on the judge's model, through the relay as
  the comparison's `judge` part.
- **Budget:** $8 per 500,000 characters of the supplied evidence files,
  rounded up, with an $8 minimum and a $32 ceiling; the 50-minute timeout
  still applies. This is Claude Code's `--max-budget-usd` accounting, which
  can use fallback prices for an unknown model and differ from gateway spend.
  The allowance is kept in the comparison's `detail.budget_usd`. A budget
  stop without structured output remains an error: it is not retried from
  scratch or turned into a verdict on only part of the evidence.
- **Ownership:** the comparison's three-hour lease is renewed after preparing
  the harness image and after starting the judge sandbox. It covers the
  sandbox's entire two-hour lifetime, including bundle fetches, worktrees and
  patch application. A worker that has lost its claim stops before judging.
- **Inputs:** per side, the run's files (above), and its worktrees with its
  patches applied. Shared: `reference/`, `decisions.json`, `session.txt`,
  the developer's images and files at `/tr/attached/` (the path both sides'
  runs had them at, so each side's `conversation.txt` names a file the judge
  can read), and `JUDGE.md` with a session pair rubric (outcome, decisions,
  scope, quality).
- **Kept** in a `study_comparisons` table (my call): it mirrors
  `replay_comparisons`, keyed by study runs instead of cells.
- **Rated** when no comparison is left: one pool per study, overall only (my
  call). A session has no single task type to slice by. The study is `done`
  then, not before.

## Results (piece 8)

The dataset page's results, with configs as the sides:

- **Leaderboard:** each config's combined, pairwise and per-run Elo, with
  intervals, its mean grade, and its cost and time per session.
- **Quality against cost:** the same chart, one point per config.
- **The verdict:** each candidate against the baseline, with the interval. The
  dataset page's Routing section (rules per task type) doesn't carry over: a
  study already is the rule (my call).
- **Run page:** the Grade section (the rubric's criteria with evidence, the
  decisions marked, the gates) and the Judge section (each comparison from
  this run's side), as the cell page has them.

## Order of work

Test first throughout.

1. Several worktrees in `changes.py pick` (and so the verifier), with the run
   page's Changes showing each patch.
2. The decision list at prep time. The reference's worktrees go with AL-211.
3. The session rubric and the grader phase in a study run.
4. Study comparisons: queue, judge, rate; the study closes after rating.
5. The pages: the run page's Grade and Judge, and the study page's results.

## Implementation notes

Built 2026-11-10 (AL-212). Where the plan left a call open, or the code
needed one, this is what was done. "(my call)" marks those not yet
confirmed.

**Several places (step 1).**

- `changes.py pick` writes a patch per place with changes to `patches/`,
  labelled in `patches.json` (`{checkout, branch, from, base, files,
  file}`): `checkout` is null for a branch no worktree has; `from` is
  `start` (a worktree's tree at the record, or a branch's old tip) or `made`
  (the commit it was made at). `base` is a commit: the worktree's HEAD at
  the record (`record` now keeps each HEAD), the old tip, or the commit it
  was made at.
- `agent.patch` is still the place with the most files, and the tests and
  fail-on-base run there, so task replay grades as before. The labels are in
  the cell's `detail.verifier.patches`, each patch a blob,
  `verifier/patches/<file>`.

**The decision list (step 2).**

- `study/decisions.py`: one structured call, effort medium, over the prod
  conversation as `conversation()` renders it: the developer's messages
  headed by `[turn N]`, the agent's text, AskUserQuestion and ExitPlanMode
  with the answers, and calls the developer refused, with what they said.
  Other tool calls are left out. Agent replies are cut to 3,000 characters
  and the whole to 400,000 for the extraction (my call); the grader's
  `session.txt` is the same text, whole, so a decision's turn is the one it
  reads.
- Each decision is `{id, turn, decided, made}`. A turn the session doesn't
  have is kept as null; one with nothing decided is dropped.
- Kept in `session_prep.decisions` (051). Prep VERSION 3, so live studies'
  sessions are prepped again. A model that gives no list fails the prep.

**The grader (step 3).**

- Rubrics `session` (outcome 4, correctness 4, tests 1 or n/a, scope 1, and
  decisions 2) and `session_answer` for an empty reference (answers 4,
  support 2, scope 1, decisions 2). The weights are my call. A
  `wrong_or_broken` correctness caps the score at 0.3, as for implement.
  These are the defaults: a study keeps its own copy, edited or not
  (docs/studies.md, "Grading").
- Decisions are marked honoured, violated or n/a, and scored on the host as
  honoured over honoured plus violated. N/a is defined as "the outcome has
  nothing it is about", so a run that never built a part loses under
  outcome, not twice.
- Gates: a session whose reference has patches is gated as an implement cell
  is (changed files, existing tests). An empty one is gated on output only.
  Both are off for now, with the tests they read (AL-277).
- `cell.run` takes the grader phase as `grade`, and `SESSION_LIMITS.grade` is
  now true. The study's grader gets the reference and decisions on its
  task's host (`host.study`).
- `study_runs` gained score, verdict, checks and grade_cost_usd (051);
  `replay_cost_usd` no longer includes the grader's spend.
- `simulator.txt` names each message by its place in the session's script
  (message k+2), not by `session.txt`'s turn: the two can differ (my call).

**The judge (step 4).**

- `study_comparisons` (051). Ratings go to `replay_ratings` under pool
  `study:<id>` rather than a table of their own (my call), with the baseline
  config as the anchor and overall scope only.
- Only graded runs are sides, as task replay judges only graded cells.
- A place's worktree is made at `start` for the session's own checkout as it
  started; otherwise at `base` when the repo has it, else `start`. A patch
  that doesn't apply whole is applied with `--reject` and noted
  (`detail.patch_notes`), as task replay does.
- The judge's version is its own hash (prefixed `s`), so a change to the task
  judge's rules doesn't re-judge studies.
- `studies` gained `judging` and `rated_at`. A study with nothing to compare
  is rated and done in the same pass. Each move commits with its work (review
  of #150): a study turns `judging` in the same transaction that queues its
  comparisons, so another thread never finds it judging with nothing queued,
  and `done` in the one that saves its ratings, so a rating that fails leaves
  it judging, to be rated again. Cancelling a judging study cancels its
  queued comparisons; one cancelled while judging is not rated (my call;
  task replay rates what it judged).

**The pages (step 5).**

- The verdict per candidate (my call): its combined rating minus the
  baseline's, with the 90% interval. It is `better` when the interval's low
  end is above the baseline, `worse` when its high end is below, and
  otherwise `no clear difference`. Its agent's cost per session against the
  baseline's is shown beside it. Each bootstrap resample is anchored on the
  baseline, so the interval is the distance from it.
- Configs are named `Baseline` and `#n label`, as the configs table numbers
  them.

## Later

- A noise floor: the baseline run twice on some sessions.
- Each run's exposure: the share of its decisions the rule changed. Only the
  prod session's exposure, from picking, is recorded now.
- A routing log for the grader and the pages: the label and model behind each
  turn, recorded on the run when it finishes.
- Running each config more than once.
