"""
The replay driver (docs/internal/session-analytics.md, E5). It runs inside a sandbox, standard library only, as
`python3 /rerun/driver.py`: a session's recorded calls, in order, run again from where each checkout stood when the
session started, in two phases.

  before  each checkout put where it stood when the session started; every call before the task; then `start`
          tagged and the starting state exported (state.json, state/). The host then snapshots the sandbox: the
          task's snapshot.
  task    the task's own calls, on that snapshot; reference.patch is what they changed in the task's checkout.

There is no per-task commit to put the tree on: it reaches the task's start by replaying the session up to it, and
moves only where the evidence pins it (a `move` step).

Steps: file edits (Edit, MultiEdit, Write, a Codex patch) applied as recorded, anywhere on disk; shell commands run
for real, in the folder the harness had, at the recorded time (libfaketime, where the image has it); reads checked
against what they returned. Every recorded result that can be checked is a checkpoint: an edit's old text (and, when
recorded, the whole file before it), a read's content, a command's exit status, a commit's tree. A miss is logged as
`diverged` (`noted` outside every checkout); a recorded original, or a read known to cover the whole file, puts the
file back to what the session saw (`resynced`). Reads come from the wire, where a file's length may be unknown (no
`total`): such a read never puts a file back.

The checkouts sit at the developer's own paths, which on a developer's machine are real repos: never run it outside a
sandbox. It runs only with a plan, which only the host puts there. For tests, TUNELOOP_DRIVER_ROOT moves /rerun.

Reads /rerun/plan.json, and puts /rerun/shims (the host writes them: shims.py) first on every command's PATH; writes
/rerun/out/: log-<phase>.jsonl (a header line, then a line per step), and before.json, state.json and state/ (phase
before) or task.json, reference.patch and patch-<n>.patch (phase task). Standard library only, but for lines.py beside
it (/rerun/lines.py: how content match keys a line).

Each step that can change files is diffed on its own once it is taken (`Trees.changed`): its record names the files it
changed in each checkout (`changed`) and, for a step that may write (an edit, a write, a patch, a command, a program),
each line it added or removed (`lines`: {checkout: {path: ["+<hash>" | "-<hash>", …]}}, `line_edits`), which the host
reads to say which step last wrote each line of the reference (`snapshot.reference_lines`).

Worktrees are found, not planned: after every step that can make one (EnterWorktree, any command) each checkout's
`git worktree list` names the new ones, which become checkouts from then on. before.json says which checkout the
shell is in when the task starts (`task_checkout`); task.json says which one the task's calls changed the most
(`checkout`), and reference.patch is of that one: a worktree the task itself made is diffed from the commit it was
made at, and one removed before the run ends (the developer's cleanup, `git worktree remove`, ExitWorktree) is still
a checkout, its tree as last seen, read through the repo it was a worktree of, which holds its objects.

A whole session (a study's reference) works on several branches, as its pull requests do, so each branch the calls
moved has a patch of its own, patch-<n>.patch, which task.json's `patches` labels (`write_patches`). A branch ends at
the tree of the checkout that has it (its uncommitted work included), else at its tip, else, deleted, at its last tip
seen; a checkout with a detached HEAD is a place of its own. Each is diffed from where the run's own commits on it
begin (`own_start`): the commit it was made at, its tip when the phase started, or the newest commit from origin it
later took in (a merge, a pull, a rebase), since what came from origin is not the session's work. The branches are
followed after every step that can move one (`Trees.follow`).

The plan (JSON) is the contract with the host's planner. A field marked "recorded" the driver does not read: it is
there for the host and the logs.

  phase          "before" (the default) or "task"
  checkouts      every checkout the session had or made:
    path           absolute, as on the developer's machine
    repo           recorded: the repo it is a checkout of
    remove         true: made during the session (a worktree); phase before starts by removing it
    reset_to       the commit it stood at when the session started; phase before starts by resetting it there and
                   cleaning untracked files. Null, or a commit the sandbox lacks: left as the image has it
    empty          true: a repo the session made. Set aside, so its folder starts empty for the session's commands to
                   fill; at the end of phase before it comes back, with what they left uncommitted laid over it
    anchors        recorded, optional: [{step, commit}], the commits the session's reads fit (`move` steps follow them)
    assumed        recorded, optional: the commit reset_to held before the first anchor replaced it
  steps          the phase's calls, in order (below)
  cwd            the shell's folder when the phase starts
  home           where the harness started: the shell's folder when its own is gone, and where exit_worktree goes
                 back to. Defaults to cwd
  task_checkout  the checkout the task is expected to work in: the one `start` is tagged on, and the reference's
                 when the task changes no checkout. The run decides the reference's otherwise (task.json `checkout`)
  base           recorded: the task checkout's commit at the task's start, as the planner resolved it (the `base` tag
                 the driver makes is the checkout's HEAD when phase before ends)
  started        unix seconds: the task's start, the `start` commit's date. Null: now
  files          optional: {path: content}, files in a checkout that git lacks which the session found there (a
                 gitignored handoff it read whole): phase before writes each the sandbox lacks once the checkouts are
                 reset, and lists it in its repo's info/exclude, so no patch holds it
  needs          optional: the commits the host brought in beyond the snapshot (the planner's `needs`: where a fetch
                 moved origin, a pull's fast-forward, a branch the output showed). Origin's, never the run's own
  faketime       false: commands run at the real time, not the recorded one. Defaults to true
  redact         a regex for key-like strings, or null. The planner has already redacted what matches in the steps
                 (its first three characters, then "-REDACTED") and marked each step it changed `redacted`
  zsh_options    optional: the options zsh runs each line with, as the harness set them (Claude Code's leave
                 `nomatch` on, so a glob that matches nothing fails the line). Defaults to ZSH_OPTIONS

Every step has kind; n (its place in the session's calls; a step the planner adds may carry a string, "move-<n>");
turn; agent (recorded: "main", a subagent's id, or "harness" / "snapshot" for a step the planner adds); tool (the
recorded tool's name); time (when it ran, "YYYY-MM-DD HH:MM:SS" UTC, or null; a shell step runs at it); call
(recorded: the document's call it replays, a program's exec; none on a step the planner adds); and, optional,
redacted. Per kind:

  edit           path; old, new, replace_all (Edit) or edits: [{old, new, replace_all}] (MultiEdit); original
                 (optional: the whole file before the edit; a file unlike it is put back first, or, when redacted,
                 only noted); hunks (optional: Claude Code's structuredPatch, [{oldStart, oldLines, lines}], tried
                 when a single edit's old text is not found)
  write          path, content
  patch          text: a Codex `*** Begin Patch` envelope (Add / Update / Delete File, Move to); cwd: what its
                 relative paths are relative to
  read           path; content (the lines read); start (the first, from 1); lines (how many); total (optional: the
                 file's length in lines; only a read from line 1 with lines == total covers the whole file)
  shell          command; error (the recording failed); timeout (seconds, default 600); result (the recorded output,
                 logged on a divergence); ok_codes (optional: the exits that count as success, default [0]);
                 exit_unknown (optional: the recording kept no exit status, so any exit is taken);
                 cd_kept (optional: when the folder the line leaves the shell in is the next line's, as the harness
                 reads it back: "never" (a Claude Code subagent's line, or one whose recording failed) or "exit 0"
                 (only if it exits 0 here: a Claude Code line whose recording exited 0 or 1). Absent: always);
                 cwd_after (optional: where the harness put the shell back after it); expect_tree (optional: the tree
                 of the commit the command made, checked against HEAD's in the checkout whose HEAD it moved, else in
                 the shell's folder); expect_commit (optional: that commit); adopt (optional: true: a match takes
                 expect_commit in place of the replay's own commit, which has another hash; the plan's needs bring
                 it); checks_removed (recorded, optional: the planner made the line's checks `true`); moves_only
                 (recorded, optional: a check line of which only its `cd`s run, exit_unknown);
                 fetch_tips (optional: {branch: commit}; the planner made the line's `git [-C dir] fetch`
                 `__tr_fetched [-C dir]`, which moves origin's branches there and succeeds: the sandbox has no
                 network); a line's `git [-C dir] push` to origin is `__tr_pushed [-C dir] [-u] [-d] [refspec…]`,
                 which moves origin's branches to what was pushed and succeeds; fetch (recorded: the line fetched); sequenced (recorded: its recording exited 0, so the
                 planner made the `&&`s of its last chain `;`, but after a `cd`); refs (optional: {ref: commit}, the
                 branches the command names that the session's output showed: each made first, in each checkout's
                 repo that lacks it and holds the commit, as GitHub may have deleted it since); shows (recorded:
                 {ref: commit}, what the command's own output showed)
  worktree       path (a relative one from the shell's folder); branch (defaults to the path's last part); created
                 (true: the harness made it, so it is made if missing, from base, else from HEAD); base (optional:
                 the ref it was made from, e.g. origin/HEAD; HEAD when the checkout lacks it). The shell moves there
  exit_worktree  remove (true: the worktree is removed). The shell goes back to home
  move           checkout; to: the checkout put on commit `to`, with its uncommitted work carried on top
  program        source: a Codex `exec` program the planner couldn't read call by call (an input it computes, a
                 call in a loop or a branch), run in node with each `tools.<name>(arg)` taken here: exec_command a
                 shell command (in its workdir, else cwd), apply_patch a patch, the rest nothing; calls: the
                 recorded calls in order ({tool, exit_code, error}), each checked against the call at its place
                 when the tool is the same; cwd; cwd_after; error (the recorded program failed); timeout
  skip           why: not taken (an outside system, a background command, a credential read, a check)
"""

import codecs
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time

