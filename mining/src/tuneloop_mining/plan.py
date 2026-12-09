"""The driver's plan for a task: each recorded call as a step, and where each
checkout stood (`driver.py` documents the format).

Ported from enterprise's `mine/snapshot.py`, with the calls read off the wire
rather than from a transcript:

  read     the numbered lines the model saw (Claude Code `N\\t…`, opencode
           `N: …` inside `<content>`), so a read checks the lines it shows; only
           opencode says when it reached the end of the file (`total`)
  edit     old and new text as each agent names them; the wire carries no
           original file and no hunks
  shell    run at its recorded time, its exit status to match; checks,
           background commands and credential reads skipped, though a check
           line's `cd`s run, as the next command runs where they went. A part that
           goes outside (`gh`, the web) is `true` and the rest runs; a
           `git fetch` (or `git pull`) is taken offline, from the mirror, and
           a `git push` to origin too, moving origin's branch; a branch the
           session's output showed (GitHub may have deleted it since) is made
           before a command names it; a commit made before the task keeps
           the hash its output showed, when the mirror holds it
  worktree Claude Code's EnterWorktree and ExitWorktree

Anchors are enterprise's too: the commit a checkout stood on is the one whose
files the session's own reads fit, before the session wrote them. The first
is where it started; a later one is where the tree moved (a pull in the
developer's own terminal), and becomes a `move` step before the read that
shows it.
"""

from __future__ import annotations

import dataclasses
import os
import re
import shlex
import subprocess
from dataclasses import dataclass
from datetime import UTC, datetime

from . import reach, rules
from .mirror import Mirror
from .reach import segments
from .session import Call, command_of, edit_pairs, numbered_lines, unix

_COMMIT_LINE = re.compile(r"^\[([^\]\s]+)(?: \(root-commit\))? ([0-9a-f]{7,40})\]", re.M)
_PULL = re.compile(r"^\s*(?:cd\s+(\"[^\"]+\"|'[^']+'|\S+)\s*&&\s*)?git\s+pull\b[^;&|\n]*$")
_UPDATING = re.compile(r"^Updating ([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})$", re.M)
# `git [-C dir] fetch …` at the start of a part of a line, with its arguments: not a redirection, nor what follows.
_FETCH = re.compile(
    r"""git(\s+-C\s+("[^"]+"|'[^']+'|[^\s;&|<>]+))?\s+fetch(?![\w-])(?:\s+(?![0-9]*[<>])[^\s;&|<>()]+)*"""
)
# The driver's offline fetch (driver.py): origin's branches moved to where they stood then, success.
OFFLINE_FETCH = "__tr_fetched"
# `git [-C dir] push …`, as `_FETCH`; and the driver's offline push: origin's branches moved to what was pushed.
_PUSH = re.compile(
    r"""git(\s+-C\s+("[^"]+"|'[^']+'|[^\s;&|<>]+))?\s+push(?![\w-])(?:\s+(?![0-9]*[<>])[^\s;&|<>()]+)*"""
)
OFFLINE_PUSH = "__tr_pushed"
# What a push that failed prints (a rejected ref, no access): then nothing moved.
_PUSH_FAILED = re.compile(r"^(?: ! \[(?:remote )?rejected\]|error: failed to push|fatal: )", re.M)
# A push the offline one can't stand for: every branch or tag, a mirror, or nothing pushed at all.
_PUSH_UNSURE = {"--all", "--branches", "--mirror", "--tags", "--prune", "-n", "--dry-run"}
_PUSH_TAKES_VALUE = {"-o", "--push-option", "--repo", "--receive-pack", "--exec"}
# Where Claude Code's EnterWorktree branches from, by its default `worktree.baseRef: fresh`: origin/<default
# branch>. The setting isn't on the wire; `head` (the local HEAD) is the driver's fallback when the ref is missing.
_WORKTREE_BASE = "origin/HEAD"
# The harness does not call a line failed when it ends in one of these with exit 1 (no match, a difference, false).
_NO_MATCH_IS_OK = {"grep", "egrep", "fgrep", "rg", "ag", "diff", "cmp", "test", "["}
_NO_FILES = {
    "TodoWrite",
    "TaskCreate",
    "TaskUpdate",
    "TaskList",
    "TaskGet",
    "WebFetch",
    "WebSearch",
    "AskUserQuestion",
    "EnterPlanMode",
    "ExitPlanMode",
    "Skill",
    "Glob",
    "Grep",
    "LS",
    "BashOutput",
    "KillShell",
    "KillBash",
    "ToolSearch",
    "ListMcpResourcesTool",
    "ReadMcpResourceTool",
    "SlashCommand",
    "Monitor",
    "ScheduleWakeup",
}
# What Codex's `exec` programs call that the replay reads: its own tools, and
# ones that touch no file (MCP's are any `mcp__` name).
_CODEX_TOOLS = {"exec_command", "apply_patch", "write_stdin"}
_CODEX_NO_FILES = {"update_plan", "update_goal", "view_image", "web__run"}
# What the replay takes without a write of its own: a spawn (its subagent's
# calls are replayed), a plan, the web, an MCP tool, a read.
_NO_WRITES = {"task_spawn", "todo", "web", "mcp_call", "file_read"}

ANCHOR_DAYS = 120  # how far before the session a checkout's commit is looked for
SKEW = 3600  # a commit written later than this after a read can't be what the read saw
MAX_COMMITS = 4000


@dataclass
class Context:
    source: str  # the session's agent, as the gateway names it (`claude-code`, `opencode`, `Anthropic` for pi)
    cwd: str  # where the session ran: relative paths resolve against it
    repo: Mirror | None = None  # the task checkout's mirror, for a commit's tree


def when(ts: float | None) -> str | None:
    return datetime.fromtimestamp(ts, UTC).strftime("%Y-%m-%d %H:%M:%S") if ts is not None else None


def unix_of(text: str | None) -> int | None:
    return int(datetime.strptime(text, "%Y-%m-%d %H:%M:%S").replace(tzinfo=UTC).timestamp()) if text else None


def _abs(path: str, ctx: Context, call: Call) -> str:
    base = _workdir(call) or ctx.cwd
    return os.path.normpath(path if path.startswith("/") else os.path.join(base, path))


def _workdir(call: Call) -> str | None:
    w = call.input.get("workdir") if isinstance(call.input, dict) else None
    return w if isinstance(w, str) and w else None


def _path(call: Call) -> str | None:
    i = call.input if isinstance(call.input, dict) else {}
    raw = (
        i.get("file_path")
        or i.get("filePath")
        or i.get("path")
        or i.get("notebook_path")
        or i.get("Path")
        or i.get("TargetFile")
        or i.get("AbsolutePath")
    )
    return raw if isinstance(raw, str) else None


def step_of(call: Call, ctx: Context, checks: bool = False) -> dict:
    """A recorded call as a step for the driver (without n, turn, agent), with
    credentials redacted. `checks`: run the commands that only test, type-check,
    lint or build too."""
    kept = _cd_kept(call, ctx)
    if not checks and call.action == "shell" and not _background(call) and rules.only_checks(command_of(call)):
        step = _moves_of(call, ctx) if kept != "never" else None
        if step is None:
            return {"kind": "skip", "why": "a check: tests, types, lint or build"}
    else:
        step = _step_of(call, ctx)
    if step["kind"] == "shell" and kept:
        step["cd_kept"] = kept
    if not checks and step["kind"] == "shell" and not step["error"]:
        lighter = rules.without_checks(step["command"])
        if lighter != step["command"]:
            step.update(command=lighter, checks_removed=True)
    out = rules.redact(step)
    if out != step:
        out["redacted"] = (
            True  # the driver compares it with the file redacted the same way, and never puts a file back from it
        )
    return out


