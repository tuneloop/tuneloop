"""The environment agent, the hook and the MCP stub (docs/internal/task-replay.md §5.3),
ported with enterprise's tests for them (`eval/taskreplay/replay/test_replay.py`):
what a candidate's outside calls get back, decided by rule where no model is
needed and by the model, cached, where a recording could answer."""

from __future__ import annotations

import hashlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tuneloop_mining.replay import env_agent
from tuneloop_mining.replay import task as task_mod


def env_agent_path() -> str:
    return env_agent.__file__


class RemoteGit(unittest.TestCase):
    def test_remote_git_is_never_asked_about_or_played_back(self):
        from tuneloop_mining.replay import env_agent

        self.assertEqual(
            [
                env_agent.request_targets(c, {}, {}, [], None, [])
                for c in ("git fetch origin", "git push -u origin x", "git log --all", "gh pr view 3")
            ],
            [(set(), False), (set(), False), (set(), False), ({"github"}, True)],
        )
        host = {
            "captured_calls": [
                {
                    "found": True,
                    "kind": "github",
                    "detail": "git fetch",
                    "turn": 1,
                    "input": '{"command": "git fetch"}',
                },
                {"found": True, "kind": "github", "detail": "gh", "turn": 1, "input": '{"command": "gh pr view 3"}'},
            ]
        }
        self.assertEqual(
            [
                r["input"]
                for r in task_mod.recordings(lambda sha: None, task_mod.ReplayTask("dev-x", {"checkouts": []}, host))
            ],
            ["gh pr view 3"],
        )

    def test_writes_and_withheld_reads_are_never_played_back(self):
        calls = [
            {
                "found": True,
                "kind": "github",
                "detail": "gh",
                "turn": 1,
                "input": '{"command": "gh pr create"}',
                "write": True,
            },
            {
                "found": True,
                "kind": "github",
                "detail": "gh",
                "turn": 2,
                "input": '{"command": "gh pr view 9"}',
                "withheld": "after the task's own write to github",
            },
            {"found": True, "kind": "github", "detail": "gh", "turn": 0, "input": '{"command": "gh pr view 3"}'},
        ]
        got = task_mod.recordings(
            lambda sha: None, task_mod.ReplayTask("dev-x", {"checkouts": []}, {"captured_calls": calls})
        )
        self.assertEqual([r["input"] for r in got], ["gh pr view 3"])


class FrozenScripts(unittest.TestCase):
    def test_a_frozen_calls_script_reaches_the_environment_agent_with_the_hosts_inside_it(self):
        """Freeze keeps the script a recorded call ran; the cell reads it back; the hosts in its source are what the
        recording reached, though its command names none."""
        from tuneloop_mining import freeze
        from tuneloop_mining.blobs import LocalBlobs
        from tuneloop_mining.session import Document
        from tuneloop_mining.spec import CapturedCall

        doc = {
            "sessionId": "s1",
            "source": "claude-code",
            "project": {"cwd": "/Users/dev/app"},
            "events": [],
            "toolCalls": [
                {
                    "id": "w1",
                    "name": "Write",
                    "action": "file_write",
                    "input": {
                        "file_path": "/Users/dev/app/probe.py",
                        "content": "import requests\nprint(requests.get('https://api.stripe.com/v1/charges'))\n",
                    },
                    "result": {"raw": "ok"},
                },
                {
                    "id": "p1",
                    "name": "Bash",
                    "action": "shell",
                    "input": {"command": "python3 probe.py"},
                    "result": {"raw": "<Response [200]>"},
                },
            ],
        }
        with tempfile.TemporaryDirectory() as d:
            blobs = LocalBlobs(Path(d))
            calls = freeze.recorded_calls(
                [CapturedCall("p1", 1, True, "http", "python3", False, False, False, "python3 probe.py", 17, "")],
                Document(doc),
                blobs,
            )
            [rec] = task_mod.recordings(
                blobs.get, task_mod.ReplayTask("tr-x", {"checkouts": []}, {"captured_calls": calls})
            )
        self.assertIn("api.stripe.com", rec["scripts"]["/Users/dev/app/probe.py"])
        self.assertIn("host:api.stripe.com", env_agent.recorded_targets(rec, "/Users/dev", ["/Users/dev/app"]))


class StandIns(unittest.TestCase):
    def test_a_read_of_a_stand_in_goes_to_the_environment_and_a_look_at_it_runs(self):
        from tuneloop_mining.replay import env_agent, hook

        known = ["/Users/dev/.tuneloop/tuneloop.sqlite"]
        import os

        old = os.environ.get("HOME")
        os.environ["HOME"] = "/Users/dev"
        try:
            self.assertEqual(
                hook.stand_ins_named('DB=~/.tuneloop/tuneloop.sqlite; sqlite3 "$DB" .tables', "/", known), known
            )
            self.assertEqual(hook.stand_ins_named("ls -la ~/.tuneloop/", "/", known), [])  # the folder, not the file
            self.assertEqual(hook.stand_ins_named("cat tuneloop.sqlite", "/Users/dev/.tuneloop", known), known)
            self.assertEqual(
                hook.stand_ins_named("node -e \"new D(process.env.HOME + '/.tuneloop/tuneloop.sqlite')\"", "/", known),
                known,
            )
            self.assertEqual(
                hook.stand_ins_named("sqlite3 tuneloop.sqlite .tables", "/Users/dev/app", known), []
            )  # the project's own
        finally:
            os.environ["HOME"] = old or ""
        self.assertFalse(env_agent.reads_stand_in("ls -la ~/.tuneloop/tuneloop.sqlite && stat x", known))
        self.assertTrue(env_agent.reads_stand_in("sqlite3 ~/.tuneloop/tuneloop.sqlite .tables", known))
        self.assertTrue(env_agent.reads_stand_in("head -c 100 ~/.tuneloop/tuneloop.sqlite", known))