try:  # in the package: the host, and tests
    from . import lines as lines_mod
except ImportError:  # `python3 /rerun/driver.py`: beside it, where snapshot._setup puts it
    import lines as lines_mod

WORK = os.environ.get("TUNELOOP_DRIVER_ROOT") or "/rerun"  # the driver's own files (patches it carries); tests move it
PLAN = os.path.join(WORK, "plan.json")
OUT = os.path.join(WORK, "out")
IDX = os.path.join(WORK, "idx")
CWD_FILE = os.path.join(WORK, "cwd")
SCRIPT = os.path.join(WORK, "cmd.sh")
STDOUT = os.path.join(WORK, "stdout")
SHIMS = os.path.join(WORK, "shims")
ASIDE = os.path.join(WORK, "aside")  # repos the session made, set aside while their folder starts empty
PUSHED = os.path.join(WORK, "pushed")  # the phase's offline pushes: a line per branch pushed (`pushed_as`)
MAX_FILE = 2_000_000  # bytes: a larger file of the starting state stays in the image only
CLIP = 2000
LINES_MAX = 20_000  # a step's lines kept, over its checkouts: past this (a build that writes a bundle), cut
REDACT = None  # the planner's pattern for key-like strings (plan["redact"])
ZSH_OPTIONS = "nonomatch noextendedglob nobareglobqual"  # a plan's harness that names none of its own
FAKETIME_LIB = next(
    (
        p
        for p in (
            "/usr/lib/x86_64-linux-gnu/faketime/libfaketime.so.1",
            "/usr/lib/aarch64-linux-gnu/faketime/libfaketime.so.1",
        )
        if os.path.exists(p)
    ),
    None,
)


def clip(s, n=CLIP):
    s = s or ""
    return s if len(s) <= n else s[: n // 2] + f"\n…[{len(s) - n} chars]…\n" + s[-n // 2 :]


def masked(text):
    """Text with key-like strings redacted as the planner redacts them."""
    return REDACT.sub(lambda m: m.group(0)[:3] + "-REDACTED", text) if REDACT and text is not None else text


def git(repo, *args, env=None):
    return subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True, env=env)


def read(path):
    try:
        with open(path, encoding="utf-8", newline="") as f:
            return f.read()
    except (OSError, UnicodeDecodeError):
        return None


