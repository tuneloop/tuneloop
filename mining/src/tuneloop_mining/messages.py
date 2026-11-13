"""A Messages stream read back into its reply: what the mining model
(`llm.py`) and a replay cell's environment agent, in its sidecar, both read.
Standard library only, since the sidecar has nothing else.
"""

from __future__ import annotations

import json
from dataclasses import dataclass


class ModelError(Exception):
    """The model gave no answer: it declined, the gateway refused, or it never called the tool."""


class Declined(ModelError):
    """The model refused the request. Asking again about less of it may not be. `reply`: what it had written when
    it stopped; Bedrock closes a tool call it cuts short, so its input says what the model was deciding."""

    def __init__(self, message: str, reply: Reply | None = None):
        super().__init__(message)
        self.reply = reply


class StreamError(ModelError):
    """A 200 whose stream ended in an error event; `kind` is the error's `type` (`overloaded_error`, `api_error`)."""

    def __init__(self, kind: str | None, message: str | None):
        super().__init__(f"the stream ended in an error: {message}")
        self.kind = kind


@dataclass
class Usage:
    input: int = 0
    output: int = 0
    cache_read: int = 0
    cache_write: int = 0

    def add(self, other: Usage) -> Usage:
        return Usage(
            self.input + other.input,
            self.output + other.output,
            self.cache_read + other.cache_read,
            self.cache_write + other.cache_write,
        )


@dataclass
class Reply:
    """One streamed reply, put back together."""

    blocks: list[dict]
    stop_reason: str | None
    usage: Usage


def read_stream(lines) -> Reply:
    """A Messages stream (`event:`/`data:` lines) into the reply it carries."""
    blocks: dict[int, dict] = {}
    partial: dict[int, list[str]] = {}
    usage, stop = Usage(), None
    for line in lines:
        if not line or not line.startswith("data:"):
            continue
        event = json.loads(line[5:])
        kind = event.get("type")
        if kind == "message_start":
            u = event["message"].get("usage") or {}
            usage = Usage(
                u.get("input_tokens") or 0,
                u.get("output_tokens") or 0,
                u.get("cache_read_input_tokens") or 0,
                u.get("cache_creation_input_tokens") or 0,
            )
        elif kind == "content_block_start":
            blocks[event["index"]] = dict(event["content_block"])
        elif kind == "content_block_delta":
            b, d = blocks[event["index"]], event["delta"]
            if d["type"] == "input_json_delta":
                partial.setdefault(event["index"], []).append(d["partial_json"])
            elif d["type"] == "text_delta":
                b["text"] = b.get("text", "") + d["text"]
            elif d["type"] == "thinking_delta":
                b["thinking"] = b.get("thinking", "") + d["thinking"]
            elif d["type"] == "signature_delta":
                b["signature"] = d["signature"]
        elif kind == "content_block_stop":
            if event["index"] in partial:
                blocks[event["index"]]["partial_json"] = "".join(partial.pop(event["index"]))
        elif kind == "message_delta":
            stop = event["delta"].get("stop_reason") or stop
            # The final count, as Anthropic reports it; a translated stream may restate the input too.
            u = event.get("usage") or {}
            usage = Usage(
                u.get("input_tokens") or usage.input,
                u.get("output_tokens") or usage.output,
                u.get("cache_read_input_tokens") or usage.cache_read,
                u.get("cache_creation_input_tokens") or usage.cache_write,
            )
        elif kind == "error":
            raise StreamError(event["error"].get("type"), event["error"].get("message"))
    # A tool call's input is read once the reply says why it stopped: one cut
    # off at the token limit stops part way through its JSON.
    for b in blocks.values():
        raw = b.pop("partial_json", None)
        if raw is None:
            continue
        if stop == "max_tokens":
            b["cut"] = True
            continue
        try:
            b["input"] = json.loads(raw) if raw else {}
        except ValueError:
            raise ModelError(f"a tool call's input is not JSON: {raw[:200]}") from None
    return Reply([blocks[i] for i in sorted(blocks)], stop, usage)
