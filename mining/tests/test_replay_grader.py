"""What the grader is given (docs/internal/task-replay.md §5.7): enterprise's tests for `grader.py`'s inputs
(`eval/taskreplay/replay/test_replay.py`: GraderInputs, EnvironmentJudgment), with the candidate's session
as the gateway rebuilt it (§5.6) in place of Claude Code's stream output, so every harness's reads the same."""

from __future__ import annotations

import unittest

from tuneloop_mining.replay import grader, history


def user(text: str, rid: str) -> dict:
    return {"kind": "user", "text": text, "requestId": rid, "blocks": [{"type": "text", "text": text}]}


def said(*blocks) -> dict:
    return {"kind": "assistant", "blocks": list(blocks)}


def text(t: str) -> dict:
    return {"type": "text", "text": t}


def use(i: str, name: str) -> dict:
    return {"type": "tool_use", "id": i, "name": name}


def result(i: str, content, error: bool = False, agent: str | None = None) -> dict:
    e = {"kind": "user", "blocks": [{"type": "tool_result", "toolUseId": i, "content": content, "isError": error}]}
    return {**e, "agentId": agent} if agent else e


def call(i: str, name: str, action: str, inp: dict, raw="") -> dict:
    return {"id": i, "name": name, "action": action, "input": inp, "result": {"raw": raw}}


REVIEW = {
    "sessionId": "cand",
    "events": [
        user("review PR 3", "q1"),
        said(text("Looking at the PR."), use("a", "Bash")),
        result("a", "diff --git a/x b/x"),
        said(use("w", "Write"), use("e", "Edit")),
        result("w", "File created"),
        result("e", "The file /r/src/a.ts has been updated."),
        said(text("One major issue: the save races.")),
    ],
    "toolCalls": [
        call("a", "Bash", "shell", {"command": "gh pr diff 3"}),
        call("w", "Write", "file_write", {"file_path": "/Users/me/notes/review.md", "content": "x"}),
        call("e", "Edit", "file_write", {"file_path": "/r/src/a.ts", "old_string": "a", "new_string": "b"}),
    ],
}


AGENT_MESSAGE = (
    'Another Claude session sent a message:\n<agent-message from="a1">\nRed evidence recorded.\n</agent-message>'
)
MESSAGED = {
    "events": [
        user("[Current time: Mon 2026-10-30 17:54 UTC]\n\nfix it", "q1"),
        said(text("Started a helper."), use("a", "Bash")),
        result("a", "ok"),
        user(AGENT_MESSAGE, "q2"),
        said(text("Noted."), use("b", "Bash")),
        result("b", "2 passed"),
        user("[Current time: Mon 2026-10-30 18:55 UTC]\n\nthe parser", "q3"),
        said(use("c", "Edit")),
        result("c", "updated"),
        said(text("Fixed.")),
    ],
    "toolCalls": [
        call("a", "Bash", "shell", {"command": "git status"}),
        call("b", "Bash", "shell", {"command": "pytest"}),
        call("c", "Edit", "file_write", {"file_path": "/r/parser.py"}),
    ],
}