def _cd_kept(call: Call, ctx: Context) -> str | None:
    """When the folder a shell line leaves Claude Code's shell in is where its next line starts (the driver's
    `cd_kept`). Claude Code runs a line as `<setup> && eval '<line>' && pwd -P >| <file>` and reads the file back
    only for its main thread (2.1.326): a subagent's line keeps none of its `cd`s (AL-246), nor one whose recording
    failed (AL-273). A line ending in a grep exited 0 or 1, which its result doesn't say: kept only if it exits 0 in
    the replay. None: kept, and for every other harness as it was."""
    if ctx.source != "claude-code" or call.action != "shell":
        return None
    if call.agent is not None or call.is_error:
        return "never"
    return "exit 0" if _no_match_ok(command_of(call)) else None


def _background(call: Call) -> bool:
    return call.left_running or isinstance(call.input, dict) and bool(call.input.get("run_in_background"))


def _moves_of(call: Call, ctx: Context) -> dict | None:
    """A check line's `cd`s, as a step that runs only them, with any exit taken: its checks are skipped, and its shell
    still moves as the recording's did, so the next command's relative paths run where they ran. None for a line that
    moved no shell, or a harness whose shell keeps no `cd`. (`pushd` and `popd` may write, so a line with one is no
    check line: it runs.)"""
    if ctx.source in rules.FRESH_SHELL or _workdir(call):
        return None
    cmd = command_of(call)
    moves = _moves(_sequenced(cmd) if _exited_0(call, cmd) else cmd)
    if not moves:
        return None
    step = {
        "kind": "shell",
        "command": moves,
        "error": call.is_error,
        "time": when(call.ts),
        "timeout": 120,
        "result": (call.result or "")[-2000:],
        "exit_unknown": True,
        "moves_only": True,
    }
    if reset := rules.cwd_reset(call.result):
        step["cwd_after"] = reset
    return step


def _moves(cmd: str) -> str:
    """The parts of a line that move its shell whatever its other parts did: in each chain, the `cd`s it starts with,
    as written (`cd a && cd b`); the chains' joined by `;`. Not a chain run in the background, nor a pipeline's part:
    both run in a subshell. A line its recording showed ran whole is `_sequenced` first, so a `cd` after a passing
    check starts a chain of its own."""
    chains, cur = [], []
    for part, op in _parts(cmd):
        cur.append((part, op))
        if op in (";", "\n", "&", None):
            chains.append(cur)
            cur = []
    out = []
    for chain in chains:
        if chain[-1][1] == "&":
            continue
        lead = []
        for part, op in chain:
            if rules.words(part)[:1] != ["cd"] or op == "|":
                break
            lead.append((part, op))
        if lead:  # joined by the `&&` or `||` between them
            out.append("".join(p + (f" {op} " if k < len(lead) - 1 else "") for k, (p, op) in enumerate(lead)))
    return " ; ".join(out)


def _step_of(call: Call, ctx: Context) -> dict:
    text = command_of(call) if call.action == "shell" else rules.as_json(call.input)
    if rules.reads_secrets(text, _path(call) or ""):
        return {"kind": "skip", "why": "reads credentials"}
    if call.name == "EnterWorktree":
        if call.is_error:
            return {"kind": "skip", "why": "failed"}
        entered = call.input.get("path") if isinstance(call.input, dict) else None
        if isinstance(entered, str) and entered:  # one that exists (a `git worktree add` made it): moved into
            # a relative one from where the shell stands, which the driver knows (AL-246)
            return {"kind": "worktree", "path": entered, "created": False}
        m = rules.WORKTREE_CREATED.search(call.result)
        return (
            {"kind": "worktree", "path": m.group(1), "branch": m.group(2), "created": True, "base": _WORKTREE_BASE}
            if m
            else {"kind": "skip", "why": "failed"}
        )
    if call.name == "ExitWorktree":
        ok = not call.is_error and call.result.startswith("Exited")
        remove = isinstance(call.input, dict) and call.input.get("action") == "remove"
        return {"kind": "exit_worktree", "remove": remove} if ok else {"kind": "skip", "why": "failed"}
    if call.action == "file_write":
        return _edit(call, ctx)
    if call.action == "file_read":
        return _read(call, ctx)
    # A Codex skill is the command that read its SKILL.md (outside the checkout, so that part misses): run, with
    # whatever else it did.
    if call.action == "shell" or (call.action == "skill" and command_of(call)):
        return _shell(call, ctx)
    if call.name == "write_stdin" and isinstance(call.input, dict) and call.input.get("chars") == _INTERRUPT:
        return {"kind": "skip", "why": "a Ctrl-C: the driver ends each command when its step does"}
    if (
        call.name in _NO_FILES
        or call.action in ("search", "task_spawn", "web", "todo", "mcp_call")
        or call.name.startswith("mcp__")
    ):
        return {"kind": "skip", "why": call.name}
    return {"kind": "skip", "why": f"not rerun: {call.name or call.action}"}


def _edit(call: Call, ctx: Context) -> dict:
    if call.is_error:
        return {"kind": "skip", "why": "the edit failed or was refused"}
    i = call.input if isinstance(call.input, dict) else {}
    if isinstance(call.input, str) or isinstance(i.get("patchText"), str):  # a Codex-style patch envelope
        return {
            "kind": "patch",
            "text": call.input if isinstance(call.input, str) else i["patchText"],
            "cwd": _workdir(call) or ctx.cwd,
        }
    raw = _path(call)
    if raw is None:
        return {"kind": "skip", "why": "no path"}
    if call.name == "NotebookEdit":
        return {"kind": "skip", "why": "notebook edits are not rerun"}
    path = _abs(raw, ctx, call)
    if isinstance(i.get("content"), str):
        return {"kind": "write", "path": path, "content": i["content"]}
    if isinstance(i.get("Content"), str) and not i.get("Append"):
        return {"kind": "write", "path": path, "content": i["Content"]}
    if isinstance(i.get("CodeContent"), str):
        return {"kind": "write", "path": path, "content": i["CodeContent"]}

    pairs = edit_pairs(i)
    if pairs is None:
        return {"kind": "skip", "why": f"an edit the replay can't read ({call.name})"}
    if isinstance(i.get("edits") or i.get("Edits") or i.get("ReplacementChunks"), list):
        return {"kind": "edit", "path": path, "edits": [dict(zip(("old", "new", "replace_all"), p)) for p in pairs]}
    ((old, new, every),) = pairs
    return {"kind": "edit", "path": path, "old": old, "new": new, "replace_all": every}


