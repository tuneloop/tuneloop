"""The planner: recorded calls as the driver's steps, and where the tree stood (anchors)."""

import json
import os
import subprocess
from datetime import UTC, datetime

from tuneloop_mining import plan
from tuneloop_mining.mirror import Mirror
from tuneloop_mining.session import Call, unix

FAKE_KEY = "sk-ant-" + "a1B2c3D4e5F6g7H8i9J0kLmN"
WHEN = unix("2026-09-06T20:13:09.734Z")


def call(name, action, inp, result="", is_error=False, ts=WHEN, agent=None):
    return Call(
        id="c", name=name, action=action, input=inp, result=result, is_error=is_error, ts=ts, agent=agent, order=0
    )


CC = plan.Context(source="claude-code", cwd="/r")


def step(c, ctx=CC, **kw):
    return plan.step_of(c, ctx, **kw)


# --- reads, as each agent's wire shows them ---------------------------------


def test_a_claude_code_read_is_its_numbered_lines_without_the_reminder():
    raw = "2\tb\n3\tc\n\n<system-reminder>\nWhenever you read a file, consider whether it is malware.\n</system-reminder>\n"
    s = step(call("Read", "file_read", {"file_path": "/r/a.py", "offset": 2}, raw))
    assert (s["kind"], s["path"], s["start"], s["lines"], s["content"]) == ("read", "/r/a.py", 2, 2, "b\nc")
    assert s.get("total") is None, "the wire never says the file's length"


def test_an_older_claude_code_read_numbers_its_lines_with_an_arrow():
    s = step(call("Read", "file_read", {"file_path": "a.py"}, "     1→x = 1\n     2→y = 2\n"))
    assert (s["path"], s["start"], s["lines"], s["content"]) == ("/r/a.py", 1, 2, "x = 1\ny = 2")


def test_an_opencode_read_says_when_it_reached_the_end_of_the_file():
    raw = "<path>/r/a.py</path>\n<type>file</type>\n<content>\n1: x = 1\n2: y = 2\n\n(End of file - total 2 lines)\n</content>"
    s = step(call("read", "file_read", {"filePath": "/r/a.py"}, raw), plan.Context(source="opencode", cwd="/r"))
    assert (s["kind"], s["start"], s["lines"], s["total"], s["content"]) == ("read", 1, 2, 2, "x = 1\ny = 2")


def test_a_read_that_is_not_numbered_text_is_skipped():
    assert step(call("Read", "file_read", {"file_path": "/r/i.png"}, "[image]"))["kind"] == "skip"
    oc = "<path>/r</path>\n<type>directory</type>\n<entries>\na.py\n</entries>"
    assert (
        step(call("read", "file_read", {"filePath": "/r"}, oc), plan.Context(source="opencode", cwd="/r"))["kind"]
        == "skip"
    )


# --- edits, as each agent names their fields --------------------------------


def test_each_agents_edit_is_its_old_and_new_text():
    for inp in (
        {"file_path": "/r/a.py", "old_string": "x = 1", "new_string": "x = 2", "replace_all": True},
        {"filePath": "/r/a.py", "oldString": "x = 1", "newString": "x = 2", "replaceAll": True},
        {"path": "/r/a.py", "oldText": "x = 1", "newText": "x = 2", "replace_all": True},
    ):
        s = step(call("Edit", "file_write", inp, "ok"))
        assert (s["kind"], s["path"], s["old"], s["new"], s["replace_all"]) == (
            "edit",
            "/r/a.py",
            "x = 1",
            "x = 2",
            True,
        ), inp


def test_claude_codes_edit_also_names_its_texts_old_str_and_new_str():
    """Claude Code applies an Edit whose texts are `old_str`/`new_str`, each name on its own: Opus 5.5 wrote them for
    every Edit of a session, and `new_str` beside `old_string` in another."""
    for inp in (
        {"file_path": "/r/a.py", "old_str": "x = 1", "new_str": "x = 2"},
        {"file_path": "/r/a.py", "old_string": "x = 1", "new_str": "x = 2"},
    ):
        s = step(call("Edit", "file_write", inp, "ok"))
        assert (s["kind"], s.get("old"), s.get("new")) == ("edit", "x = 1", "x = 2"), inp


def test_several_edits_to_one_file_and_a_write():
    s = step(
        call("MultiEdit", "file_write", {"file_path": "/r/a.py", "edits": [{"old_string": "a", "new_string": "b"}]})
    )
    assert s["edits"] == [{"old": "a", "new": "b", "replace_all": False}]
    w = step(call("Write", "file_write", {"file_path": "b.md", "content": "# b\n"}))
    assert (w["kind"], w["path"], w["content"]) == ("write", "/r/b.md", "# b\n")


def test_a_refused_edit_and_a_credential_file_are_skipped():
    assert (
        step(
            call(
                "Edit",
                "file_write",
                {"file_path": "/r/a.py", "old_string": "a", "new_string": "b"},
                "The user doesn't want to proceed",
                is_error=True,
            )
        )["kind"]
        == "skip"
    )
    assert step(call("Write", "file_write", {"file_path": "/r/.env", "content": "A=1"}))["kind"] == "skip"


# --- shell -----------------------------------------------------------------------


def test_a_command_runs_at_its_recorded_time_with_its_exit_status():
    s = step(call("Bash", "shell", {"command": "python3 fix.py", "timeout": 300000}, "boom", is_error=True))
    assert (s["kind"], s["error"], s["time"], s["timeout"]) == ("shell", True, "2026-09-06 20:13:09", 600)


def test_outside_and_background_commands_are_skipped():
    assert step(call("Bash", "shell", {"command": "curl -s https://api.example.com/x"}))["kind"] == "skip"
    assert step(call("Bash", "shell", {"command": "npm run dev", "run_in_background": True}))["kind"] == "skip"


def test_a_pull_is_the_fast_forward_its_output_showed():
    s = step(call("Bash", "shell", {"command": "cd /r && git pull"}, "Updating 1a2b3c4..5d6e7f8\nFast-forward\n"))
    assert s["command"] == "cd /r && git merge -q --ff-only 5d6e7f8"


def test_a_fetch_is_taken_offline_wherever_it_is_on_the_line():
    """The sandbox has no network, so `git fetch` exits 128 and what is chained after it never runs (prod,
    2026-11-05: `git fetch -q origin && git worktree add …` lost the worktree). It becomes the driver's offline
    fetch, which moves origin's branches to where they stood then."""
    chained = step(
        call("Bash", "shell", {"command": "cd /r && git fetch -q origin && git worktree add .claude/worktrees/x -b x"})
    )
    assert chained["command"] == "cd /r && __tr_fetched ; git worktree add .claude/worktrees/x -b x"
    assert chained["fetch"] is True
    piped = step(
        call("Bash", "shell", {"command": "git -C /r fetch origin main 2>&1 | tail -3; git log -1 origin/main"})
    )
    assert piped["command"] == "__tr_fetched -C /r 2>&1 | tail -3; git log -1 origin/main"
    for other in ("git fetch-pack x", "echo 'git fetch origin'", "git log --grep fetch"):
        assert "fetch" not in step(call("Bash", "shell", {"command": other})), other


def test_only_the_part_of_a_line_that_goes_out_is_left_out():
    """A line skipped whole for one part that reaches GitHub took the rest with it (prod: `git fetch && git worktree
    add …`, `gh pr view && git merge-base …`). That part becomes `true`, as it succeeded; a heredoc it read stays its
    input, never commands."""
    s = step(call("Bash", "shell", {"command": "gh pr view 94 --json state && git merge-base --is-ancestor a b"}))
    assert s["command"] == "true ; git merge-base --is-ancestor a b"
    body = step(
        call("Bash", "shell", {"command": "gh pr comment 9 --body-file - <<'EOF'\nrm -rf src\nEOF\npython3 fix.py"})
    )
    assert body["command"] == "true <<'EOF'\nrm -rf src\nEOF\npython3 fix.py"
    assert step(call("Bash", "shell", {"command": "cd /r && gh pr list"}))["command"] == "cd /r && true"
    assert step(call("Bash", "shell", {"command": "gh pr list | head -3"}))["kind"] == "skip", "the rest only reads"
    failed = step(call("Bash", "shell", {"command": "gh pr view 9 && git status"}, "boom", is_error=True))
    assert failed["kind"] == "skip", "a line that failed: which part did isn't known"


