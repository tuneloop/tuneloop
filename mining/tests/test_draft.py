"""Draft's rules: what a task's spec holds, from its session and its snapshot."""

from tuneloop_mining.draft import Candidate, Snapshot, answers, captured, draft, input_issues
from tuneloop_mining.session import Call, Document

ROOT = "/Users/b/router"


def ts(second: int) -> str:
    return f"2026-10-29T10:{second // 60:02d}:{second % 60:02d}.000Z"


def user(rid, second, text, agent=None):
    return {
        "kind": "user",
        "requestId": rid,
        "ts": ts(second),
        "isSidechain": bool(agent),
        "agentId": agent,
        "blocks": [{"type": "text", "text": text}],
    }


def said(second, text=None, uses=(), agent=None):
    blocks = ([{"type": "text", "text": text}] if text else []) + [
        {"type": "tool_use", "id": u, "name": "x", "input": {}} for u in uses
    ]
    return {"kind": "assistant", "ts": ts(second), "isSidechain": bool(agent), "agentId": agent, "blocks": blocks}


def call(id, second, name, action, input, raw="", error=False):
    return {
        "id": id,
        "name": name,
        "action": action,
        "input": input,
        "ts": ts(second),
        "result": {"isError": error, "raw": raw},
    }


def bash(id, second, cmd, raw="", error=False):
    return call(id, second, "Bash", "shell", {"command": cmd}, raw, error)


def document():
    """Four turns; the task is the second and third (r2..r3). The second turn
    asks the developer a question and spawns a subagent."""
    return {
        "source": "claude-code",
        "sessionId": "s1",
        "project": {"cwd": ROOT},
        "events": [
            user("r1", 0, "set things up"),
            said(1, uses=["c1"]),
            said(2, "Set up."),
            user(
                "r2",
                10,
                "<system-reminder>x</system-reminder>add the endpoint in @src/api.ts and @src/gone.ts, "
                "like /Users/b/notes/plan.md shows [Image #1], see https://github.com/o/r/pull/3 and "
                "session 0b1c2d3e-1111-2222-3333-444455556666, key sk-ant-abcdefghijklmnopqrstuvwxyz",
            ),
            said(11, uses=["c2", "c3", "c4", "c5", "sp"]),
            said(16, "Which store?", uses=["q1"]),
            said(17, "Added it."),
            user("ra", 18, "check the docs", agent="ag1"),
            said(19, uses=["c6"], agent="ag1"),
            said(20, "The docs say X.", agent="ag1"),
            user("r3", 30, "now the tests"),
            said(31, uses=["c7", "c8"]),
            said(33, "Tests pass."),
            user("r4", 40, "something else"),
            said(41, uses=["c9"]),
        ],
        "toolCalls": [
            bash("c1", 1, "psql -c 'select count(*) from users'", " 12"),
            bash("c2", 11, "gh pr view 3", "open"),
            call(
                "c3",
                12,
                "Edit",
                "file_write",
                {"file_path": f"{ROOT}/src/api.ts", "old_string": "a", "new_string": "b"},
            ),
            bash("c4", 13, "gh pr create --fill", "https://github.com/o/r/pull/9"),
            bash("c5", 14, "gh pr view 9", "open"),
            call("sp", 15, "Agent", "task_spawn", {"description": "check the docs"}, "The docs say X."),
            call(
                "q1",
                16,
                "AskUserQuestion",
                "other",
                {"questions": [{"question": "Which store?"}]},
                'User has answered your questions: "Which store?"="Postgres". You can now continue.',
            ),
            call("c7", 31, "Bash", "shell", {"command": "cargo test"}, "ok"),
            bash("c8", 32, "python3 probe.py", "rows: 3"),
            bash("c9", 41, "curl -s https://api.example.com/v1/x", "{}"),
            bash("c6", 19, "curl -s https://docs.example.com/a", "<html>"),
        ],
        "subagents": [{"agentId": "ag1", "toolUseId": "sp", "description": "check the docs"}],
    }


