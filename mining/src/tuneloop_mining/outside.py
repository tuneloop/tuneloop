"""classify-calls: which of a session's calls reached something the replay's
sandbox will not have, where the rules (`rules.outside`, `reach.py`) can't
tell (docs/internal/session-analytics.md, E7). Enterprise's `mine/outside.py`, ported.

What the model looks at: shell calls the rules don't record that run code (an
interpreter or a project runner: `python3 - <<PY`, `node -e`, `npx tsx
probe.ts`; tests, builds and installs excepted), name files outside the
task's checkout (`~/.claude`, `~/.tuneloop`, another repo), or run a program
the rules don't know (`bq`, `snowsql`; not one of this machine's own,
`reach.LOCAL_PROGRAMS`, nor the project's own `./scripts/x`). For each it reads
the command, the source of the script it runs (inline, or as the session last
wrote the file) and the start of its output, and says whether the output
depends on, or the call changed, a database, the network, a local service or
files outside the project. Draft records a call it finds outside like a
rule's finding, so the environment agent can play it back.

It names, too, the programs a call it finds outside reached through (the
command's own, or one its code runs as a subprocess), as the call shows them.
These are the organization's own list beyond the rules' seed
(`reach.NETWORK_BINARIES`; `db.org_programs`): the rules then record their
calls without asking (`Project.programs`), and a replay gives each a stand-in
on its PATH (AL-236).

It also judges, for calls the rules record but can't settle, whether a call
changed the system it reached (`write_settled` is the rules' part): that
decides which of the system's reads a replay may play back (`draft.captured`).

The project is the snapshot's: the task's checkout, at the path the session
had it. Everything it sends is redacted first, and a call that reads
credentials is never sent: it is never recorded either.

Findings are kept per call and version (`tr_call_classes`, `tr_call_writes`),
so a call already asked about is not asked again.
"""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass, field

from . import reach, rules
from .llm import Declined, ModelError, Usage
from .reach import External, each, runs_code
from .session import Call, applied, command_of, path_of
from .start import home_of

# 2: a session's other mirrored repos are checkouts of its sandbox (AL-223), so a call reading one is no longer
# outside: every call is asked again. 3: so are the worktrees of the start's repo it worked in (AL-230). 4: a call
# of a program the rules don't know is asked about, and a finding names the programs it reached through (AL-236).
VERSION = 4
WRITE_VERSION = 1
BATCH = 10  # calls per question
CLIP_COMMAND, CLIP_SCRIPT, CLIP_OUT = 6000, 8000, 2500

_CODE_FILE = re.compile(r"[\w./~$-]+\.(?:py|mjs|cjs|js|ts|tsx|rb|sh|pl)\b")
_PATH = re.compile(r"(?<![\w.])(~/[^\s'\"|;&)]+|\$HOME/[^\s'\"|;&)]+|/(?:Users|home)/[^\s'\"|;&)]+)")
# A toolchain's own folders: setting up PATH, not reading data.
_TOOLCHAIN = re.compile(
    r"^/(?:Users|home)/[^/]+/(?:\.cache|\.npm|\.pnpm-store|\.yarn|\.cargo|\.rustup|\.nvm|\.pyenv"
    r"|\.bun|\.gradle|\.m2|go/pkg|Library/Caches|\.local/share/pnpm)(?:/|$)"
)
_HEREDOC = re.compile(r"<<(-?)\s*(['\"]?)(\w+)\2")
_EXPANDS = re.compile(r"\$[\w{(]|`")
_TARGETS = [
    re.compile(r"\bcat\s+(>>?)\s*(\S+)\s*<<"),  # cat > f <<'EOF'
    re.compile(r"\bcat\s+<<-?\s*['\"]?\w+['\"]?\s*(>>?)\s*(\S+)"),  # cat <<'EOF' > f
    re.compile(r"\btee\s+(-a\s+)?([^\s<>|;&]+)"),
]  # tee [-a] f <<'EOF'

# The model's kinds, as a captured call's.
KINDS = {
    "local-db": None,
    "db": "db",
    "http": "http",
    "model-api": "http",
    "cloud": "infra",
    "github": "github",
    "registry": "registry",
    "local-service": "local",
    "outside-files": "outside-files",
}
# The stored kinds whose calls reach another machine: the only ones a program is named for.
REMOTE = ("db", "http", "infra", "github")


