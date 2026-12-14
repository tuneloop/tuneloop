"""classify-calls: which calls go to the model, what it reads, and what it found."""

from tuneloop_mining import rules
from tuneloop_mining.llm import Answer, Declined, Usage
from tuneloop_mining.outside import Files, Project, candidates, classify, outside_paths, write_settled
from tuneloop_mining.session import Call

PROJECT = Project(roots=["/Users/b/projects/aivue"], home="/Users/b", cwd="/Users/b/projects/aivue", repo="acme/aivue")


def shell(cmd: str, result: str = "", tid: str = "t", error: bool = False) -> Call:
    return Call(tid, "Bash", "shell", {"command": cmd}, result, error, 0.0, None, 0)


def write(path: str, content: str) -> Call:
    return Call("w", "Write", "file_write", {"file_path": path, "content": content}, "", False, 0.0, None, 0)


def tool(name: str, inp: dict, result: str = "", tid: str = "t") -> Call:
    return Call(tid, name, "mcp_call" if name.startswith("mcp__") else "web", inp, result, False, 0.0, None, 0)


class Scripted:
    """A mining model that answers from a script: each ask pops the next answer, or raises it."""

    def __init__(self, *answers):
        self.answers, self.asked = list(answers), []

    def structured(self, system, context, prompt, tool, **kw):
        self.asked.append({"system": system, "context": context, "prompt": prompt, "tool": tool["name"], **kw})
        a = self.answers.pop(0)
        if isinstance(a, Exception):
            raise a
        return Answer(a, Usage(10, 2))


def test_code_runs_and_outside_paths_go_to_the_model_tests_and_known_calls_do_not():
    calls = [
        shell("python3 - <<'PY'\nimport sqlite3\nPY", tid="code"),
        shell("npx tsx probe.ts db.sqlite", tid="tsx"),
        shell("uv run pytest -q", tid="tests"),
        shell("psql -c 'select 1'", tid="rules"),  # the rules record it already
        shell("jq . ~/.claude/projects/x.jsonl | head", tid="home"),
        shell("grep -n foo /Users/b/projects/aivue/src/a.ts", tid="project"),
        shell("cat ~/.aws/credentials", tid="secret"),  # never recorded, so never asked about
        shell("ls", tid="plain"),
    ]
    assert [c["call"].id for c in candidates(calls, PROJECT)] == ["code", "tsx", "home"]


def test_a_path_outside_the_checkout_is_outside_and_a_toolchains_folder_is_not():
    assert outside_paths(
        "cat /Users/b/projects/aivue/a.rs /Users/b/projects/litellm/r.py "
        "$HOME/.tuneloop/tuneloop.sqlite ~/.cargo/bin/x",
        PROJECT.roots,
        "/Users/b",
    ) == ["/Users/b/projects/litellm/r.py", "/Users/b/.tuneloop/tuneloop.sqlite"]


def test_a_file_the_session_wrote_is_not_outside_and_its_source_is_read():
    probe = "/Users/b/.scratch/probe.py"
    got = candidates([write(probe, "import sqlite3\nprint(1)\n"), shell(f"python3 {probe}", tid="run")], PROJECT)
    assert [(c["call"].id, c["paths"], list(c["scripts"])) for c in got] == [("run", [], [probe])]


def test_a_heredoc_written_script_is_read_too():
    files = Files()
    files.see(shell("cd /tmp/s && cat > probe.ts <<'TS'\nimport { openDb } from './db'\nTS"), "/x")
    assert files.scripts(shell("cd /tmp/s && npx tsx probe.ts"), "/x") == {
        "/tmp/s/probe.ts": "import { openDb } from './db'\n"
    }


def test_rules_settle_the_clear_writes():
    cases = {
        "gh pr view 3": False,
        "kubectl get pods -n x": False,
        "curl -s https://api.x.io/v1/a": False,
        "curl -X POST https://api.x.io/v1/a -d '{}'": None,
        "git push -u origin feat": True,
        "gh api repos/o/r/pulls/3": False,
        "gh api -X PATCH repos/o/r/pulls/3 -f title=x": True,
        "kubectl exec db-0 -- sh -c 'ls'": None,
    }
    got = {c: write_settled(shell(c), rules.outside("Bash", "shell", c)) for c in cases}
    assert got == cases
    fetch = tool("WebFetch", {"url": "https://x.io"})
    assert write_settled(fetch, rules.outside("WebFetch", "web", None)) is False
    jira = tool("mcp__atlassian__getJiraIssue", {})
    assert write_settled(jira, rules.outside(jira.name, jira.action, None)) is False


