"""The mining model through the gateway, against a local server that answers as
the gateway's Messages endpoint streams."""

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest

from tuneloop_mining import llm
from tuneloop_mining.llm import Model, ModelError, Refused, TooLong, Unavailable
from tuneloop_mining.messages import Declined
from tuneloop_mining.replay import env_agent

TOOL = {
    "name": "answer",
    "description": "d",
    "input_schema": {"type": "object", "properties": {"x": {"type": "integer"}}},
}


def stream(*blocks, stop="tool_use", usage=(100, 20, 60, 10)):
    """The gateway's stream of one reply: `blocks` are ("text", str), ("thinking", str) or ("tool", name, input)."""
    inp, out, read, wrote = usage
    events = [
        (
            "message_start",
            {
                "type": "message_start",
                "message": {
                    "id": "msg_1",
                    "type": "message",
                    "role": "assistant",
                    "model": "m",
                    "content": [],
                    "stop_reason": None,
                    "usage": {
                        "input_tokens": inp,
                        "output_tokens": 1,
                        "cache_read_input_tokens": read,
                        "cache_creation_input_tokens": wrote,
                    },
                },
            },
        ),
        ("ping", {"type": "ping"}),
    ]
    for i, b in enumerate(blocks):
        if b[0] == "cut":  # a tool call the reply ran out of room in: its JSON stops part way
            start, delta = (
                {"type": "tool_use", "id": f"t{i}", "name": b[1], "input": {}},
                [{"type": "input_json_delta", "partial_json": b[2]}],
            )
        elif b[0] == "tool":
            start, delta = (
                {"type": "tool_use", "id": f"t{i}", "name": b[1], "input": {}},
                [
                    {"type": "input_json_delta", "partial_json": json.dumps(b[2], ensure_ascii=False)[:5]},
                    {"type": "input_json_delta", "partial_json": json.dumps(b[2], ensure_ascii=False)[5:]},
                ],
            )
        elif b[0] == "thinking":
            start, delta = {"type": "thinking", "thinking": ""}, [{"type": "thinking_delta", "thinking": b[1]}]
            if len(b) > 2:
                delta.append({"type": "signature_delta", "signature": b[2]})
        else:
            start, delta = {"type": "text", "text": ""}, [{"type": "text_delta", "text": b[1]}]
        events.append(("content_block_start", {"type": "content_block_start", "index": i, "content_block": start}))
        events += [("content_block_delta", {"type": "content_block_delta", "index": i, "delta": d}) for d in delta]
        events.append(("content_block_stop", {"type": "content_block_stop", "index": i}))
    events += [
        ("message_delta", {"type": "message_delta", "delta": {"stop_reason": stop}, "usage": {"output_tokens": out}}),
        ("message_stop", {"type": "message_stop"}),
    ]
    # Raw UTF-8, as a model's text arrives, under a bare `text/event-stream`.
    return 200, "".join(f"event: {e}\ndata: {json.dumps(d, ensure_ascii=False)}\n\n" for e, d in events)


def refused(message, status=400):
    return status, {"type": "error", "error": {"type": "invalid_request_error", "message": message}}


@pytest.fixture
def gateway():
    """A gateway that answers each request with the next reply, and keeps what it was sent."""
    replies, sent = [], []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["content-length"])))
            sent.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body})
            status, reply = replies.pop(0)
            text = reply if isinstance(reply, str) else json.dumps(reply)
            self.send_response(status)
            self.send_header("content-type", "text/event-stream" if isinstance(reply, str) else "application/json")
            self.send_header("content-length", str(len(text.encode())))
            self.end_headers()
            self.wfile.write(text.encode())

        def log_message(self, *a):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}", replies, sent
    server.shutdown()


def model(url):
    return Model(url, "tl_sk_mining", "bedrock/claude-opus-5-5", backoff=0)