class GraderInputs(unittest.TestCase):
    def test_the_conversation_is_messages_and_replies_without_tool_calls(self):
        self.assertEqual(
            grader.conversation(REVIEW, ["review PR 3"]),
            "[user]\nreview PR 3\n\n[candidate]\nLooking at the PR.\n\n[candidate]\nOne major issue: the save races.\n",
        )

    def test_each_agent_run_starts_at_the_message_sent(self):
        doc = {
            "events": [
                user("[Current time: Mon]\n\nfix it", "q1"),
                said(text("Which file?")),
                user("[Current time: Mon]\n\nthe parser", "q2"),
                said(text("Fixed.")),
            ],
            "toolCalls": [],
        }
        self.assertEqual(
            grader.conversation(doc, ["fix it", "the parser"]),
            "[user]\nfix it\n\n[candidate]\nWhich file?\n\n[user]\nthe parser\n\n[candidate]\nFixed.\n",
        )

    def test_a_subagents_message_to_the_main_thread_is_shown_as_it_came_never_paired_with_a_message_sent(self):
        # Claude Code delivers a background subagent's message as a user turn mid-run (AL-260): the session is
        # shown as it went, so the messages sent after it stay on their own turns
        self.assertEqual(
            grader.conversation(MESSAGED, ["fix it", "the parser"]),
            "[user]\nfix it\n\n[candidate]\nStarted a helper.\n\n"
            f"[user]\n{AGENT_MESSAGE}\n\n[candidate]\nNoted.\n\n"
            "[user]\nthe parser\n\n[candidate]\nFixed.\n",
        )

    def test_a_harness_marker_quoted_in_the_history_leaves_the_first_message_the_users(self):
        # the first message carries the session before the task as a transcript: a rejected call's result and a
        # tool's output quoting a slash command are in it, but the message is still the one the cell sent
        prefix = {
            "events": [
                user("tidy the parser", "p1"),
                said(use("e", "Edit"), use("g", "Bash")),
                result("e", "The user doesn't want to proceed with this tool use. The tool use was rejected.", True),
                result("g", "src/turn.rs: <command-name>/model</command-name>"),
                said(text("Left it as it was.")),
            ],
            "toolCalls": [],
        }
        transcript, _ = history.text_history(prefix, 100_000)
        first = history.text_first_message(transcript, "now the date bug")
        doc = {"events": [user(f"[Current time: Mon]\n\n{first}", "q1"), said(text("Fixed it."))], "toolCalls": []}
        self.assertEqual(
            grader.conversation(doc, ["[Current time: Mon]\n\nnow the date bug"]),
            "[user]\n[Current time: Mon]\n\nnow the date bug\n\n[candidate]\nFixed it.\n",
        )

    def test_a_tool_search_result_is_inside_the_run_not_the_user_speaking(self):
        # Claude Code writes "Tool loaded." as a text block beside a ToolSearch result
        loaded = {
            "kind": "user",
            "text": "Tool loaded.",
            "blocks": [
                {
                    "type": "tool_result",
                    "toolUseId": "s",
                    "content": [{"type": "tool_reference", "tool_name": "Monitor"}],
                },
                {"type": "text", "text": "Tool loaded."},
            ],
        }
        doc = {
            "events": [
                user("[Current time: Mon]\n\nfix it", "q1"),
                said(use("s", "ToolSearch")),
                loaded,
                said(text("Fixed.")),
            ],
            "toolCalls": [],
        }
        self.assertEqual(grader.conversation(doc, ["fix it"]), "[user]\nfix it\n\n[candidate]\nFixed.\n")

    def test_reading_an_image_is_inside_the_run_not_the_user_speaking(self):
        # Claude Code writes a note beside a Read of an image (11-11); a candidate reads the images it is sent
        note = (
            "[Image: original 2284x1100, displayed at 2000x963. Multiply coordinates by 1.14 to map to original image.]"
        )
        read = {
            "kind": "user",
            "text": note,
            "blocks": [
                {
                    "type": "tool_result",
                    "toolUseId": "r",
                    "content": [{"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": ""}}],
                },
                {"type": "text", "text": note},
            ],
        }
        sent = "what's this? [Image #1: /tr/attached/a.png]"
        doc = {
            "events": [user(sent, "q1"), said(use("r", "Read")), read, said(text("A typo."))],
            "toolCalls": [],
        }
        self.assertEqual(grader.conversation(doc, [sent]), f"[user]\n{sent}\n\n[candidate]\nA typo.\n")

    def test_findings_reported_to_the_user_are_part_of_the_conversation_once_the_call_went_through(self):
        finding = {
            "file": "a.rs",
            "line": 7,
            "short_summary": "races",
            "summary": "two saves interleave",
            "failure_scenario": "two tabs save at once",
            "verdict": "CONFIRMED",
        }
        doc = {
            "events": [
                user("review", "q1"),
                said(use("t1", "ReportFindings")),
                result("t1", "<tool_use_error>InputValidationError</tool_use_error>", error=True),
                said(use("t2", "ReportFindings")),
                result("t2", "1 findings reported."),
                said(text("Review done.")),
            ],
            "toolCalls": [
                call("t1", "ReportFindings", "other", {"findings": [{"bad": 1}]}),
                call("t2", "ReportFindings", "other", {"findings": [finding]}),
            ],
        }
        self.assertEqual(
            grader.conversation(doc, ["review"]),
            "[user]\nreview\n\n[candidate, shown to the user by ReportFindings]\n- a.rs:7 — races\n"
            "  two saves interleave\n  Fails when: two tabs save at once\n  (CONFIRMED)\n\n[candidate]\nReview done.\n",
        )

    def test_files_written_outside_the_checkouts_are_listed(self):
        self.assertEqual(grader.written(REVIEW, ["/r"]), ["/Users/me/notes/review.md"])

    def test_only_what_the_environment_answered_goes_to_the_grader(self):
        entries = [
            {"command": "ls", "decision": "run"},
            {"command": "psql -c 'select count(*) from t'", "decision": "respond", "stdout": "42"},
            {
                "command": "github.create_review {}",
                "tool": True,
                "decision": "no_access",
                "stderr": "refused",
                "why": "a write",
            },
            {
                "command": "gh pr diff 3",
                "decision": "related",
                "stdout": "This command cannot be run here. Ran instead: gh pr view 3\ntitle",
            },
        ]
        self.assertEqual(
            [(o["call"][:4], o["answered"], o["answer"][:4]) for o in grader.outside(entries)],
            [
                ("psql", "played back", "42"),
                ("gith", "no access", "refu"),
                ("gh p", "related call shown instead", "This"),
            ],
        )

    def test_with_no_session_rebuilt_the_conversation_is_the_harness_replies(self):
        self.assertEqual(grader.conversation(None, ["fix it"], ["Fixed."]), "[user]\nfix it\n\n[candidate]\nFixed.\n")
        self.assertIn("could not be rebuilt", grader.trace(None, ["fix it"], []))


