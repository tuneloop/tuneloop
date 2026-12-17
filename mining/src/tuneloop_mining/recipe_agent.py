"""The recipe agent (docs/internal/sandbox-images.md, AL-283, AL-289): Claude Code writes the sandbox recipe of each repo it is
given, in a sandbox of the organization's base image with no network, over the repos at their default branches. Its
model calls go through the relay (`replay/relay.py`) on the Mining key, so no key enters the sandbox.

  sandbox  the organization's base image, which each repo's image is built from; no network; the harness image
           mounted for its Claude Code (`harness_image.start`), which runs on a Node of its own
  /repos   each repo it writes for, `/repos/<context name>`, at its default branch's tip, checked out as a
           session's checkout is (`image.build_checkout`)
  /recipe  RECIPE.md (what to do: the repos, `toolchain.installs`' guesses as hints, what failed last time),
           schema.json, and a folder per repo, `<context name>/Dockerfile` and `<context name>/install.sh`, edited in
           place: empty, or the version whose build failed when it fixes one
  answer   per repo: done or blocked, and a note for the person (Claude Code's --json-schema)

With no network it tries no install (the user's call, 2026-11-18: a model's commands with the network and the repos
beside them is a risk the pipeline has nowhere else). It reads each repo's files and runs what the image already
has (`rustc --version`), and writes. The host's build (`recipe.build`) is its test run, and a failed build goes back
to it once, with the version it wrote and the build's error.
"""

from __future__ import annotations

import io
import json
import shlex
import tarfile
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path

from . import toolchain
from .image import GIT_SYSTEM, _tar, build_checkout, tips_at
from .mirror import Mirror
from .recipe import context_name
from .replay import grader, harness_image, relay
from .sandbox import Limits, Provider, SandboxError
from .sandbox.base import KIND
from .start import Checkout

DIR = "/recipe"
REPOS = "/repos"
TIMEOUT_S = 45 * 60
BUDGET = 10.0  # dollars, Claude Code's --max-budget-usd
PROMPT = "Read /recipe/RECIPE.md and do what it says. Return your answer as your structured output."
SYSTEM = (
    "You write the sandbox recipe for an organization's code repositories: for each repo, a Dockerfile for the image "
    "its sessions are replayed in, and an install script. /recipe/RECIPE.md has the rules."
)
EMPTY = "ARG BASE\nFROM ${BASE}\n"
SCHEMA = {
    "type": "object",
    "required": ["repos"],
    "properties": {
        "repos": {
            "type": "object",
            "description": "Every repo listed in RECIPE.md, by its name.",
            "additionalProperties": {
                "type": "object",
                "required": ["status", "note"],
                "properties": {
                    "status": {"enum": ["done", "blocked"]},
                    "note": {"type": "string", "description": "What it needs, and what you did or couldn't."},
                },
            },
        }
    },
}
# What the replay itself runs in every sandbox (`driver.py`, `relay_server.py`, the hooks), whatever the repos.
DRIVER_NEEDS = "bash, git, python3 (3.10 or later), tar, zsh and faketime (libfaketime)"


@dataclass
class Repo:
    name: str  # its mirror's name, `owner/name`
    mirror: Mirror


@dataclass
class SoFar:
    """A repo's recipe the agent is fixing: the files of the version whose build failed."""

    dockerfile: str
    install: str


@dataclass
class Wrote:
    """One repo's recipe as the agent left it."""

    dockerfile: str
    install: str
    read_at: str  # the commit it read
    note: dict | None

    def version_args(self, *, provider: str, base_image: str) -> dict:
        """What `recipe.save` takes for it, besides the organization and the repo."""
        return {
            "dockerfile": self.dockerfile,
            "install": self.install,
            "read_at": self.read_at,
            "written_by": "agent",
            "note": self.note,
            "provider": provider,
            "base_image": base_image,
        }


@dataclass
class Written:
    repos: dict[str, Wrote]  # {repo: what it wrote}, the repos it left both files for
    error: str | None = None
    turns: int | None = None
    unwritten: list[str] = field(default_factory=list)  # repos it was given and left without both files