def test_an_answer_is_the_tool_calls_input_asked_on_the_mining_key(gateway):
    url, replies, sent = gateway
    replies.append(stream(("thinking", "hmm"), ("text", "here"), ("tool", "answer", {"x": 3})))
    got = model(url).structured("sys", ["session", "", "files"], "the task", TOOL, effort="low", max_tokens=8000)
    assert got.data == {"x": 3}
    assert (got.usage.input, got.usage.output, got.usage.cache_read, got.usage.cache_write) == (100, 20, 60, 10)
    req = sent[0]
    assert req["path"] == "/v1/messages"
    assert req["headers"]["x-api-key"] == "tl_sk_mining"
    assert req["headers"]["x-tuneloop-synthetic"] == "mining", "mining's own sessions are no developer's"
    assert req["headers"]["anthropic-version"] == "2023-06-01"
    body = req["body"]
    assert body["model"] == "bedrock/claude-opus-5-5"
    assert body["tool_choice"] == {"type": "auto"}, "Opus refuses a forced tool while it thinks"
    assert body["output_config"] == {"effort": "low"}
    assert (body["stream"], body["max_tokens"], body["tools"]) == (True, 8000, [TOOL])
    content = body["messages"][0]["content"]
    assert [b["text"] for b in content] == ["session", "files", "the task"], "an empty context block is left out"
    assert [("cache_control" in b) for b in content] == [True, True, False]
    assert "cache_control" in body["system"][0]


def test_a_reply_without_the_tool_call_is_asked_again_once(gateway):
    url, replies, _ = gateway
    replies += [stream(("text", "here you go"), stop="end_turn"), stream(("tool", "answer", {"x": 1}))]
    got = model(url).structured("sys", [], "p", TOOL)
    assert got.data == {"x": 1}
    assert got.usage.input == 200, "both replies were paid for"
    replies += [stream(("text", "no"), stop="end_turn"), stream(("text", "still no"), stop="end_turn")]
    with pytest.raises(ModelError, match="without calling answer"):
        model(url).structured("sys", [], "p", TOOL)


def test_a_reply_cut_off_at_its_limit_gets_twice_the_room(gateway):
    url, replies, sent = gateway
    replies += [stream(("text", "long"), stop="max_tokens"), stream(("tool", "answer", {"x": 2}))]
    assert model(url).structured("sys", [], "p", TOOL, max_tokens=1000).data == {"x": 2}
    assert sent[1]["body"]["max_tokens"] == 2000


def test_a_tool_call_cut_off_at_the_limit_is_asked_again_with_twice_the_room(gateway):
    url, replies, sent = gateway
    replies += [
        stream(("cut", "answer", '{"x": "a long refer'), stop="max_tokens"),
        stream(("tool", "answer", {"x": "a long reference"})),
    ]
    assert model(url).structured("sys", [], "p", TOOL, max_tokens=1000).data == {"x": "a long reference"}
    assert [r["body"]["max_tokens"] for r in sent] == [1000, 2000]


def test_a_tool_call_whose_input_is_not_json_is_an_error_not_a_crash(gateway):
    url, replies, _ = gateway
    replies.append(stream(("cut", "answer", '{"x": '), stop="tool_use"))
    with pytest.raises(ModelError, match="not JSON"):
        model(url).structured("sys", [], "p", TOOL)


def test_a_refusal_is_an_error_not_an_answer(gateway):
    url, replies, _ = gateway
    replies.append(stream(("text", "I can't help with that"), stop="refusal"))
    with pytest.raises(ModelError, match="declined"):
        model(url).structured("sys", [], "p", TOOL)


def test_a_refusal_carries_the_tool_call_it_stopped_in(gateway):
    """Bedrock's refusal closes the tool call it cut short (AL-249): what the model was deciding, when it stopped."""
    url, replies, _ = gateway
    replies.append(stream(("tool", "answer", {"x": 1}), stop="refusal"))
    with pytest.raises(Declined) as e:
        model(url).structured("sys", [], "p", TOOL)
    assert [b["input"] for b in e.value.reply.blocks if b["type"] == "tool_use"] == [{"x": 1}]


def test_a_model_that_takes_no_effort_is_asked_without_it(gateway):
    url, replies, sent = gateway
    replies += [refused("output_config.effort: not supported by this model"), stream(("tool", "answer", {"x": 5}))]
    assert model(url).structured("sys", [], "p", TOOL, effort="high").data == {"x": 5}
    assert "output_config" not in sent[1]["body"]


def test_an_overloaded_gateway_is_asked_again_and_a_bad_request_is_not(gateway):
    url, replies, sent = gateway
    replies += [refused("busy", 529), stream(("tool", "answer", {"x": 6}))]
    assert model(url).structured("sys", [], "p", TOOL).data == {"x": 6}
    replies.append(refused("messages: field required"))
    with pytest.raises(ModelError, match="400.*field required"):
        model(url).structured("sys", [], "p", TOOL)
    assert len(sent) == 3


