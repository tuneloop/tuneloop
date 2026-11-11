"""
The user simulator (docs/task-replay.md §5.4): after each stop of the agent under test (the candidate), decides
what the user says next, one of the user's own later messages at a time. Enterprise's
`eval/taskreplay/replay/simulator.py`, ported; its prompt, tools and decisions are unchanged but for one. What
changed:

  - a sixth decision, `blocked` (AL-214): the candidate can't go on without something its environment lacks, which
    nothing the user said supplies (a branch GitHub deleted, a credential, an MCP server). Before it, such a
    candidate asked again after each `answer` ("use your judgment"), a whole agent run each, until max_runs. The
    cell also ends a run whose candidate it answered three times in a row (`cell.ANSWERS_BLOCKED`);
  - the original session is rendered from our session document, cut by request id (the task's first and the
    message being decided on), rather than by turn number;
  - the re-run is rendered from the candidate's own session, rebuilt from capture after each agent run
    (`router session-doc`), so every harness's reads the same way, where enterprise parsed Claude Code's
    stream-json;
  - its model is the run's simulated-user model, asked through the gateway (`llm.Model`).

Each decision sees:
  - the original session up to the message being considered: what the user had seen
    when they wrote it (the history before the task, the task's earlier turns, and the
    original agent's reply the message answered). Never what came after it: that is
    the original agent's answer to this very message.
  - the message being considered, with the AskUserQuestion answers it carried
  - the re-run so far: every message sent and everything the candidate did
  - how many of the user's messages remain after this one (only to know when to end)

Both show the agents' text and tool calls in full, and tool results cut to their first
and last 1,000 characters (RESULT_CLIP): what the user decides on is mostly what the
agent said, and whole tool outputs made most of the cost. The user's own answers to
AskUserQuestion stay whole.

It never sees the user's later messages, the reference or the recorded outputs.
The parts of the original session before the task and before the current message
are sent as cached blocks, so repeated decisions on one task re-read them cheaply.
"""

from __future__ import annotations

import json

from ..session import strip_reminders
from .history import _calls_by_block, _content_text, _result_text, is_real_user_event

SYSTEM = """You play the user in a replay of a coding session. Another coding agent (the candidate) is redoing a task the user once did with a different agent (the original agent). After each time the candidate stops, you decide what the user says next, using the user's own next message from the original session.

You get the original session up to that message (what the user had seen when they wrote it), the message itself, and everything that has happened in the re-run so far.

- send: the message fits the re-run as it is.
- rewrite: the message is right for the re-run but refers to the original agent's output in a way that does not match what the candidate did ("option 3", "the second one", a name or file the candidate did not use). Restate it in terms of the re-run, changing nothing else the user asked for.
- skip: the message no longer applies to the re-run (it corrects something the candidate did not do, or asks for something the candidate already did), or it is housekeeping the replay leaves out (commit, push, open a PR, deploy, run it locally).
- answer: the candidate stopped to ask the user something that this message does not answer. Answer only from what the user said or decided earlier in the original session; if that does not settle it, say "use your judgment". The message stays for your next decision.
- blocked: the candidate can't go on without something its environment lacks (a branch, a file, a credential, a tool or service), and nothing the user said or decided, nor this message, supplies it. The run ends there: choose this rather than answer the same blocker again. Say in why what it lacks.
- end: no messages remain and the candidate is not waiting on the user.

Rules: say only what the user said or plainly meant. Never add requirements, hints, file names, approaches or fixes that are not in the user's own words, and never pass on the original agent's text or work. Keep the user's voice and brevity."""

TOOL = {
    "name": "next_step",
    "description": "What the user says next.",
    "input_schema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["action", "message", "why"],
        "properties": {
            "action": {"type": "string", "enum": ["send", "rewrite", "skip", "answer", "blocked", "end"]},
            "message": {"type": "string", "description": "The text to send (empty for skip, blocked and end)."},
            "why": {"type": "string"},
        },
    },
}

