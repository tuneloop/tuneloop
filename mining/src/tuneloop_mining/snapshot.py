"""A task's snapshot: its session replayed up to the task, snapshotted, and
then the task's own calls, whose changes are a code task's reference
(docs/internal/session-analytics.md, E5). Enterprise's `mine/snapshot.py`, ported.

  run      a sandbox from the session's snapshot, with no network: the commits
           the plan needs go in as a pack, the driver takes the steps before
           the task, its scratch is removed and the sandbox is snapshotted, the
           task's image; then the driver takes the task's own steps
  gates    the starting tree is wrong where the task looks (`start_gate`), or a
           code task's own steps diverged, or its change didn't land in a
           commit (`unlanded`): dropped, with the reasons

A study's reference (`study/prep.py`) is this run over the session's whole
main thread, with no task image.
"""

from __future__ import annotations

import io
import json
import re
import shlex
import tarfile
import time
from collections import Counter
from pathlib import Path

from .driver import diff_lines
from .reach import binaries, substitutions
from .sandbox.base import KIND, Exec, Limits, Provider
from .shims import SHIMS

# 2: the task's changed files are kept as they ended (`ended`). 3: EnterWorktree as Claude Code prints it, git
# fetch offline, every part of a line that succeeded run, Codex skills and unread programs run; package managers
# offline; branches GitHub deleted since, made where the session's output showed them. 4: a commit made before the
# task keeps its recorded hash; a push moves origin's branch. 5: a Read of a file holding `<system-reminder>` is
# read whole. 6: a Claude Code Edit naming its texts `old_str`/`new_str` is rerun. 7: a skipped check line's `cd`s
# still run. 8: a worktree removed and added again is diffed from where it was first made.
VERSION = 8
HERE = Path(__file__).parent
# The types whose reference is the patch the task's own calls made. Not debug:
# it delivers why something is broken and how to fix it, and the fix is an
# implement task of its own.
CODE_TYPES = {"coding:implement", "coding:testing"}
LANDING_DAYS = 14
MIN_KEPT = 0.7  # the share of a reference's changed lines a commit must also hold
MIN_LINES = 10  # below this many changed lines, one line moves the share too far to judge by
_TRIVIAL = re.compile(r"^[{}()\[\];,<>]+$")


class RunError(Exception):
    """The run didn't finish: kept as failed, and tried again."""


def _driver_plan(plan: dict, phase: str, cwd: str, task_checkout: str | None = None) -> dict:
    files = {"files": plan["files"]} if phase == "before" and plan.get("files") else {}  # laid in by `prepare`
    return {
        **files,
        "phase": phase,
        "checkouts": plan["checkouts"],
        "steps": plan[phase],
        "cwd": cwd,
        "home": plan["home"],
        "task_checkout": task_checkout or plan["task_checkout"],
        "base": plan["base"],
        "started": plan["started"],
        "faketime": plan["faketime"],
        "redact": plan["redact"],
        "needs": plan.get("needs") or [],
        **({"zsh_options": plan["zsh_options"]} if plan.get("zsh_options") else {}),
    }


def _setup(box) -> None:
    box.exec("mkdir -p /rerun/shims /rerun/out", timeout=60)
    box.put("/rerun/driver.py", (HERE / "driver.py").read_bytes())
    box.put("/rerun/lines.py", (HERE / "lines.py").read_bytes())  # what the driver keys a changed line by
    for name, body in SHIMS.items():
        box.put(f"/rerun/shims/{name}", body.encode(), mode=0o755)
    box.exec("chmod +x /rerun/shims/*", timeout=60)


def _files(tar: bytes) -> dict[str, bytes]:
    out = {}
    with tarfile.open(fileobj=io.BytesIO(tar)) as t:
        for m in t.getmembers():
            if m.isfile():
                out[m.name.removeprefix("./")] = t.extractfile(m).read()
    return out


def _phase(
    box, plan: dict, phase: str, cwd: str, env: dict | None, timeout: int, task_checkout: str | None = None
) -> tuple[Exec, dict[str, bytes]]:
    box.put("/rerun/plan.json", json.dumps(_driver_plan(plan, phase, cwd, task_checkout)).encode())
    ran = box.exec("python3 /rerun/driver.py", timeout=timeout, env=env)
    return ran, _files(box.get_tar("/rerun/out"))