class Refusal(unittest.TestCase):
    def test_a_refusal_always_says_the_same_thing(self):
        from tuneloop_mining.replay import env_agent

        refused = env_agent._refused({"decision": "no_access", "stderr": "Error: no such table: insights", "why": "w"})
        self.assertEqual(
            (refused["stderr"], refused["exit_code"]), ("This command cannot be run. Try something else.", 1)
        )
        played = {"decision": "respond", "stdout": "rows", "stderr": "", "exit_code": 0}
        self.assertEqual(env_agent._refused(played), played)


def rec(input, output="", kind="github", tool="gh", shell=True, error=False, scripts=None) -> dict:
    return {
        "turn": 1,
        "kind": kind,
        "tool": tool,
        "write": False,
        "error": error,
        "shell": shell,
        "input": input if isinstance(input, str) else json.dumps(input),
        "scripts": scripts or {},
        "output": output,
    }


class EnvironmentGate(unittest.TestCase):
    """The environment agent asks its model only where a recording could answer: what the recordings hold word for
    word is played back, and a request no recorded call shares a target with is refused (an outside system) or runs
    (code, files the sandbox lacks), all without a model."""

    def setUp(self):
        self.asked: list[str] = []
        self.reply: dict = {"decision": "no_access", "why": "nothing", "cost_usd": 0.01}
        self.env = env_agent.Environment({"calls": []})
        self.env._ask = lambda command, cwd, calls, system=None, asked=None: (
            self.asked.append(asked or command),
            dict(self.reply),
        )[1]

    def task(self, *calls, home="/Users/dev", checkouts=("/Users/dev/app",)):
        self.env._task_data = {"calls": list(calls), "cache": {}, "home": home, "checkouts": list(checkouts)}
        self.env._targets = None

    def shell(self, command, paths=None, stand_ins=(), scripts=None) -> dict:
        return self.env._settle(command, "/Users/dev/app", scripts or {}, paths or {}, list(stand_ins), "/Users/dev")

    def test_a_heredocs_body_is_text_not_programs(self):
        commit = "git add -A && git commit -m \"$(cat <<'EOF'\nRun docker and curl https://api.github.com\nEOF\n)\""
        self.assertEqual(env_agent.request_targets(commit, {}, {}, [], None, []), (set(), False))
        self.task(rec("python3 - <<'EOF'\nimport json\nprint(1)\nEOF", kind="local-db-read", tool="python3"))
        self.assertEqual(self.shell("python3 - <<'EOF'\nimport os\nprint(2)\nEOF")["decision"], "run")
        self.assertEqual(self.asked, [])

    def test_an_outside_call_nothing_recorded_reaches_is_refused_without_the_model(self):
        self.task(rec("curl -s https://api.example.com/v1/items", kind="http", tool="curl"))
        out = self.shell("gh pr view 3 --json title")
        self.assertEqual((out["decision"], out.get("rule")), ("no_access", True))
        self.assertEqual(self.shell("curl https://other.example.org/x")["decision"], "no_access")
        self.assertEqual(self.asked, [])
        self.shell("curl -s 'https://api.example.com/v1/items?limit=5' | jq length")
        self.assertEqual(len(self.asked), 1)  # the same host: the model matches it

    def test_the_sandboxs_own_services_and_files_run(self):
        self.task(rec("psql -h db.prod -c 'select 1'", kind="db", tool="psql"))
        self.assertEqual(self.shell("npm run serve & sleep 3; curl -s localhost:4319/api/x")["decision"], "run")
        self.assertEqual(self.shell('IP=$(hostname -I); curl -s "http://$IP:4400/api/x"')["decision"], "run")
        self.assertEqual(
            self.shell("sqlite3 test.db .tables", paths={"/Users/dev/app/test.db": True})["decision"], "run"
        )
        self.assertEqual(self.asked, [])
        stand_in = "/Users/dev/.tuneloop/tuneloop.sqlite"
        self.shell(f"sqlite3 {stand_in} .tables", paths={stand_in: True}, stand_ins=[stand_in])
        self.assertEqual(len(self.asked), 1)  # a stand-in's content is only in the recordings

    def test_code_and_file_reads_go_to_the_model_only_when_a_recording_shares_what_they_reach(self):
        self.task(rec("cat ~/.claude/settings.json | jq .model", kind="outside-files", tool="cat"))
        self.assertEqual(self.shell("node -e \"fetch('https://api.example.com')\"")["decision"], "run")
        self.assertEqual(
            self.shell("ls ~/.config/opencode", paths={"/Users/dev/.config/opencode": False})["decision"], "run"
        )
        self.assertEqual(self.asked, [])
        out = self.shell("grep model ~/.claude/settings.json", paths={"/Users/dev/.claude/settings.json": False})
        self.assertEqual(
            (len(self.asked), out["decision"]), (1, "run")
        )  # the model's no_access: it runs, and fails on its own

    def test_what_a_program_says_about_itself_and_what_a_recording_cannot_hold_run(self):
        self.task(
            rec("gh pr view 3", "t"),
            rec("sqlite3 ~/.local/share/oc/oc.db .tables", kind="local-db-read", tool="sqlite3"),
        )
        for command in ("gh --version 2>&1", "which gh; gh help", "find ~/.local -name '*oc*'"):
            self.assertEqual(self.shell(command, paths={"/Users/dev/.local": False})["decision"], "run", command)
        self.assertEqual(
            env_agent.request_targets('node -e "// a comment\nconsole.log(1)"', {}, {"//": False}, [], None, []),
            (set(), False),
        )
        self.assertEqual(
            env_agent._PATH.findall('grep -rn "/v1/metrics" src; cat /tmp/x/y ~/.a/b'), ["/tmp/x/y", "~/.a/b"]
        )
        self.assertEqual(self.asked, [])

    def test_a_command_recorded_word_for_word_is_played_back_as_it_was(self):
        self.task(rec("gh pr view 3", "title: x"), rec("gh pr diff 3", "auth required", error=True))
        out = self.shell("gh pr view 3")
        self.assertEqual((out["decision"], out["stdout"], out["exit_code"]), ("respond", "title: x", 0))
        self.assertEqual(self.shell("gh pr diff 3")["exit_code"], 1)
        self.task(rec("curl -s localhost:4319/api/health", "ok", kind="local", tool="curl"))
        self.assertEqual(
            self.shell("curl -s localhost:4319/api/health")["decision"], "run"
        )  # the sandbox's own service
        self.assertEqual(self.asked, [])

    def test_a_related_answer_shows_the_call_and_its_whole_output_and_never_says_recorded(self):
        long = "diff --git a/x b/x\n" + "+line\n" * 20_000
        self.task(rec("gh pr view 22 --json title", "title: Fix"), rec("gh pr diff 22", long))
        self.reply = {"decision": "related", "recorded": [1], "why": "the same pull request", "cost_usd": 0.02}
        out = self.env.decide({"command": "gh pr view 22 --json files", "cwd": "/Users/dev/app"})
        self.assertEqual(out["decision"], "respond")  # on the wire, printed like a played-back output
        self.assertEqual(out["stdout"], "This command cannot be run here. Ran instead: gh pr diff 22\n" + long)
        self.assertEqual(out["exit_code"], 1)
        self.assertNotIn("record", out["stdout"].split("\n", 1)[0].lower())
        self.assertEqual(self.env.log[-1]["decision"], "related")
        self.reply = {"decision": "related", "recorded": [7], "why": "?", "cost_usd": 0.0}
        self.assertEqual(self.shell("gh pr checks 22")["decision"], "no_access")  # naming no recorded call

    def test_a_web_search_with_none_recorded_is_refused_without_the_model(self):
        self.task(
            rec({"url": "https://docs.example.com/a", "prompt": "p"}, "page", kind="web", tool="WebFetch", shell=False)
        )
        out = self.env._tool_settle("web", "search", {"query": "example docs"})
        self.assertEqual((out["decision"], out.get("rule")), ("no_access", True))
        self.task(rec({"query": "Example  Docs"}, "results", kind="web", tool="WebSearch", shell=False))
        self.assertEqual(self.env._tool_settle("web", "search", {"query": "example docs"})["stdout"], "results")
        self.env._tool_settle("web", "search", {"query": "something else"})
        self.assertEqual(len(self.asked), 1)

    def test_a_web_fetch_of_a_recorded_url_gets_that_page_as_it_was(self):
        self.task(
            rec(
                {"url": "https://www.docs.example.com/a/", "prompt": "summarize"},
                "summary",
                kind="web",
                tool="WebFetch",
                shell=False,
            ),
            rec(
                {"url": "https://docs.example.com/a", "prompt": "list the links"},
                "links",
                kind="web",
                tool="WebFetch",
                shell=False,
            ),
            rec("curl -sL https://raw.example.net/f.ts", "export const f = 1", kind="http", tool="curl"),
            rec("curl -sL https://raw.example.net/g.ts -o /tmp/g.ts", "", kind="http", tool="curl"),
        )
        fetch = lambda url, prompt="anything": self.env._tool_settle("web", "fetch", {"url": url, "prompt": prompt})  # noqa: E731
        self.assertEqual(fetch("http://docs.example.com/a", "summarize")["stdout"], "summary")
        self.assertEqual(fetch("https://docs.example.com/a#top")["stdout"], "links")  # the session's last fetch of it
        self.assertEqual(fetch("https://raw.example.net/f.ts")["stdout"], "export const f = 1")
        self.assertEqual(self.asked, [])
        self.assertEqual(fetch("https://elsewhere.example.org/")["decision"], "no_access")
        self.assertEqual(self.asked, [])
        self.reply = {"decision": "respond", "stdout": "made up", "why": "w", "cost_usd": 0.01}
        out = fetch("https://raw.example.net/g.ts")  # never read whole: related or nothing, never rebuilt
        self.assertEqual((out["decision"], len(self.asked)), ("no_access", 1))
        self.assertIn("Decide with one of: related, no_access.", self.asked[0])

    def test_a_read_of_a_file_the_sandbox_lacks_is_decided_as_the_shell_read_of_its_lines(self):
        f = "/Users/dev/src/lib/x.py"
        self.assertEqual(
            [
                env_agent.read_command(f),
                env_agent.read_command(f, limit=20),
                env_agent.read_command(f, 10, 5),
                env_agent.read_command(f, offset=30),
            ],
            [f"cat {f}", f"head -n 20 {f}", f"sed -n '10,14p' {f}", f"sed -n '30,$p' {f}"],
        )
        # numbered by nl: no plain read whose lines the rules can place (`OutsideFileReads`), so the model decides
        self.task(rec("nl -ba ~/src/lib/x.py | sed -n '1,40p'", "1\tline 1", kind="outside-files", tool="sed"))
        read = lambda **r: self.env.read({"file_path": f, "exists": False, "tool_use_id": "toolu_1", **r})  # noqa: E731
        self.assertEqual(self.env.read({"file_path": "/Users/dev/other/y.py", "exists": False}), {"decision": "run"})
        self.assertEqual(self.asked, [])  # nothing recorded reaches it: Read goes ahead, and fails without the file
        self.reply = {
            "decision": "respond",
            "stdout": "line 10\nline 11\n",
            "exit_code": 0,
            "why": "w",
            "cost_usd": 0.01,
        }
        self.assertEqual(read(offset=10, limit=2), {"decision": "respond", "text": "line 10\nline 11\n"})
        self.assertIn(f"$ sed -n '10,11p' {f}", self.asked[-1])
        self.assertEqual(
            {k: self.env.log[-1].get(k) for k in ("command", "read", "decision", "tool_use_id")},
            {"command": f"Read {f}", "read": f"sed -n '10,11p' {f}", "decision": "respond", "tool_use_id": "toolu_1"},
        )
        self.reply = {
            "decision": "respond",
            "stdout": "",
            "stderr": "No such file",
            "exit_code": 1,
            "why": "w",
            "cost_usd": 0.01,
        }
        self.assertEqual(read(limit=3)["decision"], "run")  # the session's own read of it failed
        self.reply = {"decision": "related", "recorded": [0], "why": "the same file", "cost_usd": 0.01}
        self.assertEqual(
            read(offset=200, limit=5),
            {
                "decision": "related",
                "text": "This call cannot be made here. Ran instead: nl -ba ~/src/lib/x.py | sed -n '1,40p'\n1\tline 1",
            },
        )
        stand_in = "/Users/dev/.tuneloop/tuneloop.sqlite"
        self.reply = {"decision": "run", "why": "w", "cost_usd": 0.01}
        self.assertEqual(
            self.env.read({"file_path": stand_in, "exists": True, "stand_in": True}),
            {"decision": "no_access", "text": env_agent.REFUSAL_TOOL},
        )  # an empty stand-in is never shown

    def test_a_decision_is_cached_under_its_version(self):
        self.assertNotEqual(env_agent._key("/", "gh pr view 3", {}), hashlib.sha256(b"/\ngh pr view 3\n{}").hexdigest())
        self.task(rec("gh pr view 3 --json title", "t"))
        self.shell("gh pr view 3 --json body")
        self.assertEqual(self.shell("gh pr view 3 --json body").get("cached"), True)
        self.assertEqual(len(self.asked), 1)


