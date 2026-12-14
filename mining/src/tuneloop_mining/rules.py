"""Which recorded calls replay skips, and what it never ships: enterprise's
rules (`mine/snapshot.py`, `overlay.py`, `draft.py`, `external.py`), ported.

  checks       tests, type checks, lint and builds: they write nothing a commit
               tracks, and rerunning them is most of a replay's time
  outside      calls to systems the sandbox can't reach (`reach.py`), and MCP
               and web tools
  credentials  a call that reads a credential store or works on a file named
               like one is skipped; a key-like string anywhere else is redacted
"""

from __future__ import annotations

import json
import os
import re

from . import reach
from .reach import External, segments

# Checks: commands that test, type-check, lint or build, as `_program` leaves them. A flag that writes makes one a
# command again; a formatter is a check only with --check. A script is one by its name (`build:web`), but not one
# named to fix or update (`lint:fix`, `test:update`). pnpm, yarn and bun run a script by its bare name too; npm only
# `test`.
_SCRIPT = r"(test|typecheck|type-check|lint|build|check|tsc)(?![\w:-]*(?:fix|write|update))[\w:-]*"
_CHECK = re.compile(
    r"^(cargo\s+(test|nextest|check|clippy|build|doc|bench|tree|metadata)"
    rf"|npm\s+(test|run\s+{_SCRIPT})|(pnpm|yarn|bun)\s+(run\s+)?{_SCRIPT}"
    r"|(npm|pnpm|yarn|bun)\s+exec\s+(tsc|vitest|jest|eslint)"
    r"|tsc|vitest|jest|mocha|eslint|mypy|pyright|pytest|ruff\s+check|go\s+(test|vet|build)|make\s+(test|check|lint)"
    r"|(vite|next|nuxt|astro)\s+build"
    r"|python3?\s+-m\s+(pytest|unittest|mypy|pyright))\b"
)
_WRITES = re.compile(r"(--fix\b|--write\b|\s-u\b|--update|--accept|\bbless\b|INSTA_UPDATE|INSTA_FORCE_PASS)")
_FORMAT = re.compile(r"^(cargo\s+fmt|prettier|black|ruff\s+format|gofmt|go\s+fmt|rustfmt)\b")
# Runners `_program` passes over: their words, then (their flags that stand alone, their flags that take the next
# word, or `--flag=value`). Any other flag ends the passing over, so the rest stays a command.
_RUNNERS = {
    ("uv", "run"): (
        {"-q", "--quiet", "-v", "--verbose", "--frozen", "--locked", "--no-sync", "--offline", "--isolated"}
        | {"--no-project", "--all-extras", "--no-dev", "--active", "--exact"},
        {"--with", "--project", "--directory", "-p", "--python", "--extra", "--group", "--package", "--env-file"},
    ),
    ("poetry", "run"): ({"-q", "--quiet", "-n", "--no-interaction"}, {"-C", "--directory", "-P", "--project"}),
    ("npx",): ({"-y", "--yes", "--no", "-q", "--quiet", "--no-install", "--prefer-offline"}, {"-p", "--package"}),
    ("bunx",): ({"--bun"}, {"-p", "--package"}),
    ("pnpm", "exec"): ({"-r", "--recursive", "--parallel", "-s", "--silent"}, {"--filter", "-F"}),
    ("pnpm", "dlx"): ({"-s", "--silent"}, {"--package"}),
    ("yarn", "dlx"): ({"-q", "--quiet"}, {"-p", "--package"}),
    ("time",): (set(), set()),
    ("nice",): (set(), {"-n"}),
}
# A package manager's own flags before its script (`pnpm -C web test`), as `_RUNNERS`: the flags go, it stays.
_MANAGER_FLAGS = {
    "pnpm": (
        {"-r", "--recursive", "-s", "--silent", "-w", "--workspace-root", "--parallel", "--stream"},
        {"-C", "--dir", "--filter", "-F"},
    ),
    "yarn": ({"-s", "--silent"}, {"--cwd"}),
    "npm": ({"-s", "--silent", "-ws", "--workspaces"}, {"--prefix", "-w", "--workspace"}),
    "bun": (set(), {"--cwd", "--filter"}),
}
# `NAME=value` before a command, but not one whose value runs a command (`$(…)`, a backtick).
_ASSIGNMENT = re.compile(r"^[A-Za-z_]\w*=(?!.*(\$\(|`))")
_TIMEOUT = re.compile(r"^\d+(\.\d+)?[smhd]?$")
_QUIET = {
    "ls",
    "cat",
    "head",
    "tail",
    "grep",
    "egrep",
    "rg",
    "wc",
    "echo",
    "printf",
    "pwd",
    "which",
    "type",
    "tree",
    "stat",
    "file",
    "du",
    "df",
    "sort",
    "uniq",
    "cut",
    "tr",
    "jq",
    "diff",
    "test",
    "[",
    "true",
    "false",
    "env",
    "printenv",
    "date",
    "whoami",
    "sleep",
    "basename",
    "dirname",
    "realpath",
    "readlink",
    "column",
    "nl",
    "less",
    "more",
    "cd",
    "source",
    ".",
    "export",
    "set",
    "awk",
    "sed",
}
_QUIET_GIT = {
    "status",
    "log",
    "diff",
    "show",
    "rev-parse",
    "remote",
    "ls-files",
    "blame",
    "grep",
    "describe",
    "reflog",
    "shortlog",
    "branch",
}

