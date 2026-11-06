"""The segmenter: one rebuilt session into the candidate tasks a dataset is
mined from (docs/session-analytics.md, E7).

**The organization's mining model cuts each thread into tasks**, by
deliverable: a task starts at the turn that asks for a piece of work and runs
through every turn that carries it on (answers, approvals, corrections,
follow-ups, the housekeeping that finishes it). It reads the whole thread,
condensed to what the developer wrote and what the agent did each turn, so a
later turn can show what an earlier one was for. Segmenter 2 cut wherever the
online classifier's per-turn `task_type` changed, which split work a developer
would name as one task (a review and then fixing what it found; an approval
read as another type).

- **A task's `task_type` is the model's**: the type of what it finally
  delivered, by the organization's own definitions under its published
  question (`router labels`' `definitions`), so it means what the
  classifier's does. The type decides how a task is checked.
- **Its other signals are the majority of its turns' online labels.** A tie
  goes to the value the organization declared first: for the seed's
  complexity, the lower one, as its "pick the LOWER one" asks.
- **Catch-up is recorded, not required.** The online classifier labels a turn
  as it comes and may reach the task's type only once its intent is clear.
  `type_reached_at` is the first of the task's turns, from 0, labelled with
  its type; none when no turn was. Nothing is left out for it.
- **A thread of one turn is one task** with its turn's labels, and no ask. A
  lone turn with no `task_type` has nothing to type it by, and is no task.
- **A cut is kept while its thread's turns are the same** (`Kept`): asking
  again costs a call and could move tasks already in flight.
- **A thread too long for one ask is asked in windows**, each one's first turn
  starting a task.
- **A turn opens at a developer's message**: a user message whose `requestId`
  is a request the router read as a turn of its own (`turn_kind` user, or
  subagent for a subagent's brief), the router's definition just as the labels
  are its. A message of tool results is one only when the developer's text
  came with the results (typed while the agent worked). What a rewind left
  (`abandoned` on the document) is not read.
- **`not-enough-data` is not labelled yet**, never a value of its own
  (docs/classifier-not-enough-data.md §5): it counts toward no majority.
- **Each thread is segmented on its own**, so a subagent's run is a task of its
  own, labelled on its brief.
"""

from __future__ import annotations

import json
import re
from collections import Counter
from dataclasses import dataclass, field

from .session import strip_reminders, unwrap_mid_turn

# Bumped whenever the same session and labels would segment differently.
# Candidates record it, so a dataset reads only those this version cut. 1 is
# `crates/core/src/mine.rs`'s, which this is a port of; 2 reads
# `not-enough-data` as no label; 3 is the mining model's cuts; 4 reads a
# message by content (markers at a block's start, "Tool loaded.", Claude
# Code's mid-turn wrapper stripped).
SEGMENTER_VERSION = 4

# The signal tasks are typed by.
TASK_TYPE = "task_type"

# The answer every `llm` signal has besides its own values: the classifier was
# not shown what decides it (`crates/core/src/signal.rs`'s `NOT_ENOUGH_DATA`).
NOT_ENOUGH_DATA = "not-enough-data"

# The main thread's name where a candidate names its thread.
MAIN = "main"

# A task's first message is kept to this many characters: enough to recognise
# it in a list.
PROMPT_CHARS = 500

# A thread as the model reads it is kept under this many characters (about
# 120k tokens), shrinking what each turn shows through `TIERS`: how much of
# the developer's message and the agent's last words, and how many tool calls.
MAX_RENDER = 420_000
TIERS = ((4000, 1500, 12), (2000, 800, 8), (1000, 400, 4), (500, 200, 2))

SYSTEM = (
    "You read a recorded session between a developer and a coding agent, and split it into the tasks the "
    "developer worked on. Your split is the unit a benchmark replays: each task starts from the developer's "
    "message that asks for it, and is judged on what the agent delivered for it."
)
INSTRUCTIONS = """\
The thread above is numbered by the developer's turns, from 0. Each turn shows what the developer wrote and a \
condensed account of what the agent did (tool calls, without their output, and its last words).

Split the thread into tasks, in order, by the turn each task starts at.

A task is one piece of work with its own deliverable, the way the developer would name it afterwards ("fixed the \
failing migration", "reviewed PR 85", "explained how pins expire"). It starts at the turn that asks for that work \
and runs through every turn that carries it on: answers to the agent's questions, approvals, corrections, \
"continue", follow-ups that refine or extend the same deliverable, and the housekeeping that finishes it (commit, \
push, opening the PR). A new task starts where the developer asks for work with a different deliverable, even in \
the same part of the code. Read the whole thread before deciding: a later turn can show what an earlier one was for.

Decide the boundaries from the work alone. Then give each task its `task_type`, as defined above: the type of the \
task's **primary** deliverable, what the task **finally** delivered for the developer to keep. The type decides how \
the task's result is checked. Give each task a short title (under 12 words).

The first task starts at turn 0. Answer with the `tasks` tool."""
SIGNALS_HEADER = "Signals. Label each task with one value of each, by these definitions."
EFFORT = "medium"