def test_a_line_that_succeeded_runs_every_part_it_ran():
    """Its recording succeeded, so each part of `a && b && c` ran: one that fails here (a command the sandbox
    lacks) no longer stops the rest. A `cd` still does: the rest would run elsewhere."""
    s = step(
        call("Bash", "shell", {"command": "cd /r && git log -3 main && git worktree add x -b x origin/main && ls"})
    )
    assert s["command"] == "cd /r && git log -3 main ; git worktree add x -b x origin/main ; ls"
    assert s["sequenced"] is True
    for kept, why in (
        ("make || true && ./run", "with `||`, success doesn't say which side ran"),
        ("(a && b) ; c", "inside a subshell"),
        ("echo 'a && b'", "quoted"),
        ("cat <<EOF\na && b\nEOF\n", "a heredoc's body"),
        ("pushd sub && make gen", "after a pushd"),
    ):
        got = step(call("Bash", "shell", {"command": kept}))
        assert got["command"] == kept and "sequenced" not in got, why
    nested = step(call("Bash", "shell", {"command": "x=$(a && b) && python3 c.py"}))
    assert nested["command"] == "x=$(a && b) ; python3 c.py"
    failed = step(call("Bash", "shell", {"command": "a && python3 b.py"}, "boom", is_error=True))
    assert failed["command"] == "a && python3 b.py", "which part failed isn't known"


def test_only_the_lines_last_chain_is_known_to_have_run_whole():
    """A line's exit is its last chain's: in `false && printf wrong > file; true` the printf never ran, though the
    line succeeded (PR #124 review). Earlier chains keep their `&&`; so does a line whose success may be a grep's
    exit 1, which an earlier part could have given."""
    for kept, why in (
        ("false && printf wrong > file; true", "an earlier chain, before `;`"),
        ("test -f a && rm a\npython3 b.py", "an earlier chain, before a newline"),
        ("make gen && grep -n foo y.rs", "a grep's exit 1 counts as success, and `make` may have given it"),
    ):
        got = step(call("Bash", "shell", {"command": kept}))
        assert got["command"] == kept and "sequenced" not in got, why
    last = step(call("Bash", "shell", {"command": "test -f a && rm a; cd /r && git log main && python3 b.py"}))
    assert last["command"] == "test -f a && rm a; cd /r && git log main ; python3 b.py"
    background = step(call("Bash", "shell", {"command": "a && npm run dev & python3 b.py && python3 c.py"}))
    assert background["command"] == "a && npm run dev & python3 b.py ; python3 c.py", "`&` ends a chain too"
    redirected = step(call("Bash", "shell", {"command": "git log main 2>&1 && python3 b.py"}))
    assert redirected["command"] == "git log main 2>&1 ; python3 b.py", "`2>&1` is a redirection, not an `&`"


def test_a_codex_line_whose_exit_wasnt_printed_keeps_its_ands():
    s = step(codex_call("exec_command", "shell", {"cmd": "a && python3 b.py"}), CODEX)
    assert s["command"] == "a && python3 b.py"
    ran = step(codex_call("exec_command", "shell", {"cmd": "a && python3 b.py"}, "ok", exit_code=0), CODEX)
    assert ran["command"] == "a ; python3 b.py"


def test_a_line_ending_in_grep_may_exit_1_as_the_harness_counts_it():
    assert step(call("Bash", "shell", {"command": "cat x && grep -n foo y.rs"}))["ok_codes"] == [0, 1]
    assert "ok_codes" not in step(call("Bash", "shell", {"command": "grep foo y.rs | wc -l"}))


def test_the_harness_resetting_the_shell_folder_is_kept():
    assert (
        step(call("Bash", "shell", {"command": "cd /tmp && ls"}, "x\nShell cwd was reset to /r"))["cwd_after"] == "/r"
    )


def test_a_reset_is_the_harness_line_at_the_end_not_text_the_command_printed():
    """Claude Code says it put the shell back on a line of its own at the end of the result, before any note of its
    own; a file the command printed can quote the words (this code's own source does, mid-line)."""
    note = "\n[This command modified 1 file you've previously read: x.md. Call Read before editing.]"
    reset = step(call("Bash", "shell", {"command": "cd /tmp && ls"}, "x\nShell cwd was reset to /r" + note))
    assert reset["cwd_after"] == "/r"
    printed = '64:_CWD_RESET = re.compile(r"Shell cwd was reset to (\\S+)")\n'
    assert "cwd_after" not in step(call("Bash", "shell", {"command": "grep -n reset plan.py"}, printed))


def test_a_shell_that_does_not_keep_its_folder_starts_where_the_agent_says():
    """opencode runs each command in its `workdir`, else the project, and pi
    in the project: neither carries a `cd` to the next command."""
    oc = plan.Context(source="opencode", cwd="/r")
    s = step(call("bash", "shell", {"command": "ls", "workdir": "/r/sub"}), oc)
    assert (s["command"], s["cwd_after"]) == ("cd /r/sub && ls", "/r")
    assert (
        step(call("bash", "shell", {"command": "cd sub && ls"}), plan.Context(source="pi", cwd="/r"))["cwd_after"]
        == "/r"
    )
    assert "cwd_after" not in step(
        call("bash", "shell", {"command": "cd sub && ls"}), plan.Context(source="Anthropic", cwd="/r")
    )
    assert "cwd_after" not in step(call("Bash", "shell", {"command": "cd sub && ls"}))


def test_claude_code_keeps_a_lines_folder_only_when_its_main_thread_line_exits_0():
    """Claude Code runs each line as `… && eval '<line>' && pwd -P >| <file>` and starts the next where the file says,
    so a line's `cd`s stay only when the whole line exits 0 (AL-273), and a subagent's never (AL-246). A line ending
    in a grep exited 0 or 1, which the wire doesn't say: the replay's own exit decides."""
    failed = call("Bash", "shell", {"command": "cd sub && make gen"}, "make: *** [gen] Error 2", is_error=True)
    assert step(failed)["cd_kept"] == "never"
    assert step(call("Bash", "shell", {"command": "cd sub && grep -rn x . | grep -v y"}))["cd_kept"] == "exit 0"
    assert "cd_kept" not in step(call("Bash", "shell", {"command": "cd sub && make gen"}))
    assert step(call("Bash", "shell", {"command": "cd sub && make gen"}, agent="a1"))["cd_kept"] == "never"
    opencode = plan.Context(source="opencode", cwd="/r")
    assert "cd_kept" not in step(call("bash", "shell", {"command": "cd sub && make gen"}, "x", is_error=True), opencode)
    codex = step(codex_call("exec_command", "shell", {"cmd": "cd sub && make gen"}, "x", exit_code=2), CODEX)
    assert "cd_kept" not in codex


def test_credentials_are_redacted_not_skipped_and_credential_stores_are_skipped():
    script = f"python3 - <<'PY'\nopen('t.rs','w').write('let k = \"{FAKE_KEY}\";')\nPY"
    s = step(call("Bash", "shell", {"command": script}))
    assert s["kind"] == "shell" and s["redacted"]
    assert FAKE_KEY not in json.dumps(s)
    assert step(call("Bash", "shell", {"command": "cat ~/.aws/credentials"}))["kind"] == "skip"


def test_checks_are_skipped_unless_asked_for_and_a_line_keeps_what_else_it_does():
    assert step(call("Bash", "shell", {"command": "cargo test -p core"}))["kind"] == "skip"
    assert step(call("Bash", "shell", {"command": "cargo test -p core"}), checks=True)["kind"] == "shell"
    assert step(call("Bash", "shell", {"command": "chmod +x s.sh && cargo test"}))["command"] == "chmod +x s.sh ; true"
    failed = call("Bash", "shell", {"command": "chmod +x s.sh && cargo test"}, "test failed", is_error=True)
    assert step(failed)["command"] == "chmod +x s.sh && cargo test"


def test_a_check_line_still_moves_the_shell_as_its_cd_did():
    """Claude Code's shell keeps its folder from one command to the next, so a check line skipped whole took its `cd`
    with it, and every later relative path ran from the wrong folder (AL-203: `cd mining && uv run pytest … | grep`,
    then `mv crates/core/examples/x.rs …` found no file). Its `cd`s run, with any exit taken: each that starts its
    chain, and one after a check only when the recording shows the check passed (its exit 0, in the last chain).
    Claude Code keeps none when the line failed (AL-273), nor a subagent's (AL-246)."""
    moved = step(call("Bash", "shell", {"command": "cd mining && uv run pytest tests/x.py -q 2>&1 | grep -E 'passed'"}))
    assert (moved["kind"], moved["command"], moved["exit_unknown"]) == ("shell", "cd mining", True)
    for cmd, cds in (
        ("cd /r/sub && cargo test; cd .. && cargo clippy", "cd /r/sub ; cd .."),
        ("cd /r && cd sub && make test", "cd /r && cd sub"),
        ("cargo build && cd target && ls", "cd target"),
        ("cd sub && cargo test || true", "cd sub"),
    ):
        assert step(call("Bash", "shell", {"command": cmd}))["command"] == cds, cmd
    for cmd, why in (
        ("cargo test -p core", "no cd"),
        ("cd sub && cargo test &", "a chain in the background runs in a subshell"),
        ("cargo build && cd target; ls", "an earlier chain: whether the build passed isn't known"),
        ("cd sub | cargo test", "a pipeline's parts run in subshells"),
    ):
        assert step(call("Bash", "shell", {"command": cmd}))["kind"] == "skip", why
    failed = call("Bash", "shell", {"command": "cd sub && cargo build && cd target"}, "error[E0425]", is_error=True)
    assert step(failed)["kind"] == "skip", "Claude Code read no folder back after a line that failed"
    other = plan.Context(source="custom", cwd="/r")
    assert step(failed, other)["command"] == "cd sub", (
        "the build failed or passed: only the first cd is known to have run"
    )
    assert step(call("Bash", "shell", {"command": "cd sub && pytest"}, agent="a1"))["kind"] == "skip", "a subagent's"
    reset = step(call("Bash", "shell", {"command": "cd /tmp && pytest"}, "1 passed\nShell cwd was reset to /r"))
    assert (reset["command"], reset["cwd_after"]) == ("cd /tmp", "/r")
    for source in ("opencode", "pi"):
        ctx = plan.Context(source=source, cwd="/r")
        assert step(call("bash", "shell", {"command": "cd sub && cargo test"}), ctx)["kind"] == "skip", (
            f"{source} keeps no cd"
        )


