"""A stored session document, as replay reads it.

The gateway's rebuild writes one per session (`crates/core/src/session`,
`session_blobs`): a port of enterprise's `Session`, with its events, its tool
calls and its subagents, and a `git` section saying where it started. Replay
needs the calls in the order they ran, each with the thread that made it, and a
candidate task's span: the calls before it and its own.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import datetime

_REMINDER = re.compile(r"<system-reminder>.*?</system-reminder>", re.S | re.I)
_TRAILING = re.compile(r"[ \t]+\n")
# A Read result's lines: Claude Code's (`     1→x`, or a tab), opencode's (`1: x`, then its end marker).
_NUMBERED = re.compile(r"^\s*(\d+)(?:\t|→)(.*)$")
_OPENCODE_LINE = re.compile(r"^(\d+): ?(.*)$")
_OPENCODE_END = re.compile(r"\(End of file - total (\d+) lines\)")
_AGY_HEADER = re.compile(r"^Showing lines \d+-\d+(?: of (\d+))?\b")
# A Fernet token: version byte 0x80 and then a timestamp, in base64.
_ENCRYPTED = "gAAAAA"


class SpanError(Exception):
    """A candidate whose span the document doesn't hold: its first request,
    or a subagent's spawning call, is missing, or what the subagent was asked
    is."""


@dataclass
class Call:
    id: str
    name: str
    action: str
    input: dict | str
    result: str  # in a Codex `exec` program: what the command printed
    is_error: bool
    ts: float | None
    agent: str | None  # None: the main thread
    order: int  # its place in the document, for calls made at the same moment
    # A call in a Codex `exec` program (`parentId`): the program's call, and
    # what the result printed for it says.
    parent: str | None = None
    exit_code: int | None = None  # None: no exit code was printed
    polled: bool = False  # it returned while running, and a later poll saw it exit
    left_running: bool = False  # it returned while running, and was never seen to exit
    process: str | None = None  # the process it left running (`session_id`)


@dataclass
class Turn:
    """A main-thread turn: a developer's message, and what the agent did with it."""

    idx: int  # its place among the session's turns, from 0
    request_id: str
    ts: float | None
    user: str  # what the developer wrote, reminders taken out
    agent: str = ""  # the agent's last words in the turn
    calls: list[Call] = field(default_factory=list)  # the main thread's own


@dataclass
class Run:
    """A subagent's run: its own conversation, from the brief it was given."""

    agent_id: str
    brief: str
    report: str  # its last words: what the main thread read back
    calls: list[Call]
    spawn: Call | None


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


def strip_reminders(text: str) -> str:
    """`crates/core/src/turn.rs`'s: what a person wrote, with the harness's
    reminders taken out."""
    return _TRAILING.sub("\n", _REMINDER.sub(" ", text)).strip()


# Claude Code's wrapper around what the developer typed while the agent worked, delivered as a text block beside
# the next tool results.
_MID_TURN_OPENING = "The user sent a new message while you were working:"
_MID_TURN_CLOSING = "\n\nThis is how Claude Code surfaces messages the user sends mid-turn"


def unwrap_mid_turn(text: str) -> str:
    """`crates/core/src/turn.rs`'s: what the developer typed mid-turn, without the sentences Claude Code wraps it
    in; any other text as it is. Takes text with reminders stripped."""
    if not text.startswith(_MID_TURN_OPENING):
        return text
    return text[len(_MID_TURN_OPENING) :].split(_MID_TURN_CLOSING, 1)[0].strip()


def sent(event: dict) -> bool:
    """Whether a user message holds something the developer sent: text once the harness's reminders are out, or any
    block that isn't text (the tool result approving a plan; an image, when the document keeps it). A message of
    reminders alone is the harness's, as `crates/core/src/turn.rs` reads a background task's event."""
    return any(
        b.get("type") != "text" or unwrap_mid_turn(strip_reminders(b.get("text") or ""))
        for b in event.get("blocks") or []
    )