# Injected user-role content that is the harness talking, not a person:
# `crates/core/src/turn.rs`'s `is_synthetic`. Each marker opens the block: a
# prompt that quotes one is still the developer's. "Tool loaded." is Claude
# Code's whole text beside a ToolSearch result.
_SYNTHETIC = re.compile(
    r"^Caveat: The messages below|^Base directory for this skill:|^\[Request interrupted"
    r"|^</?(local-)?command-[a-z]+>|^The user doesn't want to proceed with this tool use"
    r"|^<environment_context>|^Tool loaded\.$",
    re.I,
)
_CODEX_INTERNAL_CONTEXT = "<codex_internal_context"
_USER_GOAL = ('<codex_internal_context source="user_goal">', "</codex_internal_context>")
# A tool call's argument shown in the thread: the first of these its input has.
_CALL_ARGS = (
    "command",
    "cmd",
    "file_path",
    "filePath",
    "path",
    "pattern",
    "query",
    "url",
    "description",
    "prompt",
    "message",
    "skill",
)

Labels = dict[str, str]


@dataclass(frozen=True)
class Candidate:
    agent_id: str  # MAIN, or the subagent whose run it is
    first_request_id: str  # the requests that opened its first and its last turn
    last_request_id: str
    turns: int
    task_type: str
    labels: Labels  # every signal's value for the task, `task_type` included
    first_prompt: str | None  # what the developer asked at its start, on one line
    type_reached_at: int | None = None  # its first turn the online labels gave its type, from 0


@dataclass(frozen=True)
class Kept:
    """A task an earlier cut of the thread made, as its candidate holds it."""

    first_request_id: str
    last_request_id: str
    turns: int
    task_type: str


@dataclass
class _Turn:
    request: str
    labels: Labels | None
    message: dict
    ask: str  # what the developer wrote, as the model reads it
    notes: list[str] = field(default_factory=list)  # what they added before the agent answered
    calls: list[str] = field(default_factory=list)
    said: list[str] = field(default_factory=list)


def segment(
    doc: dict,
    openings: dict[str, Labels | None],
    signals: dict[str, list[str]],
    definitions: dict[str, dict],
    model,
    kept: dict[str, list[Kept]] | None = None,
) -> list[Candidate]:
    """The session's candidate tasks, thread by thread: the main thread's,
    then each subagent's in the order it first spoke.

    `openings` is every request in the session that opened a turn, with the
    labels the question gave it, if any. `signals` is each signal's declared
    values, in order (none for a header's), and `definitions` their
    descriptions. `model` cuts a thread (`structured`, as `llm.Model`'s), and
    is asked only about threads of two turns or more that `kept`, an earlier
    cut by thread, does not cover as they are now."""
    declared = signals.get(TASK_TYPE) or []
    out: list[Candidate] = []
    for agent, turns in _threads(doc, openings).items():
        if len(turns) == 1:
            task_type = (turns[0].labels or {}).get(TASK_TYPE)
            if task_type:
                out.append(_candidate(agent, turns, task_type, signals))
            continue
        starts = _kept(kept.get(agent) if kept else None, turns) or _ask(
            model, _definitions(definitions.get(TASK_TYPE) or {}, declared), _tool(declared), declared, turns
        )
        ends = [first for first, _ in starts[1:]] + [len(turns)]
        out += [_candidate(agent, turns[first:end], t, signals) for (first, t), end in zip(starts, ends)]
    return out


