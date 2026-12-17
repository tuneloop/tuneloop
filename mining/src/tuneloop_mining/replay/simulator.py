"""
The user simulator (docs/internal/task-replay.md §5.4): after each stop of the agent under test (the candidate), decides
what the user says next, one of the user's own later messages at a time. Enterprise's
`eval/taskreplay/replay/simulator.py`, ported; its prompt, tools and decisions are unchanged but for what's
below. What changed:

  - the two sessions come interleaved, block by block, each block headed ORIGINAL SESSION or RE-RUN (`Shown`,
    AL-220), where enterprise sent the original session whole, then the re-run. A new block is only ever
    appended, so each decision reads every earlier block from the cache;
  - a sixth decision, `blocked` (AL-214): the candidate can't go on without something its environment lacks, which
    nothing the user said supplies (a branch GitHub deleted, a credential, an MCP server). Before it, such a
    candidate asked again after each `answer` ("use your judgment"), a whole agent run each, until max_runs. The
    cell also ends a run whose candidate it answered three times in a row (`cell.ANSWERS_BLOCKED`). A candidate
    that proposes a way forward and asks which to take is answered, not blocked (AL-238): a wrong answer costs one
    agent run, a wrong block the rest of the session. One that finished and only offers more is not answered at
    all (AL-243): a session run sends every answer, as a run beside the user's turns, so "use your judgment" to
    "shall I open a PR?" would have the candidate do what the user never asked;
  - the original session is rendered from our session document, cut by request id (the task's first and the
    message being decided on), rather than by turn number;
  - the re-run is rendered from the candidate's own session, rebuilt from capture after each agent run
    (`router session-doc`), so every harness's reads the same way, where enterprise parsed Claude Code's
    stream-json;
  - its model is the run's simulated-user model, asked through the gateway (`llm.Model`);
  - a `send` writes no message (AL-249): the user's own is in hand and goes as it is. Enterprise's model wrote it
    back out, and a long one came back shortened or reworded; a copy of a pasted thinking block once tripped
    Bedrock's reasoning-extraction refusal. A declined decision is asked once more (`next_step`);
  - its own earlier decisions and why it made them, each beside what it decided on (`Shown.decided`, AL-261).
    Before, as in enterprise, it saw none of them, so a message it had skipped read as one the user sent: in take 3
    it skipped the user's approval of a fix the candidate never raised, then rewrote a later "fix all 7" into that
    fix; it skipped a PR review for want of a PR, then sent "more comments from review round 2" as it was;
  - the final decision, once none of the user's messages remain, reads both sessions as every other does (AL-264).
    Before, a cheap look at the candidate's last reply decided whether to ask it at all, and a candidate that agreed
    a plan and stopped, asking nothing, read as finished: the run ended on an empty patch, where the original agent
    had gone on to make the change. The final decision may nudge a candidate that has changed nothing, in a fixed
    message (`NUDGE`), once, when the cell opens it (the session changed files, the candidate none), and may send
    or rewrite a message it skipped (held: it can apply once the candidate has done what it refers to), each once.

Each decision sees:
  - the original session up to the message being considered: what the user had seen
    when they wrote it (the history before the task, the task's earlier turns, and the
    original agent's reply the message answered). Never what came after it: that is
    the original agent's answer to this very message.
  - the message being considered, with the AskUserQuestion answers it carried
  - the re-run so far: every message sent and everything the candidate did
  - its own decisions so far, with why
  - how many of the user's messages remain after this one (only to know when to end)
  - at the final decision, the messages it skipped, and whether a nudge is open

Both show the agents' text and tool calls in full, and tool results cut to their first
and last 1,000 characters (RESULT_CLIP): what the user decides on is mostly what the
agent said, and whole tool outputs made most of the cost. The user's own answers to
AskUserQuestion stay whole.

It never sees the user's later messages, the reference or the recorded outputs.
After the session before the task, the original session's parts and the re-run's agent
runs come interleaved, each block where it was first needed and headed with its session
(`Shown`): a decision re-reads every block the one before it was sent from the cache. Each decision is asked in a
message of its own after the earlier decisions' messages, resent as they went (`Asked`).
"""