def test_claude_codes_worktree_tools_make_and_leave_a_worktree():
    made = step(
        call(
            "EnterWorktree",
            "other",
            {"name": "fix"},
            "Created worktree at /r/.claude/worktrees/fix on branch worktree-fix. The session is now working in the worktree.",
        )
    )
    assert made == {
        "kind": "worktree",
        "path": "/r/.claude/worktrees/fix",
        "branch": "worktree-fix",
        "created": True,
        "base": "origin/HEAD",
    }
    assert step(
        call("ExitWorktree", "other", {"action": "remove"}, "Exited and removed worktree at /r/.claude/worktrees/fix.")
    )["remove"]


def test_enter_worktree_as_claude_code_prints_it_quotes_the_path_and_branch():
    """Prod, 2026-10-26: Claude Code puts curly quotes around both; a path taken with them is a folder nobody reads."""
    made = step(
        call(
            "EnterWorktree",
            "other",
            {"name": "deepseek-provider"},
            "Created worktree at “/r/.claude/worktrees/deepseek-provider” on branch “worktree-deepseek-provider”. "
            "The session is now working in the worktree. Use ExitWorktree to leave mid-session.",
        )
    )
    assert (made["path"], made["branch"]) == ("/r/.claude/worktrees/deepseek-provider", "worktree-deepseek-provider")


def test_enter_worktree_by_path_moves_into_one_that_exists():
    """EnterWorktree's `path`: a worktree already made (by `git worktree add`), entered, not made. Claude Code
    resolves a relative one from where its shell stands, which only the driver knows (AL-246)."""
    entered = step(call("EnterWorktree", "other", {"path": ".claude/worktrees/fix"}, "Switched to the worktree."))
    assert entered == {"kind": "worktree", "path": ".claude/worktrees/fix", "created": False}
    absolute = step(call("EnterWorktree", "other", {"path": "/r/.claude/worktrees/fix"}, "Switched to the worktree."))
    assert absolute["path"] == "/r/.claude/worktrees/fix"


def test_tools_that_touch_no_files_are_skipped():
    for name, action in (
        ("Grep", "search"),
        ("TodoWrite", "todo"),
        ("Agent", "task_spawn"),
        ("mcp__linear__getIssue", "mcp_call"),
    ):
        assert step(call(name, action, {}))["kind"] == "skip", name


def test_a_commands_timeout_follows_how_long_it_took_when_recorded():
    steps = [
        {"kind": "shell", "agent": "main", "time": "2026-09-07 12:43:33", "timeout": 360},
        {"kind": "shell", "agent": "main", "time": "2026-09-07 12:43:33", "timeout": 360},
        {"kind": "shell", "agent": "sub", "time": "2026-09-07 12:43:35", "timeout": 360},
        {"kind": "shell", "agent": "main", "time": "2026-09-07 12:43:40", "timeout": 360},
        {"kind": "shell", "agent": "main", "time": "2026-09-07 12:53:40", "timeout": 600},
        {"kind": "shell", "agent": "main", "time": "2026-09-07 13:30:00", "timeout": 360},
    ]
    plan.cap_timeouts(steps)
    assert [s["timeout"] for s in steps] == [60, 60, 360, 360, 600, 360]


# --- where the tree stood ---------------------------------------------------------

DAY = lambda n: 1_700_000_000 + n * 86400


def tiny_repo(tmp_path):
    """A file at v1 (day 1), v2 (day 3), v3 (day 5)."""
    d = tmp_path / "repo"
    d.mkdir()

    def git(*a, when=None):
        env = {
            **os.environ,
            **({"GIT_AUTHOR_DATE": f"{when} +0000", "GIT_COMMITTER_DATE": f"{when} +0000"} if when else {}),
        }
        return subprocess.run(["git", "-C", str(d), *a], capture_output=True, text=True, check=True, env=env).stdout

    git("init", "-q", "-b", "main")
    git("config", "user.email", "t@t")
    git("config", "user.name", "t")
    commits = []
    for n, v in ((1, "v1"), (3, "v2"), (5, "v3")):
        (d / "a.py").write_text(f"x = '{v}'\n")
        (d / "b.py").write_text("unchanged\n")
        git("add", "-A")
        git("commit", "-qm", v, when=DAY(n))
        commits.append(git("rev-parse", "HEAD").strip())
    return Mirror(d), commits


def read(rel, content, day):
    when = datetime.fromtimestamp(DAY(day), UTC).strftime("%Y-%m-%d %H:%M:%S")
    return {"kind": "read", "path": f"/r/{rel}", "content": content, "start": 1, "lines": 1, "time": when}


def test_a_stale_checkout_and_a_later_pull_are_found(tmp_path):
    repo, commits = tiny_repo(tmp_path)
    steps = [
        read("a.py", "x = 'v1'", 4),
        {"kind": "shell", "command": "ls"},
        read("b.py", "unchanged", 4.5),
        read("a.py", "x = 'v3'", 6),
    ]
    probes = plan.probes(steps, "/r", ["/r"])
    assert [p["step"] for p in probes] == [0, 2, 3]
    assert plan.anchors(repo, probes, c0=commits[1], started=DAY(4)) == [(0, commits[0]), (3, commits[2])]


def test_the_assumed_commit_stays_when_the_reads_fit_it(tmp_path):
    repo, commits = tiny_repo(tmp_path)
    probes = plan.probes([read("b.py", "unchanged", 4)], "/r", ["/r"])
    assert plan.anchors(repo, probes, c0=commits[1], started=DAY(4)) == [(0, commits[1])]


def test_a_commit_written_after_the_read_is_not_where_the_tree_was(tmp_path):
    repo, commits = tiny_repo(tmp_path)
    probes = plan.probes([read("a.py", "x = 'v3'", 4)], "/r", ["/r"])
    assert plan.anchors(repo, probes, c0=commits[1], started=DAY(4)) == []


def test_files_the_session_wrote_or_a_command_named_are_no_evidence():
    steps = [
        {"kind": "edit", "path": "/r/a.py", "old": "1", "new": "2"},
        read("a.py", "x = 'v1'", 4),
        {"kind": "shell", "command": "sed -i '' s/x/y/ b.py"},
        read("b.py", "unchanged", 4),
    ]
    assert plan.probes(steps, "/r", ["/r"]) == []


