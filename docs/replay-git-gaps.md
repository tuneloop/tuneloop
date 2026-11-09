# Replay: git state it can't rebuild

Status (2026-11-09): the known gaps in how task replay handles git, after PR #132
(AL-196). These come from reading the code and from the first prod smoke test's
cells (2026-11-05/06). #132's commit and push handling is covered by unit tests,
and the planner was run on a real session's document. No session's driver has
run end to end in Docker with it yet.

Replay touches git in three places, and each has its own gaps:

1. **Building the snapshot**: the checkout's refs, taken from the mirror (`image.py`, `mirror.py`).
2. **Replaying the session's own commands** before the task (`plan.py`, `driver.py`).
3. **The candidate's run**: what the environment agent answers (`replay/env_agent.py`, `replay/hook.py`).

Section 1 matters most. A missing or wrong ref silently breaks what comes after it,
and the start gate (section 2) doesn't notice.

## 1. Building the snapshot: refs from the mirror

Commit contents are mostly there. What's wrong or missing is the names that point at them.

- **Deleted branches are lost.** The mirror knows only GitHub's current branches.
  Since #127 it keeps each branch's last-seen tip under `refs/tuneloop/seen/`
  (`mirror.SEEN`), but that protects little in prod:
  - The mirror is an `emptyDir` (`deploy/k8s/mining.yaml`), so it's gone each
    time the pod is replaced, including on every deploy.
  - It syncs only while a snapshot is being made (`worker.py`, `github.sync`, at
    most every `mirror_every_s`), never in the background.

  So a short-lived branch deleted before mining is gone. The only recovery is
  `plan.shown_refs`. It works when the session's own output printed the branch's
  commit and the mirror still holds that commit.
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
  history never reached the default branch, are missing.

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
