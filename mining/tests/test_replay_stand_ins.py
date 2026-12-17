"""Stand-ins (docs/internal/task-replay.md §5.2): files the task's recorded calls read that the sandbox lacks, made there
empty with the size and date a recorded `ls -l` shows, so the candidate sees they are there; what is in them comes
from the recordings. Enterprise's `image.placeholders`, with the sandbox, not the draft, saying what is missing."""

import json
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
    lacks = ["/Users/dev/.tuneloop/tuneloop.sqlite", f"{CHECKOUT}/data/b.sqlite"]
    sb = Recorded(answers=[("[ -e", Exec(0, "".join(p + "\n" for p in lacks), "")), ("stat -c", stat_of(*lacks))])
    made = stand_ins.make(sb, t, lambda sha: None, "/Users/dev")
    assert [p["path"] for p in made] == lacks, "the sandbox has the third"
    script = next(c for c in sb.commands if "truncate" in c)
    assert "truncate -s 0 /Users/dev/.tuneloop/tuneloop.sqlite && touch -d @1788000000" in script
    assert f"cd {CHECKOUT} && x=$(git rev-parse --git-path info/exclude)" in script, "a worktree's is its repo's"
    assert """printf '%s\\n' data/b.sqlite >> "$x\"""" in script, "out of the graded diff"
    assert ".gitconfig.local" not in script


def stat_of(*paths: str) -> Exec:
    """What `stat` shows of the stand-ins made at these paths."""
    return Exec(0, "".join(f"2049 {n} 0 {START} {p}\n" for n, p in enumerate(paths, 70)), "")


def test_each_stand_in_is_listed_with_what_identifies_the_file_made_there():
    """AL-237: a path is a stand-in only while the file there is the one made for it (the hook checks), so each is
    listed with the device, inode, size and modification time the sandbox shows; one it shows none of was never made."""
    db, gone = "/Users/dev/.tuneloop/tuneloop.sqlite", "/Users/dev/.tuneloop/other.sqlite"
    t = task([{"kind": "local-db-read", "input": f"sqlite3 {p} .tables", "detail": "x"} for p in (db, gone)])
    shown = Exec(1, f"2049 77 46886912 1784907000 {db}\n", f"stat: cannot statx '{gone}': No such file or directory\n")
    sb = Recorded(answers=[("[ -e", Exec(0, f"{db}\n{gone}\n", "")), ("stat -c", shown)])
    assert stand_ins.make(sb, t, lambda sha: None, "/Users/dev") == [
        {"path": db, "dev": 2049, "ino": 77, "size": 46886912, "mtime": 1784907000}
    ]


def test_nothing_to_make_runs_nothing():
    sb = Recorded()
    assert stand_ins.make(sb, task([]), lambda sha: None, "/Users/dev") == []
    assert sb.commands == []


HANDOFF, NOTES = f"{CHECKOUT}/.claude/x/HANDOFF.md", f"{CHECKOUT}/.claude/x/notes"


def read_of(path, lines, limit=None):
    """A recorded Read, as the draft captures one of a file in a checkout that git lacks (AL-235), and its blob."""
    args = {"file_path": path, **({"limit": limit} if limit else {})}
    shown = "\n".join(f"{n:>6}\u2192{t}" for n, t in enumerate(lines, 1)) + "\n"
    sha = f"out:{path}:{limit}"
    return {"kind": "outside-files", "detail": "Read", "found": True, "input": json.dumps(args), "output_blob": sha}, {
        sha: shown
    }


