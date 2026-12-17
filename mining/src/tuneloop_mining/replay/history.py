"""The session before a task as a plain-text transcript (docs/internal/task-replay.md
§5.2): what a candidate gets atop the task's first message, in every harness.
Enterprise's `eval/taskreplay/replay/history.py`, its text half ported; there
is no native history here, since a task's history is a slice of the session
document, not a harness's own transcript file.

It reads the document `freeze.history_slice` keeps: the main thread from its
last compaction on, the user's messages, the agent's replies and each tool
call as it was made with the result the agent read. Thinking, subagents' own
steps and harness housekeeping are left out. Past the model's budget the
oldest results are cut first.
"""

from __future__ import annotations

import json
import re

from ..session import attachments, strip_reminders, unwrap_mid_turn

# A user message the harness wrote, not the developer (enterprise's `mine/transcript._SYNTHETIC`). Each marker
# opens the message: a text-history replay's first message quotes the whole earlier session, slash commands and
# rejected calls included, and is still the message the cell sent. "Tool loaded." is Claude Code's whole text
# beside a ToolSearch result; "[Image: original WxH, displayed at WxH. …]" its note beside a Read of an image.
# A <task-notification> is a background task's event as Claude Code's transcript, so an imported session, records
# it; the wire carries the same event as a reminder (crates/core/src/turn.rs, `BackgroundEvent`).
_SYNTHETIC = re.compile(
    r"^Caveat: The messages below|^Base directory for this skill:|^\[Request interrupted"
    r"|^</?(local-)?command-[a-z]+>|^The user doesn't want to proceed with this tool use|^Tool loaded\.$"
    r"|^\[Image: original \d+x\d+, displayed at \d+x\d+\.|^<task-notification>",
    re.I,
)


def _texts(e: dict) -> list[str]:
    """A user message's text blocks, each without reminders, empty ones left out (its `text`, when it has none)."""
    raw = [b.get("text") or "" for b in e.get("blocks") or [] if isinstance(b, dict) and b.get("type") == "text"]
    return [t for t in (strip_reminders(x) for x in raw or [e.get("text") or ""]) if t]


def is_real_user_event(e: dict) -> bool:
    """A message the developer wrote, on the main thread: one of its text blocks is theirs, or it carried an image
    or a file. Each block is judged on its own, since Claude Code sends its own blocks (a command's echo, a caveat)
    in one message with what was typed."""
    if e.get("kind") != "user" or e.get("isSidechain") or e.get("agentId") or e.get("isMeta"):
        return False
    return bool(attachments(e)) or any(not _SYNTHETIC.search(t) for t in _texts(e))


def _calls_by_block(session: dict) -> dict[str, list[dict]]:
    """tool_use block id -> the normalized calls it produced (several for a Codex
    `exec` envelope, which carries the block id as `parentId`)."""
    out: dict[str, list[dict]] = {}
    for tc in session.get("toolCalls") or []:
        for i in dict.fromkeys(x for x in (tc.get("id"), tc.get("parentId")) if x):
            out.setdefault(i, []).append(tc)
    return out


def _result_text(tc: dict) -> str:
    raw = (tc.get("result") or {}).get("raw")
    if isinstance(raw, str):
        return raw.replace("\x00", "")
    if isinstance(raw, dict):
        parts = [raw.get(k) for k in ("stdout", "stderr", "output", "content", "text")]
        if any(isinstance(p, str) for p in parts):
            return "\n".join(p for p in parts if isinstance(p, str)).replace("\x00", "")
    if isinstance(raw, list):
        return "\n".join(b.get("text", "") for b in raw if isinstance(b, dict)).replace("\x00", "")
    return json.dumps(raw) if raw is not None else ""


TEXT_PREAMBLE = (
    "This continues an earlier session between you and the user. The conversation so far is below as a "
    "transcript: the user's messages, your replies, and each tool call you made, exactly as you made it, "
    "with its result. Long results may be cut where marked. The files and repositories are as they were "
    "when the conversation ended. The user's next message follows the transcript; carry on from there."
)

CHARS_PER_TOKEN = 3  # a text history's budget, in characters per token of the model's window (low: code and JSON)
_CUT = "\n[… {n:,} characters cut …]\n"
_COMMAND = re.compile(r"<command-name>(.*?)</command-name>", re.S)
_ARGS = re.compile(r"<command-args>([\s\S]*?)</command-args>")
_REMINDER = re.compile(r"<system-reminder>[\s\S]*?</system-reminder>", re.I)
_TAG = re.compile(r"</?(bash-input|bash-stdout|bash-stderr|local-command-stdout|local-command-stderr)>")


