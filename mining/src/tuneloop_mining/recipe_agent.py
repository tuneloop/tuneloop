"""The recipe agent (docs/sandbox-images.md, AL-283): Claude Code writes an organization's sandbox recipe, in a
sandbox of its image with no network, over its repos at their default branches. Its model calls go through the
relay (`replay/relay.py`) on the Mining key, so no key enters the sandbox.

  sandbox  the organization's current image when it adds to the recipe, else its base image; no network; the
           harness image mounted for its Claude Code (`harness_image.start`), which runs on a Node of its own
  /repos   each repo it writes for, `/repos/<context name>`, at its default branch's tip, checked out as a
           session's checkout is (`image.build_checkout`)
  /recipe  RECIPE.md (what to do: the repos, `toolchain.installs`' guesses as hints, what failed last time),
           schema.json, and the recipe so far, `Dockerfile` and `installs/<context name>.sh`, edited in place
  answer   per repo: done or blocked, and a note for the person (Claude Code's --json-schema)

With no network it tries no install (the user's call, 2026-11-18: a model's commands with the network and the repos
beside them is a risk the pipeline has nowhere else). It reads each repo's files and runs what the image already
has (`rustc --version`), and writes. The host's build and checks (`recipe.build_and_check`) are its test runs, and a
failure goes back to it as a new run with the recipe it wrote and the failure's log.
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
    "You write the sandbox recipe for an organization's code repositories: a Dockerfile for the image their "
    "sessions are replayed in, and an install script per repo. /recipe/RECIPE.md has the rules."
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
    """The organization's recipe before this run: its Dockerfile and scripts, and where each repo was read."""

    dockerfile: str
    installs: dict[str, str]
    read_at: dict[str, str] = field(default_factory=dict)


@dataclass
class Written:
    dockerfile: str | None
    installs: dict[str, str]
    read_at: dict[str, str]
    notes: dict
    error: str | None = None
    turns: int | None = None

    def version_args(self, *, provider: str, base_image: str) -> dict:
        """What `recipe.save` takes for it."""
        return {
            "dockerfile": self.dockerfile,
            "installs": self.installs,
            "read_at": self.read_at,
            "written_by": "agent",
            "notes": self.notes,
            "provider": provider,
            "base_image": base_image,
        }