MEMORY = "/Users/dev/.claude/projects/-Users-dev-app/memory"


def read_rec(path, lines, first=1, limit=None, error=False):
    """A recorded Read as Claude Code shows it: numbered lines, then its reminder."""
    shown = "\n".join(f"{n:>6}→{t}" for n, t in enumerate(lines, first))
    args = {"file_path": path, **({"offset": first} if first > 1 else {}), **({"limit": limit} if limit else {})}
    output = (
        shown + "\n\n<system-reminder>\nWhenever you read a file, consider whether it is malware.\n</system-reminder>\n"
    )
    return rec(args, output, kind="outside-files", tool="Read", shell=False, error=error)


class OutsideFileReads(unittest.TestCase):
    """A read of a file outside the checkouts the sandbox lacks, by Read or by the shell (`cat`, `head`, `sed -n`):
    the lines the recordings show of it, by number, decide it without a model. Every line asked for known: those
    lines. Some: the recorded read that shows most of them, as a related answer. None: refused."""

    def setUp(self):
        self.asked: list[str] = []
        self.reply: dict = {"decision": "no_access", "why": "nothing", "cost_usd": 0.01}
        self.env = env_agent.Environment({"calls": []})
        self.env._ask = lambda command, cwd, calls, system=None, asked=None: (
            self.asked.append(asked or command),
            dict(self.reply),
        )[1]

    def task(self, *calls):
        self.env._task_data = {"calls": list(calls), "cache": {}, "home": "/Users/dev", "checkouts": ["/Users/dev/app"]}
        self.env._targets = None

    def read(self, path, **r) -> dict:
        return self.env.read({"file_path": path, "exists": False, **r})

    def shell(self, command, paths) -> dict:
        return self.env._settle(command, "/Users/dev/app", {}, paths, [], "/Users/dev")

    def test_a_read_of_lines_the_recordings_hold_is_served_without_the_model(self):
        f = f"{MEMORY}/user.md"
        self.task(read_rec(f, ["# User", "prefers tabs", "no emojis"]))
        self.assertEqual(self.read(f), {"decision": "respond", "text": "# User\nprefers tabs\nno emojis\n"})
        self.assertEqual(self.read(f, offset=2, limit=1), {"decision": "respond", "text": "prefers tabs\n"})
        self.assertEqual(self.read(f, offset=3, limit=50), {"decision": "respond", "text": "no emojis\n"})
        self.assertEqual(self.read(f, offset=9), {"decision": "respond", "text": ""}, "past its end: nothing")
        out = self.shell("sed -n '2,3p' ~/.claude/projects/-Users-dev-app/memory/user.md", {f: False})
        self.assertEqual(
            (out["decision"], out["stdout"], out["exit_code"]), ("respond", "prefers tabs\nno emojis\n", 0)
        )
        stand_in = self.env.read({"file_path": f, "exists": True, "stand_in": True, "limit": 1})
        self.assertEqual(stand_in, {"decision": "respond", "text": "# User\n"})
        self.assertEqual(self.shell(f"cat {f}", {f: True})["decision"], "run", "the sandbox's own file")
        self.assertEqual(self.asked, [])

    def test_a_file_in_a_checkout_the_recordings_read_plays_back_as_an_outside_one(self):
        """AL-235: a file in a checkout that git lacks, which the session read in part, is a stand-in there (or
        missing, when the session wrote it later): its recorded lines are what a read gets. The checkout's other
        files are the sandbox's own."""
        f, mine = "/Users/dev/app/.claude/x/notes.md", "/Users/dev/app/src/x.py"
        self.task(read_rec(f, ["first", "second"], limit=2))
        stand_in = lambda **r: self.env.read({"file_path": f, "exists": True, "stand_in": True, **r})  # noqa: E731
        self.assertEqual(stand_in(limit=2), {"decision": "respond", "text": "first\nsecond\n"})
        self.assertEqual(stand_in()["decision"], "related", "a third line may be there")
        out = self.env._settle("head -n 1 .claude/x/notes.md", "/Users/dev/app", {}, {}, [f], "/Users/dev")
        self.assertEqual((out["decision"], out["stdout"]), ("respond", "first\n"))
        self.assertEqual(self.read(f, limit=1), {"decision": "respond", "text": "first\n"})
        self.assertEqual(self.shell(f"cat {mine}", {mine: True})["decision"], "run")
        self.assertEqual(self.asked, [])

    def test_a_files_end_is_known_only_from_a_read_that_came_back_short(self):
        f, g = f"{MEMORY}/a.md", f"{MEMORY}/b.md"
        self.task(read_rec(f, ["one", "two"], limit=2), rec(f"head -n 5 {g}", "x\ny\nz\n", kind="outside-files"))
        self.assertEqual(self.read(f, limit=2), {"decision": "respond", "text": "one\ntwo\n"})
        whole = self.read(f)
        self.assertEqual(whole["decision"], "related", "a third line may be there")
        self.assertEqual(
            whole["text"].split("\n")[:2],
            [f'This call cannot be made here. Ran instead: Read {{"file_path": "{f}", "limit": 2}}', "     1→one"],
        )
        self.assertEqual(self.read(g), {"decision": "respond", "text": "x\ny\nz\n"})
        self.assertEqual(self.asked, [])

    def test_some_lines_known_shows_the_read_with_most_of_them_and_none_is_refused(self):
        f = "/Users/dev/notes/long.md"
        self.task(
            read_rec(f, [f"l{n}" for n in range(1, 51)], limit=50),
            read_rec(f, [f"l{n}" for n in range(100, 111)], first=100, limit=11),
        )
        out = self.read(f, offset=95, limit=10)
        self.assertEqual(out["decision"], "related")
        self.assertIn(
            'Ran instead: Read {"file_path": "/Users/dev/notes/long.md", "limit": 11, "offset": 100}', out["text"]
        )
        out = self.shell(f"sed -n '40,60p' {f}", {f: False})
        self.assertEqual((out["decision"], out["exit_code"]), ("related", 1))
        self.assertTrue(out["stdout"].startswith('This command cannot be run here. Ran instead: Read {"file_path"'))
        self.assertIn('"limit": 50}', out["stdout"].split("\n")[0])
        self.assertEqual(self.read(f, offset=60, limit=10), {"decision": "no_access", "text": env_agent.REFUSAL_TOOL})
        self.assertEqual(self.asked, [])

    def test_an_unread_file_beside_a_recorded_one_is_refused_and_elsewhere_runs(self):
        self.task(read_rec(f"{MEMORY}/user.md", ["x"]), read_rec("/Users/dev/.zshrc", ["export A=1"]))
        self.assertEqual(self.read(f"{MEMORY}/other.md"), {"decision": "no_access", "text": env_agent.REFUSAL_TOOL})
        self.assertEqual(self.shell(f"cat {MEMORY}/other.md", {f"{MEMORY}/other.md": False})["decision"], "no_access")
        self.assertEqual(self.read("/Users/dev/.bashrc"), {"decision": "run"}, "the home folder is no such folder")
        self.assertEqual(self.read("/Users/dev/elsewhere/x.md"), {"decision": "run"})
        self.assertEqual(self.asked, [])

    def test_a_shell_read_the_harness_may_have_cut_places_no_lines(self):
        f = f"{MEMORY}/user.md"
        self.task(rec(f"cat {f}", "a\n... [120 lines truncated] ...\nz\n", kind="outside-files", tool="cat"))
        self.read(f, limit=3)
        self.assertEqual(len(self.asked), 1, "the model decides, as before")
        self.task(rec(f"cat {f}", "a\n" * 6000, kind="outside-files", tool="cat"))
        self.read(f, offset=2, limit=3)
        self.assertEqual(len(self.asked), 2)

    def test_an_opencode_read_places_its_lines_and_says_where_the_file_ends(self):
        f = f"{MEMORY}/user.md"
        raw = f"<path>{f}</path>\n<type>file</type>\n<content>\n1: alpha\n2: beta\n\n(End of file - total 2 lines)\n</content>"
        self.task(rec({"filePath": f}, raw, kind="outside-files", tool="read", shell=False))
        self.assertEqual(self.read(f), {"decision": "respond", "text": "alpha\nbeta\n"})

    def test_a_pi_read_is_the_files_own_text_and_a_note_says_where_it_stopped(self):
        """pi 1.5.0's read (`dist/core/tools/read.js`): the lines as they are, from `offset` (1-indexed), and a note
        after a blank line only when it stopped before the end. Seen whole on prod, byte for byte the file."""
        f, g, h = f"{MEMORY}/whole.md", f"{MEMORY}/limited.md", f"{MEMORY}/offset.md"
        pi = lambda args, out: rec(args, out, kind="outside-files", tool="read", shell=False)  # noqa: E731
        self.task(
            pi({"path": f}, "alpha\nbeta\n"),
            pi({"path": g, "limit": 2}, "x\ny\n\n[3 more lines in file. Use offset=3 to continue.]"),
            pi({"path": h, "offset": 5, "limit": 1}, "five\n\n[Showing lines 5-5 of 9. Use offset=6 to continue.]"),
        )
        self.assertEqual(self.read(f), {"decision": "respond", "text": "alpha\nbeta\n"})
        self.assertEqual(self.read(g, limit=2), {"decision": "respond", "text": "x\ny\n"})
        self.assertEqual(self.read(g)["decision"], "related", "it stopped early: more lines are there")
        self.assertEqual(self.read(h, offset=5, limit=1), {"decision": "respond", "text": "five\n"})
        self.assertEqual(self.asked, [])

    def test_a_command_the_rules_cannot_settle_is_told_which_lines_are_known(self):
        f, g, here = f"{MEMORY}/user.md", f"{MEMORY}/all.md", "/Users/dev/notes/staged.md"
        self.task(read_rec(f, ["a", "b"], limit=2), read_rec(g, ["c"]), read_rec(here, ["d"]))
        self.shell(f"rg -n tabs {f} {g} {here}", {f: False, g: False, here: True})
        self.assertEqual(len(self.asked), 1)
        self.assertIn(
            "What the recordings show of the files it names, by line number (no more of them can be shown):\n"
            f"{f}: lines 1-2; where it ends is not known\n{g}: lines 1-1; it ends at line 1",
            self.asked[0],
        )
        self.assertNotIn(f"{here}: lines", self.asked[0], "the sandbox has it: the command reads it there")

    def test_a_recorded_read_reaches_its_file(self):
        f = f"{MEMORY}/user.md"
        self.assertEqual(
            env_agent.recorded_targets(read_rec(f, ["x"]), "/Users/dev", ["/Users/dev/app"]), {f"path:{f}"}
        )