def test_a_commands_own_output_shows_where_the_branches_it_names_stood(tmp_path):
    """A branch GitHub deleted after the session is in no mirror's listing, but the session's output often says where
    it stood: what a worktree add checked out, a rev-parse, a log's first line, `git branch -v`, `git worktree list`."""
    repo, (a, b, c) = tiny_repo(tmp_path)
    shown = lambda cmd, out: plan.shown_refs(cmd, out, repo)
    made = f"Preparing worktree (checking out 'fix')\nHEAD is now at {b[:7]} v2\n"
    assert shown("cd /r && git worktree add .claude/worktrees/fix fix", made) == {"refs/heads/fix": b}
    tracked = f"Preparing worktree (new branch 'fix')\nbranch 'fix' set up to track 'origin/fix'.\nHEAD is now at {b[:7]} v2\n"
    assert shown("git worktree add ../wt fix", tracked) == {"refs/remotes/origin/fix": b}, "git made it from origin's"
    assert shown("git worktree add wt fix 2>&1 | tail -1", f"HEAD is now at {b[:7]} v2\n") == {"refs/heads/fix": b}
    assert shown("git worktree add -B fix wt origin/fix", f"HEAD is now at {c[:7]} v3\n") == {
        "refs/remotes/origin/fix": c
    }, "where it was made from"
    assert shown("git log --oneline -2 fix; git rev-parse fix origin/fix", f"{b[:7]} v2\n{a[:7]} v1\n{b}\n{c}\n") == {
        "refs/heads/fix": b,
        "refs/remotes/origin/fix": c,
    }
    fetched = f'{{"number":7}}\n{c[:7]} v3\n{b[:7]} v2\n\n{a[:7]} v1\n'
    assert shown("git fetch -q && gh pr list; git log --oneline origin/fix -12; echo; git log -1 main", fetched) == {
        "refs/remotes/origin/fix": c
    }, "the first git command on the line that prints commits is the log's"
    assert shown("git log -1 --format=%H fix 2>/dev/null", f"{b}\n") == {"refs/heads/fix": b}
    assert shown("git branch -a | grep fix; git log --oneline origin/fix -2", f"  fix\n{c[:7]} v3\n{b[:7]} v2\n") == {
        "refs/remotes/origin/fix": c
    }, "a branch listing without -v prints no commits"
    branches = (
        f"* main {a[:7]} v1\n  fix  {b[:7]} v2\n  remotes/origin/fix {c[:7]} v3\n  remotes/origin/HEAD -> origin/main\n"
    )
    assert shown("git branch -av", branches) == {
        "refs/heads/main": a,
        "refs/heads/fix": b,
        "refs/remotes/origin/fix": c,
    }
    listed = f"/r                        {a[:7]} [main]\n/r/.claude/worktrees/fix  {b[:7]} [fix]\n/r/x  {c[:7]} (detached HEAD)\n"
    assert shown("git worktree list", listed) == {"refs/heads/main": a, "refs/heads/fix": b}


def test_output_that_doesnt_say_whose_commit_it_shows_is_no_evidence(tmp_path):
    repo, (a, b, c) = tiny_repo(tmp_path)
    shown = lambda cmd, out: plan.shown_refs(cmd, out, repo)
    assert shown("git log --oneline fix | tail -1", f"{a[:7]} v1\n") == {}, "the oldest, not the tip"
    assert shown("git log --oneline --author=t -1 fix", f"{a[:7]} v1\n") == {}, "a filter: not the tip"
    assert shown("git log --oneline main..fix", f"{b[:7]} v2\n") == {}, "a range"
    assert shown("git show -s HEAD; git log --oneline -1 fix", f"commit {a}\n\n    v1\n{b[:7]} v2\n") == {}, (
        "an earlier command printed a commit first"
    )
    assert shown("git log --oneline -1 fix > log.txt", "") == {}
    assert shown("git rev-parse fix origin/fix", f"{b}\nfatal: ambiguous argument 'origin/fix'\n") == {}, (
        "a name that didn't resolve: which line is whose"
    )
    assert shown("git rev-parse --abbrev-ref HEAD", "main\n") == {}
    assert shown("git log --oneline -1 fix", "0123456 not a commit here\n") == {}, "a commit the mirror lacks"
    assert shown("git worktree add -q wt fix && git reset --hard HEAD~1", f"HEAD is now at {a[:7]} v1\n") == {}, (
        "the reset's"
    )
    assert shown("git branch -a", "  fix\n  remotes/origin/fix\n") == {}, "no commits"


def test_a_commit_the_session_made_carries_the_tree_to_check(tmp_path):
    repo, commits = tiny_repo(tmp_path)
    ctx = plan.Context(source="claude-code", cwd="/r", repo=repo)
    s = step(
        call("Bash", "shell", {"command": "git commit -am v3"}, f"[main {commits[2][:7]}] v3\n 1 file changed"), ctx
    )
    tree = repo.git("rev-parse", f"{commits[2]}^{{tree}}").strip()
    assert (s["expect_commit"], s["expect_tree"]) == (commits[2], tree)


def test_a_quiet_commit_is_read_from_the_log_of_head_after_it(tmp_path):
    """`git commit -q … && git log --oneline -3` prints no `[branch sha]` line, so the commit is the log's first line
    (every commit of session 7124b71a, 2026-11-02). Only a log of HEAD, after the line's one commit, in the same
    repo, with no command before it printing commits."""
    repo, (a, b, c) = tiny_repo(tmp_path)
    ctx = plan.Context(source="claude-code", cwd="/r", repo=repo)
    made = lambda cmd, out: step(call("Bash", "shell", {"command": cmd}, out), ctx).get("expect_commit")
    log = f"{c[:7]} v3\n{b[:7]} v2\n"
    assert made("cd /r/wt && git commit -q -F /tmp/m.txt && git log --oneline -3", log) == c
    assert made("git add -A && git status --short && git commit -qm v3 && git log --oneline -2", f"A  a.py\n{log}") == c
    assert made("git commit -qm v3 && git log -1 --format=%H HEAD && git push -q origin main", f"{c}\n") == c
    assert made("git -C wt commit -qm v3 && git -C wt log --oneline -1", log) == c
    assert made("git log --oneline -1 && git commit -qm v3", log) is None, "the log ran before the commit"
    assert made("git commit -qm v2 && git commit -qm v3 && git log --oneline -1", log) is None, "two commits"
    assert made("git commit -qm v3 && git log --oneline -1 fix", log) is None, "another branch's log"
    assert made("git commit -qm v3 && git reset -q --soft HEAD~1 && git log --oneline -1", log) is None, "HEAD moved"
    assert made("git commit -qm v3 && git log --oneline -3 | tail -1", log) is None, "not the log's first line"
    assert made("git commit -qm v3 && cd ../other && git log --oneline -1", log) is None, "another repo's log"
    assert made("git -C a commit -qm v3 && git -C b log --oneline -1", log) is None, "another repo's log"


def test_a_push_moves_origin_as_the_push_did():
    """`git push` was `true`, so the origin/<branch> a push made never existed in the replay: `git show
    origin/benchmarks-ui-blobs:…` worked in the session and not in its sandbox (7124b71a). A push becomes the driver's
    offline push, which moves origin's branch to what was pushed, as a push that succeeded does. Another remote, a
    push of every branch or tag, a dry run, or one whose output shows it failed stays `true`."""
    cmd = lambda c, out="": step(call("Bash", "shell", {"command": c}, out))["command"]
    assert cmd("git push -q -u origin fix 2>&1 | grep -v '^remote:' | tail -1") == (
        "__tr_pushed -u fix 2>&1 | grep -v '^remote:' | tail -1"
    )
    assert cmd("git -C /r/wt push --force-with-lease origin HEAD:fix") == "__tr_pushed -C /r/wt HEAD:fix"
    assert cmd("git commit -qm x && git push") == "git commit -qm x ; __tr_pushed"
    assert cmd("git push origin --delete fix") == "__tr_pushed -d fix"
    assert cmd("git push -fu origin fix") == "__tr_pushed -u fix"
    for other in ("upstream fix", "--tags", "--all origin", "--dry-run origin fix", "https://github.com/a/b fix"):
        assert cmd(f"cd /r && git push {other}") == "cd /r && true", other
    rejected = (
        " ! [rejected]        fix -> fix (non-fast-forward)\nerror: failed to push some refs to 'github.com:a/b'\n"
    )
    assert cmd("cd /r && git push origin fix; git status", rejected) == "cd /r && true; git status"


# --- a task's plan -----------------------------------------------------------------

from tuneloop_mining.session import Document  # noqa: E402
from tuneloop_mining.start import Checkout  # noqa: E402


def at(second):
    return f"2026-10-29T10:00:{second:02d}.000Z"


def raw_call(id, name, action, inp, raw="", second=0):
    return {"id": id, "name": name, "action": action, "input": inp, "result": {"raw": raw}, "ts": at(second)}


def session(calls, events, source="claude-code", subagents=()):
    return Document(
        {
            "source": source,
            "sessionId": "s",
            "startedAt": at(0),
            "git": {},
            "project": {},
            "events": events,
            "toolCalls": calls,
            "subagents": list(subagents),
        }
    )


def user(request_id, second, agent=None):
    e = {"kind": "user", "requestId": request_id, "ts": at(second), "blocks": []}
    return {**e, "agentId": agent} if agent else e


def said(id, second, agent=None):
    e = {"kind": "assistant", "ts": at(second), "blocks": [{"type": "tool_use", "id": id}]}
    return {**e, "agentId": agent} if agent else e


def checkout(repo_mirror, commit):
    return Checkout(
        path="/r",
        cwd="/r",
        repo="acme/r",
        commit=commit,
        branch="main",
        home=None,
        how="test",
        guessed=False,
        mirror=repo_mirror,
    )