def instructions(repos: list[tuple[Repo, str, list[str]]], so_far: SoFar | None, failure: str | None) -> str:
    """RECIPE.md: the rules, the repos (each with its commit and `toolchain.installs`' guesses), and what failed."""
    listed = "\n".join(
        f"- `{r.name}`: checked out at `{REPOS}/{context_name(r.name)}` (commit `{commit}`); its script is "
        f"`installs/{context_name(r.name)}.sh`; in the Dockerfile its files are the build context "
        f"`from={context_name(r.name)}`. Hand-written rules would install it with:\n"
        + ("\n".join(f"      {step}" for step in hints) if hints else "      (nothing they recognize)")
        for r, commit, hints in repos
    )
    appending = (
        "\n\nThe recipe already covers other repos. Keep every step and script it has, and add what these repos "
        "need: a step another repo already has (the same toolchain) is not added twice."
        if so_far
        else ""
    )
    failed = (
        f"\n\n## Your last recipe failed\n\nThe host built it and checked each repo's script, and this failed. "
        f"Fix the recipe so it passes.\n\n```\n{failure}\n```"
        if failure
        else ""
    )
    return f"""# Write the sandbox recipe

Each session of these repos is replayed in a sandbox made from the image `/recipe/Dockerfile` builds, with the
repo checked out at the session's commit and its install script run there first. Write both, for these repos:

{listed}{appending}

## What to write

- **`/recipe/Dockerfile`**: it starts `ARG BASE` then `FROM ${{BASE}}` (the organization's base image: the one
  this sandbox runs). Add a step for each toolchain version, system package or tool a repo needs that the base
  lacks, with a comment above it naming the repo and the file that asked for it (`# acme/web: .nvmrc asks for
  20`). Keep versions side by side when repos differ (`n 20 && n 22`, several rustup toolchains, `uv python
  install`). A step that needs a repo's files (warming a package cache from its lockfile) reads them with
  `RUN --mount=type=bind,from=<its context>,target=/w cd /w && ...`. Put every tool on root's PATH without a login
  shell (`ENV PATH=...`, or a link in /usr/local/bin). No `USER` (sandboxes run as root), `CMD`, `ENTRYPOINT`,
  or `COPY` of anything but a repo's context.
- **`/recipe/installs/<context>.sh`** for every repo: run with bash from the root of a checkout of the repo at a
  session's commit, possibly an old one, after the image is built. It installs that commit's own dependencies:
  read versions from the commit's own files where the tool can (`rustup toolchain install`, `n auto`,
  `uv sync`); a frozen install first, then a resolving one (`npm ci || npm install`); a nested project that
  won't install must not stop the rest (`( cd web && pnpm install ) || echo "web failed"`). No builds and no
  tests: no `cargo build`, `cargo test`, `npm run build`.
- Every sandbox also needs {DRIVER_NEEDS}: add any the base lacks.

## How

There is **no network** in this sandbox: don't try to install anything, it will fail. Read each repo's files
(lockfiles and manifests, `rust-toolchain.toml`, `.nvmrc`, `.python-version`, `.tool-versions`, `mise.toml`,
`devcontainer.json`, CI workflows' setup steps, Dockerfiles, the README), and see what the base already has by
running it (`rustc --version`, `node --version`, `go version`, `command -v protoc`). Write the files; the host then
builds the image and runs each script, and tells you what failed.

If the base already has everything every repo needs, leave the Dockerfile as `ARG BASE` and `FROM ${{BASE}}`
alone: the base is then used as it is. Still write each repo's script.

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
    current_image: str | None = None,
    so_far: SoFar | None = None,
    failure: str | None = None,
    open_relay=relay.open_in,
) -> Written:
    """One agent run over `repos`: the recipe it left in /recipe, with `so_far`'s other repos kept, or why none."""
    laid, read_at = [], dict(so_far.read_at if so_far else {})
    with tempfile.TemporaryDirectory() as tmp:
        for i, r in enumerate(repos):
            default = r.mirror.default_branch()
            commit = tips_at(r.mirror, time.time()).get(default) if default else None
            if not commit:
                continue  # nothing to read: left out, and said by its absence from the answer's repos
            path = f"{REPOS}/{context_name(r.name)}"
            checkout = Checkout(
                path=path, cwd=path, repo=r.name, commit=commit, branch=default, home=None,
                how="the recipe agent's", guessed=False, mirror=r.mirror,
            )  # fmt: skip
            build_checkout(checkout, time.time(), Path(tmp) / f"repo-{i}")
            laid.append((r, commit, toolchain.installs(Path(tmp) / f"repo-{i}"), _tar(Path(tmp) / f"repo-{i}")))
            read_at[r.name] = commit
    if not laid:
        return Written(None, {}, read_at, {}, "none of the repos has a default branch to read")
    sb = harness_image.start(
        provider, current_image or base_image, harness_ref,
        limits=Limits(cpu=2, memory_mb=8192, timeout_s=TIMEOUT_S + 1800),
        labels={**(labels or {}), KIND: "recipe-agent"},
    )  # fmt: skip
    try:
        for r, _, _, tar in laid:
            sb.put_tar(f"{REPOS}/{context_name(r.name)}", tar)
        sb.exec(GIT_SYSTEM, timeout=60)
        sb.put(f"{DIR}/RECIPE.md", instructions([(r, c, h) for r, c, h, _ in laid], so_far, failure).encode())
        sb.put(f"{DIR}/schema.json", json.dumps(SCHEMA).encode())
        sb.put(f"{DIR}/Dockerfile", (so_far.dockerfile if so_far else EMPTY).encode())
        for repo, script in (so_far.installs if so_far else {}).items():
            sb.put(f"{DIR}/installs/{context_name(repo)}.sh", script.encode())
        link = open_relay(sb, gateway_url, key, lambda: tag, None)
        try:
            ran = sb.exec(command(model_id), timeout=TIMEOUT_S + 60, env=grader.env(model_id, folder=DIR))
        finally:
            link.close()
        files = _files(sb.get_tar(DIR))
    except (SandboxError, relay.RelayError, OSError) as e:
        return Written(None, {}, read_at, {}, f"{type(e).__name__}: {e}"[:500])
    finally:
        sb.close()
    parsed = grader.parse(ran.stdout, ran.code, ran.stderr)
    named = {context_name(n): n for n in [*(r.name for r, *_ in laid), *(so_far.installs if so_far else {})]}
    installs = {
        named[p.removeprefix("installs/").removesuffix(".sh")]: data.decode(errors="replace")
        for p, data in files.items()
        if p.startswith("installs/") and p.endswith(".sh") and p.removeprefix("installs/").removesuffix(".sh") in named
    }
    if parsed["answer"] is None:
        error = f"the agent gave no answer: {parsed['error']}"
    elif "Dockerfile" not in files:
        error = f"the agent left no {DIR}/Dockerfile"
    else:
        error = None
    dockerfile = files["Dockerfile"].decode(errors="replace") if "Dockerfile" in files else None
    notes = (parsed["answer"] or {}).get("repos") or {}
    return Written(dockerfile, installs, read_at, notes, error, parsed["turns"])
