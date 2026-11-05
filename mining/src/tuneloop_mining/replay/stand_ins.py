"""Stand-ins (docs/task-replay.md §5.2): files the task's recorded calls read that the sandbox lacks (a database in
the home folder, one a checkout ignores), made in the sandbox empty, with the size and date a recorded `ls -l`
shows, so the candidate sees they are there. What is in them comes only from the recordings: `hook.py` reports a
command that names one (/tr/placeholders.json), and the environment agent answers it.

Enterprise's `image.placeholders`, which took its paths from the draft's record of what the session named that the
sandbox would not have. Here the sandbox itself says what it lacks, at the cell's start: a path the recorded reads
name that looks like a file and is not there gets one. A path a recorded write names may be one the session made,
and a temporary one is the session's own, so neither does. One inside a checkout is listed in its
`.git/info/exclude`, so it is never the candidate's work in the graded diff.
"""

from __future__ import annotations

import os
import re
import shlex
from datetime import UTC, datetime, timedelta

from . import task as task_mod

MAX_SIZE = 256 * 2**20  # bytes: a larger stand-in is empty (it would only fill the sandbox's disk)
_LS_LINE = re.compile(
    r"^[-l][rwxsStT-]{9}[@+.]?\s+\d+\s+\S+\s+\S+\s+(\d+)\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+"
    r"(\d{1,2}:\d{2}|\d{4})\s+(.+?)\s*$"
)
_MONTHS = {
    m: i for i, m in enumerate(("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"), 1)
}
# an absolute path, once `~` and $HOME are the session's home (hook.PATH's, less what it takes for a path's start)
_PATH = re.compile(r"(?<![\w.:/$}])(/(?:Users|home|private|var|opt|Volumes|root|mnt|srv)/[^\s'\"`;|&)<>,*]+)")
_TEMPORARY = re.compile(r"^/(?:private/)?(?:tmp|var/folders)/")
_FILE = re.compile(r"\.\w{1,8}$")


def _mtime(m: re.Match, started: int | None) -> int | None:
    """The modification time an `ls -l` line shows (a recent one has no year: the year the task started, or the
    one before when that would put it after the start)."""
    mon, day, t = _MONTHS.get(m.group(2)), int(m.group(3)), m.group(4)
    if not mon:
        return started
    ref = datetime.fromtimestamp(started, UTC) if started else datetime.now(UTC)
    if ":" in t:
        hh, mm = map(int, t.split(":"))
        when = datetime(ref.year, mon, day, hh, mm, tzinfo=UTC)
        if when > ref + timedelta(days=1):
            when = when.replace(year=ref.year - 1)
    else:
        when = datetime(int(t), mon, day, tzinfo=UTC)
    return int(when.timestamp())


def candidates(task: task_mod.ReplayTask, read, home: str | None) -> list[dict]:
    """[{path, size, mtime}]: the files the task's recorded reads name, whether or not the sandbox has them. A path
    counts when it looks like a file: a recorded `ls -l` lists it, or its name has an extension; one another sits
    under is a folder. `read(sha)` gives a blob's bytes."""

    def expand(s: str) -> str:
        if not home:
            return s
        for h in ("${HOME}/", "$HOME/", "~/"):
            s = s.replace(h, home + "/")
        return s

    def text(c: dict) -> str:
        said = c.get("input") if c.get("input") is not None else task_mod.text(read, c.get("input_blob"))
        return expand(f"{said or ''}\n{c.get('detail') or ''}")

    calls = task.host.get("captured_calls") or []
    written = {p for c in calls if c.get("write") for p in _PATH.findall(text(c))}
    listed: dict[str, re.Match] = {}
    for c in calls:
        if c.get("write") or not c.get("output_blob"):
            continue
        for line in task_mod.text(read, c["output_blob"]).splitlines():
            m = _LS_LINE.match(line)
            if m:
                listed.setdefault(expand(m.group(5)), m)
    started = task.sandbox.get("started")
    out: list[dict] = []
    for c in calls:
        if c.get("write"):
            continue
        for path in _PATH.findall(text(c)):
            path = os.path.normpath(path)
            if path in written or _TEMPORARY.match(path) or any(p["path"] == path for p in out):
                continue
            m = listed.get(path)
            if not m and not _FILE.search(os.path.basename(path)):
                continue  # nothing shows it is a file rather than a folder
            size = int(m.group(1)) if m else 0
            out.append(
                {"path": path, "size": size if size <= MAX_SIZE else 0, "mtime": _mtime(m, started) if m else started}
            )
    return [p for p in out if not any(o["path"].startswith(p["path"].rstrip("/") + "/") for o in out)]


def make(sb, task: task_mod.ReplayTask, read, home: str | None) -> list[str]:
    """Make the stand-ins the sandbox lacks; the paths made, for /tr/placeholders.json."""
    wanted = candidates(task, read, home)
    if not wanted:
        return []
    q = shlex.quote
    probe = "for p in " + " ".join(q(p["path"]) for p in wanted) + '; do [ -e "$p" ] || printf \'%s\\n\' "$p"; done'
    absent = set(sb.exec(probe, timeout=120).stdout.splitlines())
    made = [p for p in wanted if p["path"] in absent]
    if not made:
        return []
    checkouts = [c["path"].rstrip("/") for c in task.sandbox.get("checkouts") or [] if c.get("path")]
    steps = []
    for p in made:
        path = q(p["path"])
        steps.append(
            f"mkdir -p {q(os.path.dirname(p['path']))} && truncate -s {int(p['size'])} {path}"
            + (f" && touch -d @{int(p['mtime'])} {path}" if p.get("mtime") else "")
        )
        root = next((c for c in checkouts if p["path"].startswith(c + "/")), None)
        if root:
            steps.append(f"printf '%s\\n' {q(p['path'][len(root) + 1 :])} >> {q(root)}/.git/info/exclude")
    sb.exec("; ".join(steps), timeout=300)
    return [p["path"] for p in made]
