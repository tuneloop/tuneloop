"""What a study run's live call list shows of a model call (AL-297; docs/internal/studies.md, "A run's progress").

The relay (`relay.py`) feeds a `Tap` the gateway's reply as it passes it back to the harness, each part after it has
gone on, and the tap keeps what the reply asked for: the tools it called, each by the input that names its target
(`short_input`), the first line of its text, and its output tokens. The reply is in the harness's own wire, whichever
upstream served it: Messages (Claude Code, pi, OpenCode) or Responses (Codex), streamed, or sent whole as JSON
(Claude Code's retry without streaming).

It never raises: what it can't read it leaves out, and the call goes on as it would have. It holds no more of a reply
than one line of the stream (`LINE_CAP`), and of a tool's input no more than `INPUT_CAP`."""

from __future__ import annotations

import json
import re

LINE_CAP = 4 * 1024 * 1024  # a Responses stream's last event restates the whole request: the instructions too
JSON_CAP = 4 * 1024 * 1024
INPUT_CAP = 64 * 1024  # a `Write` of a large file: read from its start (`_prefix_input`)
TEXT_CAP = 2000  # of a text block, read for its first line
CLIP = 200

# The stream events read. Every other one is passed over by its `event:` line, unparsed: Responses restates the
# request in `response.created` and `response.in_progress`, and both wires send a delta per token besides.
EVENTS = {
    "content_block_start",
    "content_block_delta",
    "content_block_stop",
    "message_delta",
    "error",
    "response.output_item.done",
    "response.completed",
    "response.incomplete",
    "response.failed",
}

# A tool input's fields that name what it works on, in the order they're looked for: a file, a command, a search's
# pattern (over where it looked), a page, then where, and what a subagent was asked. `input` is `apply_patch`'s
# when it is a function call.
KEYS = (
    "file_path",
    "filePath",
    "notebook_path",
    "Path",
    "AbsolutePath",
    "TargetFile",
    "command",
    "cmd",
    "CommandLine",
    "pattern",
    "query",
    "Query",
    "url",
    "Url",
    "path",
    "SearchPath",
    "SearchDirectory",
    "DirectoryPath",
    "File",
    "description",
    "Role",
    "Description",
    "toolSummary",
    "input",
)
_PATCHED = re.compile(r"^\*\*\* (?:Add|Update|Delete) File: (.+)$", re.M)


def short_input(given) -> str | None:
    """What a tool was given, in a line: the first of `KEYS` it has, the first line of a text input, or the files a
    patch touches. None when it has none of these (a to-do list)."""
    if isinstance(given, str):
        if given.lstrip().startswith("*** Begin Patch"):
            files = _PATCHED.findall(given)
            if files:
                return _clip(", ".join(f.strip() for f in files))
        line = _first_line(given)
        return _clip(line) if line else None
    if isinstance(given, dict):
        for key in KEYS:
            value = given.get(key)
            if isinstance(value, list) and value and all(isinstance(v, str) for v in value):
                # Codex's shell: `["bash", "-lc", "<the command>"]`
                value = value[-1] if len(value) >= 3 and value[1] in ("-c", "-lc") else " ".join(value)
            if isinstance(value, str) and value.strip():
                return short_input(value)
    return None


def _first_line(text: str) -> str | None:
    return next((line.strip() for line in text.splitlines() if line.strip()), None)


def _clip(text: str) -> str:
    return text if len(text) <= CLIP else text[: CLIP - 1] + "…"


def _prefix_input(raw: str) -> str | None:
    """A tool input cut off at `INPUT_CAP`: the first of `KEYS` it gave as text before the cut."""
    for key in KEYS:
        m = re.search('"' + re.escape(key) + r'"\s*:\s*"((?:[^"\\]|\\.)*)"', raw)
        if m:
            try:
                return short_input(json.loads(f'"{m.group(1)}"'))
            except ValueError:
                continue
    return None


def _parsed_input(raw: str) -> str | None:
    try:
        return short_input(json.loads(raw))
    except ValueError:
        return _prefix_input(raw)


