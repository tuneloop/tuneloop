"""How a candidate's harness runs in a cell (docs/task-replay.md §5.2): its
files, its environment, its command, and the few things its own output says
that the cell's loop needs. Claude Code first; enterprise's `agent_flags` and
`agent_env`, ported."""

import json

from tuneloop_mining.replay import harness, relay

CC = harness.CLAUDE_CODE


def test_its_settings_send_shell_and_reads_to_the_hook_and_its_mcp_config_offers_the_recorded_servers():
    files = CC.files("bedrock/claude-sonnet-5-5", 200_000, {"atlassian": ["getJiraIssue"]})
    settings = json.loads(files[f"{harness.CLAUDE_CONFIG}/settings.json"])
    (pre,) = settings["hooks"]["PreToolUse"]
    assert pre["matcher"] == "Bash|Read"
    assert pre["hooks"][0]["command"] == "python3 /tr/hook.py"
    (post,) = settings["hooks"]["PostToolUse"]
    assert (post["matcher"], post["hooks"][0]["command"]) == ("Read", "python3 /tr/hook.py after")
    servers = json.loads(files["/tr/mcp-config.json"])["mcpServers"]
    assert servers == {name: {"command": "python3", "args": ["/tr/mcp_stub.py", name]} for name in ("atlassian", "web")}
    assert json.loads(files["/tr/mcp.json"]) == {"atlassian": ["getJiraIssue"]}


def test_its_auto_memory_is_kept_where_the_sessions_was_so_the_index_and_recorded_reads_line_up():
    """AL-269: Claude Code keeps auto memory under its config folder (`/root/.claude` in the sandbox) unless a user
    setting points elsewhere; the session's folder, where its index is laid in, is that setting. With none, the
    setting is left out and Claude Code keeps its own."""
    folder = "/Users/dev/.claude/projects/-Users-dev-p-app/memory"
    files = CC.files("bedrock/claude-sonnet-5-5", 200_000, {}, memory=folder)
    assert json.loads(files[f"{harness.CLAUDE_CONFIG}/settings.json"])["autoMemoryDirectory"] == folder
    files = CC.files("bedrock/claude-sonnet-5-5", 200_000, {})
    assert "autoMemoryDirectory" not in json.loads(files[f"{harness.CLAUDE_CONFIG}/settings.json"])


