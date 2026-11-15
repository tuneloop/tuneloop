"""What the readers get from a session built from its transcript, against the one the gateway built from its captured
requests (docs/local-session-import.md, piece 5: the gate is a diff).

`python -m tuneloop_mining.import_diff <captured.json> <openings.json> <imported.json> [--json]`

`captured.json` is the session's stored document (`session_blobs`), `openings.json` the ids of its requests that open
a turn (`db.openings`: `turn_kind` `user` or `subagent`), `imported.json` the document the import built (the
control plane's `@tuneloop/cp-import`). An imported document carries its own openings: the user messages whose
`turnKind` is one.

Compared as the readers read them, not field by field, since the two name turns differently (the gateway's
`requests.id`, the transcript's own ids): calls by the model's own tool-call ids, which both carry; turns by what
the developer wrote, in order; a subagent's run by its id; the start; attachments; what a rewind left.

Some differences are the import's on purpose, where the gateway's reading follows the wire rather than the
session: a turn's text leaves out the harness's own text sent with it, and a compaction's summary opens no turn.
The first is compared away here (`_turn_key`); the second shows as a captured turn the import has not. Others show as
they are (docs/local-session-import.md, Status): a system prompt the harness doesn't keep (OpenCode's `context` mark),
a tool's image result as the wire carried it rather than as the harness recorded it.
"""

from __future__ import annotations

import argparse
import difflib
import json
import re
import sys
from dataclasses import asdict, dataclass, field

from .session import Call, Document, SpanError, unix

OPENS = ("user", "subagent")


def imported_openings(doc: dict) -> set[str]:
    """An imported document's openings: what its user messages say they are (`turnKind`)."""
    return {
        e["requestId"]
        for e in doc.get("events") or []
        if e.get("kind") == "user" and e.get("requestId") and e.get("turnKind") in OPENS
    }


@dataclass
class Report:
    session_id: str
    counts: dict[str, int] = field(default_factory=dict)
    # Each difference: (what, detail), as few words as tell it.
    diffs: list[tuple[str, str]] = field(default_factory=list)

    def add(self, what: str, detail: str) -> None:
        self.counts[what] = self.counts.get(what, 0) + 1
        self.diffs.append((what, detail))


def _call(c: Call) -> dict:
    return {
        "name": c.name,
        "action": c.action,
        "agent": c.agent,
        "parent": c.parent,
        "is_error": c.is_error,
        "exit_code": c.exit_code,
        "polled": c.polled,
        "left_running": c.left_running,
        "input": c.input,
        "result": c.result,
    }


def _short(v, n: int = 80) -> str:
    s = v if isinstance(v, str) else json.dumps(v, sort_keys=True, default=str)
    s = s.replace("\n", "⏎")
    return s if len(s) <= n else s[: n - 1] + "…"


def _calls(r: Report, cap: Document, imp: Document) -> None:
    a, b = {c.id: c for c in cap.calls}, {c.id: c for c in imp.calls}
    r.counts["calls"] = len(a)
    for i in a.keys() - b.keys():
        r.add("call only captured", f"{a[i].name} {i}")
    for i in b.keys() - a.keys():
        r.add("call only imported", f"{b[i].name} {i}")
    for i in a.keys() & b.keys():
        x, y = _call(a[i]), _call(b[i])
        for k in x:
            if x[k] != y[k]:
                r.add(f"call {k}", f"{a[i].name} {i}: {_short(x[k])} | {_short(y[k])}")
    order_a = [c.id for c in cap.calls if c.id in b]
    order_b = [c.id for c in imp.calls if c.id in a]
    if order_a != order_b:
        r.add("call order", f"first apart at {next(n for n, (p, q) in enumerate(zip(order_a, order_b)) if p != q)}")


# A subagent's message to the main thread, inside the sentences Claude Code wraps it in on the wire; the
# transcript keeps the message alone.
_AGENT_MESSAGE = re.compile(r"<agent-message\b.*?</agent-message>", re.S)
# The harness's own text, which the gateway's turn holds when it went out in the developer's message and an import's
# turn leaves out: a local command's caveat, echo and output, an interrupt's marker, ToolSearch's note.
_MACHINERY = re.compile(
    r"<(local-command-caveat|command-name|command-message|command-args|local-command-stdout|local-command-stderr)>"
    r".*?</\1>|^\[Request interrupted[^\n]*$|^Tool loaded\.$",
    re.S | re.M,
)