def _read(call: Call, ctx: Context) -> dict:
    raw = _path(call)
    if call.is_error or raw is None:
        return {"kind": "skip", "why": "not a text read"}
    lines, total = numbered_lines(call.result, ctx.source)
    if not lines:
        return {"kind": "skip", "why": "not a text read"}
    step = {
        "kind": "read",
        "path": _abs(raw, ctx, call),
        "content": "\n".join(t for _, t in lines),
        "start": lines[0][0],
        "lines": len(lines),
    }
    if total is not None:
        step["total"] = total
    return step


def _redirected_at(part: str) -> int:
    """Where a part's first redirection (`>`, `<`, `<<`, `2>&1`) outside quotes begins, or its length."""
    quote, i = None, 0
    while i < len(part):
        ch = part[i]
        if quote:
            quote = None if ch == quote else quote
        elif ch in "'\"":
            quote = ch
        elif ch == "\\":
            i += 1
        elif ch in "<>" and (i == 0 or part[i - 1].isspace() or part[i - 1].isdigit()):
            j = i
            while j > 0 and part[j - 1].isdigit():
                j -= 1
            return j
        i += 1
    return len(part)


def _push_args(part: str) -> list[str] | None:
    """A `git push` to origin as the driver's offline push takes it: `-u` and `-d` (when given), then its refspecs as
    written. None for one it can't stand for: another remote or a URL, every branch or tag, a dry run."""
    g = _git_of(part)
    if g is None or g[0] != "push":
        return None
    flags, positional, args = [], [], iter(g[1])
    for a in args:
        if a in _PUSH_UNSURE:
            return None
        if a in _PUSH_TAKES_VALUE:
            next(args, None)
        elif a in ("-u", "--set-upstream"):
            flags.append("-u")
        elif a in ("-d", "--delete"):
            flags.append("-d")
        elif re.fullmatch(r"-[a-zA-Z]{2,}", a):  # short options run together: `-fu`
            if "n" in a:
                return None
            flags += [f"-{x}" for x in "ud" if x in a[1:]]
        elif not a.startswith("-"):
            positional.append(a)
    if positional and positional[0] != "origin":
        return None
    return list(dict.fromkeys(flags)) + positional[1:]


def _offline(cmd: str, result: str = "") -> tuple[str, bool] | None:
    """The line with what reaches outside made local, so the rest of it runs: a `git fetch` the driver's offline
    fetch, a `git push` to origin its offline push (unless the output shows a push failed), any other part that goes
    out (`gh`, the web) `true`, its redirections kept (a heredoc's body stays its input). (line, whether it fetched);
    None when what is left only reads, which changes nothing: the line is skipped whole, as before. A `cd` counts:
    the next command may run where it went."""
    out, cur, fetched, kept = cmd, 0, False, False
    pushed_ok = not _PUSH_FAILED.search(result or "")
    for seg in segments(cmd):
        part = seg.strip()
        at = out.find(part, cur) if part else -1
        if at < 0:
            continue
        if m := _FETCH.match(part):
            new = OFFLINE_FETCH + (f" -C {m.group(2)}" if m.group(2) else "") + part[m.end() :]
            fetched = kept = True
        elif (m := _PUSH.match(part)) and pushed_ok and (args := _push_args(part)) is not None:
            new = (
                OFFLINE_PUSH
                + (f" -C {m.group(2)}" if m.group(2) else "")
                + "".join(" " + shlex.quote(a) for a in args)
                + part[m.end() :]
            )
            kept = True
        elif reach.shell(part) or _PUSH.match(part):
            rest = part[_redirected_at(part) :].strip()
            new = "true" + (" " + rest if rest else "")
        else:
            new = part
            kept = kept or rules.may_write(part) or rules.words(part)[:1] == ["cd"]
        out = out[:at] + new + out[at + len(part) :]
        cur = at + len(new)
    return (out, fetched) if kept else None


_HEREDOC = re.compile(r"<<-?\s*(['\"]?)(\w+)\1")


def _operators(cmd: str) -> list[tuple[int, str]]:
    """The line's top-level operators (`&&`, `||`, `;`, `|`, newline) and where each is: outside quotes, heredoc
    bodies, `(…)`, `{…}` and `$(…)`."""
    out, quote, depth, pending, i, n = [], None, 0, [], 0, len(cmd)
    while i < n:
        ch = cmd[i]
        if quote:
            if ch == "\\" and quote == '"':
                i += 2
                continue
            quote = None if ch == quote else quote
        elif ch in "'\"`":
            quote = ch
        elif ch == "\\":
            i += 2
            continue
        elif ch == "<" and (m := _HEREDOC.match(cmd, i)):
            pending.append(m.group(2))
            i = m.end()
            continue
        elif ch in "({":
            depth += 1
        elif ch in ")}":
            depth = max(depth - 1, 0)
        elif ch == "\n" and pending:
            for word in pending:  # each body, up to its delimiter line
                end = re.compile(rf"^[ \t]*{re.escape(word)}[ \t]*$", re.M).search(cmd, i + 1)
                i = end.end() if end else n
            pending = []
            continue
        elif depth == 0 and cmd[i : i + 2] in ("&&", "||"):
            out.append((i, cmd[i : i + 2]))
            i += 2
            continue
        elif depth == 0 and ch in ";|\n":
            out.append((i, ch))
        elif depth == 0 and ch == "&" and (i == 0 or cmd[i - 1] not in "<>|") and cmd[i + 1 : i + 2] != ">":
            out.append((i, ch))  # a background `&` ends a chain; `2>&1`, `&>f` and `|&` are redirections
        i += 1
    return out


def _no_match_ok(cmd: str) -> bool:
    """The line ends in a command whose exit 1 the harness takes as success (no match, a difference)."""
    last = rules.words((segments(cmd) or [""])[-1])
    return bool(last) and last[0] in _NO_MATCH_IS_OK


def _exited_0(call: Call, cmd: str) -> bool:
    """It exited 0: a Codex call in a program says so; a line that didn't fail may also have ended in a grep's 1."""
    return call.exit_code == 0 if call.parent else not call.is_error and not _no_match_ok(cmd)


def _sequenced(cmd: str) -> str:
    """A line whose recording exited 0, as it ran. The line's exit is its last chain's (after the last top-level
    `;`, newline or `&`), so each part of that chain ran and succeeded: its `&&`s are `;`, and a part that fails here
    (a command or a network the sandbox lacks) no longer stops the rest. Earlier chains keep theirs: `false && x;
    true` succeeded without running x. Not after a `cd` or `pushd` (the rest would run somewhere else), nor in a
    last chain with a `||` (success doesn't say which side ran)."""
    ops = _operators(cmd)
    begins = max((p for p, o in ops if o in (";", "\n", "&")), default=-1)
    ops = [(p, o) for p, o in ops if p > begins]
    if any(op == "||" for _, op in ops):
        return cmd
    out = cmd
    for at, op in reversed(ops):  # from the end, so earlier places hold
        if op != "&&":
            continue
        before = max((p + len(o) for p, o in ops if p < at), default=begins + 1)
        if rules.words(cmd[before:at])[:1] not in (["cd"], ["pushd"]):
            out = out[:at] + ";" + out[at + 2 :]
    return out


