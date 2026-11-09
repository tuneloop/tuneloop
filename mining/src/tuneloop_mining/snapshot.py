"""A task's snapshot: its session replayed up to the task, snapshotted, and
then the task's own calls, whose changes are a code task's reference
(docs/session-analytics.md, E5). Enterprise's `mine/snapshot.py`, ported.

  run      a sandbox from the session's snapshot, with no network: the commits
           the plan needs go in as a pack, the driver takes the steps before
           the task, its scratch is removed and the sandbox is snapshotted, the
           task's image; then the driver takes the task's own steps
  gates    the starting tree is wrong where the task looks (`start_gate`), or a
           code task's own steps diverged, or its change didn't land in a
           commit (`unlanded`): dropped, with the reasons
  state    the starting state's files against the session's start commit,
           into the blob store, for verify and grading to read without a
           sandbox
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

from . import rules
from .blobs import Blobs
from .sandbox.base import Exec, Limits, Provider
from .shims import SHIMS

# 2: the task's changed files are kept as they ended (`ended`). 3: EnterWorktree as Claude Code prints it, git
# fetch offline, every part of a line that succeeded run, Codex skills and unread programs run; package managers
# offline; branches GitHub deleted since, made where the session's output showed them. 4: a commit made before the
# task keeps its recorded hash; a push moves origin's branch. 5: a Read of a file holding `<system-reminder>` is
# read whole. 6: a Claude Code Edit naming its texts `old_str`/`new_str` is rerun. 7: a skipped check line's `cd`s
# still run.
VERSION = 7
HERE = Path(__file__).parent
# The types whose reference is the patch the task's own calls made. Not debug:
# it delivers why something is broken and how to fix it, and the fix is an
# implement task of its own, so it is curated into claims (`curate.reference_kind`).
CODE_TYPES = {"coding:implement", "coding:testing"}
LANDING_DAYS = 14
MIN_KEPT = 0.7  # the share of a reference's changed lines a commit must also hold
MIN_LINES = 10  # below this many changed lines, one line moves the share too far to judge by
_TRIVIAL = re.compile(r"^[{}()\[\];,<>]+$")


class RunError(Exception):
    """The run didn't finish: kept as failed, and tried again."""


def _driver_plan(plan: dict, phase: str, cwd: str, task_checkout: str | None = None) -> dict:
    return {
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
    }


def _setup(box) -> None:
    box.exec("mkdir -p /rerun/shims /rerun/out", timeout=60)
    box.put("/rerun/driver.py", (HERE / "driver.py").read_bytes())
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
) -> dict:
    """Both phases in one sandbox, the snapshot between them."""
    t0 = time.time()
    env = {"HOME": plan["user_home"]} if plan.get("user_home") else None
    box = provider.start(session_ref, network=False, limits=Limits(timeout_s=timeout), labels=labels)
    try:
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
        ref = box.snapshot()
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
    the task's start also added or removed in the same file, on any branch."""
    if mirror is None or not started or not files:
        return {"kept": None, "why": "no repo, start time or lines"}
    since, until = started - 3600, started + LANDING_DAYS * 86400
    log = mirror.git(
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
    mine = lambda r: str(r.get("path") or "").startswith(home.rstrip("/") + "/")
    rel = lambda p: p[len(home.rstrip("/")) + 1 :]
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
    why = []
    if misfits:
        why.append(f"{len(misfits)} of the task's own reads or edits do not fit the starting tree")
    if wrong & touched:
        why.append(f"files the task works on are still wrong: {sorted(rel(x) for x in wrong & touched)[:5]}")
    return not why, why, sorted(rel(x) for x in wrong - touched)


def verdict(plan: dict, ran: dict, task_type: str, evidence_of=None) -> dict:
    """The gates on what the run did: {status (ok | dropped), reasons,
    reference ({patch, files, evidence} or None), summary}."""
    recs, head = _records(ran)
    # The checkout the task worked in, as the run found it (a worktree is the driver's to find).
    home = json.loads(ran["task"].get("task.json") or b"{}").get("checkout") or plan["task_checkout"]
    reasons = [n for n in head.get("prepare") or [] if n.startswith(home) and "not in the sandbox's history" in n][:1]
    _, why, uncertain = start_gate(recs, home)
    reasons += why
    patch = ran["task"].get("reference.patch", b"").decode(errors="replace")
    mine = patch_lines(patch)
    reference = None
    if task_type in CODE_TYPES and patch.strip():
        ev = (evidence_of or (lambda files: {"kept": None, "why": "no repo"}))(mine)
        misfits = [
            r
            for r in recs
            if r.get("in_task")
            and r["status"] == "diverged"
            and str(r.get("path") or "").startswith(home.rstrip("/") + "/")
        ]
        if misfits:
            reasons.append(f"{len(misfits)} of the task's own steps diverged in its checkout")
        if why := unlanded(ev):
            reasons.append(why)
        reference = {
            "patch": patch,
            "files": sorted(mine),
            "evidence": ev,
            "files_without_evidence": sorted(
                f for f, d in (ev.get("files") or {}).items() if d["lines"] and not d["kept"]
            ),
        }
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
    return {"status": "dropped" if reasons else "ok", "reasons": reasons, "reference": reference, "summary": summary}


def state_of(ran: dict, blobs: Blobs) -> dict:
    """The starting state as blobs: per checkout the files that differ from
    its start commit and the ones deleted; files outside every checkout."""
    files = ran["before"]
    st = json.loads(files.get("state.json", b"{}"))
    after = json.loads(files.get("before.json", b"{}"))
    out = {"checkouts": {}, "outside": {}, "cwd": after.get("cwd"), "skipped": st.get("skipped") or []}
    for root, c in (st.get("checkouts") or {}).items():
        kept = {}
        for rel in c.get("files") or []:
            if (data := files.get(f"state/checkouts/{root.lstrip('/')}/{rel}")) is not None:
                kept[rel] = blobs.put(data)
        out["checkouts"][root] = {"files": kept, "deleted": c.get("deleted") or [], "base": c.get("base")}
    for path in st.get("outside") or []:
        if (data := files.get(f"state/outside/{path.lstrip('/')}")) is not None:
            out["outside"][path] = blobs.put(data)
    return out


def ended_of(ran: dict, blobs: Blobs) -> dict[str, str]:
    """{rel: blob} of the files the task's own calls changed in its checkout,
    as they ended: what a text task's reference is written from. A file named
    like a credential is never kept, as the planner never replays a write of
    one."""
    return {
        rel: blobs.put(text.encode())
        for rel, text in json.loads(ran["task"].get("ended.json", b"{}")).items()
        if not rules.SECRET_NAME.search(rel)
    }