def test_the_model_is_asked_about_calls_not_yet_classified_and_its_findings_come_back():
    calls = [
        shell("python3 probe.py", "rows: 12", tid="a"),
        shell("node -e 'x'", "1", tid="b"),
        shell("kubectl exec db-0 -- sh -c './fix.sh'", "fixed 3", tid="k"),
    ]
    model = Scripted(
        {
            "calls": [
                {
                    "id": "a",
                    "outside": True,
                    "kind": "local-db",
                    "write": False,
                    "what": "~/.tuneloop/tuneloop.sqlite",
                    "why": "opens it",
                }
            ]
        },
        {"calls": [{"id": "k", "write": True, "why": "an update"}]},
    )
    got = classify(model, PROJECT, calls, classified={"b"}, judged=set())
    assert [(f["tool_id"], f["kind"], f["outside"]) for f in got.classes] == [("a", "local-db-read", True)]
    assert [(w["tool_id"], w["write"]) for w in got.writes] == [("k", True)]
    assert "python3 probe.py" in model.asked[0]["prompt"] and "node -e" not in model.asked[0]["prompt"]
    assert "/Users/b/projects/aivue" in model.asked[0]["context"][0], "the model is told what the sandbox holds"
    assert got.usage.input == 20


def test_what_goes_to_the_model_is_redacted_and_a_call_that_shows_a_key_never_goes():
    model = Scripted({"calls": []}, {"calls": []})  # the second: x.py's call, left out, asked alone
    calls = [
        write("/Users/b/projects/aivue/x.py", "KEY = 'sk-ant-abcdefghijklmnopqrstuvwxyz'\n"),
        shell("python3 x.py", "ok", tid="a"),
        shell("python3 y.py", "token sk-ant-abcdefghijklmnopqrstuvwxyz", tid="b"),
    ]
    classify(model, PROJECT, calls, set(), set())
    assert "x.py" in model.asked[0]["prompt"] and "y.py" not in model.asked[0]["prompt"]
    assert "sk-ant-abcdefghijklmnopqrstuvwxyz" not in model.asked[0]["prompt"]


def test_a_batch_the_model_declines_is_asked_one_call_at_a_time():
    calls = [shell("python3 a.py", tid="a"), shell("python3 b.py", tid="b")]
    model = Scripted(
        Declined("declined"),
        {"calls": [{"id": "a", "outside": False, "kind": "none", "write": False, "what": "", "why": "edits"}]},
        Declined("declined"),
    )
    got = classify(model, PROJECT, calls, set(), set())
    assert [(f["tool_id"], f["outside"], f["why"]) for f in got.classes] == [
        ("a", False, "edits"),
        ("b", False, "the model declined to classify it"),
    ]


def test_calls_the_answer_leaves_out_are_asked_again_together_then_alone():
    calls = [shell("python3 a.py", tid="a"), shell("python3 b.py", tid="b"), shell("python3 c.py", tid="c")]
    row = {"outside": False, "kind": "none", "write": False, "what": "", "why": "edits"}
    model = Scripted(
        {"calls": [{"id": "a", **row}]},
        {"calls": [{"id": "b", **row}]},
        {"calls": [{"id": "c", **row}]},
    )
    got = classify(model, PROJECT, calls, set(), set())
    assert [f["tool_id"] for f in got.classes] == ["a", "b", "c"]
    assert got.failed == []
    again, alone = model.asked[1]["prompt"], model.asked[2]["prompt"]
    assert "b.py" in again and "c.py" in again and "a.py" not in again
    assert "c.py" in alone and "b.py" not in alone


def test_a_call_the_answer_always_leaves_out_is_a_failure_to_ask_again_not_a_silence():
    calls = [
        shell("python3 a.py", tid="a"),
        shell("python3 b.py", tid="b"),
        shell("kubectl exec db-0 -- sh -c './fix.sh'", "fixed", tid="k"),
    ]
    model = Scripted(
        {"calls": [{"id": "a", "outside": False, "kind": "none", "write": False, "what": "", "why": "edits"}]},
        {"calls": []},  # b, asked alone
        {"calls": []},  # k
        {"calls": []},  # k, asked alone
    )
    got = classify(model, PROJECT, calls, set(), set())
    assert [f["tool_id"] for f in got.classes] == ["a"]
    assert got.writes == []
    assert len(got.failed) == 2 and "b" in got.failed[0] and "k" in got.failed[1]
    assert len(model.asked) == 4, "a call is asked alone once"


def test_a_script_the_session_trimmed_is_read_as_trimmed():
    files = Files()
    files.see(write("/tmp/s/probe.py", "import sqlite3\nprint(1)\n"), "/x")
    files.see(
        Call(
            "e",
            "Edit",
            "file_write",
            {"file_path": "/tmp/s/probe.py", "old_string": "import sqlite3\n", "new_string": ""},
            "",
            False,
            0.0,
            None,
            0,
        ),
        "/x",
    )
    assert files.scripts(shell("python3 /tmp/s/probe.py"), "/x") == {"/tmp/s/probe.py": "print(1)\n"}