def _shell(call: Call, ctx: Context) -> dict:
    cmd = command_of(call)
    if not cmd.strip():
        return {"kind": "skip", "why": "no command"}
    pull, updating = _PULL.match(cmd), _UPDATING.search(call.result or "")
    if pull and updating:  # no network: the fast-forward its output shows, from the history the sandbox has
        where = f"cd {pull.group(1)} && " if pull.group(1) else ""
        return {
            "kind": "shell",
            "command": f"{where}git merge -q --ff-only {updating.group(2)}",
            "error": False,
            "time": when(call.ts),
            "timeout": 120,
            "result": call.result[-2000:],
            "fast_forward": updating.group(2),
        }
    recorded = cmd
    ext, fetched = rules.outside(call.name, "shell", cmd), False  # a Codex skill is a shell command too
    if ext or _FETCH.search(cmd) or _PUSH.search(cmd):  # reach.py names `git fetch`, not `git -C <dir> fetch`
        # a line that failed: which part failed isn't known
        local = None if call.is_error else _offline(cmd, call.result or "")
        if local is None and ext:
            return {"kind": "skip", "why": f"outside: {ext.kind}"}
        if local is not None:
            cmd, fetched = local
    if _background(call):
        return {"kind": "skip", "why": "left running in the background"}
    ms = call.input.get("timeout") if isinstance(call.input, dict) else None
    timeout = min(int(ms / 1000 * 2) if isinstance(ms, (int, float)) and ms > 0 else 360, 1800)
    workdir = _workdir(call)
    command = f"cd {shlex.quote(workdir)} && {cmd}" if workdir else cmd
    no_match_ok = _no_match_ok(cmd)
    sequenced = _sequenced(command) if _exited_0(call, cmd) else command
    step = {
        "kind": "shell",
        "command": sequenced,
        "error": call.is_error,
        "time": when(call.ts),
        "timeout": max(timeout, 120),
        "result": (call.result or "")[-2000:],
    }
    if fetched:
        step["fetch"] = True  # build_plan names the tips (`fetch_tips`)
    if sequenced != command:
        step["sequenced"] = True
    if no_match_ok:
        step["ok_codes"] = [0, 1]
    if call.parent and call.exit_code is None and not call.is_error:
        step["exit_unknown"] = True  # what the program printed for it holds no exit code, nor a failure
    if call.polled:
        step["polled"] = True
    if ctx.source in rules.FRESH_SHELL:
        step["cwd_after"] = ctx.cwd
    elif reset := rules.cwd_reset(call.result):
        step["cwd_after"] = reset
    if made := committed(recorded, call.result or "", ctx.repo):
        step.update(expect_commit=made, expect_tree=ctx.repo.git("rev-parse", f"{made}^{{tree}}").strip())
    return step


def anchored(doc, span, start, others: list) -> list:
    """The session's other repos (`start.others`), each at the commit the session's own reads of it fit: the first
    of its anchors over all the span's calls, where the guess (its default branch when the session started) was not
    it, as when the developer's copy was behind. Decided before the session snapshot is made, so the snapshot, the
    reference and every run start each repo there alike."""
    if not others:
        return list(others)
    ctx = Context(source=doc.source, cwd=start.cwd, repo=start.mirror)
    steps = [step_of(c, ctx) for c in span.before + span.task if not c.parent]
    roots = [start.path, *(o.path for o in others)]
    started = unix(doc.doc.get("startedAt")) or span.start
    out = []
    for o in others:
        found = anchors(o.mirror, probes(steps, o.path, roots), o.commit, started)
        if found and found[0][1] != o.commit:
            how = f"where the session's reads of it fit (not {o.how})"
            o = dataclasses.replace(o, commit=found[0][1], how=how)
        out.append(o)
    return out


def _remote_git_in(step: dict, call: Call, others: list, home: str | None, cwd: str) -> str | None:
    """The other repo (`owner/name`) a fetch, pull or push step works in: where its git runs (`rules.folders`),
    from the call's working directory, else the session's; None for any other step, or one in the start's repo (its
    checkout or a worktree of it, `Checkout.worktree`). A git whose folder the line doesn't say (`git -C $w`) names
    no other repo."""
    others = [o for o in others if not o.worktree]
    if not others or step.get("kind") != "shell":
        return None
    if not (step.get("fetch") or step.get("fast_forward") or OFFLINE_PUSH in (step.get("command") or "")):
        return None
    remote = {"git fetch", "git pull", "git push"}
    for d in (d for what, d in rules.folders(command_of(call), _workdir(call) or cwd, home) if what in remote and d):
        for o in others:
            if d == o.path.rstrip("/") or d.startswith(o.path.rstrip("/") + "/"):
                return o.repo
    return None


def committed(cmd: str, result: str, repo: Mirror | None) -> str | None:
    """The commit a line's one `git commit` made, as its output shows it: the commit's own `[branch sha]` line, or the
    first line of a `git log` of HEAD after it (`git commit -q … && git log --oneline -1`), in the same repo, with
    nothing after the commit that moves HEAD, and no git command before the log that prints commits. In full, and
    only one the mirror holds (it was pushed)."""
    if repo is None or not result:
        return None
    parts = _parts(cmd)
    gits = [(k, g, op) for k, (p, op) in enumerate(parts) if (g := _git_of(p))]
    commits = [k for k, g, _ in gits if g[0] == "commit"]
    if len(commits) != 1 or any(g[0] in _MOVES_HEAD for k, g, _ in gits if k > commits[0]):
        return None
    at = commits[0]
    sha = next((s for _, s in _COMMIT_LINE.findall(result)), None)
    if sha is None:
        first = next(
            ((k, g, op) for k, g, op in gits if g[0] in _PRINTS_COMMITS and (g[0] != "branch" or _verbose(g[1]))),
            None,
        )
        if first is None or first[0] < at or first[1][0] != "log":
            return None
        k, (_, args, away), op = first
        if away or (op == "|" and not _is_head(parts, k + 1)) or _git_dir(parts[k][0]) != _git_dir(parts[at][0]):
            return None
        if any(rules.words(p)[:1] in (["cd"], ["pushd"], ["popd"]) for p, _ in parts[at + 1 : k]):
            return None
        revs = [x for i, x in enumerate(args) if not x.startswith("-") and not (i and args[i - 1] == "-n")]
        if revs not in ([], ["HEAD"]) or not all(_LOG_KEEPS_TIP.match(x) for x in args if x.startswith("-")):
            return None
        line = _LOG_LINE.search(result)
        sha = line.group(1) if line else None
    return repo.full_sha(sha) if sha else None


def _git_dir(part: str) -> str | None:
    """The folder a git command names with `-C`, or None."""
    w = rules.words(part)
    while w and re.match(r"^[A-Za-z_]\w*=", w[0]):
        w = w[1:]
    for i in range(1, len(w) - 1):
        if not w[i].startswith("-"):
            break
        if w[i] == "-C":
            return w[i + 1]
    return None


def _fetch_tips(steps: list[dict], mirror: Mirror | None, task_start: float | None, clamp: bool = True) -> set[str]:
    """Each offline fetch's `fetch_tips`: origin's branches where they stood when it ran, and with `clamp` never
    past the task's start, since the candidate starts from the snapshot and must not find its own future there (a
    session's reference has no such future: its fetches take what each found). The commits, for `needs`."""
    from .image import tips_at  # image reads plans' neighbours (start), not plans

    seen: dict[int, dict[str, str]] = {}
    for st in steps:
        if not st.get("fetch"):
            continue
        at = unix_of(st.get("time")) if st.get("time") else None
        if clamp or at is None:
            at = min(t for t in (at, task_start) if t is not None) if at is not None else task_start
        if mirror is None or at is None:
            st["fetch_tips"] = {}
            continue
        if int(at) not in seen:
            seen[int(at)] = tips_at(mirror, at)
        st["fetch_tips"] = seen[int(at)]
    return {sha for tips in seen.values() for sha in tips.values()}