@dataclass
class Project:
    """What the replay's sandbox holds: the task's checkout. `programs`: {program: kind}, the ones classify-calls
    named for the organization (`db.org_programs`), which the rules know beside their own."""

    roots: list[str]
    home: str | None
    cwd: str
    repo: str
    programs: dict[str, str] = field(default_factory=dict)


@dataclass
class Found:
    classes: list[dict] = field(
        default_factory=list
    )  # tr_call_classes rows: {tool_id, outside, kind, write, what, why, programs}
    writes: list[dict] = field(default_factory=list)  # tr_call_writes rows: {tool_id, write, why}
    usage: Usage = field(default_factory=Usage)
    failed: list[str] = field(default_factory=list)  # questions that got no answer, to ask again next time


def _clip(text: str, n: int) -> str:
    return (
        text if len(text) <= n else text[: n - 1000] + f"\n[... {len(text) - n + 1000} characters ...]\n" + text[-1000:]
    )


def _expand_home(path: str, home: str | None) -> str:
    if home and (path == "~" or path.startswith("~/")):
        return home + path[1:]
    return path


def heredoc_writes(cmd: str, base: str) -> list[tuple[str, str, bool]]:
    """(absolute path, content, append) for each file a shell line writes from a
    heredoc: `cat > f <<'EOF'`, `cat <<EOF > f`, `cat >> f`, `tee [-a] f`, in
    order. The folder follows the line's `cd`s and its variables; an unquoted
    delimiter's body is taken only when it expands nothing, and a path that
    still holds a variable is skipped."""
    home = home_of(base)
    lines, out, env, here, i = cmd.split("\n"), [], {}, base, 0
    resolve = lambda p: os.path.normpath(os.path.join(here, _expand_home(p, home)))
    while i < len(lines):
        line = lines[i]
        m = _HEREDOC.search(line)
        for seg in re.split(r"&&|;|\|\|", line[: m.start()] if m else line):
            seg = seg.strip()
            for name, value in re.findall(r"^(?:export\s+)?(\w+)=(\"[^\"]*\"|'[^']*'|\S+)$", seg):
                env[name] = value.strip("'\"")
            if cd := re.match(r"^cd\s+(\S+)$", seg):
                here = resolve(
                    re.sub(r"\$\{?(\w+)\}?", lambda v: env.get(v.group(1), v.group(0)), cd.group(1).strip("'\""))
                )
        if not m:
            i += 1
            continue
        dash, quote, word = m.groups()
        body, j = [], i + 1
        while j < len(lines) and (lines[j].lstrip("\t") if dash else lines[j]) != word:
            body.append(lines[j].lstrip("\t") if dash else lines[j])
            j += 1
        content = "\n".join(body) + "\n"
        target = next((t.search(line) for t in _TARGETS if t.search(line)), None)
        if target and (quote or not _EXPANDS.search(content)) and j < len(lines):
            raw = re.sub(r"\$\{?(\w+)\}?", lambda v: env.get(v.group(1), v.group(0)), target.group(2).strip("'\""))
            if "$" not in raw:
                out.append((resolve(raw), content, (target.group(1) or "").strip() in (">>", "-a")))
        i = j + 1
    return out


def outside_paths(cmd: str, roots: list[str], home: str | None) -> list[str]:
    """Paths a command names under a home folder that no checkout holds:
    another repo, a home dot-folder (~/.claude, ~/.tuneloop). A toolchain's
    folders are not data."""
    out = []
    for raw in _PATH.findall(cmd):
        p = raw.rstrip(".,:")
        if home:
            p = re.sub(r"^(~|\$HOME)(?=/)", home, p)
        if not p.startswith("/"):
            out.append(p)  # ~ or $HOME without a known home: a home folder, outside the project
            continue
        if _TOOLCHAIN.search(p) or any(p == r or p.startswith(r.rstrip("/") + "/") for r in roots):
            continue
        out.append(p)
    return list(dict.fromkeys(out))


