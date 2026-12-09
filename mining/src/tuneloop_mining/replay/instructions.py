"""The instruction files Claude Code loaded when the session started (AL-269): its user's CLAUDE.md and rules,
its auto-memory index (MEMORY.md), a CLAUDE.local.md, a CLAUDE.md above the checkout. Claude Code reads each
itself, not through a tool, and shows them in the first request's instructions block. That block is the only copy
mining has: the developer's home folder never reaches the gateway. Study prep keeps each file from it
(`study.prep.instructions`); a run lays each in where the sandbox lacks it (`stand_ins.make`), and the run's Claude
Code keeps its memory in the session's memory folder (`autoMemoryDirectory`). So the index it loads, and the
memory files the recordings read, are where the session had them.

The block, as Claude Code 2.1.288 to 2.1.325 write it, in a message of its own or atop the first one:

    <system-reminder>
    Codebase and user instructions are shown below. Be sure to adhere to these instructions. ...

    Contents of <path> (<what the file is>):

    <its text, trimmed>

    Contents of <path> (<what the file is>):
    ...
    </system-reminder>

Claude Code loads only the first 200 lines (25,000 bytes) of MEMORY.md and drops the rest without a note, so the
index shown is what a laid-in MEMORY.md loads again. An organization's managed file is not the user's, nor is one
from the machine's managed folder (quoted, as unverified); neither is kept, nor a kind this list doesn't name.
"""

from __future__ import annotations

import os
import re

from . import harness
from . import task as task_mod

HEADER = "Codebase and user instructions are shown below."
END = "</system-reminder>"
KINDS = {  # what Claude Code says a file is → its own name for the kind
    "project instructions, checked into the codebase": "project",
    "user's private project instructions, not checked in": "local",
    "user's auto-memory, persists across conversations": "memory",
    "user's private global instructions for all projects": "user",
}
# a file's header: at the block's start, or after the blank line that ends the file before
_FILE = re.compile(r"(?:^|\n\n)Contents of (/.+?) \(([^()\n]*)\):\n\n")
_USER_RULES = re.compile(r"<user_rules>(.*?)</user_rules>", re.S)
_AGY_RULE = re.compile(r"<RULE\[([^\]]+)\]>\s*\n?(.*?)\s*</RULE\[\1\]>", re.S)


def _gemini_system_texts(body) -> list[str]:
    if not isinstance(body, dict):
        return []
    sys_inst = body.get("systemInstruction") or body.get("system_instruction")
    if not isinstance(sys_inst, dict):
        return []
    parts = sys_inst.get("parts")
    return (
        [p["text"] for p in parts if isinstance(p, dict) and isinstance(p.get("text"), str)]
        if isinstance(parts, list)
        else []
    )


def _texts(body) -> list[str]:
    """The text of each part of each message, in order (a message's content is one string, or a list of parts)."""
    messages = body.get("messages") if isinstance(body, dict) else None
    out = []
    for m in messages if isinstance(messages, list) else []:
        content = m.get("content") if isinstance(m, dict) else None
        parts = [content] if isinstance(content, str) else content if isinstance(content, list) else []
        for p in parts:
            text = p if isinstance(p, str) else p.get("text") if isinstance(p, dict) else None
            if isinstance(text, str):
                out.append(text)
    return out


def of(body) -> list[dict]:
    """[{path, kind, text}]: each file the first request's instructions block shows (a Messages request body, as
    captured), its text as the file (Claude Code's trim took its last newline). Each runs to the next file's header
    or the block's end; a file of a kind not named in `KINDS` is left out."""
    for text in _texts(body):
        at = text.find(HEADER)
        if at < 0:
            continue
        start = text.find("\n\n", at)
        end = text.find(END, at)
        shown = text[start + 2 : end if end >= 0 else len(text)].rstrip("\n") if start >= 0 else ""
        heads = list(_FILE.finditer(shown))
        out, seen = [], set()
        for n, m in enumerate(heads):
            path, kind = m.group(1), KINDS.get(m.group(2))
            body_end = heads[n + 1].start() if n + 1 < len(heads) else len(shown)
            if kind and path not in seen and (content := shown[m.end() : body_end]):
                seen.add(path)
                out.append({"path": path, "kind": kind, "text": content + "\n"})
        return out
    for text in _gemini_system_texts(body):
        if not (block := _USER_RULES.search(text)):
            continue
        out, seen = [], set()
        for m in _AGY_RULE.finditer(block.group(1)):
            safe = re.sub(r"[^A-Za-z0-9_.-]", "_", m.group(1).strip()) or "rule"
            path = (
                f"{harness.GEMINI_CONFIG}/GEMINI.md"
                if safe == "user_global"
                else f"{harness.GEMINI_CONFIG}/config/rules/{safe}.md"
            )
            content = m.group(2).strip()
            if path not in seen and content:
                seen.add(path)
                out.append({"path": path, "kind": "antigravity_user", "text": content + "\n"})
        if out:
            return out
    return []


def _always_on_rule(text: str) -> str:
    return text if text.lstrip().startswith("---\n") else f"---\ntrigger: always_on\n---\n\n{text}"


def placed(task: task_mod.ReplayTask, read, home: str | None) -> dict[str, str]:
    """{path: text}: where a run lays each kept file. The run's Claude Code reads its user's files from its own
    config folder (`harness.CLAUDE_CONFIG`), so one from the developer's `~/.claude` goes to the same place in that;
    one from a folder of another name (the session's own `CLAUDE_CONFIG_DIR`) can't be placed. Every other file
    goes where the session had it: the memory index, in the folder the run keeps memory in (`memory`)."""
    own = f"{home}/.claude/" if home else None
    out: dict[str, str] = {}
    for f in task.sandbox.get("instructions") or []:
        path = f.get("path") or ""
        if f.get("kind") == "user":
            if not own or not path.startswith(own):
                continue
            path = f"{harness.CLAUDE_CONFIG}/{path[len(own) :]}"
        elif f.get("kind") == "antigravity_user":
            gemini = f"{home}/.gemini" if home else harness.GEMINI_CONFIG
            base = os.path.basename(path) or "rule.md"
            is_global = base in ("GEMINI.md", "user_global.md")
            path = f"{gemini}/GEMINI.md" if is_global else f"{gemini}/config/rules/{base}"
        data = read(f["blob"]) if f.get("blob") else None
        if path and path not in out and data is not None:
            text = data.decode("utf-8", "replace") if isinstance(data, bytes) else data
            if f.get("kind") == "antigravity_user" and os.path.basename(path) != "GEMINI.md":
                text = _always_on_rule(text)
            out[path] = text
    return out


def memory(task: task_mod.ReplayTask) -> str | None:
    """The folder the session's auto-memory index was in, for the run's Claude Code to keep its memory in; none
    when the session's Claude Code showed none (a task prepped before AL-269, or no MEMORY.md yet)."""
    for f in task.sandbox.get("instructions") or []:
        if f.get("kind") == "memory" and f.get("path"):
            return os.path.dirname(f["path"])
    return None