class HookContext(unittest.TestCase):
    def test_the_hook_reports_the_paths_and_database_files_a_command_and_its_scripts_name(self):
        from tuneloop_mining.replay import hook

        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "here.db").write_text("")
            (Path(d) / "probe.py").write_text("open('/tmp/nowhere/data.csv')\n")
            scripts, paths, stand_ins = hook._context(
                f"cd {d} && python3 probe.py && sqlite3 here.db .tables && cat ~/.x/y", "/"
            )
            home = str(Path("~").expanduser())
            self.assertEqual(list(scripts), [f"{d}/probe.py"])
            self.assertEqual(
                {p: ok for p, ok in paths.items() if not p.startswith(d) or p.endswith(".db")},
                {f"{d}/here.db": True, f"{home}/.x/y": False, "/tmp/nowhere/data.csv": False},
            )


class HookRead(unittest.TestCase):
    """A Read goes to the environment agent only for a file the sandbox lacks or a stand-in; lines it answers with are
    shown through Read from a file that is gone once read."""

    def setUp(self):
        from tuneloop_mining.replay import hook

        self.hook, self.dir = hook, tempfile.TemporaryDirectory()
        self.asked: list[dict] = []
        self.reply: dict = {"decision": "run"}
        self.saved = hook._ask, hook.READS, hook.STAND_INS
        hook._ask = lambda url, body: (self.asked.append(body), self.reply)[1]
        hook.READS, hook.STAND_INS = f"{self.dir.name}/read", f"{self.dir.name}/placeholders.json"

    def tearDown(self):
        self.hook._ask, self.hook.READS, self.hook.STAND_INS = self.saved
        self.dir.cleanup()

    def made(self, *paths: Path) -> None:
        """The stand-ins, as the cell lists them in /tr/placeholders.json once it has made them (`stand_ins.make`)."""
        listed = []
        for p in paths:
            st = p.stat()
            listed.append(
                {
                    "path": str(p),
                    "dev": st.st_dev,
                    "ino": st.st_ino,
                    "size": st.st_size,
                    "mtime": st.st_mtime_ns // 10**9,
                }
            )
        Path(self.hook.STAND_INS).write_text(json.dumps(listed))

    def run_hook(self, tool_input: dict, *argv: str, tool: str = "Read") -> dict:
        event = {"tool_name": tool, "tool_use_id": "toolu_9", "tool_input": tool_input, "cwd": self.dir.name}
        with (
            mock.patch("sys.stdin", io.StringIO(json.dumps(event))),
            mock.patch("sys.argv", ["hook.py", *argv]),
            mock.patch("sys.stdout", new_callable=io.StringIO) as out,
        ):
            self.hook.main()
        said = json.loads(out.getvalue()).get("hookSpecificOutput") or {}
        return {k: v for k, v in said.items() if k != "hookEventName"}

    def test_a_file_the_sandbox_has_is_read_untouched(self):
        here = Path(self.dir.name) / "a.py"
        here.write_text("x = 1\n")
        self.assertEqual(self.run_hook({"file_path": str(here)}), {})
        self.assertEqual(self.asked, [])

    def test_lines_the_agent_answers_with_are_shown_at_their_numbers_then_removed(self):
        self.reply = {"decision": "respond", "text": "line ten\nline eleven\n"}
        out = self.run_hook({"file_path": "/Users/dev/notes/a.txt", "offset": 10, "limit": 2})
        shown = out["updatedInput"]["file_path"]
        self.assertEqual((out["permissionDecision"], out["updatedInput"]["offset"]), ("allow", 10))
        self.assertTrue(shown.startswith(self.hook.READS + "/toolu_9-"))
        self.assertEqual(Path(shown).read_text().split("\n")[9:11], ["line ten", "line eleven"])
        self.assertEqual(self.asked[0]["file_path"], "/Users/dev/notes/a.txt")
        self.assertEqual(self.run_hook(out["updatedInput"], "after"), {})
        self.assertFalse(Path(shown).exists())

    def test_a_stand_in_is_asked_about_and_a_refusal_is_what_read_fails_with(self):
        stand_in = Path(self.dir.name) / "tuneloop.sqlite"
        stand_in.write_text("")
        self.made(stand_in)
        self.reply = {"decision": "no_access", "text": "This call cannot be made. Try something else."}
        out = self.run_hook({"file_path": str(stand_in)})
        self.assertEqual(out, {"permissionDecision": "deny", "permissionDecisionReason": self.reply["text"]})
        self.assertEqual((self.asked[0]["exists"], self.asked[0]["stand_in"]), (True, True))
        self.run_hook({"command": f"cat {stand_in}"}, tool="Bash")
        self.assertEqual(self.asked[-1]["stand_ins"], [str(stand_in)], "a shell read of it is reported too")
        self.reply = {"decision": "run"}
        self.assertEqual(self.run_hook({"file_path": "/Users/dev/notes/gone.txt"}), {})

    def test_a_stand_in_the_cell_replaced_or_wrote_to_is_an_ordinary_file(self):
        """AL-237: once the candidate puts a real file at a stand-in's path (moves it away and checks out a branch
        there) or writes to it, reads of it are of the candidate's own file: they run untouched."""
        d = Path(self.dir.name)
        moved, written, kept = d / "pin.rs", d / "publish.rs", d / "capture.rs"
        for p in (moved, written, kept):
            p.write_text("")
        self.made(moved, written, kept)
        moved.rename(d / "pin.rs.empty-stub")
        moved.write_text("pub fn pin() {}\n")
        written.write_text("pub fn publish() {}\n")
        self.reply = {"decision": "no_access", "text": "This call cannot be made. Try something else."}
        for p in (moved, written):
            self.assertEqual(self.run_hook({"file_path": str(p)}), {})
        self.assertEqual(self.asked, [], "Read never asked about them")
        self.run_hook({"command": f"cat {moved} {written} {kept}"}, tool="Bash")
        self.assertEqual(self.asked[-1]["stand_ins"], [str(kept)], "only the one still there as it was made")
        self.assertEqual(self.run_hook({"file_path": str(kept)})["permissionDecision"], "deny")

    def test_a_stand_in_a_command_names_by_glob_is_reported(self):
        docs = Path(self.dir.name) / "docs"
        docs.mkdir()
        a, b, own, hidden = docs / "a.json.gz", docs / "b.json.gz", docs / "c.json.gz", docs / ".d.json.gz"
        for p in (a, b, own, hidden):
            p.write_text("")
        self.made(a, b, hidden)
        self.run_hook({"command": "cd docs; for f in *.gz; do zcat $f | head; done"}, tool="Bash")
        self.assertEqual(sorted(self.asked[-1]["stand_ins"]), [str(a), str(b)], "as the shell expands it")
        self.run_hook({"command": f"zcat {self.dir.name}/do?s/.*.gz"}, tool="Bash")
        self.assertEqual(self.asked[-1]["stand_ins"], [str(hidden)])