def _turn_key(t) -> str:
    """What a turn is matched by: what the developer wrote, without the harness's text around it, on either side."""
    m = _AGENT_MESSAGE.search(t.user)
    text = m.group(0) if m else _MACHINERY.sub(" ", t.user)
    return " ".join(text.split())


def _turns(r: Report, cap: Document, cap_open: set[str], imp: Document, imp_open: set[str]) -> None:
    """Turns as the study path reads them: opened only where the developer sent something (`asks`)."""
    ta, tb = cap.turns(cap_open), imp.turns(imp_open)
    r.counts["turns"] = len(ta)
    m = difflib.SequenceMatcher(a=[_turn_key(t) for t in ta], b=[_turn_key(t) for t in tb], autojunk=False)
    for op, i1, i2, j1, j2 in m.get_opcodes():
        if op == "equal":
            for x, y in zip(ta[i1:i2], tb[j1:j2]):
                if x.agent.strip() != y.agent.strip():
                    r.add("turn agent", f"#{x.idx}: {_short(x.agent)} | {_short(y.agent)}")
                ca, cb = [c.id for c in x.calls], [c.id for c in y.calls]
                if ca != cb:
                    r.add("turn calls", f"#{x.idx}: {len(ca)} | {len(cb)}, {len(set(ca) ^ set(cb))} not in both")
                if x.ts is not None and y.ts is not None and abs(x.ts - y.ts) > 5:
                    r.add("turn ts", f"#{x.idx}: {y.ts - x.ts:+.1f}s")
                aa = [(b.get("type"), b.get("mediaType"), b.get("sha256")) for b in cap.attached(x.request_id)]
                ab = [(b.get("type"), b.get("mediaType"), b.get("sha256")) for b in imp.attached(y.request_id)]
                if aa != ab:
                    r.add("turn attachments", f"#{x.idx}: {aa} | {ab}")
                _span(r, x, y, cap, cap_open, imp, imp_open)
            continue
        for t in ta[i1:i2]:
            r.add("turn only captured", f"#{t.idx}: {_short(t.user)}")
        for t in tb[j1:j2]:
            r.add("turn only imported", f"#{t.idx}: {_short(t.user)}")


def _span(r: Report, x, y, cap: Document, cap_open: set[str], imp: Document, imp_open: set[str]) -> None:
    """The turn as a task of its own: the calls before it and its own, as prep reads them."""

    def ids(doc: Document, t, openings: set[str]):
        try:
            s = doc.span("main", t.request_id, t.request_id, openings)
        except SpanError as e:
            return str(e)
        return [c.id for c in s.before], [c.id for c in s.task]

    a, b = ids(cap, x, cap_open), ids(imp, y, imp_open)
    if isinstance(a, str) or isinstance(b, str):
        if a != b:
            r.add("span error", f"#{x.idx}: {_short(a)} | {_short(b)}")
        return
    if a[0] != b[0]:
        r.add("span before", f"#{x.idx}: {len(a[0])} | {len(b[0])}")
    if a[1] != b[1]:
        r.add("span task", f"#{x.idx}: {len(a[1])} | {len(b[1])}")


def _runs(r: Report, cap: Document, imp: Document) -> None:
    ia = {s.get("agentId") for s in cap.subagents}
    ib = {s.get("agentId") for s in imp.subagents}
    r.counts["subagents"] = len(ia)
    for i in ia - ib:
        r.add("subagent only captured", str(i))
    for i in ib - ia:
        r.add("subagent only imported", str(i))
    for i in sorted(ia & ib):
        x, y = cap.run(i), imp.run(i)
        if " ".join(x.brief.split()) != " ".join(y.brief.split()):
            r.add("run brief", f"{i}: {_short(x.brief)} | {_short(y.brief)}")
        if x.report.strip() != y.report.strip():
            r.add("run report", f"{i}: {_short(x.report)} | {_short(y.report)}")
        if [c.id for c in x.calls] != [c.id for c in y.calls]:
            r.add("run calls", f"{i}: {len(x.calls)} | {len(y.calls)}")
        if (x.spawn and x.spawn.id) != (y.spawn and y.spawn.id):
            r.add("run spawn", f"{i}: {x.spawn and x.spawn.id} | {y.spawn and y.spawn.id}")
        errors = []
        for doc in (cap, imp):
            try:
                doc._subagent_span(i)
                errors.append(None)
            except SpanError as e:
                errors.append(str(e))
        if errors[0] != errors[1]:
            r.add("run span error", f"{i}: {_short(errors[0])} | {_short(errors[1])}")