def _reads_the_repo(provider: str, name: str) -> tuple[str, str]:
    """How a Dockerfile step may read the repo, said beside it and in the Dockerfile's rules (each rule line indented
    as RECIPE.md's list is). Docker builds with the repo as a named build context, read through a bind mount, which
    leaves none of it in the image. Modal's builder skips `RUN --mount`, and a COPY would leave the default branch's
    files, newer than the sessions' commits, in the image their runs use (AL-299): on Modal the build reads none of
    the repo."""
    if provider == "modal":
        return (
            "the image is built without its files",
            "No Dockerfile step reads the repo's files:\n"
            "  you read them here, but the image is built without them, as they are newer than the commits of the\n"
            "  sessions it runs, and nothing of them may be in it. Write what you read in them into the steps as tools\n"
            "  and versions (`# rust-toolchain.toml asks for 1.98` above `RUN rustup toolchain install 1.98 ...`), never\n"
            "  a file's contents. The repo's dependencies are install.sh's, which runs at the session's own commit. Put\n"
            "  every tool on root's PATH without a login shell (`ENV PATH=...`, or a link in /usr/local/bin). No\n"
            "  `RUN --mount` (this builder skips it), `COPY`, `ADD`, `USER` (sandboxes run as root), `CMD` or\n"
            "  `ENTRYPOINT`. Each repo's image is its own: write only what that repo needs.",
        )
    return (
        f"in the Dockerfile its files are the build context `from={name}`",
        "A step that needs the\n"
        "  repo's files (warming a package cache from its lockfile) reads them with\n"
        "  `RUN --mount=type=bind,from=<its context>,target=/w cd /w && ...`. Put every tool on root's PATH without a login\n"
        "  shell (`ENV PATH=...`, or a link in /usr/local/bin). No `USER` (sandboxes run as root), `CMD`, `ENTRYPOINT`,\n"
        "  or `COPY` of anything but the repo's context. Each repo's image is its own: write only what that repo needs.",
    )


def instructions(repos: list[tuple[Repo, str, list[str]]], fixing: bool, failure: str | None, *, provider: str) -> str:
    """RECIPE.md: the rules, the repos (each with its commit and `toolchain.installs`' guesses), and what failed.
    `provider`: the organization's, whose builder the Dockerfile is for."""
    listed = "\n".join(
        f"- `{r.name}`: checked out at `{REPOS}/{context_name(r.name)}` (commit `{commit}`). Write "
        f"`{context_name(r.name)}/Dockerfile` and `{context_name(r.name)}/install.sh`; "
        f"{_reads_the_repo(provider, context_name(r.name))[0]}. Hand-written rules would install it with:\n"
        + ("\n".join(f"      {step}" for step in hints) if hints else "      (nothing they recognize)")
        for r, commit, hints in repos
    )
    reading = _reads_the_repo(provider, "")[1]
    failed = (
        f"\n\n## The last recipe failed to build\n\nIts files are in place. The host built its Dockerfile, and this "
        f"failed. Fix the recipe so it builds.\n\n```\n{failure}\n```"
        if fixing and failure
        else ""
    )
    return f"""# Write the sandbox recipe

Each session of a repo is replayed in a sandbox made from the image that repo's Dockerfile builds, with the repo
checked out at the session's commit and its install script run there first. Write both, for each of these repos,
in `/recipe/<its folder>/`:

{listed}

## What to write

- **`/recipe/<folder>/Dockerfile`**: it starts `ARG BASE` then `FROM ${{BASE}}` (the organization's base image: the
  one this sandbox runs). Add a step for each toolchain version, system package or tool the repo needs that the base
  lacks, with a comment above it naming the file that asked for it (`# .nvmrc asks for 20`). {reading}
- **`/recipe/<folder>/install.sh`**: run with bash from the root of a checkout of the repo at a session's commit,
  possibly an old one, after the image is built. It installs that commit's own dependencies: read versions from the
  commit's own files where the tool can (`rustup toolchain install`, `n auto`, `uv sync`); a frozen install first,
  then a resolving one (`npm ci || npm install`); a nested project that won't install must not stop the rest
  (`( cd web && pnpm install ) || echo "web failed"`). No builds and no tests: no `cargo build`, `cargo test`,
  `npm run build`.
- Every sandbox also needs {DRIVER_NEEDS}: add any the base lacks.

## How

There is **no network** in this sandbox: don't try to install anything, it will fail. Read each repo's files
(lockfiles and manifests, `rust-toolchain.toml`, `.nvmrc`, `.python-version`, `.tool-versions`, `mise.toml`,
`devcontainer.json`, CI workflows' setup steps, Dockerfiles, the README), and see what the base already has by
running it (`rustc --version`, `node --version`, `go version`, `command -v protoc`). Write the files; the host then
builds each repo's image, and tells you if a build failed.

If the base already has everything a repo needs, leave its Dockerfile as `ARG BASE` and `FROM ${{BASE}}` alone: the
base is then used as it is. Still write its install script.

## Your answer

For every repo above: `done`, or `blocked` when it needs something the recipe can't give (a private registry's
token, a service its tests need), with a note a person can act on.{failed}
"""


def _files(tar: bytes) -> dict[str, bytes]:
    out = {}
    with tarfile.open(fileobj=io.BytesIO(tar)) as t:
        for m in t.getmembers():
            if m.isfile():
                out[m.name.removeprefix("./")] = t.extractfile(m).read()
    return out