def test_a_file_in_a_checkout_read_whole_is_laid_in_and_one_read_in_part_is_a_stand_in():
    """AL-235: what the recordings show whole of a file in a checkout that git lacks is written there, dated the
    task's start, as the session found it; one read in part (here, with no extension) is a stand-in whose lines the
    environment agent plays back. Both are kept out of the graded diff; an outside file read whole stays a stand-in."""
    whole, a = read_of(HANDOFF, ["# Handoff", "do the thing"])
    part, b = read_of(NOTES, ["first", "second"], limit=2)
    outside, c = read_of("/Users/dev/notes/plan.md", ["# Plan"])
    t = task([whole, part, outside])
    blobs = {**a, **b, **c}
    assert stand_ins.whole(t, blobs.get, "/Users/dev") == {HANDOFF: "# Handoff\ndo the thing\n"}
    sb = Recorded(
        answers=[
            ("[ -e", Exec(0, f"{HANDOFF}\n{NOTES}\n/Users/dev/notes/plan.md\n", "")),
            ("stat -c", stat_of("/Users/dev/notes/plan.md", NOTES)),
        ]
    )
    made = stand_ins.make(sb, t, blobs.get, "/Users/dev")
    assert [p["path"] for p in made] == ["/Users/dev/notes/plan.md", NOTES], "the stand-ins; the handoff is a real file"
    assert sb.files == {HANDOFF: b"# Handoff\ndo the thing\n"}
    script = next(c for c in sb.commands if "truncate" in c)
    assert f"touch -d @{START} {HANDOFF}" in script
    assert f"truncate -s 0 {NOTES}" in script and f"truncate -s 0 {HANDOFF}" not in script
    assert """printf '%s\\n' .claude/x/HANDOFF.md >> "$x\"""" in script
    assert """printf '%s\\n' .claude/x/notes >> "$x\"""" in script


def test_a_file_the_sandbox_has_is_never_overwritten_from_a_recording():
    whole, a = read_of(HANDOFF, ["# Handoff"])
    sb = Recorded(answers=[("[ -e", Exec(0, "", ""))])
    assert stand_ins.make(sb, task([whole]), a.get, "/Users/dev") == []
    assert sb.files == {} and len(sb.commands) == 1, "only the probe ran"


MEMORY_DIR = "/Users/dev/.claude/projects/-Users-dev-p-app/memory"


def test_the_instruction_files_claude_code_loaded_are_laid_in_where_the_sandbox_lacks_them_and_get_no_stand_in():
    """AL-269: Claude Code loads its user's CLAUDE.md and auto-memory index itself, never through a tool the hook
    sees, so a stand-in can't fill them: each is written as the first request showed it, dated the task's start.
    The index the session read in part is that file, not a stand-in; the memory file it read is still one. A file
    the sandbox has (the checkout's CLAUDE.md) is git's; one in a checkout is none of the candidate's work."""
    index, local, project = f"{MEMORY_DIR}/MEMORY.md", f"{CHECKOUT}/CLAUDE.local.md", f"{CHECKOUT}/CLAUDE.md"
    part, a = read_of(index, ["# Memory Index"], limit=1)
    note, b = read_of(f"{MEMORY_DIR}/a.md", ["---", "name: a"])
    t = task([part, note])
    kept = {
        index: ("memory", "# Memory Index\n- [A](a.md) — hook\n"),
        "/Users/dev/.claude/CLAUDE.md": ("user", "Be terse.\n"),
        local: ("local", "Mine.\n"),
        project: ("project", "# App\n"),
    }
    t.sandbox["instructions"] = [{"path": p, "kind": k, "blob": f"sha:{p}"} for p, (k, _) in kept.items()]
    blobs = {**a, **b, **{f"sha:{p}": text.encode() for p, (_, text) in kept.items()}}
    lacks = ["/root/.claude/CLAUDE.md", index, local, f"{MEMORY_DIR}/a.md"]
    sb = Recorded(
        answers=[
            ("[ -e", Exec(0, "".join(p + "\n" for p in lacks), "")),
            ("stat -c", stat_of(f"{MEMORY_DIR}/a.md", index)),
        ]
    )
    made = stand_ins.make(sb, t, blobs.get, "/Users/dev")
    assert [p["path"] for p in made] == [f"{MEMORY_DIR}/a.md"]
    assert sb.files == {
        index: b"# Memory Index\n- [A](a.md) \xe2\x80\x94 hook\n",
        "/root/.claude/CLAUDE.md": b"Be terse.\n",
        local: b"Mine.\n",
    }
    script = next(c for c in sb.commands if "truncate" in c)
    assert f"touch -d @{START} {index}" in script and f"truncate -s 0 {index}" not in script
    assert """printf '%s\\n' CLAUDE.local.md >> "$x\"""" in script