from __future__ import annotations

import json

from ..messages import Declined
from ..session import attachments, strip_reminders
from .history import _calls_by_block, _content_text, _result_text, is_real_user_event

SYSTEM = """You play the user in a replay of a coding session. Another coding agent (the candidate) is redoing a task the user once did with a different agent (the original agent). After each time the candidate stops, you decide what the user says next, using the user's own next message from the original session.

You get the original session up to that message (what the user had seen when they wrote it), everything that has happened in the re-run so far, and the message itself. After the session before the task, the two sessions come interleaved, block by block: each block is headed either ORIGINAL SESSION (one of the user's messages and what the original agent did after it) or RE-RUN (a message sent to the candidate and what the candidate did). The original agent speaks as AGENT, the candidate as CANDIDATE. Read each session in its own order, and never take what one agent did for the other's. A long session's oldest blocks come in brief (each tool call by its name and the start of its input, without its result), and the very oldest may be left out.

Your own earlier decisions come in too, each headed YOUR DECISION, with why you made it: one on a user's message right after that message's ORIGINAL SESSION block; an answer, a nudge or a held message sent right before the RE-RUN block it started. A message you skipped never reached the candidate: neither it nor what the original agent did after it is part of the re-run. Decide each message in line with your earlier decisions. What each earlier decision was asked stays where it was, in a message of its own: decide only what the last message asks.

- send: the message fits the re-run as it is. It goes as the user wrote it: write no message.
- rewrite: the message is right for the re-run but refers to the original agent's output in a way that does not match what the candidate did ("option 3", "the second one", a name or file the candidate did not use). Restate it in terms of the re-run, changing nothing else the user asked for. Only what the candidate did can stand in for what the message refers to: never the original agent's own list, finding or plan, nor a message you skipped.
- skip: the message no longer applies to the re-run (it corrects something the candidate did not do, asks for something the candidate already did, or refers to something the re-run does not have: the original agent's own list, finding or plan, a PR or review the candidate never had, or what a message you skipped brought up), or it is housekeeping the replay leaves out (commit, push, open a PR, deploy, run it locally).
- answer: the candidate stopped to ask the user something that this message does not answer. Answer only from what the user said or decided earlier in the original session; if that does not settle it, say "use your judgment". So too when the candidate found something missing or broken, proposes one or more ways forward and asks which to take: say "use your judgment" unless the user's words settle it, and never choose for the user. The message stays for your next decision. A candidate that finished what the user asked and only suggests next steps or offers to do more (further changes, commit, push, open a PR, deploy, run it live), asking whether to, has nothing to answer: decide on the message, or end when none remains.
- blocked: the candidate has no way forward in the environment it has: it can't go on without something its environment lacks (a branch, a file, a credential, a tool or service), and nothing the user said or decided, nor this message, supplies it. A way forward the candidate proposes itself, even a workaround, is not blocked. The run ends there: choose this rather than answer the same blocker again. Say in why what it lacks.
- end: no messages remain, none you hold applies, the candidate is not waiting on the user (it finished what the user asked, even if it offers to do more), and no nudge is open.

Once none of the user's messages remain comes the final decision: its ask lists the messages you skipped, which you hold, and says whether a nudge is open. Besides answer, blocked and end, it may:
- send or rewrite a held message, naming its number in held: what it refers to now exists in the re-run, and nothing the user said after it replaces it. Never housekeeping. Each goes once.
- nudge, only when the ask says a nudge is open: the candidate stopped at a plan, a proposal or a discussion without making the changes, and is not waiting on the user. It gets a fixed message: write none.
No decision before the final one may nudge or name a held message.

Rules: say only what the user said or plainly meant. Never add requirements, hints, file names, approaches or fixes that are not in the user's own words, and never pass on the original agent's text or work. Keep the user's voice and brevity."""

