# Replay: git state it can't rebuild

Status (2026-11-10): the known gaps in how task replay handles git, after PR #132
(AL-196) and AL-214 (deleted branches from their pull requests). These come
from reading the code and from the first prod smoke test's cells
(2026-11-05/06). #132's commit and push handling is covered by unit tests, and
the planner was run on a real session's document. No session's driver has run
end to end in Docker with it yet.

Replay touches git in three places, and each has its own gaps:

1. **Building the snapshot**: the checkout's refs, taken from the mirror (`image.py`, `mirror.py`).
2. **Replaying the session's own commands** before the task (`plan.py`, `driver.py`).
3. **The candidate's run**: what the environment agent answers (`replay/env_agent.py`, `replay/hook.py`).

Section 1 matters most. A missing or wrong ref silently breaks what comes after it,
and the start gate (section 2) doesn't notice.

## 1. Building the snapshot: refs from the mirror

Commit contents are mostly there. What's wrong or missing is the names that point at them.

- **Deleted branches.** The mirror knows only GitHub's current branches. Since
  #127 it keeps each branch's last-seen tip under `refs/tuneloop/seen/`
  (`mirror.SEEN`). Since AL-200 the mirror is on a persistent volume, and every
  installed organization syncs in the background every `mirror_every_s` (10
  minutes; `worker.GitHub.keep_synced`).

  A branch no sync saw (made and deleted between two syncs, or deleted before
  the first sync on the persistent volume) is recovered from its pull request
  since AL-214. Each sync lists the repo's pull requests in every state,
  updated since the last listing, through the installation's API
  (`github.App.pulls`, sorted by update, at most 10 pages, so 1,000 pull
  requests per sync). The first listing goes back 90 days (`mirror.BACKFILL_S`)
  and is the backfill. For a pull request from the repo itself (not a fork),
  whose branch GitHub no longer has and no sync recorded under SEEN, its number
  and close time go in `tuneloop-pulls.json` in the mirror. `Mirror.branches`
  then names the branch at `refs/pull/<N>/head`, which the mirror fetches, and
  `tips_at` winds it back to the session's start. A file and not a ref because
  a name several pull requests used needs each one's close time. The session
  gets the first to close at or after its start (`mirror.pull_at`): the one open
  then, or the one whose branch was pushed before its pull request opened, as
  826f2adf's was. A session after them all gets the last.

  Lost still:
  - a branch that was never pushed, or was deleted with no pull request;
  - a pull request beyond a listing's 10 pages, or last updated more than 90
    days before the mirror's first listing;
  - a deleted branch whose name a later branch reuses once a sync has seen the
    later one: the SEEN record wins for every session;
  - a recovered name a checkout can't hold beside another branch (`fix` beside
    `fix/x`): the branch GitHub has or a sync recorded wins, and of two
    recovered, the one whose pull request closed later;
  - a pull request whose branch was force-pushed or rebased after the session
    started: `refs/pull/<N>/head` is its last head, and winding back by commit
    date may miss the tip the developer had (the same gap `tips_at` has for
    live branches).

  For those, `plan.shown_refs` recovers a branch when the session's own output
  printed its commit and the mirror still holds that commit. A study's prep
  flags what is still missing (`missing_ref`, below).
