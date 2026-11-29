"""A changed line's identity: enterprise's normalization and hash, so both sides of content match agree."""

import hashlib

from tuneloop_mining import lines


def test_whitespace_collapses_and_trims():
    assert lines.normalize("    return  foo(\tx )  ") == "return foo( x )"


def test_lines_that_mean_nothing_alone_are_dropped():
    assert lines.meaningful(["", "   ", "}", "});", "=>", "[]", "<>", "x = 1", ");"]) == ["x = 1"]


def test_a_byte_order_mark_is_whitespace_as_in_javascript():
    assert lines.normalize("﻿import os") == "import os"


def test_the_hash_is_sha256_cut_to_128_bits():
    assert lines.line_hash("x = 1") == hashlib.sha256(b"x = 1").hexdigest()[:32]
    assert len(lines.line_hash("x = 1")) == 32


def test_lockfiles_and_generated_code_are_generated():
    assert lines.is_generated("web/pnpm-lock.yaml")
    assert lines.is_generated("Cargo.lock")
    assert lines.is_generated("api/v1/service.pb.go")
    assert lines.is_generated("src/__generated__/schema.ts")
    assert not lines.is_generated("src/generated/notes.md")
    assert not lines.is_generated("src/lib.rs")