RESULT_CLIP = 2_000


def _clip(text: str, keep: int = RESULT_CLIP) -> str:
    if len(text) <= keep + 200:
        return text
    return text[: keep // 2] + f"\n[… {len(text) - keep:,} characters cut …]\n" + text[-(keep // 2) :]


def _main(doc: dict) -> list[dict]:
    """The main thread's events, as the user saw them: no subagent's own steps, nothing a rewind left."""
    return [
        e
        for e in doc.get("events") or []
        if not e.get("isSidechain") and not e.get("agentId") and not e.get("abandoned")
    ]


def _render(doc: dict, events: list[dict], user: str, agent: str) -> list[str]:
    """`events`, each on its own: a cut renders as the whole does there, so the cuts of one document join up."""
    calls = _calls_by_block(doc)
    # the result as the agent read it ("The file … has been updated"), not the harness's record of the call,
    # which for an edit holds the whole file. Found in the whole main thread, not only in `events`: a message the
    # developer types mid-turn comes in the event that carries the next tool result, so a cut just before it
    # would show that call one way, and a later cut another.
    seen = {
        b.get("toolUseId"): b
        for e in _main(doc)
        for b in e.get("blocks") or []
        if isinstance(b, dict) and b.get("type") == "tool_result"
    }
    out = []
    for e in events:
        kind = e.get("kind")
        if kind == "system":
            if e.get("subtype") == "compact_boundary":
                out.append("[the conversation was compacted here]")
            continue
        if kind == "user":
            text = strip_reminders(e.get("text") or "")
            if text.strip():
                out.append(f"{user}: {text}")
            continue
        for b in e.get("blocks") or []:
            if b.get("type") == "text" and b.get("text", "").strip():
                out.append(f"{agent}: {b['text']}")
            elif b.get("type") == "tool_use":
                block = seen.get(b.get("id"))
                done = calls.get(b.get("id")) or [{"name": b.get("name"), "input": b.get("input")}]
                for c in done:
                    asked = c.get("name") == "AskUserQuestion"
                    result = _content_text(block.get("content")) if block is not None and not asked else _result_text(c)
                    error = " (error)" if block is not None and str(block.get("isError")).lower() == "true" else ""
                    out.append(
                        f"{agent} CALLED {c.get('name')}: {json.dumps(c.get('input'), ensure_ascii=False)}\n"
                        f"RESULT{error}: {result if asked else _clip(result)}"
                    )
    return out


def _at(events: list[dict], request_id: str | None) -> int | None:
    return next((i for i, e in enumerate(events) if e.get("kind") == "user" and e.get("requestId") == request_id), None)


def render_original(session: dict, start: str | None, stop: str | None) -> str:
    """The session's main conversation from the user message of request `start` (the session's start when None)
    up to, and not including, that of request `stop` (its end when None): user messages, the agent's text, each
    tool call with its input and its result (cut, but for the user's own AskUserQuestion answers). Thinking,
    harness housekeeping and subagents' own steps (the user never saw them) are left out."""
    events = _main(session)
    lo = _at(events, start) if start else 0
    hi = _at(events, stop) if stop else None
    return "\n\n".join(_render(session, events[lo or 0 : hi], "USER", "AGENT"))


def render_runs(candidate: dict, sent: list[str]) -> list[str]:
    """The re-run so far, one text per agent run: the message sent to the candidate (as sent, never the history
    the first carried atop it), then what it did, from the candidate's own session. A run begins at each of the
    user's messages on its main thread."""
    events = _main(candidate)
    starts = [i for i, e in enumerate(events) if is_real_user_event(e)]
    out = []
    for k, at in enumerate(starts):
        end = starts[k + 1] if k + 1 < len(starts) else len(events)
        message = sent[k] if k < len(sent) else strip_reminders(events[at].get("text") or "")
        out.append("\n\n".join([f"USER: {message}", *_render(candidate, events[at + 1 : end], "USER", "CANDIDATE")]))
    return out


WAITING = {
    "name": "waiting",
    "description": "Whether the agent is waiting on its user.",
    "input_schema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["waiting", "why"],
        "properties": {"waiting": {"type": "boolean"}, "why": {"type": "string"}},
    },
}