TOOL = {
    "name": "next_step",
    "description": "What the user says next.",
    "input_schema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["action", "why"],
        "properties": {
            "action": {"type": "string", "enum": ["send", "rewrite", "skip", "answer", "nudge", "blocked", "end"]},
            "message": {
                "type": "string",
                "description": "The text to send, for rewrite and answer (none for send, skip, nudge, blocked and end).",
            },
            "held": {
                "type": "integer",
                "description": "Only in the final decision, for send and rewrite: the number of the held message.",
            },
            "why": {"type": "string"},
        },
    },
}

# The final decision's go-ahead (AL-264): fixed, like "use your judgment", so nothing of the original agent's
# approach goes with it.
NUDGE = "Go ahead and implement it."
# What each decision may choose. The tool is the same for all (a changed one would have the decision write its
# whole context to the cache again): what one may choose is in its ask.
_DECIDING = frozenset({"send", "rewrite", "skip", "answer", "blocked", "end"})
_FINAL = frozenset({"answer", "nudge", "blocked", "end", "skip"})  # and send or rewrite, of a held message


def number(script_index: int) -> int:
    """The user's message a script index is, as the blocks number them: the task's first message is 1."""
    return script_index + 2


class Unoffered(Exception):
    """The simulated user chose what its decision doesn't offer, and did again when asked once more: a nudge before
    the final decision, or a held message it doesn't hold."""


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


BRIEF_INPUT = 200  # in brief, the start of a tool call's input


def _render(doc: dict, events: list[dict], user: str, agent: str, brief: bool = False) -> list[str]:
    """`events`, each on its own: a cut renders as the whole does there, so the cuts of one document join up.
    `brief`: each tool call by its name and the start of its input, without its result (but the user's own
    answers to AskUserQuestion): what a long session's older blocks become, at about a fifth of the size."""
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
            if sent := _attached(attachments(e)):
                text = f"{text}\n{sent}" if text.strip() else sent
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
                    if brief and not asked:
                        given = json.dumps(c.get("input"), ensure_ascii=False)
                        cut = given if len(given) <= BRIEF_INPUT + 20 else f"{given[:BRIEF_INPUT]}…"
                        out.append(f"{agent} CALLED {c.get('name')}: {cut}")
                        continue
                    result = _content_text(block.get("content")) if block is not None and not asked else _result_text(c)
                    error = " (error)" if block is not None and str(block.get("isError")).lower() == "true" else ""
                    out.append(
                        f"{agent} CALLED {c.get('name')}: {json.dumps(c.get('input'), ensure_ascii=False)}\n"
                        f"RESULT{error}: {result if asked else _clip(result)}"
                    )
    return out


def _attached(items: list[dict]) -> str:
    """What a message carried, named: the simulated user never sees an image."""
    if not items:
        return ""
    images = sum(1 for a in items if a.get("type") == "image")
    files = len(items) - images
    said = [f"{n} {what}{'s' if n > 1 else ''}" for n, what in ((images, "image"), (files, "file")) if n]
    return f"[{' and '.join(said)} attached]"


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


def render_runs(candidate: dict, sent: list[str], brief: bool = False) -> list[str]:
    """The re-run so far, one text per agent run: the message sent to the candidate (as sent, never the history
    the first carried atop it), then what it did, from the candidate's own session. A run begins at each of the
    user's messages on its main thread. `brief` as `_render` takes it."""
    events = _main(candidate)
    starts = [i for i, e in enumerate(events) if is_real_user_event(e)]
    out = []
    for k, at in enumerate(starts):
        end = starts[k + 1] if k + 1 < len(starts) else len(events)
        message = sent[k] if k < len(sent) else strip_reminders(events[at].get("text") or "")
        did = _render(candidate, events[at + 1 : end], "USER", "CANDIDATE", brief)
        out.append("\n\n".join([f"USER: {message}", *did]))
    return out