# --- branches the session's own output showed ---------------------------------------

ORIGIN = "refs/remotes/origin/"
_HEAD_NOW = re.compile(r"^HEAD is now at ([0-9a-f]{7,40})\b", re.M)
_CHECKING_OUT = re.compile(r"^Preparing worktree \(checking out '([^']+)'\)", re.M)
_TRACKING = re.compile(r"^branch '[^']+' set up to track '(?:remotes/)?origin/([^']+)'", re.M)
_SHA_LINE = re.compile(r"^[0-9a-f]{40}$", re.M)
_LOG_LINE = re.compile(r"^(?:commit )?([0-9a-f]{7,40})(?=\s|$)", re.M)
_BRANCH_V = re.compile(r"^[*+ ] (\S+) +([0-9a-f]{7,40}) ", re.M)
_WORKTREE_LIST = re.compile(r"^/.*?\s([0-9a-f]{7,40}) \[([^\]]+)\]$", re.M)
# git commands whose output starts lines with a commit, or moves HEAD saying "HEAD is now at": before a log on the
# line, or beside a worktree add, they make it unclear whose line is whose.
_PRINTS_COMMITS = {
    "log", "show", "rev-list", "rev-parse", "reflog", "merge-base", "cherry", "shortlog", "whatchanged", "describe",
    "branch", "stash", "for-each-ref", "show-ref", "ls-tree", "ls-remote", "cat-file", "blame", "name-rev",
}  # fmt: skip
_MOVES_HEAD = {"reset", "checkout", "switch", "stash", "rebase", "pull", "merge", "cherry-pick", "revert", "am"}
# `git log` options under which its first line is still the tip of the one rev it names.
_LOG_KEEPS_TIP = re.compile(
    r"^(--oneline|-\d+|-n\d*|--max-count=\d+|--no-decorate|--decorate(=\w+)?|--first-parent|--abbrev-commit"
    r"|--abbrev=\d+|--no-color|--color(=\w+)?|--(format|pretty)=(t?format:)?%[Hh]\S*)$"
)
_REDIRECT = re.compile(r"^(\d*|&)(>>?|<)(.*)$")


def _parts(cmd: str) -> list[tuple[str, str | None]]:
    """The line's top-level simple commands, each with the operator after it (`|`, `&&`, …; None for the last)."""
    out, at = [], 0
    for pos, op in _operators(cmd):
        out.append((cmd[at:pos].strip(), op))
        at = pos + len(op)
    out.append((cmd[at:].strip(), None))
    return [(p, op) for p, op in out if p]


def _git_of(part: str) -> tuple[str, list[str], bool] | None:
    """(subcommand, its arguments with redirections taken out, whether its standard output went to a file) of a
    `git …` command; None for any other."""
    w = rules.words(part)
    while w and re.match(r"^[A-Za-z_]\w*=", w[0]):
        w = w[1:]
    if not w or w[0] != "git":
        return None
    i = 1
    while i < len(w) and w[i].startswith("-"):
        i += 2 if w[i] in ("-C", "-c") else 1
    if i >= len(w):
        return None
    args, away, skip = [], False, False
    for x in w[i + 1 :]:
        if skip:
            skip = False
            away = away or not x.startswith("&")
            continue
        if m := _REDIRECT.match(x):
            fd, target = m.group(1), m.group(3)
            if not target:
                skip = fd in ("", "1", "&") and m.group(2) != "<"
            elif fd in ("", "1", "&") and m.group(2) != "<" and not target.startswith("&"):
                away = True
            continue
        args.append(x)
    return w[i], args, away


def _rev_ref(name: str, repo: Mirror) -> str | None:
    """The branch ref a rev a command names is: `origin/x` origin's, a plain name a local branch (unless it is a
    tag); None for anything else (HEAD, a commit, `x~1`, a range)."""
    if not name or name == "HEAD" or re.fullmatch(r"[0-9a-f]{7,40}", name) or re.search(r"[~^:@{}\s*?]|\.\.", name):
        return None
    if name.startswith(("refs/heads/", ORIGIN)):
        return name
    if name.startswith(("origin/", "remotes/origin/")):
        return ORIGIN + name.split("origin/", 1)[1]
    if name.startswith(("-", "refs/")) or repo.full_sha(f"refs/tags/{name}"):
        return None
    return f"refs/heads/{name}"


def shown_refs(cmd: str, result: str, repo: Mirror | None) -> dict[str, str]:
    """{ref: commit} for the branches a recorded command's own output shows where they stood: what `git worktree
    add` checked out ("HEAD is now at …"), a `git rev-parse` of names, a `git log`'s first line, `git branch -v`,
    `git worktree list`. Only where the output says whose commit it is, and only commits the mirror holds."""
    if repo is None or not result or "git" not in cmd:
        return {}
    parts = _parts(cmd)
    gits = [(*g, op, k) for k, (p, op) in enumerate(parts) if (g := _git_of(p))]  # (sub, args, away, op, part)
    found: dict[str, str] = {}

    adds = [args for sub, args, *_ in gits if sub == "worktree" and args[:1] == ["add"]]
    heads = _HEAD_NOW.findall(result)
    others = [sub for sub, *_ in gits if sub in _MOVES_HEAD]
    if len(adds) == 1 and len(heads) == 1 and not others and not {"-q", "--quiet"} & set(adds[0]):
        if tracked := _TRACKING.search(result):
            found[ORIGIN + tracked.group(1)] = heads[0]
        else:
            named, positional, args = None, [], adds[0][1:]
            while args:
                x, args = args[0], args[1:]
                if x in ("-b", "-B", "--reason", "--orphan"):
                    args = args[1:]
                elif not x.startswith("-"):
                    positional.append(x)
            if checked := _CHECKING_OUT.search(result):
                named = f"refs/heads/{checked.group(1)}"
            elif len(positional) == 2:
                named = _rev_ref(positional[1], repo)
            if named:
                found[named] = heads[0]

    parses = [args for sub, args, away, op, _ in gits if sub == "rev-parse" and not away and op != "|"]
    if len(parses) == 1 and [s for s, *_ in gits].count("rev-parse") == 1:
        names = [a for a in parses[0] if a not in ("--verify", "-q", "--quiet")]
        refs = [_rev_ref(n, repo) for n in names]
        shas = _SHA_LINE.findall(result)
        if names and all(refs) and not any(a.startswith("-") for a in names) and len(shas) == len(names):
            found.update(zip(refs, shas))

    first = next((g for g in gits if g[0] in _PRINTS_COMMITS and (g[0] != "branch" or _verbose(g[1]))), None)
    if first and first[0] == "log" and not first[2] and (first[3] != "|" or _is_head(parts, first[4] + 1)):
        args, revs, ok = first[1], [], True
        for i, x in enumerate(args):
            if x.startswith("-"):
                ok = ok and bool(_LOG_KEEPS_TIP.match(x))  # not a filter, a range's option, nor `--` paths
            elif i and args[i - 1] == "-n":
                continue
            else:
                revs.append(x)
        line = _LOG_LINE.search(result)
        if ok and len(revs) == 1 and (ref := _rev_ref(revs[0], repo)) and line:
            found.setdefault(ref, line.group(1))

    for sub, args, *_ in gits:
        if sub == "branch" and _verbose(args):
            remotes = any(re.fullmatch(r"-[a-z]*r[a-z]*|--remotes", a) for a in args)
            for name, sha in _BRANCH_V.findall(result):
                if name.startswith("remotes/origin/") or (remotes and name.startswith("origin/")):
                    found[ORIGIN + name.split("origin/", 1)[1]] = sha
                elif not name.startswith(("remotes/", "(")):
                    found[f"refs/heads/{name}"] = sha
        if sub == "worktree" and args[:1] == ["list"] and "--porcelain" not in args:
            for sha, branch in _WORKTREE_LIST.findall(result):
                found[f"refs/heads/{branch}"] = sha

    full = {ref: repo.full_sha(sha) for ref, sha in found.items()}
    return {ref: sha for ref, sha in full.items() if sha}


