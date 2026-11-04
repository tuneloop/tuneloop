"""The environment agent, the hook and the MCP stub (docs/task-replay.md §5.3),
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
        self.assertEqual([env_agent.request_targets(c, {}, {}, [], None, []) for c in ("git fetch origin", "git push -u origin x",
                                                                                      "git log --all", "gh pr view 3")],
                         [(set(), False), (set(), False), (set(), False), ({"github"}, True)])
        host = {"captured_calls": [{"found": True, "kind": "github", "detail": "git fetch", "turn": 1, "input": '{"command": "git fetch"}'},
                                   {"found": True, "kind": "github", "detail": "gh", "turn": 1, "input": '{"command": "gh pr view 3"}'}]}
        self.assertEqual([r["input"] for r in task_mod.recordings(lambda sha: None, task_mod.ReplayTask("dev-x", {"checkouts": []}, host))],
                         ["gh pr view 3"])

    def test_writes_and_withheld_reads_are_never_played_back(self):
        calls = [{"found": True, "kind": "github", "detail": "gh", "turn": 1, "input": '{"command": "gh pr create"}', "write": True},
                 {"found": True, "kind": "github", "detail": "gh", "turn": 2, "input": '{"command": "gh pr view 9"}',
                  "withheld": "after the task's own write to github"},
                 {"found": True, "kind": "github", "detail": "gh", "turn": 0, "input": '{"command": "gh pr view 3"}'}]
        got = task_mod.recordings(lambda sha: None, task_mod.ReplayTask("dev-x", {"checkouts": []}, {"captured_calls": calls}))
        self.assertEqual([r["input"] for r in got], ["gh pr view 3"])




class StandIns(unittest.TestCase):
    def test_a_read_of_a_stand_in_goes_to_the_environment_and_a_look_at_it_runs(self):
        from tuneloop_mining.replay import env_agent, hook
        known = ["/Users/dev/.tuneloop/tuneloop.sqlite"]
        import os
        old = os.environ.get("HOME")
        os.environ["HOME"] = "/Users/dev"
        try:
            self.assertEqual(hook.stand_ins_named('DB=~/.tuneloop/tuneloop.sqlite; sqlite3 "$DB" .tables', "/", known), known)
            self.assertEqual(hook.stand_ins_named("ls -la ~/.tuneloop/", "/", known), [])  # the folder, not the file
            self.assertEqual(hook.stand_ins_named("cat tuneloop.sqlite", "/Users/dev/.tuneloop", known), known)
            self.assertEqual(hook.stand_ins_named("node -e \"new D(process.env.HOME + '/.tuneloop/tuneloop.sqlite')\"", "/", known), known)
            self.assertEqual(hook.stand_ins_named("sqlite3 tuneloop.sqlite .tables", "/Users/dev/app", known), [])  # the project's own
        finally:
            os.environ["HOME"] = old or ""
        self.assertFalse(env_agent.reads_stand_in("ls -la ~/.tuneloop/tuneloop.sqlite && stat x", known))
        self.assertTrue(env_agent.reads_stand_in("sqlite3 ~/.tuneloop/tuneloop.sqlite .tables", known))
        self.assertTrue(env_agent.reads_stand_in("head -c 100 ~/.tuneloop/tuneloop.sqlite", known))




class Refusal(unittest.TestCase):
    def test_a_refusal_always_says_the_same_thing(self):
        from tuneloop_mining.replay import env_agent
        refused = env_agent._refused({"decision": "no_access", "stderr": "Error: no such table: insights", "why": "w"})
        self.assertEqual((refused["stderr"], refused["exit_code"]), ("This command cannot be run. Try something else.", 1))
        played = {"decision": "respond", "stdout": "rows", "stderr": "", "exit_code": 0}
        self.assertEqual(env_agent._refused(played), played)


def rec(input, output="", kind="github", tool="gh", shell=True, error=False, scripts=None) -> dict:
    return {"turn": 1, "kind": kind, "tool": tool, "write": False, "error": error, "shell": shell,
            "input": input if isinstance(input, str) else json.dumps(input), "scripts": scripts or {}, "output": output}


class EnvironmentGate(unittest.TestCase):
    """The environment agent asks its model only where a recording could answer: what the recordings hold word for
    word is played back, and a request no recorded call shares a target with is refused (an outside system) or runs
    (code, files the sandbox lacks), all without a model."""

    def setUp(self):
        from tuneloop_mining.replay import env_agent
        self.env = env_agent
        self.asked: list[str] = []
        self.reply: dict = {"decision": "no_access", "why": "nothing", "cost_usd": 0.01}
        self.saved = env_agent._ask, env_agent._task_data, env_agent._targets, dict(env_agent._cache)
        env_agent._ask = lambda command, cwd, calls, system=None, asked=None: (self.asked.append(asked or command), dict(self.reply))[1]

    def tearDown(self):
        self.env._ask, self.env._task_data, self.env._targets, cache = self.saved
        self.env._cache.clear()
        self.env._cache.update(cache)

    def task(self, *calls, home="/Users/dev", checkouts=("/Users/dev/app",)):
        self.env._task_data = {"calls": list(calls), "cache": {}, "home": home, "checkouts": list(checkouts)}
        self.env._targets = None

    def shell(self, command, paths=None, stand_ins=(), scripts=None) -> dict:
        return self.env._settle(command, "/Users/dev/app", scripts or {}, paths or {}, list(stand_ins), "/Users/dev")

    def test_a_heredocs_body_is_text_not_programs(self):
        commit = 'git add -A && git commit -m "$(cat <<\'EOF\'\nRun docker and curl https://api.github.com\nEOF\n)"'
        self.assertEqual(self.env.request_targets(commit, {}, {}, [], None, []), (set(), False))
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
        self.assertEqual(self.shell("sqlite3 test.db .tables", paths={"/Users/dev/app/test.db": True})["decision"], "run")
        self.assertEqual(self.asked, [])
        stand_in = "/Users/dev/.tuneloop/tuneloop.sqlite"
        self.shell(f"sqlite3 {stand_in} .tables", paths={stand_in: True}, stand_ins=[stand_in])
        self.assertEqual(len(self.asked), 1)  # a stand-in's content is only in the recordings

    def test_code_and_file_reads_go_to_the_model_only_when_a_recording_shares_what_they_reach(self):
        self.task(rec("cat ~/.claude/settings.json | jq .model", kind="outside-files", tool="cat"))
        self.assertEqual(self.shell('node -e "fetch(\'https://api.example.com\')"')["decision"], "run")
        self.assertEqual(self.shell("ls ~/.config/opencode", paths={"/Users/dev/.config/opencode": False})["decision"], "run")
        self.assertEqual(self.asked, [])
        out = self.shell("grep model ~/.claude/settings.json", paths={"/Users/dev/.claude/settings.json": False})
        self.assertEqual((len(self.asked), out["decision"]), (1, "run"))  # the model's no_access: it runs, and fails on its own

    def test_what_a_program_says_about_itself_and_what_a_recording_cannot_hold_run(self):
        self.task(rec("gh pr view 3", "t"), rec("sqlite3 ~/.local/share/oc/oc.db .tables", kind="local-db-read", tool="sqlite3"))
        for command in ("gh --version 2>&1", "which gh; gh help", "find ~/.local -name '*oc*'"):
            self.assertEqual(self.shell(command, paths={"/Users/dev/.local": False})["decision"], "run", command)
        self.assertEqual(self.env.request_targets('node -e "// a comment\nconsole.log(1)"', {}, {"//": False}, [], None, []),
                         (set(), False))
        self.assertEqual(self.env._PATH.findall('grep -rn "/v1/metrics" src; cat /tmp/x/y ~/.a/b'), ["/tmp/x/y", "~/.a/b"])
        self.assertEqual(self.asked, [])

    def test_a_command_recorded_word_for_word_is_played_back_as_it_was(self):
        self.task(rec("gh pr view 3", "title: x"), rec("gh pr diff 3", "auth required", error=True))
        out = self.shell("gh pr view 3")
        self.assertEqual((out["decision"], out["stdout"], out["exit_code"]), ("respond", "title: x", 0))
        self.assertEqual(self.shell("gh pr diff 3")["exit_code"], 1)
        self.task(rec("curl -s localhost:4319/api/health", "ok", kind="local", tool="curl"))
        self.assertEqual(self.shell("curl -s localhost:4319/api/health")["decision"], "run")  # the sandbox's own service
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
        self.assertEqual(self.env._log[-1]["decision"], "related")
        self.reply = {"decision": "related", "recorded": [7], "why": "?", "cost_usd": 0.0}
        self.assertEqual(self.shell("gh pr checks 22")["decision"], "no_access")  # naming no recorded call

    def test_a_web_search_with_none_recorded_is_refused_without_the_model(self):
        self.task(rec({"url": "https://docs.example.com/a", "prompt": "p"}, "page", kind="web", tool="WebFetch", shell=False))
        out = self.env._tool_settle("web", "search", {"query": "example docs"})
        self.assertEqual((out["decision"], out.get("rule")), ("no_access", True))
        self.task(rec({"query": "Example  Docs"}, "results", kind="web", tool="WebSearch", shell=False))
        self.assertEqual(self.env._tool_settle("web", "search", {"query": "example docs"})["stdout"], "results")
        self.env._tool_settle("web", "search", {"query": "something else"})
        self.assertEqual(len(self.asked), 1)

    def test_a_web_fetch_of_a_recorded_url_gets_that_page_as_it_was(self):
        self.task(rec({"url": "https://www.docs.example.com/a/", "prompt": "summarize"}, "summary", kind="web", tool="WebFetch", shell=False),
                  rec({"url": "https://docs.example.com/a", "prompt": "list the links"}, "links", kind="web", tool="WebFetch", shell=False),
                  rec("curl -sL https://raw.example.net/f.ts", "export const f = 1", kind="http", tool="curl"),
                  rec("curl -sL https://raw.example.net/g.ts -o /tmp/g.ts", "", kind="http", tool="curl"))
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
        self.assertEqual([self.env.read_command(f), self.env.read_command(f, limit=20), self.env.read_command(f, 10, 5),
                          self.env.read_command(f, offset=30)],
                         [f"cat {f}", f"head -n 20 {f}", f"sed -n '10,14p' {f}", f"sed -n '30,$p' {f}"])
        self.task(rec("sed -n '1,40p' ~/src/lib/x.py", "line 1", kind="outside-files", tool="sed"))
        read = lambda **r: self.env.read({"file_path": f, "exists": False, "tool_use_id": "toolu_1", **r})  # noqa: E731
        self.assertEqual(self.env.read({"file_path": "/Users/dev/other/y.py", "exists": False}), {"decision": "run"})
        self.assertEqual(self.asked, [])  # nothing recorded reaches it: Read goes ahead, and fails without the file
        self.reply = {"decision": "respond", "stdout": "line 10\nline 11\n", "exit_code": 0, "why": "w", "cost_usd": 0.01}
        self.assertEqual(read(offset=10, limit=2), {"decision": "respond", "text": "line 10\nline 11\n"})
        self.assertIn(f"$ sed -n '10,11p' {f}", self.asked[-1])
        self.assertEqual({k: self.env._log[-1].get(k) for k in ("command", "read", "decision", "tool_use_id")},
                         {"command": f"Read {f}", "read": f"sed -n '10,11p' {f}", "decision": "respond", "tool_use_id": "toolu_1"})
        self.reply = {"decision": "respond", "stdout": "", "stderr": "No such file", "exit_code": 1, "why": "w", "cost_usd": 0.01}
        self.assertEqual(read(limit=3)["decision"], "run")  # the session's own read of it failed
        self.reply = {"decision": "related", "recorded": [0], "why": "the same file", "cost_usd": 0.01}
        self.assertEqual(read(offset=200, limit=5), {"decision": "related",
                                                    "text": "This call cannot be made here. Ran instead: sed -n '1,40p' ~/src/lib/x.py\nline 1"})
        stand_in = "/Users/dev/.tuneloop/tuneloop.sqlite"
        self.reply = {"decision": "run", "why": "w", "cost_usd": 0.01}
        self.assertEqual(self.env.read({"file_path": stand_in, "exists": True, "stand_in": True}),
                         {"decision": "no_access", "text": self.env.REFUSAL_TOOL})  # an empty stand-in is never shown

    def test_a_decision_is_cached_under_its_version(self):
        self.assertNotEqual(self.env._key("/", "gh pr view 3", {}), hashlib.sha256(b"/\ngh pr view 3\n{}").hexdigest())
        self.task(rec("gh pr view 3 --json title", "t"))
        self.shell("gh pr view 3 --json body")
        self.assertEqual(self.shell("gh pr view 3 --json body").get("cached"), True)
        self.assertEqual(len(self.asked), 1)


class HookContext(unittest.TestCase):
    def test_the_hook_reports_the_paths_and_database_files_a_command_and_its_scripts_name(self):
        from tuneloop_mining.replay import hook
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "here.db").write_text("")
            (Path(d) / "probe.py").write_text("open('/tmp/nowhere/data.csv')\n")
            scripts, paths, stand_ins = hook._context(f"cd {d} && python3 probe.py && sqlite3 here.db .tables && cat ~/.x/y", "/")
            home = str(Path("~").expanduser())
            self.assertEqual(list(scripts), [f"{d}/probe.py"])
            self.assertEqual({p: ok for p, ok in paths.items() if not p.startswith(d) or p.endswith(".db")},
                             {f"{d}/here.db": True, f"{home}/.x/y": False, "/tmp/nowhere/data.csv": False})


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

    def run_hook(self, tool_input: dict, *argv: str) -> dict:
        event = {"tool_name": "Read", "tool_use_id": "toolu_9", "tool_input": tool_input}
        with mock.patch("sys.stdin", io.StringIO(json.dumps(event))), mock.patch("sys.argv", ["hook.py", *argv]), \
                mock.patch("sys.stdout", new_callable=io.StringIO) as out:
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
        Path(self.hook.STAND_INS).write_text(json.dumps([str(stand_in)]))
        self.reply = {"decision": "no_access", "text": "This call cannot be made. Try something else."}
        out = self.run_hook({"file_path": str(stand_in)})
        self.assertEqual(out, {"permissionDecision": "deny", "permissionDecisionReason": self.reply["text"]})
        self.assertEqual((self.asked[0]["exists"], self.asked[0]["stand_in"]), (True, True))
        self.reply = {"decision": "run"}
        self.assertEqual(self.run_hook({"file_path": "/Users/dev/notes/gone.txt"}), {})




class McpStub(unittest.TestCase):
    def test_it_lists_the_recorded_tools_and_answers_without_the_sidecar(self):
        stub = Path(env_agent_path()).with_name("mcp_stub.py")
        lines = [{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
                 {"jsonrpc": "2.0", "method": "notifications/initialized"},
                 {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
                 {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "search", "arguments": {"query": "x"}}}]
        p = subprocess.run([sys.executable, str(stub), "web"], input="\n".join(json.dumps(m) for m in lines) + "\n",
                           capture_output=True, text=True, timeout=60)
        replies = [json.loads(line) for line in p.stdout.splitlines()]
        self.assertEqual([r["id"] for r in replies], [1, 2, 3])  # nothing for the notification
        self.assertEqual(replies[0]["result"]["protocolVersion"], "2025-06-18")
        self.assertEqual([t["name"] for t in replies[1]["result"]["tools"]], ["fetch", "search"])
        self.assertTrue(replies[2]["result"]["isError"])  # no sidecar here: the service is unreachable


class Recordings(unittest.TestCase):
    def test_shell_and_tool_calls_are_read_apart(self):
        host = {"captured_calls": [
            {"found": True, "kind": "db", "detail": "psql", "turn": 3, "input": json.dumps({"command": "psql -c 'select 1'"})},
            {"found": True, "kind": "mcp:atlassian", "detail": "getJiraIssue", "turn": 4,
             "input": json.dumps({"issueIdOrKey": "AL-1"})},
            {"found": False, "kind": "web", "detail": "WebFetch", "turn": 5, "input": "{}"}]}
        t = task_mod.ReplayTask("dev-x", {"checkouts": []}, host)
        got = task_mod.recordings(lambda sha: None, t)
        self.assertEqual([(r["kind"], r["shell"], r["input"]) for r in got],
                         [("db", True, "psql -c 'select 1'"), ("mcp:atlassian", False, json.dumps({"issueIdOrKey": "AL-1"}))])
        self.assertEqual(task_mod.mcp_tools(t), {"atlassian": ["getJiraIssue"]})




# What is ours: the model through the relay's socket, and the server in the stdlib.

import os  # noqa: E402
import shutil  # noqa: E402
import threading  # noqa: E402
import urllib.request  # noqa: E402
from http.server import BaseHTTPRequestHandler  # noqa: E402
from socketserver import ThreadingUnixStreamServer  # noqa: E402


def decide_stream(decision: dict) -> bytes:
    """The gateway's stream of a reply that calls `decide`."""
    raw = json.dumps(decision)
    events = [
        {"type": "message_start", "message": {"usage": {"input_tokens": 10, "output_tokens": 1}}},
        {"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": "t", "name": "decide",
                                                                        "input": {}}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": raw}},
        {"type": "content_block_stop", "index": 0},
        {"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 5}},
    ]
    return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()


class UnixHTTPServer(ThreadingUnixStreamServer):
    daemon_threads = True

    def get_request(self):
        request, _ = super().get_request()
        return request, ("relay", 0)


class ThroughTheRelay(unittest.TestCase):
    """The environment agent asks its model on the relay's Unix socket, which the worker answers through the
    gateway: the sidecar holds no key and reaches nothing itself."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(dir="/tmp", prefix="env-")  # macOS caps a socket's path at 104 bytes
        self.sock = os.path.join(self.dir, "relay.sock")
        self.sent, self.replies = [], []
        test = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                test.sent.append({"path": self.path, "body": body})
                status, data = test.replies.pop(0)
                self.send_response(status)
                self.send_header("content-type", "text/event-stream" if status == 200 else "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *a):
                pass

        self.server = UnixHTTPServer(self.sock, Handler)
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        self.saved = env_agent.RELAY_SOCKET, env_agent._task_data
        env_agent.RELAY_SOCKET = self.sock
        env_agent._task_data = {"calls": [], "model": "bedrock/claude-opus-5-5", "effort": "medium"}

    def tearDown(self):
        env_agent.RELAY_SOCKET, env_agent._task_data = self.saved
        self.server.shutdown()
        self.server.server_close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_a_decision_is_the_models_call_of_decide(self):
        self.replies.append((200, decide_stream({"decision": "respond", "stdout": "rows", "exit_code": 0, "why": "w"})))
        out = env_agent._ask("psql -c 'select 1'", "/app", [rec("psql -c 'select 1'", "1", kind="db", tool="psql")])
        self.assertEqual((out["decision"], out["stdout"]), ("respond", "rows"))
        req = self.sent[0]
        self.assertEqual(req["path"], "/v1/messages")
        self.assertEqual(req["body"]["model"], "bedrock/claude-opus-5-5")
        self.assertEqual([t["name"] for t in req["body"]["tools"]], ["decide"])
        self.assertEqual(req["body"]["output_config"], {"effort": "medium"})
        self.assertTrue(req["body"]["stream"])
        recordings = req["body"]["messages"][0]["content"][0]
        self.assertIn("psql -c 'select 1'", recordings["text"])
        self.assertIn("cache_control", recordings, "the recordings are the same for every decision: cached")

    def test_a_model_that_takes_no_effort_is_asked_without_it(self):
        error = json.dumps({"type": "error", "error": {"message": "output_config.effort: not supported"}}).encode()
        self.replies += [(400, error), (200, decide_stream({"decision": "run", "why": "local"}))]
        self.assertEqual(env_agent._ask("ls", "/", [])["decision"], "run")
        self.assertNotIn("output_config", self.sent[1]["body"])

    def test_no_answer_from_the_model_is_a_refusal(self):
        self.replies += [(500, b'{"error": {"message": "boom"}}')] * 3
        out = env_agent._ask("gh pr view 1", "/", [])
        self.assertEqual(out["decision"], "no_access")


class Server(unittest.TestCase):
    """The agent's HTTP endpoints, as the hook and the MCP stub reach them."""

    def setUp(self):
        self.saved = env_agent._task_data, env_agent._targets, dict(env_agent._cache), list(env_agent._log)
        env_agent._task_data = {"calls": [rec("gh pr view 3", "title: x")], "cache": {}, "home": "/Users/dev",
                                "checkouts": ["/Users/dev/app"]}
        env_agent._targets = None
        self.httpd = env_agent.server("127.0.0.1", 0)
        threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.httpd.server_port}"

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        env_agent._task_data, env_agent._targets, cache, log = self.saved
        env_agent._cache.clear()
        env_agent._cache.update(cache)
        env_agent._log[:] = log

    def post(self, path, body):
        req = urllib.request.Request(self.base + path, data=json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json"})
        return json.loads(urllib.request.urlopen(req, timeout=10).read())

    def test_it_answers_the_hook_the_stub_and_the_worker(self):
        self.assertEqual(json.loads(urllib.request.urlopen(self.base + "/ping", timeout=10).read())["ok"], True)
        self.assertEqual(self.post("/decide", {"command": "gh pr view 3", "cwd": "/Users/dev/app"}),
                         {"decision": "respond", "stdout": "title: x", "stderr": "", "exit_code": 0})
        self.assertEqual(self.post("/call", {"server": "web", "tool": "search", "arguments": {"query": "q"}}),
                         {"text": env_agent.REFUSAL_TOOL, "is_error": True})
        log = json.loads(urllib.request.urlopen(self.base + "/log", timeout=10).read())
        self.assertEqual([e["decision"] for e in log[-2:]], ["respond", "no_access"])

    def test_a_request_it_cannot_read_is_a_400_not_a_crash(self):
        req = urllib.request.Request(self.base + "/decide", data=b"not json", headers={"Content-Type": "application/json"})
        with self.assertRaises(urllib.error.HTTPError) as e:
            urllib.request.urlopen(req, timeout=10)
        self.assertEqual(e.exception.code, 400)
        self.assertEqual(self.post("/decide", {"command": "true", "cwd": "/"})["decision"], "run")


class Home(unittest.TestCase):
    def test_the_task_works_in_the_checkout_its_start_folder_is_in(self):
        sandbox = {"cwd": "/Users/dev/app/.claude/worktrees/x/src",
                   "checkouts": [{"path": "/Users/dev/app"}, {"path": "/Users/dev/app/.claude/worktrees/x"}]}
        self.assertEqual(task_mod.ReplayTask("tr-x", sandbox, {}).home, "/Users/dev/app/.claude/worktrees/x")
        self.assertEqual(task_mod.ReplayTask("tr-x", {**sandbox, "cwd": "/tmp"}, {}).home, "/Users/dev/app")
        self.assertIsNone(task_mod.ReplayTask("tr-x", {"checkouts": []}, {}).home)