def command(model_id: str) -> str:
    """One Claude Code run in /recipe that may edit files there and run commands, answering in schema.json's shape."""
    q = shlex.quote
    return (
        f"mkdir -p {DIR}/.claude && cd {DIR} && timeout -k 10 {TIMEOUT_S} claude -p {q(PROMPT)} "
        f"--model {q(model_id)} --effort {grader.EFFORT} --output-format stream-json --verbose "
        f'--json-schema "$(cat {DIR}/schema.json)" --append-system-prompt {q(SYSTEM)} '
        "--allowedTools Read Grep Glob Bash Edit Write --disallowedTools WebFetch WebSearch Task Agent NotebookEdit "
        f"--strict-mcp-config --no-session-persistence --max-budget-usd {BUDGET}"
    )


def write(
    provider: Provider,
    base_image: str,
    harness_ref: str,
    repos: list[Repo],
    *,
    model_id: str,
    gateway_url: str,
    key: str,
    tag: str,
    labels: dict[str, str] | None = None,
    so_far: dict[str, SoFar] | None = None,
    failure: str | None = None,
    open_relay=relay.open_in,
) -> Written:
    """One agent run over `repos`: each repo's recipe it left in /recipe, or why none. `so_far`: the files of the
    repos whose failed build it fixes, with `failure`, what the build said."""
    laid = []
    with tempfile.TemporaryDirectory() as tmp:
        for i, r in enumerate(repos):
            default = r.mirror.default_branch()
            commit = tips_at(r.mirror, time.time()).get(default) if default else None
            if not commit:
                continue  # nothing to read: left out, and said as unwritten
            path = f"{REPOS}/{context_name(r.name)}"
            checkout = Checkout(
                path=path, cwd=path, repo=r.name, commit=commit, branch=default, home=None,
                how="the recipe agent's", guessed=False, mirror=r.mirror,
            )  # fmt: skip
            build_checkout(checkout, time.time(), Path(tmp) / f"repo-{i}")
            laid.append((r, commit, toolchain.installs(Path(tmp) / f"repo-{i}"), _tar(Path(tmp) / f"repo-{i}")))
    if not laid:
        return Written({}, "none of the repos has a default branch to read", unwritten=[r.name for r in repos])
    sb = harness_image.start(
        provider, base_image, harness_ref,
        limits=Limits(cpu=2, memory_mb=8192, timeout_s=TIMEOUT_S + 1800),
        labels={**(labels or {}), KIND: "recipe-agent"},
    )  # fmt: skip
    try:
        for r, _, _, tar in laid:
            sb.put_tar(f"{REPOS}/{context_name(r.name)}", tar)
        sb.exec(GIT_SYSTEM, timeout=60)
        listed = [(r, c, h) for r, c, h, _ in laid]
        sb.put(f"{DIR}/RECIPE.md", instructions(listed, bool(so_far), failure, provider=provider.name).encode())
        sb.put(f"{DIR}/schema.json", json.dumps(SCHEMA).encode())
        for r, *_ in laid:
            had = (so_far or {}).get(r.name)
            sb.put(f"{DIR}/{context_name(r.name)}/Dockerfile", (had.dockerfile if had else EMPTY).encode())
            if had:
                sb.put(f"{DIR}/{context_name(r.name)}/install.sh", had.install.encode())
        link = open_relay(sb, gateway_url, key, lambda: tag, None)
        try:
            ran = sb.exec(command(model_id), timeout=TIMEOUT_S + 60, env=grader.env(model_id, folder=DIR))
        finally:
            link.close()
        files = _files(sb.get_tar(DIR))
    except (SandboxError, relay.RelayError, OSError) as e:
        return Written({}, f"{type(e).__name__}: {e}"[:500], unwritten=[r.name for r in repos])
    finally:
        sb.close()
    parsed = grader.parse(ran.stdout, ran.code, ran.stderr)
    notes = (parsed["answer"] or {}).get("repos") or {}
    wrote, unwritten = {}, [r.name for r in repos if r.name not in {r.name for r, *_ in laid}]
    for r, commit, _, _ in laid:
        name = context_name(r.name)
        dockerfile, install = files.get(f"{name}/Dockerfile"), files.get(f"{name}/install.sh")
        if dockerfile is None or install is None:
            unwritten.append(r.name)
            continue
        wrote[r.name] = Wrote(
            dockerfile.decode(errors="replace"), install.decode(errors="replace"), commit, notes.get(r.name)
        )
    if parsed["answer"] is None:
        return Written({}, f"the agent gave no answer: {parsed['error']}", parsed["turns"], [r.name for r in repos])
    if not wrote:
        return Written({}, "the agent wrote no repo's Dockerfile and install script", parsed["turns"], unwritten)
    return Written(wrote, None, parsed["turns"], unwritten)
