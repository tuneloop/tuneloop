"""The organization's mining model, asked through the gateway
(docs/internal/session-analytics.md, E7). Enterprise's `mine/llm.py`, ported.

The model is the one the organization's admin picked on the Session Replay tab
(`org_sandbox.mining_model`, a gateway id), one model for every step: a
reference or verdict from another model beside its neighbours would be an
inconsistency. It is asked on the gateway's Messages endpoint with the key the
control plane minted for that admin ("Mining"), so the gateway resolves the
model, holds the provider's credential, translates to whatever wire the model
speaks, and prices and records each call like any other. Every call says it
isn't developer work, `x-tuneloop-synthetic: mining`
(docs/internal/synthetic-traffic.md), so the sessions the gateway rebuilds from mining's
calls are never studied.

One shape of call, `structured`: a system prompt, context blocks (what other
calls repeat, such as a session's rendering, cached), the per-call prompt, and
the answer as a tool call whose input is the result. The context is one user
message, or several when a call resends an earlier one's as they went. A tool
rather than `output_config.format`, because a tool reaches every model the
gateway translates to. The tool is offered with `tool_choice` auto, since Opus thinks
and refuses a forced tool, and a reply without it is asked again once.

Requests stream, so a long reference is not cut off by a non-streaming limit,
and the stream is read here (`requests`, which the service already uses): the
one call mining makes needs no SDK.
"""

from __future__ import annotations

import json
import random
import re
import time
from dataclasses import dataclass

import requests

from .messages import Declined, ModelError, Reply, StreamError, Usage
from .messages import read_stream as _read

RETRIED = {408, 409, 429, 500, 502, 503, 504, 529}  # worth asking again: busy, or a hiccup on the way
# The same inside a 200's stream: Anthropic's 529 and 500 as error events, which Bedrock sends when it gives out part
# way (AL-247: "the stream ended in an error: Overloaded").
RETRIED_STREAM = {"overloaded_error", "api_error"}
BACKOFF_CAP_S = 60.0
# How each provider words its refusal of a prompt past the model's window; none gives it a kind of its own on
# every wire. In turn: Anthropic, Bedrock, OpenAI, Gemini, and the chat-completions hosts.
_TOO_LONG = re.compile(
    r"prompt is too long|input is too long|exceeds the context window|input token count.*exceeds the maximum"
    r"|maximum context length|context_length_exceeded",
    re.I,
)


@dataclass
class Answer:
    data: dict
    usage: Usage  # every turn's, added up
    prompt_tokens: int = 0  # what the first turn's prompt, as the caller gave it, was counted at (0: not said)


class Unavailable(ModelError):
    """The gateway or its model was busy, or out of reach, each time it was asked: unlike a refusal or a decline,
    asking again later may get an answer."""


class Refused(ModelError):
    def __init__(self, status: int, message: str):
        super().__init__(f"the gateway answered {status}: {message}")
        self.status = status


class TooLong(ModelError):
    """The prompt is past the model's window: the same request is refused again, a shorter one may not be."""