def write(path, content):
    os.makedirs(os.path.dirname(path) or "/", exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(content)


def made_at(worktree):
    """The commit a worktree was made at: its HEAD's oldest reflog entry, since the command that made it may have
    committed in it before the driver looks; its HEAD when it has no reflog."""
    oldest = git(worktree, "log", "-g", "--format=%H", "HEAD").stdout.split()
    return oldest[-1] if oldest else git(worktree, "rev-parse", "-q", "--verify", "HEAD").stdout.strip()


def made_at_ref(root, ref):
    """The commit branch `ref` was made at: its reflog's oldest entry ("branch: Created from …"). It outlives a
    worktree that had the branch, which is removed with its own HEAD's reflog."""
    oldest = git(root, "log", "-g", "--format=%H", ref, "--").stdout.split()
    return oldest[-1] if oldest else None


def branch_of(root):
    """The branch a checkout is on; None when its HEAD is detached."""
    return git(root, "symbolic-ref", "-q", "--short", "HEAD").stdout.strip() or None


class Trees:
    """Each checkout's working tree as git would commit it (ignored files left out), through a
    scratch index per checkout, so the checkout's own index is never touched."""

    def __init__(self, roots):
        self.roots = [
            r for r in roots if os.path.isdir(os.path.join(r, ".git")) or os.path.isfile(os.path.join(r, ".git"))
        ]
        # A worktree the replay made, by EnterWorktree or a `git worktree add` of its own: its HEAD when found.
        self.made = {}
        # The checkout whose `git worktree list` named it: its repo, which holds its objects once its folder is gone.
        self.repo_of = {}
        os.makedirs(IDX, exist_ok=True)
        self.last = {}
        self.repos = {}  # checkout -> its repo (the git dir its worktrees share)
        # Per repo, every ref's commit when it was first followed (the phase's start): what was there, not the run's.
        self.stood = {}
        # (repo, branch) -> {"made": the commit it was made at (None: there when the phase started), "stood": its
        # tip then, "tip": its tip when last followed}: a branch deleted by the end keeps its last tip.
        self.seen = {}
        self.branches = {}  # repo -> its branches when last followed
        self.head_was = {}  # checkout -> its HEAD when last followed (`head_name`)

    def repo(self, root):
        if root not in self.repos:
            out = git(root, "rev-parse", "--git-common-dir").stdout.strip()
            self.repos[root] = os.path.realpath(os.path.join(root, out)) if out else None
        return self.repos[root]

    def live(self, repo):
        """A checkout of `repo` whose folder is there, to run git in."""
        return next((r for r in self.roots if os.path.isdir(r) and self.repo(r) == repo), None)

    def follow(self):
        """Each repo's branches where they are now. The first time a repo is followed its refs are what stood.
        Returns what moved since the last follow (AL-282), {checkout: [line, …]}: a branch made, moved or deleted
        (under the checkout its repo was read through), and a checkout's HEAD gone to another branch or, detached, to
        another commit. A HEAD on a branch whose tip moved has the branch's line alone."""
        done, moved = set(), {}
        for root in self.roots:
            if not os.path.isdir(root):
                continue
            lines = moved.setdefault(root, [])
            if (repo := self.repo(root)) is not None and repo not in done:
                done.add(repo)
                lines += self._follow(root, repo)
            head = head_name(root)
            if root in self.head_was and head != self.head_was[root]:
                lines.append(f"HEAD {self.head_was[root]} -> {head}")
            self.head_was[root] = head
        return {root: lines for root, lines in moved.items() if lines}

    def _follow(self, root, repo):
        first = repo not in self.stood
        if first:
            self.stood[repo] = set(git(root, "for-each-ref", "--format=%(objectname)").stdout.split())
        out = git(root, "for-each-ref", "--format=%(objectname) %(refname)", "refs/heads").stdout
        was, now, lines = self.branches.get(repo, set()), set(), []
        for line in out.splitlines():
            tip, _, ref = line.partition(" ")
            key = (repo, ref[len("refs/heads/") :])
            now.add(key[1])
            if key not in self.seen:
                made = None if first else (made_at_ref(root, ref) or tip)
                self.seen[key] = {"made": made, "stood": tip if first else None}
            if not first and key[1] not in was:
                lines.append(f"{key[1]} made at {tip[:9]}")
            elif not first and self.seen[key]["tip"] != tip:
                lines.append(f"{key[1]} {self.seen[key]['tip'][:9]} -> {tip[:9]}")
            self.seen[key]["tip"] = tip
        lines += [f"{name} deleted at {self.seen[(repo, name)]['tip'][:9]}" for name in sorted(was - now)]
        self.branches[repo] = now
        return lines

    def discover(self):
        """Each checkout's worktrees that aren't checkouts here yet, however they were made: a command that runs
        `git worktree add` says so nowhere the planner can read."""
        known = {os.path.realpath(r) for r in self.roots}
        for root in list(self.roots):
            for line in git(root, "worktree", "list", "--porcelain").stdout.splitlines():
                path = line[len("worktree ") :] if line.startswith("worktree ") else None
                if path and os.path.isdir(path) and os.path.realpath(path) not in known:
                    known.add(os.path.realpath(path))
                    self.roots.append(path)
                    # A worktree removed and added again at its path (a review round after the cleanup): where it was
                    # first made stands, since the new one's HEAD reflog starts where the old one ended.
                    self.made.setdefault(path, made_at(path))
                    self.repo_of[path] = root
                    # Its first tree is diffed from the commit it was made at (this time): what the step that made it
                    # wrote there is that step's, as in any checkout.
                    at = made_at(path)
                    self.last[path] = git(path, "rev-parse", f"{at}^{{tree}}").stdout.strip() if at else None

    def at(self, root):
        """Where to run git for checkout `root`: itself, or, once it is gone, the repo it was a worktree of."""
        while not os.path.isdir(root) and root in self.repo_of:
            root = self.repo_of[root]
        return root

    def gone(self):
        """The checkouts seen in this run whose folders are gone, with their trees as last seen."""
        return {root: tree for root, tree in self.last.items() if tree and not os.path.isdir(root)}

    def holding(self, path):
        """The deepest checkout that holds `path`, or None."""
        hits = [r for r in self.roots if path == r or path.startswith(r.rstrip("/") + "/")]
        return max(hits, key=len, default=None)

    def env(self, root):
        return {**os.environ, "GIT_INDEX_FILE": os.path.join(IDX, re.sub(r"\W", "_", root))}

    def tree(self, root):
        """`root`'s tree as it stands, without the checkouts inside it (a worktree under a `.claude/` the repo doesn't
        ignore), which `git add -A` would take for embedded repositories: each is its own checkout's work."""
        env = self.env(root)
        inside = [os.path.relpath(r, root) for r in self.roots if r != root and r.startswith(root.rstrip("/") + "/")]
        if inside:  # one taken before it was found as a checkout goes, too
            git(root, "rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", *inside, env=env)
        git(root, "add", "-A", "--", ".", *(f":(exclude,literal){r}" for r in inside), env=env)
        return git(root, "write-tree", env=env).stdout.strip()

    def changed(self, lines=None):
        """{checkout: [status and path, …]} since the last call. `lines`, a dict, takes each checkout's line edits
        from the same diff ({checkout: {path: [±hash, …]}}, `line_edits`)."""
        out = {}
        for root in self.roots:
            if not os.path.isdir(root):
                continue  # removed: its last tree stands
            now = self.tree(root)
            before = self.last.get(root)
            if before and now and before != now:
                out[root] = git(root, "diff-tree", "-r", "--name-status", "--no-renames", before, now).stdout.split(
                    "\n"
                )[:200]
                out[root] = [x.replace("\t", " ") for x in out[root] if x]
                if lines is not None and (edits := line_edits(root, before, now)):
                    lines[root] = edits
            self.last[root] = now
        return out

    def heads(self):
        return {
            root: {
                "tree": self.tree(root),
                "head": git(root, "rev-parse", "HEAD").stdout.strip(),
                "head_tree": git(root, "rev-parse", "HEAD^{tree}").stdout.strip(),
            }
            for root in self.roots
        }


def line_edits(root, a, b):
    """{path: ["+<hash>" | "-<hash>", …]}: the lines the diff from tree `a` to tree `b` adds and removes (`-p
    --unified=0`, no renames, as `changed` names its files), each as content match keys it (`diff_lines`)."""
    got = subprocess.run(
        ["git", "-C", root, "-c", "core.quotePath=false", "diff-tree", "-r", "-p", "--unified=0", "--no-renames",
         "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", a, b],
        capture_output=True,
    )  # fmt: skip
    return diff_lines(got.stdout.decode("utf-8", "replace"))


def _diff_name(raw):
    """The repo-relative path a diff's `--- a/x` or `+++ b/x` names (git quotes a name beyond plain characters, and
    ends one with a space in a tab); None for /dev/null."""
    raw = raw.rstrip("\t")
    if raw.startswith('"') and raw.endswith('"') and len(raw) > 1:
        raw = codecs.escape_decode(raw[1:-1].encode())[0].decode("utf-8", "replace")
    return raw[2:] if raw[:2] in ("a/", "b/") else None


def diff_lines(text):
    """{path: ["+<hash>" | "-<hash>", …]} of a diff (a step's, or a reference's patch), in its order: each changed
    line normalized and hashed (`lines.normalize`, `lines.line_hash`), one that means nothing alone (blank, a brace)
    left out, and a generated file (a lockfile) left out whole (`lines.is_generated`), as content match keys a PR's."""
    out, path, header = {}, None, False  # `---`/`+++` name files only before a diff's first hunk
    for line in text.split("\n"):
        if line.startswith("diff --git "):
            path, header = None, True
        elif header and line.startswith("--- "):
            path = _diff_name(line[4:])
        elif header and line.startswith("+++ "):
            path = _diff_name(line[4:]) or path
        elif line.startswith("@@"):
            header = False
        elif not header and path and line[:1] in ("+", "-") and not lines_mod.is_generated(path):
            if n := lines_mod.normalize(line[1:]):
                out.setdefault(path, []).append(line[0] + lines_mod.line_hash(n))
    return out


def took(rec, trees):
    """The step's own diff, on its record: the files it changed (`changed`) and the lines (`lines`), at most
    LINES_MAX of them (`lines_cut`: how many more there were)."""
    lines = {}
    if changed := trees.changed(lines):
        rec["changed"] = changed
    kept, cut = 0, 0
    for root in list(lines):
        for path in list(lines[root]):
            room = max(LINES_MAX - kept, 0)
            cut += max(len(lines[root][path]) - room, 0)
            lines[root][path] = lines[root][path][:room]
            kept += len(lines[root][path])
            if not lines[root][path]:
                del lines[root][path]
        if not lines[root]:
            del lines[root]
    if lines:
        rec["lines"] = lines
    if cut:
        rec["lines_cut"] = cut


# --- file edits -----------------------------------------------------------------------------


def apply_hunks(content, hunks):
    """Claude Code's structuredPatch: [{oldStart, oldLines, lines: [' ctx', '-old', '+new']}], applied last
    hunk first so earlier line numbers hold; None when a hunk's old lines are not where it says."""
    lines = content.split("\n")
    for h in sorted(hunks, key=lambda h: -h.get("oldStart", 0)):
        old = [x[1:] for x in h.get("lines", []) if x[:1] in (" ", "-")]
        new = [x[1:] for x in h.get("lines", []) if x[:1] in (" ", "+")]
        at = max(h.get("oldStart", 1) - 1, 0)
        if lines[at : at + len(old)] != old:
            return None
        lines[at : at + len(old)] = new
    return "\n".join(lines)


def edit(step, put_back=lambda: None):
    """Edit / MultiEdit. (status, why). A file unlike the recorded original is put back first, and `put_back` called
    then: what that changed is not the edit's own."""
    path, why, status = step["path"], "", "ok"
    content = read(path)
    original = step.get("original")
    if original is not None and step.get("redacted"):
        if masked(content) != original:
            status, why = "noted", "the file differed from the (redacted) original the edit recorded"
    elif original is not None and content != original:
        status, why = (
            "resynced",
            "the file differed from the original the edit recorded"
            if content is not None
            else "the file was missing; the edit recorded its original",
        )
        content = original
        write(path, content)
        put_back()
    edits = step.get("edits") or [
        {"old": step.get("old"), "new": step.get("new"), "replace_all": step.get("replace_all")}
    ]
    for e in edits:
        old, new = e.get("old") or "", e.get("new") or ""
        if content is None and not old:
            content = new
        elif content is not None and old and old in content:
            content = content.replace(old, new) if e.get("replace_all") else content.replace(old, new, 1)
        elif content is not None and new and new in content:
            why = (why + "; " if why else "") + "already in"  # the commit the tree moved to holds it
        else:
            patched = (
                apply_hunks(content, step["hunks"])
                if step.get("hunks") and content is not None and len(edits) == 1
                else None
            )
            if patched is None:
                return "diverged", "missing file" if content is None else "old text not found"
            content, why = patched, (why + "; " if why else "") + "applied from the recorded hunks"
    write(path, content)
    return status, why


def patch(step):
    """A Codex `*** Begin Patch` envelope: Add / Update / Delete File, Move to."""
    sections = []
    for line in step["text"].split("\n"):
        m = re.match(r"^\*\*\* (Add|Update|Delete) File: (.+)$", line)
        if m:
            sections.append([m.group(1), m.group(2).strip(), [], None])
        elif line.startswith("*** Move to: ") and sections:
            sections[-1][3] = line.split(": ", 1)[1].strip()
        elif sections and not line.startswith("*** "):
            sections[-1][2].append(line)
    for kind, raw, body, move in sections:
        path = raw if os.path.isabs(raw) else os.path.join(step.get("cwd") or "/", raw)
        if kind == "Delete":
            if os.path.exists(path):
                os.remove(path)
            continue
        if kind == "Add":
            write(path, "\n".join(x[1:] for x in body if x.startswith("+")) + "\n")
            continue
        content = read(path)
        if content is None:
            return "diverged", f"missing file {raw}"
        hunks, cur = [], None
        for x in body:
            if x.startswith("@@"):
                cur = []
                hunks.append(cur)
            elif x[:1] in ("+", "-", " "):
                if cur is None:
                    cur = []
                    hunks.append(cur)
                cur.append(x)
        for h in hunks:
            old = "\n".join(x[1:] for x in h if x[:1] in (" ", "-"))
            new = "\n".join(x[1:] for x in h if x[:1] in (" ", "+"))
            if old and old in content:
                content = content.replace(old, new, 1)
            elif not (new and new in content):
                return "diverged", f"patch hunk not found in {raw}"
        target = path if not move else (move if os.path.isabs(move) else os.path.join(step.get("cwd") or "/", move))
        write(target, content)
        if move and target != path:
            os.remove(path)
    return "ok", ""


def check_read(step, may_reset=True):
    """A Read's content against the file now; a whole-file read that differs puts the file back to it (only in a
    checkout: `may_reset`). A read from the wire may not know the file's length (no `total`): it never shows it
    covered the whole file, so it never puts a file back."""
    path, want = step["path"], step["content"]
    content = read(path)
    whole = (
        step.get("total") is not None
        and step.get("start", 1) == 1
        and step.get("lines") == step["total"]
        and not step.get("redacted")
        and may_reset
    )
    if step.get("redacted"):
        content = masked(content)  # compared as recorded; a file is never put back from a redacted read
    if content is None:
        if whole:
            write(path, want if want.endswith("\n") or not want else want + "\n")
            return "resynced", "missing file; put in as the read showed it"
        return "diverged", "missing file"
    lines = content.split("\n")
    at = max(step.get("start", 1) - 1, 0)
    got = "\n".join(lines[at : at + (step.get("lines") or 0)])
    if got.rstrip("\n") == want.rstrip("\n"):
        return "ok", ""
    if whole:
        write(path, want + ("\n" if content.endswith("\n") and not want.endswith("\n") else ""))
        return "resynced", "the file differed from what the read showed"
    return "diverged", "the lines read differ"


# --- shell -----------------------------------------------------------------------------------


def existing(path):
    """The path, or its nearest folder that exists."""
    while path and path != "/" and not os.path.isdir(path):
        path = os.path.dirname(path)
    return path or "/"


def new_branches(command):
    """`checkout -b`, `switch -c` and `worktree add -b` as their forcing forms: the image holds the task's later
    branches, so a branch the session made may already be there; it is made at the current commit all the same."""
    command = re.sub(r"\b(git(?:\s+-C\s+\S+)?\s+checkout(?:\s+-[qf]+)*)\s+-b\b", r"\1 -B", command)
    command = re.sub(r"\b(git(?:\s+-C\s+\S+)?\s+switch(?:\s+-[qf]+)*)\s+(?:-c|--create)\b", r"\1 -C", command)
    return re.sub(r"\b(git(?:\s+-C\s+\S+)?\s+worktree\s+add\b(?:\s+(?!-b\b)[^\s;&|]+)*?)\s+-b\b", r"\1 -B", command)


OFFLINE_FETCH = "__tr_fetched"  # plan.OFFLINE_FETCH: what the planner put where the line ran `git fetch`


def offline_fetch(tips):
    """The shell function a line's `git [-C dir] fetch` became: origin's branches moved to `tips` ({branch: commit},
    where they stood when it ran) in the repo it would have fetched into, and success, as the fetch had."""
    moves = "".join(
        f'git -C "$__d" update-ref {shlex.quote("refs/remotes/origin/" + b)} {shlex.quote(sha)} 2>/dev/null; '
        for b, sha in sorted((tips or {}).items())
    )
    return f'{OFFLINE_FETCH}() {{ __d=.; [ "$1" = -C ] && __d=$2; {moves}return 0; }}\n'


OFFLINE_PUSH = "__tr_pushed"  # plan.OFFLINE_PUSH: what the planner put where the line ran `git push` to origin

# The shell function a line's `git [-C dir] push` became (`-u`, `-d`, then the refspecs as written): what a push that
# succeeded does to the repo it ran in, and success. origin's branch moved to each pushed commit, the upstream set for
# -u, a deleted one removed; with no refspec, the current branch to its upstream (else its own name). A tag pushes no
# branch of origin's. Each branch pushed is a line of `PUSHED` (`pushed_as`). Braces around every name: zsh reads
# `$name:x` as a modifier.
OFFLINE_PUSH_FN = r"""__tr_pushed() {
  __d=.; [ "$1" = -C ] && { __d=$2; shift 2; }
  __u=; __x=
  while [ $# -gt 0 ]; do case "$1" in -u) __u=1; shift;; -d) __x=1; shift;; *) break;; esac; done
  if [ $# -eq 0 ]; then
    __b=$(git -C "${__d}" symbolic-ref -q --short HEAD) || return 0
    __m=$(git -C "${__d}" config "branch.${__b}.merge")
    set -- "${__b}:${__m:-${__b}}"
  fi
  for __s in "$@"; do
    __s=${__s#+}
    case "${__s}" in *:*) __src=${__s%%:*}; __dst=${__s#*:};; *) __src=${__s}; __dst=${__s};; esac
    [ "${__src}" = HEAD ] && __src=$(git -C "${__d}" symbolic-ref -q --short HEAD || echo HEAD)
    [ "${__dst}" = HEAD ] && __dst=${__src}
    __src=${__src#refs/heads/}; __dst=${__dst#refs/heads/}
    case "${__dst}" in ''|HEAD|refs/*) continue;; esac
    if [ -n "${__x}" ] || [ -z "${__src}" ]; then
      git -C "${__d}" update-ref -d "refs/remotes/origin/${__dst}" 2>/dev/null; continue
    fi
    if ! git -C "${__d}" show-ref -q --verify "refs/heads/${__src}"; then
      git -C "${__d}" show-ref -q --verify "refs/tags/${__src}" && continue
    fi
    __c=$(git -C "${__d}" rev-parse -q --verify "${__src}^{commit}") || continue
    git -C "${__d}" update-ref "refs/remotes/origin/${__dst}" "${__c}" 2>/dev/null
    git -C "${__d}" show-ref -q --verify "refs/heads/${__src}" || continue
    printf '%s\t%s\t%s\n' "$(git -C "${__d}" rev-parse --path-format=absolute --git-common-dir)" "${__src}" \
      "${__dst}" >> @PUSHED@
    if [ -n "${__u}" ]; then
      git -C "${__d}" config "branch.${__src}.remote" origin
      git -C "${__d}" config "branch.${__src}.merge" "refs/heads/${__dst}"
    fi
  done
  return 0
}
"""


def make_refs(plan, refs):
    """A step's `refs` ({ref: commit}): the branches its command names that the session's own output showed, made in
    each checkout's repo that lacks them and holds the commit. GitHub deleted them after the session, so the
    snapshot's checkout never had them. The refs made, in order."""
    made = []
    for c in plan["checkouts"]:
        root = c["path"]
        if not os.path.isdir(root) or git(root, "rev-parse", "--git-dir").returncode:
            continue
        for ref, sha in sorted(refs.items()):
            if git(root, "cat-file", "-e", sha + "^{commit}").returncode:
                continue
            if git(root, "update-ref", ref, sha, "").returncode == 0:  # "": only where the ref doesn't exist
                made.append(ref)
    return made


def head_of(root):
    return git(root, "rev-parse", "-q", "--verify", "HEAD").stdout.strip()


def head_name(root):
    """Where `root`'s HEAD is: its branch, or, detached, its commit (9 characters)."""
    on = git(root, "symbolic-ref", "-q", "--short", "HEAD").stdout.strip()
    return on or head_of(root)[:9]


def check_commit(step, state, roots, heads):
    """A command that committed, against the recorded commit (`expect_tree`, `expect_commit`): the tree it left in
    the checkout whose HEAD it moved (`heads`: each checkout's before it), else in the shell's folder, as the harness
    may have put the shell back elsewhere. With `adopt`, a match takes the recorded commit (`adopt`)."""
    tree = lambda root: git(root, "rev-parse", "HEAD^{tree}").stdout.strip()
    moved = [r for r in roots if os.path.isdir(r) and head_of(r) != heads.get(r)]
    where = next((r for r in moved if tree(r) == step["expect_tree"]), state["cwd"])
    got = tree(where)
    if got != step["expect_tree"]:
        return {
            "commit_tree": "differs",
            "commit_diff": (
                git(where, "diff", "--stat", step["expect_tree"], got).stdout[-1500:]
                if git(where, "cat-file", "-e", step["expect_tree"]).returncode == 0
                else "the recorded commit is not here"
            ),
        }
    if not step.get("adopt"):
        return {"commit_tree": "same"}
    why = adopt(where, step["expect_commit"])
    return {"commit_tree": "same", **({"not_adopted": why} if why else {"adopted": step["expect_commit"]})}


def adopt(root, sha):
    """The recorded commit `sha` in place of the one the replay just made with the same tree (its own author and time
    give it another hash, which the session's history never names): HEAD's branch moved to it, and what else the line
    pointed at the replay's commit (origin's branch, after a push; a branch made from it) with it. The index and the
    files stay as they are: the tree is the same. Why not, or ""."""
    old = head_of(root)
    if old == sha:
        return ""
    if git(root, "cat-file", "-e", sha + "^{commit}").returncode:
        return "the recorded commit is not here"
    subject = git(root, "log", "-1", "--format=%s", sha).stdout.strip()
    if git(root, "update-ref", "-m", f"commit: {subject}", "HEAD", sha, old).returncode:
        return "HEAD did not move"
    refs = git(root, "for-each-ref", "--points-at", old, "--format=%(refname)", "refs/heads", "refs/remotes")
    for ref in refs.stdout.split():
        git(root, "update-ref", ref, sha, old)
    return ""


def shell(step, state, faketime):
    cwd = state["cwd"] if os.path.isdir(state["cwd"]) else existing(state["home"])
    command = step["command"] if step.get("error") else new_branches(step["command"])
    with open(SCRIPT, "w") as f:
        f.write(
            f'[ -n "$ZSH_VERSION" ] && setopt {" ".join(map(shlex.quote, state["zsh_options"].split()))}\n'
            + f"trap 'pwd -P > {CWD_FILE}' EXIT\n"
            + (offline_fetch(step.get("fetch_tips")) if OFFLINE_FETCH in command else "")
            + (OFFLINE_PUSH_FN.replace("@PUSHED@", shlex.quote(PUSHED)) if OFFLINE_PUSH in command else "")
            + f"cd {shlex.quote(cwd)} || exit 97\n{command}\n"
        )
    env = {
        **os.environ,
        "PATH": f"{SHIMS}:{os.environ.get('PATH', '')}",
        "GIT_EDITOR": "true",
        "EDITOR": "true",
        "VISUAL": "true",
        "GIT_TERMINAL_PROMPT": "0",
        "PAGER": "cat",
        "GIT_PAGER": "cat",
        # the sandbox has no network: toolchains that would download (rustup's auto-install, cargo's index) fail
        # at once rather than retrying to the step's timeout
        "RUSTUP_AUTO_INSTALL": "0",
        "RUSTUP_MAX_RETRIES": "0",
        "CARGO_NET_OFFLINE": "true",
        "CARGO_NET_RETRY": "0",
        # and the package managers take what their caches hold, or fail at once: npm and pnpm (npx, `pnpm dlx`)
        # otherwise retry a download for over a minute, corepack fetches the pnpm or yarn a repo pins
        "npm_config_offline": "true",
        "COREPACK_ENABLE_NETWORK": "0",
        "UV_OFFLINE": "1",
        "PIP_NO_INDEX": "1",
        "YARN_ENABLE_OFFLINE_MODE": "1",
    }
    if faketime and FAKETIME_LIB and step.get("time"):
        env.update({"LD_PRELOAD": FAKETIME_LIB, "FAKETIME": "@" + step["time"], "FAKETIME_DONT_FAKE_MONOTONIC": "1"})
    try:
        os.remove(CWD_FILE)
    except OSError:
        pass
    shell_bin = state["shell"]
    t0 = time.time()
    with open(STDOUT, "w") as out:
        p = subprocess.Popen(
            [shell_bin, "-f", SCRIPT] if shell_bin.endswith("zsh") else [shell_bin, SCRIPT],
            stdin=subprocess.DEVNULL,
            stdout=out,
            stderr=subprocess.STDOUT,
            env=env,
            cwd=cwd,
            start_new_session=True,
        )
        try:
            rc = p.wait(timeout=step.get("timeout") or 600)
        except subprocess.TimeoutExpired:
            rc = None
        try:
            os.killpg(p.pid, signal.SIGKILL)  # whatever it left running in the background
        except OSError:
            pass
    output = read(STDOUT) or ""
    new_cwd = (read(CWD_FILE) or "").strip()
    kept = step.get("cd_kept")
    if new_cwd and os.path.isdir(new_cwd) and (kept is None or kept == "exit 0" and rc == 0):
        state["cwd"] = new_cwd
    if step.get("cwd_after"):
        state["cwd"] = step["cwd_after"]  # the harness put the shell back (Claude Code: "Shell cwd was reset to …")
    secs = round(time.time() - t0, 1)
    if rc is None:
        return "diverged", "timed out", None, output, secs
    if not step.get("exit_unknown") and (rc not in step.get("ok_codes", [0])) != bool(step.get("error")):
        why = f"exit {rc}; the recording {'failed' if step.get('error') else 'succeeded'}"
        return "diverged", why, rc, output, secs
    return "ok", "", rc, output, secs


# --- Codex programs --------------------------------------------------------------------------

PROGRAM = os.path.join(WORK, "program.js")
PROGRAM_HOST = os.path.join(WORK, "program-host.mjs")
PROGRAM_ERR = os.path.join(WORK, "program.err")

# Codex's `exec` runtime, as far as a program needs it: `tools.<name>(arg)` for each of its tools, asked of the
# driver over stdout and answered on stdin, one JSON line each; `text(v)` what it prints. Its own console output
# goes to stderr, never into the conversation with the driver.
PROGRAM_HOST_JS = r"""
import { createInterface } from 'node:readline'
import { readFileSync } from 'node:fs'
const say = (m) => process.stdout.write(JSON.stringify(m) + '\n')
const waiting = new Map()
let next = 0
const lines = createInterface({ input: process.stdin })
lines.on('line', (line) => {
  const m = JSON.parse(line)
  const w = waiting.get(m.id)
  if (w) { waiting.delete(m.id); w(m.result) }
})
const ask = (tool, arg) => new Promise((resolve) => { const id = next++; waiting.set(id, resolve); say({ id, tool, arg }) })
const tools = new Proxy({}, { get: (_, name) => (arg) => ask(String(name), arg) })
const printed = []
const text = (v) => { printed.push(typeof v === 'string' ? v : JSON.stringify(v)) }
for (const k of ['log', 'info', 'warn', 'debug']) console[k] = (...a) => process.stderr.write(a.join(' ') + '\n')
const AsyncFunction = (async () => {}).constructor
try {
  await new AsyncFunction('tools', 'text', 'image', readFileSync(process.argv[2], 'utf8'))(tools, text, () => {})
  say({ done: true, printed })
} catch (e) {
  say({ done: false, error: String((e && e.stack) || e), printed })
}
lines.close()
"""


def program(step, state, faketime):
    """A Codex `exec` program the planner couldn't read (a call whose input it computes, one in a loop or a branch):
    run in node, each tool it calls taken here as the step it would be. (status, why, [a record per call]).

    A call is checked against the recorded one at its place (`calls`) when they are the same tool: a loop makes more
    calls than the program has places, and those take any exit."""
    node = shutil.which("node")
    if not node:
        return "diverged", "no node in the sandbox to run the program with", []
    write(PROGRAM_HOST, PROGRAM_HOST_JS)
    write(PROGRAM, step["source"])
    home = step.get("cwd") or state["cwd"]
    recorded = step.get("calls") or []
    deadline = time.time() + (step.get("timeout") or 600)
    calls, end = [], None
    with open(PROGRAM_ERR, "w") as err:
        p = subprocess.Popen(
            [node, PROGRAM_HOST, PROGRAM],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=err,
            text=True,
            cwd=home if os.path.isdir(home) else existing(home),
            start_new_session=True,
        )
        # a program that hangs between its calls (a loop, a promise never settled) asks nothing: ended at the deadline
        watchdog = threading.Timer(max(deadline - time.time(), 1), lambda: kill_group(p.pid))
        watchdog.daemon = True
        watchdog.start()
        for line in p.stdout:
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if "done" in msg:
                end = msg
                break
            if time.time() > deadline:
                break
            want = recorded[len(calls)] if len(calls) < len(recorded) else None
            want = want if want and want.get("tool") == msg.get("tool") else None
            state["cwd"] = home  # Codex runs each command in its workdir, else the session's folder
            result, rec = program_call(msg.get("tool"), msg.get("arg"), want, home, state, faketime, deadline)
            calls.append(rec)
            p.stdin.write(json.dumps({"id": msg.get("id"), "result": result}) + "\n")
            p.stdin.flush()
        watchdog.cancel()
        try:
            p.stdin.close()
            p.wait(timeout=10)
        except (OSError, subprocess.TimeoutExpired):
            pass
        kill_group(p.pid)
    if step.get("cwd_after"):
        state["cwd"] = step["cwd_after"]
    off = [c for c in calls if c["status"] == "diverged"]
    if end is None:
        why = (
            "timed out"
            if time.time() > deadline
            else "the program ended without saying how: " + clip(read(PROGRAM_ERR), 300)
        )
        return "diverged", why, calls
    if not end.get("done") and not step.get("error"):
        return "diverged", "the program failed: " + clip(end.get("error"), 300), calls
    if off:
        return "diverged", f"{len(off)} of its {len(calls)} calls diverged", calls
    return "ok", "", calls


def kill_group(pid):
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        pass


def program_call(tool, arg, want, home, state, faketime, deadline):
    """One `tools.<name>(arg)` of a running program: (what the program gets back, its record)."""
    arg = arg if isinstance(arg, dict) else {"input": arg} if isinstance(arg, str) else {}
    left = max(int(deadline - time.time()), 1)
    if tool == "exec_command":
        cmd = arg.get("cmd") if isinstance(arg.get("cmd"), str) else ""
        workdir = arg.get("workdir") if isinstance(arg.get("workdir"), str) else None
        sub = {
            "command": f"cd {shlex.quote(workdir)} && {cmd}" if workdir else cmd,
            "error": bool(want and want.get("error")),
            "exit_unknown": want is None or want.get("exit_code") is None,
            "time": None,
            "timeout": min(left, 600),
        }
        status, why, rc, output, secs = shell(sub, state, faketime)
        rec = {"tool": tool, "status": status, "why": why, "rc": rc, "secs": secs}
        if status != "ok":
            rec.update(command=clip(cmd, 300), out=clip(output, 600))
        return {"output": output, "exit_code": rc, "wall_time_seconds": secs}, rec
    if tool == "apply_patch":
        if want and want.get("error"):  # as a failed or refused edit is skipped outside a program: the program is
            # told it failed, as it was then, and nothing is applied
            why = "the patch failed or was refused in the recording"
            return {"output": f"Failed: {why}", "exit_code": 1}, {"tool": tool, "status": "skipped", "why": why}
        text = arg.get("input") or arg.get("patch") or ""
        status, why = patch({"text": text, "cwd": arg.get("workdir") or home}) if text else ("diverged", "no patch")
        files = re.findall(r"^\*\*\* (?:Add|Update|Delete) File: (.+)$", text, re.M)
        out = "Success. Updated the following files:\n" + "\n".join(files) if status == "ok" else f"Failed: {why}"
        return {"output": out, "exit_code": 0 if status == "ok" else 1}, {"tool": tool, "status": status, "why": why}
    # write_stdin (a command the driver already ran to its end), the plan, the web, MCP: nothing to take
    return {"output": "", "exit_code": None}, {"tool": tool, "status": "skipped", "why": "nothing here to take"}


def worktree(step, state):
    path = os.path.normpath(os.path.join(state["cwd"], step["path"]))  # Claude Code: `resolve(getCwd(), path)`
    if step.get("created") and not os.path.isdir(path):
        repo = git(state["cwd"], "rev-parse", "--show-toplevel").stdout.strip() or state["home"]
        base = step.get("base")
        if not base or git(repo, "rev-parse", "-q", "--verify", base + "^{commit}").returncode:
            base = "HEAD"
        r = git(repo, "worktree", "add", "-B", step.get("branch") or os.path.basename(path), path, base)
        if r.returncode:
            return "diverged", "could not make the worktree: " + clip(r.stderr, 300)
    state["cwd"] = path
    return "ok", ""


# --- the run ------------------------------------------------------------------------------


def inside(plan, path, trees=None):
    """In a checkout: one the plan names, or a worktree the replay made (`trees`)."""
    roots = [c["path"] for c in plan["checkouts"]] + (trees.roots if trees else [])
    return any(path == r or path.startswith(r.rstrip("/") + "/") for r in roots)


def carry(root, base, trees):
    """Put checkout `root` on commit `base` with its uncommitted work (as the rerun made it) on top, three-way where
    plain does not fit; {files, how, rejected}, or None when the commit is not here. A `move` step: the evidence pins
    the tree to a commit the session shows no command for (a pull, a checkout elsewhere)."""
    if not os.path.isdir(root) or git(root, "cat-file", "-e", base + "^{commit}").returncode:
        return None
    now, head = trees.tree(root), git(root, "rev-parse", "HEAD^{tree}").stdout.strip()
    own = git(root, "diff", "--binary", "--no-renames", "--no-color", head, now).stdout if head and now else ""
    git(root, "reset", "-q", "--hard", base)
    git(root, "clean", "-q", "-fd")
    rec = {"files": len(re.findall(r"^diff --git ", own, re.M)), "how": "nothing to carry", "rejected": []}
    if own:
        path = os.path.join(WORK, "own-" + re.sub(r"\W", "_", root) + ".patch")
        with open(path, "w") as f:
            f.write(own)
        if git(root, "apply", "--whitespace=nowarn", path).returncode == 0:
            rec["how"] = "applied"
        elif git(root, "apply", "--3way", "--whitespace=nowarn", path).returncode == 0:
            git(root, "reset", "-q")
            rec["how"] = "applied three-way"
        else:
            git(root, "reset", "-q", "--hard", base)
            git(root, "clean", "-q", "-fd")
            err = git(root, "apply", "--reject", "--whitespace=nowarn", path).stderr
            rejects = git(root, "ls-files", "--others", "--", "*.rej").stdout.split("\n")  # *.rej is often ignored
            rejects = [x for x in rejects if x]
            # a file that fails whole (it already exists, or is missing, at the base) leaves no .rej: git names it
            named = set(re.findall(r"^error: patch failed: (.+):\d+$", err, re.M))
            named |= set(re.findall(r"^error: (?!patch failed: )([^:\n]+): ", err, re.M))
            named |= set(re.findall(r"binary patch to '([^']+)'", err))
            failed = sorted({x[:-4] for x in rejects} | named)
            rec.update(how="applied in part", rejected=failed[:50] or ["(git apply failed; no .rej left)"])
            for x in rejects:
                os.remove(os.path.join(root, x))
    return rec


def prepare(plan):
    """Each checkout as it stood when the session started: at its commit then, without what the image laid on top;
    checkouts the session made later are removed; a repo the session made (`empty`) is set aside and replaced by an
    empty folder, for the session's own commands to fill."""
    notes = []
    for c in sorted(plan["checkouts"], key=lambda c: -len(c["path"])):
        if c.get("remove"):
            subprocess.run(["rm", "-rf", c["path"]])
            notes.append(f"removed {c['path']} (made during the session)")
        elif c.get("empty") and os.path.isdir(c["path"]):
            aside = os.path.join(ASIDE, re.sub(r"\W", "_", c["path"]))
            os.makedirs(ASIDE, exist_ok=True)
            subprocess.run(["mv", c["path"], aside])
            os.makedirs(c["path"], exist_ok=True)
            notes.append(f"{c['path']}: made by the session; started empty")
    for c in sorted(plan["checkouts"], key=lambda c: len(c["path"])):
        if c.get("remove") or c.get("empty") or not c.get("reset_to") or not os.path.isdir(c["path"]):
            continue
        if git(c["path"], "cat-file", "-e", c["reset_to"] + "^{commit}").returncode:
            notes.append(f"{c['path']}: {c['reset_to'][:9]} is not in the sandbox's history; left as the image has it")
            continue
        git(c["path"], "reset", "-q", "--hard", c["reset_to"])
        git(c["path"], "clean", "-q", "-fd")
        notes.append(f"{c['path']}: reset to {c['reset_to'][:9]}")
    return notes + lay_in(plan)


def lay_in(plan):
    """The plan's `files` the sandbox lacks, written as the session found them and dated its start, each listed in its
    repo's info/exclude (a worktree's `.git` is a file: its repo's), so no patch holds them."""
    notes = []
    roots = [c["path"].rstrip("/") for c in plan["checkouts"] if not c.get("remove")]
    for path, content in sorted((plan.get("files") or {}).items()):
        if os.path.lexists(path):
            continue
        write(path, content)
        if plan.get("started"):
            os.utime(path, (plan["started"], plan["started"]))
        root = max((r for r in roots if path.startswith(r + "/")), key=len, default=None)
        exclude = git(root, "rev-parse", "--git-path", "info/exclude").stdout.strip() if root else ""
        if exclude:
            exclude = os.path.join(root, exclude)
            os.makedirs(os.path.dirname(exclude), exist_ok=True)
            with open(exclude, "a") as f:
                f.write(path[len(root) + 1 :] + "\n")
        notes.append(f"{path}: laid in as the session found it")
    return notes


def restore_made(plan, trees):
    """A repo the session made: its real history (as the image has it, dependencies installed) comes back, with what
    the session's own run left in the folder laid over it as uncommitted work."""
    out = {}
    for c in plan["checkouts"]:
        aside = os.path.join(ASIDE, re.sub(r"\W", "_", c["path"]))
        if not c.get("empty") or not os.path.isdir(aside):
            continue
        made = c["path"] + ".replayed"
        # the session's own work is what its run left uncommitted; what it committed, the real history holds (the run's
        # version of a committed file may have drifted, and is no part of the starting state)
        head = (
            git(c["path"], "rev-parse", "-q", "--verify", "HEAD").stdout.strip()
            if os.path.isdir(os.path.join(c["path"], ".git"))
            else ""
        )
        own = ""
        if head:
            env = {**os.environ, "GIT_INDEX_FILE": os.path.join(IDX, "made-" + re.sub(r"\W", "_", c["path"]))}
            os.makedirs(IDX, exist_ok=True)
            git(c["path"], "add", "-A", env=env)
            tree = git(c["path"], "write-tree", env=env).stdout.strip()
            own = git(c["path"], "diff", "--binary", "--no-renames", "--no-color", "HEAD^{tree}", tree).stdout
        subprocess.run(["mv", c["path"], made])
        subprocess.run(["mv", aside, c["path"]])
        if head:
            patch = os.path.join(WORK, "made-" + re.sub(r"\W", "_", c["path"]) + ".patch")
            with open(patch, "w") as f:
                f.write(own)
            ok = (
                not own
                or git(c["path"], "apply", "--whitespace=nowarn", patch).returncode == 0
                or git(c["path"], "apply", "--3way", "--whitespace=nowarn", patch).returncode == 0
            )
            git(c["path"], "reset", "-q")
            out[c["path"]] = {
                "how": "its uncommitted work carried onto the repo as the image has it",
                "files": len(re.findall(r"^diff --git ", own, re.M)),
                "applied": ok,
            }
        else:  # the run made no repository there: every file it left is laid over the real checkout
            subprocess.run(
                [
                    "bash",
                    "-c",
                    f"cd {shlex.quote(made)} && tar cf - --exclude=./.git . | (cd {shlex.quote(c['path'])} && tar xf -)",
                ]
            )
            out[c["path"]] = {"how": "the files the run left, laid over the repo as the image has it"}
        subprocess.run(["rm", "-rf", made])
    trees.changed()
    return out


def mark_start(plan, trees, current=None):
    """`start` in each checkout: its tree as it stands now, the session's uncommitted work included, committed on
    top of HEAD without touching the index or HEAD (what grading diffs the candidate's work from). Tags are shared
    by a repo's worktrees, so each checkout's own is also its per-worktree `refs/worktree/start`, and `current` (the
    task's checkout) is tagged last: in a repo with several, `start` is the task's."""
    out = {}
    current = current or plan.get("task_checkout")
    for root in sorted(trees.roots, key=lambda r: r == current):
        tree = trees.tree(root)
        head = git(root, "rev-parse", "-q", "--verify", "HEAD").stdout.strip()
        env = {
            **os.environ,
            "GIT_AUTHOR_NAME": "replay",
            "GIT_AUTHOR_EMAIL": "replay@tuneloop",
            "GIT_COMMITTER_NAME": "replay",
            "GIT_COMMITTER_EMAIL": "replay@tuneloop",
        }
        if plan.get("started"):
            env.update(GIT_AUTHOR_DATE=f"{plan['started']} +0000", GIT_COMMITTER_DATE=f"{plan['started']} +0000")
        args = ["commit-tree", tree, "-m", "start"] + (["-p", head] if head else [])
        commit = subprocess.run(["git", "-C", root, *args], capture_output=True, text=True, env=env).stdout.strip()
        if commit:
            git(root, "update-ref", "refs/worktree/start", commit)
            git(root, "tag", "-f", "start", commit)
            if not git(root, "rev-parse", "-q", "--verify", "refs/tags/base").stdout.strip() and head:
                git(root, "tag", "base", head)
        out[root] = {"tree": tree, "head": head, "start": commit}
    return out


def export_state(plan, marks, outside_paths, trees=None):
    """The starting state, portably: per checkout the files that differ from its base (copied under state/) and the
    ones deleted; the files the session wrote outside every checkout that are still there."""
    state = {"checkouts": {}, "outside": [], "skipped": []}
    dest = os.path.join(OUT, "state")
    for root, m in marks.items():
        made = (trees.made if trees else {}).get(root)
        base = made or git(root, "rev-parse", "-q", "--verify", "refs/tags/base^{commit}").stdout.strip() or m["head"]
        if not base or not m["tree"]:
            continue
        names = git(root, "diff", "--name-status", "--no-renames", base, m["tree"]).stdout.splitlines()
        files, deleted = [], []
        for line in names:
            status, _, rel = line.partition("\t")
            if status.startswith("D"):
                deleted.append(rel)
                continue
            src = os.path.join(root, rel)
            if os.path.isfile(src) and os.path.getsize(src) <= MAX_FILE:
                os.makedirs(os.path.dirname(os.path.join(dest, "checkouts", root.lstrip("/"), rel)), exist_ok=True)
                shutil.copyfile(src, os.path.join(dest, "checkouts", root.lstrip("/"), rel))
                files.append(rel)
            else:
                state["skipped"].append(src)
        state["checkouts"][root] = {"files": files, "deleted": deleted, "base": base}
    for path in sorted(set(outside_paths)):
        if os.path.isfile(path) and os.path.getsize(path) <= MAX_FILE and not inside(plan, path, trees):
            os.makedirs(os.path.dirname(os.path.join(dest, "outside", path.lstrip("/"))), exist_ok=True)
            shutil.copyfile(path, os.path.join(dest, "outside", path.lstrip("/")))
            state["outside"].append(path)
    json.dump(state, open(os.path.join(OUT, "state.json"), "w"), indent=1)
    return state


def start_state(plan):
    """The shell as a phase starts: its folder, where the harness started, the shell its lines run in, and zsh's
    options."""
    return {
        "cwd": plan["cwd"],
        "home": plan.get("home") or plan["cwd"],
        "shell": "/usr/bin/zsh" if os.path.exists("/usr/bin/zsh") else "/bin/bash",
        "zsh_options": plan.get("zsh_options") or ZSH_OPTIONS,
    }


def run_steps(plan, steps, state, trees, log, phase, faketime):
    """Take each step; a line per step in `log`. Returns the paths written outside every checkout."""
    outside = []
    for step in steps:
        kind, t0 = step["kind"], time.time()
        rec = {"n": step["n"], "turn": step["turn"], "kind": kind, "tool": step.get("tool"), "in_task": phase == "task"}
        try:
            if kind == "skip":
                rec.update(status="skipped", why=step.get("why", ""))
            elif kind in ("edit", "write", "patch"):
                if kind == "write":
                    write(step["path"], step["content"])
                    status, why = "ok", ""
                else:
                    # a file put back to the edit's recorded original first: its diff is taken then, and is nobody's
                    status, why = edit(step, put_back=trees.changed) if kind == "edit" else patch(step)
                rec.update(status=status, why=why, path=step.get("path"))
                took(rec, trees)  # its own diff, not folded into the next command's
                if step.get("path") and not inside(plan, step["path"], trees):
                    outside.append(step["path"])
            elif kind == "read":
                status, why = check_read(step, may_reset=inside(plan, step["path"], trees))
                rec.update(status=status, why=why, path=step["path"])
                if status == "resynced":
                    trees.changed()  # the file put back as the read showed it: no step's lines
            elif kind == "worktree":
                status, why = worktree(step, state)
                trees.discover()
                rec.update(status=status, why=why)
            elif kind == "move":
                rec_ = carry(step["checkout"], step["to"], trees)
                trees.changed()
                rec.update(
                    status="ok" if rec_ else "diverged",
                    why=f"moved to {step['to'][:9]}" if rec_ else "commit not here",
                    moved=rec_,
                )
            elif kind == "exit_worktree":
                if step.get("remove") and os.path.isdir(state["cwd"]):
                    trees.changed()  # its tree as it is left: the edits since the last command are in nothing else
                    git(state["home"], "worktree", "remove", "--force", state["cwd"])
                state["cwd"] = state["home"]
                rec.update(status="ok")
            elif kind == "shell":
                trees.roots = [r for r in {*trees.roots, *[c["path"] for c in plan["checkouts"]]} if os.path.isdir(r)]
                trees.changed()  # what the edits since the last command changed is theirs, not this command's
                if step.get("refs") and (made := make_refs(plan, step["refs"])):
                    rec["made_refs"] = made
                heads = {r: head_of(r) for r in trees.roots} if step.get("expect_tree") else {}
                status, why, rc, output, secs = shell(step, state, faketime)
                rec.update(status=status, why=why, rc=rc, secs=secs, cwd=state["cwd"])
                trees.discover()  # a `git worktree add` of the command's own
                took(rec, trees)
                if step.get("expect_tree"):
                    rec.update(check_commit(step, state, trees.roots, heads))
                if status != "ok":
                    rec.update(
                        command=clip(step["command"], 600),
                        out=clip(output, 1500),
                        recorded=clip(step.get("result"), 1500),
                    )
            elif kind == "program":
                trees.roots = [r for r in {*trees.roots, *[c["path"] for c in plan["checkouts"]]} if os.path.isdir(r)]
                trees.changed()
                status, why, calls = program(step, state, faketime)
                rec.update(status=status, why=why, calls=calls, cwd=state["cwd"])
                trees.discover()
                took(rec, trees)
                if status != "ok":
                    rec["source"] = clip(step["source"], 1500)
            else:
                rec.update(status="skipped", why=f"unknown step {kind}")
        except Exception as e:  # a step the driver could not take is a divergence, not the end of the run
            rec.update(status="diverged", why=f"driver error: {type(e).__name__}: {e}")
        if kind in ("shell", "program", "worktree", "exit_worktree", "move"):
            # a branch made, moved or deleted: a deleted one keeps the tip it had here
            if moved := trees.follow():
                rec["refs_moved"] = moved
        if rec.get("status") in ("diverged", "resynced") and rec.get("path") and not inside(plan, rec["path"], trees):
            rec["status"] = (
                "noted"  # outside every checkout (the harness's own files, scratch space): not the tree's state
            )
        rec.setdefault("secs", round(time.time() - t0, 2))
        log.write(json.dumps(rec) + "\n")
        log.flush()
    return outside


ENDED_MAX = 256 * 1024


def changed_names(root, a, b, *flags):
    """The paths that differ between two trees, as they are: NUL-separated,
    since git's line listing quotes and escapes a name beyond plain ASCII."""
    out = git(root, "diff", "--name-only", "-z", "--no-renames", *flags, a, b).stdout
    return [n for n in out.split("\0") if n]


def ended(home, names, removed=None):
    """{rel: text} of the files the task changed, as they ended: what a text
    task's reference is written from. Text files only, each at most
    ENDED_MAX bytes. `removed`: (a folder of its repo, its last tree) for a
    checkout whose folder is gone, read from the tree."""
    out = {}
    for rel in names:
        if removed:
            got = subprocess.run(
                ["git", "-C", removed[0], "cat-file", "blob", f"{removed[1]}:{rel}"], capture_output=True
            )
            if got.returncode:
                continue
            data = got.stdout[: ENDED_MAX + 1]
        else:
            try:
                with open(os.path.join(home, rel), "rb") as f:
                    data = f.read(ENDED_MAX + 1)
            except OSError:
                continue
        if len(data) > ENDED_MAX or b"\0" in data:
            continue
        try:
            out[rel] = data.decode("utf-8")
        except UnicodeDecodeError:
            continue
    return out


def main():
    # the checkouts sit at the developer's own paths: outside a sandbox they could be real repos, which `prepare`
    # would reset
    if not os.path.exists(PLAN):
        sys.exit(f"the replay driver runs only inside a sandbox, with a plan ({PLAN})")
    global REDACT
    plan = json.load(open(PLAN))
    REDACT = re.compile(plan["redact"]) if plan.get("redact") else None
    os.makedirs(OUT, exist_ok=True)
    phase = plan.get("phase", "before")
    faketime = plan.get("faketime", True)
    state = start_state(plan)
    notes = prepare(plan) if phase == "before" else []
    trees = Trees([c["path"] for c in plan["checkouts"] if not c.get("remove")])
    trees.discover()  # phase task: the worktrees phase before made are in the snapshot
    trees.changed()
    trees.follow()  # what stands before the phase's first step: nothing the run made
    there = set(trees.roots)
    with open(os.path.join(OUT, f"log-{phase}.jsonl"), "w") as log:
        log.write(
            json.dumps(
                {"phase": phase, "prepare": notes, "faketime": bool(faketime and FAKETIME_LIB), "shell": state["shell"]}
            )
            + "\n"
        )
        if phase == "task":
            start = {root: trees.tree(root) for root in trees.roots}
            heads = {root: git(root, "rev-parse", "-q", "--verify", "HEAD").stdout.strip() for root in trees.roots}
        outside = run_steps(plan, plan["steps"], state, trees, log, phase, faketime)
    trees.roots = [
        r for r in dict.fromkeys([*trees.roots, *[c["path"] for c in plan["checkouts"]]]) if os.path.isdir(r)
    ]
    trees.discover()
    if phase == "before":
        # Where the task starts: the checkout the shell is in (a worktree entered, a `cd` into one), else the plan's.
        current = trees.holding(state["cwd"]) or plan["task_checkout"]
        made = restore_made(plan, trees)
        marks = mark_start(plan, trees, current)
        export_state(plan, marks, outside, trees)
        json.dump(
            {"cwd": state["cwd"], "made": made, "marks": marks, "task_checkout": current, "worktrees": trees.made},
            open(os.path.join(OUT, "before.json"), "w"),
            indent=1,
        )
        return
    end = {**trees.gone(), **{root: trees.tree(root) for root in trees.roots}}
    # A worktree the task made starts from the commit it was made at.
    made = {r: trees.made.get(r) for r in end if r not in there}
    for root, head in made.items():
        start[root] = git(trees.at(root), "rev-parse", f"{head}^{{tree}}").stdout.strip() if head else ""
    home = task_checkout(plan, start, end, trees.at)
    if start.get(home) and end.get(home):
        with open(os.path.join(OUT, "reference.patch"), "w") as f:
            f.write(
                git(trees.at(home), "diff", "--binary", "--no-color", "--no-renames", start[home], end[home]).stdout
            )
        names = changed_names(trees.at(home), start[home], end[home], "--diff-filter=d")
        json.dump(
            ended(home, names, None if os.path.isdir(home) else (trees.at(home), end[home])),
            open(os.path.join(OUT, "ended.json"), "w"),
        )
    others = {
        root: changed_names(trees.at(root), start[root], end[root])
        for root in end
        if root != home and start.get(root) and start[root] != end[root]
    }
    trees.follow()
    patches = write_patches(trees, start, heads, there, plan)
    json.dump(
        {
            "cwd": state["cwd"],
            "checkout": home,
            "made": made,
            "start": start,
            "end": end,
            "other_checkouts_changed": others,
            "patches": patches,
            "repos": repos_of(trees, plan, end),
        },
        open(os.path.join(OUT, "task.json"), "w"),
        indent=1,
    )


EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"


def write_patches(trees, start, heads, there, plan):
    """A patch per place the run's calls changed, as `patch-<n>.patch`, the most files changed first: each branch
    the run followed (`Trees.seen`), and each checkout with a detached HEAD. Each is labelled: its checkout (the one
    that has the branch at the end; None when none has it), its branch, its files, and what it was diffed from
    (`own_start`: `made`, `start` or `upstream`, that commit its `base`). A branch a checkout has ends at that
    checkout's tree, its uncommitted work included. What a checkout held uncommitted when the phase began (`start`
    against `heads`) is laid over its base too (`overlay`): it is no branch's work, whichever branch it is on now.
    A session can work in several repos (AL-223), so each patch also names the repo (`owner/name`) it is of: the
    plan's checkout that shares its git dir. And the names its branch was pushed as (`pushed_as`; AL-229): what
    GitHub calls it, when that isn't its own (EnterWorktree's `worktree-x`, pushed as `worktree-x:x`)."""
    own = {st["expect_commit"] for st in plan["steps"] if st.get("expect_commit")}
    pushed = pushed_as()
    names = {trees.repo(c["path"]): c.get("repo") for c in plan["checkouts"] if os.path.isdir(c["path"])}
    held = {}
    for root in trees.roots:
        if os.path.isdir(root):
            held.setdefault((trees.repo(root), branch_of(root)), []).append(root)
    places = []  # (where to run git, branch, the checkout that has it, its tip, made, stood)
    for (repo, name), s in trees.seen.items():
        if (at := trees.live(repo)) is None:
            continue
        tip = git(at, "rev-parse", "-q", "--verify", f"refs/heads/{name}^{{commit}}").stdout.strip() or s["tip"]
        places.append((at, name, (held.get((repo, name)) or [None])[0], tip, s["made"], s["stood"]))
    for (_repo, name), roots in held.items():
        for root in roots if name is None else []:
            if head := git(root, "rev-parse", "-q", "--verify", "HEAD").stdout.strip():
                new = root not in there
                places.append((root, None, root, head, trees.made.get(root) if new else None, heads.get(root)))
    found = []
    for at, name, holder, tip, made, stood in places:
        outside = trees.stood.get(trees.repo(at), set()) | set(plan.get("needs") or [])
        base, frm, beside = own_start(at, tip, made, stood, outside, own)
        a = git(at, "rev-parse", f"{base}^{{tree}}").stdout.strip() if base else EMPTY_TREE
        if beside:
            a = merged(at, base, beside) or a
        if holder in there and heads.get(holder) and start.get(holder):
            a = overlay(at, a, start[holder], heads[holder])
        b = trees.tree(holder) if holder else git(at, "rev-parse", f"{tip}^{{tree}}").stdout.strip()
        if a and b and a != b and (files := changed_names(at, a, b)):
            found.append({"at": at, "repo": names.get(trees.repo(at)), "checkout": holder, "branch": name,
                          "pushed": pushed.get((trees.repo(at), name), []), "from": frm, "base": base, "a": a,
                          "b": b, "files": files})  # fmt: skip
    found.sort(key=lambda f: (-len(f["files"]), f["checkout"] is None, -len(f["checkout"] or ""), f["checkout"] or "",
                              f["branch"] or ""))  # fmt: skip
    out = []
    for i, f in enumerate(found):
        name = f"patch-{i}.patch"
        with open(os.path.join(OUT, name), "w") as fh:
            fh.write(git(f["at"], "diff", "--binary", "--no-color", "--no-renames", f["a"], f["b"]).stdout)
        out.append(
            {k: f[k] for k in ("repo", "checkout", "branch", "pushed", "from", "base", "files")} | {"file": name}
        )
    return out


def repos_of(trees, plan, checkouts):
    """{checkout: the repo (`owner/name`) it is of}, for each of `checkouts`: the plan's checkout that shares its git
    dir, as `write_patches` labels a patch, so the host can key each step's lines (`lines`) by repo as it keys a
    patch's. A worktree removed since is named by the git dir it had when it was last followed."""
    names = {trees.repo(c["path"]): c.get("repo") for c in plan["checkouts"] if os.path.isdir(c["path"])}
    return {root: names.get(trees.repos.get(root) or trees.repo(trees.at(root))) for root in checkouts}


def pushed_as():
    """{(repo, branch): origin's branches it was pushed to, in order}: the phase's offline pushes (`PUSHED`), each
    branch by the repo (git dir) it is of, as `Trees.repo` names one."""
    out = {}
    try:
        with open(PUSHED) as f:
            rows = [line.rstrip("\n").split("\t") for line in f]
    except OSError:
        return out
    for row in rows:
        if len(row) == 3 and all(row):
            names = out.setdefault((os.path.realpath(row[0]), row[1]), [])
            if row[2] not in names:
                names.append(row[2])
    return out


def is_ancestor(at, a, b):
    return git(at, "merge-base", "--is-ancestor", a, b).returncode == 0


def own_start(at, tip, made, stood, outside, own):
    """Where the run's own commits on `tip` begin: (that commit, None when every commit is the run's; how it was
    found; the commits merged in beside it). The run's own commits are those on tip's first-parent line that nothing
    there before reaches (`outside`: every ref when the phase began, and the commits the host brought in), and the
    first commit past them is where they begin, unless a later one is: the commit the branch was made at (`made`; a
    branch made from another the run made, stacked), or a commit from origin the run merged in (a merge, a pull)
    that holds none of the session's own recorded commits (`own`: a pull of its own pushed branch brings those back).
    `from`: `start` (the branch's tip when the phase began, `stood`), `made`, or `upstream` (a commit from origin it
    took in later: merged, pulled or rebased onto). A stacked branch that merged a moved origin/main has both, on
    two lines: the second is beside the first, and the base holds the two merged (`merged`)."""
    nots = "".join(f"^{c}\n" for c in sorted(outside))

    def listed(stdin, *args):
        r = subprocess.run(
            ["git", "-C", at, "rev-list", *args, "--ignore-missing", "--stdin"],
            input=stdin,
            capture_output=True,
            text=True,
        )
        return [line for line in r.stdout.splitlines() if line] if r.returncode == 0 else []

    ours = [line.split() for line in listed(f"{tip}\n{nots}", "--first-parent", "--parents")]
    first = (ours[-1][1] if len(ours[-1]) > 1 else None) if ours else tip
    later = [made] if made and made != first else []
    for c in ours:
        for p in c[2:]:  # what a merge of the run's took in
            theirs = not listed(f"{p}\n{nots}", "-n1")
            if theirs and not (own and own & set(listed(f"{p}\n" + (f"^{first}\n" if first else "")))):
                later.append(p)
    best = first
    for c in later:
        if is_ancestor(at, c, tip) and (best is None or is_ancestor(at, best, c)):
            best = c
    beside = [c for c in later if best and is_ancestor(at, c, tip) and not is_ancestor(at, c, best)]
    if best is None or (made and best == made):
        return best, "made", beside
    return best, "start" if best == stood else "upstream", beside


def merged(at, base, beside):
    """The tree of commit `base` with each of `beside` merged into it (`git merge-tree`), or None when one won't
    merge cleanly: the run resolved that conflict, and the base alone is the nearer answer."""
    env = {**os.environ, "GIT_AUTHOR_NAME": "replay", "GIT_AUTHOR_EMAIL": "replay@tuneloop",
           "GIT_COMMITTER_NAME": "replay", "GIT_COMMITTER_EMAIL": "replay@tuneloop"}  # fmt: skip
    head, tree = base, None
    for c in beside:
        got = git(at, "merge-tree", "--write-tree", head, c)
        if got.returncode:
            return None
        tree = got.stdout.split()[0]
        head = git(at, "commit-tree", tree, "-p", head, "-p", c, "-m", "beside", env=env).stdout.strip()
    return tree


def overlay(at, a, start_tree, head):
    """Tree `a` with what a checkout held uncommitted when the phase began (its tree then against its HEAD then)
    laid over it: each such path as it stood then."""
    left = changed_names(at, f"{head}^{{tree}}", start_tree)
    if not left:
        return a
    env = {**os.environ, "GIT_INDEX_FILE": os.path.join(IDX, "overlay")}
    git(at, "read-tree", a, env=env)
    then = {}
    for entry in git(at, "--literal-pathspecs", "ls-tree", "-r", "-z", start_tree, "--", *left).stdout.split("\0"):
        if entry:
            meta, _, path = entry.partition("\t")
            mode, _, rest = meta.partition(" ")
            then[path] = (mode, rest.split(" ")[-1])
    info = "".join(f"{then[p][0]} {then[p][1]}\t{p}\0" if p in then else f"0 {'0' * 40}\t{p}\0" for p in left)
    subprocess.run(["git", "-C", at, "update-index", "-z", "--index-info"], input=info, text=True, env=env)
    return git(at, "write-tree", env=env).stdout.strip()


def task_checkout(plan, start, end, at=lambda root: root):
    """The checkout the task worked in: the one its calls changed the most files in (the deeper on a tie, a
    worktree inside its repo), else the one it started in. A worktree can be made by a command the planner never
    reads, so the run decides, not the plan. `at` is where to run git for one (a removed worktree's repo)."""
    changed = {}
    for root, tree in end.items():
        if start.get(root) and tree and start[root] != tree:
            changed[root] = len(changed_names(at(root), start[root], tree))
    return max(changed, key=lambda r: (changed[r], len(r))) if changed else plan["task_checkout"]


if __name__ == "__main__":
    sys.exit(main())