def _verbose(args: list[str]) -> bool:
    """`git branch -v` (`-av`, `-vv`, `--verbose`): the listing names each branch's commit."""
    return any(re.fullmatch(r"-[a-z]*v[a-z]*|--verbose", a) for a in args)


def _is_head(parts: list[tuple[str, str | None]], k: int) -> bool:
    """Whether part `k` is `head`, which keeps the first lines of what is piped into it."""
    return k < len(parts) and rules.words(parts[k][0])[:1] == ["head"]


def _branch_refs(before: list[dict], task: list[dict], repo: Mirror | None, task_start: float | None) -> set[str]:
    """What the session's output showed of branches the sandbox may lack (`shows`): one GitHub deleted before the
    mirror kept it (`mirror.SEEN`), or a local one the developer had. An origin/<branch> shown after an offline
    fetch moves with that fetch (`fetch_tips`, where the mirror's history has nothing for it); every one goes on
    each later command that names it (`refs`), which the driver makes where the sandbox lacks it. Never a commit
    dated after the task began (`task_start`; None, a session's reference, takes any); and what the task's own output showed moves no fetch from before the task. The
    commits, for `needs`."""
    if repo is None:
        return set()
    known: dict[str, str] = {}
    fetch, used, dated = None, set(), {}

    def early(sha: str) -> bool:
        if sha not in dated:
            t = repo.git("show", "-s", "--format=%ct", sha).strip()
            dated[sha] = t.isdigit() and (task_start is None or int(t) <= task_start)
        return dated[sha]

    for i, st in enumerate(before + task):
        if st.get("fetch"):
            fetch = (i, st)
        for ref, sha in (st.get("shows") or {}).items():
            if not early(sha):
                continue
            known[ref] = sha
            name = ref.removeprefix(ORIGIN)
            if ref.startswith(ORIGIN) and fetch and (fetch[0] >= len(before) or i < len(before)):
                if name not in fetch[1].get("fetch_tips", {}):
                    fetch[1]["fetch_tips"] = {**fetch[1].get("fetch_tips", {}), name: sha}
                    used.add(sha)
        if st["kind"] == "shell" and known:
            named = {ref: sha for ref, sha in known.items() if _names(st["command"], ref)}
            if named:
                st["refs"] = named
                used |= set(named.values())
    return used


def _names(command: str, ref: str) -> bool:
    """Whether a git command on the line names the branch `ref` is (`x` for refs/heads/x and refs/remotes/origin/x):
    `git worktree add .claude/worktrees/x x`, `origin/x`, `main..x`. Only git reads a branch; `cd <worktree>` doesn't."""
    name = re.escape(ref.removeprefix(ORIGIN).removeprefix("refs/heads/"))
    return any(_git_of(part) and re.search(rf"(?<![\w-]){name}(?![\w-])", part) for part, _ in _parts(command))


def cap_timeouts(steps: list[dict]) -> None:
    """A shell step's timeout from how long it took when recorded: at most 3x
    (plus 30s, at least 60s) the time to its agent's next later call. A command
    that waits on the network the sandbox lacks gives up in a minute. Not a
    Codex command that returned while running and was polled to its end
    (`polled`): its next call is the poll."""
    times: dict[str | None, list[int]] = {}
    for st in steps:
        if (t := unix_of(st.get("time"))) is not None:
            times.setdefault(st.get("agent"), []).append(t)
    for st in steps:
        t = unix_of(st.get("time"))
        later = [x for x in times.get(st.get("agent"), []) if t is not None and x > t]
        if st.get("kind") in ("shell", "program") and later and not st.get("polled"):
            st["timeout"] = min(st["timeout"], max(60, 3 * (min(later) - t) + 30))


# --- where the tree stood ---------------------------------------------------------


def probes(steps: list[dict], root: str, roots: list[str]) -> list[dict]:
    """{step, rel, start, lines, content, time} for each read in checkout
    `root` (the deepest holding the path) of a file the session hasn't
    written before it, and no command before it named."""
    deeper = [x for x in roots if x != root and x.startswith(root.rstrip("/") + "/")]
    written, out, shell = set(), [], []
    for i, st in enumerate(steps):
        if st["kind"] == "shell":
            shell.append(st["command"])
        path = st.get("path") or ""
        if not path.startswith(root.rstrip("/") + "/") or any(path.startswith(d.rstrip("/") + "/") for d in deeper):
            continue
        rel = path[len(root.rstrip("/")) + 1 :]
        if rel not in written and not st.get("redacted") and not any(os.path.basename(rel) in cmd for cmd in shell):
            if st["kind"] == "read" and st.get("lines"):
                out.append(
                    {
                        "step": i,
                        "rel": rel,
                        "start": st["start"],
                        "lines": st["lines"],
                        "content": st["content"],
                        "time": unix_of(st.get("time")),
                    }
                )
        if st["kind"] in ("edit", "write"):
            written.add(rel)
    return out


def fits(text: str | None, probe: dict) -> bool:
    if text is None:
        return False
    at = probe["start"] - 1
    return "\n".join(text.split("\n")[at : at + probe["lines"]]).rstrip("\n") == probe["content"].rstrip("\n")


def _states(repo, extra: list[str], since: int, until: int, rels: list[str]) -> dict[str, tuple[int, dict]]:
    """{commit: (author time, {rel: blob or None})} for the repo's commits in
    [since, until] on any branch (and `extra`), from one `cat-file
    --batch-check`. Trees only: a partial clone has them all."""
    out: dict[str, tuple[int, dict]] = {}
    for d in repo.dirs:
        log = repo.git(
            "log", "--all", "--format=%H %at", f"--since={since}", f"--until={until}", "-n", str(MAX_COMMITS), cwd=d
        )
        commits = [(line.split()[0], int(line.split()[1])) for line in log.splitlines() if len(line.split()) == 2]
        for sha in extra:
            t = repo.git("show", "-s", "--format=%at", sha, cwd=d).strip()
            if t.isdigit():
                commits.append((sha, int(t)))
        commits = [(c, t) for c, t in dict(commits).items() if c not in out]
        if not commits:
            continue
        query = "".join(f"{c}:{rel}\n" for c, _ in commits for rel in rels)
        res = subprocess.run(
            ["git", "-C", str(d), "cat-file", "--batch-check=%(objectname) %(objecttype)"],
            input=query,
            capture_output=True,
            text=True,
            env=repo.env() if hasattr(repo, "env") else None,
        ).stdout.splitlines()
        k = 0
        for c, t in commits:
            blobs = {}
            for rel in rels:
                line = res[k] if k < len(res) else ""
                k += 1
                blobs[rel] = line.split()[0] if line.endswith(" blob") else None
            out[c] = (t, blobs)
    return out


