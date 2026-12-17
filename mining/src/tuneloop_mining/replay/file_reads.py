"""
Reads of one file outside the checkouts (docs/internal/task-replay.md §5.3): what the recordings show of a file, line by line,
and what a read of it gets back.

A recorded read places lines when they can be known by number: a Read (its result numbers them: Claude Code's and
opencode's formats, `session.numbered_lines`; pi's is the file's own text from its offset, `_pi_lines`), or a plain
shell read whose lines follow from the command (`cat f`,
`head -n N f`, `sed -n 'A,Bp' f`) and whose output its harness can't have cut. The end of a file is known only from a
read that came back with fewer lines than it asked for. Every read the replay may play back shows the file as it was at
the task's start (`draft.captured`), so their lines join.

A read the candidate makes of such a file is the same plain read, a Read decided as its shell read
(`env_agent.read_command`):
  - every line asked for is known (or every one up to the known end): those lines;
  - some are: no lines of its own, since the candidate would take the gap for the file's end. The recorded read that
    shows most of them is shown instead (related), with its line numbers, so it can ask for those;
  - none are: refused.
"""

from __future__ import annotations

import json
import os
import re
import shlex
from dataclasses import dataclass, field

from ..session import numbered_lines

READ_LIMIT = 2000  # lines a Read with no limit shows (Claude Code's and opencode's default)
SHELL_CLIP = 10_000  # characters: a shell read's output this long may have been cut by its harness
_CUT = re.compile(r"truncated", re.I)  # what a harness's cut says, in any of its wordings
_SED = re.compile(r"^(\d+)(?:,(\d+|\$))?p$")
_PI_NOTE = re.compile(
    r"\n\n\[(?:Showing lines \d+-\d+ of \d+[^\]\n]*|\d+ more lines in file)\. Use offset=\d+ to continue\.\]$"
)
_OPERATORS = set("|&;<>()")


@dataclass
class Seen:
    """What the recordings show of one file."""

    lines: dict[int, str] = field(default_factory=dict)
    end: int | None = None  # its last line, when a read reached it
    reads: list[tuple[int, frozenset[int]]] = field(default_factory=list)  # (recorded call, the lines it showed)


def shell_read(command: str) -> tuple[str, int, int | None] | None:
    """(path, first line, how many, or None for the rest) of a command that only prints lines of one file: `cat f`,
    `head f`, `head -n N f`, `head -N f`, `sed -n 'Ap' f`, `sed -n 'A,Bp' f`, `sed -n 'A,$p' f`. None for anything
    else: a pipe, a redirect, more than one file, other flags."""
    try:
        lex = shlex.shlex(command, posix=True, punctuation_chars=True)
        lex.whitespace_split = True
        words = list(lex)
    except ValueError:
        return None
    if not words or any(set(w) <= _OPERATORS for w in words):
        return None
    match words:
        case ["cat", path]:
            return path, 1, None
        case ["head", path] if not path.startswith("-"):
            return path, 1, 10
        case ["head", "-n", n, path] if n.isdigit():
            return path, 1, int(n)
        case ["head", flag, path] if re.fullmatch(r"-n?\d+", flag):
            return path, 1, int(flag.lstrip("-n"))
        case ["sed", "-n", script, path] if m := _SED.match(script):
            first, last = int(m.group(1)), m.group(2)
            if last == "$":
                return path, first, None
            count = int(last) - first + 1 if last else 1
            return (path, first, count) if count > 0 else None
    return None


def _expand(path: str, home: str | None) -> str:
    if home:
        path = re.sub(r"^(~|\$HOME|\$\{HOME\})(?=/|$)", home, path)
    return os.path.normpath(path) if path.startswith("/") else path


def _pi_lines(output: str, offset) -> tuple[dict[int, str], int | None] | None:
    """The lines a pi read showed, and the file's last line when it reached the end. pi (1.5.0,
    `dist/core/tools/read.js`) gives the file's lines as they are from `offset` (1-indexed), and after a blank line
    a note only when it stopped early: its own cut (`[Showing lines A-B of T. …]`) or the limit asked
    (`[R more lines in file. …]`). A line too long to show is a note alone, and places nothing."""
    if output.startswith("[Line "):
        return None
    note = _PI_NOTE.search(output)
    rows = (output[: note.start()] if note else output).split("\n")
    if not note and rows[-1] == "":
        rows.pop()  # the file's last newline
    first = offset if isinstance(offset, int) and offset > 0 else 1
    return {first + i: row for i, row in enumerate(rows)}, None if note else first + len(rows) - 1