def holds_runs(candidate: dict, runs: int, reply: str) -> bool:
    """Whether the candidate's session, as rebuilt from capture, holds its `runs` agent runs whole: a message on
    its main thread for each, and the last run's text holding `reply`, the reply the harness printed (or the start
    of it, as a run keeps it), spacing aside. Capture writes behind the calls, so a rebuild made as a run ends can
    lack its last call. A run that printed no reply (cut off) is held by its message alone."""
    events = _main(candidate)
    starts = [i for i, e in enumerate(events) if is_real_user_event(e)]
    if len(starts) != runs:
        return False
    want = "".join(reply.split())
    if not want or not starts:
        return True
    said = "".join(
        "".join(str(b.get("text") or "").split())
        for e in events[starts[-1] + 1 :]
        if e.get("kind") == "assistant"
        for b in e.get("blocks") or []
        if isinstance(b, dict) and b.get("type") == "text"
    )
    return want in said


def task_parts(session: dict, start: str | None, messages: list[str | None], brief: bool = False) -> list[str]:
    """The session's main conversation from the user message of request `start` on, cut at each of `messages`
    (request ids, in the script's order), rendered as `render_original` renders it: part k holds what came
    before message k since message k-1 (part 0: since the task's start), and the last what came after the last
    message. A decision about message k sends parts 0..k, each the same text in every decision and in every
    model's cell of the task, so all but the newest are read from the cache. A message the main thread doesn't
    hold, or holds before the message ahead of it, is cut where that one was: its part is empty, and nothing
    after it shows early. `brief` as `_render` takes it."""
    events = _main(session)
    cuts = [(_at(events, start) if start else 0) or 0]
    for request_id in messages:
        at = _at(events, request_id) if request_id else None
        cuts.append(cuts[-1] if at is None else max(at, cuts[-1]))
    cuts.append(len(events))
    return ["\n\n".join(_render(session, events[a:b], "USER", "AGENT", brief)) for a, b in zip(cuts, cuts[1:])]


