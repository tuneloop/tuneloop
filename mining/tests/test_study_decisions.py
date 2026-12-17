"""A session's decision list (docs/internal/session-grading.md, "The decision list"): the developer's choices in the prod
session, extracted once at prep time by the mining model, from the session's conversation as the grader reads it."""

import pytest

from test_outside import Scripted
from tuneloop_mining.messages import ModelError
from tuneloop_mining.replay import attachments
from tuneloop_mining.study import decisions

ASKED = {"questions": [{"question": "Which store?", "options": [{"label": "sqlite"}, {"label": "postgres"}]}]}
SESSION = {
    "events": [
        {"kind": "user", "requestId": "r0", "text": "before the session's first turn"},
        {"kind": "user", "requestId": "r1", "text": "add a cache to the loader"},
        {
            "kind": "assistant",
            "blocks": [
                {"type": "thinking", "thinking": "hidden"},
                {"type": "text", "text": "Two ways: sqlite or postgres."},
                {"type": "tool_use", "id": "q1", "name": "AskUserQuestion", "input": ASKED},
            ],
        },
        {
            "kind": "user",
            "blocks": [
                {"type": "tool_result", "toolUseId": "q1", "content": 'User answered: "Which store?"="postgres"'}
            ],
        },
        {
            "kind": "assistant",
            "blocks": [{"type": "tool_use", "id": "r", "name": "Read", "input": {"file_path": "/a"}}],
        },
        {"kind": "user", "blocks": [{"type": "tool_result", "toolUseId": "r", "content": "the whole file"}]},
        {
            "kind": "assistant",
            "blocks": [{"type": "tool_use", "id": "e", "name": "Edit", "input": {"file_path": "/s"}}],
        },
        {
            "kind": "user",
            "blocks": [
                {
                    "type": "tool_result",
                    "toolUseId": "e",
                    "isError": True,
                    "content": "The user doesn't want to proceed with this tool use. The user said: not the schema",
                }
            ],
        },
        {"kind": "assistant", "isSidechain": True, "blocks": [{"type": "text", "text": "a subagent's own step"}]},
        {"kind": "user", "requestId": "r2", "text": "<system-reminder>x</system-reminder>keep it in one file"},
        {"kind": "assistant", "blocks": [{"type": "text", "text": "Done."}]},
    ],
    "toolCalls": [],
}


def test_the_conversation_numbers_the_developers_turns_and_keeps_their_answers_and_rejections():
    text = decisions.conversation(SESSION, "r1")
    assert text.split("\n\n") == [
        "[turn 1] USER: add a cache to the loader",
        "AGENT: Two ways: sqlite or postgres.",
        f"AGENT ASKED (AskUserQuestion): {decisions.json.dumps(ASKED, ensure_ascii=False)}",
        'USER ANSWERED: User answered: "Which store?"="postgres"',
        "USER REJECTED the agent's Edit of /s: The user doesn't want to proceed with this tool use. The user said: "
        "not the schema",
        "[turn 2] USER: keep it in one file",
        "AGENT: Done.",
    ], "from the session's first turn; other tool calls, thinking and subagents' steps are left out"


def test_a_background_tasks_event_in_an_imported_transcript_is_no_turn_of_the_developers():
    # Claude Code's transcript records it as a <task-notification>; on the wire it is a reminder. Nobody typed it.
    note = '<task-notification>\n<task-id>b1</task-id>\n<summary>Background command "make" completed</summary>\n</task-notification>'
    session = {"events": [
        {"kind": "user", "requestId": "r1", "text": "run make in the background"},
        {"kind": "assistant", "blocks": [{"type": "text", "text": "Started."}]},
        {"kind": "user", "text": note, "blocks": [{"type": "text", "text": note}]},
        {"kind": "assistant", "blocks": [{"type": "text", "text": "make passed."}]},
        {"kind": "user", "requestId": "r2", "text": "ship it"},
    ], "toolCalls": []}  # fmt: skip
    assert decisions.conversation(session, "r1").split("\n\n") == [
        "[turn 1] USER: run make in the background",
        "AGENT: Started.",
        "AGENT: make passed.",
        "[turn 2] USER: ship it",
    ]


def test_a_long_agent_reply_is_cut_in_the_middle_for_the_extraction_and_kept_whole_for_the_grader():
    long = {"events": [{"kind": "user", "requestId": "r1", "text": "go"}, {"kind": "assistant", "blocks": [
        {"type": "text", "text": "a" * 5000 + "THE END"}]}]}  # fmt: skip
    assert "THE END" in decisions.conversation(long, "r1", agent_clip=1000)
    assert "characters cut" in decisions.conversation(long, "r1", agent_clip=1000)
    assert "characters cut" not in decisions.conversation(long, "r1")