def stream_error(kind, message):
    """A 200 whose stream starts a reply, then ends in an error: what the gateway sends when Bedrock gives out
    part way (`overloaded_error` is Anthropic's 529, `api_error` its 500)."""
    start = {
        "type": "message_start",
        "message": {"id": "msg_1", "type": "message", "role": "assistant", "content": [], "usage": {}},
    }
    error = {"type": "error", "error": {"type": kind, "message": message}}
    return 200, f"event: message_start\ndata: {json.dumps(start)}\n\nevent: error\ndata: {json.dumps(error)}\n\n"


@pytest.mark.parametrize("kind", ["overloaded_error", "api_error"])
def test_an_overload_inside_the_stream_is_asked_again_as_a_529_is(gateway, kind):
    """ff5f3a3c's and 826f2adf's baselines (the DeepSeek study, AL-247): "the stream ended in an error: Overloaded"
    was raised at once, never asked again, and each run ended in an error."""
    url, replies, sent = gateway
    replies += [stream_error(kind, "Overloaded"), stream(("tool", "answer", {"x": 7}))]
    assert model(url).structured("sys", [], "p", TOOL).data == {"x": 7}
    assert len(sent) == 2


def test_an_error_inside_the_stream_that_asking_again_will_not_mend_is_an_error(gateway):
    url, replies, sent = gateway
    replies.append(stream_error("invalid_request_error", "prompt is too long"))
    with pytest.raises(ModelError, match="prompt is too long") as e:
        model(url).structured("sys", [], "p", TOOL)
    assert not isinstance(e.value, Unavailable) and len(sent) == 1


def test_a_busy_spell_is_waited_out_for_minutes_backing_off_with_jitter(gateway, monkeypatch):
    """bb9e67ec (AL-247): two retries, 2 s then 4 s apart, were over before Bedrock was. A busy spell lasts
    minutes: each wait doubles up to a minute, a random share of it, minutes in all."""
    url, replies, sent = gateway
    waits = []
    monkeypatch.setattr(llm, "time", SimpleNamespace(sleep=waits.append))
    replies += [refused("Bedrock is unable to process your request", 503)] * 8
    with pytest.raises(Unavailable, match="503: Bedrock is unable"):
        Model(url, "k", "m").structured("sys", [], "p", TOOL)
    assert len(sent) == 8
    ceilings = [2, 4, 8, 16, 32, 60, 60]
    assert len(waits) == len(ceilings)
    assert all(c / 2 <= w <= c for w, c in zip(waits, ceilings)), waits
    assert 90 <= sum(waits) <= 182
    assert len(set(waits[-2:])) == 2, "jittered: two clients that failed together don't ask again together"


def test_a_gateway_out_of_reach_is_unavailable_and_a_bad_request_is_refused(gateway):
    with pytest.raises(Unavailable, match="did not answer"):
        Model("http://127.0.0.1:9", "k", "m", backoff=0).structured("sys", [], "p", TOOL)
    url, replies, _ = gateway
    replies.append(refused("messages: field required"))
    with pytest.raises(Refused) as e:
        model(url).structured("sys", [], "p", TOOL)
    assert not isinstance(e.value, Unavailable)


@pytest.mark.parametrize(
    "message, too_long",
    [
        ('{"message":"prompt is too long: 1019583 tokens > 1000000 maximum"}', True),
        ("Input is too long for requested model.", True),
        ("Your input exceeds the context window of this model.", True),
        ("The input token count (1048580) exceeds the maximum number of tokens allowed (1048576).", True),
        ("This model's maximum context length is 131072 tokens.", True),
        ("max_tokens: 200000 > 128000, which is the maximum allowed number of output tokens", False),
        ("tools.0.name: String should have at most 128 characters", False),
    ],
)
def test_a_prompt_past_the_models_window_is_told_from_other_refusals(gateway, message, too_long):
    url, replies, _ = gateway
    for reply in (refused(message), stream_error("invalid_request_error", message)):
        replies.append(reply)
        with pytest.raises(ModelError) as e:
            model(url).structured("sys", [], "p", TOOL)
        assert isinstance(e.value, TooLong) is too_long