SECRET_NAME = re.compile(
    r"(^|/)(\.env(\.[^/]*)?|\.npmrc|\.netrc|\.pypirc|\.pgpass|\.git-credentials|\.vault-token"
    r"|[^/]*\.(pem|key|p12|pfx)|id_(rsa|ed25519|ecdsa|dsa)"
    r"|credentials(\.json)?|secrets?(\.[^/]*)?)$",
    re.I,
)
SECRET_TEXT = re.compile(
    r"AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9]{30,}"
    r"|\bgithub_pat_[A-Za-z0-9_]{30,}|\bglpat-[A-Za-z0-9_-]{20,}|\bsk-(ant-)?[A-Za-z0-9_-]{20,}"
    r"|\b[sr]k_live_[A-Za-z0-9]{16,}|\bxox[abprs]-[A-Za-z0-9-]{10,}"
    r"|\bABSK[A-Za-z0-9+/=]{20,}|\bAIza[0-9A-Za-z_-]{35}"
    r"|\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"
    r"|(?<=://)[^\s/:@'\"]+:[^\s/@'\"]+(?=@)"
)
# Reading a credential file (not merely using one: `source .env && psql` is fine), or asking for a token outright.
_CREDENTIAL_FILE = (
    r"((~|\$HOME|/(?:Users|home)/[^/\s]+|/root)/"
    r"\.(aws|ssh|gnupg|docker/config\.json|kube/config|netrc|npmrc|pgpass|git-credentials|vault-token|config/gcloud|azure)\b"
    r"|[^\s'\"]*\.pem\b|\bid_(rsa|ed25519|ecdsa)\b|(^|[\s/'\"])(\.env(\.[\w.-]+)?|\.git-credentials)\b)"
)
_READS_CREDENTIALS = re.compile(
    r"\b(cat|head|tail|less|more|bat|grep|egrep|rg|jq|cp|base64|xxd|od|strings|ls|find|stat|mdfind)"
    r"\b[^|;&\n]*" + _CREDENTIAL_FILE
)
_CREDENTIAL_PATH = re.compile(_CREDENTIAL_FILE)  # a file tool's own path: no command reads it
_ASKS_FOR_TOKENS = re.compile(
    r"\b(gh auth token|aws sts get-session-token|aws configure (get|list|export-credentials)|"
    r"aws sso get-role-credentials|security find-(generic|internet)-password|"
    r"gcloud auth (?:application-default )?print-(?:access|identity)-token|"
    r"az account get-access-token|vault (?:read|kv get|print token)|"
    r"kubectl\b[^|;&\n]*\bget secrets?|printenv)\b|"
    r"(^|[;&|]\s*)env\s*($|[|;&])",
    re.M,
)
_MCP_LOCAL = ("mcp__node_repl__",)

# What Claude Code's EnterWorktree says when it made a worktree: its folder and branch. Claude Code quotes both, curly
# (`at “/r/.claude/worktrees/x” on branch “worktree-x”.`); older text had none.
WORKTREE_CREATED = re.compile(r"Created worktree at [“\"']?(\S+?)[”\"']? on branch [“\"']?(\S+?)[”\"']?\.(?:\s|$)")

# Agents whose shell doesn't keep a `cd` from one command to the next.
FRESH_SHELL = {"opencode", "Anthropic", "codex", "antigravity"}
# The zsh options an agent runs each line with, beyond zsh's own defaults: Claude Code's wrapper sets these and leaves
# `nomatch` on (2.1.326, `setopt` before its `eval`).
ZSH_OPTIONS = {"claude-code": "NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL NO_BRACE_CCL NO_MAGIC_EQUAL_SUBST"}
# What Claude Code adds to a command's result when it put the shell back in the session's folder (the line left it
# outside the session's folders): a line of its own, at the end but for notes of its own ("[This command modified …]").
# A file the command printed can quote the words too, mid-line.
_CWD_RESET = re.compile(r"^Shell cwd was reset to (/.*?)[ \t]*$", re.M)


def cwd_reset(result: str | None) -> str | None:
    """The folder a command's result says the harness put the shell back in after it; None if it says none."""
    found = _CWD_RESET.findall(result or "")
    return found[-1] if found else None


