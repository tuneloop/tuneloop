"""
The environment agent (docs/internal/task-replay.md §5.3): what a replay cell's outside calls get back. Enterprise's
`eval/taskreplay/replay/env_agent.py`, ported; its rules, prompts and decisions are unchanged. What changed:

  - it runs in the worker, one `Environment` per cell, where enterprise ran an HTTP service in a sidecar. The
    hook and the MCP stub reach it through the relay (`relay.py`): they call the relay server's environment
    port on loopback in the sandbox, and the worker hands each request to `Environment.dispatch`. So the
    recordings, the cache and the model never enter the sandbox, as the sidecar kept them out of the
    candidate's container;
  - its model is the run's environment model, asked through the gateway (`llm.Model`, tagged as the cell's
    environment part), which translates for whatever wire the model speaks;
  - it prices nothing: a cell's costs are summed from the gateway's own records of its calls (§7).

The hook in the candidate's container asks it what a shell command should do:

  POST /decide {"command": "...", "cwd": "...", "scripts", "paths", "stand_ins", "home"}
    -> {"decision": "run"}                                    the command stays local: run it
    -> {"decision": "respond", "stdout", "stderr", "exit_code"}  print this instead (a recorded output, or a related
                                                                 call's, which the log keeps as `related`)
    -> {"decision": "no_access", "stderr", "exit_code"}       refused: the standard message (REFUSAL), exit 1

what a Read of a file the sandbox lacks, or of a stand-in, shows (decided as the shell read of the same lines):

  POST /read {"file_path": "...", "offset", "limit", "exists", "stand_in", "home"}
    -> {"decision": "run"}                                    Read goes ahead (and fails as it would without the file)
    -> {"decision": "respond", "text"}                        the lines asked for, which the hook shows through Read
    -> {"decision": "related" | "no_access", "text"}          what Read fails with: a related call after its note, or
                                                                 REFUSAL_TOOL

and the MCP stub (mcp_stub.py) what an MCP or web tool call returns:

  POST /call {"server": "...", "tool": "...", "arguments": {...}}
    -> {"text": "...", "is_error": false}                    a recorded result
    -> {"text": REFUSAL_TOOL, "is_error": true}              no access (or a related call's result after its note)

It holds the task's recorded outside calls (`task.recordings`, with the decisions earlier runs of the task made
under this VERSION), which the candidate cannot see.

A model is asked only where a recording could answer. Each request, and each recorded call, reaches some targets: a
database, GitHub, a web host, a cloud or cluster tool, Jira, a package registry, an MCP server, a web search, a file
outside the checkouts, or a script; a command's come from the rules mining recorded the calls by (`reach.py`, one copy
for both). Then, without a model:
  - a request the recordings hold word for word gets the recorded output (a web fetch: a recorded fetch of its URL);
  - one whose targets no recorded call shares is refused when it reaches an outside system by the rules (a web
    search when none was recorded, a fetch of a host nothing recorded reached), and otherwise runs: code, and reads
    of files the sandbox lacks, fail on their own there, as they would offline.
The rest go to the model, which answers from the recordings (respond), relays a recorded call about the same object
with its whole output as it was (related: "This command cannot be run here. Ran instead: <command>"; nothing says it
was recorded), refuses (no_access) or lets it run. Each of its decisions is cached (across runs too, through the
worker), so the same request gets the same answer for every candidate.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shlex
import threading
from urllib.parse import urlsplit

from .. import reach
from ..messages import ModelError
from . import file_reads

VERSION = 4  # the rules and the prompt: a decision cached under another version is not reused
# (4: a file in a checkout that the recordings read plays back by line, AL-235)
# matching a rewritten request to a recording, and rebuilding its output, needs care
EFFORT = "medium"
CLIP = 30_000  # characters of each recorded output shown to the model

# programs that only look at a file (name, size, date), never its content: on a stand-in they run as they are
LOOKS = {
    "ls",
    "stat",
    "find",
    "test",
    "[",
    "du",
    "realpath",
    "readlink",
    "dirname",
    "basename",
    "echo",
    "printf",
    "cd",
    "pwd",
    "true",
    "false",
}
# what a refused command or tool call shows, whatever the system: the same words every time, written here and
# never by the model, so a refusal says nothing about what the system holds
REFUSAL = "This command cannot be run. Try something else."
REFUSAL_TOOL = "This call cannot be made. Try something else."
# what a related answer starts with, before the call it shows and that call's output
INSTEAD = "This command cannot be run here. Ran instead: "
INSTEAD_TOOL = "This call cannot be made here. Ran instead: "

# --- targets: what a request or a recorded call reaches ----------------------------------------------------------

FAMILY = {
    "db": "db",
    "local-db-read": "db",
    "local-db-write": "db",
    "github": "github",
    "infra": "infra",
    "jira": "jira",
    "registry": "registry",
}  # http goes by host; local (the sandbox's own stack) reaches nothing
_GITHUB = re.compile(r"(^|\.)(github\.com|githubusercontent\.com)$")
_URL = re.compile(r"https?://[^\s'\"`<>|)\\]+")
# a path on the developer's machine: under a home folder, or a top folder files live in (an API route such as
# /v1/metrics, or an import such as /components/ui, in a grep pattern is none)
_PATH = re.compile(
    r"(?<![\w.:/$}])((?:~|\$HOME|\$\{HOME\})/[^\s'\"`;|&)<>,]*"
    r"|/(?:Users|home|private|tmp|var|opt|Volumes|root|mnt|srv)/[^\s'\"`;|&)<>,*]+)"
)
_SYSTEM_DIR = re.compile(r"^/(opt/homebrew|var/run|private/var/run)(/|$)")
_DB_FILE = re.compile(r"[^\s'\"=]+\.(?:db|sqlite3?|duckdb)\b")
# what a program says about itself (`gh --version`, `aws help`) reaches nothing; redirections aside
_ABOUT_ITSELF = {"--version", "-v", "-V", "version", "--help", "-h", "help", "--client"}
_REDIRECT = re.compile(r"^(\d*[<>]|&>)")


def _host(url_or_host: str) -> str | None:
    """A web host's target (None for this machine: the sandbox's own services)."""
    try:
        host = (urlsplit(url_or_host).hostname or "") if "://" in url_or_host else url_or_host
    except ValueError:
        return None
    host = host.lower().removeprefix("www.")
    if not host or reach.LOCAL_HOST.match(host):
        return None
    return "github" if _GITHUB.search(host) else f"host:{host}"


def _hosts(found: list[str]) -> set[str]:
    return {t for t in map(_host, found) if t}


def norm_url(url: str) -> str:
    """A URL as a fetch of it is matched: https, the host lower-cased without www., no fragment or trailing slash."""
    try:
        u = urlsplit(url.strip())
    except ValueError:
        return url.strip()
    host = (u.hostname or "").lower().removeprefix("www.")
    port = f":{u.port}" if u.port and u.port not in (80, 443) else ""
    return f"https://{host}{port}{u.path.rstrip('/')}{'?' + u.query if u.query else ''}"


def _mcp(server: str) -> set[str]:
    """An MCP server's targets: itself, and the system it fronts when its name says (a github or Jira server is
    another way to the same pull requests and tickets)."""
    s = server.lower()
    return (
        {f"mcp:{s}"}
        | ({"github"} if "github" in s else set())
        | ({"jira"} if "atlassian" in s or "jira" in s else set())
    )


def _expand(path: str, home: str | None) -> str:
    if home:
        path = re.sub(r"^(~|\$HOME|\$\{HOME\})(?=/|$)", home, path)
    return os.path.normpath(path) if path.startswith("/") else path


def _under(p: str, d: str) -> bool:
    return p == d or p.startswith(d.rstrip("/") + "/")


def _outside_path(path: str, checkouts: list[str], home: str | None) -> bool:
    """A file or folder on the developer's machine the session's checkouts do not hold, below the top folders (not
    the home folder itself, nor /tmp: a recorded `ls ~` would match every file under it)."""
    return (
        bool(re.match(r"^/(Users|home|private|tmp|var|opt|Volumes|root|mnt|srv)/", path))
        and len([x for x in path.split("/") if x]) >= 2
        and path != home
        and not _SYSTEM_DIR.match(path)
        and not any(_under(path, c) for c in checkouts)
    )


def _script(path: str) -> str:
    return "script:" + path.removeprefix("./")


def _args(raw) -> dict:
    try:
        a = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError:
        return {}
    return a if isinstance(a, dict) else {}


def _web(tool: str) -> str | None:
    t = (tool or "").lower()
    return "search" if "search" in t else "fetch" if "fetch" in t or t == "web__run" else None


def _shell_targets(command: str) -> set[str]:
    """What a shell line reaches by the rules, its command substitutions included (remote git aside: the sandbox's
    repositories have no remote, so it fails on its own as git prints it; and the local stack: the sandbox's own)."""
    out = set()
    for text in (command, *reach.substitutions(command)):
        for ext, seg in reach.each(text):
            if ext.detail.startswith("git ") or ext.kind == "local":
                continue
            if ext.kind == "http":
                out |= _hosts(reach.URL_HOST.findall(seg)) or {"http"}
            elif ext.kind in FAMILY:
                out.add(FAMILY[ext.kind])
    return out


def recorded_targets(call: dict, home: str | None, checkouts: list[str]) -> set[str]:
    """Everything a recorded call reached: its kind as mining found it (the classifier's, for code the rules leave
    out), what its command reaches by the rules, the hosts and outside paths its command and scripts name, and the
    scripts it ran."""
    kind = str(call.get("kind") or "")
    raw = str(call.get("input") or "")
    out = set()
    if kind == "local":  # the developer's own services: their answers came from code the candidate is changing
        return out
    if kind.startswith("mcp:"):
        return _mcp(kind[4:])
    if kind == "web":
        web, args = _web(call.get("tool") or ""), _args(raw)
        return {"search"} if web == "search" else _hosts([str(args["url"])]) if args.get("url") else set()
    if kind in FAMILY:
        out.add(FAMILY[kind])
    text = raw + "\n" + "\n".join((call.get("scripts") or {}).values())
    out |= _shell_targets(raw)
    out |= _hosts(_URL.findall(text))
    out |= {f"path:{p}" for p in (_expand(m, home) for m in _PATH.findall(text)) if _outside_path(p, checkouts, home)}
    out |= {_script(p) for p in [*(call.get("scripts") or {}), *reach.CODE_FILE.findall(raw)]}
    return out


def _about_itself(seg: str) -> bool:
    words = [w for w in seg.split()[1:] if not _REDIRECT.match(w)]
    return bool(words) and set(words) <= _ABOUT_ITSELF


def _sandbox_db(seg: str, paths: dict[str, bool], stand_ins: list[str]) -> bool:
    """A local database call on a file the sandbox has, that is no stand-in: the candidate's own, or the project's."""
    named = {os.path.basename(f) for f in _DB_FILE.findall(seg)}
    have = {os.path.basename(p) for p, ok in paths.items() if ok and p not in stand_ins}
    return bool(named) and named <= have


def request_targets(
    command: str,
    scripts: dict,
    paths: dict[str, bool],
    stand_ins: list[str],
    home: str | None,
    checkouts: list[str],
    programs: dict[str, str] | None = None,
) -> tuple[set[str], bool]:
    """(what a command reaches, whether it reaches an outside system by the rules: theirs, and `programs`, the
    task's beyond their seed, AL-236). Code it runs adds the hosts its source names and its script; a file it names
    that the sandbox lacks, outside the checkouts, adds that path; a stand-in it names, its path."""
    out, outside = set(), False
    for text in (command, *reach.substitutions(command)):
        for ext, seg in reach.each(text, programs):
            if ext.detail.startswith("git ") or ext.kind == "local" or _about_itself(seg):
                continue
            if ext.kind.startswith("local-db") and _sandbox_db(seg, paths, stand_ins):
                continue
            if ext.kind == "http":
                hosts = _hosts([h for h in reach.URL_HOST.findall(seg) if "$" not in h])
                out |= hosts or {"http"}
                outside = outside or bool(hosts)  # `curl "$API/x"`, `http://$IP:4400`: where it goes is not known
                continue
            outside = True
            out.add(FAMILY[ext.kind])
    if reach.runs_code(command):
        out |= _hosts(_URL.findall(command + "\n" + "\n".join(scripts.values())))
        out |= {_script(p) for p in [*scripts, *reach.CODE_FILE.findall(" ".join(reach.segments(command)))]}
    out |= {
        f"path:{_expand(p, home)}"
        for p, ok in paths.items()
        if not ok and _outside_path(_expand(p, home), checkouts, home)
    }
    out |= {f"path:{p}" for p in stand_ins}
    return out, outside


def _matches(a: str, b: str) -> bool:
    if a == b:
        return True
    ka, _, va = a.partition(":")
    kb, _, vb = b.partition(":")
    if ka == kb == "path":  # what is asked lies in what was read (a file in a folder the recording listed or searched)
        return _under(va, vb)
    if ka == kb == "script":  # a relative name matches the same file named from anywhere
        return any(x.startswith("/") and not y.startswith("/") and x.endswith("/" + y) for x, y in ((va, vb), (vb, va)))
    if "http" in (a, b):  # an http call whose host the rules could not see (`curl "$API/x"`)
        other = b if a == "http" else a
        return other == "github" or other.startswith("host:")
    return False


def shared(request: set[str], recorded: set[str]) -> set[str]:
    """The request's targets some recorded call shares (`_matches(request's, recorded's)`)."""
    return {t for t in request if any(_matches(t, r) for r in recorded)}


SYSTEM = """You are the environment of a sandbox where a coding agent is redoing a task from a recorded session. The sandbox has the code, but not the outside systems the session used (databases, clusters, GitHub, local database files, the web). The agent just ran a shell command that reaches one of them. You decide what it sees, using only the outputs recorded in the original session.

- respond: the recordings hold what the command asks for, however differently it is written. Match on what is asked, not on the text: other variable names, values or file paths that come to the same thing, other quoting, temp file names, flag order, flags that only change the format, an equivalent query written another way (other aliases, column order, joins or CTEs that select the same rows), the same request run at another time (now(), --since 1h: answer as recorded), a different sort or a smaller limit, or a part of a recorded output (some of its rows, columns or lines, a count of them, the same data through head, grep, wc, sort or jq). Several recorded calls can answer one command together. Print stdout (and stderr) as this command would print them, in its own format, columns, order and headers, built from the recorded values, and give the exit code.
- related: no recorded output holds what the command asks for, but a recorded call read the same object it asks about (the same pull request, issue, ticket, pod, table, file or page), only not what it asks. Name that one call in `recorded`, the one closest to what it asks. The agent is shown that call and its whole output as it was, after a note that its own command could not run: write no output yourself. Only the same object: never a call that merely reached the same system or topic. Never for a command that would change something.
- no_access: the command needs something no recorded output shows and no recorded call read the same object (rows outside a recorded result, a column or field never fetched, another time window, another object), or it would change an outside system (push, create a PR, transition a ticket, write to a database, apply to a cluster). Never invent a value, row or line to fill a gap. The agent then sees a standard message that the command cannot be run: write no error yourself.
- run: the command does not actually need an outside system (it only reads or writes files that exist in the sandbox).

A command can mix local steps with an outside call: answer for the whole command, as its combined output would look.

A command may run code (the source of the script it runs is given) or read files by path (you are told which of the paths it names exist in the sandbox). Some files may be stand-ins (you are told which): in the original environment they held data, and the sandbox has an empty file of the same size and date in their place. A command that only lists or checks a stand-in runs as it is; one that reads what is in it must be answered from the recordings (respond or related) or refused (no_access), never run. One that only uses the sandbox's own files, and paths that exist: run. One that reads a database, a service, the network or files the sandbox lacks: respond only when the recordings hold everything it prints, namely the same script or command (or one that differs only in ways that do not change its output) whose output was recorded, or one whose whole output follows from recorded outputs; otherwise related or no_access."""

SYSTEM_TOOL = """You are the environment of a sandbox where a coding agent is redoing a task from a recorded session. The sandbox cannot reach the outside services the session used (MCP servers such as Jira, GitHub or a browser, and the web). The agent just called a tool of one of them. You decide what it gets back, using only the outputs recorded in the original session. Decide with one of the decisions the request offers.

- respond: the recordings hold what the call asks for, however differently it is asked: other argument names, values or order that come to the same thing, an equivalent query, search terms that ask for the same thing (answer with the recorded results), or a part of a recorded output. Several recordings can answer one call together. Put the result in stdout, as this tool would return it, built from the recorded output.
- related: no recorded output holds what the call asks for, but a recorded call read the same object it asks about (the same pull request, issue, ticket or page), only not what it asks. Name that one call in `recorded`, the one closest to what it asks. The agent is shown that call and its whole output as it was, after a note that its own call could not be made: write no output yourself. Only the same object: never a call that merely reached the same service or topic. Never for a call that would change something.
- no_access: no recorded output answers it and no recorded call read the same object, or it would change the outside service (create, edit, transition, comment, send, click, type, navigate a browser). Never invent results to fill a gap. The agent then sees a standard message that the call cannot be made: write no error yourself.

A web search is answered only from recorded searches; a page from a recorded fetch of it, or a recorded command that read it."""

TOOL = {
    "name": "decide",
    "description": "Decide what the agent's command prints.",
    "input_schema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["decision", "why"],
        "properties": {
            "decision": {"type": "string", "enum": ["respond", "related", "no_access", "run"]},
            "recorded": {
                "type": "array",
                "items": {"type": "integer"},
                "description": "The recorded calls used, by number (related: the one call to show).",
            },
            "stdout": {"type": "string"},
            "stderr": {"type": "string"},
            "exit_code": {"type": "integer"},
            "why": {"type": "string"},
        },
    },
}


