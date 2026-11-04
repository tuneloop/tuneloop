"""Fix: apply what the verifier asked for to a task it judged `fix`
(docs/session-analytics.md, E7). Enterprise's `mine/fix_llm.py`, ported; its
mechanical fixes were retired with its snapshot stage, and so were ours before
they were written: a code reference is what the task's own calls changed when
its snapshot ran them, so there is nothing to rebuild.

One call to the organization's mining model reads the task, the verifier's
evidence and fixes, and the session around the task, and returns only what
changes. By the verifier's action:

  trim_span, split_span, merge_span   a new task for the new span
                                      (`tr_fix_spans`), with the type, labels
                                      and question of the task it came from;
                                      that task, and any a merge covers, is
                                      replaced. The span is snapshotted,
                                      drafted and judged like any task. A trim
                                      that keeps the start keeps the curated
                                      reference, with the verifier's edits; any
                                      other span is curated again
  edit_input, edit_replay,            a new spec version (stage `fixed`), and
  edit_reference                      edits (`tr_task_edits`). Drafting applies
                                      a message's edit again while the message
                                      is as it was drafted, so a re-draft keeps
                                      it. A reference edit is kept for the
                                      record: a re-draft curates the reference
                                      again, which is what it was edited from

A code reference is not edited. A subagent's run is one run: its span is not
changed. A line of fixes from one task gets at most `MAX_ROUNDS`.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable
from dataclasses import dataclass, field

from . import db, draft, rules
from .curate import render_session
from .llm import Usage
from .session import Document, Turn
from .spec import Provenance, Reference, ReplayMessage, TaskSpec, load_spec

VERSION = 1
MAX_ROUNDS = 2
SPAN = {"trim_span", "split_span", "merge_span"}
TEXT = {"edit_input", "edit_replay", "edit_reference"}
WINDOW = 200_000  # characters of the session around the task the model reads

SYSTEM = """You fix a benchmark task mined from a recorded coding-agent session, by applying a verifier's findings. A candidate agent gets the task's first message (the session before it is its history), works in a sandbox, and meets the user's later messages through a simulated user; its result is graded against the reference.

Apply exactly the fixes listed, and nothing else:
- span: when a fix moves where the task starts or ends (trim, split, merge), give the new first and last turn. A split keeps only the one task the fix describes. When the task still starts where it did and only loses turns at its end, apply the reference fixes too; otherwise leave the reference alone (it is written again from the session for the new span).
- input: when a fix changes the first message, give the whole new message. Keep the user's words and voice and change only what the fix names (a reference to something the candidate cannot see, a decision the user made that the message leaves out). Never add hints, file names, approaches, or anything from the reference that the user did not say.
- replay: for each later user message a fix names, keep, edit (give the whole new text) or drop it. The same rule holds: the user's own words, changed only as named.
- reference: when a fix changes the reference, give the whole new document, and the claims or findings when they change (the same fields as now). Change only what the fix names and keep everything else word for word.

