# Session grading

Status (2026-11-10): a plan. It covers pieces 5 to 8 of
[session-config-replay.md](session-config-replay.md) for studies
([studies.md](studies.md)): the grader's inputs, the session grader, the
pairwise judge, and results. Nothing here is built yet.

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

- **Building the reference (AL-211, built):** a patch per worktree or branch
  the session's calls changed, each labelled by where it was made (checkout,
  branch) and what it was diffed from (where it stood at the session's start,
  or the commit a worktree was made at). The driver writes them
  (`write_patches`); the shape is in [studies.md](studies.md), "The session's
  reference". Two branches worked on in turn in one checkout are still one
  patch, and an isolated subagent's worktree is left out and flagged.
- **The run's patch:** `pick` keeps every worktree and branch with changes,
  labelled the same way, not only the largest. The verifier's tests still run
  in one tree, the one with the most changes, as today (my call).
- **Grading and judging:** the grader and the judge get each labelled patch.
  The judge gets a worktree per changed place per side, each with its patch
  applied. The rubric compares the run's places with the reference's by what
  they hold, not by their names, since the candidate names its own worktrees
  and branches.

**Later: several repos.** A session's start resolves to one repo, so its
snapshot holds only that one, and nothing above sees another. That question
is left for later.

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
- The tests on the final tree, from the verifier phase.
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
A session with an empty reference is graded on decisions, scope and what it
told the user (my call).

## The pairwise judge (piece 7)

As task replay's (`judging.py`, `pairwise.py`), with configs as the sides:

- **Queued** when a study's runs have all ended: every pair of configs' runs
  on each session, the baseline's included. A and B and the judge are drawn
  per pair, as today.
- **Run** in a fresh sandbox from the session's harness layer, the one its
  runs used, with no network. The session snapshot is tagged `start`, so a
  worktree at `start` with a side's patches applied works as it does for a
  task. The judge is Claude Code on the judge's model, through the relay as
  the comparison's `judge` part.
- **Inputs:** per side, the run's files (above), and its worktrees with its
  patches applied. Shared: `reference/`, `decisions.json`, `session.txt`, and
  `JUDGE.md` with a session pair rubric (outcome, decisions, scope, quality).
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

## Later

- Several repos (above).
- A noise floor: the baseline run twice on some sessions.
- A routing log for the grader and the pages: the label and model behind each
  turn, recorded on the run when it finishes.
- Running each config more than once.
