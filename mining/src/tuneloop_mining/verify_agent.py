"""Verify, the model's half (docs/session-analytics.md, E7): an agent that
reads the task in the sandbox the task starts from, and returns a verdict per
criterion with evidence and the fixes `fix.py` can apply. Enterprise's
`mine/verify_agent.py`, ported.

Enterprise ran `claude -p` over a folder it laid out on the host. Here the
sandbox is the task's own: started from its snapshot, with no network, the
checkouts at the developer's own paths. The loop runs in the mining worker,
which asks the organization's mining model through the gateway (`llm.py`);
when the model asks for a command, the worker runs it in the sandbox through
the provider and sends back what it printed. So the sandbox never holds a key
or reaches anything, and since it is thrown away after, the model's one tool
is a shell, with no list of allowed commands.

The cards it reads, in `/tr/verify`:
  TASK.md        what a replay gives the candidate: first message, history,
                 later user messages, the sandbox, the recorded outside calls
  REFERENCE.md   the reference (and reference.patch for code)
  SESSION.md     the whole session, the task's turns marked
  CHECKS.md      the mechanical checks, and the fixes applied before
  recorded/      each recorded outside call, what it was asked and what it
                 returned: with no network, the verifier's only view of them

The verifier's own reading of the task's type and complexity is recorded,
never applied: the router's labels are the task's slice.
"""

from __future__ import annotations

import io
import json
import posixpath
import re
import shlex
import tarfile
import tempfile
from dataclasses import dataclass
from pathlib import Path

from . import rules
from .curate import _clip, tool_line
from .draft import Snapshot
from .llm import ModelError, Usage
from .replay import prep, tests_check
from .session import Call, Run, Turn
from .spec import CapturedCall, TaskSpec
from .verify import Check

HOME = "/tr/verify"
MAX_TURNS = 60  # model turns, each with as many commands as it asks for
COMMAND_S = 120
# The test commands it names, run after a pass verdict: at most this many, each up to TEST_S, inside the verify lease.
MAX_TESTS = 6
TESTS_RUN = "/tr/tests-run"
TESTS_COPY = "/tmp/tr-tests-copy"
TEST_LOG_CLIP = 2000
OUTPUT_CLIP = 20_000
RECORDED_CLIP = 100_000  # a recorded output kept for the verifier, at most
CRITERIA = ["well_specified", "reference_sound", "environment_sufficient", "no_leakage", "type_and_span"]
ACTIONS = ["trim_span", "split_span", "merge_span", "edit_input", "edit_replay", "edit_reference"]
LEVELS = ["trivial", "routine", "substantial", "open-ended"]

