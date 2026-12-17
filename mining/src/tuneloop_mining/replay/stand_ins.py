"""Stand-ins (docs/internal/task-replay.md §5.2): files the task's recorded calls read that the sandbox lacks (a database in
the home folder, one a checkout ignores), made in the sandbox empty, with the size and date a recorded `ls -l`
shows, so the candidate sees they are there. What is in them comes only from the recordings: `hook.py` reports a
command that names one (/tr/placeholders.json), and the environment agent answers it. Each is listed with the
device, inode, size and date of the file made, and is a stand-in only while the file at its path still has them: one
the candidate moves away, replaces or writes to is its own from then on (AL-237).

Enterprise's `image.placeholders`, which took its paths from the draft's record of what the session named that the
sandbox would not have. Here the sandbox itself says what it lacks, at the cell's start: a path the recorded reads
name that looks like a file and is not there gets one. A path a recorded write names may be one the session made,
and a temporary one is the session's own, so neither does. One inside a checkout is listed in its repo's
`info/exclude`, so it is never the candidate's work in the graded diff.

A file in a checkout that git lacks (a gitignored handoff) whose reads the draft recorded (`draft.start_files`) was
there when the session started, so it is start state git can't give (AL-235): read whole, it is written there as the
recordings show it (`whole`), and the session's reference starts with it too; read in part, it is a stand-in, whatever
its name.

The instruction files Claude Code loaded at the session's start (its user's CLAUDE.md, its auto-memory index) are
laid in too, as its first request showed them (`instructions.placed`, AL-269): Claude Code loads them itself, not
through a tool the hook sees, so a stand-in's lines would never reach it. One the recordings also read is that file,
not a stand-in.
"""

from __future__ import annotations

import os
import re
import shlex
from datetime import UTC, datetime, timedelta

from . import file_reads, instructions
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


def _checkouts(task: task_mod.ReplayTask) -> list[str]:
    return [c["path"].rstrip("/") for c in task.sandbox.get("checkouts") or [] if c.get("path")]


def _root(path: str, checkouts: list[str]) -> str | None:
    """The deepest checkout holding the path."""
    return max((c for c in checkouts if path.startswith(c + "/")), key=len, default=None)


def _inside(task: task_mod.ReplayTask, read, home: str | None) -> dict[str, file_reads.Seen]:
    """What the recordings show of each file in a checkout they read."""
    checkouts = _checkouts(task)
    seen = file_reads.seen(task_mod.recordings(read, task), home)
    return {p: s for p, s in seen.items() if _root(p, checkouts)}


def _text(s: file_reads.Seen) -> str | None:
    """The file's text, when the recordings show every line of it to its end."""
    if s.end is None or not all(n in s.lines for n in range(1, s.end + 1)):
        return None
    return "".join(s.lines[n] + "\n" for n in range(1, s.end + 1))


def whole(task: task_mod.ReplayTask, read, home: str | None) -> dict[str, str]:
    """{path: text} of each file in a checkout that the recordings show whole (AL-235)."""
    return whole_of(task_mod.recordings(read, task), _checkouts(task), home)


def whole_of(recorded: list[dict], checkouts: list[str], home: str | None) -> dict[str, str]:
    """{path: text} of each file in one of `checkouts` that `recorded` (calls as `task.recordings` gives them) shows
    whole: a run's, or, for a reference made without a draft, the session's own reads (`draft.start_reads`)."""
    roots = [c.rstrip("/") for c in checkouts]
    seen = file_reads.seen(recorded, home)
    return {p: text for p, s in seen.items() if _root(p, roots) and (text := _text(s)) is not None}


def _excluded(root: str, rel: str) -> str:
    """A shell step listing `rel` in the repo's `info/exclude` (a worktree's `.git` is a file: its repo's)."""
    q = shlex.quote
    at = 'x=$(git rev-parse --git-path info/exclude) && mkdir -p "$(dirname "$x")"'
    return f"""(cd {q(root)} && {at} && printf '%s\\n' {q(rel)} >> "$x")"""


def _made(sb, paths: list[str]) -> list[dict]:
    """[{path, dev, ino, size, mtime}]: each file made, as `stat` shows it there (the hook compares the file at its
    path with these); one it shows nothing of was never made."""
    shown = sb.exec("stat -c '%d %i %s %Y %n' -- " + " ".join(shlex.quote(p) for p in paths), timeout=120).stdout
    seen = {}
    for line in shown.splitlines():
        dev, ino, size, mtime, path = line.split(" ", 4)
        seen[path] = {"path": path, "dev": int(dev), "ino": int(ino), "size": int(size), "mtime": int(mtime)}
    return [seen[p] for p in paths if p in seen]


def make(sb, task: task_mod.ReplayTask, read, home: str | None) -> list[dict]:
    """Lay in the instruction files Claude Code loaded and the files the recordings show whole in a checkout, and
    make the stand-ins, where the sandbox lacks them; the stand-ins, with what identifies the file made at each
    (`_made`), for /tr/placeholders.json."""
    inside, started = _inside(task, read, home), task.sandbox.get("started")
    texts = {
        **instructions.placed(task, read, home),
        **{p: text for p, s in inside.items() if (text := _text(s)) is not None},
    }
    wanted = [p for p in candidates(task, read, home) if p["path"] not in texts]
    for path in inside:  # read in part: a stand-in whatever its name, though the session wrote it later
        if path not in texts and not any(p["path"] == path for p in wanted):
            wanted.append({"path": path, "size": 0, "mtime": started})
    if not texts and not wanted:
        return []
    q = shlex.quote
    paths = [*texts, *(p["path"] for p in wanted)]
    probe = "for p in " + " ".join(q(p) for p in paths) + '; do [ -e "$p" ] || printf \'%s\\n\' "$p"; done'
    absent = set(sb.exec(probe, timeout=120).stdout.splitlines())
    laid = [p for p in texts if p in absent]
    made = [p for p in wanted if p["path"] in absent]
    if not laid and not made:
        return []
    checkouts = _checkouts(task)
    steps = []
    for path in laid:
        sb.put(path, texts[path].encode())
        if started:
            steps.append(f"touch -d @{int(started)} {q(path)}")
    for p in made:
        path = q(p["path"])
        steps.append(
            f"mkdir -p {q(os.path.dirname(p['path']))} && truncate -s {int(p['size'])} {path}"
            + (f" && touch -d @{int(p['mtime'])} {path}" if p.get("mtime") else "")
        )
    for path in [*laid, *(p["path"] for p in made)]:
        if root := _root(path, checkouts):
            steps.append(_excluded(root, path[len(root) + 1 :]))
    if steps:
        sb.exec("; ".join(steps), timeout=300)
    return _made(sb, [p["path"] for p in made]) if made else []