OPENINGS = {"r1", "r2", "r3", "r4", "ra"}
MAIN = Candidate("s1", "main", "r2", "r3", "coding:implement", 2, {"task_type": "coding:implement"})
SNAP = Snapshot(
    key="snap1",
    repo="acme/router",
    root=ROOT,
    cwd=ROOT,
    state={
        "checkouts": {ROOT: {"files": {"src/new.ts": "blob1"}, "deleted": ["src/old.ts"], "base": "c0"}},
        "outside": {},
    },
    reference={"patch_blob": "p1", "files": ["src/api.ts"], "evidence": {"kept": 1.0}, "files_without_evidence": []},
    ended={"src/api.ts": "blob2"},
)
IN_REPO = {"src/api.ts", "src/old.ts"}


def drafted(cand=MAIN, snap=SNAP, classes=None, writes=None):
    doc = Document(document())
    return draft(doc, cand, snap, OPENINGS, lambda base, rel: rel in IN_REPO, classes or {}, writes or {})


def test_the_input_is_the_first_message_verbatim_redacted_with_what_the_sandbox_cant_resolve():
    spec = drafted()
    assert spec.input.text.startswith("add the endpoint in @src/api.ts")
    assert "sk-ant-abcdefghijklmnopqrstuvwxyz" not in spec.input.text
    assert [(i.kind, i.detail) for i in spec.input.issues] == [
        ("image", "[Image #1]"),
        ("outside_path", "/Users/b/notes/plan.md"),
        ("session_id", "0b1c2d3e-1111-2222-3333-444455556666"),
        ("github", "https://github.com/o/r/pull/3"),
        ("missing_mention", "src/gone.ts"),
    ]


def test_a_mention_is_present_in_the_start_commit_or_the_starting_state_and_gone_once_deleted():
    present = lambda base, rel: rel in IN_REPO
    issues = lambda text: [i.detail for i in input_issues(text, SNAP, present)]
    assert issues("see @src/api.ts @src/new.ts @./src/api.ts") == []
    assert issues("see @src/old.ts and @/Users/b/router/src/nope.ts") == ["src/old.ts", "src/nope.ts"]
    assert issues("ask @someone about it") == [], "a bare word is a person, not a file"


def test_the_prefix_is_the_session_before_the_task_and_the_replay_its_later_messages():
    spec = drafted()
    assert (spec.prefix.before_request_id, spec.prefix.turns) == ("r2", 1)
    assert spec.prefix.chars == len("set things up") + len("Set up.")
    assert [(m.request_id, m.user, m.replying_to) for m in spec.replay] == [("r3", "now the tests", "Added it.")]
    assert spec.replay[0].answers == [{"question": "Which store?", "answer": "Postgres"}]


def test_captured_calls_run_to_the_tasks_end_and_reads_outside_their_window_are_withheld():
    spec = drafted(classes={"c8": {"kind": "local-db-read", "write": False, "what": "~/.tuneloop/t.sqlite"}})
    got = {c.tool_id: (c.turn, c.in_task, c.kind, c.write, c.withheld) for c in spec.captured_calls}
    assert got == {
        "c1": (0, False, "local-db-read", False, ""),
        "c2": (1, True, "github", False, ""),
        "c4": (1, True, "github", True, ""),
        "c5": (1, True, "github", False, "after the task's own write to github"),
        "c6": (1, True, "http", False, ""),
        "c8": (2, True, "local-db-read", False, ""),
    }, "the curl after the task is not there, and a subagent's call during it is"


def test_the_models_write_judgment_overrides_the_rules():
    spec = drafted(writes={"c2": True})
    got = {c.tool_id: (c.write, c.withheld) for c in spec.captured_calls}
    assert got["c2"] == (True, "")
    assert got["c1"] == (False, ""), "another system"


def test_a_code_tasks_reference_is_its_snapshots_and_a_text_tasks_is_raw_material():
    assert (drafted().reference.kind, drafted().reference.status, drafted().reference.data["patch_blob"]) == (
        "code",
        "snapshot",
        "p1",
    )
    explore = Candidate("s1", "main", "r2", "r3", "coding:explore", 2, {"task_type": "coding:explore"})
    ref = drafted(explore).reference
    assert (ref.kind, ref.status) == ("text", "raw")
    assert ref.data["final_answer"] == "Tests pass."
    assert ref.data["files"] == ["src/api.ts"]