SYSTEM = """You verify a benchmark task mined from a recorded coding-agent session. You do not do the task: you decide whether it is fit to be replayed and graded, and if not, what would fix it.

How the task is replayed: another agent (the candidate) gets the task's first message, with the session before the task given to it as history. It works in a sandbox made from the session itself: each checkout at the commit the session started from, with its git history as of then; the session's own work before the task run again on it (its edits, the shell commands that changed files, the commits it made); and the files the session wrote outside the checkouts before the task. The sandbox has no network. Outside calls the session made (databases, clusters, GitHub, Jira, the web, MCP tools) are played back from their recordings: the candidate's call gets a recorded output whenever a recording holds what it asks for, however the call is written; a call for anything no recording holds gets "no access". A simulated user replays the user's later messages in the task, rewritten or skipped to fit what the candidate did; it sees the candidate's work, not the original agent's. The candidate's result is graded against the reference.

You are in that same sandbox, as the candidate starts it: the checkouts are at their original absolute paths. /tr/verify holds:
- TASK.md: the task as the candidate meets it: first message, history, later user messages, sandbox, recorded calls, and what the first message names that the sandbox lacks.
- REFERENCE.md (and reference.patch for code): what the result is graded against.
- SESSION.md: the whole session with the task's turns marked, including what came after the task (that shows what the user did with the result). Turns are numbered as there; use those numbers.
- CHECKS.md: mechanical checks already run, and what they found.
- recorded/: each recorded outside call, what it was asked and what it returned, as the session got it; TASK.md names each one's file. Check a reference that rests on a database row, a ticket, a PR or a page against these.
Run commands with the bash tool. Each runs in a fresh shell in /tr/verify (cd inside the command to go elsewhere), with no network. Use it to read: cat, sed -n, grep, find, git log, show, diff. Do not change the checkouts: judge them as the candidate gets them.

Judge five criteria. Each is pass, fix (a fix from the list below makes it sound) or drop.

1. well_specified. Given the first message, the history and the sandbox, with the simulated user answering, a capable agent can work out what to deliver. It fails when the first message points at what the candidate cannot see (an image, a URL with no recorded call, a file not in the sandbox, "the error above" when the history lacks it); when later user messages only make sense against the original agent's exact output ("do option 3", "fix the second one") and could not be mapped onto different work; or when the reference embodies a decision the user made outside the session. Fixes: edit_input (resolve the reference, or state the decision the user made), edit_replay (reword or drop a later message).

2. reference_sound. The reference is what the user accepted for exactly this task's asks: nothing more (later asks, housekeeping such as commit, push or PR, work from before the task) and nothing less. Check it against the session (what was asked; what the user kept, corrected or rejected) and against the sandbox: a code change makes sense on the starting tree; central claims are true in the sandbox and are what any correct answer must contain, not one way of doing it. Fix for a text reference: edit_reference (what to remove or add). A code reference is what the task's own calls changed when the session was run again, and is not edited: when it holds more or less than this task asked, the fix is a span change that ends the task where its work ends (trim_span, split_span); otherwise drop.

3. environment_sufficient. What the original agent relied on during the task is in the sandbox or a recorded call: files it read, git history, database rows, cluster state, tickets, pages. Use TASK.md's sandbox and recorded calls, and check in SESSION.md and in the sandbox what the agent actually used. When the data it used was recorded, this passes, even though a candidate may ask for it differently or ask for more. Writes the candidate attempts are refused, so the world it meets is the one at the task's start: reads marked withheld (made after the original agent's own write, or stale) are never played back. Do not fail a task because a withheld read is unavailable. No other file can be added to the sandbox. If the task depends on a file the sandbox lacks, drop it; if it only glanced at one, say so and pass. Drop when the work needs a missing file, a service the candidate would have to run itself (a server or database it starts, writes to and checks), a GUI, a person, or data the session never recorded.

4. no_leakage. The answer is not reachable without doing the work: not already stated in the history before the task, not in a later user message or the agent text it answers, not already in the sandbox (the change already made, the document already written). Fixes: trim_span (start the task where the leak cannot reach it), edit_replay.

5. type_and_span. It is one task: one ask, or a set the user asked for in one message. The span starts at the ask and ends when the result was delivered, without trailing housekeeping or leading questions the user later corrected. Fixes: trim_span, split_span (keep the one task the fix describes), merge_span (with a neighbouring span that is the same task). A subagent's run is one run: its span is not changed. Drop when it is not a task: chit-chat, or a question with nothing the sandbox lets anyone check.

Also say what type of task you find it to be and rate its complexity from the work itself: trivial (a lookup or one-line change), routine (a contained change or answer touching a few files), substantial (multi-file work, or analysis that needs real investigation), open-ended (a design or research problem without a single answer). Both are recorded beside the task's own labels and change nothing.

Also name the tests a replay runs on the candidate's work (tests). When the reference is a code change, give one entry per project that holds a file the reference changes: workdir, that project's folder relative to the checkout's root ("" for the root); command, how the repo itself runs that project's tests (its CI workflows, package scripts, Makefile or README), scoped to that project; why, where you found it. A replay runs each in its folder with no network, in the sandbox as it is (nothing installed beyond what is there), and stops it at 10 minutes. Where the runner can write a JUnit report, have it write one to "$TR_JUNIT" (pytest --junitxml="$TR_JUNIT"; vitest run --reporter=junit --outputFile="$TR_JUNIT"); otherwise its exit code is what is read. You need not run them: after your verdict each is run once at the task's start, and one that cannot run here (it needs a database or a service the sandbox lacks, say) is dropped, with what it printed. For a reference that is not a code change, give none.

Rules:
- Base every finding on evidence you checked, citing turns ("turn 12") and sandbox paths. Read the task's turns and what follows them in SESSION.md, and look in the sandbox; do not stop at the cards.
- A criterion passes unless you found a concrete problem. Do not fail it for a detail a strong agent would reasonably decide on its own.
- Prefer fix to drop when a fix in the list makes the task sound. Make each fix specific enough to apply without re-reading the session: which turn, which words, which file, what to change to. For a span change, give the new first and last turn in `turns`.
- The verdict is drop if any criterion is drop, else fix if any is fix, else pass.
- Finish by calling verdict once."""

