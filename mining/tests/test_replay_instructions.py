"""The instruction files Claude Code loaded at a session's start (AL-269), read back from its first request's
instructions block: the only copy mining has of the user's CLAUDE.md and auto-memory index."""

from tuneloop_mining.replay import instructions
from tuneloop_mining.replay import task as task_mod

HEADER = (
    "Codebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These "
    "instructions OVERRIDE any default behavior and you MUST follow them exactly as written."
)
MEMORY = "/Users/dev/.claude/projects/-Users-dev-p-app/memory/MEMORY.md"


def block(*files: tuple[str, str, str]) -> str:
    """The block as Claude Code writes it: each file's path, what it is, and its trimmed text."""
    shown = "\n\n".join(f"Contents of {path} ({label}):\n\n{text}" for path, label, text in files)
    return f"<system-reminder>\n{HEADER}\n\n{shown}\n</system-reminder>\n"


def first_request(*content) -> dict:
    return {"model": "m", "messages": [{"role": "user", "content": list(content)}]}


def test_each_file_claude_code_loaded_is_read_from_the_first_request_with_what_it_is():
    """Each file's text runs to the next file's header, or to the block's end; Claude Code trimmed it, so its last
    newline is put back. A heading in a file is no header of the block's."""
    body = first_request(
        {"type": "text", "text": "<system-reminder>\nAs you answer the user's questions...\n</system-reminder>\n"},
        {
            "type": "text",
            "text": block(
                ("/Users/dev/.claude/CLAUDE.md", "user's private global instructions for all projects", "Be terse."),
                ("/Users/dev/p/app/CLAUDE.md", "project instructions, checked into the codebase", "# App\n\nRun make."),
                ("/Users/dev/p/app/CLAUDE.local.md", "user's private project instructions, not checked in", "Mine."),
                (MEMORY, "user's auto-memory, persists across conversations", "# Memory Index\n\n- [A](a.md) — hook"),
            ),
        },
        {"type": "text", "text": "fix the bug"},
    )
    assert instructions.of(body) == [
        {"path": "/Users/dev/.claude/CLAUDE.md", "kind": "user", "text": "Be terse.\n"},
        {"path": "/Users/dev/p/app/CLAUDE.md", "kind": "project", "text": "# App\n\nRun make.\n"},
        {"path": "/Users/dev/p/app/CLAUDE.local.md", "kind": "local", "text": "Mine.\n"},
        {"path": MEMORY, "kind": "memory", "text": "# Memory Index\n\n- [A](a.md) — hook\n"},
    ]


def test_an_organizations_files_and_ones_claude_code_does_not_name_are_left_out_but_still_end_the_file_before():
    """A managed file is the organization's, not the user's; one from the machine's managed folder is quoted as
    unverified; a kind a later Claude Code adds is unknown. None is laid in, and none runs into the file before."""
    body = first_request(
        block(
            ("/Users/dev/.claude/CLAUDE.md", "user's private global instructions for all projects", "Be terse."),
            ("/Library/Application Support/ClaudeCode/CLAUDE.md", "organization-managed policy instructions", "No."),
            ("/etc/claude-code/CLAUDE.md", "instructions from this machine's managed folder. Not verified", "> Hm."),
            ("/Users/dev/.claude/team/CLAUDE.md", "team instructions", "Team."),
            (MEMORY, "user's auto-memory, persists across conversations", "# Memory Index"),
        )
    )
    assert instructions.of(body) == [
        {"path": "/Users/dev/.claude/CLAUDE.md", "kind": "user", "text": "Be terse.\n"},
        {"path": MEMORY, "kind": "memory", "text": "# Memory Index\n"},
    ]


def test_a_first_request_without_the_block_has_none():
    assert instructions.of(first_request({"type": "text", "text": "fix the bug"})) == []
    assert instructions.of({"input": [{"role": "user", "content": "fix the bug"}]}) == [], "another wire's"
    assert instructions.of(None) == []


def test_the_block_is_found_in_a_message_sent_as_one_string_too():
    body = {
        "messages": [
            {
                "role": "user",
                "content": block((MEMORY, "user's auto-memory, persists across conversations", "x")) + "go",
            }
        ]
    }
    assert instructions.of(body) == [{"path": MEMORY, "kind": "memory", "text": "x\n"}]


def kept(*files: tuple[str, str, str]):
    """A task whose prep kept these instruction files (path, kind, text), and its blobs."""
    blobs = {f"sha:{path}": text.encode() for path, _, text in files}
    sandbox = {
        "cwd": "/Users/dev/p/app",
        "instructions": [{"path": p, "kind": k, "blob": f"sha:{p}"} for p, k, _ in files],
    }
    return task_mod.ReplayTask("tr-x", sandbox, {}), blobs.get


def test_a_run_lays_each_in_where_the_sessions_claude_code_had_it_and_a_users_own_where_the_runs_looks():
    """The run's Claude Code reads the user's files from its own config folder (`CLAUDE_CONFIG_DIR`), so one from
    the developer's `~/.claude` goes to the same place there; one from a folder of another name can't be placed.
    The memory index stays where it was: the run's Claude Code is pointed at its folder."""
    task, read = kept(
        ("/Users/dev/.claude/CLAUDE.md", "user", "Be terse.\n"),
        ("/Users/dev/.claude/rules/style.md", "user", "Tabs.\n"),
        ("/Users/dev/.config/claude/CLAUDE.md", "user", "Elsewhere.\n"),
        ("/Users/dev/p/app/CLAUDE.local.md", "local", "Mine.\n"),
        (MEMORY, "memory", "# Memory Index\n"),
    )
    assert instructions.placed(task, read, "/Users/dev") == {
        "/root/.claude/CLAUDE.md": "Be terse.\n",
        "/root/.claude/rules/style.md": "Tabs.\n",
        "/Users/dev/p/app/CLAUDE.local.md": "Mine.\n",
        MEMORY: "# Memory Index\n",
    }
    assert instructions.memory(task) == "/Users/dev/.claude/projects/-Users-dev-p-app/memory"


def test_a_task_prepped_before_has_none_and_keeps_claude_codes_own_memory_folder():
    task = task_mod.ReplayTask("tr-x", {"cwd": "/Users/dev/p/app"}, {})
    assert instructions.placed(task, lambda sha: None, "/Users/dev") == {}
    assert instructions.memory(task) is None


def test_antigravity_user_rules_place_global_into_effective_home_gemini_md_and_tag_named_rules_always_on():
    task, read = kept(
        ("/root/.gemini/GEMINI.md", "antigravity_user", "Always use worktrees.\n"),
        ("/root/.gemini/config/rules/style.md", "antigravity_user", "Prefer terse diffs.\n"),
    )
    assert instructions.placed(task, read, "/Users/dev") == {
        "/Users/dev/.gemini/GEMINI.md": "Always use worktrees.\n",
        "/Users/dev/.gemini/config/rules/style.md": "---\ntrigger: always_on\n---\n\nPrefer terse diffs.\n",
    }
    assert instructions.placed(task, read, None) == {
        "/root/.gemini/GEMINI.md": "Always use worktrees.\n",
        "/root/.gemini/config/rules/style.md": "---\ntrigger: always_on\n---\n\nPrefer terse diffs.\n",
    }