class Tap:
    """One reply, read as it passes. `feed` each part; `reply` once it has ended."""

    def __init__(self, content_type: str | None):
        kind = (content_type or "").split(";")[0].strip().lower()
        self._mode = "sse" if kind == "text/event-stream" else "json" if kind == "application/json" else None
        self._rest, self._skip, self._event = bytearray(), False, None  # a line not yet ended
        self._body = bytearray()
        self._blocks: dict = {}  # a Messages block being streamed, by index: a tool's name and input, or text
        self._gemini_text: list[str] = []
        self._gemini_text_size = 0
        self.tools: list[dict] = []
        self.text: str | None = None
        self.output_tokens: int | None = None
        self.error: str | None = None

    def feed(self, data: bytes) -> None:
        try:
            if self._mode == "sse":
                self._sse(data)
            elif self._mode == "json":
                self._body += data
                if len(self._body) > JSON_CAP:
                    self._mode, self._body = None, bytearray()
        except Exception:  # never the call's: what is kept so far stays
            self._mode = None

    def reply(self) -> dict:
        if self._mode == "json":
            self._mode = None
            try:
                self._whole(json.loads(bytes(self._body)))
            except Exception:
                pass
        if self._gemini_text and self.text is None:
            self._said("".join(self._gemini_text))
        return {"tools": list(self.tools), "text": self.text, "output_tokens": self.output_tokens, "error": self.error}

    # -- a stream ---------------------------------------------------------------------

    def _sse(self, data: bytes) -> None:
        start = 0
        while (end := data.find(b"\n", start)) >= 0:
            if self._skip:  # the end of a line passed over
                self._skip = False
            else:
                line = bytes(self._rest) + data[start:end] if self._rest else data[start:end]
                self._line(line.rstrip(b"\r"))
            self._rest.clear()
            start = end + 1
        if self._skip:
            return  # still inside it
        self._rest += data[start:]
        if len(self._rest) > LINE_CAP or (
            self._event is not None and self._event not in EVENTS and self._rest.startswith(b"data:")
        ):
            self._rest.clear()
            self._skip = True

    def _line(self, line: bytes) -> None:
        if not line:
            self._event = None
        elif line.startswith(b"event:"):
            self._event = line[6:].strip().decode("utf-8", "replace")
        elif line.startswith(b"data:") and (self._event is None or self._event in EVENTS):
            try:
                event = json.loads(line[5:])
            except ValueError:
                return
            if isinstance(event, dict):
                try:
                    self._on(event)
                except (AttributeError, KeyError, TypeError, ValueError):
                    pass

    def _on(self, event: dict) -> None:
        kind, index = event.get("type"), event.get("index")
        if kind == "content_block_start":
            block = event.get("content_block") or {}
            if str(block.get("type", "")).endswith("tool_use"):
                self._blocks[index] = {"name": block.get("name"), "given": block.get("input"), "json": [], "size": 0}
            elif block.get("type") == "text":
                self._blocks[index] = {"text": [block.get("text") or ""], "size": len(block.get("text") or "")}
        elif kind == "content_block_delta":
            block, d = self._blocks.get(index), event.get("delta") or {}
            if block is None:
                return
            piece = d.get("partial_json") if "json" in block else d.get("text") if "text" in block else None
            cap = INPUT_CAP if "json" in block else TEXT_CAP
            if isinstance(piece, str) and block["size"] < cap:
                block["json" if "json" in block else "text"].append(piece)
                block["size"] += len(piece)
        elif kind == "content_block_stop":
            block = self._blocks.pop(index, None)
            if block and "json" in block:
                raw = "".join(block["json"])
                self._tool(block["name"], _parsed_input(raw) if raw else short_input(block["given"]))
            elif block:
                self._said("".join(block["text"]))
        elif kind == "message_delta":
            self._usage(event.get("usage"))
        elif kind == "error":
            e = event.get("error")
            self.error = (e.get("message") or e.get("type")) if isinstance(e, dict) else event.get("message") or "error"
        elif kind == "response.output_item.done":
            self._item(event.get("item") or {})
        elif kind in ("response.completed", "response.incomplete", "response.failed"):
            response = event.get("response") or {}
            self._usage(response.get("usage"))
            if kind == "response.failed":
                self.error = (response.get("error") or {}).get("message") or "the response failed"
        elif "candidates" in event or "usageMetadata" in event or isinstance(event.get("error"), dict):
            self._gemini(event, streaming=True)

    # -- what either wire says ----------------------------------------------------------

    def _whole(self, body: dict) -> None:
        """A reply sent whole: a Messages message, a Responses response, or a Gemini generateContent body."""
        for block in body.get("content") or []:
            if str(block.get("type", "")).endswith("tool_use"):
                self._tool(block.get("name"), short_input(block.get("input")))
            elif block.get("type") == "text":
                self._said(block.get("text") or "")
        for item in body.get("output") or []:
            self._item(item)
        self._usage(body.get("usage"))
        if "candidates" in body or "usageMetadata" in body or isinstance(body.get("error"), dict):
            self._gemini(body, streaming=False)

    def _gemini(self, body: dict, *, streaming: bool) -> None:
        if isinstance(err := body.get("error"), dict):
            self.error = err.get("message") or err.get("status") or "error"
        candidates = body.get("candidates")
        first = candidates[0] if isinstance(candidates, list) and candidates and isinstance(candidates[0], dict) else {}
        content = first.get("content") if isinstance(first.get("content"), dict) else {}
        for part in content.get("parts") or []:
            if not isinstance(part, dict):
                continue
            if isinstance(fc := part.get("functionCall"), dict):
                self._tool(fc.get("name"), short_input(fc.get("args")))
            elif isinstance(text := part.get("text"), str) and not part.get("thought"):
                if streaming:
                    if self._gemini_text_size < TEXT_CAP:
                        self._gemini_text.append(text)
                        self._gemini_text_size += len(text)
                else:
                    self._said(text)
        if isinstance(meta := body.get("usageMetadata"), dict):
            cand = meta.get("candidatesTokenCount")
            thought = meta.get("thoughtsTokenCount")
            if isinstance(cand, int) or isinstance(thought, int):
                self.output_tokens = (cand if isinstance(cand, int) else 0) + (
                    thought if isinstance(thought, int) else 0
                )

    def _item(self, item: dict) -> None:
        """One of a Responses reply's output items: a message, or a call of a function or a custom tool."""
        kind = item.get("type")
        if kind == "message":
            for part in item.get("content") or []:
                if part.get("type") == "output_text":
                    self._said(part.get("text") or "")
        elif kind == "reasoning":
            return
        elif kind == "function_call":
            raw = item.get("arguments")
            self._tool(item.get("name"), _parsed_input(raw) if isinstance(raw, str) and raw else None)
        elif item.get("name"):  # `custom_tool_call` (apply_patch), or another named call
            self._tool(item.get("name"), short_input(item.get("input")))

    def _tool(self, name, given: str | None) -> None:
        if isinstance(name, str):
            self.tools.append({"name": name, "input": given})

    def _said(self, text: str) -> None:
        if self.text is None:
            line = _first_line(text)
            self.text = _clip(line) if line else None

    def _usage(self, usage) -> None:
        if isinstance(usage, dict) and isinstance(usage.get("output_tokens"), int):
            self.output_tokens = usage["output_tokens"]