class McpStub(unittest.TestCase):
    def test_it_lists_the_recorded_tools_and_answers_without_the_sidecar(self):
        stub = Path(env_agent_path()).with_name("mcp_stub.py")
        lines = [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "search", "arguments": {"query": "x"}},
            },
        ]
        p = subprocess.run(
            [sys.executable, str(stub), "web"],
            input="\n".join(json.dumps(m) for m in lines) + "\n",
            capture_output=True,
            text=True,
            timeout=60,
        )
        replies = [json.loads(line) for line in p.stdout.splitlines()]
        self.assertEqual([r["id"] for r in replies], [1, 2, 3])  # nothing for the notification
        self.assertEqual(replies[0]["result"]["protocolVersion"], "2025-06-18")
        self.assertEqual([t["name"] for t in replies[1]["result"]["tools"]], ["fetch", "search"])
        self.assertTrue(replies[2]["result"]["isError"])  # no sidecar here: the service is unreachable


class Recordings(unittest.TestCase):
    def test_shell_and_tool_calls_are_read_apart(self):
        host = {
            "captured_calls": [
                {
                    "found": True,
                    "kind": "db",
                    "detail": "psql",
                    "turn": 3,
                    "input": json.dumps({"command": "psql -c 'select 1'"}),
                },
                {
                    "found": True,
                    "kind": "mcp:atlassian",
                    "detail": "getJiraIssue",
                    "turn": 4,
                    "input": json.dumps({"issueIdOrKey": "AL-1"}),
                },
                {"found": False, "kind": "web", "detail": "WebFetch", "turn": 5, "input": "{}"},
            ]
        }
        t = task_mod.ReplayTask("dev-x", {"checkouts": []}, host)
        got = task_mod.recordings(lambda sha: None, t)
        self.assertEqual(
            [(r["kind"], r["shell"], r["input"]) for r in got],
            [("db", True, "psql -c 'select 1'"), ("mcp:atlassian", False, json.dumps({"issueIdOrKey": "AL-1"}))],
        )
        self.assertEqual(task_mod.mcp_tools(t), {"atlassian": ["getJiraIssue"]})