def test_a_tasks_plan_replays_what_came_before_it_then_its_own_calls(tmp_path):
    repo, commits = tiny_repo(tmp_path)
    doc = session(
        [
            raw_call("c1", "Bash", "shell", {"command": "ls"}, "a.py", 2),
            raw_call("c2", "Write", "file_write", {"file_path": "/r/n.md", "content": "n\n"}, "ok", 12),
        ],
        [user("r1", 1), said("c1", 2), user("r2", 10), said("c2", 12)],
    )
    span = doc.span("main", "r2", "r2", {"r1", "r2"})
    p = plan.build_plan(doc, span, checkout(repo, commits[1]))
    assert [(s["n"], s["kind"], s["agent"], s["turn"]) for s in p["before"]] == [(0, "shell", "main", 1)]
    assert [(s["n"], s["kind"], s["turn"]) for s in p["task"]] == [(1, "write", 2)]
    assert p["checkouts"] == [{"path": "/r", "repo": "acme/r", "remove": False, "reset_to": commits[1], "empty": False}]
    assert (p["cwd"], p["home"], p["task_checkout"], p["base"]) == ("/r", "/r", "/r", commits[1])
    assert p["started"] == int(unix(at(10)))
    assert p["needs"] == [commits[1]]


def test_a_claude_code_plan_runs_zsh_with_claude_codes_options(tmp_path):
    """Claude Code's wrapper sets these and leaves `nomatch` on (2.1.326), so a glob that matches nothing fails a
    line as it did on the developer's machine (AL-273). Another harness's plan names none: the driver keeps its own."""
    repo, commits = tiny_repo(tmp_path)
    calls, events = [raw_call("c1", "Bash", "shell", {"command": "ls"}, "a.py", 2)], [user("r1", 1), said("c1", 2)]
    cc = session(calls, events)
    options = plan.build_plan(cc, cc.span("main", "r1", "r1", {"r1"}), checkout(repo, commits[1]))["zsh_options"]
    assert options == "NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL NO_BRACE_CCL NO_MAGIC_EQUAL_SUBST"
    oc = session(calls, events, source="opencode")
    assert "zsh_options" not in plan.build_plan(oc, oc.span("main", "r1", "r1", {"r1"}), checkout(repo, commits[1]))


def test_a_read_that_fits_a_later_commit_is_where_the_tree_moved(tmp_path):
    """The developer pulled in their own terminal: the session's reads show
    it, and the replay moves the checkout there before that read."""
    repo, commits = tiny_repo(tmp_path)
    when = lambda day: datetime.fromtimestamp(DAY(day), UTC).isoformat().replace("+00:00", "Z")
    doc = Document(
        {
            "source": "claude-code",
            "sessionId": "s",
            "startedAt": when(4),
            "git": {},
            "project": {},
            "events": [user("r1", 0), user("r2", 59)],
            "toolCalls": [
                {
                    "id": "c1",
                    "name": "Read",
                    "action": "file_read",
                    "input": {"file_path": "/r/a.py"},
                    "result": {"raw": "1\tx = 'v2'\n"},
                    "ts": when(4),
                },
                {
                    "id": "c2",
                    "name": "Read",
                    "action": "file_read",
                    "input": {"file_path": "/r/a.py"},
                    "result": {"raw": "1\tx = 'v3'\n"},
                    "ts": when(6),
                },
            ],
        }
    )
    doc.events = [{**user("r1", 0), "ts": when(3.9)}, {**user("r2", 0), "ts": when(7)}]
    p = plan.build_plan(doc, doc.span("main", "r2", "r2", {"r1", "r2"}), checkout(repo, commits[1]))
    assert [s["kind"] for s in p["before"]] == ["read", "move", "read"]
    assert p["before"][1]["to"] == commits[2]
    assert set(p["needs"]) == {commits[1], commits[2]}


def test_a_fetch_brings_origin_where_it_stood_then_and_never_past_the_tasks_start(tmp_path):
    """Commits a fetch brought go in for the replay (`needs`); one in the task brings nothing from after the task
    began: the candidate starts from the snapshot, and must not find its own future there."""
    repo, commits = tiny_repo(tmp_path)  # main at days 1, 3 and 5
    when = lambda day: datetime.fromtimestamp(DAY(day), UTC).isoformat().replace("+00:00", "Z")
    fetch = lambda id, day: {
        "id": id,
        "name": "Bash",
        "action": "shell",
        "input": {"command": "git fetch -q origin && git log -1 origin/main"},
        "result": {"raw": "abc"},
        "ts": when(day),
    }
    doc = Document(
        {
            "source": "claude-code",
            "sessionId": "s",
            "startedAt": when(2),
            "git": {},
            "project": {},
            "events": [],
            "toolCalls": [fetch("c1", 4), fetch("c2", 6)],
        }
    )
    doc.events = [{**user("r1", 0), "ts": when(2)}, {**user("r2", 0), "ts": when(4.5)}]
    p = plan.build_plan(doc, doc.span("main", "r2", "r2", {"r1", "r2"}), checkout(repo, commits[0]))
    assert p["before"][0]["fetch_tips"] == {"main": commits[1]}
    assert p["task"][0]["fetch_tips"] == {"main": commits[1]}, "day 5's commit came after the task began"
    assert commits[1] in p["needs"] and commits[2] not in p["needs"]


def test_a_sessions_reference_fetches_origin_where_it_stood_at_each_call(tmp_path):
    """A session's reference (a study's prep) is the session's own calls, replayed: a fetch late in a day-long
    session brings what was merged meanwhile, often the session's own pull requests, and a worktree made from
    origin/main then starts there (a6f94d73, PR #147, 2026-11-10). So does a pull's fast-forward. The candidate's
    plan of the same session keeps the clamp: it starts from the snapshot and must not find its own future."""
    repo, commits = tiny_repo(tmp_path)  # main at days 1, 3 and 5
    when = lambda day: datetime.fromtimestamp(DAY(day), UTC).isoformat().replace("+00:00", "Z")
    call = lambda id, day, command, result: {
        "id": id,
        "name": "Bash",
        "action": "shell",
        "input": {"command": command},
        "result": {"raw": result},
        "ts": when(day),
    }
    doc = Document(
        {
            "source": "claude-code",
            "sessionId": "s",
            "startedAt": when(2),
            "git": {},
            "project": {},
            "events": [],
            "toolCalls": [
                call("c1", 4, "git fetch -q origin && git worktree add -q -b pages ../pages origin/main", ""),
                call("c2", 6, "git pull --ff-only", f"Updating {commits[1][:7]}..{commits[2][:7]}\nFast-forward\n"),
            ],
        }
    )
    doc.events = [{**user("r1", 0), "ts": when(2)}, {**user("r2", 0), "ts": when(5.5)}]
    span = doc.span("main", "r1", "r2", {"r1", "r2"})
    ref = plan.build_plan(doc, span, checkout(repo, commits[0]), skip=True, reference=True)
    assert ref["task"][0]["fetch_tips"] == {"main": commits[1]}
    assert ref["task"][1]["fast_forward"] == commits[2][:7]
    assert {commits[1], commits[2]} <= set(ref["needs"])
    cand = plan.build_plan(doc, span, checkout(repo, commits[0]), skip=True)
    assert cand["task"][0]["fetch_tips"] == {"main": commits[0]}, "as of the session's start"
    assert commits[1] not in cand["needs"] and commits[2] not in cand["needs"]


def test_a_branch_deleted_since_is_made_where_the_sessions_output_showed_it(tmp_path):
    """GitHub deleted `fix` after its pull request merged, so the mirror lists no such branch, but the session's own
    output said where it stood: its origin/fix moves there with the fetch the output came after; a ref shown before
    any fetch goes on each command that names the branch, for the driver to make where the sandbox lacks it. Never
    a commit dated after the task began."""
    repo, (a, b, c) = tiny_repo(tmp_path)  # main at days 1, 3 and 5; no `fix` in the mirror
    when = lambda day: datetime.fromtimestamp(DAY(day), UTC).isoformat().replace("+00:00", "Z")
    bash = lambda id, day, command, out: {
        "id": id,
        "name": "Bash",
        "action": "shell",
        "input": {"command": command},
        "result": {"raw": out},
        "ts": when(day),
    }
    doc = Document(
        {
            "source": "claude-code",
            "sessionId": "s",
            "startedAt": when(2),
            "git": {},
            "project": {},
            "events": [],
            "toolCalls": [
                bash("c0", 2.1, "git rev-parse origin/fix", f"{a}\n"),
                bash("c1", 3.5, "git fetch -q origin && git log --oneline origin/fix -3", f"{b[:7]} v2\n{a[:7]} v1\n"),
                bash("c2", 3.6, "cd .claude/worktrees/fix && ls", "a.py\n"),
                bash(
                    "c3",
                    3.7,
                    "git worktree add .claude/worktrees/fix fix",
                    f"Preparing worktree (checking out 'fix')\nHEAD is now at {b[:7]} v2\n",
                ),
                bash("c4", 4.6, "git -C .claude/worktrees/fix log --oneline -1 fix", f"{c[:7]} v3\n"),
                bash("c5", 4.7, "git log --oneline -1 fix", f"{c[:7]} v3\n"),
            ],
        }
    )
    doc.events = [{**user("r1", 0), "ts": when(2)}, {**user("r2", 0), "ts": when(4.5)}]
    p = plan.build_plan(doc, doc.span("main", "r2", "r2", {"r1", "r2"}), checkout(repo, a))
    c0, c1, c2, c3 = p["before"]
    assert c0["refs"] == {"refs/remotes/origin/fix": a}, "before any fetch: made if the sandbox lacks it"
    assert c1["fetch_tips"] == {"main": b, "fix": b}, "the fetch brought it there"
    assert "refs" not in c2, "no git command on the line names it, only a path"
    assert c3["refs"] == {"refs/remotes/origin/fix": b, "refs/heads/fix": b}, "where the latest output had them"
    assert [t.get("refs") for t in p["task"]] == [{"refs/remotes/origin/fix": b, "refs/heads/fix": b}] * 2, (
        "day 5's commit came after the task began"
    )
    assert {a, b} <= set(p["needs"]) and c not in p["needs"]