def run(
    provider: Provider,
    session_ref: str,
    plan: dict,
    pack: bytes = b"",
    timeout: int = 3 * 3600,
    labels: dict[str, str] | None = None,
    task_image: bool = True,
    started=None,
) -> dict:
    """Both phases in one sandbox, the snapshot between them. With no
    `task_image` (a whole session, whose image is its session snapshot) there
    is no snapshot, and `ref` is None. `started` is handed the sandbox once it
    runs, so that another thread may close it under the replay: a session's
    reference giving way to a study (`worker.reference_one`)."""
    t0 = time.time()
    env = {"HOME": plan["user_home"]} if plan.get("user_home") else None
    if task_image:
        labels = {**(labels or {}), KIND: "task-snapshot"}
    box = provider.start(session_ref, network=False, limits=Limits(timeout_s=timeout), labels=labels)
    try:
        if started is not None:
            started(box)
        _setup(box)
        if pack:
            box.put("/rerun/needs.pack", pack)
            got = box.exec(
                f"cd {shlex.quote(plan['task_checkout'])} && git index-pack --stdin < /rerun/needs.pack", timeout=600
            )
            if got.code != 0:
                raise RunError(f"the commits the replay needs would not go in: {got.stderr[-300:]}")
        ran, before = _phase(box, plan, "before", plan["cwd"], env, timeout)
        if ran.code != 0 or "before.json" not in before:
            raise RunError(f"the driver failed before the task: {(ran.stderr or ran.stdout)[-400:]}")
        after = json.loads(before["before.json"])
        # Nothing of the replay's own stays in the task's image: its scratch, the plan, the shims.
        box.exec("rm -rf /rerun /tmp/tr_message.txt", timeout=120)
        ref = box.snapshot() if task_image else None
        _setup(box)
        # Where phase before left the shell, and the checkout it is in: a worktree the session entered or made.
        ran, task = _phase(box, plan, "task", after.get("cwd") or plan["cwd"], env, timeout, after.get("task_checkout"))
        if ran.code != 0:
            raise RunError(f"the driver failed in the task: {(ran.stderr or ran.stdout)[-400:]}")
    finally:
        box.close()
    return {"ref": ref, "before": before, "task": task, "seconds": round(time.time() - t0, 1)}


# --- what came out ------------------------------------------------------------------------------


def _records(ran: dict) -> tuple[list[dict], dict]:
    """(every step's record, both phases in order; the before phase's header)."""
    recs, head = [], {}
    for phase in ("before", "task"):
        for line in ran[phase].get(f"log-{phase}.jsonl", b"").decode(errors="replace").splitlines():
            r = json.loads(line)
            if "n" in r:
                recs.append(r)
            elif phase == "before":
                head = r
    return recs, head


def step_log(plan: dict, ran: dict) -> list[dict]:
    """Every step's record, both phases in order, each shell step's with the whole command it ran (the driver logs
    a failed one's only, clipped): what a session's reference keeps of its run (AL-282), so where its time went
    (`secs`) and which commands changed nothing (no `changed`, no `refs_moved`, the same `cwd`) can be read later."""
    commands = {
        (phase == "task", st["n"]): st["command"]
        for phase in ("before", "task")
        for st in plan[phase]
        if st.get("kind") == "shell"
    }
    out = []
    for r in _records(ran)[0]:
        command = commands.get((bool(r.get("in_task")), r["n"]))
        out.append({**r, "command": command} if command is not None else r)
    return out


def normalize(line: str) -> str:
    """Whitespace collapsed; '' when not meaningful (a brace alone)."""
    n = re.sub(r"\s+", " ", line).strip()
    return "" if not n or _TRIVIAL.match(n) or n in ("=>", "});") else n


def patch_lines(patch: str) -> dict[str, dict[str, list[str]]]:
    """{path: {added, removed}}, meaningful lines only."""
    raw: dict[str, dict[str, list[str]]] = {}
    path, header = None, False  # `---`/`+++` name files only before a diff's first hunk
    for line in patch.split("\n"):
        if line.startswith("diff --git "):
            path, header = None, True
        elif line.startswith("@@"):
            header = False
        elif header and line.startswith("--- "):
            path = line[6:] if line[4:] != "/dev/null" else None
        elif header and line.startswith("+++ "):
            path = line[6:] if line[4:] != "/dev/null" else path
            raw.setdefault(path, {"added": [], "removed": []})
        elif not header and path in raw and line[:1] in ("+", "-"):
            raw[path]["added" if line[0] == "+" else "removed"].append(line[1:])
    return {p: {k: [n for n in map(normalize, v) if n] for k, v in d.items()} for p, d in raw.items()}


