"""The organization's mining model, asked through the gateway
(docs/session-analytics.md, E7). Enterprise's `mine/llm.py`, ported.

The model is the one the organization's admin picked on the Benchmarks tab
(`org_sandbox.mining_model`, a gateway id), one model for every step: a
reference or verdict from another model beside its neighbours would be an
inconsistency. It is asked on the gateway's Messages endpoint with the key the
control plane minted for that admin ("Mining"), so the gateway resolves the
model, holds the provider's credential, translates to whatever wire the model
speaks, and prices and records each call like any other. Every call carries
its dataset in `x-tuneloop-dataset`: a dataset's spend is summed from
`requests` by it, not computed here. And every call says it isn't developer
work, `x-tuneloop-synthetic: mining` (docs/synthetic-traffic.md), so the
sessions the gateway rebuilds from mining's calls are never mined.

One shape of call, `structured`: a system prompt, context blocks (what other
calls repeat, such as a session's rendering, cached), the per-call prompt, and
the answer as a tool call whose input is the result. A tool rather than
`output_config.format`, because a tool reaches every model the gateway
translates to. The tool is offered with `tool_choice` auto, since Opus thinks
and refuses a forced tool, and a reply without it is asked again once.

And one turn of an agent's conversation, `converse`, for the verifier's loop
(`verify_agent.py`): the reply comes back whole, thinking and its signature
included, to be sent back with the next turn.

Requests stream, so a long reference is not cut off by a non-streaming limit,
and the stream is read here (`requests`, which the service already uses): the
one call mining makes needs no SDK.
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass

import requests

RETRIED = {408, 409, 429, 500, 502, 503, 504, 529}  # worth asking again: busy, or a hiccup on the way


class ModelError(Exception):
    """The model gave no answer: it declined, the gateway refused, or it never called the tool."""


class Declined(ModelError):
    """The model refused the request. Asking again about less of it may not be."""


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
class Answer:
    data: dict
    usage: Usage


@dataclass
class Reply:
    """One streamed reply, put back together."""

    blocks: list[dict]
    stop_reason: str | None
    usage: Usage


class Refused(ModelError):
    def __init__(self, status: int, message: str):
        super().__init__(f"the gateway answered {status}: {message}")
        self.status = status


class Model:
    def __init__(
        self,
        gateway_url: str,
        key: str,
        model: str,
        dataset: str | None = None,
        timeout: float = 900,
        retries: int = 2,
        backoff: float = 2.0,
    ):
        self.url = gateway_url.rstrip("/") + "/v1/messages"
        self.model, self.timeout, self.retries, self.backoff = model, timeout, retries, backoff
        self.headers = {
            "x-api-key": key,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
            "x-tuneloop-synthetic": "mining",
            **({"x-tuneloop-dataset": dataset} if dataset else {}),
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
    ) -> Answer:
        """`tool` is {name, description, input_schema}; the answer is its call's
        input. The last three non-empty `context` blocks end cache entries:
        put what changes least first."""
        blocks = [{"type": "text", "text": c} for c in context if c]
        for b in blocks[-3:]:
            b["cache_control"] = {"type": "ephemeral"}
        body = {
            "model": self.model,
            "max_tokens": max_tokens,
            "system": [{"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}],
            "messages": [{"role": "user", "content": [*blocks, {"type": "text", "text": prompt}]}],
            "tools": [tool],
            "tool_choice": {"type": "auto"},
            "output_config": {"effort": effort},
            "stream": True,
        }
        used, missed, grown = Usage(), 0, False
        while True:
            reply = self._turn(body)
            used = used.add(reply.usage)
            call = next(
                (
                    b
                    for b in reply.blocks
                    if b["type"] == "tool_use" and b.get("name") == tool["name"] and not b.get("cut")
                ),
                None,
            )
            if call is not None:
                return Answer(call["input"], used)
            if reply.stop_reason == "max_tokens" and not grown:  # thinking counts against the limit
                body["max_tokens"], grown = body["max_tokens"] * 2, True
                continue
            missed += 1
            if missed == 2:
                raise ModelError(f"{self.model} answered without calling {tool['name']}, twice")

    def converse(
        self, system: str, messages: list[dict], tools: list[dict], *, effort: str = "medium", max_tokens: int = 32000
    ) -> Reply:
        """One turn of an agent's conversation: the reply as it came, so it
        can be sent back with the next turn (thinking keeps its signature).
        The caller keeps the messages, and marks where they cache."""
        body = {
            "model": self.model,
            "max_tokens": max_tokens,
            "system": [{"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}],
            "messages": messages,
            "tools": tools,
            "tool_choice": {"type": "auto"},
            "output_config": {"effort": effort},
            "stream": True,
        }
        return self._turn(body)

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
                raise Declined(f"{self.model} declined the request")
            return reply

    def ping(self) -> None:
        """One small call: that the key works and the gateway serves the model."""
        self._ask(
            {
                "model": self.model,
                "max_tokens": 8,
                "stream": True,
                "messages": [{"role": "user", "content": "Reply with OK."}],
            }
        )

    def _ask(self, body: dict) -> Reply:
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
            except (Refused, requests.ConnectionError, requests.Timeout) as e:
                if attempt == self.retries or (isinstance(e, Refused) and e.status not in RETRIED):
                    if isinstance(e, Refused):
                        raise
                    raise ModelError(f"the gateway did not answer: {type(e).__name__}: {e}") from None
                time.sleep(self.backoff * (attempt + 1))
        raise AssertionError("unreachable")


def _message(r: requests.Response) -> str:
    try:
        return r.json()["error"]["message"]
    except (ValueError, KeyError, TypeError):
        return r.text[:500]


def _read(lines) -> Reply:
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
            raise ModelError(f"the stream ended in an error: {event['error'].get('message')}")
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