ATTACHED = ("image", "document")
OPENS = ("user", "subagent")  # the turn kinds that open a turn (`requests.turn_kind`, an import's `turnKind`)


def attachments(event: dict) -> list[dict]:
    """The images and files a message carried, as the rebuild marks them, without their bytes (AL-215):
    `{type, mediaType, sha256}`, `sha256` naming the bytes in the request that carried it, none for one sent by
    reference."""
    return [b for b in event.get("blocks") or [] if isinstance(b, dict) and b.get("type") in ATTACHED]


def text_of(event: dict) -> str:
    """An event's text blocks, as the rebuild joins them."""
    return "\n".join(b.get("text") or "" for b in event.get("blocks") or [] if b.get("type") == "text")


def _given(i: dict, *names):
    """The first of these fields an input has, even an empty one: an edit's
    new text is `""` when it deletes."""
    return next((i[n] for n in names if n in i), None)


def path_of(call: Call) -> str | None:
    """The file a call names: `file_path` (Claude Code), `filePath` (opencode), `path`, or Antigravity's `Path` / `TargetFile` / `AbsolutePath`."""
    raw = _given(
        call.input if isinstance(call.input, dict) else {},
        "file_path",
        "filePath",
        "path",
        "Path",
        "TargetFile",
        "AbsolutePath",
    )
    return raw if isinstance(raw, str) and raw else None


def command_of(call: Call) -> str:
    """A shell call's command: `command`, Codex's `cmd`, or Antigravity's `CommandLine`."""
    i = call.input if isinstance(call.input, dict) else {}
    c = i.get("command", i.get("cmd", i.get("CommandLine")))
    return c if isinstance(c, str) else ""


def edit_pairs(i: dict) -> list[tuple[str, str, bool]] | None:
    """An edit's (old, new, replace_all) pairs, in order, as each agent names
    them: Claude Code's `old_string`/`new_string` (MultiEdit: a list of them,
    `edits`), which it also takes as `old_str`/`new_str`, each name on its own;
    opencode's `oldString`/`newString`/`replaceAll`; pi's `oldText`/`newText`;
    Antigravity's `Target`/`Replacement` (`Edits`, every match replaced) and
    `TargetContent`/`ReplacementContent`/`AllowMultiple` (`ReplacementChunks`).
    None when one names no old or new text."""

    def pair(e: dict) -> tuple:
        agy_every = "Target" in e and "Replacement" in e
        return (
            _given(e, "old_string", "old_str", "oldString", "oldText", "Target", "TargetContent"),
            _given(e, "new_string", "new_str", "newString", "newText", "Replacement", "ReplacementContent"),
            bool(agy_every or e.get("replace_all") or e.get("replaceAll") or e.get("AllowMultiple")),
        )

    chunks = (
        i["edits"]
        if isinstance(i.get("edits"), list)
        else i["Edits"]
        if isinstance(i.get("Edits"), list)
        else i["ReplacementChunks"]
        if isinstance(i.get("ReplacementChunks"), list)
        else None
    )
    pairs = [pair(e) for e in chunks if isinstance(e, dict)] if chunks is not None else [pair(i)]
    return pairs if all(isinstance(old, str) and isinstance(new, str) for old, new, _ in pairs) else None


def applied(text: str | None, call: Call) -> str | None:
    """A file's text after a Write or an Edit call: a Write's content; each of
    an Edit's old texts replaced in turn, every match with `replace_all`, by
    its new text, which is empty for a deletion. An Edit of a file not seen yet
    is None, and one whose old text isn't there leaves it as it was."""
    i = call.input if isinstance(call.input, dict) else {}
    if isinstance(i.get("content"), str):
        return i["content"]
    if isinstance(i.get("Content"), str):
        return (text + i["Content"]) if (i.get("Append") and text is not None) else i["Content"]
    if isinstance(i.get("CodeContent"), str):
        return i["CodeContent"]
    pairs = edit_pairs(i)
    if text is None or pairs is None:
        return text
    for old, new, every in pairs:
        if old:
            text = text.replace(old, new, -1 if every else 1)
    return text


