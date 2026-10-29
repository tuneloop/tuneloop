"""A stored session document, as replay reads it.

The gateway's rebuild writes one per session (`crates/core/src/session`,
`session_blobs`): a port of enterprise's `Session`, with its events, its tool
calls and its subagents, and a `git` section saying where it started. Replay
needs the calls in the order they ran, each with the thread that made it, and a
candidate task's span: the calls before it and its own.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime


class SpanError(Exception):
    """A candidate whose span the document doesn't hold: its first request,
    or a subagent's spawning call, is missing."""


@dataclass
class Call:
    id: str
    name: str
    action: str
    input: dict | str
    result: str
    is_error: bool
    ts: float | None
    agent: str | None  # None: the main thread
    order: int  # its place in the document, for calls made at the same moment


@dataclass
class Span:
    start: float | None
    before: list[Call]
    task: list[Call]
    spawn: Call | None = None
    isolated: bool = False


def unix(ts: str | None) -> float | None:
    """Seconds since the epoch, from the document's ISO 8601 times."""
    if not ts:
        return None
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def result_text(raw) -> str:
    """A tool result as the model saw it: a string, content blocks, or an
    agent's own object (stdout and stderr)."""
    if raw is None:
        return ""
    if isinstance(raw, str):
        return raw
    if isinstance(raw, list):
        return "\n".join(b.get("text", "") for b in raw if isinstance(b, dict))
    if isinstance(raw, dict):
        parts = [raw.get(k) for k in ("stdout", "stderr", "output", "content", "text")]
        if any(isinstance(p, str) for p in parts):
            return "\n".join(p for p in parts if isinstance(p, str))
        return result_text(raw.get("content")) if isinstance(raw.get("content"), list) else ""
    return str(raw)


class Document:
    def __init__(self, doc: dict):
        self.doc = doc
        self.source: str = doc.get("source") or ""
        self.session_id: str = doc.get("sessionId") or ""
        self.git: dict = doc.get("git") or {}
        self.project: dict = doc.get("project") or {}
        self.events: list[dict] = doc.get("events") or []
        self.subagents: list[dict] = doc.get("subagents") or []
        # Which thread made each call: the assistant message that asked for it.
        agent_of = {
            b.get("id"): e.get("agentId")
            for e in self.events if e.get("kind") == "assistant"
            for b in e.get("blocks") or [] if b.get("type") == "tool_use"
        }
        calls = []
        for i, tc in enumerate(doc.get("toolCalls") or []):
            result = tc.get("result") or {}
            calls.append(Call(
                id=tc.get("id") or "", name=tc.get("name") or "", action=tc.get("action") or "",
                input=tc.get("input") if isinstance(tc.get("input"), (dict, str)) else {},
                result=result_text(result.get("raw")), is_error=bool(result.get("isError")),
                ts=unix(tc.get("ts")), agent=agent_of.get(tc.get("id")), order=i))
        # In the order they ran: the rebuild writes the main thread's first, then
        # each subagent's, so time decides and the document breaks ties.
        self.calls = sorted(calls, key=lambda c: (c.ts if c.ts is not None else float("inf"), c.order))

    def _opening(self, agent: str | None, request_id: str) -> dict | None:
        return next((e for e in self.events if e.get("kind") == "user" and e.get("requestId") == request_id
                     and e.get("agentId") == agent), None)

    def span(self, agent_id: str, first_request_id: str, last_request_id: str, openings: set[str]) -> Span:
        """A candidate's calls (`tr_candidates`): the ones before it and its own.
        `openings` are the request ids that open a turn (`user` and
        `subagent` requests), which end a main-thread task's last turn."""
        if agent_id != "main":
            return self._subagent_span(agent_id)
        first = self._opening(None, first_request_id)
        last = self._opening(None, last_request_id)
        if not first or not last:
            raise SpanError(f"the task's first or last request is not in the session ({first_request_id}, {last_request_id})")
        start, after = unix(first.get("ts")), unix(last.get("ts"))
        nxt = next((unix(e.get("ts")) for e in self.events
                    if e.get("kind") == "user" and not e.get("agentId") and e.get("requestId") in openings
                    and e.get("requestId") != last_request_id and (unix(e.get("ts")) or 0) > (after or 0)), None)
        end = nxt if nxt is not None else float("inf")
        before = [c for c in self.calls if c.ts is not None and start is not None and c.ts < start]
        task = [c for c in self.calls if c.ts is not None and start is not None and start <= c.ts < end]
        return Span(start, before, task)

    def _subagent_span(self, agent_id: str) -> Span:
        """A subagent's run: everything before its spawning call (by time:
        calls made with it, at the same moment, are not before it), then its
        own calls."""
        meta = next((s for s in self.subagents if s.get("agentId") == agent_id), None)
        spawn = next((c for c in self.calls if meta and c.id == meta.get("toolUseId")), None)
        if not spawn or spawn.ts is None:
            raise SpanError(f"subagent {agent_id}'s spawning call is not in the session")
        before = [c for c in self.calls if c.ts is not None and c.ts < spawn.ts and c.agent != agent_id]
        task = [c for c in self.calls if c.agent == agent_id]
        isolated = isinstance(spawn.input, dict) and spawn.input.get("isolation") == "worktree"
        return Span(spawn.ts, before, task, spawn=spawn, isolated=isolated)
