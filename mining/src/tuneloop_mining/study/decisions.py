"""A session's decision list (docs/internal/session-grading.md, "The decision list"): what the developer chose in the prod
session that its outcome should reflect, extracted once when the session is prepped, by the organization's mining
model over the session's conversation, and kept on the prep beside its reference. Every run of the session is graded
against the same list.

A decision is a constraint on the outcome, not a step to repeat: a correction the developer made after the original
agent's mistake asks that the mistake not be in the outcome, and a run whose agent never made it meets it. Each has
an id (`D1`…), the turn it was made in (as `conversation` numbers them), what was decided, and whether the developer
volunteered it (`unprompted`) or gave it in answer to the agent (`reply`).

`conversation` is also the grader's and the judge's `session.txt`, so a decision's turn is the one they read.
"""

from __future__ import annotations

import json

from .. import rules
from ..messages import ModelError
from ..replay import attachments as attachments_mod
from ..replay.history import _clip, _content_text, is_real_user_event
from ..replay.simulator import _attached, _main
from ..session import attachments, strip_reminders

# Tools through which the agent asks the developer something, or proposes something for them to approve: their
# answers are the developer's choices.
ASKING = {"AskUserQuestion", "ExitPlanMode"}
# How Claude Code answers a call the developer refused, with what they said instead.
REFUSED = "The user doesn't want to"
AGENT_CLIP = 3_000  # characters of each agent reply the extraction reads; the grader reads them whole
TOTAL = 400_000  # characters of the conversation the extraction reads, its middle cut past that

SYSTEM = """You read a real coding session between a developer and a coding agent. Other agents will redo the session later, each in its own way, and each will be graded on whether its final outcome honours the decisions the developer made. List those decisions.

A decision is something the developer chose that the outcome should reflect:
- an approach picked from options the agent gave, or one the developer asked for;
- a constraint ("don't touch the schema", "keep it in one file");
- a scope cut or addition ("skip the UI for now", "also handle the empty case");
- a correction ("use the existing helper", "that's the wrong table");
- an approval or a rejection of something the agent proposed (a plan, a design, a change).

Write each as a constraint on the outcome, in words that make sense to someone who never saw the original agent's work: "the cache is kept in postgres", not "the user picked option 2". A correction the developer made after the original agent's mistake becomes the outcome it asks for: an agent that never made the mistake meets it.

Include the choices and constraints in the first message, but not the task itself ("add a cache"): the outcome is graded on that separately. Leave out what any competent agent would do anyway; housekeeping (commit, push, open a PR, run it locally) unless it shapes the outcome ("put it on a new branch", "don't commit"); and a choice the developer later reversed (keep the final one, at the turn it was made). A session may have no decisions.

For each: the turn it was made in (the [turn N] mark of the developer's message, or of the message the answer came after), what was decided, and whether it was unprompted (the developer volunteered it) or a reply (answering the agent's question, options or proposal)."""

TOOL = {
    "name": "record_decisions",
    "description": "The developer's decisions in the session, in the order they were made.",
    "input_schema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["decisions"],
        "properties": {
            "decisions": {
                "type": "array",
                "items": {
                    "type": "object",
                    "additionalProperties": False,
                    "required": ["turn", "decided", "made"],
                    "properties": {
                        "turn": {"type": "integer"},
                        "decided": {"type": "string", "description": "A constraint on the outcome, one sentence"},
                        "made": {"type": "string", "enum": ["unprompted", "reply"]},
                    },
                },
            }
        },
    },
}


def _start(events: list[dict], first: str | None) -> int:
    if not first:
        return 0
    return next((i for i, e in enumerate(events) if e.get("kind") == "user" and e.get("requestId") == first), 0)


def _user_text(e: dict) -> str:
    texts = [b.get("text") or "" for b in e.get("blocks") or [] if isinstance(b, dict) and b.get("type") == "text"]
    return strip_reminders("\n".join(texts) if texts else e.get("text") or "").strip()


def _target(inp) -> str:
    """What a refused call was about: its file, its command, or nothing."""
    if not isinstance(inp, dict):
        return ""
    what = rules.redact(str(inp.get("file_path") or inp.get("command") or inp.get("path") or ""))
    return f" of {what[:200]}" if what else ""