def test_a_commit_before_the_task_keeps_its_recorded_hash_and_one_in_the_task_does_not(tmp_path):
    """The replay's own commit has another hash (its author, its time), so one the history names didn't resolve in
    the sandbox (`git show c021624`). A commit the session made before the task is taken as recorded (`adopt`) and
    the pack brings it (`needs`). The task's own never: the candidate's sandbox must not hold them."""
    repo, (a, b, c) = tiny_repo(tmp_path)
    when = lambda day: datetime.fromtimestamp(DAY(day), UTC).isoformat().replace("+00:00", "Z")
    bash = lambda id, day, command, out: {
        "id": id,
        "name": "Bash",
        "action": "shell",
        "input": {"command": command},
        "result": {"raw": out},
        "ts": when(day),
    }
    doc = Document(
        {
            "source": "claude-code",
            "sessionId": "s",
            "startedAt": when(2),
            "git": {},
            "project": {},
            "events": [],
            "toolCalls": [
                bash("c1", 3.5, "git commit -q -m v2 && git log --oneline -1", f"{b[:7]} v2\n"),
                bash("c2", 5.5, "git commit -q -m v3 && git log --oneline -1", f"{c[:7]} v3\n"),
            ],
        }
    )
    doc.events = [{**user("r1", 0), "ts": when(2)}, {**user("r2", 0), "ts": when(4.5)}]
    p = plan.build_plan(doc, doc.span("main", "r2", "r2", {"r1", "r2"}), checkout(repo, a))
    (before,), (task,) = p["before"], p["task"]
    assert (before["expect_commit"], before.get("adopt")) == (b, True)
    assert task["expect_commit"] == c and "adopt" not in task
    assert b in p["needs"] and c not in p["needs"]


def test_tasks_the_wire_cant_place_are_dropped_with_why(tmp_path):
    repo, commits = tiny_repo(tmp_path)
    isolated = session(
        [
            raw_call("c1", "Agent", "task_spawn", {"isolation": "worktree"}, "done", 2),
            raw_call("c2", "Write", "file_write", {"file_path": "/r/x", "content": ""}, "ok", 3),
        ],
        [user("r1", 1), said("c1", 2), said("c2", 3, agent="ag1"), user("r2", 9)],
        subagents=[{"agentId": "ag1", "toolUseId": "c1"}],
    )
    assert (
        "worktree of its own"
        in plan.build_plan(isolated, isolated.span("ag1", "x", "x", set()), checkout(repo, commits[0]))["drop"]
    )
    later = plan.build_plan(isolated, isolated.span("main", "r2", "r2", {"r1", "r2"}), checkout(repo, commits[0]))
    assert [s["tool"] for s in later["before"]] == ["Agent"], "its own worktree's edits stay off the checkout"


def test_a_whole_session_leaves_out_an_isolated_subagents_calls_and_says_so(tmp_path):
    """A study's session (`skip`): the whole main thread is the task, so a subagent in a worktree of its own is in
    it. Its calls are left out and listed, and the rest replays."""
    repo, commits = tiny_repo(tmp_path)
    doc = session(
        [
            raw_call("c1", "Agent", "task_spawn", {"isolation": "worktree"}, "done", 2),
            raw_call("c2", "Write", "file_write", {"file_path": "/r/x", "content": ""}, "ok", 3),
            raw_call("c3", "Write", "file_write", {"file_path": "/r/y", "content": "y\n"}, "ok", 4),
        ],
        [user("r1", 1), said("c1", 2), said("c2", 3, agent="ag1"), said("c3", 4)],
        subagents=[{"agentId": "ag1", "toolUseId": "c1"}],
    )
    p = plan.build_plan(doc, doc.span("main", "r1", "r1", {"r1"}), checkout(repo, commits[0]), skip=True)
    assert "drop" not in p
    assert [(s["tool"], s.get("path")) for s in p["task"]] == [("Agent", None), ("Write", "/r/y")]
    assert p["skipped"] == [
        {
            "turn": 1,
            "agent": "ag1",
            "tool": "Write",
            "why": "a subagent in a worktree of its own, which the wire doesn't place",
        }
    ]


# --- Codex: the calls in its `exec` programs ---------------------------------

CODEX = plan.Context(source="codex", cwd="/r")


def codex_call(name, action, inp, result="", exit_code=None, polled=False, left_running=False, is_error=None):
    is_error = bool(exit_code) if is_error is None else is_error
    return Call(
        id="e1:0",
        name=name,
        action=action,
        input=inp,
        result=result,
        is_error=is_error,
        ts=WHEN,
        agent=None,
        order=0,
        parent="e1",
        exit_code=exit_code,
        polled=polled,
        left_running=left_running,
    )


def test_a_codex_command_is_its_cmd_run_in_its_workdir_in_a_fresh_shell():
    s = step(codex_call("exec_command", "shell", {"cmd": "make gen", "workdir": "/r/sub"}, "ok\n", exit_code=0), CODEX)
    assert (s["kind"], s["command"], s["error"], s["cwd_after"]) == ("shell", "cd /r/sub && make gen", False, "/r")
    assert "exit_unknown" not in s


def test_a_codex_command_whose_exit_wasnt_printed_takes_any_exit():
    assert step(codex_call("exec_command", "shell", {"cmd": "make gen"}), CODEX)["exit_unknown"] is True
    # One its output says failed (a refused approval) is replayed as failed, as a refused Bash is.
    refused = step(
        codex_call("exec_command", "shell", {"cmd": "make gen"}, "exec_command failed: Rejected", is_error=True), CODEX
    )
    assert (refused["error"], "exit_unknown" in refused) == (True, False)


def test_a_codex_command_left_running_is_not_rerun_and_one_polled_to_its_end_keeps_its_time():
    assert step(codex_call("exec_command", "shell", {"cmd": "npm run dev"}, left_running=True), CODEX)["kind"] == "skip"
    polled = step(codex_call("exec_command", "shell", {"cmd": "make all"}, exit_code=0, polled=True), CODEX)
    steps = [{**polled, "agent": "main"}, {"kind": "skip", "agent": "main", "time": plan.when(WHEN + 2)}]
    plan.cap_timeouts(steps)
    assert steps[0]["timeout"] == polled["timeout"], "the poll two seconds on is not how long it took"
    poll = step(codex_call("write_stdin", "other", {"session_id": 42, "chars": ""}, "ok\n", exit_code=0), CODEX)
    assert poll["kind"] == "skip"