def test_every_model_it_picks_is_the_candidate_and_it_reaches_only_the_relay():
    env = CC.env("bedrock/claude-sonnet-5-5")
    assert env["ANTHROPIC_BASE_URL"] == relay.HARNESS_URL
    assert env["TR_ENV_URL"] == relay.ENV_URL
    for var in (
        "ANTHROPIC_MODEL",
        "CLAUDE_CODE_SUBAGENT_MODEL",
        "ANTHROPIC_SMALL_FAST_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    ):
        assert env[var] == "bedrock/claude-sonnet-5-5", var
    assert env["CLAUDE_CODE_SUBAGENT_MODEL_FORCE"] == "1"
    assert env["ANTHROPIC_API_KEY"] and "tl_" not in env["ANTHROPIC_API_KEY"], "a placeholder: the key is the worker's"
    assert env["IS_SANDBOX"] == "1", "it runs as root, which Claude Code allows only in a sandbox"


def test_its_command_resumes_its_session_stops_in_time_and_turns_off_what_a_replay_cannot_use():
    first = CC.command(
        "bedrock/claude-sonnet-5-5", effort=None, session=None, limit=1800, cwd="/Users/dev/app", name="cell_1"
    )
    assert first.startswith('cd /Users/dev/app && TR_RUN=cell_1 PATH=/tr/bin:"$PATH" timeout -k 10 1800 claude -p ')
    assert first == harness._reaped(first.split("; rc=$?", 1)[0], "cell_1"), "what a timed-out run left is killed"
    first = first.split("; rc=$?", 1)[0]
    assert "--resume" not in first
    assert "--model bedrock/claude-sonnet-5-5" in first
    assert "--output-format stream-json --verbose --dangerously-skip-permissions" in first
    assert "--mcp-config /tr/mcp-config.json --strict-mcp-config" in first
    for tool in ("AskUserQuestion", "WebFetch", "WebSearch", "EnterPlanMode", "ExitPlanMode"):
        assert tool in first.split("--disallowedTools", 1)[1]
    assert first.endswith("< /tmp/tr_message.txt")
    again = CC.command("bedrock/claude-sonnet-5-5", effort="high", session="sess-1", limit=60, cwd="/a b", name="c")
    assert "cd '/a b' && TR_RUN=c PATH=/tr/bin:\"$PATH\" timeout -k 10 60 claude -p --resume sess-1 " in again
    assert "--effort high" in again


def test_a_timed_out_run_kills_what_carries_its_mark_and_keeps_its_exit_code():
    got = harness._reaped("cd /w && x", "cell 1")
    assert got == (
        "cd /w && x; rc=$?; if [ $rc -eq 124 ] || [ $rc -eq 137 ]; then "
        "for e in $(grep -lzx 'TR_RUN=cell 1' /proc/[0-9]*/environ 2>/dev/null); do "
        'p="${e#/proc/}"; kill -9 "${p%/environ}" 2>/dev/null; done; fi; exit $rc'
    )
    assert harness._timed(60, "cell 1") == "TR_RUN='cell 1' PATH=/tr/bin:\"$PATH\" timeout -k 10 60 "


def test_its_stream_says_its_session_its_reply_and_whether_it_failed():
    stream = (
        "\n".join(
            json.dumps(e)
            for e in [
                {"type": "system", "subtype": "init", "session_id": "sess-1"},
                {"type": "assistant", "message": {"content": [{"type": "text", "text": "Looking."}]}},
                {
                    "type": "result",
                    "subtype": "success",
                    "is_error": False,
                    "result": "Done: both fixed.",
                    "session_id": "sess-1",
                    "num_turns": 4,
                },
            ]
        )
        + "\nnot json\n"
    )
    run = CC.parse(stream)
    assert (run.session, run.reply, run.ok, run.error) == ("sess-1", "Done: both fixed.", True, None)
    failed = CC.parse(
        json.dumps(
            {
                "type": "result",
                "subtype": "error_during_execution",
                "is_error": True,
                "result": "API Error: 529",
                "session_id": "sess-2",
            }
        )
    )
    assert (failed.ok, failed.error, failed.session) == (False, "API Error: 529", "sess-2")
    nothing = CC.parse("")
    assert (nothing.ok, nothing.session) == (False, None)
    assert "no result" in nothing.error


def test_its_harness_layer_installs_the_pinned_version():
    assert CC.install == f"npm install -g --no-audit --no-fund @anthropic-ai/claude-code@{harness.CLAUDE_CODE_VERSION}"
    assert CC.check == "claude --version"
    assert harness.ADAPTERS["claude-code"] is CC


PI = harness.PI
FIXTURES = __import__("pathlib").Path(__file__).parent / "fixtures" / "harness"


def test_pi_reaches_only_the_relay_with_the_candidate_its_window_and_the_recorded_servers():
    files = PI.files("bedrock/claude-opus-5-5", 1_000_000, {"linear": ["get_issue"]})
    provider = json.loads(files["/tr/pi/models.json"])["providers"]["tuneloop"]
    assert (provider["baseUrl"], provider["api"]) == (relay.HARNESS_URL, "anthropic-messages")
    assert provider["apiKey"] == harness.PLACEHOLDER_KEY and "sk-ant-oat" not in provider["apiKey"], (
        "an OAuth-looking key would switch pi to a subscription's headers"
    )
    assert provider["compat"] == {"sendSessionAffinityHeaders": True, "forceAdaptiveThinking": True}
    (model,) = provider["models"]
    assert (model["id"], model["contextWindow"]) == ("bedrock/claude-opus-5-5", 1_000_000)
    settings = json.loads(files["/tr/pi/settings.json"])
    assert (settings["defaultProvider"], settings["defaultModel"]) == ("tuneloop", "bedrock/claude-opus-5-5")
    assert settings["defaultProjectTrust"] == "never", "a project's own .pi is not loaded"
    servers = json.loads(files["/tr/pi/mcp.json"])["mcpServers"]
    assert set(servers) == {"linear", "web"}
    assert servers["linear"]["args"] == ["/tr/mcp_stub.py", "linear"] and servers["linear"]["exposure"] == "direct"
    assert b"/hook.py" in files["/tr/pi/extensions/replay.ts"]
    assert PI.model_id("bedrock/claude-opus-5-5", {"bedrock/claude-opus-5-5[1m]": {}}) == "bedrock/claude-opus-5-5", (
        "pi reads the window from its config, never from the id"
    )


def test_pi_hands_the_candidate_its_images():
    files = PI.files("bedrock/claude-haiku-5-5", 1_000_000, {})
    (model,) = json.loads(files["/tr/pi/models.json"])["providers"]["tuneloop"]["models"]
    assert model["input"] == ["text", "image"], (
        "pi takes an undeclared model as text-only and swaps every image, a Read's included, for a placeholder"
    )


def test_pi_starts_its_session_under_the_cells_name_and_continues_it():
    env = PI.env("bedrock/claude-opus-5-5")
    assert env["PI_CODING_AGENT_DIR"] == "/tr/pi" and env["PI_OFFLINE"] == "1"
    assert not any(k.startswith("ANTHROPIC") for k in env), "pi's SDK would send ANTHROPIC_CUSTOM_HEADERS"
    first = PI.command(
        "bedrock/claude-opus-5-5", effort="high", session=None, limit=1800, cwd="/Users/dev/app", name="cell_1"
    )
    assert first == harness._reaped(
        'cd /Users/dev/app && TR_RUN=cell_1 PATH=/tr/bin:"$PATH" timeout -k 10 1800 pi --mode json --session-id cell_1 --thinking high '
        "< /tmp/tr_message.txt",
        "cell_1",
    )
    later = PI.command(
        "bedrock/claude-opus-5-5", effort=None, session="cell_1", limit=600, cwd="/Users/dev/app", name="cell_1"
    )
    assert "--session-id cell_1 " in later and "--thinking" not in later


def test_pi_parses_its_reply_and_reads_failure_from_its_stream_not_its_exit():
    ok = PI.parse((FIXTURES / "pi-ok.jsonl").read_text())
    assert (ok.session, ok.reply, ok.ok, ok.error) == ("final-1", "final answer", True, None)
    down = PI.parse((FIXTURES / "pi-unreachable.jsonl").read_text())
    assert (down.ok, down.error) == (False, "Connection error.")
    refused = PI.parse((FIXTURES / "pi-400.jsonl").read_text())
    assert not refused.ok and refused.error.startswith("400 ")
    killed = PI.parse(
        "\n".join(line for line in (FIXTURES / "pi-ok.jsonl").read_text().split("\n") if '"agent_settled"' not in line)
    )
    assert (killed.ok, killed.error) == (False, "pi did not settle: killed, or crashed")
    assert PI.parse("").error == "no reply from pi"


OC = harness.OPENCODE


def test_opencode_reaches_only_the_relay_and_every_model_it_picks_is_the_candidate():
    files = OC.files("fireworks/qwen3.8-max", 1_000_000, {"linear": ["get_issue"]})
    config = json.loads(files["/tr/opencode/opencode.json"])
    assert config["enabled_providers"] == ["tuneloop"], "its own opencode provider is always on otherwise"
    provider = config["provider"]["tuneloop"]
    assert provider["npm"] == "@ai-sdk/anthropic"
    assert provider["options"] == {"baseURL": f"{relay.HARNESS_URL}/v1", "apiKey": harness.PLACEHOLDER_KEY}
    model = provider["models"]["fireworks/qwen3.8-max"]
    assert model["limit"] == {"context": 1_000_000, "output": harness.MAX_OUTPUT}
    assert model["reasoning_options"] == [{"type": "effort", "values": ["low", "medium", "high", "xhigh", "max"]}], (
        "opencode makes effort variants only for ids it knows; --variant is dropped silently otherwise"
    )
    pinned = "tuneloop/fireworks/qwen3.8-max"
    assert config["model"] == config["small_model"] == pinned
    assert {a: c["model"] for a, c in config["agent"].items()} == {a: pinned for a in OC.AGENTS}
    assert config["tools"] == {"webfetch": False} and config["snapshot"] is False
    assert set(config["mcp"]) == {"linear", "web"}
    assert config["mcp"]["linear"]["command"] == ["python3", "/tr/mcp_stub.py", "linear"]
    assert config["mcp"]["linear"]["environment"] == {"TR_ENV_URL": relay.ENV_URL}, "its MCP servers get no env"
    assert config["mcp"]["linear"]["timeout"] == 600_000, "its default is 5 seconds a call"
    assert config["plugin"] == ["file:///tr/opencode/plugin.ts"] and b"/hook.py" in files["/tr/opencode/plugin.ts"]
    assert json.loads(files["/tr/mcp.json"]) == {"linear": ["get_issue"]}
    assert OC.model_id("bedrock/claude-opus-5-5", {"bedrock/claude-opus-5-5[1m]": {}}) == "bedrock/claude-opus-5-5"


def test_opencode_runs_from_its_config_alone_and_continues_its_own_session():
    env = OC.env("bedrock/claude-opus-5-5")
    assert env["OPENCODE_DISABLE_MODELS_FETCH"] == "1"
    assert "OPENCODE_DISABLE_PROJECT_CONFIG" not in env, "it drops the repo's AGENTS.md and CLAUDE.md too"
    assert not any(k.startswith("ANTHROPIC") for k in env)
    first = OC.command(
        "bedrock/claude-opus-5-5", effort="high", session=None, limit=1800, cwd="/Users/dev/app", name="cell_1"
    )
    assert first == harness._reaped(
        'cd /Users/dev/app && OPENCODE_CONFIG_CONTENT="$(cat /tr/opencode/opencode.json)" '
        'TR_RUN=cell_1 PATH=/tr/bin:"$PATH" timeout -k 10 1800 opencode run --auto --format json --title replay '
        "-m tuneloop/bedrock/claude-opus-5-5 --variant high < /tmp/tr_message.txt",
        "cell_1",
    )
    later = OC.command("bedrock/claude-opus-5-5", effort=None, session="ses_1", limit=600, cwd="/w", name="cell_1")
    assert "--session ses_1 " in later and "--variant" not in later and "--session cell_1" not in later


def test_opencode_takes_the_reply_from_the_last_finished_step_and_failure_from_its_stream():
    ok = OC.parse((FIXTURES / "opencode-ok.jsonl").read_text())
    assert (ok.session, ok.reply, ok.ok, ok.error) == ("ses_e56eae0e5ffetWFyuQSE1zq0hW", "All finished.", True, None)
    compacted = OC.parse((FIXTURES / "opencode-compacted.jsonl").read_text())
    assert (compacted.reply, compacted.ok) == ("after compaction", True), (
        "neither the summary nor the synthetic Continue is the reply"
    )
    down = OC.parse((FIXTURES / "opencode-unreachable.jsonl").read_text())
    assert not down.ok and down.error.startswith("Cannot connect to API")
    refused = OC.parse((FIXTURES / "opencode-400.jsonl").read_text())
    assert (refused.ok, refused.error) == (False, "stub says the request is bad")
    killed = OC.parse((FIXTURES / "opencode-killed.jsonl").read_text())
    assert (killed.ok, killed.error) == (False, "the run ended before the model's final reply")
    assert killed.session, "a killed run's session is still continued"


CX = harness.CODEX


def test_codex_reaches_only_the_relay_with_the_candidate_everywhere_and_the_hook_on_its_shell():
    import tomllib

    files = CX.files("bedrock/claude-opus-5-5", 1_000_000, {"linear": ["get_issue"]})
    config = tomllib.loads(files["/tr/codex/config.toml"].decode())
    assert (config["model"], config["review_model"], config["agents"]["default_subagent_model"]) == (
        "bedrock/claude-opus-5-5",
    ) * 3
    assert config["model_catalog_json"] == "/tr/codex/models.json"
    provider = config["model_providers"][config["model_provider"]]
    assert (provider["base_url"], provider["wire_api"]) == (f"{relay.HARNESS_URL}/v1", "responses")
    assert provider["experimental_bearer_token"] == harness.PLACEHOLDER_KEY and "env_key" not in provider
    assert (config["approval_policy"], config["sandbox_mode"], config["web_search"]) == (
        "never",
        "danger-full-access",
        "disabled",
    )
    assert config["allow_login_shell"] is False, "a login shell's profile may reset PATH"
    assert config["features"] == {"plugins": False, "unbounded_connection_retries": False}
    assert (
        config["analytics"] == {"enabled": False} and not config["tools"]["experimental_request_user_input"]["enabled"]
    )
    (hook,) = config["hooks"]["PreToolUse"]
    assert hook["matcher"] == "^Bash$", "apply_patch is its own tool name, and stays out of the hook"
    assert hook["hooks"] == [{"type": "command", "command": "python3 /tr/hook.py", "timeout": 600}]
    assert set(config["mcp_servers"]) == {"linear", "web"}
    assert config["mcp_servers"]["linear"] == {
        "command": "python3",
        "args": ["/tr/mcp_stub.py", "linear"],
        "env": {"TR_ENV_URL": relay.ENV_URL},
        "tool_timeout_sec": 600,
    }
    assert json.loads(files["/tr/codex/candidate.json"]) == {"slug": "bedrock/claude-opus-5-5", "window": 1_000_000}
    assert b"debug" in files["/tr/codex_catalog.py"]
    assert CX.model_id("bedrock/claude-opus-5-5", {"bedrock/claude-opus-5-5[1m]": {}}) == "bedrock/claude-opus-5-5", (
        "Codex would send [1m] on as part of the id"
    )


def test_codex_catalog_copies_its_own_reference_entry_with_the_candidates_id_and_window():
    from tuneloop_mining.replay import codex_catalog

    bundled = {
        "models": [
            {"slug": "gpt-6-sol", "base_instructions": "other"},
            {
                "slug": "gpt-5.5",
                "display_name": "GPT-5.5",
                "base_instructions": "Codex's own",
                "supports_search_tool": True,
                "context_window": 272000,
                "max_context_window": 272000,
                "priority": 13,
                "service_tiers": [{"id": "priority"}],
                "additional_speed_tiers": ["fast"],
                "upgrade": {"model": "gpt-6-sol"},
            },
        ]
    }
    got = codex_catalog.entry(bundled, "fireworks/qwen3.8-max", 200_000)
    assert got["slug"] == got["display_name"] == "fireworks/qwen3.8-max"
    assert (got["context_window"], got["max_context_window"]) == (200_000, 200_000)
    assert (got["base_instructions"], got["supports_search_tool"]) == ("Codex's own", True)
    assert (got["service_tiers"], got["additional_speed_tiers"], got["upgrade"]) == ([], [], None)
    assert bundled["models"][1]["slug"] == "gpt-5.5", "the bundled list is not changed"


def test_codex_sets_on_its_command_line_what_a_task_repos_own_config_must_not_change():
    env = CX.env("bedrock/claude-opus-5-5")
    assert env["CODEX_HOME"] == "/tr/codex" and not any(k.startswith(("OPENAI", "ANTHROPIC")) for k in env)
    first = CX.command(
        "bedrock/claude-opus-5-5", effort="high", session=None, limit=1800, cwd="/Users/dev/app", name="cell_1"
    )
    assert first == harness._reaped(
        "cd /Users/dev/app && python3 /tr/codex_catalog.py /tr/codex/candidate.json /tr/codex/models.json && "
        'TR_RUN=cell_1 PATH=/tr/bin:"$PATH" timeout -k 10 1800 codex exec --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox '
        "--dangerously-bypass-hook-trust -m bedrock/claude-opus-5-5 "
        "-c 'review_model=\"bedrock/claude-opus-5-5\"' -c 'agents.default_subagent_model=\"bedrock/claude-opus-5-5\"' "
        "-c 'model_catalog_json=\"/tr/codex/models.json\"' -c 'web_search=\"disabled\"' "
        "-c 'model_reasoning_effort=\"high\"' -c 'agents.default_subagent_reasoning_effort=\"high\"' "
        "- < /tmp/tr_message.txt",
        "cell_1",
    )
    later = CX.command(
        "bedrock/claude-opus-5-5", effort=None, session="01a1-thread", limit=600, cwd="/w", name="cell_1"
    )
    assert " codex exec resume --json " in later and " 01a1-thread - < /tmp/tr_message.txt;" in later
    assert "model_reasoning_effort" not in later and " cell_1 -" not in later


def test_codex_parses_its_reply_and_reads_failure_from_its_turn():
    ok = CX.parse((FIXTURES / "codex-ok.jsonl").read_text())
    assert (ok.session, ok.reply, ok.ok, ok.error) == ("01a1a915-ef5a-7833-99c7-d9e1324f9f61", "ROOT-FINAL", True, None)
    retried = CX.parse((FIXTURES / "codex-retried.jsonl").read_text())
    assert (retried.reply, retried.ok) == ("done", True), "its error events are retries, not failures"
    refused = CX.parse((FIXTURES / "codex-400.jsonl").read_text())
    assert not refused.ok and "rejects this" in refused.error
    down = CX.parse((FIXTURES / "codex-unreachable.jsonl").read_text())
    assert (down.ok, down.error) == (False, "Connection failed: error sending request")
    failed = CX.parse((FIXTURES / "codex-failed.jsonl").read_text())
    assert (failed.ok, failed.error) == (False, "stream disconnected before completion: upstream exploded")
    killed = CX.parse((FIXTURES / "codex-killed.jsonl").read_text())
    assert (killed.ok, killed.error) == (False, "the turn never completed: killed, or crashed") and killed.session


def test_every_harness_is_in_the_layer():
    from tuneloop_mining.replay import layer

    assert layer.bundle() == (
        f"claude-code={harness.CLAUDE_CODE_VERSION},codex={harness.CODEX_VERSION},"
        f"opencode={harness.OPENCODE_VERSION},pi={harness.PI_VERSION}"
    )