def evidence(mirror, files: dict[str, dict[str, list[str]]], started: int | None) -> dict:
    """How much of a patch's changed lines a commit within LANDING_DAYS of
    the task's start also added or removed in the same file, on any branch.
    `kept` None, with why, when it couldn't be checked."""
    if mirror is None or not started or not files:
        return {"kept": None, "why": "no repo, start time or lines"}
    since, until = started - 3600, started + LANDING_DAYS * 86400
    # A failed log is not "nothing landed": one commit whose contents the partial clone can't fetch fails it whole.
    got = mirror.run(
        "log",
        "--all",
        "-p",
        "--unified=0",
        "--no-color",
        "--no-renames",
        "--format=%x00%H",
        f"--since={since}",
        f"--until={until}",
        "--",
        *sorted(files)[:200],
    )
    if got.returncode:
        return {"kept": None, "why": f"git could not read the commits: {got.stderr.strip()[-200:]}"}
    log = got.stdout
    committed: dict[str, Counter] = {}
    path, header = None, False
    for line in log.split("\n"):
        if line.startswith("diff --git "):
            header = True
        elif line.startswith("@@"):
            header = False
        elif header and (line.startswith("+++ ") or line.startswith("--- ")):
            if line[4:] != "/dev/null":
                path = line[6:]
        elif not header and path and line[:1] in ("+", "-") and (n := normalize(line[1:])):
            committed.setdefault(path, Counter())[line[0] + n] += 1
    per, kept, total = {}, 0, 0
    for p, d in files.items():
        have = committed.get(p, Counter())
        want = Counter(["+" + x for x in d["added"]] + ["-" + x for x in d["removed"]])
        k = sum(min(n, have[x]) for x, n in want.items())
        per[p] = {"lines": sum(want.values()), "kept": k}
        kept, total = kept + k, total + sum(want.values())
    return {"kept": round(kept / total, 2) if total else None, "lines": total, "files": per}


MIN_COVERED = 0.7  # the share of what its branches on GitHub changed in its time a session's reference must hold


def coverage(mirror, patches: list[dict], started: int | None, ended: int | None) -> dict:
    """How much of what a session's branches changed on GitHub its reference holds: the other way from `evidence`,
    so a reference that lost most of the work shows (4f88c181 kept #138's second commit only, and landed 1.0).

    For each branch a reference patch is of, by the names the session pushed it as (`pushed`: EnterWorktree's
    `worktree-x` is often pushed as `x`, AL-229), else its own (but the default branch, which holds everyone's
    merges): the branch as GitHub had it when the session ended (`tips_at`), and the commits on its first-parent
    line from the session's time (since an hour before it began), down to the default branch's own first-parent
    line. Each run of them between merges is diffed whole, from the merge below it (a merge brings in someone
    else's work) or from the parent of its oldest; a line two branches share (stacked) counts once. `patches`:
    [{branch, pushed, patch}]. {kept: the share of those changed lines the patches hold, lines, branches: {GitHub's
    name: lines}}; `kept` None, with why, when there is nothing to compare."""
    if mirror is None or not started or not ended:
        return {"kept": None, "why": "no repo or times"}
    from .image import tips_at  # image builds checkouts from mirrors; snapshot reads what came out

    tips, default = tips_at(mirror, ended), mirror.default_branch()
    main = tips.get(default) if default else None
    line = set(mirror.git("rev-list", "--first-parent", f"--since={started - 86400}", main).split()) if main else set()
    theirs: dict[str, Counter] = {}
    per = {}
    names = {n for p in patches for n in (p.get("pushed") or [p.get("branch")]) if n}
    for name in sorted(names - {default}):
        if not (tip := tips.get(name)):
            continue
        runs, top, oldest = [], None, None
        for entry in mirror.git("log", "--first-parent", "--format=%H %ct %P", "-n", "2000", tip).splitlines():
            sha, at, *parents = entry.split()
            if sha in line or int(at) < started - 3600:
                break
            if len(parents) > 1:  # a merge: what is above it is diffed from it
                if top:
                    runs.append((sha, top))
                top = oldest = None
            else:
                top, oldest = top or sha, sha
        if top and oldest:
            runs.append((f"{oldest}^", top))
        mine: dict[str, Counter] = {}
        for base, head in runs:
            got = mirror.run("diff", "--no-color", "--no-renames", "--unified=0", base, head)
            if got.returncode:
                return {"kept": None, "why": f"git could not diff {name}: {got.stderr.strip()[-200:]}"}
            for path, d in patch_lines(got.stdout).items():
                mine.setdefault(path, Counter()).update(["+" + x for x in d["added"]] + ["-" + x for x in d["removed"]])
        per[name] = sum(sum(c.values()) for c in mine.values())
        for path, c in mine.items():
            theirs[path] = theirs.get(path, Counter()) | c
    total = sum(sum(c.values()) for c in theirs.values())
    if not total:
        return {"kept": None, "why": "no branch of its on GitHub holds commits from its time", "branches": per}
    held: dict[str, Counter] = {}
    for p in patches:
        for path, d in patch_lines(p.get("patch") or "").items():
            held.setdefault(path, Counter()).update(["+" + x for x in d["added"]] + ["-" + x for x in d["removed"]])
    kept = sum(min(n, held.get(path, Counter())[x]) for path, c in theirs.items() for x, n in c.items())
    return {"kept": round(kept / total, 2), "lines": total, "branches": per}


