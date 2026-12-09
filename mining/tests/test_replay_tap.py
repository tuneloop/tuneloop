"""What a study run's live call list shows of each model call (AL-297): the relay reads the gateway's reply as it
passes it back to the harness, in the harness's own wire (Messages for Claude Code, pi and OpenCode; Responses for
Codex), and keeps the tools it asked for, the first line of its text and its output tokens."""

import json

import pytest

from tuneloop_mining.replay.tap import Tap, short_input

SSE = "text/event-stream"


def sse(*events: dict) -> bytes:
    return b"".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n".encode() for e in events)


def delta(index: int, **d) -> dict:
    return {"type": "content_block_delta", "index": index, "delta": d}


MESSAGES = sse(
    {"type": "message_start", "message": {"usage": {"input_tokens": 10, "output_tokens": 1}}},
    {"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": ""}},
    delta(0, type="thinking_delta", thinking="hmm"),
    {"type": "content_block_stop", "index": 0},
    {"type": "content_block_start", "index": 1, "content_block": {"type": "text", "text": ""}},
    delta(1, type="text_delta", text="\nI'll fix "),
    delta(1, type="text_delta", text="the rule.\nThen test it."),
    {"type": "content_block_stop", "index": 1},
    {"type": "content_block_start", "index": 2, "content_block": {"type": "tool_use", "name": "Edit", "input": {}}},
    delta(2, type="input_json_delta", partial_json='{"file_path": "/repo/mining/ru'),
    delta(2, type="input_json_delta", partial_json='les.py", "old_string": "a", "new_string": "b"}'),
    {"type": "content_block_stop", "index": 2},
    {"type": "content_block_start", "index": 3, "content_block": {"type": "tool_use", "name": "Bash", "input": {}}},
    delta(3, type="input_json_delta", partial_json='{"command": "cargo test -p core\\necho done"}'),
    {"type": "content_block_stop", "index": 3},
    {"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 87}},
    {"type": "message_stop"},
)

ECHOED = {"instructions": "x" * 200_000, "output": []}  # a Responses stream restates the whole request
RESPONSES = sse(
    {"type": "response.created", "response": {**ECHOED, "usage": None}},
    {"type": "response.output_item.done", "item": {"type": "reasoning", "summary": []}},
    {"type": "response.output_text.delta", "delta": "Looking"},
    {
        "type": "response.output_item.done",
        "item": {"type": "message", "content": [{"type": "output_text", "text": "Looking at the parser.\nNext"}]},
    },
    {
        "type": "response.output_item.done",
        "item": {"type": "function_call", "name": "exec_command", "arguments": json.dumps({"cmd": "rg -n parse"})},
    },
    {
        "type": "response.output_item.done",
        "item": {
            "type": "custom_tool_call",
            "name": "apply_patch",
            "input": "*** Begin Patch\n*** Update File: src/a.py\n@@\n-x\n+y\n*** Add File: src/b.py\n+z\n*** End Patch",
        },
    },
    {"type": "response.completed", "response": {**ECHOED, "usage": {"input_tokens": 9000, "output_tokens": 42}}},
)


def tapped(content_type: str | None, data: bytes, size: int | None = None) -> dict:
    tap = Tap(content_type)
    size = size or len(data) or 1
    for i in range(0, len(data), size):
        tap.feed(data[i : i + size])
    return tap.reply()


@pytest.mark.parametrize("size", [1, 7, 64, None])
def test_a_messages_reply_gives_its_tools_its_texts_first_line_and_its_output_tokens(size):
    assert tapped(SSE, MESSAGES, size) == {
        "tools": [{"name": "Edit", "input": "/repo/mining/rules.py"}, {"name": "Bash", "input": "cargo test -p core"}],
        "text": "I'll fix the rule.",
        "output_tokens": 87,
        "error": None,
    }, "however the stream is cut"


@pytest.mark.parametrize("size", [5, 4096, None])
def test_a_responses_reply_gives_the_same_from_its_output_items_and_its_completion(size):
    assert tapped(f"{SSE}; charset=utf-8", RESPONSES, size) == {
        "tools": [
            {"name": "exec_command", "input": "rg -n parse"},
            {"name": "apply_patch", "input": "src/a.py, src/b.py"},
        ],
        "text": "Looking at the parser.",
        "output_tokens": 42,
        "error": None,
    }


def test_a_reply_sent_whole_as_json_is_read_too():
    """Claude Code's retry without streaming (claude-code-non-streaming-fallback)."""
    body = {
        "type": "message",
        "content": [
            {"type": "text", "text": "Reading it."},
            {"type": "tool_use", "name": "Read", "input": {"file_path": "/r/a.rs"}},
        ],
        "usage": {"input_tokens": 5, "output_tokens": 12},
    }
    assert tapped("application/json", json.dumps(body).encode(), 10) == {
        "tools": [{"name": "Read", "input": "/r/a.rs"}],
        "text": "Reading it.",
        "output_tokens": 12,
        "error": None,
    }