def _clip(text: str, keep: int | None) -> str:
    """`text` with its middle cut down to `keep` characters (its start and end stay: an error is often last)."""
    if keep is None or len(text) <= keep + 200:
        return text
    if keep == 0:
        return f"[{len(text):,} characters left out]"
    return text[: keep // 2] + _CUT.format(n=len(text) - keep) + text[-(keep // 2) :]


def _output(text: str | None) -> str:
    """Tool output without the harness's reminders, its indentation kept (Read's line numbers)."""
    return _REMINDER.sub("", (text or "").replace("\x00", "")).strip("\n").rstrip()


def _content_text(content) -> str:
    """A tool_result block's content as the model read it: text kept, images and loaded tools named."""
    if isinstance(content, str):
        return _output(content)
    out = []
    for x in content or []:
        if not isinstance(x, dict):
            continue
        if x.get("type") == "text":
            out.append(_output(x.get("text")))
        elif x.get("type") == "image":
            out.append("[an image: not in this transcript]")
        elif x.get("type") == "tool_reference":
            out.append(f"[tool loaded: {x.get('tool_name') or x.get('name') or ''}]")
    return "\n".join(t for t in out if t)


def _user_items(e: dict, turn: int, real: bool) -> list[dict]:
    """A user message as items, block by block in order: a note for each harness block worth one, and, when the
    message is the developer's (`real`), what they wrote. Their consecutive blocks are one [user] item."""
    out: list[dict] = []
    for text in _texts(e):
        if _SYNTHETIC.search(text):
            if text.startswith("[Request interrupted"):
                out.append({"kind": "note", "head": "the user interrupted you", "text": "", "turn": turn})
            elif m := _COMMAND.search(text):
                args = _ARGS.search(text)
                ran = f"the user ran {m.group(1).strip()} {args.group(1).strip() if args else ''}".strip()
                out.append({"kind": "note", "head": ran, "text": "", "turn": turn})
            elif "<local-command-stdout>" in text:
                if said := _TAG.sub("", text).strip():
                    out.append({"kind": "note", "head": "its output", "text": said, "turn": turn, "clip": True})
            elif e.get("isMeta") and text.startswith("Base directory for this skill:"):
                out.append({"kind": "note", "head": "skill instructions loaded", "text": text, "turn": turn})
            elif text.startswith("<task-notification>"):
                out.append({"kind": "note", "head": "notification", "text": text, "turn": turn, "clip": True})
            continue
        if not real:
            continue
        text = unwrap_mid_turn(text)  # what was typed mid-turn, without Claude Code's sentences
        if text.startswith("This session is being continued from a previous conversation"):
            out.append({"kind": "note", "head": "summary of the earlier conversation", "text": text, "turn": turn})
        elif text.startswith(("<bash-input>", "<bash-stdout>", "<bash-stderr>")):
            head = "the user ran in the shell" if text.startswith("<bash-input>") else "shell output"
            out.append(
                {
                    "kind": "note",
                    "head": head,
                    "text": _TAG.sub("", text).strip(),
                    "turn": turn,
                    "clip": head != "the user ran in the shell",
                }
            )
        elif out and out[-1]["kind"] == "user":
            out[-1]["text"] += "\n" + text
        else:
            out.append({"kind": "user", "text": text, "turn": turn})
    images = sum(1 for b in e.get("blocks") or [] if isinstance(b, dict) and b.get("type") == "image")
    asked = next((i for i in reversed(out) if i["kind"] == "user"), None)
    if images and real:
        said = f"[{images} image{'s' if images > 1 else ''} attached: not in this transcript]"
        if asked:
            asked["text"] += f"\n{said}"
        else:  # a message of nothing but images
            out.append({"kind": "user", "text": said, "turn": turn})
    return out


def _items(prefix: dict) -> list[dict]:
    """The main conversation before the task, from its last compaction on (what a resumed agent has in
    context), as items: {kind: user|note|you|call, text, … , turn}. Thinking, subagents' own steps
    (their reports are their calls' results) and harness housekeeping are left out."""
    events = [e for e in prefix.get("events") or [] if not e.get("isSidechain")]
    last = max((i for i, e in enumerate(events) if e.get("subtype") == "compact_boundary"), default=-1)
    results = {
        b.get("toolUseId"): b
        for e in events
        for b in e.get("blocks") or []
        if isinstance(b, dict) and b.get("type") == "tool_result"
    }
    calls = _calls_by_block(prefix)
    items, turn = [], 0
    for e in events[last + 1 :]:
        kind = e.get("kind")
        if kind == "user":
            real = is_real_user_event(e)
            if real:
                turn += 1
            items += _user_items(e, turn, real)
            continue
        if kind != "assistant":
            continue
        for b in e.get("blocks") or []:
            if not isinstance(b, dict):
                continue
            if b.get("type") == "text" and (b.get("text") or "").strip():
                items.append({"kind": "you", "text": b["text"].strip(), "turn": turn})
            elif b.get("type") == "tool_use":
                inp = b.get("input")
                found = results.get(b.get("id"))
                if found is not None:
                    result, error = _content_text(found.get("content")), str(found.get("isError")).lower() == "true"
                else:  # a harness whose results live only on the normalized calls (Codex `exec` envelopes and the like)
                    done = calls.get(b.get("id")) or []
                    result = "\n".join(_output(_result_text(c)) for c in done)
                    error = any((c.get("result") or {}).get("isError") for c in done)
                items.append(
                    {
                        "kind": "call",
                        "name": b.get("name") or "",
                        "input": inp if isinstance(inp, str) else json.dumps(inp, ensure_ascii=False),
                        "result": result,
                        "error": error,
                        "turn": turn,
                    }
                )
    return items


def _render(item: dict) -> str:
    if item["kind"] == "user":
        return f"[user]\n{item['text']}"
    if item["kind"] == "you":
        return f"[you]\n{item['text']}"
    if item["kind"] == "note":
        body = _clip(item["text"], item.get("keep")) if item["text"] else ""
        return f"[{item['head']}]" + (f"\n{body}" if body else "")
    head = f"[you called {item['name']}]\n{_clip(item['input'], item.get('input_keep'))}"
    if item.get("keep") == 0:
        return head + "\n[result left out for length]"
    return (
        head
        + f"\n[result{' (error)' if item['error'] else ''}]\n{_clip(item['result'], item.get('keep')) or '(empty)'}"
    )


def text_history(prefix: dict, budget: int) -> tuple[str, dict]:
    """The conversation before the task as a plain-text transcript of at most about `budget` characters,
    and what was cut. Everything stays whole while it fits; past that, the oldest tool results are cut
    first (to 6,000 characters, then 2,000, then 500, then left out), then the oldest long tool inputs,
    then the oldest items. The last turn before the task is cut only when nothing older makes room: the
    task's first message usually answers it."""
    items = _items(prefix)
    sizes = [len(_render(i)) + 2 for i in items]
    total = sum(sizes)
    last_turn = max((i["turn"] for i in items), default=0)
    older = [n for n, i in enumerate(items) if i["turn"] < last_turn]
    stats = {
        "budget": budget,
        "items": len(items),
        "whole_chars": total,
        "results_cut": 0,
        "results_left_out": 0,
        "inputs_cut": 0,
        "items_left_out": 0,
    }

    def set_(n: int, key: str, value: int) -> None:
        nonlocal total
        items[n][key] = value
        new = len(_render(items[n])) + 2
        total += new - sizes[n]
        sizes[n] = new

    clippable = lambda ns: [n for n in ns if items[n]["kind"] == "call" or items[n].get("clip")]
    latest = [n for n in range(len(items)) if items[n]["turn"] == last_turn]
    # the older turns first; the last turn's results only when the older ones cannot make room
    for ns, steps in ((clippable(older), (6000, 2000, 500, 0)), (clippable(latest), (6000, 2000))):
        for keep in steps:
            for n in ns:
                if total <= budget:
                    break
                text = items[n]["result" if items[n]["kind"] == "call" else "text"]
                if len(text) > keep + 200 and (items[n].get("keep") is None or items[n]["keep"] > keep):
                    set_(n, "keep", keep)
    for n in [n for n in older if items[n]["kind"] == "call"]:
        if total <= budget:
            break
        if len(items[n]["input"]) > 1200:
            set_(n, "input_keep", 1000)
    dropped = 0
    while total > budget and dropped < len(older):
        total -= sizes[older[dropped]]
        dropped += 1
    gone = set(older[:dropped])
    keep_items = [i for n, i in enumerate(items) if n not in gone]
    stats.update(
        results_cut=sum(1 for i in items if i["kind"] == "call" and i.get("keep")),
        results_left_out=sum(1 for i in items if i["kind"] == "call" and i.get("keep") == 0),
        inputs_cut=sum(1 for i in items if i.get("input_keep")),
        items_left_out=dropped,
    )
    body = "\n\n".join(_render(i) for i in keep_items)
    if dropped:
        body = f"[the earliest {dropped:,} items of the conversation are left out for length]\n\n" + body
    stats["chars"] = len(body)
    return body, stats


def text_first_message(history_text: str, message: str) -> str:
    """The first message a text-history replay sends: the transcript, then the task's own first message."""
    return f"{TEXT_PREAMBLE}\n\n<transcript>\n{history_text}\n</transcript>\n\nThe user's next message:\n\n{message}"