def combined_coverage(by_repo: dict[str, dict]) -> dict:
    """`coverage` over a session's repos (AL-223), each from its own mirror: one repo's as it is; several, the
    share of all their lines, each repo's under `repos`. `kept` None when none had anything to compare."""
    if len(by_repo) == 1:
        return next(iter(by_repo.values()))
    checked = [c for c in by_repo.values() if c.get("kept") is not None]
    if not checked:
        return {"kept": None, "why": "no branch of theirs on GitHub holds commits from its time", "repos": by_repo}
    lines = sum(c["lines"] for c in checked)
    kept = sum(c["kept"] * c["lines"] for c in checked)
    return {"kept": round(kept / lines, 2), "lines": lines, "repos": by_repo}


def uncovered(cov: dict) -> str | None:
    """Why a reference's coverage fails the gate, or None (also when there was nothing to compare)."""
    if cov.get("kept") is not None and cov["lines"] >= MIN_LINES and cov["kept"] < MIN_COVERED:
        return (
            f"it holds only {cov['kept']} of the {cov['lines']} lines its branches on GitHub changed in its time "
            f"(needs {MIN_COVERED})"
        )
    return None


def unlanded(ev: dict) -> str | None:
    """Why a patch's evidence fails the reference gate, or None."""
    if ev.get("lines") is None:
        return f"its changed lines could not be checked against commits ({ev.get('why')})"
    if ev["lines"] >= MIN_LINES and ev["kept"] < MIN_KEPT:
        return f"only {ev['kept']} of its {ev['lines']} changed lines are in a commit (needs {MIN_KEPT})"
    return None


def _changed_paths(rec: dict) -> set[str]:
    """What a command changed, as paths: its record's `changed` names them by
    checkout and status (`M a.py`)."""
    return {
        root.rstrip("/") + "/" + x.split(" ", 1)[1]
        for root, changed in (rec.get("changed") or {}).items()
        for x in changed
        if " " in x
    }


def start_gate(recs: list[dict], home: str) -> tuple[bool, list[str], list[str]]:
    """(accepted, why not, files left uncertain): is the starting tree right
    where the task looks? A file the replay got wrong before the task stays
    wrong until something puts it back (`resynced`); one still wrong that the
    task reads or edits fails it, as does a read or edit of the task's own that
    doesn't fit before the task wrote the file. A wrong file the task never
    touches is kept, listed as uncertain."""
    misfits, wrong, uncertain = _start_check(recs, [home])
    why = []
    if misfits:
        why.append(_misfit_why(misfits, "task"))
    if wrong:
        why.append(_wrong_why(wrong, "task"))
    return not why, why, uncertain


# Each gate's reason, of a task or of a whole session (`verdict`).
_misfit_why = lambda misfits, of: f"{len(misfits)} of the {of}'s own reads or edits do not fit the starting tree"  # noqa: E731
_wrong_why = lambda wrong, of: f"files the {of} works on are still wrong: {wrong[:5]}"  # noqa: E731