PROMPT = (
    "Verify the task in /tr/verify. Start with TASK.md and CHECKS.md, then REFERENCE.md, then read the task's turns "
    "in SESSION.md and what came after them, checking against the sandbox as you go. Finish by calling verdict."
)

_FIX = {
    "type": "object",
    "additionalProperties": False,
    "required": ["action", "detail", "turns"],
    "properties": {
        "action": {"type": "string", "enum": ACTIONS},
        "detail": {
            "type": "string",
            "description": "Exactly what to change, specific enough to apply without the session.",
        },
        "turns": {
            "type": "array",
            "items": {"type": "integer"},
            "description": "The turns it concerns; for a span change, the new first and last turn.",
        },
    },
}
_CRITERION = {
    "type": "object",
    "additionalProperties": False,
    "required": ["verdict", "evidence", "fixes"],
    "properties": {
        "verdict": {"type": "string", "enum": ["pass", "fix", "drop"]},
        "evidence": {
            "type": "array",
            "items": {"type": "string"},
            "description": "What you checked and found, citing turns and sandbox paths.",
        },
        "fixes": {"type": "array", "items": _FIX},
    },
}
_TEST = {
    "type": "object",
    "additionalProperties": False,
    "required": ["workdir", "command", "why"],
    "properties": {
        "workdir": {
            "type": "string",
            "description": "The project's folder, relative to the checkout's root; empty for the root.",
        },
        "command": {
            "type": "string",
            "description": 'Runs that project\'s tests offline, in its folder, writing JUnit to "$TR_JUNIT" if it can.',
        },
        "why": {"type": "string", "description": "Where the repo runs its tests so: a CI workflow, a script, a doc."},
    },
}
SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["criteria", "complexity", "task_type", "tests", "verdict", "summary"],
    "properties": {
        "criteria": {
            "type": "object",
            "additionalProperties": False,
            "required": CRITERIA,
            "properties": {c: _CRITERION for c in CRITERIA},
        },
        "complexity": {
            "type": "object",
            "additionalProperties": False,
            "required": ["level", "why"],
            "properties": {"level": {"type": "string", "enum": LEVELS}, "why": {"type": "string"}},
        },
        "task_type": {
            "type": "object",
            "additionalProperties": False,
            "required": ["type", "why"],
            "properties": {"type": {"type": "string"}, "why": {"type": "string"}},
        },
        "tests": {
            "type": "array",
            "items": _TEST,
            "description": "One per project the reference changes; none for a reference that is not code.",
        },
        "verdict": {"type": "string", "enum": ["pass", "fix", "drop"]},
        "summary": {"type": "string", "description": "Two or three sentences: the verdict and the main reason."},
    },
}
BASH = {
    "name": "bash",
    "description": "Run a command in the task's sandbox, in a fresh shell in /tr/verify. It has no "
    "network. Its output comes back clipped to the start and the end.",
    "input_schema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["command"],
        "properties": {"command": {"type": "string"}},
    },
}
VERDICT = {"name": "verdict", "description": "Your result. Call it once, at the end.", "input_schema": SCHEMA}


# --- the cards -----------------------------------------------------------------------------


def _span(spec: TaskSpec, turns: list[Turn]) -> tuple[int, int] | None:
    by_id = {t.request_id: t.idx for t in turns}
    s = spec.source
    if s.agent_id != "main" or s.first_request_id not in by_id or s.last_request_id not in by_id:
        return None
    return by_id[s.first_request_id], by_id[s.last_request_id]