def numbered_lines(text: str, source: str) -> tuple[list[tuple[int, str]], int | None]:
    """The lines a Read showed, with their numbers, and the file's length when
    the agent said it reached the end. Numbers must run on, or it isn't one."""
    total = None
    if source == "opencode":
        if "<type>file</type>" not in text or "<content>" not in text:
            return [], None
        body = text.split("<content>", 1)[1].split("</content>", 1)[0]
        if m := _OPENCODE_END.search(body):
            total = int(m.group(1))
        pattern, rows = _OPENCODE_LINE, body.strip("\n").split("\n")
    elif source == "antigravity" or _AGY_HEADER.match(text):
        rows = text.rstrip("\n").split("\n")
        if rows and (m := _AGY_HEADER.match(rows[0])):
            total = int(m.group(1)) if m.group(1) else None
            rows = rows[1:]
        pattern = _OPENCODE_LINE
    else:
        pattern, rows = _NUMBERED, text.rstrip("\n").split("\n")
    out = []
    for row in rows:
        m = pattern.match(row)
        if not m:
            if out:
                break  # what follows the lines: opencode's end marker, a note
            continue
        n = int(m.group(1))
        if out and n != out[-1][0] + 1:
            break
        out.append((n, m.group(2)))
    return out, total


def result_text(raw) -> str:
    """A tool result as the model saw it: a string, content blocks, or an
    agent's own object (stdout and stderr)."""
    if raw is None:
        return ""
    if isinstance(raw, str):
        return raw
    if isinstance(raw, list):
        return "\n".join(b if isinstance(b, str) else b.get("text", "") for b in raw if isinstance(b, (str, dict)))
    if isinstance(raw, dict):
        parts = [raw.get(k) for k in ("stdout", "stderr", "output", "content", "text")]
        if any(isinstance(p, str) for p in parts):
            return "\n".join(p for p in parts if isinstance(p, str))
        return result_text(raw.get("content")) if isinstance(raw.get("content"), list) else ""
    return str(raw)


def _result_in(value):
    """The command's result in a printed object, at its top or inside it (a
    settled promise's `value`): the object holding its output."""
    if not isinstance(value, dict):
        return None
    if isinstance(value.get("output"), str) and any(k in value for k in ("exit_code", "session_id", "chunk_id")):
        return value
    return next((r for v in value.values() if (r := _result_in(v)) is not None), None)


def exec_result(raw) -> tuple[str, int | None, str | None]:
    """What a call in a Codex `exec` program printed, as the rebuild gives it
    (its blocks): the command's output, the exit code, and the process it left
    running when it gave none. Each block is the call's result as JSON, or
    text. The exit code is the one their results hold
    (`crates/core/src/session/codex.rs` decides failure)."""
    parts, codes, process = [], set(), None
    for block in raw if isinstance(raw, list) else []:
        text = block if isinstance(block, str) else block.get("text") if isinstance(block, dict) else None
        if not isinstance(text, str):
            continue
        try:
            result = _result_in(json.loads(text))
        except ValueError:
            result = None
        if result is not None:
            parts.append(result["output"])
            if isinstance(result.get("exit_code"), int):
                codes.add(result["exit_code"])
            if "session_id" in result:
                process = str(result["session_id"])
        else:
            parts.append(text)
    out = ""
    for part in parts:
        out += part if not out or out.endswith("\n") else "\n" + part
    code = next(iter(codes)) if len(codes) == 1 else None
    return out, code, process if code is None else None