def _start(r: Report, cap: Document, imp: Document) -> None:
    a, b = cap.git.get("start") or {}, imp.git.get("start") or {}
    for k in ("source", "cwd", "remote", "branch", "commit", "dirty", "dirtyFiles"):
        if a.get(k) != b.get(k):
            r.add(f"start {k}", f"{_short(a.get(k))} | {_short(b.get(k))}")


def _abandoned(r: Report, cap: Document, imp: Document) -> None:
    def left(doc: Document) -> set[str]:
        return {
            b.get("id") or b.get("toolUseId") or " ".join((b.get("text") or "").split())[:200]
            for e in doc.events
            if e.get("abandoned")
            for b in e.get("blocks") or []
            if b.get("type") in ("tool_use", "tool_result", "text")
        }

    a, b = left(cap), left(imp)
    r.counts["abandoned"] = len(a)
    if a - b:
        r.add("abandoned only captured", f"{len(a - b)} blocks")
    if b - a:
        r.add("abandoned only imported", f"{len(b - a)} blocks")


def _marks(r: Report, cap: Document, imp: Document) -> None:
    def marks(doc: Document) -> list[str]:
        return [e.get("subtype") or "" for e in doc.events if e.get("kind") == "system" and not e.get("agentId")]

    a, b = marks(cap), marks(imp)
    for k in sorted(set(a) | set(b)):
        if a.count(k) != b.count(k):
            r.add("system marks", f"{k}: {a.count(k)} | {b.count(k)}")


# How far past the captured session's last event an imported one is still compared: a transcript's times are
# Claude Code's, a capture's the gateway's.
SLACK_S = 120


def _window(captured: dict, imported: dict, r: Report) -> dict:
    """The imported document cut to the time the capture covers: a session can go on past what the gateway saw (a
    harness pointed elsewhere, a session still running), and what it never saw is no difference of the import's."""
    start, end = unix(captured.get("startedAt")), unix(captured.get("endedAt"))
    if start is None or end is None:
        return imported

    def inside(ts) -> bool:
        t = unix(ts)
        return t is None or start - SLACK_S <= t <= end + SLACK_S

    events = [e for e in imported.get("events") or [] if inside(e.get("ts"))]
    calls = [c for c in imported.get("toolCalls") or [] if inside(c.get("ts"))]
    if dropped := len(imported.get("events") or []) - len(events):
        r.counts["imported events outside the capture"] = dropped
    return {**imported, "events": events, "toolCalls": calls}


def diff(captured: dict, openings: set[str], imported: dict) -> Report:
    r = Report(captured.get("sessionId") or "")
    imported = _window(captured, imported, r)
    cap, imp = Document(captured), Document(imported)
    cap_open, imp_open = cap.asks(openings), imp.asks(imported_openings(imported))
    _calls(r, cap, imp)
    _turns(r, cap, cap_open, imp, imp_open)
    _runs(r, cap, imp)
    _start(r, cap, imp)
    _abandoned(r, cap, imp)
    _marks(r, cap, imp)
    return r


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("captured")
    p.add_argument("openings")
    p.add_argument("imported")
    p.add_argument("--json", action="store_true", help="the report as JSON")
    a = p.parse_args(argv)
    with open(a.captured) as f:
        captured = json.load(f)
    with open(a.openings) as f:
        openings = set(json.load(f))
    with open(a.imported) as f:
        imported = json.load(f)
    r = diff(captured, openings, imported)
    if a.json:
        print(json.dumps(asdict(r)))
    else:
        print(f"{r.session_id}: {r.counts}")
        for what, detail in r.diffs:
            print(f"  {what}: {detail}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