def test_a_code_task_that_changed_nothing_is_answered_in_words():
    snap = Snapshot(**{**SNAP.__dict__, "reference": None, "ended": {}})
    assert drafted(snap=snap).reference.kind == "text"


def test_a_diagnosis_is_answered_in_words_even_when_its_calls_changed_code():
    debug = Candidate("s1", "main", "r2", "r3", "coding:debug", 2, {"task_type": "coding:debug"})
    ref = drafted(debug).reference
    assert (ref.kind, ref.status) == ("text", "raw"), "its deliverable is the diagnosis, not SNAP's patch"
    assert ref.data["files"] == ["src/api.ts"], "what it changed is still there for curation to read"


def test_a_subagents_task_starts_from_its_brief_with_no_history_and_only_its_calls():
    sub = Candidate("s1", "ag1", "ra", "ra", "coding:explore", 1, {"task_type": "coding:explore"})
    spec = drafted(sub)
    assert spec.input.text == "check the docs"
    assert (spec.prefix.before_request_id, spec.prefix.turns, spec.replay) == (None, 0, [])
    assert [c.tool_id for c in spec.captured_calls] == ["c6"]
    assert spec.reference.data["final_answer"] == "The docs say X."


def test_a_call_that_reads_or_shows_credentials_is_never_captured():
    calls = [
        (0, False, Call("a", "Bash", "shell", {"command": "cat ~/.aws/credentials"}, "x", False, 1.0, None, 0)),
        (
            0,
            False,
            Call("b", "Bash", "shell", {"command": "psql -c 'select 1'"}, "AKIAABCDEFGHIJKLMNOP", False, 1.0, None, 1),
        ),
        (
            0,
            False,
            Call("c", "Bash", "shell", {"command": "source .env && psql -c 'select 1'"}, " 1", False, 1.0, None, 2),
        ),
    ]
    assert [c.tool_id for c in captured(calls, {}, {}, SNAP)] == ["c"]


def test_answers_read_every_form_the_harness_writes():
    q = lambda text: Call(
        "q",
        "AskUserQuestion",
        "other",
        {"questions": [{"question": "A?"}, {"question": "B?"}]},
        text,
        False,
        1.0,
        None,
        0,
    )
    assert answers([q('User has answered your questions: "A?"="yes", "B?"="no". You can now continue.')]) == [
        {"question": "A?", "answer": "yes"},
        {"question": "B?", "answer": "no"},
    ]
    assert answers([q('{"answers": {"A?": "yes"}}')])[0] == {"question": "A?", "answer": "yes"}
    assert answers([q('- "A?"\n  Answer: maybe')])[0] == {"question": "A?", "answer": "maybe"}
    assert answers([q("The user declined to answer.")])[0] == {
        "question": "A?",
        "answer": "The user declined to answer.",
    }


def test_a_worktree_the_replay_found_is_a_checkout_at_its_own_commit():
    wt = f"{ROOT}/.claude/worktrees/fix"
    checkouts = {**SNAP.state["checkouts"], wt: {"files": {"made.ts": "b"}, "deleted": [], "base": "c1"}}
    snap = Snapshot(**{**SNAP.__dict__, "state": {**SNAP.state, "checkouts": checkouts}})
    present = lambda base, rel: (base, rel) in {("c0", "src/api.ts"), ("c1", "lib.ts")}
    issues = [
        i.detail for i in input_issues(f"see @{wt}/lib.ts @{wt}/made.ts @{wt}/src/api.ts @src/api.ts", snap, present)
    ]
    assert issues == [".claude/worktrees/fix/src/api.ts"], "the worktree's own commit, not the main checkout's"


def test_a_write_the_rules_settle_is_a_write_in_the_playback_windows():
    """`gh api -f` sends: the rules settle it as a write (so classify-calls never
    asks), though the shell rule alone calls it a read."""
    shell_call = lambda tid, cmd: Call(tid, "Bash", "shell", {"command": cmd}, "{}", False, 1.0, None, 0)
    calls = [
        (1, True, shell_call("w", "gh api repos/o/r/issues -f title=bug")),
        (1, True, shell_call("r", "gh api repos/o/r/issues")),
    ]
    got = {c.tool_id: (c.write, c.withheld) for c in captured(calls, {}, {}, SNAP)}
    assert got == {"w": (True, ""), "r": (False, "after the task's own write to github")}
    # The model's judgment, where there is one, still decides.
    assert captured(calls, {}, {"w": False}, SNAP)[1].withheld == ""