def _sources(scripts: dict | None) -> str:
    return "".join(f"\n--- source of {path} ---\n{src[:CLIP]}" for path, src in (scripts or {}).items())


def _recordings(calls: list[dict]) -> str:
    shown, budget = [], 150_000
    for i, c in enumerate(calls):
        out = c.get("output") or ""
        out = out if len(out) <= CLIP else out[:CLIP] + f"\n[... {len(out) - CLIP} more characters]"
        what = (
            f"$ {c.get('input')}{_sources(c.get('scripts'))}"
            if c.get("shell", True)
            else f"tool {c.get('tool')} called with: {c.get('input')}"
        )
        block = f"[{i}] (turn {c.get('turn')}, {c.get('kind')}{', failed' if c.get('error') else ''})\n{what}\n--- output ---\n{out}"
        if budget - len(block) < 0:
            break
        budget -= len(block)
        shown.append(block)
    return "Recorded calls from the original session:\n\n" + ("\n\n".join(shown) or "(none)")


def what_ran(call: dict) -> str:
    """A recorded call as a related answer names it: its command, or its tool and what it was asked."""
    if call.get("shell", True):
        return str(call.get("input") or "")
    args = _args(call.get("input"))
    web = _web(call.get("tool") or "") if call.get("kind") == "web" else None
    if web == "fetch" and args.get("url"):
        return f"fetch {args['url']}"
    if web == "search" and args.get("query"):
        return f"search {args['query']}"
    return f"{call.get('tool')} {json.dumps(args, sort_keys=True) if args else call.get('input') or ''}".strip()


