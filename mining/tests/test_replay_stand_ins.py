"""Stand-ins (docs/task-replay.md §5.2): files the task's recorded calls read that the sandbox lacks, made there
empty with the size and date a recorded `ls -l` shows, so the candidate sees they are there; what is in them comes
from the recordings. Enterprise's `image.placeholders`, with the sandbox, not the draft, saying what is missing."""

from datetime import UTC, datetime

from tuneloop_mining.replay import stand_ins
from tuneloop_mining.replay import task as task_mod
from tuneloop_mining.sandbox.base import Exec, Recorded

LS = "-rw-r--r--@ 1 dev  staff  46886912 Jul 24 15:30 /Users/dev/.tuneloop/tuneloop.sqlite"
START = 1788000000
CHECKOUT = "/Users/dev/p/app"


def task(calls):
    sandbox = {"checkouts": [{"path": CHECKOUT, "repo": "acme/app"}], "cwd": CHECKOUT, "started": START}
    return task_mod.ReplayTask("tr-x", sandbox, {"captured_calls": calls})


def test_files_the_recordings_read_get_a_stand_in_with_the_recorded_size_and_date():
    blobs = {"in1": 'DB=~/.tuneloop/tuneloop.sqlite; ls -la "$DB"; sqlite3 "$DB" .tables', "out1": LS + "\ninsights"}
    t = task(
        [
            {
                "kind": "local-db-read",
                "input_blob": "in1",
                "output_blob": "out1",
                "detail": "~/.tuneloop/tuneloop.sqlite",
            },
            {"kind": "local-db-read", "input": f"sqlite3 {CHECKOUT}/b.sqlite 'select 1'", "detail": "b.sqlite"},
        ]
    )
    got = stand_ins.candidates(t, blobs.get, "/Users/dev")
    assert [p["path"] for p in got] == ["/Users/dev/.tuneloop/tuneloop.sqlite", f"{CHECKOUT}/b.sqlite"]
    assert got[0]["size"] == 46886912
    assert datetime.fromtimestamp(got[0]["mtime"], UTC).strftime("%Y-%m-%d %H:%M") == "2026-07-24 15:30"
    assert (got[1]["size"], got[1]["mtime"]) == (0, START), "no ls line: empty, dated the task's start"


def test_a_folder_is_never_a_stand_in_file():
    t = task([{"kind": "outside-files", "input": "ls ~/.claude ~/.claude/projects/p/s.jsonl", "detail": "x"}])
    assert [p["path"] for p in stand_ins.candidates(t, lambda sha: None, "/Users/dev")] == [
        "/Users/dev/.claude/projects/p/s.jsonl"
    ]


def test_a_file_a_recorded_call_wrote_or_a_temporary_one_is_no_stand_in():
    t = task(
        [
            {"kind": "local-db-write", "write": True, "input": "sqlite3 ~/.cache-db/made.db 'create table t(x)'"},
            {"kind": "local-db-read", "input": "sqlite3 ~/.cache-db/made.db 'select * from t'", "detail": "made.db"},
            {"kind": "outside-files", "input": "cat /tmp/out.json /private/var/folders/x/y.json", "detail": "x"},
        ]
    )
    assert stand_ins.candidates(t, lambda sha: None, "/Users/dev") == [], "the session may have made it itself"


def test_only_what_the_sandbox_lacks_is_made_and_one_in_a_checkout_is_none_of_the_candidates_work():
    t = task(
        [
            {"kind": "local-db-read", "input": "sqlite3 ~/.tuneloop/tuneloop.sqlite .tables", "detail": "x"},
            {"kind": "local-db-read", "input": f"sqlite3 {CHECKOUT}/data/b.sqlite 'select 1'", "detail": "x"},
            {"kind": "outside-files", "input": "cat ~/.gitconfig.local", "detail": "x"},
        ]
    )
    sb = Recorded(answers=[("[ -e", Exec(0, f"/Users/dev/.tuneloop/tuneloop.sqlite\n{CHECKOUT}/data/b.sqlite\n", ""))])
    made = stand_ins.make(sb, t, lambda sha: None, "/Users/dev")
    assert made == ["/Users/dev/.tuneloop/tuneloop.sqlite", f"{CHECKOUT}/data/b.sqlite"], "the sandbox has the third"
    script = sb.commands[-1]
    assert "truncate -s 0 /Users/dev/.tuneloop/tuneloop.sqlite && touch -d @1788000000" in script
    assert f"printf '%s\\n' data/b.sqlite >> {CHECKOUT}/.git/info/exclude" in script, "out of the graded diff"
    assert ".gitconfig.local" not in script


def test_nothing_to_make_runs_nothing():
    sb = Recorded()
    assert stand_ins.make(sb, task([]), lambda sha: None, "/Users/dev") == []
    assert sb.commands == []