_GIT_TAKES_VALUE = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"}
# What the shell expands in a path that the recording doesn't say: a variable (`$w`, `${w}`), a command's output
# (`$(…)`, a backtick).
_EXPANDED = re.compile(r"[$`]")


def folders(cmd: str, here: str | None, home: str | None = None) -> list[tuple[str, str | None]]:
    """Where a shell line goes, in order: `("cd", folder)` for each `cd` or `pushd`, and `("git <subcommand>",
    folder)` for each git command, at the folder it runs in (its own `-C`s). Each is resolved from where the one
    before it went, from `here`: `~` and `$HOME` are `home`, a relative path is from there. The folder is None where
    it isn't known: a path the shell expands otherwise (`git -C $w`), or a relative one after a move to such a path
    (`cd $w && git -C ../x`) or from a `here` of None."""
    return [(what, at) for what, at, _ in _went(cmd, here, home)]


def _went(cmd: str, here: str | None, home: str | None) -> list[tuple[str, str | None, list[str]]]:
    """`folders`, with each git command's words after its subcommand."""
    out = []
    for seg in segments(cmd):
        w = words(seg)
        if w[:1] in (["cd"], ["pushd"]) and len(w) > 1 and w[1] != "-":
            here = _resolved(w[1], here, home)
            out.append(("cd", here, []))
        elif w[:1] == ["git"]:
            at, i = here, 1
            while i < len(w) and w[i].startswith("-"):
                if w[i] == "-C" and i + 1 < len(w):
                    at = _resolved(w[i + 1], at, home)
                i += 2 if w[i] in _GIT_TAKES_VALUE else 1
            out.append((f"git {w[i] if i < len(w) else ''}".strip(), at, w[i + 1 :]))
    return out


def worktree_adds(cmd: str, here: str | None, home: str | None = None) -> list[str]:
    """The folders a shell line's `git worktree add`s make, each resolved from where its git runs (`folders`)."""
    out = []
    for what, at, args in _went(cmd, here, home):
        if what != "git worktree" or args[:1] != ["add"]:
            continue
        rest, positional = args[1:], []
        while rest:
            x, rest = rest[0], rest[1:]
            if x in ("-b", "-B", "--reason"):
                rest = rest[1:]
            elif not x.startswith("-"):
                positional.append(x)
        if positional and (made := _resolved(positional[0], at, home)):
            out.append(made)
    return out


def _resolved(path: str, here: str | None, home: str | None) -> str | None:
    if home:
        path = re.sub(r"^(~|\$HOME|\$\{HOME\})(?=/|$)", home, path)
    if _EXPANDED.search(path) or (here is None and not path.startswith("/")):
        return None
    return os.path.normpath(os.path.join(here or "/", path))


def words(segment: str) -> list[str]:
    """A simple command's words, quotes removed; an unbalanced quote keeps the rest."""
    out, cur, quote, started = [], [], None, False
    for ch in segment:
        if quote:
            if ch == quote:
                quote = None
            else:
                cur.append(ch)
        elif ch in "'\"":
            quote, started = ch, True
        elif ch.isspace():
            if cur or started:
                out.append("".join(cur))
                cur, started = [], False
        else:
            cur.append(ch)
    if cur or started:
        out.append("".join(cur))
    return out


def _past_flags(ws: list[str], alone: set[str], valued: set[str]) -> list[str]:
    """`ws` from its first word that isn't one of these flags (`valued` ones with their values)."""
    while ws and ws[0].startswith("-"):
        if ws[0] in alone or (ws[0].partition("=")[0] in valued and "=" in ws[0]):
            ws = ws[1:]
        elif ws[0] in valued:
            ws = ws[2:]
        else:
            break
    return ws


def _program(ws: list[str]) -> list[str]:
    """A simple command's words from the program it runs, past what only sets up the run (AL-282): `NAME=value`s,
    `env` with arguments, `timeout <n>`, a runner and its flags (`uv run -q`, `npx --yes`), a package manager's
    flags before its script (`pnpm -C web`), `cargo +<toolchain>`. A flag none of them is known to take stops it
    there, so what it can't read is no program it knows."""
    while True:
        was = ws
        while ws and _ASSIGNMENT.match(ws[0]):
            ws = ws[1:]
        if ws[:1] == ["env"] and len(ws) > 1:  # `env` alone prints the environment: a read
            ws = ws[1:]
        elif ws[:1] == ["timeout"] and len(ws) > 2 and _TIMEOUT.match(ws[1]):
            ws = ws[2:]
        elif lead := next((k for k in _RUNNERS if tuple(ws[: len(k)]) == k and len(ws) > len(k)), None):
            ws = _past_flags(ws[len(lead) :], *_RUNNERS[lead])
        elif ws[:1] and ws[0] in _MANAGER_FLAGS:
            ws = ws[:1] + _past_flags(ws[1:], *_MANAGER_FLAGS[ws[0]])
        elif ws[:1] == ["cargo"] and len(ws) > 1 and ws[1].startswith("+"):
            ws = ws[:1] + ws[2:]
        if ws == was:
            return ws