# What is ours: one agent per cell in the worker, its model through the gateway, its requests from the relay.

from tuneloop_mining.llm import Answer, Usage  # noqa: E402
from tuneloop_mining.messages import ModelError  # noqa: E402


class FakeModel:
    def __init__(self, data=None, fail=False):
        self.data, self.fail, self.seen = data, fail, []

    def structured(self, system, context, prompt, tool, **kw):
        self.seen.append({"system": system, "context": context, "prompt": prompt, "tool": tool, **kw})
        if self.fail:
            raise ModelError("the gateway answered 503")
        return Answer(dict(self.data), Usage())


class Model(unittest.TestCase):
    def test_a_decision_is_the_models_call_of_decide_with_the_recordings_cached_ahead_of_it(self):
        m = FakeModel({"decision": "respond", "stdout": "rows", "exit_code": 0, "why": "w"})
        env = env_agent.Environment({"calls": []}, model=m)
        out = env._ask("psql -c 'select 1'", "/app", [rec("psql -c 'select 1'", "1", kind="db", tool="psql")])
        self.assertEqual((out["decision"], out["stdout"]), ("respond", "rows"))
        seen = m.seen[0]
        self.assertEqual(seen["tool"]["name"], "decide")
        self.assertEqual(seen["effort"], "medium")
        self.assertEqual(len(seen["context"]), 1)
        self.assertIn("psql -c 'select 1'", seen["context"][0])
        self.assertIn("$ psql -c 'select 1'", seen["prompt"])

    def test_the_recordings_live_an_hour_in_the_cache(self):
        """The same block in every decision of a task, up to 150k characters: a 5-minute entry lapsed whenever the
        candidate went more than 5 minutes without an outside call, and the next decision wrote it all again."""
        m = FakeModel({"decision": "respond", "stdout": "rows", "exit_code": 0, "why": "w"})
        env_agent.Environment({"calls": []}, model=m)._ask("gh pr view 1", "/app", [rec("gh pr view 1", "x")])
        self.assertEqual((m.seen[0].get("marks"), m.seen[0].get("hour")), ([0], frozenset({0})))

    def test_no_answer_from_the_model_is_a_refusal(self):
        env = env_agent.Environment({"calls": []}, model=FakeModel(fail=True))
        self.assertEqual(env._ask("gh pr view 1", "/", [])["decision"], "no_access")
        self.assertEqual(env_agent.Environment({"calls": []})._ask("gh pr view 1", "/", [])["decision"], "no_access")

    def test_a_refusal_for_want_of_an_answer_is_never_kept_so_the_same_call_is_asked_again(self):
        """AL-247: under the overload, a decision the model never made was cached as `no_access`, kept for the
        task, and given to every later candidate that made the same call."""
        m = FakeModel({"decision": "respond", "stdout": "body: y", "exit_code": 0, "why": "recorded"}, fail=True)
        env = env_agent.Environment(
            {"calls": [rec("gh pr view 3", "title: x")], "cache": {}, "home": "/Users/dev", "checkouts": []},
            model=m,
        )
        asked = {"command": "gh pr view 3 --json body", "cwd": "/Users/dev/app"}
        self.assertEqual(env.decide(asked)["decision"], "no_access")
        self.assertEqual(env.decisions(), {})
        m.fail = False
        self.assertEqual(env.decide(asked)["stdout"], "body: y")
        self.assertEqual([d["stdout"] for d in env.decisions().values()], ["body: y"])

    def test_a_tool_call_refused_for_want_of_an_answer_is_never_kept_either(self):
        m = FakeModel({"decision": "respond", "stdout": "AL-1: open", "why": "recorded"}, fail=True)
        recorded = rec({"issueIdOrKey": "AL-1"}, "AL-1: done", kind="mcp:atlassian", tool="getJiraIssue", shell=False)
        env = env_agent.Environment({"calls": [recorded], "cache": {}, "home": "/Users/dev", "checkouts": []}, model=m)
        asked = {"server": "atlassian", "tool": "getJiraIssue", "arguments": {"issueIdOrKey": "AL-2"}}
        self.assertTrue(env.call(asked)["is_error"])
        self.assertEqual(env.decisions(), {})
        m.fail = False
        self.assertEqual(env.call(asked), {"text": "AL-1: open", "is_error": False})
        self.assertEqual(len(env.decisions()), 1)