def task_card(spec: TaskSpec, snap: Snapshot, turns: list[Turn], harness: str) -> str:
    s, span = spec.source, _span(spec, turns)
    turn_of = {t.request_id: t.idx for t in turns}
    where = (
        f"session {s.session_id}, turns {span[0]}-{span[1]}"
        if span
        else f"session {s.session_id}, the subagent run {s.agent_id}"
    )
    labels = ", ".join(f"{k} {v}" for k, v in sorted(s.labels.items()) if k != "task_type")
    out = [
        "# Task",
        "",
        f"Type: {spec.task_type} (the router's label){f'; other labels: {labels}' if labels else ''}.",
        f"Source: {where} ({harness} harness).",
        f"Works in: {snap.root} ({spec.repo}).",
        "",
        "## First message (what the candidate receives)",
        "<<<",
        spec.input.text,
        ">>>",
    ]
    if spec.input.issues:
        out.append(
            "What it names that the sandbox can't resolve: "
            + "; ".join(f"{i.kind}: {i.detail}" for i in spec.input.issues)
        )
    out += [
        "",
        "## History given before it",
        (
            f"The session's turns 0-{span[0] - 1}, as SESSION.md shows them before the task marker."
            if span[0] > 0
            else "None: the task starts the session."
        )
        if span
        else "None: a subagent starts from its brief.",
        "",
        "## Later user messages (the simulated user replays these, rewritten or skipped to fit the candidate's work)",
    ]
    for m in spec.replay:
        out.append(
            f'- turn {turn_of.get(m.request_id, "?")}, answering "{_clip(m.replying_to, 300)}":\n'
            f'  "{_clip(m.user, 1500)}"'
        )
        out += [f"  (asked: {a.get('question')} -> {a.get('answer')!r})" for a in m.answers]
    if not spec.replay:
        out.append("None.")
    out += ["", "## Sandbox"]
    for root, checkout in sorted(snap.checkouts.items(), key=lambda kv: (kv[0] != snap.root, kv[0])):
        base, files = checkout.get("base") or "", sorted(checkout.get("files") or {})
        edits = (
            (
                f", plus {len(files)} files as the session had changed them by the task's start: "
                f"{', '.join(files[:12])}{' ...' if len(files) > 12 else ''}"
            )
            if files
            else ""
        )
        gone = f"; {len(checkout['deleted'])} files it had deleted" if checkout.get("deleted") else ""
        out.append(
            f"- {root}: {spec.repo} at {base[:9] or 'the session start'}, with its history up to the task's "
            f"start{edits}{gone}{' <- the task works here' if root == snap.root else ' (a worktree)'}"
        )
    for path in sorted(snap.state.get("outside") or {}):
        out.append(f"- {path}: a file the session wrote before the task")
    calls = spec.captured_calls
    number = {c.tool_id: n for n, c in enumerate(calls, 1)}
    before = [c for c in calls if not c.in_task]
    shown = before[max(0, len(before) - max(0, 80 - (len(calls) - len(before)))) :]
    out += [
        "",
        f"## Recorded outside calls ({len(calls)}; answered from recordings, except writes, which are refused, "
        "and reads marked withheld)",
    ]
    if len(shown) < len(before):
        out.append(f"- ... {len(before) - len(shown)} earlier calls, before the task")
    for c in shown + [c for c in calls if c.in_task]:
        out.append(
            f"- turn {c.turn}{' [in task]' if c.in_task else ''} {c.kind}{' WRITE' if c.write else ''}"
            f"{f' [withheld: {c.withheld}]' if c.withheld else ''}: {_clip(c.call, 200)}"
            f" -> recorded/{_recording(number[c.tool_id], c)}"
        )
    if not calls:
        out.append("None.")
    return rules.redact("\n".join(out) + "\n")


def reference_card(spec: TaskSpec) -> str:
    ref, d = spec.reference, spec.reference.data
    out = [f"# Reference ({ref.kind}, {ref.status})", ""]
    if ref.kind == "code":
        ev = d.get("evidence") or {}
        out += [
            "The change the task's own calls made in its checkout when the session was run again, as a diff from "
            f"the starting tree, in reference.patch. Files: {', '.join(d.get('files') or [])}.",
            f"Share of its changed lines that a commit the session landed also holds: {ev.get('kept')}.",
        ]
        if d.get("files_without_evidence"):
            out.append(f"No commit holds the changes to: {', '.join(d['files_without_evidence'])}.")
        return "\n".join(out) + "\n"
    if d.get("accepted"):
        out += [f"How the user accepted it: {d['accepted']}", ""]
    for c in d.get("claims") or []:
        out.append(
            f"- {'[central] ' if c.get('central') else ''}{c['claim']}  "
            f"(cites: {', '.join(c.get('citations') or []) or 'nothing'})"
        )
    for f in d.get("findings") or []:
        out.append(
            f"- [{f.get('severity')}] {f.get('finding')} at {f.get('location') or '?'}; acted on: {f.get('acted_on')}"
        )
    if d.get("problems"):
        out += ["", "Problems curation recorded:"] + [
            f"- {p['kind']} (turn {p.get('turn')}): {p['detail']}" for p in d["problems"]
        ]
    out += ["", "## Document", "", d.get("document") or d.get("final_answer") or "(empty)"]
    return rules.redact("\n".join(out) + "\n")


