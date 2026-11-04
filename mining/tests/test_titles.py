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