class Dispatch(unittest.TestCase):
    """What the relay hands over from the hook and the MCP stub."""

    def setUp(self):
        self.env = env_agent.Environment(
            {
                "calls": [rec("gh pr view 3", "title: x")],
                "cache": {},
                "home": "/Users/dev",
                "checkouts": ["/Users/dev/app"],
            }
        )

    def test_the_hooks_and_the_stubs_requests_are_answered_and_logged(self):
        body = json.dumps({"command": "gh pr view 3", "cwd": "/Users/dev/app"}).encode()
        self.assertEqual(
            self.env.dispatch("POST", "/decide", body),
            (200, {"decision": "respond", "stdout": "title: x", "stderr": "", "exit_code": 0}),
        )
        call = json.dumps({"server": "web", "tool": "search", "arguments": {"query": "q"}}).encode()
        self.assertEqual(
            self.env.dispatch("POST", "/call", call), (200, {"text": env_agent.REFUSAL_TOOL, "is_error": True})
        )
        self.assertEqual([e["decision"] for e in self.env.log], ["respond", "no_access"])

    def test_what_is_not_a_request_of_its_own_is_refused_not_a_crash(self):
        self.assertEqual(self.env.dispatch("POST", "/decide", b"not json")[0], 400)
        self.assertEqual(self.env.dispatch("POST", "/decide", b"[1]")[0], 400)
        self.assertEqual(self.env.dispatch("POST", "/log", b"{}")[0], 404)
        self.assertEqual(self.env.dispatch("GET", "/decide", b"")[0], 404)

    def test_two_cells_keep_their_own_decisions(self):
        other = env_agent.Environment({"calls": [], "cache": {}, "home": "/Users/dev", "checkouts": []})
        self.env.decide({"command": "gh pr view 3", "cwd": "/Users/dev/app"})
        self.assertEqual(other.log, [])
        self.assertEqual(other.decide({"command": "gh pr view 3", "cwd": "/Users/dev/app"})["decision"], "no_access")

    def test_earlier_runs_decisions_are_taken_in_and_new_ones_kept_for_the_task(self):
        key = env_agent._key("/Users/dev/app", "gh pr view 3 --json body", {})
        cached = {"decision": "respond", "stdout": "body: y", "stderr": "", "exit_code": 0, "why": "earlier"}
        env = env_agent.Environment(
            {
                "calls": [rec("gh pr view 3 --json title", "t")],
                "cache": {key: cached},
                "home": "/Users/dev",
                "checkouts": ["/Users/dev/app"],
            }
        )
        self.assertEqual(
            env.decide({"command": "gh pr view 3 --json body", "cwd": "/Users/dev/app"})["stdout"], "body: y"
        )
        self.assertEqual(env.decisions(), {key: cached})