class Files:
    """Each file's content as the session's own writes left it, in order:
    Write, Edit, and heredocs. What a later `python3 file.py` runs, when the
    session wrote it."""

    def __init__(self):
        self.content: dict[str, str] = {}
        self.touched: set[str] = set()  # every path a call wrote or edited, whether or not its text could be rebuilt

    @staticmethod
    def _here(call: Call, cwd: str) -> str:
        w = call.input.get("workdir") if isinstance(call.input, dict) else None
        return w if isinstance(w, str) and w else cwd or "/"

    def see(self, call: Call, cwd: str) -> None:
        here = self._here(call, cwd)
        if call.action == "file_write" and not call.is_error:
            if (raw := path_of(call)) is None:
                return
            path = os.path.normpath(os.path.join(here, raw))
            self.touched.add(path)
            if (text := applied(self.content.get(path), call)) is not None:
                self.content[path] = text
        elif call.action == "shell":
            for path, content, append in heredoc_writes(command_of(call), here):
                self.touched.add(path)
                self.content[path] = (self.content.get(path, "") + content) if append else content

    def scripts(self, call: Call, cwd: str) -> dict[str, str]:
        """{path: source} of the code files a command runs that the session wrote."""
        here, cmd = self._here(call, cwd), command_of(call)
        home = home_of(here) or home_of(cwd)
        m = re.match(r"\s*cd\s+(\S+)", cmd)
        base = os.path.normpath(os.path.join(here, _expand_home(m.group(1), home))) if m else here
        out = {}
        for raw in _CODE_FILE.findall(cmd):
            path = os.path.normpath(os.path.join(base, _expand_home(raw, home)))
            if path in self.content:
                out[path] = self.content[path]
            elif hit := next((p for p in self.content if p.endswith("/" + raw.lstrip("./"))), None):
                out[hit] = self.content[hit]  # named by its bare name: a file of that name the session wrote
        return out

    def wrote(self, path: str) -> bool:
        return path in self.content


def script_sources(calls: list[Call], cwd: str) -> dict[str, dict[str, str]]:
    """{call id: {path: source}} for the shell calls that run code files the
    session wrote, as it had written them then: a recording of a script carries
    its code, so the environment agent can tell a candidate's script is the same
    one, and see the hosts and paths it reaches. `calls` in the order they ran."""
    files, out = Files(), {}
    for call in calls:
        if call.action == "shell" and call.id and (found := files.scripts(call, cwd)):
            out[call.id] = found
        files.see(call, cwd)
    return out


def handles_credentials(call: Call) -> bool:
    """A call that reads credentials, asks for a token, or whose command or
    output shows one: never recorded, and never sent to a model."""
    text = command_of(call) if call.action == "shell" else rules.as_json(call.input)
    return rules.reads_secrets(text, "" if call.action == "shell" else path_of(call) or "") or bool(
        rules.SECRET_TEXT.search(call.result or "") or rules.SECRET_TEXT.search(text)
    )


def unknown_programs(cmd: str, known: dict[str, str]) -> list[str]:
    """The programs a shell line runs, its command substitutions too, that the rules don't know: not this
    machine's own, an interpreter or a package manager, nor in the seed list or `known`. A program run by its path
    (`./scripts/deploy.sh`) is the project's own."""
    out = []
    for text in (cmd, *reach.substitutions(cmd)):
        for binary, seg in reach.binaries(text):
            if (
                "/" in seg.split(" ", 1)[0]
                or not reach.PROGRAM.match(binary)
                or binary in reach.LOCAL_PROGRAMS
                or binary in reach.INTERPRETERS
                or binary in reach.REGISTRY
                or binary in reach.NETWORK_BINARIES
                or binary in known
            ):
                continue
            out.append(binary)
    return list(dict.fromkeys(out))