def test_an_answer_says_what_its_prompt_was_counted_at_not_the_sum_of_its_retries(gateway):
    url, replies, _ = gateway
    replies += [stream(("text", "no call")), stream(("tool", "answer", {"x": 3}))]
    got = model(url).structured("sys", ["session"], "the task", TOOL)
    assert (got.prompt_tokens, got.usage.input) == (170, 200)


def test_the_environment_agent_rides_out_an_overload_rather_than_refusing_the_call(gateway):
    """AL-247: under the overload, the environment agent's model failing once made the candidate's call a
    `no_access` the recordings would have answered."""
    url, replies, _ = gateway
    replies += [
        stream_error("overloaded_error", "Overloaded"),
        stream(("tool", "decide", {"decision": "respond", "stdout": "rows", "exit_code": 0, "why": "recorded"})),
    ]
    env = env_agent.Environment({"calls": []}, model=model(url))
    out = env._ask("psql -c 'select 1'", "/app", [])
    assert (out["decision"], out["stdout"]) == ("respond", "rows")


def test_text_beyond_ascii_comes_through_whole(gateway):
    url, replies, _ = gateway
    said = "café — 日本語 · naïve"
    replies.append(stream(("text", said), ("tool", "answer", {"x": said})))
    assert model(url).structured("sys", [], "p", TOOL).data == {"x": said}


def test_the_setup_check_asks_once_with_a_small_call(gateway):
    url, replies, sent = gateway
    replies.append(stream(("text", "OK"), stop="end_turn"))
    model(url).ping()
    assert sent[0]["headers"]["x-tuneloop-synthetic"] == "mining"
    # AL-298: OpenAI's Responses API refuses a `max_output_tokens` below 16.
    assert 16 <= sent[0]["body"]["max_tokens"] <= 64


def test_a_replay_call_carries_its_own_headers_and_they_never_replace_the_key(gateway):
    url, replies, sent = gateway
    replies.append(stream(("tool", "answer", {"x": 1})))
    m = Model(
        url,
        "tl_sk_mining",
        "bedrock/claude-opus-5-5",
        backoff=0,
        headers={"x-tuneloop-synthetic": "replay", "x-tuneloop-replay-cell": "cell_1/grader", "x-api-key": "sneaky"},
    )
    m.structured("sys", [], "p", TOOL)
    headers = sent[0]["headers"]
    assert headers["x-tuneloop-synthetic"] == "replay"
    assert headers["x-tuneloop-replay-cell"] == "cell_1/grader"
    assert headers["x-api-key"] == "tl_sk_mining"


def ttls(body):
    """Each cache entry's lifetime, in the order Anthropic reads them: tools, system, messages."""
    blocks = [
        *body.get("tools", []),
        *body.get("system", []),
        *(b for m in body["messages"] if isinstance(m["content"], list) for b in m["content"]),
    ]
    return [b["cache_control"].get("ttl", "5m") for b in blocks if "cache_control" in b]


def test_the_system_prompt_lives_an_hour_so_no_hour_long_entry_follows_a_shorter_one(gateway):
    """Anthropic refuses a request whose 1h entry comes after a 5m one; the
    system prompt sits before every context block, so it lives an hour too."""
    url, replies, sent = gateway
    replies += [stream(("tool", "answer", {"x": 1})) for _ in range(2)]
    model(url).structured("sys", ["a", "b", "c", "d"], "p", TOOL, marks=[0, 2, 3], hour=frozenset({0, 2}))
    model(url).structured("sys", ["a", "b"], "p", TOOL)
    assert [ttls(r["body"]) for r in sent] == [["1h", "1h", "1h", "5m"], ["1h", "5m", "5m"]]
    assert all(r["body"]["system"][0]["cache_control"] == {"type": "ephemeral", "ttl": "1h"} for r in sent)