class Model:
    def __init__(
        self,
        gateway_url: str,
        key: str,
        model: str,
        timeout: float = 900,
        retries: int = 7,
        backoff: float = 2.0,
        headers: dict[str, str] | None = None,
    ):
        """`headers` go on every call besides the key's: a replay's
        `x-tuneloop-synthetic` (in place of mining's) and the part of a cell
        it is for (docs/internal/task-replay.md §7). They never replace the key.

        A busy or unreachable gateway is asked again `retries` times, the
        wait from `backoff` seconds doubling up to `BACKOFF_CAP_S`, each a
        random share of it (half to whole) so that callers that failed
        together don't ask again together: three minutes at most in all,
        since a busy spell on Bedrock lasts minutes (AL-247). Then
        `Unavailable`."""
        self.url = gateway_url.rstrip("/") + "/v1/messages"
        self.model, self.timeout, self.retries, self.backoff = model, timeout, retries, backoff
        self.headers = {
            "x-tuneloop-synthetic": "mining",
            **(headers or {}),
            "x-api-key": key,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
        }
        self.session = requests.Session()

    def structured(
        self,
        system: str,
        context: list[str],
        prompt: str,
        tool: dict,
        *,
        effort: str = "medium",
        max_tokens: int = 32000,
        marks: list[int] | None = None,
        hour: frozenset[int] = frozenset(),
        starts: list[int] | None = None,
    ) -> Answer:
        """`tool` is {name, description, input_schema}; the answer is its call's
        input. The last three non-empty `context` blocks end cache entries:
        put what changes least first. `marks` names the blocks instead, by
        their place in `context`, and those in `hour` live an hour: what every
        cell of a task reads again (the simulated user's session).

        `starts`: where in `context` each user message after the first
        begins, the prompt ending the last; a start past the context makes the
        prompt a message alone. For a call that resends an earlier one's
        messages as they went: OpenAI's GPT-5.6 and later cache a prompt only
        to the end of its last message, and read an entry back only at a
        message end a later prompt shares (AL-265)."""
        kept = [(i, c) for i, c in enumerate(context) if c]
        blocks = [{"type": "text", "text": c} for _, c in kept]
        ends = (
            [n for n, (i, _) in enumerate(kept) if i in set(marks)]
            if marks is not None
            else list(range(len(blocks)))[-3:]
        )
        for n in ends:
            blocks[n]["cache_control"] = (
                {"type": "ephemeral", "ttl": "1h"} if kept[n][0] in hour else {"type": "ephemeral"}
            )
        messages, pending = [[]], sorted(starts or [])
        for (i, _), block in zip(kept, blocks):
            while pending and i >= pending[0]:
                pending.pop(0)
                if messages[-1]:
                    messages.append([])
            messages[-1].append(block)
        if pending and messages[-1]:
            messages.append([])
        messages[-1].append({"type": "text", "text": prompt})
        body = {
            "model": self.model,
            "max_tokens": max_tokens,
            "system": _system(system),
            "messages": [{"role": "user", "content": content} for content in messages],
            "tools": [tool],
            "tool_choice": {"type": "auto"},
            "output_config": {"effort": effort},
            "stream": True,
        }
        used, missed, grown, prompt_tokens = Usage(), 0, False, None
        while True:
            reply = self._turn(body)
            used = used.add(reply.usage)
            if prompt_tokens is None:  # a later turn's prompt holds more than the caller gave
                prompt_tokens = reply.usage.input + reply.usage.cache_read + reply.usage.cache_write
            call = next(
                (
                    b
                    for b in reply.blocks
                    if b["type"] == "tool_use" and b.get("name") == tool["name"] and not b.get("cut")
                ),
                None,
            )
            if call is not None:
                data = _coerce_input(call["input"], tool.get("input_schema"))
                err = _schema_error(data, tool.get("input_schema"))
                if err is None:
                    return Answer(data, used, prompt_tokens)
                missed += 1
                if missed == 2:
                    raise ModelError(f"{self.model} called {tool['name']} with invalid input: {err}")
                body["messages"] = [
                    *body["messages"],
                    {"role": "assistant", "content": _assistant_blocks(reply.blocks)},
                    {"role": "user", "content": _tool_error_results(reply.blocks, call["id"], tool["name"], err)},
                ]
                continue
            if reply.stop_reason == "max_tokens" and not grown:  # thinking counts against the limit
                body["max_tokens"], grown = body["max_tokens"] * 2, True
                continue
            missed += 1
            if missed == 2:
                raise ModelError(f"{self.model} answered without calling {tool['name']}, twice")

    def _turn(self, body: dict) -> Reply:
        """A reply, asked again without effort for a model that takes none."""
        while True:
            try:
                reply = self._ask(body)
            except Refused as e:
                if e.status == 400 and "effort" in str(e) and "output_config" in body:  # a model without effort
                    body.pop("output_config")
                    continue
                raise
            if reply.stop_reason == "refusal":
                raise Declined(f"{self.model} declined the request", reply)
            return reply

    def ping(self) -> None:
        """One small call: that the key works and the gateway serves the model. Small, but over OpenAI's floor:
        its Responses API refuses a `max_output_tokens` below 16 (AL-298)."""
        self._ask(
            {
                "model": self.model,
                "max_tokens": 64,
                "stream": True,
                "messages": [{"role": "user", "content": "Reply with OK."}],
            }
        )

    def _ask(self, body: dict) -> Reply:
        """The reply, once the gateway gives one whole. A stream is read to its end before anything is returned,
        so one that failed part way is asked again from the start."""
        for attempt in range(self.retries + 1):
            try:
                with self.session.post(
                    self.url, headers=self.headers, json=body, stream=True, timeout=(30, self.timeout)
                ) as r:
                    if r.status_code != 200:
                        raise Refused(r.status_code, _message(r))
                    # UTF-8 whatever the headers say: `requests` takes a bare
                    # `text/event-stream` for ISO-8859-1. No newline byte occurs
                    # inside a UTF-8 character, so lines split safely as bytes.
                    return _read(line.decode("utf-8") for line in r.iter_lines())
            except Refused as e:
                if e.status not in RETRIED:
                    if _TOO_LONG.search(str(e)):
                        raise TooLong(str(e)) from e
                    raise
                last = str(e)
            except StreamError as e:
                if e.kind not in RETRIED_STREAM:
                    if _TOO_LONG.search(str(e)):
                        raise TooLong(str(e)) from e
                    raise
                last = str(e)
            except (requests.ConnectionError, requests.Timeout) as e:
                last = f"the gateway did not answer: {type(e).__name__}: {e}"
            if attempt < self.retries:
                time.sleep(min(BACKOFF_CAP_S, self.backoff * 2**attempt) * random.uniform(0.5, 1.0))
        raise Unavailable(last)


