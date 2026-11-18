"""How to install a repo's dependencies, from the files the repo commits to
declare its own toolchain: enterprise's `toolchain.py` and the install half of
its image recipe (`replay/image.py`), ported.

These run while a session snapshot is made, the one step with network. Builds
and tests don't run here: their output would fill every task's image, and a
benchmark builds what it needs.
"""

from __future__ import annotations

import json
import re
import shlex
import tomllib
from pathlib import Path

NODE_MAJORS = (18, 20, 22, 24)
# What rustup's `default` profile (its own when a repo names none) adds to `minimal` that a sandbox uses: not
# rust-docs, 1.4 GB of the toolchain in the 2026-11-17 run, which nothing in one reads (AL-283).
RUST_DEFAULT_EXTRAS = ("rustfmt", "clippy")
DEFAULT_NODE = 22  # the base image's
LOCKFILES = ("pnpm-lock.yaml", "yarn.lock", "bun.lockb", "package-lock.json", "uv.lock", "poetry.lock")
_SKIP = {"node_modules", ".venv", "venv", "target", "dist", "build", "vendor", ".git", ".next"}


def _or_resolve(frozen: str, resolving: str, prefix: str = "") -> str:
    """A frozen install, falling back to a resolving one: a historical commit
    is exactly where a lockfile and its manifest disagree. The prefix (which
    provisions the package manager) may fail without blaming the lockfile."""
    body = f"({frozen}) || (echo '[toolchain] frozen install failed; resolving' && {resolving})"
    return f"{{ {prefix} || true; }} && {{ {body}; }}" if prefix else body


def install(root: Path) -> str | None:
    """The first marker that matches decides: an npm project with a Makefile is
    still an npm project."""
    if (root / "pnpm-lock.yaml").exists():
        return _or_resolve(
            "pnpm install --frozen-lockfile", "pnpm install --no-frozen-lockfile", "corepack enable pnpm"
        )
    if (root / "yarn.lock").exists():
        return _or_resolve("yarn install --frozen-lockfile", "yarn install", "corepack enable yarn")
    if (root / "bun.lockb").exists():
        return _or_resolve("bun install --frozen-lockfile", "bun install")
    if (root / "package-lock.json").exists():
        return _or_resolve("npm ci", "npm install")
    if (root / "package.json").exists():
        return "npm install"
    if (root / "poetry.lock").exists():
        return "pip install poetry && poetry install"
    if (root / "uv.lock").exists():
        return "uv sync --frozen"
    if (root / "requirements.txt").exists():
        return "pip install -r requirements.txt"
    if (root / "pyproject.toml").exists():
        return "pip install -e ."
    if (root / "go.mod").exists():
        return "go mod download"
    return None


def nested(root: Path) -> list[Path]:
    """Projects one or two folders down with a lockfile of their own (a
    monorepo's `control-plane/`), relative to `root`."""
    seen: set[Path] = set()
    for lock in LOCKFILES:
        for f in [*root.glob(f"*/{lock}"), *root.glob(f"*/*/{lock}")]:
            rel = f.parent.relative_to(root)
            if not any(part in _SKIP or part.startswith(".") for part in rel.parts):
                seen.add(rel)
    return sorted(seen)


def node_major(root: Path) -> int:
    """The Node major the repo asks for (`.nvmrc`, `.node-version`, else
    `engines.node`); the smallest on offer that meets it, else the default."""
    spec = ""
    for name in (".nvmrc", ".node-version"):
        if (root / name).exists():
            spec = (root / name).read_text().strip()
            break
    if not spec:
        try:
            spec = str((json.loads((root / "package.json").read_text()).get("engines") or {}).get("node") or "")
        except (OSError, ValueError):
            spec = ""
    m = re.search(r"\d+", spec)
    if not m:
        return DEFAULT_NODE
    want = int(m.group())
    if re.match(r"\s*>", spec) and "<" not in spec:
        want = max(want, DEFAULT_NODE)
    return next((n for n in NODE_MAJORS if n >= want), NODE_MAJORS[-1])


def rust(root: Path) -> tuple[str, str, list[str]] | None:
    """(channel, profile, components) from `rust-toolchain.toml` or
    `rust-toolchain`; stable and rustup's `default` profile when it names
    none. None: not a Rust repo."""
    if not (root / "Cargo.toml").exists():
        return None
    channel, profile, components = "stable", "default", []
    if (root / "rust-toolchain.toml").exists():
        try:
            tc = tomllib.loads((root / "rust-toolchain.toml").read_text()).get("toolchain") or {}
            channel, profile = str(tc.get("channel") or channel), str(tc.get("profile") or profile)
            components = [str(c) for c in tc.get("components") or []]
        except (OSError, ValueError):
            pass
    elif (root / "rust-toolchain").exists():
        channel = (root / "rust-toolchain").read_text().strip().splitlines()[0] or channel
    return channel, profile, components


def installs(root: Path) -> list[str]:
    """Shell steps, run from the checkout's root, in order. A nested project
    that won't install doesn't stop the rest."""
    q = shlex.quote
    steps = []
    if (major := node_major(root)) != DEFAULT_NODE:
        steps.append(f"npm install -g n && n {major}")
    if r := rust(root):
        channel, profile, components = r
        extras = RUST_DEFAULT_EXTRAS if profile in ("default", "complete") else ()
        steps.append(
            f"rustup toolchain install {q(channel)} --profile minimal"
            + "".join(f" -c {q(c)}" for c in dict.fromkeys([*components, *extras]))
            + f" && rustup default {q(channel)}"
        )
        steps.append("cargo fetch --locked || cargo fetch")
    if own := install(root):
        steps.append(own)
    for rel in nested(root):
        if cmd := install(root / rel):
            steps.append(f"( cd {q(str(rel))} && {cmd} ) || echo '[toolchain] install failed in {rel}'")
    return steps