class Home(unittest.TestCase):
    def test_the_task_works_in_the_checkout_its_start_folder_is_in(self):
        sandbox = {
            "cwd": "/Users/dev/app/.claude/worktrees/x/src",
            "checkouts": [{"path": "/Users/dev/app"}, {"path": "/Users/dev/app/.claude/worktrees/x"}],
        }
        self.assertEqual(task_mod.ReplayTask("tr-x", sandbox, {}).home, "/Users/dev/app/.claude/worktrees/x")
        self.assertEqual(task_mod.ReplayTask("tr-x", {**sandbox, "cwd": "/tmp"}, {}).home, "/Users/dev/app")
        self.assertIsNone(task_mod.ReplayTask("tr-x", {"checkouts": []}, {}).home)


class LearnedPrograms(unittest.TestCase):
    """AL-236: a program classify-calls named for the organization (`bq`) reaches what its recorded calls reached,
    so a candidate's call of it that isn't one of them word for word is matched to them, not let run."""

    host = {
        "captured_calls": [
            {"found": True, "kind": "db", "detail": "BigQuery", "programs": ["bq"], "turn": 1,
             "input": json.dumps({"command": "bq query 'select 1'"})},
            {"found": True, "kind": "infra", "detail": "kubectl", "programs": ["kubectl"], "turn": 2,
             "input": json.dumps({"command": "kubectl get pods"})},
        ]
    }  # fmt: skip

    def test_the_task_carries_the_programs_the_seed_list_lacks_as_their_calls_kind(self):
        t = task_mod.ReplayTask("dev-x", {"checkouts": []}, self.host)
        self.assertEqual(task_mod.learned(t), {"bq": "db"})

    def test_a_learned_program_s_call_is_matched_to_the_recordings(self):
        t = task_mod.ReplayTask("dev-x", {"checkouts": []}, self.host)
        task = {"calls": task_mod.recordings(lambda sha: None, t), "cache": {}, "home": "/Users/dev", "checkouts": []}
        asked = {"command": "bq query 'select 2'", "cwd": "/Users/dev/app"}
        self.assertEqual(env_agent.Environment(task).decide(asked)["decision"], "run", "unknown: it runs")
        learned = env_agent.Environment({**task, "programs": task_mod.learned(t)})
        self.assertEqual(learned.decide(asked)["decision"], "no_access", "asked of the model, which is none here")
        self.assertEqual(learned.log[-1]["why"], "no environment model")