def test_a_codex_task_is_dropped_only_for_a_call_its_replay_cant_read(tmp_path):
    repo, commits = tiny_repo(tmp_path)

    def planned(*calls):
        made = [
            {**raw_call(id, name, action, inp, "", 2), **({"parentId": "e1"} if ":" in id else {})}
            for id, name, action, inp in calls
        ]
        doc = session(made, [user("r1", 1), said("e1", 2)], source="codex")
        return plan.build_plan(doc, doc.span("main", "r1", "r1", {"r1"}), checkout(repo, commits[0]))

    opaque = {"_raw": "{cmd}"}
    for name in ("exec_command", "apply_patch", "write_stdin"):  # its program isn't in the events: nothing to run
        assert name in planned(("e1:0", name, "other", opaque))["drop"], name
    assert "frobnicate" in planned(("e1:0", "frobnicate", "other", {"x": 1}))["drop"], "a tool the replay doesn't know"
    whole = planned(("e1", "exec", "other", "text(await tools.exec_command({cmd: `make ${x}`}))"))
    assert "drop" not in whole, "a program the rebuild left whole is run whole"
    assert whole["task"][0]["kind"] == "program"
    typed = planned(("e1:0", "write_stdin", "other", {"session_id": 42, "chars": "echo new > a.txt\n"}))
    assert "input" in typed["drop"], "what it typed into a running command is not replayed"
    # A Ctrl-C to a running command (prod, 2026-11-05: a `cargo test`): the driver ends each command with its step.
    interrupted = planned(("e1:0", "write_stdin", "other", {"session_id": 42, "chars": "\u0003"}))
    assert "drop" not in interrupted
    assert interrupted["task"][0]["kind"] == "skip"
    # A skill's SKILL.md read: the rebuild names the call after the skill. It runs as the command it is, so what
    # else that command did runs too (prod: `git status --short\ngit worktree list\ncat …/SKILL.md`).
    skill = planned(
        ("e1:0", "tdd", "skill", {"cmd": "cat /h/.agents/skills/tdd/SKILL.md"}),
        ("e1:1", "write_stdin", "other", {"session_id": 42, "chars": ""}),
    )
    assert "drop" not in skill
    chained = planned(("e1:0", "tdd", "skill", {"cmd": "cat /h/.agents/skills/tdd/SKILL.md; printf new > a.py"}))
    assert "drop" not in chained
    assert (chained["task"][0]["kind"], chained["task"][0]["command"]) == (
        "shell",
        "cat /h/.agents/skills/tdd/SKILL.md; printf new > a.py",
    )
    redirected = planned(("e1:0", "tdd", "skill", {"cmd": "cat /h/.agents/skills/tdd/SKILL.md > notes.md"}))
    assert redirected["task"][0]["kind"] == "shell"
    # What the replay takes without writing: a spawn (its subagent's calls are replayed), and the like.
    spawned = planned(("e1:0", "spawn_agent", "task_spawn", {"task_name": "audit", "prompt": "Audit it."}))
    assert "drop" not in spawned
    kept = planned(("e1:0", "mcp__docs__search", "mcp_call", opaque), ("e1:1", "exec_command", "shell", {"cmd": "ls"}))
    assert "drop" not in kept
    assert [s["kind"] for s in kept["task"]] == ["skip", "shell"]


def test_a_codex_program_the_reader_cant_read_is_run_whole(tmp_path):
    """Prod, 2026-11-05: a review payload built in code and written with apply_patch (`content.split(…)`), which
    the rebuild can only keep as written. The driver runs such a program in node and takes its tools one by one."""
    repo, commits = tiny_repo(tmp_path)
    program = (
        "const content = JSON.stringify({a: 1})\n"
        'text(await tools.apply_patch("*** Begin Patch\\n*** Add File: /tmp/p.json\\n+" + content + "\\n*** End Patch"))\n'
        'text(await tools.exec_command({cmd: "ls"}))\n'
    )
    made = [
        {**raw_call("e1:0", "apply_patch", "other", {"_raw": '"*** Begin Patch" + content'}, "", 2), "parentId": "e1"},
        {**raw_call("e1:1", "exec_command", "shell", {"cmd": "ls"}, "", 2), "parentId": "e1"},
        raw_call("e2", "exec_command", "shell", {"cmd": "ls"}, "", 3),
    ]
    events = [
        user("r1", 1),
        {
            "kind": "assistant",
            "ts": at(2),
            "blocks": [{"type": "tool_use", "id": "e1", "name": "exec", "input": program}],
        },
        said("e2", 3),
    ]
    doc = session(made, events, source="codex")
    p = plan.build_plan(doc, doc.span("main", "r1", "r1", {"r1"}), checkout(repo, commits[0]))
    assert "drop" not in p
    assert [s["kind"] for s in p["task"]] == ["program", "shell"], "the program's calls are one step"
    run = p["task"][0]
    assert (run["source"], run["tool"], run["cwd"], run["cwd_after"]) == (program, "exec", "/r", "/r")
    assert [c["tool"] for c in run["calls"]] == ["apply_patch", "exec_command"], "what it recorded, in order"


def test_each_step_names_the_call_it_replays_and_a_program_run_whole_its_exec(tmp_path):
    """A reference line's step charges the block its call is in (docs/internal/artifacts.md §5), which the control plane keys
    by the document's call id (`block_tool`): each step carries it, a program's the exec call it ran whole."""
    repo, commits = tiny_repo(tmp_path)
    doc = session(
        [
            raw_call("c1", "Bash", "shell", {"command": "ls"}, "a.py", 2),
            raw_call("c2", "Write", "file_write", {"file_path": "/r/n.md", "content": "n\n"}, "ok", 12),
        ],
        [user("r1", 1), said("c1", 2), user("r2", 10), said("c2", 12)],
    )
    p = plan.build_plan(doc, doc.span("main", "r2", "r2", {"r1", "r2"}), checkout(repo, commits[1]))
    assert [s["call"] for s in p["before"] + p["task"]] == ["c1", "c2"]
    made = [
        {**raw_call("e1:0", "exec_command", "shell", {"_raw": '{cmd: "l" + s}'}, "", 2), "parentId": "e1"},
        raw_call("e2", "exec_command", "shell", {"cmd": "ls"}, "", 3),
    ]
    program = 'const s = "s"\ntext(await tools.exec_command({cmd: "l" + s}))\n'
    events = [
        user("r1", 1),
        {
            "kind": "assistant",
            "ts": at(2),
            "blocks": [{"type": "tool_use", "id": "e1", "name": "exec", "input": program}],
        },
        said("e2", 3),
    ]
    doc = session(made, events, source="codex")
    p = plan.build_plan(doc, doc.span("main", "r1", "r1", {"r1"}), checkout(repo, commits[0]))
    assert [(s["kind"], s["call"]) for s in p["task"]] == [("program", "e1"), ("shell", "e2")]


def test_a_codex_program_run_whole_that_types_into_a_command_is_still_dropped(tmp_path):
    """A program run whole skipped the planner's refusals, and the driver types nothing into a running command: what
    it typed was lost without a trace (PR #124 review). A poll (no input) and a Ctrl-C still run."""
    repo, commits = tiny_repo(tmp_path)

    def planned(*children, whole=None):
        made = [{**raw_call(id, name, action, inp, "", 2), "parentId": "e1"} for id, name, action, inp in children]
        if whole:
            made.append(raw_call("e2", "exec", "other", whole, "", 3))
        source = "text(await tools.exec_command({cmd: x}))"
        events = [
            user("r1", 1),
            {
                "kind": "assistant",
                "ts": at(2),
                "blocks": [{"type": "tool_use", "id": "e1", "name": "exec", "input": source}],
            },
            said("e2", 3),
        ]
        doc = session(made, events, source="codex")
        return plan.build_plan(doc, doc.span("main", "r1", "r1", {"r1"}), checkout(repo, commits[0]))

    opaque = ("e1:0", "exec_command", "shell", {"_raw": "{cmd: x}"})
    typed = planned(opaque, ("e1:1", "write_stdin", "other", {"session_id": 4, "chars": "y\n"}))
    assert "input" in typed["drop"]
    computed = planned(opaque, ("e1:1", "write_stdin", "other", {"_raw": "{session_id: r.session_id, chars: answer}"}))
    assert "input" in computed["drop"], "what it types is computed: it may type anything"
    for poll in (
        '{session_id: r.session_id, chars: ""}',
        "{session_id: r.session_id}",
        '{session_id: s, chars: "\\u0003"}',
    ):
        assert "drop" not in planned(opaque, ("e1:1", "write_stdin", "other", {"_raw": poll})), poll
    whole = planned(
        whole='await tools.exec_command({cmd: "python3 -i"})\nawait tools.write_stdin({session_id: 1, chars: "quit()\\n"})'
    )
    assert "input" in whole["drop"], "a program left whole: its source says what it types"
    assert "drop" not in planned(whole='await tools.write_stdin({session_id: 1, chars: ""})')


def test_a_whole_session_leaves_out_the_codex_calls_its_replay_cant_take_and_runs_the_rest(tmp_path):
    """A study's session (`skip`): a call a task would be dropped for is left out, with why. A program run whole
    that types into a command is left out whole: its calls are one step."""
    repo, commits = tiny_repo(tmp_path)
    typing = 'await tools.exec_command({cmd: "python3 -i"})\nawait tools.write_stdin({session_id: 1, chars: "q\\n"})'
    made = [
        {**raw_call("e1:0", "exec_command", "other", {"_raw": "{cmd}"}, "", 2), "parentId": "e1"},
        raw_call("e2", "exec_command", "shell", {"cmd": "ls"}, "", 3),
        raw_call("e3", "exec", "other", typing, "", 4),
        raw_call("e4", "exec_command", "shell", {"cmd": "make"}, "", 5),
    ]
    doc = session(made, [user("r1", 1), said("e1", 2), said("e2", 3), said("e3", 4), said("e4", 5)], source="codex")
    p = plan.build_plan(doc, doc.span("main", "r1", "r1", {"r1"}), checkout(repo, commits[0]), skip=True)
    assert "drop" not in p
    assert [s["command"] for s in p["task"]] == ["ls", "make"]
    assert [(s["tool"], s["turn"]) for s in p["skipped"]] == [("exec_command", 1), ("exec", 1)]
    assert "computes its input" in p["skipped"][0]["why"] and "input" in p["skipped"][1]["why"]