def test_each_captured_call_shows_its_own_command():
    shell_call = lambda tid, cmd: Call(tid, "Bash", "shell", {"command": cmd}, "{}", False, 1.0, None, 0)
    calls = [(1, True, shell_call("a", "gh issue view 1")), (1, True, shell_call("b", "gh pr view 2"))]
    assert [c.call for c in captured(calls, {}, {}, SNAP)] == ["gh issue view 1", "gh pr view 2"]


def test_each_captured_call_names_the_outside_programs_it_ran():
    """What the replay's sandbox gets a stand-in for (AL-236): the programs that reached outside, wherever they sit
    in the line; never git, an interpreter, or a program a call ran only against this machine."""
    shell_call = lambda tid, cmd: Call(tid, "Bash", "shell", {"command": cmd}, "ok", False, 1.0, None, 0)
    calls = [
        (1, True, shell_call("k", "kubectl get pods -n prod | grep api")),
        (1, True, shell_call("e", "kubectl exec api-1 -- psql -c 'select 1'")),  # psql runs in the pod
        (1, True, shell_call("s", "echo \"$(psql -h db.prod -At -c 'select 1')\" && aws s3 ls")),
        (1, True, shell_call("g", "git push origin main")),
        (1, True, shell_call("l", "curl -s localhost:3000/health")),
        (1, True, shell_call("p", "python3 report.py")),
    ]
    classes = {"p": {"outside": True, "kind": "db", "write": False, "what": "the prod Postgres"}}
    got = {c.tool_id: c.programs for c in captured(calls, classes, {}, SNAP)}
    assert got == {"k": ["kubectl"], "e": ["kubectl"], "s": ["aws", "psql"], "g": [], "l": [], "p": []}


def test_a_call_the_model_found_names_its_programs_and_one_the_organization_learned_is_the_rules():
    """The model's finding for a call it classified stands; a call it never saw, of a program it named for the
    organization, is the rules' (AL-236)."""
    shell_call = lambda tid, cmd: Call(tid, "Bash", "shell", {"command": cmd}, "ok", False, 1.0, None, 0)
    calls = [(1, True, shell_call("m", "bq query 'select 1'")), (1, True, shell_call("r", "bq ls ds"))]
    classes = {"m": {"outside": True, "kind": "db", "write": False, "what": "BigQuery", "programs": ["bq"]}}
    got = {c.tool_id: (c.kind, c.detail, c.programs) for c in captured(calls, classes, {}, SNAP, {"bq": "db"})}
    assert got == {"m": ("db", "BigQuery", ["bq"]), "r": ("db", "bq", ["bq"])}


def test_a_task_opened_by_a_request_that_placed_two_messages_starts_with_both():
    d = document()
    at = next(i for i, e in enumerate(d["events"]) if e.get("requestId") == "r2")
    d["events"].insert(at + 1, user("r2", 10, "and keep it backwards compatible"))
    spec = draft(Document(d), MAIN, SNAP, OPENINGS, lambda base, rel: True, {}, {})
    assert spec.input.text.startswith("add the endpoint in @src/api.ts")
    assert spec.input.text.endswith("and keep it backwards compatible")
    assert (spec.prefix.turns, [m.request_id for m in spec.replay]) == (1, ["r3"])


def test_a_read_after_a_shell_line_that_also_wrote_is_withheld():
    shell_call = lambda tid, cmd: Call(tid, "Bash", "shell", {"command": cmd}, "ok", False, 1.0, None, 0)
    calls = [
        (1, True, shell_call("d", "kubectl get deployments && kubectl apply -f deploy.yaml")),
        (1, True, shell_call("g", "kubectl get deployments")),
    ]
    got = {c.tool_id: (c.write, c.withheld) for c in captured(calls, {}, {}, SNAP)}
    assert got == {"d": (True, ""), "g": (False, "after the task's own write to infra")}