def recorded(call: dict, home: str | None) -> tuple[str, dict[int, str], int | None] | None:
    """(path, lines by number, its last line when the read reached the end) of a recorded call that read one file
    and placed its lines; None for any other call, a failed one, or one whose output may have been cut."""
    if call.get("error") or call.get("kind") == "local":
        return None
    output = call.get("output") or ""
    if not call.get("shell", True):
        if call.get("kind") != "outside-files":
            return None
        try:
            args = json.loads(call.get("input") or "")
        except (TypeError, ValueError):
            return None
        args = args if isinstance(args, dict) else {}
        raw = next(
            (
                args[k]
                for k in ("file_path", "filePath", "path", "Path", "TargetFile", "AbsolutePath")
                if isinstance(args.get(k), str)
            ),
            None,
        )
        if not raw or not (path := _expand(raw, home)).startswith("/"):
            return None
        if "path" in args and not {"file_path", "filePath", "Path", "TargetFile", "AbsolutePath"} & set(args):
            got = _pi_lines(output, args.get("offset"))
            return (path, *got) if got else None
        is_agy = bool({"Path", "TargetFile", "AbsolutePath"} & set(args)) or output.startswith("Showing lines ")
        shown, total = numbered_lines(
            output, "opencode" if "<type>file</type>" in output else "antigravity" if is_agy else ""
        )
        if not shown:
            return None
        if is_agy:
            first_asked = (
                args.get("StartLine") if isinstance(args.get("StartLine"), int) and args["StartLine"] > 0 else 1
            )
            end_asked = (
                args.get("EndLine") if isinstance(args.get("EndLine"), int) and args["EndLine"] >= first_asked else None
            )
            asked = (end_asked - first_asked + 1) if end_asked is not None else 800
        else:
            asked = args.get("limit") if isinstance(args.get("limit"), int) and args["limit"] > 0 else READ_LIMIT
        end = total if total is not None else shown[-1][0] if len(shown) < asked else None
        return path, dict(shown), end
    read = shell_read(str(call.get("input") or ""))
    if read is None or len(output) >= SHELL_CLIP or _CUT.search(output):
        return None
    raw, first, count = read
    path = _expand(raw, home)
    if not path.startswith("/"):
        return None  # relative: where it ran is not recorded
    rows = output.split("\n")
    if rows and rows[-1] == "":
        rows.pop()
    if count is not None and len(rows) > count:
        return None  # more than it can print: not what it seems
    end = first + len(rows) - 1 if count is None or len(rows) < count else None
    return path, {first + i: row for i, row in enumerate(rows)}, end


def seen(calls: list[dict], home: str | None) -> dict[str, Seen]:
    """What the recorded calls show of each file they read, by path."""
    out: dict[str, Seen] = {}
    for i, call in enumerate(calls):
        if (got := recorded(call, home)) is None:
            continue
        path, lines, end = got
        s = out.setdefault(path, Seen())
        for n, text in lines.items():
            s.lines.setdefault(n, text)
        if end is not None:
            s.end = end if s.end is None else min(s.end, end)
        s.reads.append((i, frozenset(lines)))
    return out


def decide(s: Seen, first: int, count: int | None) -> dict:
    """A plain read of lines `first` on (`count` of them, or the rest) of a file the recordings show `s` of."""
    last = first + count - 1 if count else None
    if s.end is not None:
        last = s.end if last is None else min(last, s.end)
        if first > last:
            return _lines([], "past its end")
    if last is not None and all(n in s.lines for n in range(first, last + 1)):
        return _lines([s.lines[n] for n in range(first, last + 1)], f"lines {first}-{last} are recorded")
    asked = lambda n: n >= first and (last is None or n <= last)  # noqa: E731
    overlap, picked = max(((sum(1 for n in shown if asked(n)), i) for i, shown in s.reads), default=(0, None))
    if overlap:
        return {"decision": "related", "rule": True, "recorded": [picked], "why": "some of the lines are recorded"}
    return {"decision": "no_access", "rule": True, "why": "none of the lines are recorded"}


def _lines(rows: list[str], why: str) -> dict:
    text = "".join(row + "\n" for row in rows)
    return {
        "decision": "respond",
        "rule": True,
        "recorded": [],
        "why": why,
        "stdout": text,
        "stderr": "",
        "exit_code": 0,
    }


def known(s: Seen) -> str:
    """The lines the recordings show of a file, as ranges, for the model."""
    ranges: list[list[int]] = []
    for n in sorted(s.lines):
        if ranges and n == ranges[-1][1] + 1:
            ranges[-1][1] = n
        else:
            ranges.append([n, n])
    shown = ", ".join(f"{a}-{b}" for a, b in ranges)
    return f"lines {shown}; " + (f"it ends at line {s.end}" if s.end is not None else "where it ends is not known")