def candidates(calls: list[Call], project: Project) -> list[dict]:
    """The calls the model should look at, in order, each with what it reads."""
    files, out = Files(), []
    for call in calls:
        if (
            call.action == "shell"
            and call.id
            and not handles_credentials(call)
            and not rules.outside(call.name, call.action, command_of(call), project.programs)
        ):
            cmd = command_of(call)
            code = runs_code(cmd)
            paths = [p for p in outside_paths(cmd, project.roots, project.home) if not files.wrote(p)]
            unknown = [] if code or paths else unknown_programs(cmd, project.programs)
            if code or paths or unknown:
                out.append(
                    {
                        "call": call,
                        "command": cmd,
                        "scripts": files.scripts(call, project.cwd),
                        "paths": paths,
                        "why": "runs code"
                        if code
                        else "names files outside the project"
                        if paths
                        else f"runs a program the rules don't know: {', '.join(unknown)}",
                    }
                )
        files.see(call, project.cwd)
    return out


# --- did a recorded call change the system it reached? ------------------------------------

_READ_VERBS = {
    "get",
    "list",
    "search",
    "fetch",
    "read",
    "query",
    "find",
    "lookup",
    "view",
    "describe",
    "retrieve",
    "show",
    "count",
    "check",
    "browse",
    "inspect",
    "tabs",
    "screenshot",
    "download",
    "export",
    "preview",
    "status",
}
_WRITE_VERBS = {
    "create",
    "add",
    "update",
    "edit",
    "delete",
    "remove",
    "transition",
    "move",
    "assign",
    "post",
    "send",
    "comment",
    "set",
    "upload",
    "merge",
    "close",
    "apply",
    "write",
    "insert",
    "archive",
    "publish",
    "submit",
    "reply",
    "link",
    "rename",
    "reopen",
    "resolve",
    "approve",
    "invite",
}
_CLEAR_READ = [  # shell commands that only read the system they reach
    re.compile(
        r"\bgh (pr|issue|run|release|repo|workflow|search|status|label|browse)\s+(view|list|diff|checks|status|watch|download)\b|\bgh search\b"
    ),
    re.compile(
        r"\bkubectl\s+(\S+\s+)*?(get|describe|logs|top|explain|version|config view|api-resources|auth can-i)\b(?![^|;&]*\bexec\b)"
    ),
    re.compile(
        r"\baws\s+\S+\s+(describe-|list-|get-|ls\b)|\baws sts get-caller-identity\b|\baws logs (tail|filter-log-events)\b"
    ),
    re.compile(r"\bhelm\s+(list|ls|status|get|history|show|search)\b"),
]
_CURL_SENDS = re.compile(
    r"(\s-d\b|\s--data|\s-X\s*(POST|PUT|PATCH|DELETE)|--request\s+(POST|PUT|PATCH|DELETE)|\s-F\b|\s--form|\s-T\b|--upload-file)"
)
_GH_API_SENDS = re.compile(r"\s(-X|--method)\s*(POST|PUT|PATCH|DELETE)|\s-(f|F)\s|--field|--raw-field|--input")


def reached(call: Call, ext: External, programs: dict[str, str] | None = None) -> list[tuple[External, bool | None]]:
    """What a call reached outside, part by part, each with whether the rules
    settle it as a write (None: they can't). A shell line's parts are the
    simple commands the rules see reaching out (`programs`: the organization's
    beside the seed list); any other call, or a line only the model saw reach
    out (`ext` is then its finding), is one part."""
    if call.action == "shell":
        parts = [(part, _settled_part(seg, part)) for part, seg in each(command_of(call), programs)]
        return parts or [(ext, None)]
    if ext.kind == "web":
        return [(ext, False)]  # a web fetch or search: a read
    if ext.kind.startswith("mcp:"):
        verb = re.split(r"(?<=[a-z0-9])(?=[A-Z])|[_\-]", ext.detail)[0].lower()
        return [(ext, False if verb in _READ_VERBS else True if verb in _WRITE_VERBS else None)]
    return [(ext, None)]


def write_settled(call: Call, ext: External, programs: dict[str, str] | None = None) -> bool | None:
    """Whether a recorded call wrote, when rules can tell; None leaves it to
    the model. Any part that writes makes it a write, and only when every
    part is a settled read is it a read."""
    verdicts = [v for _, v in reached(call, ext, programs)]
    return True if True in verdicts else False if all(v is False for v in verdicts) else None


def write_guess(call: Call, ext: External, programs: dict[str, str] | None = None) -> bool:
    """The rules' guess when nothing settles it: whether any part looks like
    a write (for a line only the model saw reach out, what it said)."""
    return any(part.write for part, _ in reached(call, ext, programs))