def waiting_on_user(model, reply: str) -> bool:
    """A cheap look at the candidate's last reply, made when no message of the user's remains, so the full
    decision (which reads the whole session) runs only when the candidate has asked something."""
    res = model.structured(
        "You read the last message a coding agent sent its user. Say whether it ends waiting on the user: asking "
        "a question, asking them to choose or confirm something, or saying it needs something from them before it "
        "can go on. A report of finished work, even with suggestions for next steps, is not waiting.",
        [],
        f"The agent's last message:\n<<<\n{reply}\n>>>\n\nCall waiting.",
        WAITING,
        effort="low",
        max_tokens=2000,
    )
    return bool(res.data["waiting"])


def task_parts(session: dict, start: str | None, messages: list[str | None]) -> list[str]:
    """The session's main conversation from the user message of request `start` on, cut at each of `messages`
    (request ids, in the script's order), rendered as `render_original` renders it: part k holds what came
    before message k since message k-1 (part 0: since the task's start), and the last what came after the last
    message. A decision about message k sends parts 0..k, each the same text in every decision and in every
    model's cell of the task, so all but the newest are read from the cache. A message the main thread doesn't
    hold, or holds before the message ahead of it, is cut where that one was: its part is empty, and nothing
    after it shows early."""
    events = _main(session)
    cuts = [(_at(events, start) if start else 0) or 0]
    for request_id in messages:
        at = _at(events, request_id) if request_id else None
        cuts.append(cuts[-1] if at is None else max(at, cuts[-1]))
    cuts.append(len(events))
    return ["\n\n".join(_render(session, events[a:b], "USER", "AGENT")) for a, b in zip(cuts, cuts[1:])]


def next_step(
    model, before_task: str, task_parts: list[str], current: dict | None, remaining: int, runs: list[str]
) -> dict:
    """The decision. `task_parts`: the original session from the task's start up to the message being
    considered, as `task_parts()` cuts it; `current`: the message ({user, answers}), or None when all have
    been sent or skipped; `remaining`: how many messages come after it."""
    if current:
        answers = "".join(
            f"\n(with it, the user answered: {a.get('question')} -> {a.get('answer')!r})"
            for a in current.get("answers") or []
        )
        now = (
            f"The user's next message from the original session:\n<<<\n{current.get('user')}\n>>>{answers}\n"
            f"After it, {remaining} more of the user's messages remain."
        )
    else:
        now = "All of the user's messages have been sent or skipped; none remain."
    # Ordered by how rarely each part changes, so a decision reads what came before the newest part from the
    # cache: the session before the task never changes, and the task's turns grow one increment per message
    # (both hour-long entries: every model's cell of the task reads them); the re-run grows one block per
    # agent run and is this cell's own. It lives an hour too: an agent run between two decisions often outlasts
    # 5 minutes, and a lapsed entry has the next decision write the whole re-run again.
    parts = [p for p in task_parts if p] or ["(nothing yet)"]
    runs = runs or ["(nothing yet)"]
    context = [
        f"THE ORIGINAL SESSION BEFORE THE TASK:\n\n{before_task or '(the task starts the session)'}",
        f"THE ORIGINAL SESSION FROM THE TASK'S START, UP TO THE MESSAGE BELOW:\n\n{parts[0]}",
        *parts[1:],
        f"THE RE-RUN SO FAR, one agent run after another:\n\n{runs[0]}",
        *runs[1:],
    ]
    last_part = len(parts)
    res = model.structured(
        SYSTEM,
        context,
        f"{now}\n\nCall next_step.",
        TOOL,
        effort="low",
        max_tokens=8000,
        marks=[0, last_part, len(context) - 1],
        hour=frozenset({0, last_part, len(context) - 1}),
    )
    return res.data