def test_a_tool_input_too_large_to_keep_still_names_what_it_was_given():
    """A `Write` of a large file: its input is cut off, and read from its start."""
    content = json.dumps({"file_path": "/repo/big.txt", "content": "y" * 300_000})
    events = [
        {"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "name": "Write", "input": {}}}
    ]
    events += [
        delta(0, type="input_json_delta", partial_json=content[i : i + 1000]) for i in range(0, len(content), 1000)
    ]
    events += [{"type": "content_block_stop", "index": 0}]
    assert tapped(SSE, sse(*events))["tools"] == [{"name": "Write", "input": "/repo/big.txt"}]


def test_a_stream_that_ends_in_an_error_says_so():
    messages = sse({"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}})
    assert tapped(SSE, messages)["error"] == "Overloaded"
    responses = sse({"type": "response.failed", "response": {"error": {"message": "upstream timed out"}}})
    assert tapped(SSE, responses)["error"] == "upstream timed out"


def test_what_cannot_be_read_is_left_out_never_raised():
    junk = b"data: {not json\n\ndata: [DONE]\n\n" + sse({"type": "content_block_delta", "index": 9, "delta": {}})
    empty = {"tools": [], "text": None, "output_tokens": None, "error": None}
    assert tapped(SSE, junk) == empty
    assert tapped("application/json", b"{cut off", 3) == empty
    assert tapped("text/plain", b"hello") == empty
    assert tapped(None, MESSAGES) == empty, "a reply with no content type is not read"


@pytest.mark.parametrize(
    "given, shown",
    [
        ({"file_path": "/r/a.py", "old_string": "x"}, "/r/a.py"),  # Claude Code
        ({"filePath": "/r/a.ts"}, "/r/a.ts"),  # OpenCode
        ({"path": "src/a.rs"}, "src/a.rs"),  # pi
        ({"pattern": "fn main", "path": "src"}, "fn main"),  # a search's pattern over where it looked
        ({"command": "ls -la", "description": "List"}, "ls -la"),
        ({"command": ["bash", "-lc", "cargo build"]}, "cargo build"),  # Codex's shell
        ({"command": ["ls", "-la"]}, "ls -la"),
        ({"description": "Find the parser", "prompt": "Look for…"}, "Find the parser"),  # a subagent
        ({"url": "https://example.com/a", "prompt": "summarize"}, "https://example.com/a"),
        ({"todos": [{"content": "x"}]}, None),
        ({"command": "\n  \n  make test\nmore"}, "make test"),
        ({"file_path": "/r/" + "a" * 300}, "/r/" + "a" * 196 + "…"),  # 200 characters at most
        ("*** Begin Patch\n*** Delete File: old.py\n*** End Patch", "old.py"),
        ({"input": "*** Begin Patch\n*** Update File: x.py\n*** End Patch"}, "x.py"),  # apply_patch as a function
        ("raw text input", "raw text input"),
        ({"Path": "/r/a.rs", "Target": "x"}, "/r/a.rs"),  # Antigravity
        ({"CommandLine": "cargo test -p core\necho ok", "toolSummary": "Test"}, "cargo test -p core"),
        ({"TypeName": "research", "Role": "Repo Auditor", "Prompt": "Audit"}, "Repo Auditor"),
        (None, None),
    ],
)
def test_a_tool_input_is_shown_by_what_names_its_target(given, shown):
    assert short_input(given) == shown


GEMINI_SSE = b"".join(
    f"data: {json.dumps(chunk)}\r\n\r\n".encode()
    for chunk in (
        {"candidates": [{"content": {"role": "model", "parts": [{"thought": True, "text": "hmm"}]}}]},
        {"candidates": [{"content": {"role": "model", "parts": [{"text": "\nI'll fix "}]}}]},
        {"candidates": [{"content": {"role": "model", "parts": [{"text": "the rule.\nThen test it."}]}}]},
        {
            "candidates": [
                {
                    "content": {
                        "role": "model",
                        "parts": [
                            {"functionCall": {"name": "edit_file", "args": {"Path": "/repo/mining/rules.py"}}},
                            {
                                "functionCall": {
                                    "name": "run_command",
                                    "args": {"CommandLine": "cargo test -p core\necho done"},
                                }
                            },
                        ],
                    },
                    "finishReason": "STOP",
                }
            ],
            "usageMetadata": {"promptTokenCount": 1000, "candidatesTokenCount": 40, "thoughtsTokenCount": 47},
        },
    )
)


@pytest.mark.parametrize("size", [1, 7, 64, None])
def test_a_gemini_stream_gives_its_tools_its_texts_first_line_and_its_output_tokens(size):
    assert tapped(SSE, GEMINI_SSE, size) == {
        "tools": [
            {"name": "edit_file", "input": "/repo/mining/rules.py"},
            {"name": "run_command", "input": "cargo test -p core"},
        ],
        "text": "I'll fix the rule.",
        "output_tokens": 87,
        "error": None,
    }


def test_a_gemini_whole_json_reply_and_error_are_read_too():
    whole = {
        "candidates": [
            {
                "content": {
                    "role": "model",
                    "parts": [
                        {"text": "Checking files."},
                        {"functionCall": {"name": "read_file", "args": {"Path": "/r/a.rs"}}},
                    ],
                }
            }
        ],
        "usageMetadata": {"candidatesTokenCount": 15, "thoughtsTokenCount": 5},
    }
    assert tapped("application/json", json.dumps(whole).encode(), 11) == {
        "tools": [{"name": "read_file", "input": "/r/a.rs"}],
        "text": "Checking files.",
        "output_tokens": 20,
        "error": None,
    }
    err = {"error": {"code": 429, "message": "Resource has been exhausted", "status": "RESOURCE_EXHAUSTED"}}
    assert tapped("application/json", json.dumps(err).encode())["error"] == "Resource has been exhausted"
