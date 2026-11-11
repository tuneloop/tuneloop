"""The images and files a developer sent (AL-215), as a replay gives them: each a file in the sandbox, which the
message names, so the candidate reads it with its own tools in every harness.

The session document keeps a marker for each (`crates/core/src/session/attachment.rs`): its type, media type and the
sha256 of its bytes. A session's prep finds the bytes by that hash in the captured request that carried the message
and puts them in the blob store, where the sha256 is their name too (`study/prep.attachments`). What it keeps per
attachment, and what this reads:

  {"type": "image" | "document", "media_type": str | None, "blob": str | None}

`blob` is None for one whose bytes no request held (sent by URL or file id, or not found).

A file's path is named for its bytes, so the run, the grader and the judge put one where the others look for it,
and the same image sent twice is one file.
"""

from __future__ import annotations

import re

DIR = "/tr/attached"
_EXT = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "application/pdf": ".pdf",
    "text/plain": ".txt",
}
# How a harness marks an image in what the developer typed: Claude Code's and Codex's `[Image #1]`, opencode's
# `[Image 1]`.
_MARK = re.compile(r"\[Image (#?\d+)\]")
# What a harness writes beside an image it attaches, naming the developer's copy, which the sandbox lacks: Claude
# Code's `[Image: source: <path>]` after it, Codex's `<image name=[Image #1] path="<path>">` and `</image>` around it.
_BESIDE = re.compile(r"^(?:\[Image: source: [^\n]*\]|<image name=\[Image #\d+\][^\n]*>|</image>)[ \t]*(?:\n|$)", re.M)


def path(a: dict) -> str | None:
    """Where an attachment is in the sandbox; None for one whose bytes the replay doesn't have."""
    if not a.get("blob"):
        return None
    return f"{DIR}/{a['blob'][:16]}{_EXT.get(a.get('media_type') or '', '')}"


def _noun(a: dict) -> str:
    return "Image" if a.get("type") == "image" else "File"


def point(text: str, attached: list[dict]) -> str:
    """The message as a replay sends it: each attachment named where it is. Each `[Image #N]` mark (`_MARK`), by the order
    the numbers first appear in, is the next image (the harness numbers them across the session, so a later
    message's first can be #3), and every mention of it is pointed at its file. An attachment no mark names gets a
    line of its own after the text. What the harness wrote beside an image about the developer's copy goes
    (`_BESIDE`)."""
    if not attached:
        return text
    text = _BESIDE.sub("", text).strip("\n")
    images = iter([a for a in attached if a.get("type") == "image"])
    named: dict[str, dict] = {}
    for n in dict.fromkeys(_MARK.findall(text)):
        if (a := next(images, None)) is None:
            break
        named[n] = a

    def mark(m: re.Match) -> str:
        a = named.get(m.group(1))
        return m.group(0) if a is None else f"[Image {m.group(1)}: {path(a) or 'not available'}]"

    text = _MARK.sub(mark, text)
    used = [id(a) for a in named.values()]
    lines = [f"[{_noun(a)}: {path(a) or 'not available'}]" for a in attached if id(a) not in used]
    return "\n\n".join(t for t in (text, "\n".join(lines)) if t)


def of_task(task) -> list[dict]:
    """Every attachment a session's prep keeps: its first message's, then each later message's."""
    return [
        *(task.sandbox.get("input_attachments") or []),
        *(a for m in task.script for a in m.get("attachments") or []),
    ]


def held(task) -> set[str]:
    """The blobs of those the replay has: what a marker's sha256 finds a file for."""
    return {a["blob"] for a in of_task(task) if a.get("blob")}


def of_markers(markers: list[dict], have: set[str]) -> list[dict]:
    """A message's markers in the session document (`session.attachments`) as attachments, each with its blob
    when the replay has its bytes (`have`)."""
    return [
        {
            "type": m.get("type"),
            "media_type": m.get("mediaType"),
            "blob": m.get("sha256") if m.get("sha256") in have else None,
        }
        for m in markers
    ]


def put(sb, read, attached: list[dict]) -> None:
    """Write each attachment the replay has where its path says. `read` is the blob store's `get`."""
    for a in attached:
        if (where := path(a)) and (data := read(a["blob"])) is not None:
            sb.put(where, data)