def test_a_shell_line_is_settled_by_every_part_of_it_not_its_first():
    cases = {
        "kubectl get deployments && kubectl apply -f deploy.yaml": True,
        "kubectl get pods && kubectl describe pod web-0": False,
        "kubectl get pods; kubectl exec db-0 -- sh -c './fix.sh'": None,
    }
    got = {c: write_settled(shell(c), rules.outside("Bash", "shell", c)) for c in cases}
    assert got == cases


def test_a_lookup_first_doesnt_settle_the_rest_of_a_line():
    c = "npm view react version && gh pr merge 1"
    assert write_settled(shell(c), rules.outside("Bash", "shell", c)) is True


def test_a_codex_command_is_its_cmd():
    from tuneloop_mining.session import command_of

    codex = Call("e1:0", "exec_command", "shell", {"cmd": "git push", "workdir": "/r"}, "", False, 1.0, None, 0)
    assert command_of(codex) == "git push"


def test_a_program_the_rules_dont_know_goes_to_the_model_and_one_the_organization_learned_does_not():
    """AL-236: an unknown CLI (`bq`, `snowsql`) is asked about once per call; one the organization's classified
    calls already named reaches outside by the rules. Local tools, a shell's own words and the project's own
    scripts are not asked about."""
    calls = [
        shell("bq query --nouse_legacy_sql 'select 1'", tid="bq"),
        shell("snowsql -q 'select 1'", tid="snow"),
        shell("rg -n foo src && make build | tail -3", tid="local"),
        shell("./scripts/deploy.sh staging", tid="own"),
        shell("for f in a b; do echo $f; done; export X=1; cd /tmp", tid="shell"),
    ]
    project = Project(PROJECT.roots, PROJECT.home, PROJECT.cwd, PROJECT.repo, programs={"snowsql": "db"})
    got = [(c["call"].id, c["why"]) for c in candidates(calls, project)]
    assert got == [("bq", "runs a program the rules don't know: bq")]


def test_the_model_names_the_programs_a_call_reached_outside_through_as_the_call_shows_them():
    calls = [
        write("/Users/b/projects/aivue/watch.py", "import subprocess\nsubprocess.run(['kubectl', 'get', 'pods'])\n"),
        shell("bq query 'select 1'", "1 row", tid="bq"),
        shell("python3 watch.py", "api-1 Running", tid="py"),
        shell("cat ~/.config/x.json", "{}", tid="cat"),
    ]
    finding = {"outside": True, "write": False, "what": "x", "why": "y"}
    model = Scripted(
        {
            "calls": [
                {"id": "bq", "kind": "db", **finding, "programs": ["bq", "gcloud"]},  # gcloud: not in the call
                {"id": "py", "kind": "cloud", **finding, "programs": ["python3", "kubectl"]},  # python3: local
                {"id": "cat", "kind": "outside-files", **finding, "programs": ["cat"]},  # a file read: no program
            ]
        }
    )
    got = classify(model, PROJECT, calls, classified=set(), judged=set())
    assert {f["tool_id"]: f["programs"] for f in got.classes} == {"bq": ["bq"], "py": ["kubectl"], "cat": []}
    assert "programs" in model.asked[0]["system"]


def test_files_scripts_expands_tilde_against_the_developers_home_not_the_workers(monkeypatch):
    from tuneloop_mining.outside import Files

    monkeypatch.setenv("HOME", "/worker/other")
    files = Files()
    files.see(write("/home/dev/tools/probe.py", "print('dev')\n"), "/home/dev/repo")
    files.see(write("/worker/other/tools/probe.py", "print('worker')\n"), "/home/dev/repo")
    got = files.scripts(shell("cd ~/tools && python3 probe.py"), "/home/dev/repo")
    assert got == {"/home/dev/tools/probe.py": "print('dev')\n"}

    root_files = Files()
    root_files.see(write("/root/tools/check.py", "print('root')\n"), "/root/repo")
    root_files.see(write("/worker/other/tools/check.py", "print('worker')\n"), "/root/repo")
    assert root_files.scripts(shell("cd ~/tools && python3 check.py"), "/root/repo") == {
        "/root/tools/check.py": "print('root')\n"
    }


def test_home_of_agrees_on_root_across_start_and_cell():
    from tuneloop_mining import start
    from tuneloop_mining.replay import cell

    for path, expected in (
        ("/Users/dev/repo", "/Users/dev"),
        ("/home/dev/repo", "/home/dev"),
        ("/root/repo", "/root"),
        ("/root", "/root"),
        ("/workspaces/repo", None),
        (None, None),
    ):
        assert start.home_of(path) == expected, path
        assert cell.home_of(path) == expected, path