def test_a_write_only_the_model_saw_withholds_the_reads_after_it():
    shell_call = lambda tid, cmd: Call(tid, "Bash", "shell", {"command": cmd}, "ok", False, 1.0, None, 0)
    calls = [(1, True, shell_call("u", "python3 update_db.py")), (1, True, shell_call("r", "python3 read_db.py"))]
    classes = {
        "u": {"outside": True, "kind": "local-db-write", "write": True, "what": "~/.app/app.sqlite"},
        "r": {"outside": True, "kind": "local-db-read", "write": False, "what": "~/.app/app.sqlite"},
    }
    got = {c.tool_id: (c.write, c.withheld) for c in captured(calls, classes, {}, SNAP)}
    assert got == {"u": (True, ""), "r": (False, "after the task's own write to local-db")}


def test_a_shell_line_writes_every_system_one_of_its_writing_parts_reaches():
    shell_call = lambda tid, cmd: Call(tid, "Bash", "shell", {"command": cmd}, "ok", False, 1.0, None, 0)
    calls = [
        (1, True, shell_call("m", "kubectl get deployments && gh pr merge 1")),
        (1, True, shell_call("v", "gh pr view 1")),
        (1, True, shell_call("k", "kubectl get pods")),
    ]
    got = {c.tool_id: (c.write, c.withheld) for c in captured(calls, {}, {}, SNAP)}
    assert got == {
        "m": (True, ""),
        "v": (False, "after the task's own write to github"),
        "k": (False, ""),
    }, "the cluster was only read"


def test_an_unsettled_part_beside_a_settled_write_counts_as_written():
    shell_call = lambda tid, cmd: Call(tid, "Bash", "shell", {"command": cmd}, "ok", False, 1.0, None, 0)
    calls = [
        (1, True, shell_call("w", "gh pr merge 1 && helm upgrade app ./chart")),
        (1, True, shell_call("r", "helm get values app")),
    ]
    got = {c.tool_id: (c.write, c.withheld) for c in captured(calls, {}, {}, SNAP)}
    assert got == {"w": (True, ""), "r": (False, "after the task's own write to infra")}


def read_call(tid, path, name="Read", key="file_path", result="     1→x\n"):
    return Call(tid, name, "file_read", {key: path}, result, False, 1.0, None, 0)


def test_a_read_of_a_file_outside_every_checkout_is_captured_like_a_shell_read_of_it():
    memory = "/Users/b/.claude/projects/-Users-b-router/memory/user.md"
    calls = [
        (0, False, read_call("m", memory)),
        (0, False, read_call("o", "/Users/b/.config/opencode/AGENTS.md", name="read", key="filePath")),
        (0, False, read_call("p", "~/notes/plan.md", name="read", key="path")),
        (0, False, read_call("in", f"{ROOT}/src/api.ts")),
        (0, False, read_call("rel", "src/api.ts", name="read", key="path")),
        (0, False, read_call("img", "/Users/b/Desktop/shot.png")),
        (0, False, read_call("ssh", "/Users/b/.ssh/config")),
        (0, False, read_call("aws", "/Users/b/.aws/credentials")),
        (0, False, read_call("key", "/Users/b/notes/token.txt", result="     1→ghp_" + "a" * 36)),
    ]
    got = [(c.tool_id, c.kind, c.write, c.detail) for c in captured(calls, {}, {}, SNAP)]
    assert got == [
        ("m", "outside-files", False, "Read"),
        ("o", "outside-files", False, "read"),
        ("p", "outside-files", False, "read"),
    ], "a checkout's own files, images and credentials are not"