def anchors(repo, probes_: list[dict], c0: str | None, started: float | None) -> list[tuple[int, str]]:
    """[(step, commit)]: the commit the checkout stood on from that step on.
    The first is where the session started; a later one, where the tree moved.
    Of the commits that fit the most reads in a row from a point, `c0` (the
    start the evidence gave) wins a tie, then the newest written by then. A
    read no commit fits (a file a command rewrote) is passed over."""
    if not probes_ or not repo or not started:
        return []
    started = int(started)
    rels = sorted({p["rel"] for p in probes_})
    until = max([p["time"] or started for p in probes_] + [started]) + SKEW
    states = _states(repo, [c0] if c0 else [], started - ANCHOR_DAYS * 86400, until, rels)
    if not states:
        return []
    blobs: dict[str, str | None] = {}

    def text(blob):
        if blob not in blobs:
            blobs[blob] = next((repo.git("cat-file", "-p", blob, cwd=d) or None for d in repo.dirs), None)
        return blobs[blob]

    fit = []
    for pr in probes_:
        good = {b for b in {st[1].get(pr["rel"]) for st in states.values()} if b and fits(text(b), pr)}
        fit.append({c for c, st in states.items() if st[1].get(pr["rel"]) in good})

    def run(c, pos):
        n = 0
        for j in range(pos, len(probes_)):
            if not fit[j]:
                continue
            if c not in fit[j]:
                break
            n += 1
        return n

    out, cur, pos = [], None, 0
    while pos < len(probes_):
        if not fit[pos] or (cur and cur in fit[pos]):
            pos += 1
            continue
        at = probes_[pos]["time"] or started
        allowed = [c for c in fit[pos] if states[c][0] <= at + SKEW]
        if not allowed:  # only commits written later fit: the developer's own work, not yet committed
            pos += 1
            continue
        best = max(allowed, key=lambda c: (run(c, pos), c == c0 and cur is None, states[c][0]))
        out.append((probes_[pos]["step"], best))
        cur = best
        pos += 1
    return out


def _unread(call: Call) -> str | None:
    """Why the replay can't take a Codex call: a program the rebuild left
    whole, or a call in one that may write and that it can't read."""
    if not call.parent:
        return "a Codex exec program the rebuild left whole" if call.name == "exec" else None
    # A skill is an `exec_command` reading its SKILL.md, named for the skill: it runs as that command.
    if call.action == "skill" or call.name.startswith("mcp__") or call.name in _CODEX_NO_FILES:
        return None
    if call.action in _NO_WRITES:
        return None
    if call.name not in _CODEX_TOOLS:
        return f"a call to {call.name} in a Codex exec program, which the replay doesn't know"
    if isinstance(call.input, dict) and "_raw" in call.input:
        return f"a {call.name} in a Codex exec program that computes its input or may run more than once"
    if _typed(call):
        return _TYPED_WHY
    return None


_TYPED_WHY = "a write_stdin that sends input to a running command, which the replay doesn't"
# A write_stdin's `chars` as a program writes them, and the values that type nothing: empty, or a Ctrl-C.
_STDIN_CHARS = re.compile(r"""\bchars\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`$]*`|[^,}\s]+)""")
_TYPES_NOTHING = {'""', "''", "``"} | {q + c + q for q in "\"'`" for c in ("\\u0003", "\\x03", "\x03")}


def _types_input(arg: str) -> bool:
    """A write_stdin's argument, as a program wrote it, types into a running command: `chars` neither empty nor a
    Ctrl-C, one the program computes, or an argument that is a name (the whole object computed). No `chars` in an
    object written out is a poll."""
    if m := _STDIN_CHARS.search(arg):
        return m.group(1) not in _TYPES_NOTHING
    return not arg.strip().startswith("{")


def _call_args(source: str, tool: str) -> list[str]:
    """The argument of each `tools.<tool>(…)` in a program, as written (to its closing parenthesis, outside quotes)."""
    out = []
    for m in re.finditer(rf"\btools\.{re.escape(tool)}\(", source):
        depth, quote, i = 1, None, m.end()
        while i < len(source) and depth:
            ch = source[i]
            if quote:
                if ch == "\\":
                    i += 1
                elif ch == quote:
                    quote = None
            elif ch in "\"'`":
                quote = ch
            elif ch in "([{":
                depth += 1
            elif ch in ")]}":
                depth -= 1
            i += 1
        out.append(source[m.end() : i - 1])
    return out


def _types_in_program(call: Call) -> bool:
    """A call of a program the driver runs whole types into a running command, which the driver can't (it ends each
    command when it returns): refused as it is call by call. A program left whole, by its source; a call in one, by
    its input, or as written when the program computes it."""
    if not call.parent:
        source = call.input if isinstance(call.input, str) else ""
        return any(_types_input(a) for a in _call_args(source, "write_stdin"))
    if call.name != "write_stdin":
        return False
    if isinstance(call.input, dict) and "_raw" in call.input:
        return _types_input(str(call.input["_raw"]))
    return _typed(call)


def _runnable(doc, calls: list[Call]) -> set[str]:
    """The Codex `exec` programs (their call ids) the driver runs whole, in node, rather than call by call: one
    the rebuild left whole, and one with a call it could only keep as written (an input the program computes, a
    call in a loop or a branch), when its program is in the session."""
    whole = {c.id for c in calls if not c.parent and c.name == "exec" and isinstance(c.input, str)}
    kept = {c.parent for c in calls if c.parent and isinstance(c.input, dict) and "_raw" in c.input}
    return whole | {p for p in kept if p in doc.programs}


def _program(doc, key: str, ctx: Context) -> dict:
    """A program `_runnable` named, as the driver's `program` step: its source, and its recorded calls in order,
    which the driver checks each call at that place against."""
    whole = next((c for c in doc.calls if c.id == key and not c.parent), None)
    step = {
        "kind": "program",
        "tool": "exec",
        "source": whole.input if whole else doc.programs[key],
        "calls": [
            {"tool": c.name, "exit_code": c.exit_code, "error": c.is_error} for c in doc.calls if c.parent == key
        ],
        "error": bool(whole and whole.is_error),
        "timeout": 600,
        "cwd": ctx.cwd,  # Codex runs each command in its workdir, else here, and keeps no `cd`
        "cwd_after": ctx.cwd,
    }
    out = rules.redact(step)
    if out != step:
        out["redacted"] = True
    return out


_INTERRUPT = "\u0003"  # Ctrl-C


