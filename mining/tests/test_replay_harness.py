"""How a candidate's harness runs in a cell (docs/task-replay.md §5.2): its
files, its environment, its command, and the few things its own output says
that the cell's loop needs. Claude Code first; enterprise's `agent_flags` and
`agent_env`, ported."""

import json

from tuneloop_mining.replay import harness, relay


CC = harness.CLAUDE_CODE


def test_its_settings_send_shell_and_reads_to_the_hook_and_its_mcp_config_offers_the_recorded_servers():
    files = CC.files({"atlassian": ["getJiraIssue"]})
    settings = json.loads(files[f"{harness.CLAUDE_CONFIG}/settings.json"])
    pre, = settings["hooks"]["PreToolUse"]
    assert pre["matcher"] == "Bash|Read"
    assert pre["hooks"][0]["command"] == "python3 /tr/hook.py"
    post, = settings["hooks"]["PostToolUse"]
    assert (post["matcher"], post["hooks"][0]["command"]) == ("Read", "python3 /tr/hook.py after")
    servers = json.loads(files["/tr/mcp-config.json"])["mcpServers"]
    assert servers == {name: {"command": "python3", "args": ["/tr/mcp_stub.py", name]} for name in ("atlassian", "web")}
    assert json.loads(files["/tr/mcp.json"]) == {"atlassian": ["getJiraIssue"]}


def test_every_model_it_picks_is_the_candidate_and_it_reaches_only_the_relay():
    env = CC.env("bedrock/claude-sonnet-5-5")
    assert env["ANTHROPIC_BASE_URL"] == relay.HARNESS_URL
    assert env["TR_ENV_URL"] == relay.ENV_URL
    for var in ("ANTHROPIC_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL", "ANTHROPIC_SMALL_FAST_MODEL",
                "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"):
        assert env[var] == "bedrock/claude-sonnet-5-5", var
    assert env["CLAUDE_CODE_SUBAGENT_MODEL_FORCE"] == "1"
    assert env["ANTHROPIC_API_KEY"] and "tl_" not in env["ANTHROPIC_API_KEY"], "a placeholder: the key is the worker's"
    assert env["IS_SANDBOX"] == "1", "it runs as root, which Claude Code allows only in a sandbox"


def test_its_command_resumes_its_session_stops_in_time_and_turns_off_what_a_replay_cannot_use():
    first = CC.command("bedrock/claude-sonnet-5-5", effort=None, session=None, limit=1800, cwd="/Users/dev/app")
    assert first.startswith("cd /Users/dev/app && timeout -k 10 1800 claude -p ")
    assert "--resume" not in first
    assert "--model bedrock/claude-sonnet-5-5" in first
    assert "--output-format stream-json --verbose --dangerously-skip-permissions" in first
    assert "--mcp-config /tr/mcp-config.json --strict-mcp-config" in first
    for tool in ("AskUserQuestion", "WebFetch", "WebSearch", "EnterPlanMode", "ExitPlanMode"):
        assert tool in first.split("--disallowedTools", 1)[1]
    assert first.endswith("< /tmp/tr_message.txt")
    again = CC.command("bedrock/claude-sonnet-5-5", effort="high", session="sess-1", limit=60, cwd="/a b")
    assert "cd '/a b' && timeout -k 10 60 claude -p --resume sess-1 " in again
    assert "--effort high" in again


def test_its_stream_says_its_session_its_reply_and_whether_it_failed():
    stream = "\n".join(json.dumps(e) for e in [
        {"type": "system", "subtype": "init", "session_id": "sess-1"},
        {"type": "assistant", "message": {"content": [{"type": "text", "text": "Looking."}]}},
        {"type": "result", "subtype": "success", "is_error": False, "result": "Done: both fixed.", "session_id": "sess-1",
         "num_turns": 4},
    ]) + "\nnot json\n"
    run = CC.parse(stream)
    assert (run.session, run.reply, run.ok, run.error) == ("sess-1", "Done: both fixed.", True, None)
    failed = CC.parse(json.dumps({"type": "result", "subtype": "error_during_execution", "is_error": True,
                                  "result": "API Error: 529", "session_id": "sess-2"}))
    assert (failed.ok, failed.error, failed.session) == (False, "API Error: 529", "sess-2")
    nothing = CC.parse("")
    assert (nothing.ok, nothing.session) == (False, None)
    assert "no result" in nothing.error


def test_its_harness_layer_installs_the_pinned_version():
    assert CC.install == f"npm install -g --no-audit --no-fund @anthropic-ai/claude-code@{harness.CLAUDE_CODE_VERSION}"
    assert CC.check == "claude --version"
    assert harness.ADAPTERS["claude-code"] is CC