def session_card(spec: TaskSpec, run: Run | None, turns: list[Turn], harness: str, session_id: str) -> str:
    """The whole main thread, the task's turns (or its subagent's run) marked:
    the task's own in full, the rest clipped."""
    span = _span(spec, turns)
    mine = set(range(span[0], span[1] + 1)) if span else set()
    spawn = run.spawn.id if run and run.spawn else None
    out, was_in = [f"# Session {session_id} ({harness} harness)", ""], False
    for t in turns:
        here = t.idx in mine
        if here and not was_in:
            out.append(f"\n########## THE TASK STARTS (turn {t.idx}) ##########")
        if was_in and not here:
            out.append(f"\n########## THE TASK ENDS (after turn {t.idx - 1}) ##########")
        was_in = here
        lines = [x for x in (tool_line(c) for c in t.calls) if x]
        out.append(f"\n=== turn {t.idx} ===\nUSER: {t.user if here else _clip(t.user, 3000)}")
        if lines:
            shown = lines if here else lines[:10] + ([f"... {len(lines) - 10} more"] if len(lines) > 10 else [])
            out.append("AGENT DID:\n  " + "\n  ".join(shown))
        out.append(f"AGENT: {(t.agent if here else _clip(t.agent, 2500)) if t.agent.strip() else '(no message)'}")
        if run and spawn and any(c.id == spawn for c in t.calls):
            did = [x for x in (tool_line(c) for c in run.calls) if x]
            out += [
                f"\n########## THE TASK: THE SUBAGENT RUN {run.agent_id} (spawned here) ##########",
                f"BRIEF: {run.brief}",
                "DID:\n  " + "\n  ".join(did),
                f"REPORT: {run.report}",
                "########## END OF THE SUBAGENT RUN ##########",
            ]
    if was_in:
        out.append("\n########## THE TASK ENDS (the session ends) ##########")
    return rules.redact("\n".join(out) + "\n")


def checks_card(checks: list[Check], fixed: list[str] = ()) -> str:
    failed = [c for c in checks if not c.ok]
    out = []
    if fixed:
        out += [
            "# Fixes already applied",
            "",
            "An earlier verification asked for these, and they were applied. Judge the "
            "task as it is now; do not propose undoing them.",
            "",
            *[f"- {f}" for f in fixed],
            "",
        ]
    out += [
        "# Mechanical checks",
        "",
        f"{len(failed)} of {len(checks)} failed. A failure marked warn or fix is for you "
        "to judge: confirm it with evidence, or say why it does not hold.",
        "",
    ]
    for c in failed + [c for c in checks if c.ok]:
        out.append(f"- {'FAILED' if not c.ok else 'ok'} {c.name}{f' [{c.severity}]' if not c.ok else ''}: {c.detail}")
        if not c.ok and c.data:
            out.append(f"  {json.dumps(c.data)[:1500]}")
    return rules.redact("\n".join(out) + "\n")


def _recording(n: int, c: CapturedCall) -> str:
    return f"{n:03d}-{re.sub(r'[^A-Za-z0-9]+', '-', c.kind).strip('-')}.txt"


def recordings(spec: TaskSpec, calls: list[Call]) -> dict[str, str]:
    """{file: text} for each recorded outside call: what it was asked and what
    it returned, from the session's document, redacted."""
    by_id = {c.id: c for c in calls}
    out = {}
    for n, c in enumerate(spec.captured_calls, 1):
        call = by_id.get(c.tool_id)
        asked = (
            (call.input if isinstance(call.input, str) else json.dumps(call.input, ensure_ascii=False))
            if call
            else c.call
        )
        said = call.result if call else "(not in the session's document)"
        head = [f"turn {c.turn}{' [in task]' if c.in_task else ''} {c.kind}{' WRITE' if c.write else ''}: {c.detail}"]
        head += [f"withheld: {c.withheld}"] * bool(c.withheld) + ["it failed"] * c.error
        out[_recording(n, c)] = rules.redact(
            "\n".join(head) + f"\n\n--- input ---\n{asked}\n\n--- output ---\n{_clip(said, RECORDED_CLIP)}\n"
        )
    return out


