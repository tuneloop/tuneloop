"""
What a shell command reaches beyond the replay sandbox, by rules: the ones mining records a session's outside calls
by (`rules.py`) and the ones the environment agent will settle a replay's commands by. One
copy, so the two never disagree about what a command runs: a command is split into its simple commands at `&&`,
`||`, `|`, `;` and newlines outside quotes, and a heredoc's body is text, not commands (`git commit -F- <<EOF` with
"docker" in its message runs git, and `python3 - <<EOF` runs python, not the lines of its script).

Standard library only: the environment agent's sidecar imports it as a file of its own (/env/reach.py).

Ported unchanged from tuneloop-enterprise's `eval/taskreplay/reach.py`.
"""

from __future__ import annotations

import re
import shlex
from collections.abc import Iterator
from dataclasses import dataclass


@dataclass
class External:
    kind: str  # db | infra | http | github | jira | web | registry | mcp:<server> | local-db-read | local-db-write | local
    detail: str  # the binary, MCP tool or web tool
    write: bool  # changes the outside system (the environment agent refuses these)


# binary -> kind
NETWORK_BINARIES = {
    "psql": "db",
    "pg_dump": "db",
    "pg_restore": "db",
    "mysql": "db",
    "redis-cli": "db",
    "clickhouse-client": "db",
    "mongosh": "db",
    "kubectl": "infra",
    "helm": "infra",
    "aws": "infra",
    "gcloud": "infra",
    "az": "infra",
    "modal": "infra",
    "ssh": "infra",
    "scp": "infra",
    "terraform": "infra",
    "flyctl": "infra",
    "curl": "http",
    "wget": "http",
    "http": "http",
    "httpie": "http",
    "gh": "github",
    "acli": "jira",
    "jira": "jira",
}
GIT_REMOTE = {"push", "pull", "fetch", "clone", "ls-remote"}
WRITE_HINT = re.compile(
    r"\b(create|transition|edit|update|delete|remove|apply|push|merge|close|comment|post|put|patch|insert|drop|"
    r"deploy|rollout|scale|restart|upload)\b|-X\s*(POST|PUT|PATCH|DELETE)|--request\s+(POST|PUT|PATCH|DELETE)",
    re.I,
)
LOCAL_HOST = re.compile(r"^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal)$", re.I)
URL_HOST = re.compile(r"https?://([^/:\s'\"]+)")
_BARE_LOCAL = re.compile(r"(?<![\w.])(localhost|127\.0\.0\.1|0\.0\.0\.0)(?=[:/\s]|$)")  # curl localhost:8000/x
_DB_HOST = re.compile(r"(?:-h\s*|--host[= ])([\w.-]+)|://[^@/\s]*@([\w.-]+)")
_ENV_ASSIGN = re.compile(r"^\w+=")
_DB_CLIENT = re.compile(r"\b(psql|sqlite3|mysql|redis-cli|clickhouse-client|mongosh)\b")
_SQL_WRITE = re.compile(
    r"\b(INSERT\s+INTO|UPDATE\s+[\w.\"]+\s+SET|DELETE\s+FROM|CREATE\s+(TABLE|INDEX|SCHEMA|DATABASE|EXTENSION|VIEW)|"
    r"ALTER\s+TABLE|DROP\s+(TABLE|INDEX|SCHEMA|DATABASE|VIEW)|TRUNCATE|COPY\s+[\w.]+\s+FROM)\b",
    re.I,
)
MIGRATION = re.compile(
    r"\b(pnpm|npm|yarn)\s+(run\s+)?migrate\b|\balembic\s+upgrade\b|\bprisma\s+migrate\b|\bknex\s+migrate\b|"
    r"\bdb:migrate\b|\bpg_restore\b|\bpsql\b[^|;&]*\s-f\s|\bcompose\s+(run|up)\b[^|;&]*\bmigrate\b"
)
# package managers' registry lookups (installs change the sandbox, so they are not calls to answer)
REGISTRY = {
    "npm": {"view", "info", "show", "v", "search", "outdated", "dist-tag"},
    "pnpm": {"view", "info", "outdated", "search"},
    "yarn": {"info", "npm", "outdated"},
    "bun": {"pm"},
    "pip": {"index", "download"},
    "pip3": {"index", "download"},
    "cargo": {"search", "info"},
    "gem": {"search", "info"},
}

# code runs: an interpreter or a project runner; runs of the project's own tooling answer from the code
INTERPRETERS = {"python", "python3", "node", "tsx", "ts-node", "deno", "bun", "ruby", "perl", "php", "Rscript"}
RUNNERS = {
    ("uv", "run"),
    ("poetry", "run"),
    ("pnpm", "exec"),
    ("pnpm", "tsx"),
    ("pnpm", "dlx"),
    ("npm", "exec"),
    ("yarn", "tsx"),
    ("go", "run"),
    ("cargo", "run"),
    ("bundle", "exec"),
}
TOOLING = re.compile(
    r"\b(pytest|vitest|jest|mocha|unittest|tsc|eslint|prettier|ruff|mypy|black|biome|playwright|"
    r"(pip|uv) (install|sync|add)|(npm|pnpm|yarn) (ci|i|install|add|build|test|run (build|test|lint|typecheck)))\b"
)
CODE_FILE = re.compile(r"[\w./~$-]+\.(?:py|mjs|cjs|js|ts|tsx|rb|sh|pl)\b")

