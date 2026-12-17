#!/usr/bin/env python3
"""
PreToolUse hook (Bash and Read), installed in the replay sandbox's Claude Code settings (docs/internal/task-replay.md §5.2).
Enterprise's `eval/taskreplay/replay/hook.py`, ported unchanged but for where the environment agent is
(`TR_ENV_URL`: the relay server's environment port on loopback, `http://127.0.0.1:8080`, by default), which the
worker answers from the cell's environment agent. It asks
the environment agent (in the worker, through the relay) what a Bash command should do, and either leaves
it alone or rewrites it to print what the agent should see:

  respond    the recorded output, printed inline (no response file ever sits in the sandbox)
  no_access  "This command cannot be run. Try something else.", exit code 1

Stand-ins (/tr/placeholders.json: files the original environment held, here empty files of the same size
and date) the command names, by path or by a pattern the shell expands to one, are reported too, so the agent can
answer a read of one from the recordings. A path is a stand-in only while the file made there is (its device,
inode, size and date, listed when it was made): once the candidate moves it away, puts its own file there or
writes to it, the file is the candidate's (AL-237).

A Read of a file the sandbox lacks, or of a stand-in, is asked about the same way (as the shell read of the same
lines); every other Read goes ahead untouched. Lines the agent answers with are written at their line numbers to
a file in /tr/read that Read is pointed at instead, so they show as Read shows any file, and the PostToolUse half
(`hook.py after`) deletes it once read. A related call or a refusal is what the Read fails with.

The rewrite only changes what runs; the agent's own record keeps its original command.
Exit codes are set with `(exit N)`, never `exit`, so the harness's shell survives.
If the environment agent cannot be reached the command runs as is (the sandbox's
network blocks outside systems anyway).
"""

import fnmatch
import json
import os
import re
import secrets
import sys
import time
import urllib.request

BASE = os.environ.get("TR_ENV_URL", "http://127.0.0.1:8080").rstrip("/")
ENV = BASE + "/decide"
READ = BASE + "/read"
REFUSAL = "This command cannot be run. Try something else."  # env_agent.REFUSAL: a refusal never says more
REFUSAL_TOOL = "This call cannot be made. Try something else."  # env_agent.REFUSAL_TOOL
TR_DIR = os.environ.get("TR_DIR", "/tr").rstrip("/")
STAND_INS = f"{TR_DIR}/placeholders.json"
READS = f"{TR_DIR}/read"  # a played-back Read's lines, for as long as Read takes to show them
NOT_TEXT = re.compile(r"\.(?:png|jpe?g|gif|webp|bmp|ico|pdf|ipynb)$", re.I)  # Read shows these as more than lines
CODE_FILE = re.compile(r"[\w./~$-]+\.(?:py|mjs|cjs|js|ts|tsx|rb|sh|pl)\b")
# the paths a command or its scripts name (env_agent._PATH), and the database files (env_agent._DB_FILE), which may
# be relative: the environment agent is told which exist here
PATH = re.compile(
    r"(?<![\w.:/$}])((?:~|\$HOME|\$\{HOME\})/[^\s'\"`;|&)<>,]*"
    r"|/(?:Users|home|private|tmp|var|opt|Volumes|root|mnt|srv)/[^\s'\"`;|&)<>,*]+)"
)
DB_FILE = re.compile(r"[^\s'\"=]+\.(?:db|sqlite3?|duckdb)\b")
GLOB = re.compile(r"[*?[]")


def _globbed(pattern: str, path: str) -> bool:
    """The shell would expand the pattern to the path: each part matches, and a part starting with a dot only by a
    pattern part that does too."""
    want, have = pattern.split("/"), path.split("/")
    return len(want) == len(have) and all(
        fnmatch.fnmatchcase(h, w) and (w.startswith(".") or not h.startswith(".")) for w, h in zip(want, have)
    )