def _typed(call: Call) -> bool:
    """A `write_stdin` that types into a running command: more than a poll (no chars) or a Ctrl-C, which the
    driver's own end of each command does for it."""
    chars = call.input.get("chars") if call.name == "write_stdin" and isinstance(call.input, dict) else None
    return bool(chars) and chars != _INTERRUPT


_ISOLATED_WHY = "a subagent in a worktree of its own, which the wire doesn't place"


def build_plan(
    doc, span, start, checks: bool = False, skip: bool = False, reference: bool = False, others: list = ()
) -> dict:
    """The driver's plans for a task (`session.Span`) from where its session
    started (`start.Checkout`): the checkout, the steps before the task and
    the task's own, and the commits the sandbox needs beyond the session
    snapshot's history (`needs`). `{"drop": why}` when it can't be replayed.

    With `skip` (a whole session: a study's prep) nothing is dropped. A call
    the replay can't take is left out and listed in `skipped` as `{turn,
    agent, tool, why}` (a program run whole is one entry), and the rest
    replays. The calls of a subagent in a worktree of its own are left out too,
    since its edits never touched the session's checkout.

    With `reference` (a session's reference: its own calls, replayed, not a
    candidate's start) origin is where it stood at each call: a fetch, a
    pull's fast-forward and a branch its output showed are never clamped to
    the task's start, and their commits are in `needs`.

    `others` are the session's other repos (`start.others`, AL-223, then
    `anchored`), each a checkout of its own, reset to its commit. What fetches, pulls
    and pushes take is the start's mirror's, so one that runs in another
    repo (by its `-C`, the line's `cd`s, its working directory) is left out
    (`skipped`)."""
    if span.isolated:
        return {"drop": _ISOLATED_WHY}
    # Subagents in worktrees of their own: their edits never touched the session's checkout.
    isolated = {
        s.get("agentId")
        for s in doc.subagents
        for c in doc.calls
        if c.id == s.get("toolUseId") and isinstance(c.input, dict) and c.input.get("isolation") == "worktree"
    }
    # What `skip` leaves out: a call's id, or a program's run whole, and why.
    left_out = {c.id: _ISOLATED_WHY for c in span.task if c.agent in isolated} if skip else {}
    run: set[str] = set()
    if doc.source == "codex":
        calls = [c for c in span.before if c.agent not in isolated] + [c for c in span.task if c.id not in left_out]
        run = _runnable(doc, calls)
        for c in calls:
            if (c.parent or c.id) in run:  # run whole, in node: only what the driver can't do there refuses it
                if _types_in_program(c):
                    if not skip:
                        return {"drop": _TYPED_WHY}
                    left_out.setdefault(c.parent or c.id, _TYPED_WHY)
            elif why := _unread(c):
                if not skip:
                    return {"drop": why}
                left_out[c.id] = why
    gone = lambda c: c.id if c.id in left_out else c.parent if c.parent in left_out else None  # noqa: E731
    ctx = Context(source=doc.source, cwd=start.cwd, repo=start.mirror)
    openings = sorted(
        t
        for e in doc.events
        if e.get("kind") == "user"
        and not e.get("agentId")
        and e.get("requestId")
        and (t := unix(e.get("ts"))) is not None
    )
    turn = lambda ts: sum(1 for t in openings if ts is not None and t <= ts)

    taken: set[str] = set()
    elsewhere: list[dict] = []  # fetches, pulls and pushes in another repo: left out

    def steps(calls, first):
        out = []
        for i, c in enumerate(calls):
            program = (c.parent or c.id) if (c.parent or c.id) in run else None
            if program in taken:
                continue  # the program's step stands for all its calls
            if program:
                taken.add(program)
            body = _program(doc, program, ctx) if program else step_of(c, ctx, checks)
            if not program and (repo := _remote_git_in(body, c, others, start.home, ctx.cwd)):
                body = {"kind": "skip", "why": f"a fetch, pull or push in {repo}, another repo"}
                elsewhere.append({"turn": turn(c.ts), "agent": c.agent or "main", "tool": c.name, "why": body["why"]})
            if not program and c.action == "shell" and (shows := shown_refs(command_of(c), c.result, ctx.repo)):
                body["shows"] = shows  # whatever became of the step: what its output says is evidence still
            # the document's call it replays, which the control plane keys a block by (`block_tool`): a program's,
            # the exec it runs whole
            call = {"n": first + i, "turn": turn(c.ts), "agent": c.agent or "main", "tool": c.name, "time": when(c.ts)}
            out.append(call | {"call": program or c.id} | body)
        return out

    skipped, listed = [], set()
    for c in span.before + span.task:
        if (key := gone(c)) and key not in listed:
            listed.add(key)
            tool = c.name if key == c.id else "exec"  # the program, for its calls
            skipped.append({"turn": turn(c.ts), "agent": c.agent or "main", "tool": tool, "why": left_out[key]})
    before = steps([c for c in span.before if c.agent not in isolated and not gone(c)], 0)
    task = steps([c for c in span.task if not gone(c)], len(before))
    cap_timeouts(before)
    cap_timeouts(task)
    skipped += elsewhere

    entry = {"path": start.path, "repo": start.repo, "remove": False, "reset_to": start.commit, "empty": False}
    started = unix(doc.doc.get("startedAt")) or span.start
    found = anchors(start.mirror, probes(before, start.path, [start.path]), start.commit, started)
    if found:
        entry["anchors"] = [{"step": st, "commit": sha} for st, sha in found]
        if found[0][1] != start.commit:
            entry["assumed"], entry["reset_to"] = start.commit, found[0][1]
    for st, sha in sorted(found[1:], reverse=True):  # a move goes in just before the read that shows it
        before.insert(
            st,
            {
                "n": f"move-{st}",
                "turn": before[st]["turn"],
                "agent": "snapshot",
                "tool": "move",
                "kind": "move",
                "checkout": start.path,
                "to": sha,
            },
        )
    needs = {entry["reset_to"], *(sha for _, sha in found)}
    for st in before:  # a commit the session made before the task keeps its recorded hash; never the task's own
        if st.get("expect_commit"):
            st["adopt"] = True
            needs.add(st["expect_commit"])
    # Where nothing after the task's start may come in (a candidate's start), the task's own pulls bring nothing.
    clamp = None if reference else span.start
    for st in before + (task if reference else []):
        if st.get("fast_forward") and start.mirror and (full := start.mirror.full_sha(st["fast_forward"])):
            needs.add(full)
    needs |= _fetch_tips(before + task, start.mirror, span.start, clamp=not reference)
    needs |= _branch_refs(before, task, start.mirror, clamp)
    entries = [entry]
    entries += [{"path": o.path, "repo": o.repo, "remove": False, "reset_to": o.commit, "empty": False} for o in others]
    return {
        "checkouts": entries,
        "before": before,
        "task": task,
        "cwd": start.cwd,
        "home": start.cwd,
        "task_checkout": start.path,
        "base": start.commit,
        "repo": start.repo,
        "started": int(span.start) if span.start else None,
        "faketime": True,
        "redact": rules.SECRET_TEXT.pattern,
        "user_home": start.home,
        "needs": sorted(needs),
        "skipped": skipped,
        **({"zsh_options": options} if (options := rules.ZSH_OPTIONS.get(doc.source)) else {}),
    }