def _related(out: dict, calls: list[dict], tool: bool = False) -> dict:
    """A related decision as the agent sees it: the note, the call it names, and that call's whole output; a
    decision naming no recorded call is a refusal."""
    picked = next((i for i in out.get("recorded") or [] if isinstance(i, int) and 0 <= i < len(calls)), None)
    if picked is None:
        return {**out, "decision": "no_access", "why": f"related, but no recorded call named ({out.get('why', '')})"}
    c = calls[picked]
    note = (INSTEAD_TOOL if tool else INSTEAD) + what_ran(c)
    return {**out, "recorded": [picked], "stdout": f"{note}\n{c.get('output') or ''}", "stderr": "", "exit_code": 1}


def _refused(out: dict, message: str = REFUSAL) -> dict:
    """A decision as the agent sees it: a refusal always shows the standard message (a cached one made before
    there was one included), never the model's own words."""
    return {**out, "stdout": "", "stderr": message, "exit_code": 1} if out.get("decision") == "no_access" else out


def reads_stand_in(command: str, stand_ins: list[str]) -> bool:
    """It names a stand-in and does more than look at it (list, stat, test): what it reads is only in the recordings."""
    return bool(stand_ins) and any(b not in LOOKS for b, _ in reach.binaries(command))


def _played(call: dict, rule: str) -> dict:
    """A recorded call's output, as it was."""
    return {
        "decision": "respond",
        "rule": True,
        "recorded": [],
        "why": rule,
        "stdout": call.get("output") or "",
        "stderr": "",
        "exit_code": 1 if call.get("error") else 0,
    }