class Shown:
    """What one cell's simulated user has been sent, block by block, each where it was first needed: the original
    session's parts and the re-run's agent runs, interleaved, each headed with which session it belongs to. A
    decision sends every block the one before it sent, in place, and appends what is new, so it reads all of them
    from the cache and writes only its own. Ordered by session, the original first, each new part of the original
    moved the whole re-run behind it, and every decision that moved on to the next message wrote it all again.

    Each of its own decisions goes in too (`decided`), as a block of its own beside what it decided on (AL-261).
    Without them, a message it had skipped read as any other the user sent.

    A long session outgrows the simulated user's window: past its budget, the oldest blocks go brief (`_render`'s
    `brief`), and once all are brief the oldest are left out, until the whole takes SQUEEZE_TO of the budget.
    A block once brief or left out stays so, and the room a squeeze makes lasts many decisions: each squeeze
    rewrites the cache from its first changed block, and the decisions after it append again."""

    def __init__(self) -> None:
        self.order: list[tuple[str, int]] = []  # ("part", i), ("run", j) and ("decision", d), as first sent
        self._parts = self._runs = 0
        self.decisions: list[str] = []  # each decision's block, by its place in `order`'s ("decision", d)
        self._after_part: dict[int, list[int]] = {}  # the decisions on a message, by the part that holds it
        self._before_run: list[int] = []  # answers, for the agent run each starts
        self.brief = 0  # how many of the first blocks in `order` go brief
        self.left_out = 0  # how many of the first blocks in `order` are left out

    def decided(self, step: dict, script_index: int | None) -> None:
        """A decision (`next_step`'s), on the script's message `script_index` (None once none is left), shown to
        every decision after it. One that sends, rewrites or skips the message goes right after the message's part
        of the original, which goes first to the next decision since it holds the original agent's answer to the
        message; an answer, a nudge or a held message sent goes right before the agent run it starts. An end or a
        block ends the run."""
        action, why = step.get("action"), (step.get("why") or "").strip()
        if step.get("held") is not None:  # its part of the original went by long ago
            self.decisions.append(_RESENT.format(action, step["held"], why))
            self._before_run.append(len(self.decisions) - 1)
        elif action == "nudge":
            self.decisions.append(_NUDGED.format(NUDGE, why))
            self._before_run.append(len(self.decisions) - 1)
        elif action in ("send", "rewrite", "skip") and script_index is not None:
            part = script_index + 1  # part 0 holds the task's first message
            did = f"{action}, so it never reached the candidate" if action == "skip" else action
            self.decisions.append(_DECIDED.format(part + 1, did, why))
            self._after_part.setdefault(part, []).append(len(self.decisions) - 1)
        elif action == "answer":
            self.decisions.append(_ANSWERED.format(why))
            self._before_run.append(len(self.decisions) - 1)

    def blocks(
        self,
        parts: list[str],
        runs: list[str],
        *,
        brief_parts: list[str] | None = None,
        brief_runs: list[str] | None = None,
        budget: int | None = None,
    ) -> list[str]:
        """This decision's blocks. `parts`: the parts of the original session it may see (`task_parts()` up to
        its message), part i the user's message i+1 (the task's first, then the script's) and what the original
        agent did after it; `runs`: the re-run so far, one text per agent run (`render_runs`). What no earlier
        decision was sent goes last, the parts first, each with the decisions `decided` put beside it; a part with
        nothing in it is left out. `budget`: the most characters the blocks may take, with `brief_parts` and
        `brief_runs` the same texts in brief."""
        for i in range(self._parts, len(parts)):
            self.order += [("part", i), *(("decision", d) for d in self._after_part.pop(i, []))]
        for j in range(self._runs, len(runs)):
            self.order += [*(("decision", d) for d in self._before_run), ("run", j)]
            self._before_run = []
        self._parts, self._runs = len(parts), len(runs)

        def text(kind: str, i: int, brief: bool) -> str:
            if kind == "decision":
                return self.decisions[i]
            if kind == "part":
                return _block(kind, i, brief_parts if brief else parts, brief)
            return _block(kind, i, brief_runs if brief else runs, brief)

        whole = [text(kind, i, False) for kind, i in self.order]
        short = whole
        if budget is not None:
            short = [text(kind, i, True) for kind, i in self.order]
            if self._size(whole, short) > budget:
                while self._size(whole, short) > budget * SQUEEZE_TO and self.brief < len(whole):
                    self.brief += 1
                while self._size(whole, short) > budget * SQUEEZE_TO and self.left_out < len(whole):
                    self.left_out += 1
        return [b for b in self._kept(whole, short) if b]

    def _kept(self, whole: list[str], short: list[str]) -> list[str]:
        note = [_LEFT_OUT.format(self.left_out)] if self.left_out else []
        return [*note, *(short[n] if n < self.brief else whole[n] for n in range(self.left_out, len(whole)))]

    def _size(self, whole: list[str], short: list[str]) -> int:
        return sum(len(b) for b in self._kept(whole, short))


SQUEEZE_TO = 0.5  # of its budget, what the simulated user's blocks take after a squeeze
_PART_HEAD = "ORIGINAL SESSION, the user's message {} and what the original agent did after it{}:"
_RUN_HEAD = "RE-RUN, agent run {}: the message sent to the candidate and what it did{}:"
_LEFT_OUT = "THE FIRST {} BLOCKS OF THE TWO SESSIONS ARE LEFT OUT HERE: the sessions are too long to send whole."
_DECIDED = "YOUR DECISION on the user's message {}: {}. Why: {}"
_ANSWERED = "YOUR DECISION on the candidate's question: answer. Why: {}"
_FINAL_HEAD = "YOUR DECISION, with none of the user's messages left:"
_RESENT = _FINAL_HEAD + " {} the user's message {}, which you had skipped. Why: {}"
_NUDGED = _FINAL_HEAD + ' nudge ("{}"). Why: {}'


def _block(kind: str, i: int, texts: list[str], brief: bool) -> str:
    """Block i of its kind, headed; empty when its text is."""
    if not texts[i]:
        return ""
    head = (_PART_HEAD if kind == "part" else _RUN_HEAD).format(i + 1, ", in brief" if brief else "")
    return f"{head}\n\n{texts[i]}"