def prepare(
    box,
    spec: TaskSpec,
    snap: Snapshot,
    turns: list[Turn],
    run: Run | None,
    harness: str,
    checks: list[Check],
    fixed: list[str],
    patch: str = "",
    recorded: dict[str, str] | None = None,
) -> None:
    """The cards, and the recordings, into the sandbox."""
    box.put(f"{HOME}/TASK.md", task_card(spec, snap, turns, harness).encode())
    box.put(f"{HOME}/REFERENCE.md", reference_card(spec).encode())
    box.put(f"{HOME}/SESSION.md", session_card(spec, run, turns, harness, spec.source.session_id).encode())
    box.put(f"{HOME}/CHECKS.md", checks_card(checks, fixed).encode())
    if spec.reference.kind == "code":
        box.put(f"{HOME}/reference.patch", patch.encode())
    for name, text in (recorded or {}).items():
        box.put(f"{HOME}/recorded/{name}", text.encode())


# --- the loop ------------------------------------------------------------------------------


@dataclass
class Judged:
    result: dict  # the verdict tool's input
    usage: Usage
    messages: list[dict]  # the conversation, to keep
    turns: int
    tool_calls: int


def _run(box, command: str, home: str | None = None) -> str:
    """A command's output as the model reads it: stdout, stderr, how it ended. `home`: the developer's, where the
    session snapshot's install left the tools' caches under `~` (corepack's pnpm), as the session's replay runs."""
    done = box.exec(f"cd {HOME} && {command}", timeout=COMMAND_S, env={"HOME": home} if home else None)
    parts = [done.stdout]
    if done.stderr.strip():
        parts.append(f"[stderr]\n{done.stderr}")
    parts.append(f"[timed out after {COMMAND_S}s]" if done.code is None else f"[exit code {done.code}]")
    return rules.redact(_clip("\n".join(p for p in parts if p), OUTPUT_CLIP))


def _mark(messages: list[dict]) -> None:
    """One cache mark, on the newest turn's last block: each turn reads the
    conversation before it from the cache."""
    for m in messages:
        if isinstance(m["content"], list):
            for b in m["content"]:
                b.pop("cache_control", None)
    last = messages[-1]["content"]
    if isinstance(last, list) and last:
        last[-1]["cache_control"] = {"type": "ephemeral"}


def problem(value, schema: dict, at: str = "") -> str | None:
    """The first way `value` breaks `schema`, or None. The subset of JSON
    Schema the tools here are written in: objects, arrays, strings, integers
    and enums. A required list may be left out: every reader of a verdict takes
    an absent one for an empty one, and half the verdicts prod accepted leave
    out a passing criterion's fixes."""
    where = f"{at}: " if at else ""
    kind = schema.get("type")
    if kind == "object":
        if not isinstance(value, dict):
            return f"{where}not an object"
        props = schema.get("properties") or {}
        for key in schema.get("required") or []:
            if key not in value and (props.get(key) or {}).get("type") != "array":
                return f"{where}{key} is missing"
        for key, sub in props.items():
            if key in value and (found := problem(value[key], sub, f"{at}.{key}" if at else key)):
                return found
        if schema.get("additionalProperties") is False:
            extra = next((k for k in value if k not in props), None)
            if extra is not None:
                return f"{where}{extra} is not a field"
        return None
    if kind == "array":
        if not isinstance(value, list):
            return f"{where}not a list"
        return next(
            (
                found
                for i, item in enumerate(value)
                if (found := problem(item, schema.get("items") or {}, f"{at}[{i}]"))
            ),
            None,
        )
    if kind == "string" and not isinstance(value, str):
        return f"{where}not a string"
    if kind == "integer" and (not isinstance(value, int) or isinstance(value, bool)):
        return f"{where}not an integer"
    if "enum" in schema and value not in schema["enum"]:
        return f"{where}{value!r} is not one of {', '.join(schema['enum'])}"
    return None