class EnvironmentJudgment(unittest.TestCase):
    def test_the_trace_marks_what_the_environment_answered_and_what_failed(self):
        doc = {
            "events": [
                user("summarize the data", "q1"),
                said(use("a", "Bash")),
                result("a", "This command cannot be run. Try something else.", error=True),
                said(use("b", "Read")),
                result("b", [{"type": "text", "text": "1 x = 1"}]),
            ],
            "toolCalls": [
                call("a", "Bash", "shell", {"command": "sqlite3 db .tables"}),
                call("b", "Read", "file_read", {"file_path": "/r/a.py"}),
            ],
        }
        entries = [{"command": "sqlite3 db .tables", "decision": "no_access"}]
        got = grader.trace(doc, ["summarize the data"], entries, ["The history was compacted."])
        self.assertTrue(got.startswith("The history was compacted."))
        self.assertIn("=== user turn 1: summarize the data", got)
        self.assertIn("[Bash] [environment: refused] [error]\n$ sqlite3 db .tables\nThis command cannot be run.", got)
        self.assertIn("[Read]\n$ /r/a.py\n1 x = 1", got)

    def test_the_trace_lists_each_call_under_the_user_turn_it_followed(self):
        got = grader.trace(MESSAGED, ["fix it", "the parser"], [])
        # the message sent second came after the call the subagent's message led to
        self.assertLess(got.index("$ pytest"), got.index("the parser"))
        order = ["=== user turn 1: fix it", "$ git status", f"=== user turn 2: {AGENT_MESSAGE[:40]}", "$ pytest"]
        order += ["=== user turn 3: the parser", "$ /r/parser.py"]
        at = [got.index(s) for s in order]
        self.assertEqual(at, sorted(at))

    def test_a_subagents_calls_are_in_the_trace_under_the_call_that_spawned_it(self):
        doc = {
            "events": [
                user("look around", "q1"),
                said(use("s", "Task")),
                {"kind": "assistant", "agentId": "ag1", "blocks": [use("c", "Bash")]},
                result("c", "a.py", agent="ag1"),
                result("s", "found a.py"),
            ],
            "toolCalls": [
                call("s", "Task", "task_spawn", {"prompt": "list files"}),
                call("c", "Bash", "shell", {"command": "ls"}, raw="a.py"),
            ],
            "subagents": [{"agentId": "ag1", "toolUseId": "s"}],
        }
        got = grader.trace(doc, ["look around"], [{"command": "ls", "decision": "run", "tool_use_id": "c"}])
        self.assertLess(got.index("[Task]"), got.index("[Bash]\n$ ls\na.py"))
