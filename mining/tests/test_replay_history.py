"""Text history (docs/internal/task-replay.md §5.2): the session before a task as a
plain-text transcript atop its first message, for every harness. Enterprise's
`history.text_history`, ported with its tests."""

import unittest

from tuneloop_mining.replay import history


def _user(text: str, **kw) -> dict:
    return {"kind": "user", "text": text, "blocks": [], **kw}


def _agent(*blocks: dict) -> dict:
    return {"kind": "assistant", "blocks": list(blocks)}


def _results(*blocks: dict) -> dict:
    return {"kind": "user", "text": "", "blocks": list(blocks)}


class TextHistory(unittest.TestCase):
    PREFIX = {
        "events": [
            _user("old work, before the compaction"),
            {"kind": "system", "subtype": "compact_boundary", "text": "Conversation compacted"},
            _user("This session is being continued from a previous conversation. Summary: we built the parser."),
            _user(
                "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>"
            ),
            _user("fix the date bug <system-reminder>noise</system-reminder>"),
            _agent(
                {"type": "thinking", "thinking": "", "signature": "x"},
                {"type": "text", "text": "Looking."},
                {"type": "tool_use", "id": "t1", "name": "Read", "input": {"file_path": "/r/a.py"}},
            ),
            _results(
                {
                    "type": "tool_result",
                    "toolUseId": "t1",
                    "isError": False,
                    "content": [{"type": "text", "text": "     1\tdef parse(): ..."}, {"type": "image", "source": {}}],
                }
            ),
            _agent({"type": "tool_use", "id": "t2", "name": "exec_command", "input": {"cmd": "pytest"}}),
            {"kind": "assistant", "isSidechain": True, "blocks": [{"type": "text", "text": "a subagent's own step"}]},
            _user("[Request interrupted by user]"),
            _user("now the time zones"),
            _agent({"type": "text", "text": "Done: both fixed."}),
        ],
        "toolCalls": [
            {
                "id": "t2",
                "name": "exec_command",
                "input": {"cmd": "pytest"},
                "result": {"isError": True, "raw": {"stdout": "1 failed"}},
            }
        ],
    }

    def test_the_conversation_since_the_compaction_reads_as_the_model_saw_it(self):
        text, stats = history.text_history(self.PREFIX, budget=100_000)
        self.assertNotIn("old work", text)
        self.assertTrue(text.startswith("[summary of the earlier conversation]"))
        self.assertIn("[the user ran /model opus]", text)
        self.assertIn("[user]\nfix the date bug", text)
        self.assertNotIn("noise", text)
        self.assertIn(
            '[you called Read]\n{"file_path": "/r/a.py"}\n[result]\n     1\tdef parse(): ...\n'
            "[an image: not in this transcript]",
            text,
        )
        self.assertIn(
            '[you called exec_command]\n{"cmd": "pytest"}\n[result (error)]\n1 failed', text
        )  # from the normalized call
        self.assertIn("[the user interrupted you]", text)
        self.assertNotIn("subagent's own step", text)
        self.assertTrue(text.endswith("[you]\nDone: both fixed."))
        self.assertEqual((stats["results_cut"], stats["items_left_out"]), (0, 0))

    def test_each_block_of_a_message_is_judged_on_its_own(self):
        # Claude Code batches its own blocks with what the developer typed: a `!` command's caveat, input and output
        # with the next ask, or a slash command's echo after one. The developer's blocks are still theirs.
        def said(*texts):
            return {"kind": "user", "text": "\n".join(texts), "blocks": [{"type": "text", "text": t} for t in texts]}

        shell = said(
            "<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request."
            "</local-command-caveat>",
            "<bash-input>make test</bash-input>",
            "<bash-stdout>2 failed</bash-stdout>",
            "Round 2 review. Are these worth fixing?",
        )
        echo = said(
            "and switch to opus for this", "<command-name>/model</command-name>\n<command-args>opus</command-args>"
        )
        text, _ = history.text_history(
            {"events": [shell, _agent({"type": "text", "text": "Looking."}), echo]}, budget=100_000
        )
        self.assertIn(
            "[the user ran in the shell]\nmake test\n\n[shell output]\n2 failed\n\n"
            "[user]\nRound 2 review. Are these worth fixing?",
            text,
        )
        self.assertIn("[user]\nand switch to opus for this\n\n[the user ran /model opus]", text)
        self.assertNotIn("local-command-caveat", text)

    def test_a_background_tasks_event_is_a_note_and_no_turn_of_the_developers(self):
        # An imported Claude Code transcript records the event as a <task-notification>; the wire carries it as a
        # reminder (crates/core/src/turn.rs, `BackgroundEvent`). Nobody typed it, so it opens no turn.
        note = (
            '<task-notification>\n<task-id>b1</task-id>\n<summary>Background command "make" completed</summary>\n'
            "</task-notification>"
        )
        event = {"kind": "user", "text": note, "blocks": [{"type": "text", "text": note}]}
        self.assertFalse(history.is_real_user_event(event))
        text, _ = history.text_history(
            {"events": [_user("run make in the background"), _agent({"type": "text", "text": "Started."}), event]},
            budget=100_000,
        )
        self.assertTrue(text.endswith(f"[you]\nStarted.\n\n[notification]\n{note}"))

    def test_a_message_typed_mid_turn_reads_as_the_developer_typed_it(self):
        wrapped = (
            "The user sent a new message while you were working:\nbranch off from main please\n\nThis is how Claude "
            "Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool "
            "result, rather than as a separate conversation turn. Address the message above as you continue this turn."
        )
        prefix = {
            "events": [
                _user("fix the build"),
                _agent({"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "make"}}),
                {
                    "kind": "user",
                    "text": wrapped,
                    "blocks": [
                        {"type": "tool_result", "toolUseId": "t1", "isError": False, "content": "ok"},
                        {"type": "text", "text": wrapped},
                    ],
                },
                _agent({"type": "text", "text": "Branched."}),
            ]
        }
        text, _ = history.text_history(prefix, budget=100_000)
        self.assertIn("[user]\nbranch off from main please\n\n[you]\nBranched.", text)
        self.assertNotIn("while you were working", text)

    def test_over_budget_the_oldest_results_are_cut_first_and_the_last_turn_stays_whole(self):
        big = lambda i: _results({"type": "tool_result", "toolUseId": f"b{i}", "content": f"{i}" * 20_000})
        call = lambda i: _agent({"type": "tool_use", "id": f"b{i}", "name": "Bash", "input": {"command": f"cat {i}"}})
        prefix = {
            "events": [
                _user("first"),
                call(1),
                big(1),
                _user("second"),
                call(2),
                big(2),
                _user("third"),
                call(3),
                big(3),
            ]
        }
        text, stats = history.text_history(prefix, budget=48_000)
        self.assertLessEqual(len(text), 48_000)
        self.assertEqual(stats["results_cut"], 1)
        self.assertIn("characters cut", text.split("[user]\nsecond")[0])
        self.assertIn("3" * 20_000, text)  # the turn the task answers is untouched
        self.assertIn("2" * 20_000, text)
        message = history.text_first_message(text, "and the fourth")
        self.assertTrue(message.startswith(history.TEXT_PREAMBLE))
        self.assertTrue(message.endswith("The user's next message:\n\nand the fourth"))