def _holder(path, homes: list[str]) -> str | None:
    """The deepest of `homes` (checkouts) that holds `path`, or None."""
    held = [h for h in homes if str(path or "").startswith(h.rstrip("/") + "/")]
    return max(held, key=len, default=None)


def _start_check(recs: list[dict], homes: list[str]) -> tuple[list[dict], list[str], list[str]]:
    """What `start_gate` judges by, in the checkouts `homes`: (the task's own
    reads or edits that don't fit, the files it works on that are still wrong,
    the files left uncertain), each file relative to its checkout."""
    mine = lambda r: _holder(r.get("path"), homes) is not None  # noqa: E731
    rel = lambda p: p[len(_holder(p, homes).rstrip("/")) + 1 :]  # noqa: E731
    wrong: set[str] = set()
    for r in (r for r in recs if not r.get("in_task")):
        if r.get("path") and mine(r):
            if r["status"] == "diverged":
                wrong.add(r["path"])
            elif r["status"] == "resynced":
                wrong.discard(r["path"])
    touched = {r["path"] for r in recs if r.get("in_task") and r.get("path")}
    touched |= {p for r in recs if r.get("in_task") for p in _changed_paths(r)}
    misfits, written = [], set()
    for r in (r for r in recs if r.get("in_task")):
        if (
            r.get("path")
            and mine(r)
            and r["kind"] in ("read", "edit")
            and r["status"] == "diverged"
            and r["path"] not in written
        ):
            misfits.append(r)
        if r["kind"] in ("edit", "write", "patch") and r.get("path"):
            written.add(r["path"])
        written.update(_changed_paths(r))
    return misfits, sorted(rel(x) for x in wrong & touched), sorted(rel(x) for x in wrong - touched)


_FLAG_STEPS = 12  # the steps a flag lists, at most
_WRITES = ("edit", "write", "patch", "program")
_LABEL = ("repo", "checkout", "branch", "pushed", "from", "base", "files")


# What git says of a ref it doesn't have (2.39), by the commands that say it: `missing_refs` reads the name.
_MISSING_REF = [
    re.compile(r"invalid reference: (\S+)"),  # worktree add, switch, switch -c, checkout <ref> -- <path>
    re.compile(r"ambiguous argument '([^']+)': unknown revision"),  # log, diff, rev-list, rev-parse, reset
    re.compile(r"'([^']+)' is not a commit and a branch '[^']+' cannot be created from it"),  # checkout -b
    re.compile(r"not a valid object name: '([^']+)'"),  # branch <new> <ref>, worktree add -b
    re.compile(r"merge: (\S+) - not something we can merge"),
    re.compile(r"invalid upstream '([^']+)'"),  # rebase
    re.compile(r"invalid object name '([^']+)'"),  # show <ref>:<path>
    re.compile(r"bad revision '([^']+)'"),  # cherry-pick
]
# `git checkout <branch>`'s words, which `git checkout <file>` says of a file too.
_PATHSPEC = re.compile(r"pathspec '([^']+)' did not match any file\(s\) known to git")


def missing_refs(recs: list[dict]) -> tuple[list[str], list[dict]]:
    """(the refs the session's own git commands named and its replay lacked, the steps that named them): each git
    command that succeeded when recorded and failed replayed (diverged, a nonzero exit), with git's words for a ref
    it doesn't have (`_MISSING_REF`). `git checkout <x>`'s pathspec error counts only when `x` is checkout's one
    argument and the line has no ` -- `: the same words name a file, and `git checkout a.py` (a file put back)
    still reads as a branch."""
    names, steps = [], []
    for r in recs:
        command, out = r.get("command") or "", r.get("out") or ""
        if r["kind"] != "shell" or r["status"] != "diverged" or not r.get("rc") or not re.search(r"\bgit\b", command):
            continue
        found = [m for p in _MISSING_REF for m in p.findall(out)]
        found += [
            m
            for m in _PATHSPEC.findall(out)
            if " -- " not in command
            and re.search(rf"\bcheckout(?:\s+-\S+)*\s+['\"]?{re.escape(m)}['\"]?(?=[ \t]*(?:$|[\n;&|)]))", command)
        ]
        if found:
            steps.append(r)
            names += [m for m in found if m not in names]
    return names, steps