def test_a_call_can_send_its_context_as_several_user_messages_the_prompt_ending_the_last(gateway):
    """AL-265: OpenAI's GPT-5.6 and later read a cache entry back only at a message end a later prompt shares,
    so a call that resends an earlier one's input says where each of its messages began."""
    url, replies, sent = gateway
    replies += [stream(("tool", "answer", {"x": 1})) for _ in range(2)]
    model(url).structured("sys", ["a", "b", "", "c", "d"], "p", TOOL, starts=[2], marks=[0, 4])
    model(url).structured("sys", ["a", "p0"], "p", TOOL, starts=[2])  # nothing new: the prompt is a message alone
    texts = [[[b["text"] for b in m["content"]] for m in r["body"]["messages"]] for r in sent]
    assert texts == [[["a", "b"], ["c", "d", "p"]], [["a", "p0"], ["p"]]], "an empty block is still left out"
    assert all(m["role"] == "user" for r in sent for m in r["body"]["messages"])
    assert [[("cache_control" in b) for b in m["content"]] for m in sent[0]["body"]["messages"]] == [
        [True, False],
        [False, True, False],
    ], "marks name places in the context, whichever message holds them"


def test_a_call_can_say_which_context_blocks_end_cache_entries_and_which_live_an_hour(gateway):
    url, replies, sent = gateway
    replies.append(stream(("tool", "answer", {"x": 1})))
    model(url).structured("sys", ["a", "b", "c", "d"], "p", TOOL, marks=[0, 2], hour=frozenset({0}))
    content = sent[0]["body"]["messages"][0]["content"]
    assert [b.get("cache_control") for b in content] == [
        {"type": "ephemeral", "ttl": "1h"},
        None,
        {"type": "ephemeral"},
        None,
        None,
    ]


DECISIONS_TOOL = {
    "name": "record_decisions",
    "description": "Record decisions",
    "input_schema": {
        "type": "object",
        "required": ["decisions"],
        "properties": {
            "decisions": {"type": "array"},
            "meta": {"type": "object"},
        },
    },
}


def test_stringified_json_array_and_wrapped_property_are_coerced_without_retry(gateway):
    """AL-326: models sometimes stringify an array or double-wrap `{prop: [...]}` as a JSON string."""
    url, replies, sent = gateway
    item = {"turn": 1, "decided": "Use postgres.", "made": "unprompted"}
    # Redundant `{prop: [...]}` wrapper inside a JSON string (the exact Bedrock failure from AL-326):
    replies.append(stream(("tool", "record_decisions", {"decisions": json.dumps({"decisions": [item]})})))
    got = model(url).structured("sys", [], "p", DECISIONS_TOOL)
    assert got.data == {"decisions": [item]}
    assert len(sent) == 1

    # Direct stringified array + stringified object (wrapped and direct):
    replies.append(
        stream(
            (
                "tool",
                "record_decisions",
                {"decisions": json.dumps([item]), "meta": json.dumps({"meta": {"k": "v"}})},
            )
        )
    )
    got2 = model(url).structured("sys", [], "p", DECISIONS_TOOL)
    assert got2.data == {"decisions": [item], "meta": {"k": "v"}}
    assert len(sent) == 2


def test_schema_violation_sends_one_tool_result_retry_and_raises_if_still_invalid(gateway):
    """AL-326: an input that still fails top-level schema validation gets one tool_result repair turn."""
    url, replies, sent = gateway
    item = {"turn": 1, "decided": "Keep it simple.", "made": "reply"}
    replies += [
        stream(("thinking", "hmm"), ("tool", "record_decisions", {"decisions": "not valid json"})),
        stream(("tool", "record_decisions", {"decisions": [item]})),
    ]
    got = model(url).structured("sys", ["ctx"], "p", DECISIONS_TOOL)
    assert got.data == {"decisions": [item]}
    assert len(sent) == 2
    follow_up = sent[1]["body"]["messages"]
    assert follow_up[-2]["role"] == "assistant"
    # Unsigned thinking block is stripped so Anthropic/Bedrock won't reject the retry turn:
    assert [b["type"] for b in follow_up[-2]["content"]] == ["tool_use"]
    assert follow_up[-1]["role"] == "user"
    (result,) = follow_up[-1]["content"]
    assert result["type"] == "tool_result"
    assert result["tool_use_id"] == follow_up[-2]["content"][0]["id"]
    assert result["is_error"] is True

    # Missing required key twice -> raises ModelError after the single repair turn:
    replies += [
        stream(("tool", "record_decisions", {})),
        stream(("tool", "record_decisions", {})),
    ]
    with pytest.raises(ModelError, match="invalid input.*decisions"):
        model(url).structured("sys", [], "p", DECISIONS_TOOL)
    assert len(sent) == 4