def written(call: Call, ext: External, programs: dict[str, str] | None = None) -> list[External]:
    """The parts a call that wrote may have written to: every part not
    settled as a read (an unsettled one beside a settled write may have
    written too); every part when all are (the model said it wrote)."""
    parts = reached(call, ext, programs)
    return [p for p, v in parts if v is not False] or [p for p, _ in parts]


def _settled_part(cmd: str, ext: External) -> bool | None:
    """One simple command that reaches outside, as `write_settled` judges it."""
    if ext.kind == "registry":
        return False  # a package lookup
    if (
        ext.kind in ("local-db-read", "local-db-write", "db")
        and not ext.write
        and re.search(r"\b(select|\\d|explain|show)\b", cmd, re.I)
    ):
        return False  # a query the SQL write pattern did not flag
    if ext.kind == "http" and re.search(r"\b(curl|wget|http)\b", cmd) and not _CURL_SENDS.search(cmd):
        return False
    if re.search(r"\bgh api\b", cmd) and not re.search(r"\bgh (pr|issue) (create|merge|close|comment|edit)", cmd):
        return bool(_GH_API_SENDS.search(cmd))
    if ext.write and re.search(
        r"\bgit push\b|\bgh (pr|issue|release) (create|merge|close|comment|edit|delete)\b|"
        r"\bkubectl\s+(\S+\s+)*?(apply|delete|rollout|scale|patch|edit|create|replace|set|annotate|label)\b",
        cmd,
    ):
        return True
    if any(p.search(cmd) for p in _CLEAR_READ) and not ext.write:
        return False
    return None


def unclear_writes(calls: list[Call], programs: dict[str, str] | None = None) -> list[Call]:
    """The recorded calls whose write the rules can't settle."""
    out = []
    for call in calls:
        ext = rules.outside(call.name, call.action, command_of(call), programs)
        if ext and call.id and not handles_credentials(call) and write_settled(call, ext, programs) is None:
            out.append(call)
    return out


# --- asking the model ----------------------------------------------------------------------

SYSTEM = """You review shell commands from a recorded session of a coding agent. Each command may later be replayed in a sandbox that has only the project's code: the session's repository checkout at its commit, and the files the session itself wrote. The sandbox has no network, no databases, no running services, and none of the developer's other files: nothing under their home folders (such as ~/.claude, ~/.codex, ~/.tuneloop, ~/Downloads), no other repositories.

For each command, decide whether its output depends on something the sandbox will not have, or whether it changed such a thing. Read the code it runs (inline, or the script source given) and the start of its output.

outside is true when the command read from or wrote to any of:
- a database: a local database file (SQLite, DuckDB) or a database server (Postgres, MySQL, Redis), however it is reached: a CLI, a driver, an ORM, or the project's own code opening its store or its configured database;
- the network: HTTP APIs, cloud SDKs (AWS, GCP), model APIs, GitHub, package registries;
- a local service: a server on localhost or in a container;
- files outside the project: anything under the developer's home folders, another repository, or a path the session did not create and that is not in the checkout.

outside is false when the command only works on the project's own files or on files the session wrote, or only computes: text edits and file rewrites, parsing, code generation, tests and builds of the project. Code that merely mentions a URL, a model name, SQL or a home path inside a string it edits, prints or writes is not outside.

When outside, give the kind of system (local-db, db, http, model-api, cloud, github, registry, local-service, outside-files; the one the output depends on most), whether the command changed it (write), and name what it reached in a few words (e.g. "~/.tuneloop/tuneloop.sqlite", "the prod Postgres via DATABASE_URL", "~/.claude/projects transcripts", "api.github.com"). When not outside, kind is none.

Also give programs: the command-line programs through which it reached that system, each named exactly as the command or the code it runs names it: the command's own program (bq, snowsql, vault) or one its code starts as a subprocess (kubectl from subprocess.run). Leave it empty when it reached the system through a library, an SDK or a driver in the code, when it only read or wrote files, and when not outside. Never name an interpreter, a shell, a build tool or a package manager."""