def _threads(doc: dict, openings: dict[str, Labels | None]) -> dict[str, list[_Turn]]:
    """Each thread's turns, in order, with what the agent did in each."""
    threads: dict[str, list[_Turn]] = {}
    current: dict[str, _Turn] = {}
    opened: set[str] = set()
    for e in doc.get("events") or []:
        if e.get("abandoned"):
            continue
        agent = e.get("agentId") or MAIN
        if e.get("kind") == "user":
            request = e.get("requestId")
            # A request that placed two messages opened one turn, at the first.
            if request is not None and request in openings and request not in opened:
                opened.add(request)
                turn = _Turn(request, _known(openings[request]), e, _text_of(e, 4000))
                threads.setdefault(agent, []).append(turn)
                current[agent] = turn
            elif agent in current and (note := _text_of(e, 300)):
                current[agent].notes.append(note)
        elif e.get("kind") == "assistant" and agent in current:
            for b in e.get("blocks") or []:
                if b.get("type") == "text" and (b.get("text") or "").strip():
                    current[agent].said.append(b["text"].strip())
                elif b.get("type") == "tool_use":
                    current[agent].calls.append(_call(b))
    return threads


def _known(labels: Labels | None) -> Labels | None:
    """A turn's labels without any signal still short of data."""
    if labels is None:
        return None
    return {name: value for name, value in labels.items() if value != NOT_ENOUGH_DATA}


def _kept(kept: list[Kept] | None, turns: list[_Turn]) -> list[tuple[int, str]] | None:
    """An earlier cut as (first turn, task type) per task, when its tasks
    still cover the thread's turns end to end."""
    if not kept:
        return None
    at = {t.request: i for i, t in enumerate(turns)}
    starts, next_turn = [], 0
    for k in sorted(kept, key=lambda k: at.get(k.first_request_id, -1)):
        first = at.get(k.first_request_id)
        if first != next_turn or at.get(k.last_request_id) != first + k.turns - 1:
            return None
        starts.append((first, k.task_type))
        next_turn = first + k.turns
    return starts if next_turn == len(turns) else None


def _ask(model, definitions: str, tool: dict, declared: list[str], turns: list[_Turn]) -> list[tuple[int, str]]:
    """The model's cut of `turns` as (first turn, task type) per task. A
    thread too long to read at once is asked about in halves."""
    thread = _render(turns)
    if len(thread) >= MAX_RENDER and len(turns) > 1:
        half = len(turns) // 2
        earlier = _ask(model, definitions, tool, declared, turns[:half])
        return earlier + [(i + half, t) for i, t in _ask(model, definitions, tool, declared, turns[half:])]
    answer = model.structured(SYSTEM, [definitions, thread], INSTRUCTIONS, tool, effort=EFFORT)
    return _starts(answer.data, len(turns), declared)


def _starts(answer: dict, n: int, declared: list[str]) -> list[tuple[int, str]]:
    """The tasks' first turns and types, in order: a turn named twice keeps
    its first task, one outside the thread is not a start, and the first task
    starts at turn 0 whatever turn it was given."""
    starts: dict[int, str] = {}
    for task in answer.get("tasks") or []:
        first = task.get("first_turn")
        if isinstance(first, int) and not isinstance(first, bool) and 0 <= first < n and first not in starts:
            starts[first] = (task.get("labels") or {}).get(TASK_TYPE)
    if not starts:
        raise ValueError("the mining model cut the thread into no task")
    ordered = sorted(starts.items())
    ordered[0] = (0, ordered[0][1])
    for _, task_type in ordered:
        if task_type not in declared:
            raise ValueError(f"the mining model typed a task {task_type!r}, which the question does not declare")
    return ordered


def _definitions(definition: dict, declared: list[str]) -> str:
    """`task_type` as the question defines it: what the model types tasks by."""
    out = [
        SIGNALS_HEADER,
        f"\n## {TASK_TYPE}" + (f": {definition['description']}" if definition.get("description") else ""),
    ]
    described = {v.get("name"): v.get("description") for v in definition.get("values") or []}
    out += [f"- {v}" + (f": {described[v]}" if described.get(v) else "") for v in declared]
    return "\n".join(out)


def _tool(declared: list[str]) -> dict:
    task = {
        "type": "object",
        "additionalProperties": False,
        "required": ["first_turn", "title", "labels"],
        "properties": {
            "first_turn": {"type": "integer", "description": "The turn the task starts at."},
            "title": {"type": "string"},
            "labels": {
                "type": "object",
                "additionalProperties": False,
                "required": [TASK_TYPE],
                "properties": {TASK_TYPE: {"type": "string", "enum": declared}},
            },
        },
    }
    return {
        "name": "tasks",
        "description": "The thread's tasks, in order.",
        "input_schema": {
            "type": "object",
            "additionalProperties": False,
            "required": ["tasks"],
            "properties": {"tasks": {"type": "array", "items": task}},
        },
    }