def judge(
    model,
    box,
    *,
    home: str | None = None,
    max_turns: int = MAX_TURNS,
    effort: str = "high",
    max_tokens: int = 32000,
) -> Judged:
    """The verifier's conversation, to its verdict, its commands run in `home` (`_run`). Past `max_turns` it is told
    to answer, and a command it still asks for is not run; the tools stay as
    they were, so every turn reads the conversation before it from the cache.
    One that stops talking without answering is asked once. A verdict that
    breaks its schema is sent back, once, saying how: the model can garble a
    call (on 2026-11-02 one wrote its criteria as XML-style parameters in a
    string), and what reads the verdict trusts its shape."""
    messages = [{"role": "user", "content": [{"type": "text", "text": PROMPT}]}]
    used, calls, asked, grown, resent = Usage(), 0, False, False, False
    for turn in range(max_turns + 2):
        over = turn >= max_turns
        if turn == max_turns:
            messages[-1]["content"].append(
                {"type": "text", "text": "You have no more commands: call verdict now, with what you found."}
            )
        _mark(messages)
        while True:  # a call cut off at the token limit stops part way through its input: ask again, with room
            reply = model.converse(SYSTEM, messages, [BASH, VERDICT], effort=effort, max_tokens=max_tokens)
            used = used.add(reply.usage)
            if not any(b.get("cut") for b in reply.blocks):
                break
            if grown:
                raise ModelError("the verifier's turn was cut off at its token limit, twice")
            max_tokens, grown = max_tokens * 2, True
        messages.append({"role": "assistant", "content": reply.blocks})
        uses = [b for b in reply.blocks if b.get("type") == "tool_use"]
        answer = next((b for b in uses if b.get("name") == "verdict"), None)
        if answer is not None:
            broken = problem(answer.get("input"), SCHEMA)
            if broken is None:
                return Judged(answer["input"], used, messages, turn + 1, calls)
            if resent:
                raise ModelError(f"the verifier's verdict broke its schema twice ({broken})")
            resent = True
            messages.append(
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": b["id"],
                            "is_error": True,
                            "content": f"This verdict doesn't match its schema: {broken}. Call verdict again, with every "
                            "field where the schema puts it.",
                        }
                        if b is answer
                        else {"type": "tool_result", "tool_use_id": b["id"], "content": "Not run: call verdict again."}
                        for b in uses
                    ],
                }
            )
            continue
        if not uses:
            if asked:
                raise ModelError(f"the verifier never called verdict ({reply.stop_reason})")
            asked = True
            messages.append({"role": "user", "content": [{"type": "text", "text": "Call verdict with your result."}]})
            continue
        results = []
        for b in uses:
            command = (b.get("input") or {}).get("command") if b.get("name") == "bash" else None
            if over:
                text = "No more commands: call verdict with what you found."
            elif isinstance(command, str) and command.strip():
                text, calls = _run(box, command, home), calls + 1
            else:
                text = "There is no such tool."
            results.append({"type": "tool_result", "tool_use_id": b["id"], "content": text})
        messages.append({"role": "user", "content": results})
    raise ModelError("the verifier never called verdict")


_WORST = {"pass": 0, "fix": 1, "drop": 2}


def verdict_of(result: dict) -> str:
    """The worst of the verdict it wrote and its criteria's."""
    found = [result.get("verdict")] + [c.get("verdict") for c in (result.get("criteria") or {}).values()]
    return max((v for v in found if v in _WORST), key=_WORST.get, default="drop")


# --- the task's tests ----------------------------------------------------------------------


def _folder(raw: str, root: str) -> str | None:
    """A named folder relative to the checkout's root ("" for the root); one given whole, inside the checkout, is
    taken relative to it. None when it is outside the checkout."""
    named, top = raw.strip(), root.rstrip("/")
    if named == top or named.startswith(top + "/"):
        named = named[len(top) :].lstrip("/")
    named = posixpath.normpath(named) if named else ""
    if named in (".", ""):
        return ""
    return None if named.startswith("/") or named == ".." or named.startswith("../") else named


def _limit(seconds: int) -> str:
    return f"{seconds // 60} minutes" if seconds >= 60 and seconds % 60 == 0 else f"{seconds} seconds"