def test_the_mining_model_lists_the_decisions_each_with_an_id_a_turn_and_how_it_was_made():
    model = Scripted(
        {
            "decisions": [
                {"turn": 1, "decided": "The cache is kept in postgres, not sqlite.", "made": "reply"},
                {"turn": 1, "decided": "The schema is not changed.", "made": "unprompted"},
                {"turn": 9, "decided": "Everything is in one file.", "made": "unprompted"},
                {"turn": 2, "decided": " ", "made": "unprompted"},
            ]
        }
    )
    got = decisions.extract(model, SESSION, "r1")
    assert got == [
        {"id": "D1", "turn": 1, "decided": "The cache is kept in postgres, not sqlite.", "made": "reply"},
        {"id": "D2", "turn": 1, "decided": "The schema is not changed.", "made": "unprompted"},
        {"id": "D3", "turn": None, "decided": "Everything is in one file.", "made": "unprompted"},
    ], "a turn the session doesn't have is unknown; one with nothing decided is left out"
    (asked,) = model.asked
    assert asked["tool"] == "record_decisions"
    assert asked["context"] == [decisions.conversation(SESSION, "r1", agent_clip=decisions.AGENT_CLIP)]


def test_a_model_that_gives_no_answer_fails_the_extraction():
    with pytest.raises(ModelError):
        decisions.extract(Scripted(ModelError("no answer")), SESSION, "r1")


def test_an_image_the_developer_sent_is_named_for_the_extraction_and_pointed_at_for_the_grader():
    png = {"type": "image", "mediaType": "image/png", "sha256": "a" * 64}
    session = {
        "events": [
            {"kind": "user", "requestId": "r1", "text": "why? [Image #1]",
             "blocks": [{"type": "text", "text": "why? [Image #1]"}, png]},
            {"kind": "assistant", "blocks": [{"type": "text", "text": "A typo."}]},
            {"kind": "user", "requestId": "r2", "text": "", "blocks": [{"type": "image", "sha256": "b" * 64}]},
        ],
        "toolCalls": [],
    }  # fmt: skip
    assert decisions.conversation(session, "r1").split("\n\n") == [
        "[turn 1] USER: why? [Image #1]\n[1 image attached]",
        "AGENT: A typo.",
        "[turn 2] USER: [1 image attached]",
    ], "the mining model can't see them; an image-only message is a turn too"
    at = attachments.path({"type": "image", "media_type": "image/png", "blob": "a" * 64})
    assert decisions.conversation(session, "r1", held={"a" * 64}).split("\n\n") == [
        f"[turn 1] USER: why? [Image #1: {at}]",
        "AGENT: A typo.",
        "[turn 2] USER: [Image: not available]",
    ], "the grader's: the files it has, and one the replay never got"


def test_secrets_in_the_conversation_are_redacted_before_clipping_and_extraction():
    aws_key = "AKIAIOSFODNN7EXAMPLE"
    ant_key = "sk-ant-api03-1234567890abcdefghij"
    gh_tok = "ghp_1234567890abcdefghijklmnopqrstuvwxyz"
    slack_tok = "xoxb-1234567890-abcdefghij"
    gcp_key = "AIzaSyD-1234567890abcdefghij1234567890a"
    # Place ant_key across the clip boundary (100) and gcp_key across the 200-char target cap.
    padded_reply = ("x" * 85) + " " + ant_key + " " + ("y" * 400)
    padded_cmd = "echo " + ("z" * 180) + " " + gcp_key
    session = {
        "events": [
            {"kind": "user", "requestId": "r1", "text": f"use key {aws_key}"},
            {
                "kind": "assistant",
                "blocks": [
                    {"type": "text", "text": padded_reply},
                    {"type": "tool_use", "id": "q1", "name": "AskUserQuestion", "input": {"token": gh_tok}},
                ],
            },
            {"kind": "user", "blocks": [{"type": "tool_result", "toolUseId": "q1", "content": f"use {slack_tok}"}]},
            {
                "kind": "assistant",
                "blocks": [{"type": "tool_use", "id": "b1", "name": "Bash", "input": {"command": padded_cmd}}],
            },
            {
                "kind": "user",
                "blocks": [
                    {
                        "type": "tool_result",
                        "toolUseId": "b1",
                        "isError": True,
                        "content": f"The user doesn't want to proceed: revoke {aws_key}",
                    }
                ],
            },
        ],
        "toolCalls": [],
    }
    text = decisions.conversation(session, "r1", agent_clip=200)
    for secret in (aws_key, ant_key, gh_tok, slack_tok, gcp_key):
        assert secret not in text
        assert secret[:12] not in text
    assert "AKI-REDACTED" in text
    assert "sk--REDACTED" in text
    assert "ghp-REDACTED" in text
    assert "xox-REDACTED" in text
    assert "AIz-REDACTED" in text

    model = Scripted({"decisions": []})
    decisions.extract(model, session, "r1")
    (asked,) = model.asked
    sent = asked["context"][0]
    for secret in (aws_key, ant_key, gh_tok, slack_tok, gcp_key):
        assert secret not in sent
    assert "AKI-REDACTED" in sent
