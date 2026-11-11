from test_outside import Scripted
from tuneloop_mining import titles


def test_a_title_is_written_from_what_was_asked_and_tidied():
    model = Scripted({"title": '  "rotate the gateway\'s signing keys."  '})
    sandbox = {"task_type": "coding:implement", "input": "can you rotate the keys? " * 300}
    host = {
        "replay": [{"user": "and the old ones?"}],
        "verification": {"summary": "Sound."},
        "reference": {"data": {"document": "Rotated."}},
    }
    title, usage = titles.write(model, sandbox, host)
    assert title == "Rotate the gateway's signing keys"
    asked = model.asked[0]
    assert (asked["tool"], asked["effort"]) == ("title", "low")
    assert "and the old ones?" in asked["prompt"] and "Sound." in asked["prompt"] and "Rotated." in asked["prompt"]
    assert len(asked["prompt"]) < 6000, "the first message is clipped"
    assert usage.input == 10


SESSION = {
    "events": [
        {"kind": "user", "requestId": "r0", "text": "before the main thread's first turn"},
        {
            "kind": "user",
            "requestId": "r1",
            "text": "the spool writer drops frames past 2GB. " + "Here is the log. " * 2000,
        },
        {"kind": "assistant", "blocks": [{"type": "text", "text": "Found it: an i32 offset."}]},
        {"kind": "assistant", "isSidechain": True, "blocks": [{"type": "text", "text": "a subagent's own step"}]},
        {"kind": "user", "requestId": "r2", "text": "also add a test"},
        {"kind": "assistant", "blocks": [{"type": "text", "text": "Fixed the offset and added a test."}]},
    ],
    "toolCalls": [],
}


def test_a_sessions_title_is_written_from_its_conversation_from_its_first_turn():
    model = Scripted({"title": "fix the spool writer's 2GB offset."})
    title, usage = titles.of_session(model, SESSION, "r1")
    assert title == "Fix the spool writer's 2GB offset"
    asked = model.asked[0]
    assert (asked["tool"], asked["effort"]) == ("title", "low")
    prompt = asked["prompt"]
    assert "the spool writer drops frames" in prompt and "Found it: an i32 offset." in prompt
    assert "also add a test" in prompt and "Fixed the offset and added a test." in prompt, "its end is kept"
    assert "before the main thread" not in prompt and "a subagent's own step" not in prompt
    assert len(prompt) < 16_000, "its middle is cut"
    assert usage.input == 10