def _render(turns: list[_Turn]) -> str:
    """The thread as the model reads it: as much of each turn as fits."""
    for ask, said, shown in TIERS:
        text = "\n\n".join(_render_turn(i, t, ask, said, shown) for i, t in enumerate(turns))
        if len(text) < MAX_RENDER:
            break
    return text


def _render_turn(i: int, t: _Turn, ask: int, said: int, shown: int) -> str:
    out = [f"[Turn {i}] Developer:", t.ask[:ask] if t.ask else "(no text: an approval or a harness message)"]
    out += [f"(developer, mid-turn) {note[:300]}" for note in t.notes[:3]]
    if t.calls:
        counts = Counter(c.split("(", 1)[0] for c in t.calls)
        out.append(f"Agent: {len(t.calls)} tool calls ({', '.join(f'{n} x{k}' for n, k in counts.most_common(6))})")
        calls = t.calls if len(t.calls) <= shown else [*t.calls[: shown // 2], "...", *t.calls[-(shown // 2) :]]
        out += [f"  - {c}" for c in calls]
    if len(t.said) > 1:
        out.append(f"Agent said first: {t.said[0][:300]}")
    if t.said:
        out.append(f"Agent's last words: {t.said[-1][:said]}")
    return "\n".join(out)


def _call(block: dict) -> str:
    """A tool call on one line: its name and its main argument."""
    i, arg = block.get("input"), ""
    if isinstance(i, dict):
        for k in _CALL_ARGS:
            v = i.get(k)
            if isinstance(v, list):
                v = " ".join(str(x) for x in v)
            if isinstance(v, str) and v.strip():
                arg = v
                break
        arg = arg or json.dumps(i)[:140]
    elif isinstance(i, str):
        arg = i
    return f"{block.get('name') or '?'}({' '.join(arg.split())[:140]})"


def _text_of(message: dict, limit: int) -> str:
    """What a developer's message says, without reminders or machinery: its
    middle cut when it runs over `limit`."""
    parts = [t for b in message.get("blocks") or [] if b.get("type") == "text" for t in [_said(b)] if t]
    text = "\n".join(parts).strip()
    if len(text) > limit:
        head, tail = int(limit * 0.75), int(limit * 0.2)
        text = f"{text[:head]}\n[... {len(text) - head - tail} characters cut ...]\n{text[-tail:]}"
    return text


def _said(block: dict) -> str:
    text = strip_reminders(block.get("text") or "")
    return "" if not text or is_synthetic(text) else unwrap_mid_turn(text)


def _candidate(agent: str, task: list[_Turn], task_type: str, signals: dict[str, list[str]]) -> Candidate:
    names = sorted({name for turn in task for name in turn.labels or {}} - {TASK_TYPE})
    labels = {
        name: _majority(
            [turn.labels[name] for turn in task if turn.labels and name in turn.labels], signals.get(name) or []
        )
        for name in names
    }
    labels[TASK_TYPE] = task_type
    reached = next((i for i, turn in enumerate(task) if (turn.labels or {}).get(TASK_TYPE) == task_type), None)
    return Candidate(
        agent,
        task[0].request,
        task[-1].request,
        len(task),
        task_type,
        labels,
        _prompt_of(task[0].message),
        reached,
    )


def _majority(values: list[str], declared: list[str]) -> str:
    """The value most of a task's turns were given. A tie goes to the value
    the signal declares first, and among values it does not declare (a
    header's) to the one seen first."""

    def rank(value: str):
        return (
            -values.count(value),
            declared.index(value) if value in declared else len(declared),
            values.index(value),
        )

    return min(values, key=rank, default="")


def _prompt_of(message: dict) -> str | None:
    """What the developer asked in a message, on one line: its first text
    block that is not a reminder or the agent's own machinery."""
    for block in message.get("blocks") or []:
        if block.get("type") == "text" and (text := _said(block)):
            return " ".join(text.split())[:PROMPT_CHARS]
    return None


def is_synthetic(text: str) -> bool:
    """Injected user-role content that is the harness talking, not a person.
    Codex's `<codex_internal_context>` is its own text, except the
    `user_goal` block that says what the developer did."""
    return bool(_SYNTHETIC.search(text)) or (text.startswith(_CODEX_INTERNAL_CONTEXT) and not _is_user_goal(text))


def _is_user_goal(text: str) -> bool:
    text = text.strip()
    return text.startswith(_USER_GOAL[0]) and text.endswith(_USER_GOAL[1])