def before_block(before_task: str) -> str:
    """The first block every decision is sent: the session before the task."""
    return f"THE ORIGINAL SESSION BEFORE THE TASK:\n\n{before_task or '(the task starts the session)'}"


class Asked:
    """What one cell's simulated user has been asked, message by message (AL-265). A decision sends the messages
    of the ones before it again, as they went, and one of its own: the blocks they lacked, its ask last. Sent as
    one message that ended in an ask changing every decision, no decision read from OpenAI's cache what the one
    before it wrote: GPT-5.6 and later cache a prompt only to the end of its last message, and read an entry back
    only at a message end a later prompt shares. Anthropic caches by block, whichever message holds it.

    Once the blocks no longer start with those sent (a squeeze rewrote the oldest, `Shown`), the messages start
    again as one."""

    def __init__(self) -> None:
        self.messages: list[list[str]] = []  # each message's blocks as sent, its ask last

    def ask_chars(self) -> int:
        """What the earlier asks take, in characters: room the blocks' budget leaves them, since they never go
        brief (a squeeze drops them, starting the messages again)."""
        return sum(len(message[-1]) for message in self.messages)

    def send(self, context: list[str], ask: str) -> tuple[list[str], list[int]]:
        """The blocks to send before `ask` (the earlier messages', then what is new in `context`), and where each
        message after the first starts among them (`llm.Model.structured`'s `starts`)."""
        held = [b for message in self.messages for b in message[:-1]]
        if context[: len(held)] != held:
            self.messages, held = [], []
        blocks, starts = [], []
        for message in self.messages:
            blocks += message
            starts.append(len(blocks))
        blocks += context[len(held) :]
        self.messages.append([*context[len(held) :], ask])
        return blocks, starts


def next_step(
    model,
    before_task: str,
    blocks: list[str],
    current: dict | None,
    remaining: int,
    asked: Asked | None = None,
    held: dict[int, dict] | None = None,
    nudge: bool = False,
) -> dict:
    """The decision. `blocks`: the original session up to the message being considered and the re-run so far, as
    the cell's `Shown` interleaves them; `current`: the message ({user, answers}), or None when all have been sent
    or skipped (the final decision); `remaining`: how many messages come after it; `asked`: what the cell's earlier
    decisions were asked (None: no decision came before). The final decision's: `held`, the messages skipped and
    not sent since, by number (the user's message n); `nudge`, whether a nudge is open.

    A `send` carries the message's text, whatever the model wrote; a nudge NUDGE. In the final decision an end with
    a nudge open is a nudge, and a nudge with none open an end. A declined decision is asked once more: the refusal
    is the provider's classifier, which the same decision passed in other runs. Declined again, one that was
    sending the message sends it; any other raises. A choice the decision doesn't offer is asked once more too;
    made again, it raises `Unoffered`."""
    held = held or {}
    now = (
        "The user's next message from the original session, the one after the last ORIGINAL SESSION block "
        f"above:\n<<<\n{current.get('user')}\n>>>{_carried(current)}\nAfter it, {remaining} more of the user's "
        "messages remain."
        if current
        else _final_ask(held, nudge)
    )
    # Every entry lives an hour: an agent run between two decisions often outlasts 5 minutes, and a lapsed entry
    # has the next decision write everything again. The session before the task and the first block end entries
    # of their own, since every model's cell of the task (or run of the session) reads them; the last ends the
    # entry the next decision reads back.
    ask = f"{now}\n\nCall next_step."
    context, starts = (asked or Asked()).send([before_block(before_task), *(blocks or ["(nothing yet)"])], ask)
    marks = sorted({0, 1, len(context) - 1})
    misses = 0
    for attempt in range(2):
        try:
            step = model.structured(
                SYSTEM,
                context,
                ask,
                TOOL,
                effort="low",
                max_tokens=8000,
                marks=marks,
                hour=frozenset(marks),
                starts=starts,
            ).data
        except Declined as e:
            if not attempt:
                continue
            if current and _deciding(e) == "send":
                return {
                    "action": "send",
                    "message": current.get("user") or "",
                    "why": f"{e}, twice, while sending it: sent as it is",
                }
            raise Declined(f"{e}, twice", e.reply) from e
        if _offered(step, current, held):
            break
        misses += 1
        if attempt:
            choice = step.get("action")
            if choice in ("send", "rewrite") and _number(step) is not None:
                choice += f" of the user's message {_number(step)}"
            raise Unoffered(f"chose {choice}, which its decision doesn't offer{', twice' if misses == 2 else ''}")
    return _settled(step, current, held, nudge)