def _part(seg: str) -> str:
    """One part of a shell line: `check`, `quiet` (reads only) or `other`
    (anything that may write: a redirect other than to /dev or /tmp, `sed -i`,
    a fixing or updating flag), by the program it runs (`_program`)."""
    if (
        _WRITES.search(seg)
        or re.search(r"(?<![0-9&])>>?\s*(?!/dev/|/tmp/|&)\S", seg)
        or re.search(r"\bsed\s+-i|\btee\b", seg)
    ):
        return "other"
    ws = _program(words(seg))
    if not ws:
        return "quiet"
    text = " ".join(ws)
    if _CHECK.match(text) or (_FORMAT.match(text) and "--check" in ws):
        return "check"
    if (
        ws[0] == "git"
        and len(ws) > 1
        and ws[1] in _QUIET_GIT
        and not (ws[1] == "branch" and len(ws) > 2 and not ws[2].startswith("-"))
    ):
        return "quiet"
    return "quiet" if ws[0] in _QUIET else "other"


def may_write(seg: str) -> bool:
    """One part of a shell line that may write: neither a check nor a read."""
    return _part(seg) == "other"


def only_checks(cmd: str) -> bool:
    """Every part of a shell line is a check or reads only, and one is a check."""
    parts = [_part(seg) for seg in segments(cmd)]
    return "check" in parts and "other" not in parts


def without_checks(cmd: str) -> str:
    """A line with its checks made `true`: `chmod +x s.sh && cargo build` runs
    the chmod only. Only for a line that succeeded, when every check in it
    passed or its status didn't decide the line's."""
    out = cmd
    for seg in segments(cmd):
        if _part(seg) == "check" and seg.strip() in out:
            out = out.replace(seg.strip(), "true", 1)
    return out


def reads_secrets(text: str, path: str = "") -> bool:
    """A command or input that reads a credential store or asks for a token,
    or a file named like a credential or kept in a credential store."""
    return bool(
        _READS_CREDENTIALS.search(text)
        or _ASKS_FOR_TOKENS.search(text)
        or (path and (SECRET_NAME.search(path) or _CREDENTIAL_PATH.search(path)))
    )


def redact(value):
    """Every string with what looks like a key or token replaced, so no
    credential reaches a sandbox or comes back from one."""
    if isinstance(value, str):
        return SECRET_TEXT.sub(lambda m: m.group(0)[:3] + "-REDACTED", value)
    if isinstance(value, list):
        return [redact(v) for v in value]
    if isinstance(value, dict):
        return {k: redact(v) for k, v in value.items()}
    return value


def outside(
    name: str,
    action: str,
    command: str | None,
    programs: dict[str, str] | None = None,
    tool_input: dict | str | None = None,
) -> External | None:
    """A call to a system the sandbox can't reach: an MCP server's tool, the
    web, or a shell command `reach.py` says goes out (`programs`: the ones
    classify-calls named for the organization, beyond its seed list)."""
    if name.startswith("mcp__") and not name.startswith(_MCP_LOCAL):
        server, _, tool = name[5:].partition("__")
        spaced = re.sub(r"(?<=[a-z0-9])(?=[A-Z])|_", " ", tool)
        return External(
            f"mcp:{server}", tool, bool(reach.WRITE_HINT.search(spaced)) or tool.startswith(("create", "add"))
        )
    if name == "call_mcp_tool" and isinstance(tool_input, dict):
        server, tool = str(tool_input.get("ServerName") or ""), str(tool_input.get("ToolName") or "")
        if server and tool:
            spaced = re.sub(r"(?<=[a-z0-9])(?=[A-Z])|_", " ", tool)
            return External(
                f"mcp:{server}", tool, bool(reach.WRITE_HINT.search(spaced)) or tool.startswith(("create", "add"))
            )
    if name.startswith("mcp_") and not name.startswith("mcp__"):
        server, _, tool = name[4:].partition("_")
        if server and tool:
            spaced = re.sub(r"(?<=[a-z0-9])(?=[A-Z])|_", " ", tool)
            return External(
                f"mcp:{server}", tool, bool(reach.WRITE_HINT.search(spaced)) or tool.startswith(("create", "add"))
            )
    if name in ("WebFetch", "WebSearch", "webfetch", "websearch", "web__run") or action == "web":
        return External("web", name, False)
    if action != "shell" or not command:
        return None
    return reach.shell(command, programs)


def as_json(value) -> str:
    return value if isinstance(value, str) else json.dumps(value)