def _steps(recs: list[dict]) -> list[dict]:
    return [{k: r[k] for k in ("n", "turn", "kind", "path", "why", "command") if r.get(k) is not None} for r in recs][
        :_FLAG_STEPS
    ]


def _unevidenced(ev: dict) -> list[str]:
    """The files of a patch none of whose changed lines a commit holds."""
    return sorted(f for f, d in (ev.get("files") or {}).items() if d["lines"] and not d["kept"])


def _total(evs: list[dict]) -> dict:
    """Landing evidence over several patches, as `evidence` gives it for one:
    the share of all their changed lines a commit holds. A patch whose lines
    couldn't be checked is left out; when none could be, the first's why."""
    checked = [ev for ev in evs if ev.get("lines") is not None]
    if not checked:
        return evs[0] if evs else {"kept": None, "why": "no patch"}
    lines = sum(ev["lines"] for ev in checked)
    kept = sum(d["kept"] for ev in checked for d in (ev.get("files") or {}).values())
    return {"kept": round(kept / lines, 2) if lines else None, "lines": lines}


def _session_reference(ran: dict, done: dict, recs: list[dict], evidence_of) -> dict:
    """A whole session's reference: `{patches, empty}`. A patch per branch its
    calls changed (the driver's `patches`, the most changed first), each with
    its label, its own landing evidence and the files with none. With none,
    `empty` says why."""
    patches = []
    for label in done.get("patches") or []:
        text = ran["task"].get(label["file"], b"").decode(errors="replace")
        ev = evidence_of(patch_lines(text), label.get("repo"))  # each repo's patch against that repo's mirror
        patches.append(
            {
                **{k: label.get(k) for k in _LABEL},
                "patch": text,
                "evidence": ev,
                "files_without_evidence": _unevidenced(ev),
            }
        )
    empty = None
    if not patches:
        if "patches" not in done:
            empty = "the replay kept no diff of its checkouts"
        elif any(r.get("in_task") and (r["kind"] in _WRITES or r.get("changed")) for r in recs):
            empty = "its calls left its checkouts as they started"
        else:
            empty = "the session's calls write no files"
    return {"patches": patches, "empty": empty}


# --- each line's step (docs/internal/artifacts.md §5) -------------------------------------------------------------------------

# The git commands that only move what git already holds into or out of the tree: a branch switched to, work stashed
# or popped, a reset, a file restored, another branch's commits merged, rebased onto, pulled (the planner makes a pull
# the fast-forward its output showed, a merge) or cherry-picked, a commit reverted, mailed patches applied. Their
# diffs are taken, so the next step's starts from the right content, but a line they bring in or take out is never
# theirs: it stays the step's that wrote it, on whatever branch. A line with one anywhere in it (a subshell, a `$(…)`)
# counts whole, so `git checkout -b x && sed -i …` loses the sed's lines rather than claim a branch's. Not here: `git
# apply` (a patch file holds what no commit does: the session may have written it) and `git mv` (a move the session
# made), which author; nor `git worktree add`, whose new checkout starts at its commit, diffed from there.
MOVES_CONTENT = {
    "checkout", "switch", "stash", "reset", "restore", "merge", "rebase", "pull", "cherry-pick", "revert", "am",
}  # fmt: skip
# git's own options before its subcommand that take a value of their own (`git -C dir checkout`)
_GIT_VALUED = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"}
_MOVES_IN_PROGRAM = re.compile(r"\bgit\s+(?:-[Cc]\s+\S+\s+)*(?:" + "|".join(sorted(MOVES_CONTENT)) + r")\b")
# The steps that write what they write: a file tool, a command, a Codex program. A read that put a file back, a
# worktree entered or left, and the driver's own moves of a checkout only move content.
_AUTHORS = {"edit", "write", "patch", "shell", "program"}


def _git_sub(segment: str) -> str | None:
    """The subcommand of a `git …` command segment (`reach.binaries`), past git's own options."""
    words = segment.split()
    i = 1
    while i < len(words) and words[i].startswith("-"):
        i += 2 if words[i] in _GIT_VALUED else 1
    return words[i] if i < len(words) else None