TOOL = {
    "name": "classify_calls",
    "description": "One finding per command.",
    "input_schema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["calls"],
        "properties": {
            "calls": {
                "type": "array",
                "items": {
                    "type": "object",
                    "additionalProperties": False,
                    "required": ["id", "outside", "kind", "write", "what", "why", "programs"],
                    "properties": {
                        "id": {"type": "string"},
                        "outside": {"type": "boolean"},
                        "kind": {"type": "string", "enum": ["none", *KINDS]},
                        "write": {"type": "boolean"},
                        "what": {
                            "type": "string",
                            "description": "What it reached, in a few words; empty when not outside.",
                        },
                        "why": {"type": "string", "description": "One sentence: what in the code or output shows it."},
                        "programs": {
                            "type": "array",
                            "items": {"type": "string"},
                            "description": "The programs it reached that system through, as the call names them.",
                        },
                    },
                },
            }
        },
    },
}

WRITE_SYSTEM = """You review calls from a recorded session of a coding agent, each of which reached an outside system (a database, a cluster, GitHub, an HTTP API, an MCP server such as Jira or a browser). For each, say whether it changed that system or only read from it.

write is true when the call created, updated, deleted, moved, sent, posted, deployed, restarted, scaled or migrated anything there, or clicked, typed or navigated in a browser. write is false when it only read, listed, queried, searched, previewed, downloaded or checked status, or was a dry run or a help text. A command that runs something remotely (kubectl exec, ssh, docker exec) is a write when what it runs changes something. Judge from the call and the start of its output."""

WRITE_TOOL = {
    "name": "judge_writes",
    "description": "One judgment per call.",
    "input_schema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["calls"],
        "properties": {
            "calls": {
                "type": "array",
                "items": {
                    "type": "object",
                    "additionalProperties": False,
                    "required": ["id", "write", "why"],
                    "properties": {"id": {"type": "string"}, "write": {"type": "boolean"}, "why": {"type": "string"}},
                },
            }
        },
    },
}


def _card(i: int, c: dict) -> str:
    call = c["call"]
    workdir = call.input.get("workdir") if isinstance(call.input, dict) else None
    parts = [
        f"### Command {i} (id {call.id}){' (it failed)' if call.is_error else ''}",
        f"Ran in: {workdir or '(the session folder)'}",
        "```",
        _clip(c["command"], CLIP_COMMAND),
        "```",
    ]
    for path, src in c["scripts"].items():
        parts += [f"Source of {path}, as the session wrote it:", "```", _clip(src, CLIP_SCRIPT), "```"]
    if c["paths"]:
        parts.append(
            "Paths it names outside the project's checkout (not written by the session): " + ", ".join(c["paths"][:10])
        )
    parts += ["Output (start):", "```", _clip(call.result or "(no output)", CLIP_OUT), "```"]
    return rules.redact("\n".join(parts))


def _context(project: Project) -> str:
    return (
        f"The session's project: {project.repo}. The project's checkout (the sandbox has it, with its files): "
        f"{', '.join(project.roots)}. Paths inside it are the project's."
    )


def _class_row(call_id: str, f: dict, text: str = "") -> dict:
    """A finding as stored. Its programs are only those `text` (the command and the code it runs) names, of a
    call found reaching another machine, none of them this machine's own."""
    kind = f.get("kind") if f.get("outside") else "none"
    stored = (
        ("local-db-write" if f.get("write") else "local-db-read") if kind == "local-db" else KINDS.get(kind) or "none"
    )
    outside = bool(f.get("outside")) and stored != "none"
    named = f.get("programs") if outside and stored in REMOTE and isinstance(f.get("programs"), list) else []
    return {
        "tool_id": call_id,
        "outside": outside,
        "kind": stored,
        "write": bool(f.get("write")),
        "what": f.get("what") or "",
        "why": f.get("why") or "",
        "programs": sorted(
            {
                p
                for p in named
                if isinstance(p, str)
                and reach.PROGRAM.match(p)
                and p not in reach.LOCAL_PROGRAMS
                and p not in reach.INTERPRETERS
                and p not in reach.REGISTRY
                and re.search(rf"(?<![\w.-]){re.escape(p)}(?![\w-])", text)
            }
        ),
    }


LEFT_OUT = "the model's answer left it out"