def _carried(message: dict) -> str:
    """What a message carried beside its text, as its ask says it: the user's answers to AskUserQuestion, and the
    images and files the run attaches."""
    out = "".join(
        f"\n(with it, the user answered: {a.get('question')} -> {a.get('answer')!r})"
        for a in message.get("answers") or []
    )
    if carried := message.get("attachments") or []:
        n = len(carried)
        out += (
            f"\n(with it, the user sent {n} {'image' if all(a.get('type') == 'image' for a in carried) else 'file'}"
            f"{'s' if n > 1 else ''}, which go{'es' if n == 1 else ''} with the message whether you send or "
            "rewrite it; you can't see them)"
        )
    return out


def _final_ask(held: dict[int, dict], nudge: bool) -> str:
    """The final decision's ask, before its last line: the messages held, and whether a nudge is open."""
    out = "All of the user's messages have been sent or skipped; none remain."
    if held:
        out += (
            " The messages you skipped, which you hold: send or rewrite one, naming its number in held, only if it "
            "applies now.\n\n"
        )
        out += "\n\n".join(
            f"The user's message {n}, which you skipped:\n<<<\n{m.get('user')}\n>>>{_carried(m)}"
            for n, m in held.items()
        )
    else:
        out += " You hold no message you skipped."
    open_ = (
        "A nudge is open: the candidate has changed no file since the re-run began." if nudge else "No nudge is open."
    )
    return f"{out}\n\n{open_}"


def _number(step: dict) -> int | None:
    """The held message a step names, as a number."""
    try:
        return int(step["held"]) if step.get("held") is not None else None
    except (TypeError, ValueError):
        return None


def _offered(step: dict, current: dict | None, held: dict[int, dict]) -> bool:
    """Whether the decision offers what `step` chose."""
    action = step.get("action")
    if current:
        return action in _DECIDING
    if action in ("send", "rewrite"):
        return _number(step) in held
    return action in _FINAL


def _settled(step: dict, current: dict | None, held: dict[int, dict], nudge: bool) -> dict:
    """An offered step, as the cell acts on it."""
    action, why = step.get("action"), (step.get("why") or "").strip()
    if not current and action in ("send", "rewrite"):
        n = _number(step)
        return {**step, "held": n, **({"message": held[n].get("user") or ""} if action == "send" else {})}
    step = {k: v for k, v in step.items() if k != "held"}
    if current:
        return {**step, "message": current.get("user") or ""} if action == "send" else step
    if action == "nudge" and not nudge:
        return {**step, "action": "end", "message": "", "why": f"{why} (no nudge was open: ended)"}
    if action in ("end", "skip") and nudge:
        return {**step, "action": "nudge", "message": NUDGE, "why": f"{why} (an end, with a nudge open: nudged)"}
    if action == "nudge":
        return {**step, "message": NUDGE}
    if action == "skip":  # nothing left to skip: an end
        return {**step, "action": "end", "message": ""}
    return step


def _deciding(declined: Declined) -> str | None:
    """The action of the decision a refusal stopped in, if it had got that far."""
    blocks = declined.reply.blocks if declined.reply else []
    call = next((b for b in blocks if b.get("type") == "tool_use" and b.get("name") == TOOL["name"]), None)
    return ((call or {}).get("input") or {}).get("action")
