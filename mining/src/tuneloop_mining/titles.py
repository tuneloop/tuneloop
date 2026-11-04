"""A frozen task's short title, for lists and headings: what a person would
call the task, in a few words, written by the organization's mining model from
the task's first message, the user's later messages, the verifier's summary
and the start of its reference. Enterprise's `mine/titles.py`, ported. The
first message stays what the candidate gets; the title is kept beside the
immutable task (`tr_task_titles`)."""

from __future__ import annotations

import re

from .llm import Usage

VERSION = 1
CLIP = 2500

SYSTEM = """You name tasks mined from recorded coding-agent sessions, for a list a person scans. Given what the user asked (their first message and later messages), a reviewer's summary of the task and the start of its reference answer, write the task's title: 4 to 10 words, sentence case, naming the concrete thing done or asked about (the feature, bug, file, document or decision), not the conversation ("User asks…", "Continue…", "Step 1"). No quotes, no trailing period, no ticket numbers unless they are the only name the work has."""

TOOL = {
    "name": "title",
    "description": "The task's title.",
    "input_schema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["title"],
        "properties": {"title": {"type": "string", "description": "4 to 10 words, sentence case, no trailing period"}},
    },
}


def _clip(text: str, n: int = CLIP) -> str:
    text = (text or "").strip()
    return text if len(text) <= n else text[:n] + " […]"


def prompt(sandbox: dict, host: dict) -> str:
    ref = (host.get("reference") or {}).get("data") or {}
    reference = (
        ref.get("document")
        or "\n".join(f"- {c.get('claim', '')}" for c in (ref.get("claims") or [])[:12])
        or ", ".join(ref.get("files") or [])
    )
    later = "\n".join(f"- {_clip(m.get('user', ''), 400)}" for m in host.get("replay") or [])
    return (
        f"Task type: {sandbox.get('task_type')}\n\nFirst message:\n{_clip(sandbox.get('input', ''))}\n\n"
        + (f"Later user messages:\n{later}\n\n" if later else "")
        + f"Reviewer's summary:\n{_clip((host.get('verification') or {}).get('summary') or '', 1500)}\n\n"
        + (f"Reference (start):\n{_clip(reference, 1500)}\n\n" if reference else "")
        + "Call title."
    )


def clean(title: str) -> str:
    t = re.sub(r"\s+", " ", title).strip().strip("\"'“”").rstrip(".")
    return t[:1].upper() + t[1:] if t else t


def write(model, sandbox: dict, host: dict) -> tuple[str, Usage]:
    """(title, what it cost) for a task's two halves."""
    answer = model.structured(SYSTEM, [], prompt(sandbox, host), TOOL, effort="low", max_tokens=2000)
    return clean(str(answer.data.get("title") or "")), answer.usage