A fix you cannot apply from what you have goes under skipped, with why."""

TOOL = {
    "name": "apply_fixes",
    "description": "The task's new parts; leave out what does not change.",
    "input_schema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["skipped", "notes"],
        "properties": {
            "span": {
                "type": "object",
                "additionalProperties": False,
                "required": ["lo", "hi"],
                "properties": {"lo": {"type": "integer"}, "hi": {"type": "integer"}},
            },
            "input": {"type": "string", "description": "The whole new first message."},
            "replay": {
                "type": "array",
                "items": {
                    "type": "object",
                    "additionalProperties": False,
                    "required": ["turn", "action"],
                    "properties": {
                        "turn": {"type": "integer"},
                        "action": {"type": "string", "enum": ["keep", "edit", "drop"]},
                        "text": {"type": "string", "description": "The whole new message, for edit."},
                    },
                },
            },
            "reference": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "document": {"type": "string"},
                    "claims": {"type": "array", "items": {"type": "object"}},
                    "findings": {"type": "array", "items": {"type": "object"}},
                },
            },
            "skipped": {
                "type": "array",
                "items": {
                    "type": "object",
                    "additionalProperties": False,
                    "required": ["action", "why"],
                    "properties": {"action": {"type": "string"}, "why": {"type": "string"}},
                },
            },
            "notes": {"type": "string"},
        },
    },
}


def sha(value) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def asked(findings: dict) -> list[dict]:
    """The fixes of the criteria judged fix, each with its criterion and evidence."""
    out = []
    for name, c in (findings.get("criteria") or {}).items():
        if c.get("verdict") == "fix":
            out += [{**f, "criterion": name, "evidence": c.get("evidence") or []} for f in c.get("fixes") or []]
    return out


# --- edits that survive a re-draft ---------------------------------------------------------


@dataclass
class Edit:
    task_key: str
    field: str  # input | replay | reference
    original_sha: str  # what was edited, as drafted (or curated, for a reference)
    value: object


def ref_fields(spec: TaskSpec) -> dict:
    return {k: spec.reference.data.get(k) for k in ("document", "claims", "findings") if k in spec.reference.data}


def replay_key(messages: list[ReplayMessage]) -> list:
    return [[m.request_id, m.user] for m in messages]


def _set_input(spec: TaskSpec, text: str) -> None:
    spec.input.text = text


def _set_replay(spec: TaskSpec, changes: list[dict]) -> None:
    by_id, out = {c["request_id"]: c for c in changes}, []
    for m in spec.replay:
        c = by_id.get(m.request_id)
        if c and c["action"] == "drop":
            continue
        if c and c["action"] == "edit" and c.get("text"):
            m = ReplayMessage(m.request_id, c["text"], m.replying_to, m.answers)
        out.append(m)
    spec.replay = out


def _set_reference(spec: TaskSpec, fields: dict) -> None:
    spec.reference = Reference(spec.reference.kind, spec.reference.status, {**spec.reference.data, **fields})


_FIELDS = {
    "input": (lambda s: s.input.text, _set_input),
    "replay": (lambda s: replay_key(s.replay), _set_replay),
    "reference": (ref_fields, _set_reference),
}


def apply_edits(spec: TaskSpec, edits: list[Edit]) -> list[str]:
    """A task's edits on a fresh draft, each only while what it edited still
    hashes the same; the fields left out as stale."""
    stale = []
    for e in sorted(edits, key=lambda e: e.field):
        current, set_ = _FIELDS[e.field]
        if sha(current(spec)) != e.original_sha:
            stale.append(e.field)
            continue
        set_(spec, e.value)
    return stale


# --- the model's part ----------------------------------------------------------------------


def _bounds(spec: TaskSpec, turns: list[Turn]) -> tuple[int, int] | None:
    by_id = {t.request_id: t.idx for t in turns}
    s = spec.source
    if s.agent_id != "main" or s.first_request_id not in by_id or s.last_request_id not in by_id:
        return None
    return by_id[s.first_request_id], by_id[s.last_request_id]


def prompt(spec: TaskSpec, fixes: list[dict], turns: list[Turn], doc: Document) -> str:
    bounds = _bounds(spec, turns)
    turn_of = {t.request_id: t.idx for t in turns}
    window = ""
    if bounds:
        lo, hi = bounds
        named = [t for f in fixes for t in f.get("turns") or [] if isinstance(t, int)]
        window = render_session(doc, turns[max(0, lo - 2) : min(len(turns), max([hi, *named]) + 3)])
        if len(window) > WINDOW:
            window = (
                window[: WINDOW // 2] + "\n[... the middle of the session is left out ...]\n" + window[-WINDOW // 2 :]
            )
    ref = spec.reference
    reference = (
        f"A code change to {', '.join(ref.data.get('files') or [])}"
        if ref.kind == "code"
        else json.dumps(ref_fields(spec), indent=1, ensure_ascii=False)
    )
    todo = "\n".join(f"- [{f['criterion']}] {f['action']} (turns {f.get('turns')}): {f['detail']}" for f in fixes)
    evidence = "\n".join(f"- [{f['criterion']}] {e}" for f in fixes for e in f["evidence"][:4])
    where = f"turns {bounds[0]}-{bounds[1]}" if bounds else f"the subagent run {spec.source.agent_id}"
    first = f"turn {bounds[0]}" if bounds else "its brief"
    return rules.redact(
        f"THE TASK: {spec.task_type}, {where}.\n\nFirst message ({first}):\n<<<\n{spec.input.text}\n>>>\n\n"
        "Later user messages:\n"
        + ("\n".join(f"- turn {turn_of.get(m.request_id, '?')}: <<<{m.user}>>>" for m in spec.replay) or "(none)")
        + f"\n\nTHE REFERENCE ({ref.kind}):\n{reference}\n\nTHE VERIFIER'S EVIDENCE:\n{evidence or '(none)'}\n\n"
        f"THE FIXES TO APPLY:\n{todo}\n\n"
        + (f"THE SESSION AROUND THE TASK:\n\n{window}\n\n" if window else "")
        + "Call apply_fixes."
    )


def ask(model, spec: TaskSpec, fixes: list[dict], turns: list[Turn], doc: Document) -> tuple[dict, Usage]:
    answer = model.structured(SYSTEM, [], prompt(spec, fixes, turns, doc), TOOL, effort="medium", max_tokens=32000)
    return answer.data, answer.usage


# --- applying ------------------------------------------------------------------------------


@dataclass
class Originals:
    """What every edit is held against: the task's messages as a draft gives
    them, unedited, from the session itself (a saved draft may hold edits
    already, a span's inherited ones), and its latest curation."""

    first: str  # the first message
    replay: Callable[[int, int], list[ReplayMessage]]  # a main-thread span's later messages, by its turns
    curated: TaskSpec | None


def originals(doc: Document, spec: TaskSpec, turns: list[Turn], curated: TaskSpec | None) -> Originals:
    lo, hi = _bounds(spec, turns) or (0, 0)
    first, _ = draft.messages(doc, spec.source.agent_id, turns, lo, hi)
    return Originals(first, lambda a, b: draft.messages(doc, "main", turns, a, b)[1], curated)


@dataclass
class Applied:
    spec: TaskSpec | None  # the task's next version, when its text changed
    edits: list[Edit]  # the task's own, or the new span's
    span: db.FixSpan | None
    result: dict = field(default_factory=dict)  # {derived, edits, skipped, notes}


def _own(base: Originals, bounds: tuple[int, int] | None) -> list[ReplayMessage]:
    """The task's later messages, as drafted: a subagent's run has none."""
    return base.replay(*bounds) if bounds else []


def _standing(held: list[Edit], base: Originals, bounds: tuple[int, int] | None) -> dict[str, Edit]:
    """The task's earlier edits that still hold: each against what it was
    made from, which a new drafting since may render otherwise."""
    c = base.curated
    against = {
        "input": sha(base.first),
        "replay": sha(replay_key(_own(base, bounds))),
        "reference": sha(ref_fields(c)) if c else None,
    }
    return {e.field: e for e in held if e.original_sha == against.get(e.field)}


def _merged(earlier: list[dict], now: list[dict]) -> list[dict]:
    """Replay changes by message: this round's over an earlier round's."""
    by_id = {c["request_id"]: c for c in earlier}
    by_id.update({c["request_id"]: c for c in now})
    return list(by_id.values())


def apply(
    spec: TaskSpec,
    version: int,
    answer: dict,
    fixes: list[dict],
    turns: list[Turn],
    cand: dict,
    base: Originals,
    live: list[dict],
    frozen: set[str],
    org_id: str,
    held: list[Edit] = (),
) -> Applied:
    """What the model's answer comes to. `cand` is the task as the claims see
    it; `live`, the session's other tasks; `frozen`, those already frozen;
    `held`, the edits earlier rounds stored, which a stored edit keeps and a
    new span inherits."""
    standing = _standing(list(held), base, _bounds(spec, turns))
    actions = {f["action"] for f in fixes}
    result = {"edits": [], "skipped": list(answer.get("skipped") or []), "notes": answer.get("notes") or ""}
    key, bounds, n = cand["task_key"], _bounds(spec, turns), len(turns)
    span = answer.get("span") if actions & SPAN else None
    if actions & SPAN and bounds is None:
        result["skipped"] += [
            {"action": a, "why": "a subagent's run is one run: its span is not changed"} for a in sorted(actions & SPAN)
        ]
        span = None
    if span is not None:
        lo, hi = span.get("lo"), span.get("hi")
        if not (isinstance(lo, int) and isinstance(hi, int) and 0 <= lo <= hi < n):
            result["skipped"].append({"action": "span", "why": f"turns {lo}-{hi} are not in the session (0-{n - 1})"})
            span = None
        elif (lo, hi) == bounds:
            span = None
    if span is not None:
        return _span(spec, version, answer, actions, turns, cand, base, live, frozen, org_id, bounds, result, standing)
    edits, new = [], load_spec(spec.to_dict())
    if answer.get("input") and "edit_input" in actions:
        edits.append(Edit(key, "input", sha(base.first), answer["input"]))
    if answer.get("replay") and "edit_replay" in actions:
        changes = _replay_changes(answer["replay"], turns)
        if changes:
            earlier = standing["replay"].value if "replay" in standing else []
            edits.append(Edit(key, "replay", sha(replay_key(_own(base, bounds))), _merged(earlier, changes)))
    ref = {k: v for k, v in (answer.get("reference") or {}).items() if v is not None and k in ref_fields(spec)}
    if "edit_reference" in actions and spec.reference.kind == "code":
        result["skipped"].append(
            {
                "action": "edit_reference",
                "why": "a code reference is what the task's own calls changed: it is not edited",
            }
        )
    elif ref and "edit_reference" in actions:
        earlier = standing["reference"].value if "reference" in standing else {}
        edits.append(Edit(key, "reference", sha(ref_fields(base.curated or spec)), {**earlier, **ref}))
    for e in edits:
        _FIELDS[e.field][1](new, e.value)
        result["edits"].append(e.field)
    if not edits:
        return Applied(None, [], None, result)
    new.provenance = Provenance("fixed", f"fix v{VERSION}", None, f"round of {', '.join(result['edits'])}")
    return Applied(new, edits, None, result)


def _replay_changes(answer: list[dict], turns: list[Turn]) -> list[dict]:
    out = []
    for c in answer:
        t = c.get("turn")
        if isinstance(t, int) and 0 <= t < len(turns) and c.get("action") in ("edit", "drop"):
            out.append({"request_id": turns[t].request_id, "action": c["action"], "text": c.get("text")})
    return out


def _span(spec, version, answer, actions, turns, cand, base, live, frozen, org_id, bounds, result, standing) -> Applied:
    lo, hi = answer["span"]["lo"], answer["span"]["hi"]
    old_lo, old_hi = bounds
    first, last = turns[lo].request_id, turns[hi].request_id
    new_key = db.task_key(cand["session_id"], "main", first, last, cand["task_type"])
    turn_of = {t.request_id: t.idx for t in turns}
    covered = [
        c["task_key"]
        for c in live
        if c["agent_id"] == "main"
        and c["task_key"] not in (cand["task_key"], new_key)
        and lo <= turn_of.get(c["first_request_id"], -1)
        and turn_of.get(c["last_request_id"], len(turns)) <= hi
    ]
    if blocked := sorted(k for k in covered if k in frozen):
        result["skipped"].append({"action": "span", "why": f"a task it would replace is already frozen: {blocked[0]}"})
        return Applied(None, [], None, result)
    edits, carried = [], None
    keeps_start = lo == old_lo
    if keeps_start and hi <= old_hi and spec.reference.status == "curated" and spec.reference.kind != "code":
        carried = {k: v for k, v in spec.reference.data.items() if k != "raw"}
        if "edit_reference" in actions:
            carried.update(
                {k: v for k, v in (answer.get("reference") or {}).items() if v is not None and k in ref_fields(spec)}
            )
    elif "edit_reference" in actions:
        result["skipped"].append({"action": "edit_reference", "why": "the new span's reference is written again"})
    # The span inherits what earlier rounds changed, as far as it still applies: the first message while the
    # span starts where the task did, a later message while it is in the span. This round's change wins.
    text = (
        answer["input"]
        if answer.get("input") and "edit_input" in actions
        else standing["input"].value
        if "input" in standing
        else None
    )
    if keeps_start and text:
        edits.append(Edit(new_key, "input", sha(base.first), text))
    ids = {t.request_id for t in turns[lo + 1 : hi + 1]}
    now = _replay_changes(answer["replay"], turns) if answer.get("replay") and "edit_replay" in actions else []
    changes = [
        c for c in _merged(standing["replay"].value if "replay" in standing else [], now) if c["request_id"] in ids
    ]
    if changes:  # held against the span's own messages, as its draft will give them: a merge's added turns too
        edits.append(Edit(new_key, "replay", sha(replay_key(base.replay(lo, hi))), changes))
    made = db.FixSpan(
        org_id=org_id,
        session_id=cand["session_id"],
        agent_id="main",
        first_request_id=first,
        last_request_id=last,
        turns=hi - lo + 1,
        task_type=cand["task_type"],
        labels=cand["labels"],
        fingerprint=cand["fingerprint"],
        segmenter_version=cand["segmenter_version"],
        derived_from=cand["task_key"],
        fix_version=version,
        fix_root=cand.get("fix_root") or cand["task_key"],
        supersedes=[cand["task_key"], *covered],
        reference=carried,
    )
    result["derived"] = new_key
    result["edits"] = [e.field for e in edits] + (["reference (kept)"] if carried else [])
    return Applied(None, edits, made, result)