- **`origin/*` is GitHub's view, not the developer's.** `image.tips_at` winds each
  branch back to the session's start by commit date (`rev-list --first-parent
  --before`). That is wrong after a force-push or rebase, or when a commit was
  pushed later than it was made. It also ignores how stale the developer's last
  fetch was.
- **Local branches.** `image.build_checkout` makes only the start branch and the
  default branch local.
  - Other branches come in through `origin/<branch>`, when git creates the local
    one from it, so they share the gaps above.
  - A branch that was never pushed is missing.
  - A local branch that was ahead of or behind origin comes back at origin's tip.
- **No tags.** The checkout is fetched with `--no-tags`, and nothing copies `refs/tags`,
  so `git describe`, `git show v1.2` and `git log v1..` all fail.
- **Commits reachable only from `refs/pull/*`**, or from a deleted branch whose
  history never reached the default branch, are missing, unless the branch is
  recovered from its pull request (above).
- **Flagged, not fixed, for a study's sessions** (AL-214). When a session's own
  git command succeeded when it was recorded, but failed in the prep's replay
  with git's words for a ref it lacks ("invalid reference: X", "unknown
  revision", and so on), the session's reference gets a `missing_ref` flag that
  names the refs (`snapshot.missing_refs`). A `git checkout X` pathspec error
  counts only when X is checkout's only argument and the line has no ` -- `,
  because git says the same of a missing file.

Every commit reachable from the start commit or from a branch tip at the session's start is
in the sandbox, file contents included. The checkout is not a partial clone, so
`git show <sha>` and diffs work offline for those.

## 2. Replaying the session's own commands

- **Commit hashes (#132).** A replayed commit takes the recorded commit's hash
  (`driver.adopt`) only when all of these hold:
  - its hash was printed, either as commit's own `[branch sha]` line or as the
    first line of a `git log` of HEAD right after it (`plan.committed`);
  - it was pushed, so the mirror holds it;
  - the replay produced the same tree;
  - it was made before the task.

  Everything else keeps a new hash and the replay's author identity. That includes
  merges, rebases, cherry-picks, stashes, unpushed commits, and commits whose
  hash was never printed.
- **Push (#132).** Only a push to `origin` is modeled (`plan._push_args`,
  `driver.OFFLINE_PUSH_FN`). Another remote, `--all`, `--tags` or `--mirror`
  stays `true`. A push that failed with its output hidden (`2>/dev/null`), on a
  line that still exited 0, is replayed as a success.
- **Fetch.** The offline fetch (`driver.offline_fetch`) ignores its arguments and
  only moves `origin/<branch>` to the mirror's tips at that time. So:
  - an explicit refspec (`git fetch origin pull/107/head:pr-107`) creates nothing;
  - `FETCH_HEAD` is never written, so `git checkout FETCH_HEAD` fails;
  - `--prune` deletes nothing.
- **Pull.** Only a lone `git pull` (an optional `cd` before it) whose output shows
  `Updating a..b` is replayed, as that fast-forward (`plan._PULL`). Every other
  pull becomes `true`, and the merge or rebase never happens. That includes a
  merge pull, `--rebase`, and a pull chained with other commands.
- **Clone.** `git clone` never runs, so anything later in the cloned folder fails.
- **Failed lines.** A line whose recording failed, and which has an outside part,
  is skipped whole, taking its local git work with it (`plan._shell`).
- **Codex programs** (accepted as known limitations, 2026-11-06):
  - a worktree made and removed inside one program is never seen;
  - commands a running program computes get none of the planner's rewrites, so
    their fetches and pushes run as written and fail.
- **The start gate doesn't see git state.** `snapshot.start_gate` tracks only
  files that end up wrong. A `git worktree add` that failed before the task, or a
  branch made in the wrong repo, doesn't fail it. That is how a task whose
  checkout had none of the session's work passed in the 2026-11-05 dataset.

## 3. The candidate's run

- **Remote git is never played back.** `replay/task.py` (`recordings`) drops every
  recording whose detail starts with `git `, and `env_agent.request_targets` gives
  remote git no target. So `fetch`, `pull`, `push`, `clone` and `ls-remote` run in
  the sandbox and fail offline, and a candidate gets nothing fresher than the
  snapshot. `ls-remote` prints the whole of its effect and could be played back
  faithfully, but the same rule drops it.
- **Whole-line decisions** (enterprise's design, kept). The hook sends the whole
  line, and anything but `run` replaces all of it. So a line that mixes `gh` or a
  database call with local git is refused or answered as one, and its local parts
  never run.
- **The mining verifier sees remote-git recordings unmarked.** `verify_agent`'s
  task card and `recorded/` list them like any other recording, so the verifier
  can credit evidence a candidate can't get. AL-196 first proposed marking them,
  and #132 was done instead. After #132, more of what those recordings showed is
  in the sandbox through local branches and `origin/*`.