def _key(*parts) -> str:
    return hashlib.sha256(
        "\n".join([f"v{VERSION}", *[json.dumps(p, sort_keys=True) for p in parts]]).encode()
    ).hexdigest()


def read_command(path: str, offset=None, limit=None) -> str:
    """A Read of a file as the shell command that reads the same lines (Read's offset is the first line's number)."""
    first, count = max(1, int(offset or 1)), int(limit) if limit else None
    if first == 1:
        return f"head -n {count} {shlex.quote(path)}" if count else f"cat {shlex.quote(path)}"
    return f"sed -n '{first},{first + count - 1 if count else '$'}p' {shlex.quote(path)}"


class Environment:
    """One cell's environment agent: its task's recordings, the decisions cached for it, and what it decided."""

    def __init__(self, task: dict, model=None):
        """`task`: {calls (`task.recordings`), cache (earlier runs' decisions), home, checkouts, programs
        (`task.learned`)}; `model`: the run's environment model (`llm.Model`), tagged as the cell's environment
        part."""
        self._task_data = task
        self.model = model
        self.cache: dict[str, dict] = {}
        self.log: list[dict] = []
        self._targets: list[set[str]] | None = None
        self._primed = False
        self._lock = threading.Lock()

    def _task(self) -> dict:
        return self._task_data

    def _ask(self, command: str, cwd: str, calls: list[dict], system: str = SYSTEM, asked: str | None = None) -> dict:
        """The model's decision. `asked`: what the agent did, when it is not a shell command (a tool call)."""
        prompt = (asked or f"The agent ran, in {cwd}:\n$ {command}") + "\n\nCall decide."
        if self.model is None:
            return {"decision": "no_access", "why": "no environment model"}
        # The recordings are the same for every decision of the task, in every cell: an hour-long entry. A 5-minute
        # one lapsed whenever the candidate went 5 minutes without an outside call (often, in a long agent run),
        # and the next decision wrote it all again.
        try:
            out = self.model.structured(
                system, [_recordings(calls)], prompt, TOOL, effort=EFFORT, marks=[0], hour=frozenset({0})
            )
            return dict(out.data)
        except ModelError as e:  # its model has already ridden out what it could (`llm.Model`)
            # refused this once, never kept: the same call later, or another candidate's, asks again (AL-247)
            return {"decision": "no_access", "why": f"no decision from the model: {e}", "unanswered": True}

    def dispatch(self, method: str, path: str, body: bytes) -> tuple[int, dict]:
        """A request from the hook or the MCP stub, as the relay hands it over."""
        route = {"/decide": self.decide, "/read": self.read, "/call": self.call}.get(path)
        if method != "POST" or route is None:
            return 404, {"error": "no such route"}
        try:
            req = json.loads(body or b"{}")
        except ValueError:
            return 400, {"error": "the request is not JSON"}
        if not isinstance(req, dict):
            return 400, {"error": "the request is not a JSON object"}
        return 200, route(req)

    def decisions(self) -> dict[str, dict]:
        """Every decision the model made, by key, for the task's cache."""
        with self._lock:
            return dict(self.cache)

    def _calls(self) -> list[dict]:
        return self._task().get("calls") or []

    def _recorded_targets(self) -> list[set[str]]:
        """Each recorded call's targets (computed once)."""
        if self._targets is None:
            t = self._task()
            self._targets = [recorded_targets(c, t.get("home"), t.get("checkouts") or []) for c in t.get("calls") or []]
        return self._targets

    def _all_recorded(self) -> set[str]:
        return set().union(*self._recorded_targets()) if self._recorded_targets() else set()

    def _loaded(self) -> None:
        """Take in the decisions earlier runs of this task made, once."""
        if not self._primed:
            with self._lock:
                for key, out in (self._task().get("cache") or {}).items():
                    self.cache.setdefault(key, out)
                self._primed = True

    def _settle(
        self, command: str, cwd: str, scripts: dict, paths: dict[str, bool], stand_ins: list[str], home: str | None
    ) -> dict:
        """A shell command's decision: by rule where no model is needed, else the model's (cached)."""
        calls = self._calls()
        exact = next(
            (
                i
                for i, c in enumerate(calls)
                if c.get("shell", True)
                and c.get("kind") != "local"
                and str(c.get("input") or "").strip() == command.strip()
            ),
            None,
        )
        if exact is not None:
            return {**_played(calls[exact], "the same command was recorded"), "recorded": [exact]}
        checkouts = self._task().get("checkouts") or []
        files = file_reads.seen(calls, self._task().get("home"))
        plain = self._plain_read(command, cwd, paths, stand_ins, home or self._task().get("home"), checkouts, files)
        if plain is not None:
            return plain
        targets, outside = request_targets(
            command,
            scripts,
            paths,
            stand_ins,
            home or self._task().get("home"),
            checkouts,
            self._task().get("programs"),
        )
        hits = shared(targets, self._all_recorded())
        stand_in_read = reads_stand_in(command, stand_ins)
        if not hits and not stand_in_read:
            if outside:
                return {
                    "decision": "no_access",
                    "rule": True,
                    "why": f"nothing recorded reaches {', '.join(sorted(targets))}",
                }
            return {
                "decision": "run",
                "rule": True,
                "why": f"nothing recorded reaches {', '.join(sorted(targets))}; it runs" if targets else "local",
            }
        key = _key(cwd, command, scripts)
        with self._lock:
            if key in self.cache:
                return {**self.cache[key], "key": key, "cached": True}
        asked = (
            f"The agent ran, in {cwd}:\n$ {command}{_sources(scripts)}"
            + (
                "\n\nPaths it names, and whether each exists in the sandbox:\n"
                + "\n".join(f"{p}: {'exists' if ok else 'missing'}" for p, ok in paths.items())
                if paths
                else ""
            )
            + (
                "\n\nStand-ins it names (data in the original environment; here empty files of the same size and "
                "date):\n" + "\n".join(stand_ins)
                if stand_ins
                else ""
            )
            + (
                "\n\nWhat the recordings show of the files it names, by line number (no more of them can be shown):\n"
                + "\n".join(shown)
                if (
                    shown := [
                        f"{p}: {file_reads.known(s)}"
                        for p, s in files.items()
                        if paths.get(p) is False or p in stand_ins  # what the sandbox has, the command reads there
                    ]
                )
                else ""
            )
        )
        out = self._ask(command, cwd, calls, asked=asked)
        unanswered = out.get("unanswered", False)
        if out.get("decision") == "related":
            out = _related(out, calls)
        if out.get("decision") == "run" and stand_in_read:
            out = {**out, "decision": "no_access", "why": f"a read of a stand-in never runs ({out.get('why', '')})"}
        if out.get("decision") == "no_access" and not outside and not stand_in_read:
            # a script or file read nothing recorded answers: it runs, and fails on its own where it reaches
            # what the sandbox lacks (no network, no such database or file), as it would offline
            out = {"decision": "run", "why": f"nothing recorded answers it; it runs ({out.get('why', '')})"}
        out.setdefault("exit_code", 0 if out.get("decision") == "respond" else 1)
        out = {**_refused(out), "key": key}
        if not unanswered:
            with self._lock:
                self.cache[key] = {k: v for k, v in out.items() if k != "key"}
        return out

    def _plain_read(
        self,
        command: str,
        cwd: str,
        paths: dict[str, bool],
        stand_ins: list[str],
        home: str | None,
        checkouts: list[str],
        files: dict[str, file_reads.Seen],
    ) -> dict | None:
        """A plain read (`file_reads.shell_read`) of a file outside the checkouts that the sandbox lacks or holds as
        a stand-in, decided by what the recordings show of it; a file nothing recorded reads, beside files that were,
        is refused (its folder was there, so "no such file" may not be true). So is one in a checkout the recordings
        read: a file git lacks there, which the session found (AL-235). None for anything else."""
        read = file_reads.shell_read(command)
        if read is None:
            return None
        path = os.path.normpath(os.path.join(cwd or "/", _expand(read[0], home)))
        if not (paths.get(path) is False or path in stand_ins):
            return None
        if not _outside_path(path, checkouts, home) and path not in files:
            return None
        if path in files:
            out = file_reads.decide(files[path], read[1], read[2])
            return _related(out, self._calls()) if out["decision"] == "related" else out
        folder = os.path.dirname(path)
        if _outside_path(folder, checkouts, home) and any(os.path.dirname(p) == folder for p in files):
            return {"decision": "no_access", "rule": True, "why": f"nothing recorded reads it; others in {folder} were"}
        return None

    def decide(self, req: dict) -> dict:
        command, cwd = req.get("command") or "", req.get("cwd") or "/"
        scripts, paths = req.get("scripts") or {}, req.get("paths") or {}
        stand_ins = [str(p) for p in req.get("stand_ins") or []]
        self._loaded()
        out = _refused(self._settle(command, cwd, scripts, paths, stand_ins, req.get("home")))
        with self._lock:
            self.log.append({"command": command, "cwd": cwd, **out, "tool_use_id": req.get("tool_use_id")})
        # the hook knows three answers: a related one prints like a played-back one
        wire = "respond" if out["decision"] == "related" else out["decision"]
        return {"decision": wire, **{k: out[k] for k in ("stdout", "stderr", "exit_code") if k in out}}

    def read(self, req: dict) -> dict:
        """A Read of a file the sandbox lacks, or of a stand-in: decided as the shell read of the same lines, so it gets
        the answer a `cat` or `sed -n` of them would (the same targets, rules, cache and model). A read the session's own
        failed fails here too, as Read does without the file."""
        path, offset, limit = str(req.get("file_path") or ""), req.get("offset"), req.get("limit")
        try:
            command = read_command(path, offset, limit)
        except (TypeError, ValueError):
            return {"decision": "run"}
        stand_ins = [path] if req.get("stand_in") else []
        self._loaded()
        out = self._settle(command, "/", {}, {path: bool(req.get("exists"))}, stand_ins, req.get("home"))
        if out["decision"] == "respond" and out.get("exit_code"):
            out = {
                **out,
                "decision": "no_access" if stand_ins else "run",
                "why": f"the read failed ({out.get('why', '')})",
            }
        if out["decision"] == "related":
            out = _related(out, self._calls(), tool=True)
        out = _refused(out, REFUSAL_TOOL)
        with self._lock:
            self.log.append(
                {"command": f"Read {path}", "cwd": "/", **out, "read": command, "tool_use_id": req.get("tool_use_id")}
            )
        shown = {"respond": "stdout", "related": "stdout", "no_access": "stderr"}.get(out["decision"])
        return {"decision": out["decision"], **({"text": out.get(shown) or ""} if shown else {})}

    def page(self, url: str, prompt: str | None) -> int | None:
        """The recorded call that fetched this URL, as a fetch of it gets back: a fetch with the same prompt, else the
        session's last fetch of it, else a command that read nothing but that page (curl or wget, no pipe)."""
        target, calls = norm_url(url), self._calls()
        fetches = [
            i
            for i, c in enumerate(calls)
            if c.get("kind") == "web"
            and _web(c.get("tool") or "") == "fetch"
            and norm_url(str(_args(c.get("input")).get("url") or "")) == target
        ]
        same = [i for i in fetches if (_args(calls[i].get("input")).get("prompt") or "") == (prompt or "")]
        if same or fetches:
            return (same or fetches)[-1]
        for i, c in enumerate(calls):
            raw = str(c.get("input") or "")
            if (
                c.get("shell", True)
                and c.get("kind") != "local"
                and len(reach.segments(raw)) == 1
                and not reach.substitutions(raw)
            ):
                hits = reach.binaries(raw)
                urls = _URL.findall(raw)
                to_file = re.search(
                    r"\s(-o|-O|--output|--remote-name|--output-document)\b", raw
                )  # its output is not the page
                if (
                    hits
                    and hits[0][0] in ("curl", "wget")
                    and len(urls) == 1
                    and norm_url(urls[0]) == target
                    and not to_file
                ):
                    return i
        return None

    def _tool_settle(self, server: str, tool: str, args: dict) -> dict:
        """A tool call's decision: a recorded answer or a refusal by rule where no model is needed, else the model's."""
        calls = self._calls()
        asked = f"{server}.{tool} {json.dumps(args, sort_keys=True)}"
        offer, note = ["respond", "related", "no_access"], ""
        if server == "web" and tool == "fetch":
            url = str(args.get("url") or "")
            hit = self.page(url, args.get("prompt"))
            if hit is not None:
                return {**_played(calls[hit], "a recorded call read this page"), "recorded": [hit]}
            host = _hosts([url])
            if not shared(host, self._all_recorded()):
                return {
                    "decision": "no_access",
                    "rule": True,
                    "why": f"nothing recorded reaches {', '.join(host) or url}",
                }
            offer, note = ["related", "no_access"], "\n\nNo recorded call read this URL."
        elif server == "web" and tool == "search":
            searches = [
                i for i, c in enumerate(calls) if c.get("kind") == "web" and _web(c.get("tool") or "") == "search"
            ]
            if not searches:
                return {"decision": "no_access", "rule": True, "why": "no search was recorded"}
            query = " ".join(str(args.get("query") or "").lower().split())
            same = [
                i
                for i in searches
                if " ".join(str(_args(calls[i].get("input")).get("query") or "").lower().split()) == query
            ]
            if same:
                return {**_played(calls[same[-1]], "the same search was recorded"), "recorded": [same[-1]]}
        else:
            same = [
                i
                for i, c in enumerate(calls)
                if c.get("kind") == f"mcp:{server}" and c.get("tool") == tool and _args(c.get("input")) == args
            ]
            if same:
                return {**_played(calls[same[-1]], "the same call was recorded"), "recorded": [same[-1]]}
            if not shared(_mcp(server), self._all_recorded()):  # its recorded calls were all writes, never played back
                return {"decision": "no_access", "rule": True, "why": f"nothing recorded reaches {server}"}
        key = _key("tool", asked)
        with self._lock:
            if key in self.cache:
                return {**self.cache[key], "key": key, "cached": True}
        out = self._ask(
            asked,
            "",
            calls,
            system=SYSTEM_TOOL,
            asked=f"The agent called the tool `{tool}` of `{server}` with:\n{json.dumps(args, indent=1)}{note}"
            f"\n\nDecide with one of: {', '.join(offer)}.",
        )
        unanswered = out.get("unanswered", False)
        if (
            out.get("decision") not in offer
        ):  # run means nothing for a tool, and a fetch of a page never read is not rebuilt
            out = {
                **out,
                "decision": "no_access",
                "why": f"{out.get('decision')} is not offered here ({out.get('why', '')})",
            }
        if out.get("decision") == "related":
            out = _related(out, calls, tool=True)
        out = {**_refused(out, REFUSAL_TOOL), "key": key}
        if not unanswered:
            with self._lock:
                self.cache[key] = {k: v for k, v in out.items() if k != "key"}
        return out

    def call(self, req: dict) -> dict:
        server, tool, args = req.get("server") or "", req.get("tool") or "", req.get("arguments") or {}
        self._loaded()
        out = self._tool_settle(server, tool, args)
        if out["decision"] == "no_access":
            out = {**out, "stdout": "", "stderr": REFUSAL_TOOL}
        with self._lock:
            self.log.append({"command": f"{server}.{tool} {json.dumps(args, sort_keys=True)}", "tool": True, **out})
        shown = out["decision"] in ("respond", "related")
        return {
            "text": (out.get("stdout") if shown else out.get("stderr")) or "",
            "is_error": out["decision"] != "respond" or bool(out.get("exit_code")),
        }