def _said(e: dict, held: set[str] | None) -> str:
    """A developer's message as the conversation shows it: what they typed, and what they sent with it, pointed at
    the files the reader has (`held`: their blobs, `replay/attachments.py`) or, with none, only named."""
    text, carried = _user_text(e), attachments(e)
    if held is None:
        named = _attached(carried)
        return f"{text}\n{named}" if text and named else text or named
    return attachments_mod.point(text, attachments_mod.of_markers(carried, held))


def lines(session: dict, first: str | None, agent_clip: int | None = None, held: set[str] | None = None) -> list[str]:
    """The conversation's parts, from the user message of request `first` (the session's start when None), with
    credentials redacted (`rules.redact`). `held`: the blobs of the developer's images and files that are files where
    the reader is, which their messages point at."""
    events = _main(session)
    calls = {
        b.get("id"): b
        for e in events
        for b in e.get("blocks") or []
        if isinstance(b, dict) and b.get("type") == "tool_use"
    }
    out, turn = [], 0
    for e in events[_start(events, first) :]:
        if e.get("kind") == "user":
            if is_real_user_event(e):
                turn += 1
                out.append(f"[turn {turn}] USER: {rules.redact(_said(e, held))}")
                continue
            for b in e.get("blocks") or []:
                if not isinstance(b, dict) or b.get("type") != "tool_result":
                    continue
                call = calls.get(b.get("toolUseId")) or {}
                got = rules.redact(_content_text(b.get("content")).strip())
                if call.get("name") in ASKING:
                    out.append(f"USER ANSWERED: {got}")
                elif got.startswith(REFUSED):
                    out.append(
                        f"USER REJECTED the agent's {call.get('name') or 'call'}{_target(call.get('input'))}: {got}"
                    )
        elif e.get("kind") == "assistant":
            for b in e.get("blocks") or []:
                if b.get("type") == "text" and (b.get("text") or "").strip():
                    out.append(f"AGENT: {_clip(rules.redact(b['text'].strip()), agent_clip)}")
                elif b.get("type") == "tool_use" and b.get("name") in ASKING:
                    asked = _clip(rules.redact(json.dumps(b.get("input"), ensure_ascii=False)), agent_clip)
                    out.append(f"AGENT ASKED ({b['name']}): {asked}")
    return out


def conversation(
    session: dict,
    first: str | None,
    agent_clip: int | None = None,
    total: int | None = None,
    held: set[str] | None = None,
) -> str:
    """The prod session's conversation as `session.txt` holds it: each of the developer's messages headed by its
    turn, the agent's replies, the agent's questions and plans with the developer's answers, and the calls the
    developer refused with what they said. Other tool calls and their results, thinking, and subagents' own steps
    are left out. `agent_clip` cuts each agent reply and question to that many characters, `total` the whole;
    `held` as `lines` takes it."""
    return _clip("\n\n".join(lines(session, first, agent_clip, held)), total)


def extract(model, session: dict, first: str | None) -> list[dict]:
    """The decision list: [{id, turn (None when the model named one the session doesn't have), decided, made}].
    Raises `ModelError` when the model gives no answer."""
    text = conversation(session, first, agent_clip=AGENT_CLIP, total=TOTAL)
    turns = sum(1 for line in lines(session, first) if line.startswith("[turn "))
    answer = model.structured(
        SYSTEM,
        [text],
        "The session is above. Call record_decisions with the developer's decisions.",
        TOOL,
        effort="medium",
        max_tokens=16_000,
    )
    got = answer.data.get("decisions")
    if not isinstance(got, list):
        raise ModelError("the decision list came back without its decisions")
    out = []
    for d in got:
        decided = str((d or {}).get("decided") or "").strip() if isinstance(d, dict) else ""
        if not decided:
            continue
        turn = d.get("turn")
        out.append(
            {
                "id": f"D{len(out) + 1}",
                "turn": turn if isinstance(turn, int) and 1 <= turn <= turns else None,
                "decided": decided,
                "made": "reply" if d.get("made") == "reply" else "unprompted",
            }
        )
    return out