# A program's name, as a file in the replay's /tr/bin may have it.
PROGRAM = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.+-]*$")
# Programs that work on this machine: a shell's own words, file and text tools, editors, toolchains, builds,
# package managers, containers, and the harnesses a replay runs. Never asked about as a program the rules don't
# know, never one an outside call reached through, never given a stand-in (AL-236).
LOCAL_PROGRAMS = frozenset(
    """
    cd pushd popd export unset set source . eval exec echo printf read test [ [[ true false : for while until if
    then else elif fi do done case esac function select in { } local declare typeset readonly alias unalias type
    command builtin hash which whence where trap wait kill killall jobs fg bg disown return exit shift getopts
    ulimit umask history let break continue sleep nohup timeout nice time env sudo xargs watch yes seq
    sh bash zsh fish dash
    ls cat head tail less more grep egrep fgrep rg ag ack find fd sed awk gawk cut sort uniq wc tr tee touch mkdir
    rmdir rm cp mv ln chmod chown pwd date basename dirname realpath readlink stat file du df diff cmp comm paste
    join column nl od xxd hexdump strings tar gzip gunzip zip unzip xz bzip2 zcat base64 md5 md5sum sha1sum
    sha256sum shasum cksum jq yq printenv uname whoami id hostname ps top htop pgrep pkill lsof tree tput clear
    man open pbcopy pbpaste mktemp install truncate split fold fmt expand iconv envsubst rev tac shuf bc expr
    numfmt patch osascript say afplay sips plutil xattr defaults mdfind launchctl caffeinate
    vi vim nvim nano emacs code cursor
    git make cmake ninja just bazel docker docker-compose podman colima
    npm npx pnpm pnpx yarn bun bunx node deno tsc tsx ts-node vite next corepack nvm
    python python3 pip pip3 pipx uv uvx poetry pytest ruff mypy black isort flake8 pylint pyenv
    cargo rustc rustup rustfmt go gofmt java javac mvn gradle kotlin dotnet swift xcodebuild xcrun clang gcc g++ cc
    ruby gem bundle rake rails perl php composer Rscript
    eslint prettier vitest jest mocha playwright biome shellcheck shfmt protoc buf
    sqlite3 brew apt apt-get dpkg asdf mise direnv hyperfine entr fswatch ffmpeg pandoc
    claude codex opencode pi agy
    """.split()
)

_HEREDOC = re.compile(r"<<-?\s*(['\"]?)(\w+)\1")
# What runs the program after it: a wrapper, or a shell word that opens a loop's or a condition's body
# (`while true; do kubectl get pods; done` runs kubectl).
_WRAPS = ("sudo", "env", "time", "exec", "npx", "uvx", "do", "then", "else", "elif", "if", "while", "until", "!")


def segments(cmd: str) -> list[str]:
    """The simple commands of a shell line, split at `&&`, `||`, `|`, `;` and newlines
    outside quotes; a heredoc's body is text, not commands, and is left out."""
    out, cur, quote, i, n = [], [], None, 0, len(cmd)
    pending: list[str] = []  # heredoc delimiters whose bodies start at the next newline
    while i < n:
        ch = cmd[i]
        if quote:
            if ch == "\\" and quote == '"' and i + 1 < n:
                cur.append(cmd[i : i + 2])
                i += 2
                continue
            if ch == quote:
                quote = None
            cur.append(ch)
            i += 1
            continue
        if ch in "'\"":
            quote = ch
        elif ch == "\\" and i + 1 < n:
            cur.append(cmd[i : i + 2])
            i += 2
            continue
        elif ch == "<" and (m := _HEREDOC.match(cmd, i)):
            pending.append(m.group(2))
        elif ch == "\n" and pending:
            out.append("".join(cur))
            cur = []
            for word in pending:  # skip each body up to its delimiter line
                end = re.compile(rf"^[ \t]*{re.escape(word)}[ \t]*$", re.M).search(cmd, i + 1)
                i = end.end() if end else n
            pending = []
            continue
        if ch == "\n" or ch == ";" or ch == "|" or (ch == "&" and cmd[i + 1 : i + 2] == "&"):
            out.append("".join(cur))
            cur = []
            i += 2 if cmd[i : i + 2] in ("&&", "||") else 1
            continue
        cur.append(ch)
        i += 1
    out.append("".join(cur))
    return [x for x in out if x.strip()]