def test_another_repo_is_a_checkout_of_its_own_reset_where_its_reads_fit_and_its_fetches_are_left_out(tmp_path):
    """AL-223: the session's other repo (`start.others`) starts where the session's reads of it fit (`anchored`: here
    older than its default branch at the start), decided before the snapshot is made, so the snapshot, the reference
    and every run start it there; the plan resets it to that commit. A fetch, pull or push there would take the start
    repo's branches, so it is left out and listed; one in the start's repo is taken offline as ever."""
    (tmp_path / "r").mkdir()
    (tmp_path / "w").mkdir()
    repo, commits = tiny_repo(tmp_path / "r")
    web, web_commits = tiny_repo(tmp_path / "w")
    iso = lambda day: datetime.fromtimestamp(DAY(day), UTC).strftime("%Y-%m-%dT%H:%M:%S.000Z")  # noqa: E731
    calls = [
        {"id": "c1", "name": "Read", "action": "file_read", "input": {"file_path": "/w/a.py"}}
        | {"result": {"raw": "1\tx = 'v1'\n"}, "ts": iso(6)},
        {"id": "c2", "name": "Bash", "action": "shell", "input": {"command": "cd /w && git fetch -q origin"}}
        | {"result": {"raw": ""}, "ts": iso(6.1)},
        {"id": "c3", "name": "Bash", "action": "shell", "input": {"command": "git fetch -q origin"}}
        | {"result": {"raw": ""}, "ts": iso(6.2)},
    ]
    doc = Document(
        {
            "source": "claude-code",
            "sessionId": "s",
            "startedAt": iso(6),
            "git": {},
            "project": {},
            "events": [{"kind": "user", "requestId": "r1", "ts": iso(6), "blocks": []}]
            + [{"kind": "assistant", "ts": c["ts"], "blocks": [{"type": "tool_use", "id": c["id"]}]} for c in calls],
            "toolCalls": calls,
        }
    )
    other = Checkout(
        path="/w",
        cwd="/w",
        repo="acme/w",
        commit=web_commits[2],
        branch="main",
        home=None,
        how="main when the session started",
        guessed=True,
        mirror=web,
    )
    span = doc.span("main", "r1", "r1", {"r1"})
    (anchored,) = plan.anchored(doc, span, checkout(repo, commits[2]), [other])
    assert (anchored.commit, anchored.guessed) == (web_commits[0], True)
    assert anchored.how == "where the session's reads of it fit (not main when the session started)"
    p = plan.build_plan(doc, span, checkout(repo, commits[2]), skip=True, reference=True, others=[anchored])
    assert p["checkouts"][1] == {
        "path": "/w",
        "repo": "acme/w",
        "remove": False,
        "reset_to": web_commits[0],
        "empty": False,
    }
    assert [(s["tool"], s["kind"]) for s in p["task"]] == [("Read", "read"), ("Bash", "skip"), ("Bash", "shell")]
    assert p["task"][2].get("fetch") is True
    assert p["skipped"] == [
        {"turn": 1, "agent": "main", "tool": "Bash", "why": "a fetch, pull or push in acme/w, another repo"}
    ]


def test_a_fetch_is_left_out_by_where_it_runs_not_by_the_paths_its_line_names(tmp_path):
    """A fetch in the start's repo whose line also names another repo's file is taken offline as ever, the rest of
    its line with it; one whose `-C` names the other repo relatively, or a pull after a relative `cd` there, is
    left out. One whose folder its line doesn't say (`git -C $w`, AL-234) names no other repo: it is the start's."""
    (tmp_path / "r").mkdir()
    (tmp_path / "w").mkdir()
    repo, commits = tiny_repo(tmp_path / "r")
    web, web_commits = tiny_repo(tmp_path / "w")
    iso = lambda day: datetime.fromtimestamp(DAY(day), UTC).strftime("%Y-%m-%dT%H:%M:%S.000Z")  # noqa: E731
    pulled = f"Updating {web_commits[1][:7]}..{web_commits[2][:7]}\nFast-forward\n"
    commands = [
        ("git fetch -q origin && cp /Users/b/projects/w/a.py a.py", ""),
        ("git -C ../w fetch -q origin", ""),
        ("cd ../w && git pull --ff-only", pulled),
        ("git -C $w fetch -q origin", ""),
    ]
    calls = [
        {"id": f"c{i}", "name": "Bash", "action": "shell", "input": {"command": cmd}}
        | {"result": {"raw": out}, "ts": iso(6 + i / 10)}
        for i, (cmd, out) in enumerate(commands)
    ]
    doc = Document(
        {
            "source": "claude-code",
            "sessionId": "s",
            "startedAt": iso(6),
            "git": {},
            "project": {},
            "events": [{"kind": "user", "requestId": "r1", "ts": iso(6), "blocks": []}]
            + [{"kind": "assistant", "ts": c["ts"], "blocks": [{"type": "tool_use", "id": c["id"]}]} for c in calls],
            "toolCalls": calls,
        }
    )
    other = Checkout(
        path="/Users/b/projects/w",
        cwd="/Users/b/projects/w",
        repo="acme/w",
        commit=web_commits[2],
        branch="main",
        home=None,
        how="main when the session started",
        guessed=True,
        mirror=web,
    )
    start = Checkout(
        path="/Users/b/projects/r", cwd="/Users/b/projects/r", repo="acme/r", commit=commits[2], branch="main", home=None, how="t", guessed=False,
        mirror=repo,
    )  # fmt: skip
    p = plan.build_plan(doc, doc.span("main", "r1", "r1", {"r1"}), start, skip=True, reference=True, others=[other])
    assert [s["kind"] for s in p["task"]] == ["shell", "skip", "skip", "shell"]
    assert p["task"][0].get("fetch") is True and "cp /Users/b/projects/w/a.py a.py" in p["task"][0]["command"]
    assert p["task"][3].get("fetch") is True
    assert [c["why"] for c in p["skipped"]] == ["a fetch, pull or push in acme/w, another repo"] * 2


def test_a_push_from_a_worktree_of_the_start_repo_is_taken_offline_as_the_starts_is(tmp_path):
    """AL-230, 26abd7a1: the session pushed its branch from the sibling worktree it worked in (`cd ../r-x && git push
    -u origin x`). That worktree is the start's repo (`Checkout.worktree`), whose mirror the offline push moves, so the
    push is no other repo's to leave out; the plan resets the worktree to its commit as it does another checkout."""
    repo, commits = tiny_repo(tmp_path)
    iso = lambda day: datetime.fromtimestamp(DAY(day), UTC).strftime("%Y-%m-%dT%H:%M:%S.000Z")  # noqa: E731
    pushed = "To github.com:acme/r.git\n * [new branch]      x -> x\nbranch 'x' set up to track 'origin/x'.\n"
    calls = [
        {"id": "c1", "name": "Bash", "action": "shell", "input": {"command": "cd ../r-x && git push -u origin x"}}
        | {"result": {"raw": pushed}, "ts": iso(6)}
    ]
    doc = Document(
        {
            "source": "claude-code",
            "sessionId": "s",
            "startedAt": iso(6),
            "git": {},
            "project": {},
            "events": [{"kind": "user", "requestId": "r1", "ts": iso(6), "blocks": []}]
            + [{"kind": "assistant", "ts": c["ts"], "blocks": [{"type": "tool_use", "id": c["id"]}]} for c in calls],
            "toolCalls": calls,
        }
    )
    start = Checkout(
        path="/Users/b/projects/r", cwd="/Users/b/projects/r", repo="acme/r", commit=commits[2], branch="main", home=None, how="t", guessed=False,
        mirror=repo,
    )  # fmt: skip
    worktree = Checkout(
        path="/Users/b/projects/r-x",
        cwd="/Users/b/projects/r-x",
        repo="acme/r",
        commit=commits[1],
        branch="x",
        home=None,
        how="x when the session started",
        guessed=True,
        mirror=repo,
        worktree=True,
    )
    p = plan.build_plan(doc, doc.span("main", "r1", "r1", {"r1"}), start, skip=True, reference=True, others=[worktree])
    assert p["checkouts"][1] == {
        "path": "/Users/b/projects/r-x",
        "repo": "acme/r",
        "remove": False,
        "reset_to": commits[1],
        "empty": False,
    }
    assert [s["kind"] for s in p["task"]] == ["shell"]
    assert plan.OFFLINE_PUSH in p["task"][0]["command"], p["task"][0]["command"]
    assert p["skipped"] == []