def _matches_type(value: object, expected: object) -> bool:
    if isinstance(expected, list):
        return any(_matches_type(value, t) for t in expected)
    if expected == "object":
        return isinstance(value, dict)
    if expected == "array":
        return isinstance(value, list)
    if expected == "string":
        return isinstance(value, str)
    if expected == "boolean":
        return isinstance(value, bool)
    if expected == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if expected == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    if expected == "null":
        return value is None
    return True


def _coerce_input(data: object, schema: dict | None) -> object:
    """Parse JSON-stringified array/object tool properties (and unwrap a redundant `{prop: ...}` wrapper)."""
    if not isinstance(data, dict) or not isinstance(schema, dict):
        return data
    props = schema.get("properties")
    if not isinstance(props, dict):
        return data
    out = dict(data)
    for key, prop in props.items():
        if key not in out or not isinstance(prop, dict):
            continue
        expected = prop.get("type")
        val = out[key]
        if expected not in ("array", "object") or not isinstance(val, str):
            continue
        try:
            parsed = json.loads(val)
        except ValueError:
            continue
        if isinstance(parsed, dict) and set(parsed) == {key} and _matches_type(parsed[key], expected):
            out[key] = parsed[key]
        elif _matches_type(parsed, expected):
            out[key] = parsed
    return out


def _schema_error(data: object, schema: dict | None) -> str | None:
    """Validate top-level `required` keys/types and any present array/object properties against `input_schema`."""
    if not isinstance(data, dict):
        return f"tool input must be an object, got {type(data).__name__}"
    if not isinstance(schema, dict):
        return None
    props = schema.get("properties") if isinstance(schema.get("properties"), dict) else {}
    required = schema.get("required") if isinstance(schema.get("required"), list) else []
    for key in required:
        if key not in data:
            return f"missing required field '{key}'"
        prop = props.get(key)
        if isinstance(prop, dict) and "type" in prop and not _matches_type(data[key], prop["type"]):
            return f"field '{key}' must be {prop['type']}, got {type(data[key]).__name__}"
    for key, prop in props.items():
        if key in required or key not in data or data[key] is None or not isinstance(prop, dict):
            continue
        expected = prop.get("type")
        if expected in ("array", "object") and not _matches_type(data[key], expected):
            return f"field '{key}' must be {expected}, got {type(data[key]).__name__}"
    return None


def _assistant_blocks(blocks: list[dict]) -> list[dict]:
    """Blocks safe to echo back in a follow-up assistant turn (drops unsigned thinking blocks and `cut`)."""
    out = []
    for b in blocks:
        kind = b.get("type")
        if kind == "thinking" and not b.get("signature"):
            continue
        if kind in ("thinking", "redacted_thinking", "text", "tool_use"):
            out.append({k: v for k, v in b.items() if k != "cut"})
    return out


def _tool_error_results(blocks: list[dict], target_id: str, tool_name: str, err: str) -> list[dict]:
    """A `tool_result` for every `tool_use` in the assistant turn so the follow-up message stays wire-valid."""
    results = []
    for b in blocks:
        if b.get("type") != "tool_use" or not b.get("id"):
            continue
        msg = (
            f"Invalid {tool_name} input: {err}. Call {tool_name} again matching the JSON schema."
            if b["id"] == target_id
            else f"Ignored: call {tool_name} again with valid input."
        )
        results.append({"type": "tool_result", "tool_use_id": b["id"], "is_error": True, "content": msg})
    return results


def _system(text: str) -> list[dict]:
    """The system prompt, an hour-long cache entry on every call. Anthropic
    reads entries in the order tools, system, messages, and refuses a request
    whose hour-long entry comes after a 5-minute one: a shorter `system` would
    make every call with an hour-long context block invalid."""
    return [{"type": "text", "text": text, "cache_control": {"type": "ephemeral", "ttl": "1h"}}]


def _message(r: requests.Response) -> str:
    try:
        return r.json()["error"]["message"]
    except (ValueError, KeyError, TypeError):
        return r.text[:500]