def _ask_batches(found: Found, batches: list[list], ask, decline_row) -> list[dict]:
    """Each batch's answers. The calls an answer leaves out are asked again
    together, then alone; a batch the model declines is asked one call at a
    time. A call it still declines alone gets `decline_row`, so it is not
    asked again. A batch with no answer, or a call still unanswered when asked
    alone, is a failure: asked again next time."""
    rows = []
    for batch in batches:
        answers: dict[str, dict] = {}
        errors: dict[str, str] = {}  # a call asked alone that got no answer, and why
        try:
            answers = ask(batch)
        except Declined:
            pass  # each call is asked alone below
        except ModelError as e:
            found.failed.append(f"{len(batch)} calls: {e}"[:300])
            continue
        else:
            left = [x for x in batch if _id(x) not in answers]
            if len(left) > 1:
                try:
                    answers.update(ask(left))
                except ModelError:
                    pass  # each is asked alone below
        for one in batch:
            if _id(one) in answers:
                continue
            try:
                answers.update(ask([one]))
            except Declined:
                answers[_id(one)] = decline_row(one)
            except ModelError as e:
                errors[_id(one)] = str(e)
        rows += [answers[_id(x)] for x in batch if _id(x) in answers]
        found.failed += [f"{_id(x)}: {errors.get(_id(x), LEFT_OUT)}"[:300] for x in batch if _id(x) not in answers]
    return rows


def _id(item) -> str:
    return item["call"].id if isinstance(item, dict) else item.id


def classify(model, project: Project, calls: list[Call], classified: set[str], judged: set[str]) -> Found:
    """Ask the model about the calls not yet asked about: which reached
    outside (`classified` are done), and which wrote (`judged` are done)."""
    found = Found()

    def asked(system, context, prompt, tool, max_tokens):
        answer = model.structured(system, context, prompt, tool, effort="low", max_tokens=max_tokens)
        found.usage = found.usage.add(answer.usage)
        return answer.data.get("calls") or []

    def ask_outside(batch):
        cards = "\n\n".join(_card(i + 1, c) for i, c in enumerate(batch))
        texts = {c["call"].id: "\n".join([c["command"], *c["scripts"].values()]) for c in batch}
        got = asked(
            SYSTEM,
            [_context(project)],
            f"{cards}\n\nCall classify_calls, answering with each command's id.",
            TOOL,
            8000,
        )
        return {
            f["id"]: _class_row(f["id"], f, texts.get(f["id"], "")) for f in got if isinstance(f, dict) and "id" in f
        }

    def ask_writes(batch):
        cards = "\n\n".join(
            rules.redact(
                f"### Call {i + 1} (id {c.id}){' (it failed)' if c.is_error else ''}\n"
                f"{c.name}: {_clip(command_of(c) if c.action == 'shell' else json.dumps(c.input), CLIP_COMMAND)}\n"
                f"Output (start):\n{_clip(c.result or '(no output)', 1500)}"
            )
            for i, c in enumerate(batch)
        )
        got = asked(WRITE_SYSTEM, [], f"{cards}\n\nCall judge_writes, answering with each call's id.", WRITE_TOOL, 4000)
        return {
            f["id"]: {"tool_id": f["id"], "write": bool(f.get("write")), "why": f.get("why") or ""}
            for f in got
            if isinstance(f, dict) and "id" in f
        }

    todo = [c for c in candidates(calls, project) if c["call"].id not in classified]
    found.classes = _ask_batches(
        found,
        [todo[i : i + BATCH] for i in range(0, len(todo), BATCH)],
        ask_outside,
        lambda c: _class_row(c["call"].id, {"why": "the model declined to classify it"}),
    )
    unclear = [c for c in unclear_writes(calls, project.programs) if c.id not in judged]
    found.writes = _ask_batches(
        found,
        [unclear[i : i + BATCH * 2] for i in range(0, len(unclear), BATCH * 2)],
        ask_writes,
        lambda c: {
            "tool_id": c.id,
            "why": "the model declined to judge it: the rules' guess",
            "write": write_guess(c, rules.outside(c.name, c.action, command_of(c), project.programs), project.programs),
        },
    )
    return found