def authoring(step: dict) -> bool:
    """Whether a plan's step can be the one that wrote a line (`reference_lines`): an edit, a write, a patch, a command
    or a program, unless it runs a git command that only moves what git holds (`MOVES_CONTENT`). A program is read
    as its source's text, since its commands are computed."""
    kind = step.get("kind")
    if kind not in _AUTHORS:
        return False
    if kind == "program":
        return not _MOVES_IN_PROGRAM.search(step.get("source") or "")
    if kind == "shell":
        command = step.get("command") or ""
        for text in (command, *substitutions(command)):
            if any(b == "git" and _git_sub(seg) in MOVES_CONTENT for b, seg in binaries(text)):
                return False
    return True


def reference_lines(plan: dict, ran: dict, patches: list[dict]) -> list[dict]:
    """Each changed line of a whole session's reference, with the step that last wrote it: what
    `session_reference_lines` keeps. `patches` are the reference's (`_session_reference`), each with its text
    (`patch`), repo and branch.

    Every line of every patch, added or removed, keyed as content match keys a PR's (`driver.diff_lines`: its side,
    path and hash, a generated file left out), goes to the latest step of the replay's own (phase task) whose own diff
    (the driver's `lines`) wrote it: the same side, path and hash in the same repo, in any of its checkouts, so a line
    written in a worktree and cherry-picked elsewhere is still that step's. Only an authoring step can be it
    (`authoring`). Copies are counted: the copies of one line in one patch's file go to the steps that wrote one,
    newest first, and a copy no such step is left for has none. Each patch draws on every step, so a line two
    branches hold (a cherry-pick) is the same step's in each.

    Rows {repo, path, side, line_hash, nth, branch, step, call_id, ts}: `nth` counts the line's copies over the
    repo's patches, from 0; the step's call (the document's call id) and time are the plan's."""
    steps = {st["n"]: st for st in plan.get("task") or []}
    done = json.loads(ran["task"].get("task.json") or b"{}")
    repos = done.get("repos") or {}
    written: dict[tuple, list] = {}  # (repo, side, path, hash) -> the steps that wrote it, a copy each, oldest first
    for r in _records(ran)[0]:
        st = steps.get(r["n"]) if r.get("in_task") else None
        if not st or not r.get("lines") or not authoring(st):
            continue
        for root, files in r["lines"].items():
            for path, hashes in files.items():
                for x in hashes:
                    written.setdefault((repos.get(root), x[0], path, x[1:]), []).append(st)
    rows, copies = [], Counter()
    for p in patches:
        taken = Counter()  # in this patch: how many copies of each line went to a step so far
        for path, hashes in diff_lines(p.get("patch") or "").items():
            for x in hashes:
                key = (p.get("repo"), x[0], path, x[1:])
                by = written.get(key, [])
                st = by[-1 - taken[key]] if taken[key] < len(by) else None
                taken[key] += 1
                repo = p.get("repo") or plan.get("repo")
                side = "added" if x[0] == "+" else "removed"
                copy = ((repo or "").lower(), path, side, x[1:])  # as the rows are keyed: owner and name lowercased
                rows.append(
                    {
                        "repo": repo,
                        "path": path,
                        "side": side,
                        "line_hash": x[1:],
                        "nth": copies[copy],
                        "branch": p.get("branch"),
                        "step": st["n"] if st else None,
                        "call_id": st.get("call") if st else None,
                        "ts": f"{st['time']}+00:00" if st and st.get("time") else None,
                    }
                )
                copies[copy] += 1
    return rows