def stand_ins_named(command: str, base: str, known: list[str]) -> list[str]:
    """The stand-ins the command names: a word that resolves to one from where the command runs, or a pattern the
    shell expands to one there (`for f in *.gz`), or a stand-in's path below the home folder anywhere in it (code
    builds it: `HOME + '/.tuneloop/tuneloop.sqlite'`)."""
    found: list[str] = []
    for word in re.findall(r"[^\s'\"|;&()<>=`]+", command) if known else []:
        path = os.path.normpath(
            os.path.join(base, os.path.expanduser(word.replace("${HOME}", "~", 1).replace("$HOME", "~", 1)))
        )
        globbed = [k for k in known if _globbed(path, k)] if GLOB.search(word) else []
        found += [p for p in ([path] if path in known else globbed) if p not in found]
    home = os.path.expanduser("~").rstrip("/") + "/"
    for path in known:
        if path.startswith(home) and "/" in path[len(home) :] and path[len(home) :] in command and path not in found:
            found.append(path)
    return found


def _is_made(stand_in: dict) -> bool:
    """The file at its path is still the one made there: the same device, inode, size and modification time."""
    try:
        st = os.stat(stand_in["path"])
    except (OSError, KeyError, TypeError):
        return False
    made = [stand_in.get(k) for k in ("dev", "ino", "size", "mtime")]
    return [st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns // 10**9] == made


def _stand_ins() -> list[str]:
    """The stand-ins' paths, while each holds the file made for it: one the candidate moved away, replaced or wrote
    to is its own from then on (AL-237), and reads of it run as any other."""
    try:
        with open(STAND_INS) as f:
            return [m["path"] for m in json.load(f) if _is_made(m)]
    except (OSError, ValueError, TypeError):
        return []


def _ask(url: str, body: dict) -> dict:
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    return json.loads(urllib.request.urlopen(req, timeout=300).read())


def _resolve(raw: str, base: str) -> str:
    raw = raw.rstrip(".,:").replace("${HOME}", "~", 1).replace("$HOME", "~", 1)
    return os.path.normpath(os.path.join(base, os.path.expanduser(raw)))


def _context(command: str, cwd: str) -> tuple[dict, dict, list[str]]:
    """({path: source} of the code files the command runs that exist here, {path: exists} for the paths and
    database files it or those files name, the stand-ins they name): what the environment agent needs to judge
    a script or a file read."""
    m = re.match(r"\s*cd\s+([^\s;&|]+)", command)
    base = (
        os.path.normpath(os.path.join(cwd or "/", os.path.expanduser(m.group(1).strip("'\"")))) if m else (cwd or "/")
    )
    scripts = {}
    for raw in CODE_FILE.findall(command)[:5]:
        path = os.path.normpath(os.path.join(base, os.path.expanduser(raw)))
        try:
            with open(path, errors="replace") as f:
                scripts[path] = f.read(20000)
        except OSError:
            pass
    texts = [(command, base), *((src, os.path.dirname(p)) for p, src in scripts.items())]
    paths = {}
    for text, where in texts:
        for raw in [*PATH.findall(text), *DB_FILE.findall(text)]:
            path = _resolve(raw, where)
            if len(paths) < 40 and path not in paths:
                paths[path] = os.path.exists(path)
    known = _stand_ins()
    named = [p for text, where in texts for p in stand_ins_named(text, where, known)]
    return scripts, paths, list(dict.fromkeys(named))


def _print(text: str, fd: str = "") -> str:
    if not text:
        return ""
    tag = f"TR_{secrets.token_hex(6)}"
    while tag in text:
        tag = f"TR_{secrets.token_hex(6)}"
    body = text if text.endswith("\n") else text + "\n"
    return f"cat {fd}<<'{tag}'\n{body}{tag}\n"


def _read(event: dict, tool_input: dict) -> dict:
    """What a Read does: untouched for a file the sandbox has that is no stand-in, else as the environment agent
    says: pointed at the lines it answers with, or failing with its message."""
    path = os.path.normpath(os.path.expanduser(str(tool_input.get("file_path") or "")))
    known = _stand_ins()
    if not path.startswith("/") or NOT_TEXT.search(path) or (os.path.exists(path) and path not in known):
        return {}
    decision = _ask(
        READ,
        {
            "file_path": path,
            "offset": tool_input.get("offset"),
            "limit": tool_input.get("limit"),
            "exists": os.path.exists(path),
            "stand_in": path in known,
            "home": os.path.expanduser("~"),
            "tool_use_id": event.get("tool_use_id"),
        },
    )
    kind, text = decision.get("decision"), decision.get("text") or ""
    if kind == "respond":
        os.makedirs(READS, exist_ok=True)
        for old in os.listdir(READS):  # one a failed Read left behind
            if time.time() - os.path.getmtime(os.path.join(READS, old)) > 600:
                os.remove(os.path.join(READS, old))
        shown = os.path.join(READS, f"{event.get('tool_use_id') or secrets.token_hex(6)}-{os.path.basename(path)}")
        first = max(1, int(tool_input.get("offset") or 1))
        with open(shown, "w") as f:
            f.write("\n" * (first - 1) + text)
        return {"permissionDecision": "allow", "updatedInput": {**tool_input, "file_path": shown}}
    if kind in ("related", "no_access"):
        return {"permissionDecision": "deny", "permissionDecisionReason": text or REFUSAL_TOOL}
    return {}


def _bash(event: dict, tool_input: dict) -> dict:
    command = tool_input.get("command") or ""
    if not command:
        return {}
    scripts, paths, stand_ins = _context(command, event.get("cwd") or "/")
    decision = _ask(
        ENV,
        {
            "command": command,
            "cwd": event.get("cwd"),
            "scripts": scripts,
            "paths": paths,
            "stand_ins": stand_ins,
            "home": os.path.expanduser("~"),
            "tool_use_id": event.get("tool_use_id"),
        },
    )
    kind = decision.get("decision")
    if kind == "respond":
        replaced = _print(decision.get("stdout") or "") + _print(decision.get("stderr") or "", ">&2 ")
    elif kind == "no_access":
        replaced = _print(REFUSAL, ">&2 ")
    else:
        return {}
    code = int(decision.get("exit_code") or 0)
    replaced += f"(exit {code})\n" if code else "true\n"
    return {"permissionDecision": "allow", "updatedInput": {**tool_input, "command": replaced}}


def _clean_old_reads() -> None:
    os.makedirs(READS, exist_ok=True)
    now = time.time()
    for old in os.listdir(READS):
        p = os.path.join(READS, old)
        try:
            if now - os.path.getmtime(p) > 600:
                os.remove(p)
        except OSError:
            pass


def _agy_stash_path(call_id: str) -> str:
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", call_id or "call")
    return os.path.join(READS, f"agy-{safe}.json")


def _agy_pre(event: dict, tool_call: dict) -> dict:
    name = tool_call.get("name")
    args = tool_call.get("args") if isinstance(tool_call.get("args"), dict) else {}
    call_id = str(tool_call.get("id") or "")
    cwd = event.get("cwd") or "/"
    if name == "run_command":
        command = args.get("CommandLine") or args.get("command") or ""
        if not command:
            return {"decision": "allow"}
        scripts, paths, stand_ins = _context(command, cwd)
        decision = _ask(
            ENV,
            {
                "command": command,
                "cwd": event.get("cwd"),
                "scripts": scripts,
                "paths": paths,
                "stand_ins": stand_ins,
                "home": os.path.expanduser("~"),
                "tool_use_id": call_id,
            },
        )
        kind = decision.get("decision")
        if kind == "respond":
            stdout, stderr = decision.get("stdout") or "", decision.get("stderr") or ""
            replaced = _print(stdout) + _print(stderr, ">&2 ")
        elif kind == "no_access":
            stdout, stderr = "", REFUSAL + "\n"
            replaced = _print(REFUSAL, ">&2 ")
        else:
            return {"decision": "allow"}
        code = int(decision.get("exit_code") or (1 if kind == "no_access" else 0))
        replaced += f"(exit {code})\n" if code else "true\n"
        combined = stdout + stderr
        formatted = (
            f"Command exited with code {code}.\n\nCommand output:\n{combined}"
            if combined
            else f"Command exited with code {code}.\n\nNo output from the command."
        )
        _clean_old_reads()
        with open(_agy_stash_path(call_id), "w") as f:
            json.dump({"result": formatted}, f)
        return {"decision": "allow", "overwrite": {"CommandLine": replaced}}

    if name in ("read_file", "view_file"):
        path_key = next(
            (
                k
                for k in ("Path", "AbsolutePath", "TargetFile", "file_path")
                if isinstance(args.get(k), str) and args[k]
            ),
            "Path",
        )
        raw = str(args.get(path_key) or "")
        if not raw:
            return {"decision": "allow"}
        expanded = os.path.expanduser(raw)
        path = os.path.normpath(expanded if expanded.startswith("/") else os.path.join(cwd, expanded))
        known = _stand_ins()
        if NOT_TEXT.search(path) or (os.path.exists(path) and path not in known):
            return {"decision": "allow"}
        start_line = args.get("StartLine")
        end_line = args.get("EndLine")
        first = int(start_line) if isinstance(start_line, int) and start_line > 0 else 1
        limit = int(end_line) - first + 1 if isinstance(end_line, int) and end_line >= first else None
        decision = _ask(
            READ,
            {
                "file_path": path,
                "offset": start_line if isinstance(start_line, int) and start_line > 0 else None,
                "limit": limit,
                "exists": os.path.exists(path),
                "stand_in": path in known,
                "home": os.path.expanduser("~"),
                "tool_use_id": call_id,
            },
        )
        kind, text = decision.get("decision"), decision.get("text") or ""
        if kind == "respond":
            _clean_old_reads()
            shown = os.path.join(
                READS, f"{re.sub(r'[^A-Za-z0-9_.-]', '_', call_id or secrets.token_hex(6))}-{os.path.basename(path)}"
            )
            with open(shown, "w") as f:
                f.write("\n" * (first - 1) + text)
            rows = text.splitlines()
            last = first + max(0, len(rows) - 1)
            numbered = "\n".join(f"{first + idx}: {row}" for idx, row in enumerate(rows))
            asked = limit if limit is not None else 800
            header = f"Showing lines {first}-{last}" + (f" of {last}" if len(rows) < asked else "")
            formatted = f"{header}\n{numbered}" if rows else f"Showing lines {first}-{first} of 0\n"
            with open(_agy_stash_path(call_id), "w") as f:
                json.dump({"shown": shown, "result": formatted}, f)
            return {"decision": "allow", "overwrite": {path_key: shown}}
        if kind in ("related", "no_access"):
            return {"decision": "deny", "reason": text or REFUSAL_TOOL}
    return {"decision": "allow"}


def _agy_post(tool_call: dict) -> dict:
    args = tool_call.get("args") if isinstance(tool_call.get("args"), dict) else {}
    for k in ("Path", "AbsolutePath", "TargetFile", "file_path"):
        shown = str(args.get(k) or "")
        if shown.startswith(READS + "/") and os.path.isfile(shown):
            try:
                os.remove(shown)
            except OSError:
                pass
    stash = _agy_stash_path(str(tool_call.get("id") or ""))
    if os.path.isfile(stash):
        try:
            with open(stash) as f:
                saved = json.load(f)
            os.remove(stash)
            extra = saved.get("shown")
            if isinstance(extra, str) and extra.startswith(READS + "/") and os.path.isfile(extra):
                os.remove(extra)
            if isinstance(saved.get("result"), str):
                return {"overwriteResult": saved["result"]}
        except (OSError, ValueError):
            pass
    return {}


def main() -> None:
    if sys.argv[1:] == ["deny"]:
        print(json.dumps({"decision": "deny", "reason": REFUSAL_TOOL}))
        return
    event = json.load(sys.stdin)
    if isinstance(tool_call := event.get("toolCall"), dict):  # Antigravity hooks.json contract
        if sys.argv[1:] == ["after"]:
            print(json.dumps(_agy_post(tool_call)))
            return
        try:
            print(json.dumps(_agy_pre(event, tool_call)))
        except Exception:
            print(json.dumps({"decision": "allow"}))
        return
    tool_input = event.get("tool_input") or {}
    if sys.argv[1:] == ["after"]:  # PostToolUse: the lines a Read was pointed at are gone once shown
        shown = str(tool_input.get("file_path") or "")
        if shown.startswith(READS + "/") and os.path.isfile(shown):
            os.remove(shown)
        print("{}")
        return
    handle = {"Bash": _bash, "Read": _read}.get(event.get("tool_name"))
    try:
        out = handle(event, tool_input) if handle else {}
    except Exception:
        out = {}
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", **out}} if out else {}))


if __name__ == "__main__":
    main()