def _run_test(box, n: int, workdir: str, command: str, root: str, home: str | None, test_s: int) -> dict:
    """One run of one command at the task's start, in a fresh copy of the checkout, as the replay's baseline runs it
    (`replay.prep.run_line`): {doc (`tests_check.baseline_doc`'s), seconds, log}."""
    out = f"{TESTS_RUN}/{n}"
    line = prep.run_line(
        f"{TESTS_COPY}/{workdir}".rstrip("/"), command, f"{out}/junit-0.xml", f"{out}/log", f"{out}/exit-0", test_s
    )
    box.exec(
        f"rm -rf {TESTS_COPY} {out} && mkdir -p {out} && cp -a {shlex.quote(root)} {TESTS_COPY} && "
        f"s=$(date +%s); {line}echo $(( $(date +%s) - s )) > {out}/seconds; rm -rf {TESTS_COPY}",
        timeout=prep.COPY_S + test_s + 15,
        env={"HOME": home} if home else None,
    )
    with tempfile.TemporaryDirectory(prefix="tr-tests-") as tmp:
        tar = box.get_tar(out)
        if tar:
            with tarfile.open(fileobj=io.BytesIO(tar)) as t:
                t.extractall(tmp, filter="data")
        seconds = (Path(tmp) / "seconds").read_text().strip() if (Path(tmp) / "seconds").exists() else ""
        log = (Path(tmp) / "log").read_text(errors="replace") if (Path(tmp) / "log").exists() else ""
        return {
            "doc": tests_check.baseline_doc(Path(tmp), repeats=1, note="the verifier's sandbox at the task's start"),
            "seconds": int(seconds) if seconds.isdigit() else None,
            "log": rules.redact(log[-TEST_LOG_CLIP:]),
        }


def _unfit(got: dict, test_s: int) -> str | None:
    """Why a run gives a replay nothing to gate on, or None when it does."""
    if got["seconds"] is not None and got["seconds"] >= test_s:
        return f"it took longer than {_limit(test_s)}"
    doc, o = got["doc"], got["doc"]["outcome"]
    if doc["usable"]:
        return None
    if o is None:
        return "it left no result"
    if o["source"] == "junit":
        if not o["ran"]:
            return "it ran no tests at the task's start"
        return f"no test passed at the task's start ({o['ran']} ran, {o['failed']} failed)"
    if o["exit_code"] is None:
        return "it did not finish"
    return f"it exited {o['exit_code']} at the task's start, with no per-test report"


def run_tests(
    box, named: list[dict], root: str, home: str | None = None, test_s: int = tests_check.TEST_S
) -> tuple[list[dict], list[dict]]:
    """The test commands the verifier named, each run once at the task's start, split into (kept, dropped). One is
    dropped when it ran longer than `test_s`, or left nothing a replay's gates can read (no exit 0, and no test
    passing in a JUnit report): its reason and what it printed are kept. A suite of which only some tests need what
    the sandbox lacks is kept, since the tests that pass at the start still gate. `home`: the developer's, where the
    session snapshot's install left the tools' caches, as the replay runs them."""
    kept, dropped, seen, runs = [], [], set(), 0
    for t in named:
        command, raw = (t.get("command") or "").strip(), t.get("workdir") or ""
        workdir = _folder(raw, root)
        entry = {"workdir": raw if workdir is None else workdir, "command": command, "why": t.get("why") or ""}
        if not command or (entry["workdir"], command) in seen:
            continue
        seen.add((entry["workdir"], command))
        if workdir is None:
            dropped.append({**entry, "reason": "its folder is not in the checkout"})
            continue
        if runs >= MAX_TESTS:
            dropped.append({**entry, "reason": f"more than {MAX_TESTS} test commands"})
            continue
        got = _run_test(box, runs, workdir, command, root, home, test_s)
        runs += 1
        o = got["doc"]["outcome"] or {}
        entry["run"] = {
            "exit": o.get("exit_code"),
            "seconds": got["seconds"],
            "source": o.get("source"),
            **({k: o.get(k) for k in ("ran", "passed", "failed")} if o.get("source") == "junit" else {}),
        }
        reason = _unfit(got, test_s)
        if reason:
            dropped.append({**entry, "reason": reason, "log": got["log"]})
        else:
            kept.append(entry)
    return kept, dropped
