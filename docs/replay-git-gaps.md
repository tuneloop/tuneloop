# Replay: git state it can't rebuild

Status (2026-12-11): the known gaps in how a study's prep and runs handle git.
They were first listed for task replay (removed in #213), from reading the
code and the first prod smoke test's cells (2026-11-05/06), after #132
(AL-196, commits and pushes) and AL-214 (deleted branches from their pull
requests). Repos imported from developers' machines (local import, #196)
feed the mirror too. A study's prep replays each session's reference with the
driver; it has run end to end on Docker and on Modal (the local-import
end-to-end runs, 2026-11-19) and on Kubernetes (#239).

Replay touches git in three places, and each has its own gaps:

1. **Building the session snapshot**: the checkout's refs, taken from the mirror (`image.py`, `mirror.py`).
2. **Replaying the session's own commands**: its reference, the prep's replay
   of its main thread from the snapshot (`study/prep.py`, `plan.py`, `driver.py`).
3. **The candidate's run**: what the environment agent answers (`replay/env_agent.py`, `replay/hook.py`).

Section 1 matters most. A missing or wrong ref silently breaks what comes after it:
the reference, and every run, which starts from the same snapshot. Only the
`missing_ref` flag (below) names one; the reference's other checks look at
files (section 2).

## 1. Building the snapshot: refs from the mirror

Commit contents are mostly there. What's wrong or missing is the names that point at them.

- **Deleted branches.** The mirror knows only GitHub's current branches. Since
  #127 it keeps each branch's last-seen tip under `refs/tuneloop/seen/`
  (`mirror.SEEN`). Since AL-200 the mirror is on a persistent volume, and every
  organization with the App installed or an imported repo syncs in the
  background every `mirror_every_s` (10 minutes; `worker.GitHub.keep_synced`).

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
- **Imported repos** (local import, #196). A developer's machine sends a git
  bundle of its clone (`Mirrors.intake`), whose refs go under
  `refs/imported/<machine>/` (`mirror.IMPORTED`): the branches in use while the
  sessions ran and the default branch, their remote-tracking branches, and
  the commits a reflog named that none of them reaches (`kept/`;
  `import-client/src/repos.ts`). No fetch prunes them, so SEEN and
  pull-request recovery don't apply to them. `Mirror.branches` takes them
  after GitHub's branches and SEEN, a remote-tracking branch before the
  developer's own of the same name. Their gaps:
  - a branch deleted before the import has no name in the mirror: its commits
    come only where a reflog in the window named them (`kept/`);
  - in a repo with a remote, a branch the developer never pushed goes into the
    checkout as `origin/<branch>` all the same (`image.build_checkout`); in a
    repo with none (`local/…`), every branch is a local one.
- **`origin/*` is GitHub's view, not the developer's** (an imported branch's is
  the developer's own as it stood at the import). `image.tips_at` winds each
  branch back to the session's start by commit date (`rev-list --first-parent
  --before`). That is wrong after a force-push or rebase, or when a commit was
  pushed later than it was made. For GitHub's branches it also ignores how
  stale the developer's last fetch was.
- **Local branches.** `image.build_checkout` makes only the start branch and the
  default branch local.
  - Other branches come in through `origin/<branch>`, when git creates the local
    one from it, so they share the gaps above.
  - A branch that was never pushed is missing, unless an import sent it (above).
  - A local branch that was ahead of or behind origin comes back at origin's tip.
- **No tags.** The checkout is fetched with `--no-tags`, and nothing copies `refs/tags`
  (an import's bundle carries none either), so `git describe`, `git show v1.2`
  and `git log v1..` all fail.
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
  - the mirror holds it: it was pushed, or came in an import's bundle;
  - the replay produced the same tree;
  - it was made before the task.

  Everything else keeps a new hash and the replay's author identity. That includes
  merges, rebases, cherry-picks, stashes, unpushed commits, and commits whose
  hash was never printed. A study's reference (`build_plan(reference=True)`)
  spans the session's whole main thread, so nothing comes before it: every
  commit it replays gets a new hash.
- **Push (#132).** Only a push to `origin` is modeled (`plan._push_args`,
  `driver.OFFLINE_PUSH_FN`). Another remote, `--all`, `--branches`, `--tags`,
  `--mirror`, `--prune` or a dry run stays `true`. A push that failed with its
  output hidden (`2>/dev/null`), on a line that still exited 0, is replayed as
  a success.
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
- **The reference's checks don't see git state.** Task mining's start gate
  (`snapshot.start_gate`) is reached only by tests since #213. A study's
  reference runs the same check (`snapshot.verdict`) as a flag, never a gate:
  `misfit`, the session's own reads or edits that don't fit the tree before it
  wrote the file. It looks at files only. A `git worktree add` that failed
  (other than for a ref it lacked, which is `missing_ref`), or a branch made in
  the wrong repo, raises no flag of its own. That is how a task whose checkout
  had none of the session's work passed the start gate in the 2026-11-05
  dataset.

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

The mining verifier (`verify_agent`), which credited remote-git recordings a
candidate can't get, was removed in #213, and its gap with it.
