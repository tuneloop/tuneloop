"""A changed line's identity, for content match (docs/internal/artifacts.md §5–6).

Ported from enterprise's `packages/core/src/attribution/authored-lines.ts`:
`normalizeLine`, `meaningful`, `lineHash` and `isGeneratedFile`. A session's
reference lines (`session_reference_lines`) and a PR's lines are both hashed
here, so they meet on the same value.
"""

from __future__ import annotations

import hashlib
import re

# JavaScript's `\s` also matches U+FEFF, which Python's does not.
_SPACE = re.compile(r"[\s﻿]+")
_PUNCTUATION = re.compile(r"^[{}()\[\];,<>]+$")

# Machine-generated files nobody authors: excluded entirely, since a regenerated lockfile would drown a PR's share.
GENERATED_FILES = frozenset(
    {
        "package-lock.json",
        "npm-shrinkwrap.json",
        "yarn.lock",
        "pnpm-lock.yaml",
        "bun.lock",
        "bun.lockb",
        "Cargo.lock",
        "poetry.lock",
        "uv.lock",
        "Pipfile.lock",
        "Gemfile.lock",
        "composer.lock",
        "go.sum",
    }
)

# Machine-generated code across ecosystems, by path. Conservative: near-universal generator suffixes and folders only.
_GENERATED_PATTERNS = [
    re.compile(r"\.pb\.(go|cc|h|dart|swift|rb)$"),  # protobuf
    re.compile(r"\.pb\.gw\.go$"),  # grpc-gateway
    re.compile(r"_pb2(_grpc)?\.py$"),  # protobuf (python)
    re.compile(r"_pb\.(js|ts)$"),  # protobuf (js/ts)
    re.compile(r"\.(g|freezed|gr|config)\.dart$"),  # dart build_runner
    re.compile(r"\.(designer\.cs|g\.cs|g\.i\.cs)$", re.IGNORECASE),  # c# designer / xaml
    re.compile(r"(^|/)zz_generated\.[^/]*\.go$"),  # kubernetes-style codegen
    re.compile(r"(_gen|_generated)\.(go|ts|tsx|js)$"),
    re.compile(r"\.(gen|generated)\.(go|ts|tsx|js)$"),
    re.compile(r"(^|/)__generated__/"),  # relay / graphql-codegen
]


def normalize(line: str) -> str:
    """Whitespace collapsed and trimmed; '' for a line that means nothing on its own (blank, bracket or
    punctuation only, a trivial closer)."""
    n = _SPACE.sub(" ", line).strip()
    if n == "" or _PUNCTUATION.match(n) or n in ("=>", "});"):
        return ""
    return n


def meaningful(lines: list[str]) -> list[str]:
    """The lines, normalized, without those that mean nothing on their own."""
    return [n for line in lines if (n := normalize(line))]


def line_hash(normalized: str) -> str:
    """A normalized line's identity: sha256, hex, cut to 128 bits."""
    return hashlib.sha256(normalized.encode()).hexdigest()[:32]


def is_generated(path: str) -> bool:
    """A lockfile, or a path generated code is written to."""
    if path.rsplit("/", 1)[-1] in GENERATED_FILES:
        return True
    return any(p.search(path) for p in _GENERATED_PATTERNS)