class Document:
    def __init__(self, doc: dict):
        self.doc = doc
        self.source: str = doc.get("source") or ""
        self.session_id: str = doc.get("sessionId") or ""
        self.git: dict = doc.get("git") or {}
        self.project: dict = doc.get("project") or {}
        self.events: list[dict] = doc.get("events") or []
        self.subagents: list[dict] = doc.get("subagents") or []
        # Which thread made each call: the assistant message that asked for it,
        # the first to. A forked thread's history copies its parent's calls,
        # which the rebuild counts where they were first made.
        agent_of: dict = {}
        # Each Codex `exec` call's program, by the call's id: what a program the rebuild couldn't read runs from.
        self.programs: dict[str, str] = {}
        for e in self.events:
            if e.get("kind") == "assistant":
                for b in e.get("blocks") or []:
                    if b.get("type") == "tool_use":
                        agent_of.setdefault(b.get("id"), e.get("agentId"))
                        if b.get("name") == "exec" and isinstance(b.get("input"), str):
                            self.programs.setdefault(b.get("id"), b["input"])
        calls = []
        for i, tc in enumerate(doc.get("toolCalls") or []):
            result = tc.get("result") or {}
            parent = tc.get("parentId")
            text, code, process = (
                exec_result(result.get("raw")) if parent else (result_text(result.get("raw")), None, None)
            )
            process = process if tc.get("name") == "exec_command" else None  # a poll leaves no process of its own
            calls.append(
                Call(
                    id=tc.get("id") or "",
                    name=tc.get("name") or "",
                    action=tc.get("action") or "",
                    input=tc.get("input") if isinstance(tc.get("input"), (dict, str)) else {},
                    result=text,
                    is_error=bool(result.get("isError")),
                    ts=unix(tc.get("ts")),
                    agent=agent_of.get(parent or tc.get("id")),
                    order=i,
                    parent=parent,
                    exit_code=code,
                    left_running=process is not None,
                    process=process,
                )
            )
        # In the order they ran: the rebuild writes the main thread's first, then
        # each subagent's, so time decides and the document breaks ties.
        self.calls = sorted(calls, key=lambda c: (c.ts if c.ts is not None else float("inf"), c.order))
        # A command left running is finished by a later `write_stdin` poll of its
        # process, in its thread: the poll's exit code is the command's, for the
        # replay to check. What the poll printed stays the poll's, at its time.
        running: dict = {}
        for c in self.calls:
            if c.process:
                running[(c.agent, c.process)] = c
            elif c.parent and c.name == "write_stdin" and isinstance(c.input, dict) and c.exit_code is not None:
                if command := running.pop((c.agent, str(c.input.get("session_id"))), None):
                    command.exit_code, command.is_error = c.exit_code, c.exit_code != 0
                    command.polled, command.left_running = True, False

    def declared_openings(self) -> set[str]:
        """The turns an imported document names itself (docs/internal/local-session-import.md, Status): the `requestId` of
        each user message whose `turnKind` opens one. A captured document declares none; its openings are its
        request rows' (`db.openings`)."""
        return {
            e["requestId"]
            for e in self.events
            if e.get("kind") == "user" and e.get("requestId") and e.get("turnKind") in OPENS
        }

    def attached(self, request_id: str) -> list[dict]:
        """The images and files the developer sent with a turn: the rebuild's markers (`attachments`) in the
        main-thread messages request `request_id` placed, in order."""
        return [
            b
            for e in self.events
            if e.get("kind") == "user"
            and e.get("requestId") == request_id
            and not e.get("agentId")
            and not e.get("abandoned")
            for b in attachments(e)
        ]

    def asks(self, openings: set[str]) -> set[str]:
        """The openings a developer sent something in (`sent`), for a reading whose turns, spans and script must
        agree. A Claude Code background task's event is a request of its own whose message is only a reminder, and
        rows the gateway read before it knew them (AL-213) are `user` turns: left out, its events are the turn
        before's. A request that placed several messages is one turn, kept when any of them holds something; an
        opening with no main-thread message (a subagent's) is kept as it is."""
        said: dict[str, bool] = {}
        for e in self.events:
            request = e.get("requestId")
            if e.get("kind") == "user" and not e.get("agentId") and request in openings:
                said[request] = said.get(request, False) or sent(e)
        return {o for o in openings if said.get(o, True)}

    def turns(self, openings: set[str]) -> list[Turn]:
        """The main thread's turns. One opens at a developer's message: a
        user message whose request opened a turn (`openings`, the router's
        own reading). A request that placed several messages opened one
        turn, at the first, and the turn's text is all of them, as the agent
        read them. What a rewind left is not one."""
        by_id = {c.id: [c] for c in self.calls}
        for c in self.calls:  # a Codex `exec` call: the calls in its program
            if c.parent:
                by_id.setdefault(c.parent, []).append(c)
        out: list[Turn] = []
        for e in self.events:
            if e.get("agentId") or e.get("abandoned"):
                continue
            if e.get("kind") == "user" and e.get("requestId") in openings:
                # each block unwrapped on its own: a joined text would end at the first wrapper's closing sentence
                text = "\n".join(
                    t
                    for b in e.get("blocks") or []
                    if b.get("type") == "text"
                    for t in [unwrap_mid_turn(strip_reminders(b.get("text") or ""))]
                    if t
                )
                if out and out[-1].request_id == e["requestId"]:
                    out[-1].user = "\n\n".join(t for t in (out[-1].user, text) if t)
                elif all(t.request_id != e["requestId"] for t in out):
                    out.append(Turn(len(out), e["requestId"], unix(e.get("ts")), text))
            elif e.get("kind") == "assistant" and out:
                if said := text_of(e).strip():
                    out[-1].agent = said
                out[-1].calls += [
                    c for b in e.get("blocks") or [] if b.get("type") == "tool_use" for c in by_id.get(b.get("id"), [])
                ]
        return out

    def run(self, agent_id: str) -> Run:
        """A subagent's run."""
        brief, report = None, ""
        for e in self.events:
            if e.get("agentId") != agent_id or e.get("abandoned"):
                continue
            if e.get("kind") == "user" and brief is None:
                brief = strip_reminders(text_of(e))
            elif e.get("kind") == "assistant" and (said := text_of(e).strip()):
                report = said
        meta = next((s for s in self.subagents if s.get("agentId") == agent_id), {})
        spawn = next((c for c in self.calls if meta and c.id == meta.get("toolUseId")), None)
        return Run(
            agent_id,
            brief or meta.get("description") or "",
            report,
            [c for c in self.calls if c.agent == agent_id],
            spawn,
        )

    def _opening(self, agent: str | None, request_id: str) -> dict | None:
        return next(
            (
                e
                for e in self.events
                if e.get("kind") == "user" and e.get("requestId") == request_id and e.get("agentId") == agent
            ),
            None,
        )

    def span(self, agent_id: str, first_request_id: str, last_request_id: str, openings: set[str]) -> Span:
        """A candidate's calls (`tr_candidates`): the ones before it and its own.
        `openings` are the request ids that open a turn (`user` and
        `subagent` requests), which end a main-thread task's last turn."""
        if agent_id != "main":
            return self._subagent_span(agent_id)
        first = self._opening(None, first_request_id)
        last = self._opening(None, last_request_id)
        if not first or not last:
            raise SpanError(
                f"the task's first or last request is not in the session ({first_request_id}, {last_request_id})"
            )
        start, after = unix(first.get("ts")), unix(last.get("ts"))
        nxt = next(
            (
                unix(e.get("ts"))
                for e in self.events
                if e.get("kind") == "user"
                and not e.get("agentId")
                and e.get("requestId") in openings
                and e.get("requestId") != last_request_id
                and (unix(e.get("ts")) or 0) > (after or 0)
            ),
            None,
        )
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
        # Codex encrypts `spawn_agent`'s message (a Fernet token) and hands the
        # child its task as encrypted content: what it was asked is nowhere.
        message = spawn.input.get("message") if isinstance(spawn.input, dict) else None
        if isinstance(message, str) and message.startswith(_ENCRYPTED):
            raise SpanError(f"subagent {agent_id}'s task was sent encrypted, so nothing says what it was asked")
        before = [c for c in self.calls if c.ts is not None and c.ts < spawn.ts and c.agent != agent_id]
        task = [c for c in self.calls if c.agent == agent_id]
        isolated = isinstance(spawn.input, dict) and spawn.input.get("isolation") == "worktree"
        return Span(spawn.ts, before, task, spawn=spawn, isolated=isolated)