def substitutions(cmd: str) -> list[str]:
    """The commands inside `$(…)` and backticks (outside single quotes and heredoc bodies), which `segments` keeps
    inside the word they stand in: `echo "$(curl -s https://x)"` runs curl."""
    text = "\n".join(segments(cmd))
    out, quote, i, n = [], None, 0, len(text)
    while i < n:
        ch = text[i]
        if quote == "'":
            quote = None if ch == "'" else quote
            i += 1
            continue
        if ch == "'" and quote is None:
            quote = "'"
        elif ch == "\\":
            i += 2
            continue
        elif ch == "$" and text[i + 1 : i + 2] == "(" and text[i + 2 : i + 3] != "(":
            depth, j = 1, i + 2
            while j < n and depth:
                depth += {"(": 1, ")": -1}.get(text[j], 0)
                j += 1
            out.append(text[i + 2 : j - 1])
            out += substitutions(text[i + 2 : j - 1])
            i = j
            continue
        elif ch == "`":
            j = text.find("`", i + 1)
            if j < 0:
                break
            out.append(text[i + 1 : j])
            i = j + 1
            continue
        i += 1
    return [x for x in out if x.strip()]


def binaries(cmd: str) -> list[tuple[str, str]]:
    """(binary, the command segment it starts) for each command in a shell line (a heredoc's body is text, not
    commands: `http = "1"` in a Cargo.toml written by `cat <<EOF` is no HTTPie call)."""
    out = []
    for seg in segments(cmd):
        try:
            words = shlex.split(seg, comments=True)
        except ValueError:
            words = seg.split()
        while words and (_ENV_ASSIGN.match(words[0]) or words[0] in _WRAPS):
            words = words[1:]
        if words:
            out.append((words[0].rsplit("/", 1)[-1], " ".join(words)))
    return out


def runs_code(cmd: str) -> bool:
    """It runs a script or inline code through an interpreter or a project runner (the project's own tests,
    builds and installs excepted)."""
    if TOOLING.search(cmd):
        return False
    for binary, seg in binaries(cmd):
        words = seg.split()
        if binary in INTERPRETERS or (binary, words[1] if len(words) > 1 else "") in RUNNERS:
            return True
    return False


def _local_db(seg: str) -> External | None:
    """A local database call: a write (SQL that changes data or schema, a migration) or a read."""
    if MIGRATION.search(seg):
        return External("local-db-write", "migration", True)
    client = _DB_CLIENT.search(seg)
    if not client:
        return None
    if _SQL_WRITE.search(seg):
        return External("local-db-write", client.group(1), True)
    return External("local-db-read", client.group(1), False)


def each(cmd: str, programs: dict[str, str] | None = None) -> Iterator[tuple[External, str]]:
    """(what it reaches, the segment) for each of a command's simple commands that reaches something outside the
    sandbox by the rules, in order (a migration first, as the whole line). `programs`: {binary: kind} beyond
    NETWORK_BINARIES, the ones classify-calls named for the organization (AL-236). Their calls reach outside
    whatever host flags they take, which only the seed list's database clients are read for."""
    programs = programs or {}
    if MIGRATION.search(cmd):
        yield External("local-db-write", "migration", True), cmd
    for binary, seg in binaries(cmd):
        if binary == "git":
            words = seg.split()
            if len(words) > 1 and words[1] in GIT_REMOTE:
                yield External("github", f"git {words[1]}", words[1] == "push"), seg
            continue
        if binary in ("docker", "docker-compose", "sqlite3"):
            yield _local_db(seg) or External("local", binary, False), seg
            continue
        words = seg.split()
        if binary in REGISTRY and len(words) > 1 and words[1] in REGISTRY[binary]:
            yield External("registry", f"{binary} {words[1]}", False), seg  # a package registry lookup
            continue
        kind = NETWORK_BINARIES.get(binary) or programs.get(binary)
        if kind == "http" or kind == "db" and binary in NETWORK_BINARIES:
            hosts = (
                (URL_HOST.findall(seg) or _BARE_LOCAL.findall(seg))
                if kind == "http"
                else [a or b for a, b in _DB_HOST.findall(seg)]
            )
            if not hosts and kind == "db" or hosts and all(LOCAL_HOST.match(h) for h in hosts):
                yield (_local_db(seg) if kind == "db" else None) or External("local", binary, False), seg
                continue
        if kind:
            # a gh read (pr view, api GET) vs a gh write (pr create, pr merge, api -X POST)
            yield (
                External(
                    kind,
                    binary,
                    bool(WRITE_HINT.search(seg)) and not re.search(r"\b(view|list|diff|status|checks|get)\b", seg),
                ),
                seg,
            )


def shell(cmd: str, programs: dict[str, str] | None = None) -> External | None:
    """What a shell command reaches outside the sandbox by the rules: its first simple command that does."""
    return next((ext for ext, _ in each(cmd, programs)), None)
