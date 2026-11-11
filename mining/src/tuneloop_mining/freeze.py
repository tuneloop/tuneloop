"""Freeze: a spec version that passed verification, copied into an immutable
task (`tr_tasks`), the only thing a replay, the user simulator, the
environment agent and the grader read (docs/session-analytics.md, E7).
Enterprise's `mine/freeze.py`, ported.

A frozen task has two halves:

  sandbox  what the replaying agent gets: the snapshot its sandbox starts from
           (the provider's own reference: a task frozen on one provider
           replays on it), the first message, the history before the task, the
           folder it starts in, its labels, and the test commands its work is
           run against (the verifier's, each run once at the task's start)
  host     what never reaches it: the replay script and the session through
           the task for the user simulator, the recorded outside calls with
           their whole inputs and outputs for the environment agent, the
           reference for the grader, the verification

The history is the session document as it stood when the task began: its
events before the task's first message, with the calls and subagent runs
they made, and nothing that sums up the whole session. It goes to an agent as
plain text, rendered and cut to that agent's budget where it is read.
Everything large is a blob in the gateway's blob store, redacted.

A task's id hashes its task, spec, snapshot and verifier version, so freezing
again changes nothing, and a task fixed, drafted, snapshotted or judged again
since freezes as a new row. A frozen task joins each ready dataset that holds
it until the dataset has the tasks it asked for (`db.add_to_datasets`). A
freezing made under older snapshot or verifier versions than the worker runs
is never reused (migration 046): its task is mined again.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import asdict

from . import rules
from .outside import script_sources
from .session import Document, unix
from .spec import SPEC_VERSION, CapturedCall, TaskSpec

VERSION = 3  # 2: a recorded call keeps the sources of the scripts it ran; 3: the tests the verifier ran
INLINE = 4000  # a call's input up to this many characters stays in the row; a longer one is a blob
_KEPT = ("sessionId", "source", "project", "startedAt", "git")  # what the document says that isn't a sum of it


def task_id(task_key: str, spec_hash: str, snapshot_ref: str, verify_version: int) -> str:
    return (
        "tr-" + hashlib.sha256(f"{task_key}\n{spec_hash}\n{snapshot_ref}\n{verify_version}".encode()).hexdigest()[:12]
    )


def _ids(events: list[dict], kind: str, key: str) -> set:
    return {b.get(key) for e in events for b in e.get("blocks") or [] if b.get("type") == kind}


def _slice(raw: dict, main: list[dict], until: float, end: str) -> dict:
    """The document cut to these main-thread events, with the calls and the
    subagent runs they made, as those stood at `until` (unix seconds): a
    subagent can run on after the turn that spawned it, in the background, so
    its thread is cut by time, and a call of its whose output came later is
    left out."""
    every = raw.get("toolCalls") or []
    used = _ids(main, "tool_use", "id")
    used |= {c.get("id") for c in every if c.get("parentId") in used}  # a Codex `exec` call's: its program's
    subs = [s for s in raw.get("subagents") or [] if s.get("toolUseId") in used]
    agents = {s.get("agentId") for s in subs}
    theirs = [
        e
        for e in raw.get("events") or []
        if e.get("agentId") in agents
        and not e.get("abandoned")
        and (ts := unix(e.get("ts"))) is not None
        and ts < until
    ]
    used |= _ids(theirs, "tool_use", "id") & _ids(theirs, "tool_result", "toolUseId")
    calls = [c for c in every if c.get("id") in used or c.get("parentId") in used]
    return rules.redact(
        {
            **{k: raw.get(k) for k in _KEPT if k in raw},
            "events": main + theirs,
            "toolCalls": calls,
            "subagents": subs,
            "through": end,
        }
    )


def _main(raw: dict) -> list[dict]:
    return [e for e in raw.get("events") or [] if not e.get("agentId") and not e.get("abandoned")]


def _at(event: dict | None) -> float:
    """When the main thread reached an event: the time a slice ends at. None,
    the session's end; an event with no time, the start of time, so nothing
    of a subagent's is kept that might have come after it."""
    if event is None:
        return float("inf")
    ts = unix(event.get("ts"))
    return ts if ts is not None else float("-inf")


def history_slice(raw: dict, first_request_id: str) -> dict | None:
    """The session before a main-thread task's first message; None when the
    task starts the session."""
    main = _main(raw)
    at = next(
        (i for i, e in enumerate(main) if e.get("kind") == "user" and e.get("requestId") == first_request_id), None
    )
    if not at:
        return None
    return _slice(raw, main[:at], _at(main[at]), f"before {first_request_id}")