def verdict(plan: dict, ran: dict, task_type: str | None, evidence_of=None, coverage_of=None) -> dict:
    """The gates on what the run did: {status (ok | dropped), reasons, flags,
    reference, summary}.

    Each gate that fails is a flag, `{kind, why, …what it found}`, and its
    `why` is a reason: a task is dropped on any. A code task's reference is
    `{patch, files, evidence, files_without_evidence}`, of its checkout.

    `task_type` None is a whole session (a study's prep, `study/prep.py`),
    which is never dropped: its flags are kept, its gates look in every
    checkout it worked in, and its reference is `{patches, empty}`, a patch
    per checkout its calls changed whatever it did (`_session_reference`),
    with the landing gate over all of them, and `coverage_of` (patches -> `coverage`) the gate the other way:
    `uncovered`, a reference holding too little of what its branches on GitHub changed."""
    recs, head = _records(ran)
    of = "task" if task_type is not None else "session"
    done = json.loads(ran["task"].get("task.json") or b"{}")
    # The checkout the task worked in, as the run found it (a worktree is the driver's to find).
    home = done.get("checkout") or plan["task_checkout"]
    # Where its own steps are judged: a task's checkout, or every checkout a session's run saw.
    homes = (
        [home]
        if task_type is not None
        else sorted({home, plan["task_checkout"], *(done.get("start") or {}), *(done.get("end") or {})})
    )
    evidence_of = evidence_of or (lambda files, repo=None: {"kept": None, "why": "no repo"})
    flags = [
        {"kind": "start_missing", "why": n}
        for n in head.get("prepare") or []
        if n.startswith(home) and "not in the sandbox's history" in n
    ][:1]
    misfits, wrong, uncertain = _start_check(recs, homes)
    if misfits:
        flags.append({"kind": "misfit", "why": _misfit_why(misfits, of), "steps": _steps(misfits)})
    if wrong:
        flags.append({"kind": "still_wrong", "why": _wrong_why(wrong, of), "files": wrong})
    if task_type is None and (missing := missing_refs(recs))[0]:
        names, steps = missing
        why = (
            f"{len(names)} ref{'s' * (len(names) != 1)} the session's git commands name "
            f"{'are' if len(names) != 1 else 'is'} not in its snapshot: {', '.join(names)}"
        )
        flags.append({"kind": "missing_ref", "why": why, "refs": names, "steps": _steps(steps)})
    patch = ran["task"].get("reference.patch", b"").decode(errors="replace")
    reference, ev = None, None
    if task_type is None:
        reference = _session_reference(ran, done, recs, evidence_of)
        if reference["patches"]:
            ev = _total([p["evidence"] for p in reference["patches"]])
    elif task_type in CODE_TYPES and patch.strip():
        mine = patch_lines(patch)
        ev = evidence_of(mine)
        reference = {"patch": patch, "files": sorted(mine), "evidence": ev, "files_without_evidence": _unevidenced(ev)}
    if ev is not None:
        diverged = [r for r in recs if r.get("in_task") and r["status"] == "diverged" and _holder(r.get("path"), homes)]
        if diverged:
            where = "its checkout" if len(homes) == 1 else "its checkouts"
            why = f"{len(diverged)} of the {of}'s own steps diverged in {where}"
            flags.append({"kind": "diverged", "why": why, "steps": _steps(diverged)})
        if why := unlanded(ev):
            flags.append({"kind": "unlanded", "why": why, "kept": ev.get("kept"), "lines": ev.get("lines")})
    cov = coverage_of(reference["patches"]) if task_type is None and coverage_of and reference else None
    if cov and (why := uncovered(cov)):
        flags.append({"kind": "uncovered", "why": why, "kept": cov["kept"], "lines": cov["lines"]})
    if skipped := plan.get("skipped"):
        why = f"{len(skipped)} call{'s' * (len(skipped) != 1)} the replay can't take left out"
        flags.append({"kind": "unreplayable", "why": why, "calls": skipped})
    reasons = [f["why"] for f in flags]
    diverged = [r for r in recs if r["status"] == "diverged"]
    summary = {
        "started": plan["started"],
        "prepare": head.get("prepare"),
        "steps": {"before": len(plan["before"]), "task": len(plan["task"])},
        "stats": {
            " ".join(k): v
            for k, v in sorted(
                Counter(("task" if r.get("in_task") else "before", r["kind"], r["status"]) for r in recs).items()
            )
        },
        "diverged": {
            "before": sum(1 for r in diverged if not r.get("in_task")),
            "task": sum(1 for r in diverged if r.get("in_task")),
        },
        "resynced": sum(1 for r in recs if r["status"] == "resynced"),
        "first_divergences": [
            {k: r.get(k) for k in ("n", "turn", "kind", "in_task", "why", "path", "command") if r.get(k) is not None}
            for r in diverged[:12]
        ],
        "uncertain_files": uncertain,
        "shell_secs": round(sum(r.get("secs") or 0 for r in recs if r["kind"] in ("shell", "program")), 1),
    }
    if cov is not None:
        summary["coverage"] = cov
    status = "dropped" if reasons and task_type is not None else "ok"
    return {"status": status, "reasons": reasons, "flags": flags, "reference": reference, "summary": summary}
