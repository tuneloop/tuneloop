"""The segmenter: one rebuilt session into the candidate tasks a dataset is
mined from (docs/session-analytics.md, E7).

A task is a maximal run of a thread's turns with the same `task_type`, as the
router's own classifier labelled them under the organization's published
question (`router labels`). Nothing else breaks a run. Enterprise's flags and
drop rules (an approval start, a context load, a single turn) were tuned to
one team's sessions and are not carried over; whether a task is worth
replaying is the verifier's call, on what drafting builds.

- **A turn opens at a developer's message**: a user message whose `requestId`
  is a request the router read as a turn of its own (`turn_kind` user, or
  subagent for a subagent's brief), the router's definition just as the labels
  are its. A message of tool results is not one.
- **What a rewind left is not segmented** (`abandoned` on the document).
- **A turn with no label continues the task it falls in**, as routing holds
  its model on an unlabelled turn. Turns before the first labelled one open the
  first task.
- **`not-enough-data` is not labelled yet**, never a value of its own
  (docs/classifier-not-enough-data.md §5). A turn's label is its last
  classification, so a pointer ask is labelled by the re-run that read what it
  pointed at; one still short after its re-runs is as unlabelled on that
  signal. As a type it would cut a false task at every pointer.
- **Each thread is segmented on its own**, so a subagent's run is a task of its
  own, labelled on its brief.
- **A task's other signals are the majority of its turns'.** A tie goes to the
  value the organization declared first: for the seed's complexity, the lower
  one, as its "pick the LOWER one" asks.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from .session import strip_reminders

# Bumped whenever the same session and labels would segment differently.
# Candidates record it, so a dataset reads only those this version cut. 1 is
# `crates/core/src/mine.rs`'s, which this is a port of; 2 reads
# `not-enough-data` as no label.
SEGMENTER_VERSION = 2

# The signal tasks are split on.
TASK_TYPE = "task_type"

# The answer every `llm` signal has besides its own values: the classifier was
# not shown what decides it (`crates/core/src/signal.rs`'s `NOT_ENOUGH_DATA`).
NOT_ENOUGH_DATA = "not-enough-data"

# The main thread's name where a candidate names its thread.
MAIN = "main"

# A task's first message is kept to this many characters: enough to recognise
# it in a list.
PROMPT_CHARS = 500

# Injected user-role content that is the harness talking, not a person:
# `crates/core/src/turn.rs`'s `is_synthetic`.
_SYNTHETIC = re.compile(
    r"^Caveat: The messages below|^Base directory for this skill:|^\[Request interrupted"
    r"|</?(local-)?command-[a-z]+>|The user doesn't want to proceed with this tool use"
    r"|^<environment_context>",
    re.I,
)
_CODEX_INTERNAL_CONTEXT = "<codex_internal_context"
_USER_GOAL = ('<codex_internal_context source="user_goal">', "</codex_internal_context>")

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


@dataclass
class _Turn:
    request: str
    labels: Labels | None
    message: dict


def segment(doc: dict, openings: dict[str, Labels | None], signals: dict[str, list[str]]) -> list[Candidate]:
    """The session's candidate tasks, thread by thread: the main thread's,
    then each subagent's in the order it first spoke.

    `openings` is every request in the session that opened a turn, with the
    labels the question gave it, if any. `signals` is each signal's declared
    values, in order (none for a header's)."""
    threads: dict[str, list[_Turn]] = {}
    opened: set[str] = set()
    for e in doc.get("events") or []:
        if e.get("kind") != "user":
            continue
        request = e.get("requestId")
        if request is None or request not in openings:
            continue
        # A request that placed two messages opened one turn, at the first.
        if e.get("abandoned") or request in opened:
            continue
        opened.add(request)
        agent = e.get("agentId")
        threads.setdefault(MAIN if agent is None else agent, []).append(_Turn(request, _known(openings[request]), e))
    return [_candidate(agent, task, signals) for agent, turns in threads.items() for task in _runs(turns)]


def _known(labels: Labels | None) -> Labels | None:
    """A turn's labels without any signal still short of data."""
    if labels is None:
        return None
    return {name: value for name, value in labels.items() if value != NOT_ENOUGH_DATA}


def _runs(turns: list[_Turn]) -> list[list[_Turn]]:
    """A thread's turns as tasks: a new one wherever `task_type` changes."""
    tasks: list[list[_Turn]] = []
    current: str | None = None
    before_any: list[_Turn] = []
    for turn in turns:
        task_type = (turn.labels or {}).get(TASK_TYPE)
        if task_type is not None and task_type == current:
            tasks[-1].append(turn)
        elif task_type is not None:
            tasks.append([*before_any, turn])
            before_any = []
            current = task_type
        elif tasks:
            tasks[-1].append(turn)
        else:
            before_any.append(turn)
    return tasks


def _candidate(agent: str, task: list[_Turn], signals: dict[str, list[str]]) -> Candidate:
    names = sorted({name for turn in task for name in turn.labels or {}})
    labels = {
        name: _majority(
            [turn.labels[name] for turn in task if turn.labels and name in turn.labels], signals.get(name) or []
        )
        for name in names
    }
    return Candidate(
        agent,
        task[0].request,
        task[-1].request,
        len(task),
        labels.get(TASK_TYPE, ""),
        labels,
        _prompt_of(task[0].message),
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
        if block.get("type") != "text":
            continue
        text = strip_reminders(block.get("text") or "")
        if not text or is_synthetic(text):
            continue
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