def session_slice(raw: dict, last_request_id: str, openings: set[str]) -> dict:
    """The session through a main-thread task's last turn: what the user
    simulator may read of the original, never what came after. The turn ends
    at the next request that opens one: a request can carry several user
    messages (context, then the ask), which are all the one turn."""
    main = _main(raw)
    last = next(
        (i for i, e in enumerate(main) if e.get("kind") == "user" and e.get("requestId") == last_request_id), None
    )
    end = len(main)
    if last is not None:
        end = next(
            (
                i
                for i in range(last + 1, len(main))
                if main[i].get("kind") == "user"
                and main[i].get("requestId") in openings
                and main[i].get("requestId") != last_request_id
            ),
            len(main),
        )
    return _slice(raw, main[:end], _at(main[end] if end < len(main) else None), f"through {last_request_id}")


def recorded_calls(calls: list[CapturedCall], doc: Document, blobs) -> list[dict]:
    """The captured calls with their whole inputs and outputs, redacted: the
    environment agent's material. A call that ran a script the session wrote
    keeps that script's source as it stood then (`scripts`: {path: blob})."""
    by_id = {c.id: c for c in doc.calls}
    sources = script_sources(doc.calls, doc.project.get("cwd") or "/")
    out = []
    for c in calls:
        call = by_id.get(c.tool_id)
        text = rules.redact(call.input if isinstance(call.input, str) else json.dumps(call.input)) if call else ""
        result = call.result if call else ""
        out.append(
            {
                **asdict(c),
                "input": text if len(text) <= INLINE else None,
                "input_blob": blobs.put(text.encode()) if len(text) > INLINE else None,
                "output_blob": blobs.put(rules.redact(result).encode()) if call else None,
                "output_chars": len(result),
                "found": call is not None,
                "scripts": {p: blobs.put(rules.redact(src).encode()) for p, src in sources.get(c.tool_id, {}).items()},
            }
        )
    return out


def halves(
    spec: TaskSpec, version: int, raw: dict, openings: set[str], row: dict, verification: dict, blobs
) -> tuple[dict, dict]:
    """(sandbox, host) of a task: everything a replay reads."""
    s, state, summary = spec.source, row.get("state") or {}, row.get("summary") or {}
    start = summary.get("start") or {}
    main = s.agent_id == "main"
    history = history_slice(raw, s.first_request_id) if main else None
    root = start.get("path")
    checkouts = {root: {}, **(state.get("checkouts") or {})} if root else dict(state.get("checkouts") or {})
    sandbox = {
        "task_type": spec.task_type,
        "labels": s.labels,
        "repo": spec.repo,
        "harness": raw.get("source"),
        "snapshot": {"provider": row.get("provider"), "ref": row.get("ref"), "key": s.snapshot},
        "input": spec.input.text,
        "history": {
            "blob": blobs.put(json.dumps(history).encode()),
            "turns": spec.prefix.turns,
            "events": len(history["events"]),
        }
        if history
        else None,
        "cwd": state.get("cwd") or (raw.get("project") or {}).get("cwd") or root,
        "checkouts": [
            {"path": p, "repo": c.get("repo") or spec.repo, "base": c.get("base") or start.get("commit")}
            for p, c in sorted(checkouts.items(), key=lambda kv: (kv[0] != root, kv[0]))
        ],
        "started": summary.get("started"),  # the checkouts' history stops here
    }
    findings = verification.get("findings") or {}
    if "tests" in findings:  # the ones the verifier picked and ran (`verify_agent.run_tests`); none is none
        sandbox["tests"] = [
            {"workdir": t.get("workdir") or "", "command": t["command"], "why": t.get("why") or ""}
            for t in findings["tests"]
        ]
    host = {
        "source": asdict(s),
        "draft_version": version,
        "spec_hash": spec.content_hash(),
        "spec_version": SPEC_VERSION,
        "replay": [asdict(m) for m in spec.replay],
        "session": {"blob": blobs.put(json.dumps(session_slice(raw, s.last_request_id, openings)).encode())}
        if main
        else None,
        "captured_calls": recorded_calls(spec.captured_calls, Document(raw), blobs),
        "reference": asdict(spec.reference),
        "input_issues": [asdict(i) for i in spec.input.issues],
        "verification": {
            "verdict": verification.get("verdict"),
            "verify_version": verification.get("verify_version"),
            "model": verification.get("model"),
            "snapshot_ref": row.get("ref"),
            "summary": findings.get("summary"),
            "criteria": {k: v.get("verdict") for k, v in (findings.get("criteria") or {}).items()},
            "complexity": findings.get("complexity"),
            "task_type": findings.get("task_type"),
            "tests_dropped": [
                {"workdir": t.get("workdir") or "", "command": t.get("command") or "", "reason": t.get("reason")}
                for t in findings.get("tests_dropped") or []
            ],
        },
        "frozen_by": f"freeze v{VERSION}",
    }
    return sandbox, host


def title_of(spec: TaskSpec) -> str:
    """The first line of the first message: a title when the model gives none."""
    text = spec.input.text.strip()
    return text.splitlines()[0][:120] if text else spec.task_type