def test_a_file_in_a_checkout_git_lacks_is_captured_when_the_session_read_it_before_writing_it():
    """AL-235: a file a checkout ignores that the session read (a handoff in `.claude/`) is start state git can't
    give, so its reads are captured as an outside file's are, and the writes to it after them, for their window. A
    file the session wrote before it read it is its own work, and one git tracks is the snapshot's."""
    handoff, notes, made = (f"{ROOT}/.claude/x/{n}" for n in ("HANDOFF.md", "notes.md", "made.md"))
    write = lambda tid, path: Call(  # noqa: E731
        tid, "Write", "file_write", {"file_path": path, "content": "y"}, "ok", False, 1.0, None, 0
    )
    shell = lambda tid, cmd, out: Call(tid, "Bash", "shell", {"command": cmd}, out, False, 1.0, None, 0)  # noqa: E731
    calls = [
        (1, True, read_call("h", handoff)),
        (1, True, shell("n", f"head -n 2 {notes}", "a\nb\n")),
        (1, True, read_call("t", f"{ROOT}/src/api.ts")),
        (1, True, write("mw", made)),
        (1, True, read_call("mr", made)),
        (2, True, write("hw", handoff)),
        (2, True, read_call("h2", handoff)),
    ]
    untracked = lambda path: "/.claude/" in path  # noqa: E731
    got = {c.tool_id: (c.kind, c.write, c.withheld) for c in captured(calls, {}, {}, SNAP, untracked=untracked)}
    assert got == {
        "h": ("outside-files", False, ""),
        "n": ("outside-files", False, ""),
        "hw": ("outside-files", True, ""),
        "h2": ("outside-files", False, "after the task's own write to outside-files (~/router/.claude/x/HANDOFF.md)"),
    }
    assert captured(calls, {}, {}, SNAP) == [], "nothing in a checkout without knowing what git lacks"


def test_a_write_to_a_file_outside_withholds_the_reads_of_it_after_the_tasks_own_write():
    plan, notes = "/private/tmp/claude-501/s/scratchpad/plan.md", "/Users/b/notes/todo.md"
    write = Call("w", "Write", "file_write", {"file_path": plan, "content": "x"}, "ok", False, 1.0, None, 0)
    calls = [
        (0, False, read_call("before", plan)),
        (1, True, write),
        (1, True, read_call("after", plan)),
        (1, True, read_call("other", notes)),
    ]
    got = {c.tool_id: (c.write, c.withheld) for c in captured(calls, {}, {}, SNAP)}
    assert got == {
        "before": (False, ""),
        "w": (True, ""),
        "after": (False, f"after the task's own write to outside-files ({plan})"),
        "other": (False, ""),
    }


def test_a_patch_an_edit_and_a_heredoc_write_the_files_outside_they_name():
    a, b, c = "/Users/b/notes/a.md", "/Users/b/notes/b.md", "/Users/b/notes/c.md"
    patch = f"*** Begin Patch\n*** Update File: {a}\n@@\n-x\n+y\n*** Add File: src/new.ts\n+z\n*** End Patch"
    inside = "*** Begin Patch\n*** Add File: src/only.ts\n+z\n*** End Patch"
    edit = {"filePath": b, "oldString": "x", "newString": "y"}
    calls = [
        (1, True, Call("p", "apply_patch", "file_write", {"patchText": patch}, "ok", False, 1.0, None, 0)),
        (1, True, Call("i", "apply_patch", "file_write", inside, "ok", False, 1.0, None, 0)),
        (1, True, Call("e", "edit", "file_write", edit, "ok", False, 1.0, None, 0)),
        (1, True, Call("h", "Bash", "shell", {"command": f"cat > {c} <<'EOF'\nhi\nEOF"}, "", False, 1.0, None, 0)),
        *[(1, True, read_call(f"r{n}", p)) for n, p in enumerate((a, b, c))],
    ]
    got = {c.tool_id: (c.write, bool(c.withheld)) for c in captured(calls, {}, {}, SNAP)}
    assert got == {
        "p": (True, False),
        "e": (True, False),
        "h": (True, False),
        "r0": (False, True),
        "r1": (False, True),
        "r2": (False, True),
    }, "a patch that only touches the checkout writes nothing outside"


def test_a_draft_captures_the_reads_outside_the_checkout():
    d = document()
    d["toolCalls"].append(call("rd", 32, "Read", "file_read", {"file_path": "/Users/b/.claude/CLAUDE.md"}, "     1→x"))
    spec = draft(Document(d), MAIN, SNAP, OPENINGS, lambda base, rel: True, {}, {})
    got = {c.tool_id: (c.turn, c.in_task, c.kind, c.write) for c in spec.captured_calls}
    assert got["rd"] == (2, True, "outside-files", False)
