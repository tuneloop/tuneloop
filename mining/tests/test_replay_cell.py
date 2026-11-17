"""One cell end to end (docs/task-replay.md §5), against a real Postgres
(TUNELOOP_TEST_DATABASE_URL) with fake sandboxes, a fake relay that also
writes the gateway's capture, and fake models for the simulated user."""

import dataclasses
import gzip
import hashlib
import io
import json
import os
import re
import tarfile
import uuid
from pathlib import Path

import psycopg
import pytest

from tuneloop_mining.llm import Answer, Unavailable, Usage
from tuneloop_mining.messages import Declined, Reply
from tuneloop_mining.replay import attachments, db, grader, harness, history, rubrics
from tuneloop_mining.replay import cell as cell_mod
from tuneloop_mining.replay import task as task_mod
from tuneloop_mining.sandbox.base import Exec, Recorded

URL = os.environ.get("TUNELOOP_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")
MIGRATIONS = sorted((Path(__file__).parents[2] / "migrations").glob("*.sql"))
HOME = "/Users/dev/app"


@pytest.fixture
def conn():
    schema = f"cell_{uuid.uuid4().hex[:8]}"
    with psycopg.connect(URL, autocommit=True) as admin:
        admin.execute(f"create schema {schema}")
        try:
            with psycopg.connect(URL, autocommit=True, options=f"-c search_path={schema}") as c:
                for m in MIGRATIONS:
                    c.execute(m.read_text())
                yield c
        finally:
            admin.execute(f"drop schema {schema} cascade")


class Blobs:
    def __init__(self):
        self.held = {}

    def put(self, data: bytes) -> str:
        sha = hashlib.sha256(data).hexdigest()
        self.held[sha] = data
        return sha

    def get(self, sha: str) -> bytes | None:
        return self.held.get(sha)


def result_stream(session: str, reply: str) -> str:
    return "\n".join(
        json.dumps(e)
        for e in [
            {"type": "system", "subtype": "init", "session_id": session},
            {"type": "result", "subtype": "success", "is_error": False, "result": reply, "session_id": session},
        ]
    )


PATCH = "diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-x = 1\n+x = 2\n"
STOOD = {"worktrees": {"/Users/dev/app": "4b825dc6"}, "branches": {"refs/heads/main": "a1b2c3"}}


# `changes.py pick`'s labels for each place the candidate changed, the first also agent.patch
PATCHES = [
    {"checkout": "/Users/dev/app", "branch": "main", "from": "start", "base": "a1b2c3", "files": ["a.py"],
     "file": "patch-0.patch"},
    {"checkout": "/Users/dev/app/.claude/worktrees/x", "branch": "x", "from": "made", "base": "d4e5f6",
     "files": ["b.py"], "file": "patch-1.patch"},
]  # fmt: skip
OTHER_PATCH = "diff --git a/b.py b/b.py\n--- a/b.py\n+++ b/b.py\n@@ -1 +1 @@\n-y = 1\n+y = 2\n"


def verifier_tar() -> bytes:
    """What the verifier phase leaves in /logs/verifier: the candidate's patches."""
    buf = io.BytesIO()
    kept = {
        "agent.patch": PATCH.encode(),
        "agent.diffstat": b" a.py | 2 +-",
        "patches.json": json.dumps(PATCHES).encode(),
        "patches/patch-0.patch": PATCH.encode(),
        "patches/patch-1.patch": OTHER_PATCH.encode(),
    }
    with tarfile.open(fileobj=buf, mode="w") as t:
        for name, data in kept.items():
            info = tarfile.TarInfo(f"./{name}")
            info.size = len(data)
            t.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def full_marks() -> dict:
    return {
        "criteria": {
            c["name"]: {"evidence": "checked", "label": c["labels"][0]["label"]}
            for c in rubrics.RUBRICS["implement"]["criteria"]
        },
        "environment": {"evidence": "", "gaps": [], "verdict": "no", "another_path": False},
        "analysis": "Good.",
    }


class CellSandbox(Recorded):
    """The cell's sandbox: the harness's command answers as Claude Code would, and each run's model calls go
    through the relay and land in the gateway's capture. The grader's run (`--json-schema`) answers with a grade."""

    def __init__(self, test, **kw):
        super().__init__(**kw)
        self.test = test

    def exec(self, command, *, timeout, env=None):
        if "claude -p" in command:
            self.commands.append(command)
            self.envs.append(env)
            return self.test.grader_run(command) if "--json-schema" in command else self.test.harness_run(command)
        return super().exec(command, timeout=timeout, env=env)


class Provider:
    name = "docker"

    def __init__(self, test):
        self.test, self.started = test, []

    def start(self, image, *, network=False, limits=None, labels=None):
        sb = (
            Recorded(answers=[("claude --version", Exec(0, "2.1.318", ""))])
            if network
            else CellSandbox(
                self.test,
                answers=[
                    ("changes.py record", Exec(0, json.dumps(STOOD), "")),
                    # how many places the candidate has changed, when the test says (else no count: unknown)
                    *(
                        [("changes.py changed", Exec(0, f"{self.test.changed}\n", ""))]
                        if self.test.changed is not None
                        else []
                    ),
                    (
                        "ls -1A",
                        Exec(
                            0,
                            'package-lock.json\npackage.json\n---TR-PACKAGE-JSON---\n{"scripts": {"test": "jest"}}',
                            "",
                        ),
                    ),
                ],
            )
        )
        if not network:
            sb.files["/logs/verifier/<tar>"] = verifier_tar()
        self.started.append((image, network, sb))
        return sb


class Relay:
    def __init__(self, test, tag, environment, key):
        self.test, self.tag, self.environment, self.key = test, tag, environment, key
        self.calls, self.closed = [], False

    def close(self):
        self.closed = True


class SimModel:
    """The simulated user: sends the developer's next message, then ends once none is left; or takes the test's
    steps in turn."""

    def __init__(self, test, headers):
        self.test, self.headers = test, headers

    def structured(self, system, context, prompt, tool, **kw):
        part = self.headers["x-tuneloop-replay-cell"]
        self.test.asked.append((part, tool["name"]))
        if part.endswith("/simulator") and self.test.sim_down:
            self.test.sim_down -= 1
            raise self.test.sim_failure
        if tool["name"] == "next_step":
            self.test.contexts.append(context)
            self.test.prompts.append(prompt)
            self.test.starts.append(kw.get("starts"))
            if self.test.sim_cost:
                self.test._capture(f"sim-{len(self.test.contexts)}", part, "sim-sess", self.test.sim_cost)
            if self.test.steps:
                step = self.test.steps.pop(0)
                if isinstance(step, Exception):  # the model declined, as `llm.Model` raises it
                    raise step
                return Answer(step, Usage())
            if "none remain" in prompt:
                return Answer({"action": "end", "message": "", "why": "done"}, Usage())
            return Answer({"action": "send", "message": "use option 2", "why": "fits"}, Usage())
        return Answer({"decision": "no_access", "why": "-"}, Usage())


MODEL = "bedrock/claude-sonnet-5-5"
SUPPORT = ("bedrock/sim", "bedrock/env", "bedrock/grader")


class Harness:
    def __init__(
        self,
        conn,
        blobs,
        cancel_after=None,
        listed=None,
        grade=None,
        steps=None,
        changed=None,
        sim_cost=0.0,
        sim_down=0,
        sim_failure=None,
        grader_down=0,
    ):
        self.conn, self.blobs, self.cancel_after = conn, blobs, cancel_after
        # how many of the simulated user's asks fail, and with what: its model out past its own retries
        self.sim_down = sim_down
        self.sim_failure = sim_failure or Unavailable("the gateway answered 503: Bedrock is unable to process it")
        self.grader_down = grader_down  # how many grader runs end on Claude Code's API error
        self.steps = list(steps or [])  # the simulated user's decisions, in turn
        self.changed = changed  # how many places `changes.py changed` counts (None: no count comes back)
        self.contexts = []  # the context blocks of each decision the simulated user was asked for
        self.prompts = []  # and what each was asked, last
        self.starts = []  # and where each of its user messages after the first began
        self.sim_cost = sim_cost  # what the gateway prices each of those decisions at
        self.runs, self.asked, self.relay, self.provider = 0, [], None, Provider(self)
        # the gateway's GET /v1/models, by id
        self.listed = {m: {"id": m} for m in (MODEL, *SUPPORT)} if listed is None else listed
        self.listing_asked = []
        self.grade = full_marks() if grade is None else grade
        self.grader_parts = []

    def _capture(self, rid: str, part: str, session: str, cost: float) -> None:
        self.conn.execute(
            "insert into requests (id, org_id, turn_kind, received_at, key_prefix, provider_id, upstream, "
            "model_upstream, path, stream, status, duration_ms, usage_source, request_bytes, response_bytes, "
            "session_id, cost_usd, record) values (%s, 'o1', 'user', now(), 'k', 'p', 'u', 'm', '/v1/messages', "
            "true, 200, 1, 'gateway', 1, 1, %s, %s, %s)",
            (rid, session, cost, json.dumps({"request_headers": {"x-tuneloop-replay-cell": part}})),
        )

    def harness_run(self, command):
        self.runs += 1
        part = self.relay.tag()
        # when the relay passed it on: one a second from the session's start, run by run
        at = 1790000000.0 + self.runs
        self.relay.calls.append({"part": part, "path": "/v1/messages", "model": "m", "status": 200, "at": at})
        self._capture(f"req-{self.runs}", part, "cand-sess", 0.5)
        if self.cancel_after and self.runs >= self.cancel_after:
            self.conn.execute("update replay_runs set status = 'cancelled'")
        return Exec(0, result_stream("sess-1", f"reply {self.runs}"), "")

    def grader_run(self, command):
        part = self.relay.tag()
        self.grader_parts.append(part)
        self._capture(f"grade-{len(self.grader_parts)}", part, "grader-sess", 0.25)
        if self.grader_down:
            self.grader_down -= 1
            result = "API Error: 503 Bedrock is unable to process your request"
            final = {"type": "result", "subtype": "success", "is_error": True, "result": result}
        elif self.grade is False:
            final = {"type": "result", "subtype": "error_max_budget_usd", "is_error": True, "result": "budget"}
        else:
            final = {
                "type": "result",
                "subtype": "success",
                "is_error": False,
                "num_turns": 7,
                "structured_output": self.grade,
            }
        return Exec(0, json.dumps(final), "")

    def context(self):
        def open_relay(sb, url, key, tag, environment):
            self.relay = Relay(self, tag, environment, key)
            return self.relay

        def document_of(org, session):
            events = []
            for i in range(self.runs):
                events += [
                    {
                        "kind": "user",
                        "text": f"message {i}",
                        "blocks": [{"type": "text", "text": f"message {i}"}],
                        "isSidechain": False,
                    },
                    {"kind": "assistant", "blocks": [{"type": "text", "text": f"reply {i + 1}"}], "isSidechain": False},
                ]
            return {"sessionId": session, "events": events, "toolCalls": []}

        def listing_of(url, key):
            self.listing_asked.append((url, key))
            return self.listed

        return cell_mod.Context(
            conn=self.conn,
            blobs=self.blobs,
            gateway_url="http://gateway",
            provider_of=lambda setup: self.provider,
            mining_key_of=lambda setup: "tl_sk_mining",
            document_of=document_of,
            open_relay=open_relay,
            model_of=lambda url, key, model, headers: SimModel(self, headers),
            listing_of=listing_of,
            sleep=lambda s: None,
        )


def seed(
    conn,
    blobs,
    harness_name="claude-code",
    provider="docker",
    ref="img-task",
    calls=(),
    tests=None,
    session=None,
    script=None,
    instructions=None,
    reference=True,
):
    conn.execute(
        "insert into org_sandbox (org_id, provider, max_sandboxes, mining_model, mining_key, updated_by) "
        "values ('o1', 'docker', 4, 'bedrock/claude-opus-5-5', '{\"sealed\": true}', 'u')"
    )
    conn.execute(
        "insert into datasets (org_id, id, name, created_by, size, status) values ('o1', 'd1', 'd', 'u', 1, 'done')"
    )
    history = {
        "events": [
            {"kind": "user", "text": "set up the project", "blocks": [], "isSidechain": False},
            {"kind": "assistant", "blocks": [{"type": "text", "text": "Done."}], "isSidechain": False},
        ]
    }
    session = session or {
        "events": [
            {
                "kind": "user",
                "text": "set up the project",
                "requestId": "r0",
                "ts": "2026-10-01T10:00:00Z",
                "blocks": [],
            },
            {"kind": "assistant", "blocks": [{"type": "text", "text": "Done."}]},
            {"kind": "user", "text": "add a parser", "requestId": "r1", "ts": "2026-10-01T11:00:00Z", "blocks": []},
            {"kind": "assistant", "blocks": [{"type": "text", "text": "Two ways."}]},
            {"kind": "user", "text": "use option 2", "requestId": "r2", "ts": "2026-10-01T11:05:00Z", "blocks": []},
        ],
        "toolCalls": [],
    }
    sandbox = {
        "snapshot": {"provider": provider, "ref": ref, "key": "sk"},
        "input": "add a parser",
        "task_type": "coding:implement",
        "cwd": HOME,
        "checkouts": [{"path": HOME, "repo": "acme/app", "base": "abc"}],
        "started": 1790000000,
        "history": {"blob": blobs.put(json.dumps(history).encode())},
        **({"tests": tests} if tests is not None else {}),  # the verifier's, frozen into the task
        # the files Claude Code loaded at the session's start, from its first request (AL-269): [(path, kind, text)]
        **(
            {"instructions": [{"path": p, "kind": k, "blob": blobs.put(t.encode())} for p, k, t in instructions]}
            if instructions
            else {}
        ),
    }
    host = {
        "source": {"first_request_id": "r1", "last_request_id": "r2"},
        "replay": script
        if script is not None
        else [{"request_id": "r2", "user": "use option 2", "replying_to": "Two ways.", "answers": []}],
        "session": {"blob": blobs.put(json.dumps(session).encode())},
        "captured_calls": list(calls),
        "reference": {
            "kind": "code",
            "status": "snapshot",
            "data": {"patch_blob": blobs.put(PATCH.encode())} if reference else {"document": "no change made"},
        },
    }
    conn.execute(
        "insert into tr_tasks (org_id, id, task_key, draft_version, spec_hash, session_id, task_type, labels, "
        "repo, spec_version, sandbox, host, frozen_by) values ('o1', 'tr-1', 'k', 1, 'h', 's', "
        "'coding:implement', '{}', 'acme/app', 1, %s, %s, 'freeze v1')",
        (json.dumps(sandbox), json.dumps(host)),
    )
    settings = {
        "effort": "high",
        "parallel": 2,
        "grader": "bedrock/grader",
        "simulator": "bedrock/sim",
        "environment": "bedrock/env",
    }
    conn.execute(
        "insert into replay_runs (org_id, id, dataset_id, label, harness, models, settings, cells, created_by) "
        "values ('o1', 'run_1', 'd1', 'l', %s, '{bedrock/claude-sonnet-5-5}', %s, 1, 'u')",
        (harness_name, json.dumps(settings)),
    )
    conn.execute(
        "insert into replay_cells (org_id, id, run_id, task_id, model, harness) "
        "values ('o1', 'cell_1', 'run_1', 'tr-1', 'bedrock/claude-sonnet-5-5', %s)",
        (harness_name,),
    )
    return db.claim_cell(conn)


def test_a_file_the_recordings_read_that_the_sandbox_lacks_is_there_as_a_stand_in(conn):
    blobs = Blobs()
    read = {
        "kind": "local-db-read",
        "input": "sqlite3 ~/.tuneloop/tuneloop.sqlite .tables",
        "detail": "x",
        "write": False,
    }
    claimed = seed(conn, blobs, calls=[read])
    h = Harness(conn, blobs)
    original = h.provider.start

    def start(image, **kw):  # the cell's sandbox has no such file
        sb = original(image, **kw)
        sb.answers.insert(0, ("[ -e", Exec(0, "/Users/dev/.tuneloop/tuneloop.sqlite\n", "")))
        sb.answers.insert(0, ("stat -c", Exec(0, "2049 77 0 1788000000 /Users/dev/.tuneloop/tuneloop.sqlite\n", "")))
        return sb

    h.provider.start = start
    out = cell_mod.run(h.context(), claimed)
    assert out.status == "ok", out.error
    sb = h.provider.started[-1][2]
    assert json.loads(sb.files["/tr/placeholders.json"]) == [
        {"path": "/Users/dev/.tuneloop/tuneloop.sqlite", "dev": 2049, "ino": 77, "size": 0, "mtime": 1788000000}
    ], "with what identifies the file made there (AL-237)"
    assert any("truncate -s 0 /Users/dev/.tuneloop/tuneloop.sqlite" in c for c in sb.commands)


MEMORY_DIR = "/Users/dev/.claude/projects/-Users-dev-app/memory"


def test_the_users_instructions_and_memory_index_are_where_the_candidates_claude_code_loads_them(conn):
    """AL-269: the files Claude Code loaded at the session's start are laid in before it runs, the user's own in
    its config folder, and its memory is kept in the session's memory folder, where the index is."""
    blobs = Blobs()
    kept = [
        ("/Users/dev/.claude/CLAUDE.md", "user", "Be terse.\n"),
        (f"{MEMORY_DIR}/MEMORY.md", "memory", "# Memory Index\n"),
    ]
    claimed = seed(conn, blobs, instructions=kept)
    h = Harness(conn, blobs)
    original = h.provider.start

    def start(image, **kw):  # the cell's sandbox has neither
        sb = original(image, **kw)
        sb.answers.insert(0, ("[ -e", Exec(0, f"{harness.CLAUDE_CONFIG}/CLAUDE.md\n{MEMORY_DIR}/MEMORY.md\n", "")))
        return sb

    h.provider.start = start
    out = cell_mod.run(h.context(), claimed)
    assert out.status == "ok", out.error
    sb = h.provider.started[-1][2]
    assert sb.files[f"{harness.CLAUDE_CONFIG}/CLAUDE.md"] == b"Be terse.\n"
    assert sb.files[f"{MEMORY_DIR}/MEMORY.md"] == b"# Memory Index\n"
    settings = json.loads(sb.files[f"{harness.CLAUDE_CONFIG}/settings.json"])
    assert settings["autoMemoryDirectory"] == MEMORY_DIR
    first_run = next(i for i, c in enumerate(sb.commands) if "claude -p" in c)
    laid = next(i for i, c in enumerate(sb.commands) if f"touch -d @1790000000 {MEMORY_DIR}/MEMORY.md" in c)
    assert laid < first_run


def test_each_outside_program_the_session_ran_is_first_on_the_candidate_s_path(conn):
    """A stand-in per program its outside calls ran, writes too (the candidate gets a refusal, not "command not
    found"); none for one it never ran (AL-236)."""
    blobs = Blobs()
    calls = [
        {"kind": "infra", "input": "kubectl get pods", "detail": "kubectl", "write": False, "programs": ["kubectl"]},
        {"kind": "db", "input": "psql -h db -c 'delete from t'", "detail": "psql", "write": True, "programs": ["psql"]},
        {"kind": "github", "input": "git push", "detail": "git push", "write": True, "programs": []},
    ]
    claimed = seed(conn, blobs, calls=calls)
    h = Harness(conn, blobs)
    out = cell_mod.run(h.context(), claimed)
    assert out.status == "ok", out.error
    sb = h.provider.started[-1][2]
    assert sorted(p for p in sb.files if p.startswith("/tr/bin/")) == ["/tr/bin/kubectl", "/tr/bin/psql"]
    assert b"/tr/cli_stub.py kubectl" in sb.files["/tr/bin/kubectl"] and "/tr/cli_stub.py" in sb.files
    runs = [c for c in sb.commands if "claude -p" in c and "--json-schema" not in c]  # the grader's aside
    assert runs and all('PATH=/tr/bin:"$PATH" ' in c for c in runs), "every agent run's shell finds them first"


def test_a_cell_runs_the_candidate_with_the_simulated_user_and_keeps_what_came_of_it(conn):
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs)
    out = cell_mod.run(h.context(), claimed)
    assert (out.status, out.stopped_reason, out.error) == ("ok", "the simulated user ended", None)

    (layer_image, layer_net, layer_sb), (cell_image, cell_net, sb) = h.provider.started
    assert (layer_image, layer_net) == ("img-task", True), "the harness layer is made on the task's snapshot"
    assert harness.CLAUDE_CODE.install in layer_sb.commands
    assert (cell_image, cell_net) == ("recorded-1", False), "the cell starts from the layer, with no network"
    assert conn.execute("select status, ref from replay_images").fetchone() == ("ok", "recorded-1")

    assert sb.files[harness.MESSAGE].startswith(b"[Current time: "), "the session's own time, not today's"
    runs = [c for c in sb.commands if "claude -p" in c and "--json-schema" not in c]
    assert len(runs) == 2
    assert "--resume" not in runs[0] and "--resume sess-1" in runs[1]
    assert "--effort high" in runs[0] and "--model bedrock/claude-sonnet-5-5 " in runs[0]
    assert out.detail["settings"]["window"] == 200_000, "a model the gateway lists bare, declaring nothing"
    claude_env = next(e for c, e in zip(sb.commands, sb.envs) if "claude -p" in c)
    assert claude_env["HOME"] == "/Users/dev" and claude_env["ANTHROPIC_BASE_URL"] == "http://127.0.0.1:8081"
    assert f"{harness.CLAUDE_CONFIG}/settings.json" in sb.files and "/tr/hook.py" in sb.files
    assert any(c.startswith("bash /tr/verify.sh") for c in sb.commands), "the verifier phase ran"
    recorded = next(i for i, c in enumerate(sb.commands) if "changes.py record" in c)
    baseline_at = next(i for i, c in enumerate(sb.commands) if "tr-start-copy" in c)
    assert baseline_at < recorded < sb.commands.index(runs[0]), "what stood once prep is done, before the candidate"
    assert sb.envs[recorded] == {"HOME": "/Users/dev"}, "read in the developer's home, as the verifier phase is"
    assert json.loads(sb.files["/tr/stood.json"]) == STOOD, "the verifier phase diffs from that record"
    follows = [i for i, c in enumerate(sb.commands) if "changes.py follow" in c]
    assert [sb.commands[i - 1] for i in follows] == runs, "each branch's tip after each run: a deleted one keeps it"
    assert sb.envs[follows[0]] == {"HOME": "/Users/dev"}
    assert b"/tr/seen.json" in sb.files["/tr/verify.sh"], "the verifier phase reads what was followed"
    tests_run = [e for c, e in zip(sb.commands, sb.envs) if "tr-start-copy" in c or c.startswith("bash /tr/verify.sh")]
    assert [(e or {}).get("HOME") for e in tests_run] == ["/Users/dev"] * 2, (
        "the baseline and the verifier phase run the tests in the developer's home, as the candidate works"
    )
    assert h.relay.closed and layer_sb.closed and sb.closed

    assert [r["message"] for r in out.detail["runs"]] == ["add a parser", "use option 2"]
    assert [d["action"] for d in out.detail["simulator"]] == ["send", "end"]
    assert [t for p, t in h.asked if p == "cell_1/simulator"] == ["next_step", "next_step"], (
        "the final decision reads both sessions too: no cheap look at the candidate's last reply (AL-264)"
    )
    # the session the harness reported, never one looked up in capture by the cell's header (AL-263): capture's
    # rows here say `cand-sess`
    assert out.detail["session_id"] == "sess-1"
    assert json.loads(gzip.decompress(blobs.get(out.blobs["transcript"])))["sessionId"] == "sess-1"
    assert b"set up the project" in blobs.get(out.blobs["history"])
    (tests,) = conn.execute("select tests from replay_task_prep").fetchone()
    assert [(t["workdir"], t["command"]) for t in tests] == [("", "npm test --silent")], (
        "a task frozen before the verifier picked its tests: the root markers' guess"
    )


def test_a_cell_runs_the_tests_the_verifier_froze_into_its_task(conn):
    blobs = Blobs()
    frozen = [
        {"workdir": "control-plane", "command": "pnpm vitest run", "why": "ci.yml runs it"},
        {"workdir": "mining", "command": "uv run pytest -q", "why": "ci.yml runs it"},
    ]
    claimed = seed(conn, blobs, tests=frozen)
    h = Harness(conn, blobs)
    out = cell_mod.run(h.context(), claimed)
    assert out.status == "ok", out.error
    sb = h.provider.started[-1][2]
    assert not any("ls -1A" in c for c in sb.commands), "nothing is guessed from the checkout"
    assert [sb.files[f"/tr/tests/{n}/command"] for n in range(2)] == [b"pnpm vitest run", b"uv run pytest -q"]
    baseline = next(c for c in sb.commands if "tr-start-copy" in c)
    assert "cd /tmp/tr-start-copy/control-plane" in baseline and "cd /tmp/tr-start-copy/mining" in baseline
    assert out.detail["settings"]["tests"] == [
        {"workdir": "control-plane", "command": "pnpm vitest run"},
        {"workdir": "mining", "command": "uv run pytest -q"},
    ]
    assert conn.execute("select tests from replay_task_prep").fetchone() == (frozen,)


def test_the_first_message_carries_the_history_above_the_tasks_own(conn):
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs)
    sent = []
    real = CellSandbox.put

    def put(self, path, data, mode=0o644):
        if path == harness.MESSAGE:
            sent.append(data.decode())
        real(self, path, data, mode)

    CellSandbox.put = put
    try:
        cell_mod.run(h.context(), claimed)
    finally:
        CellSandbox.put = real
    assert "<transcript>" in sent[0] and "set up the project" in sent[0] and sent[0].endswith("add a parser")
    assert "<transcript>" not in sent[1] and sent[1].endswith("use option 2")


def test_each_image_the_developer_sent_is_a_file_its_message_points_at_once_it_is_sent(conn):
    """An image is in the sandbox from the run that sends its message, never before (it is the session's future
    until then), and the message names its file: where the developer's text marks it, or on a line of its own."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    first = [{"type": "image", "media_type": "image/png", "blob": blobs.put(b"the error")}]
    later = [{"type": "image", "media_type": "image/jpeg", "blob": blobs.put(b"the fix")}]
    task = task_mod.load(conn, "o1", "tr-1")  # as a study run hands the cell its session's prep
    task.sandbox |= {"input": "add a parser for [Image #1]", "input_attachments": first}
    task.host["replay"][0]["attachments"] = later
    h = Harness(conn, blobs)
    sent, there = [], []
    real = CellSandbox.put

    def put(self, path, data, mode=0o644):
        if path == harness.MESSAGE:
            sent.append(data.decode())
            there.append({p for p in self.files if p.startswith(attachments.DIR)})
        real(self, path, data, mode)

    CellSandbox.put = put
    try:
        out = cell_mod.run(h.context(), claimed, task=task)
    finally:
        CellSandbox.put = real
    assert out.status == "ok", out.error
    png, jpeg = attachments.path(first[0]), attachments.path(later[0])
    assert sent[0].endswith(f"add a parser for [Image #1: {png}]")
    assert sent[1].endswith(f"use option 2\n\n[Image: {jpeg}]"), "the simulated user's words, and the image after"
    assert there == [{png}, {png, jpeg}]
    sb = h.provider.started[-1][2]
    assert (sb.files[png], sb.files[jpeg]) == (b"the error", b"the fix")
    assert [r["message"] for r in out.detail["runs"]] == [
        f"add a parser for [Image #1: {png}]",
        f"use option 2\n\n[Image: {jpeg}]",
    ], "what the grader reads the user said"


def _claude(sb) -> tuple[str, dict]:
    return next((c, e) for c, e in zip(sb.commands, sb.envs) if "claude -p" in c)


def test_a_model_the_gateway_lists_with_a_million_tokens_is_given_to_claude_code_so(conn):
    """The gateway lists a 1M model as `<id>[1m]`, which is how a developer's Claude Code learns its window: the
    candidate's gets the same id, and its history is cut to a million tokens."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs, listed={f"{MODEL}[1m]": {"id": f"{MODEL}[1m]"}, **{m: {"id": m} for m in SUPPORT}})
    out = cell_mod.run(h.context(), claimed)
    assert out.status == "ok", out.error
    assert h.listing_asked == [("http://gateway", "tl_sk_mining")], "on the Mining key"
    command, env = _claude(h.provider.started[-1][2])
    assert f"--model '{MODEL}[1m]' " in command
    assert {env[v] for v in ("ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL")} == {
        f"{MODEL}[1m]"
    }
    assert out.detail["settings"]["window"] == 1_000_000
    assert out.detail["history"]["budget"] == int(1_000_000 * cell_mod.COMPACT_AT * 3)


def test_a_declared_window_sizes_the_history(conn):
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(
        conn, blobs, listed={MODEL: {"id": MODEL, "max_input_tokens": 131072}, **{m: {"id": m} for m in SUPPORT}}
    )
    out = cell_mod.run(h.context(), claimed)
    assert f"--model {MODEL} " in _claude(h.provider.started[-1][2])[0]
    assert out.detail["settings"]["window"] == 131072
    assert out.detail["history"]["budget"] == int(131072 * cell_mod.COMPACT_AT * 3)


def test_a_model_the_gateway_does_not_serve_is_an_error_before_any_sandbox(conn):
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs, listed={"bedrock/other": {"id": "bedrock/other"}})
    out = cell_mod.run(h.context(), claimed)
    assert out.status == "error" and MODEL in out.error and "serve" in out.error
    assert h.provider.started == []


def test_a_cell_is_graded_in_its_own_sandbox_by_claude_code_after_the_verifier(conn):
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs)
    out = cell_mod.run(h.context(), claimed)
    assert out.status == "ok", out.error
    sb = h.provider.started[-1][2]
    graded = [(c, e) for c, e in zip(sb.commands, sb.envs) if "--json-schema" in c]
    assert len(graded) == 1
    command, env = graded[0]
    assert "--model bedrock/grader " in command and "cd /grader" in command
    assert env["CLAUDE_CONFIG_DIR"] == "/grader/.claude", "none of the candidate's hook or settings"
    assert "TR_ENV_URL" not in env and env["ANTHROPIC_MODEL"] == "bedrock/grader"
    assert h.grader_parts == ["cell_1/grader"], "its calls are the cell's grader part"
    assert b"Grading a replay" in sb.files["/grader/GRADE.md"] and "/grader/schema.json" in sb.files
    assert b"[candidate]\nreply 1" in sb.files["/grader/conversation.txt"]
    verify_at = next(i for i, c in enumerate(sb.commands) if c.startswith("bash /tr/verify.sh"))
    assert verify_at < sb.commands.index(command), "after the verifier phase, on what it left"
    assert (out.score, out.verdict) == (1.0, "resolved")
    assert any(c["name"] == "grader:implement" for c in out.checks)
    assert out.detail["grade"]["ok"] and out.detail["grade"]["analysis"] == "Good."
    assert "grader/session" in out.blobs


def test_a_grader_with_no_answer_leaves_the_cell_ok_and_ungraded(conn):
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs, grade=False)
    out = cell_mod.run(h.context(), claimed)
    assert out.status == "ok"
    assert (out.score, out.verdict) == (None, "ungraded")
    assert "budget" in out.detail["grade"]["error"]
    assert len(h.grader_parts) == 1, "its model answered: asking again would only spend more"


@pytest.mark.parametrize("down, asks, verdict", [(1, 2, "resolved"), (2, 2, "ungraded")])
def test_a_grader_whose_model_failed_is_asked_again_before_the_cell_is_left_ungraded(
    conn, monkeypatch, down, asks, verdict
):
    """ff5f3a3c's candidate (the DeepSeek study, AL-247): the grader's Claude Code gave up on Bedrock's 503s, and
    the run was left ungraded. Claude Code retries as often as it allows; past that, the grader is asked once more."""
    monkeypatch.setattr(grader, "PAUSE_S", 0)
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs, grader_down=down)
    out = cell_mod.run(h.context(), claimed)
    assert (out.status, out.verdict) == ("ok", verdict)
    assert len(h.grader_parts) == asks
    if verdict == "ungraded":
        assert out.detail["grade"]["error"] == "no grade: API Error: 503 Bedrock is unable to process your request"
    sb = h.provider.started[-1][2]
    env = next(e for c, e in zip(sb.commands, sb.envs) if "--json-schema" in c)
    assert env["CLAUDE_CODE_MAX_RETRIES"] == "15"


def clocked(ctx: cell_mod.Context) -> tuple[cell_mod.Context, list[float]]:
    """The context on a clock that moves only while the cell waits, and the waits."""
    now, waits = [1_790_000_000.0], []

    def sleep(s):
        waits.append(s)
        now[0] += s

    return dataclasses.replace(ctx, clock=lambda: now[0], sleep=sleep), waits


def test_a_simulated_user_whose_model_is_out_waits_and_is_asked_again_without_ending_the_run(conn):
    """bb9e67ec, both arms (the DeepSeek study, AL-247): the simulated user's model was busy past its retries, and
    the run ended in an error, losing what it had spent (826f2adf's baseline: $14.41). It waits and asks again."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs, sim_down=2)
    ctx, waits = clocked(h.context())
    out = cell_mod.run(ctx, claimed)
    assert (out.status, out.stopped_reason, out.error) == ("ok", "the simulated user ended", None)
    assert [d["action"] for d in out.detail["simulator"]] == ["send", "end"]
    assert [r["message"] for r in out.detail["runs"]] == ["add a parser", "use option 2"]
    assert waits.count(cell_mod.SIM_PAUSE_S) == 2


def test_a_simulated_user_whose_model_stays_out_ends_the_run_in_an_error_once_it_has_waited(conn):
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs, sim_down=10**6)
    ctx, waits = clocked(h.context())
    out = cell_mod.run(ctx, claimed)
    assert out.status == "error"
    assert out.error.startswith("the simulated user gave no answer: the gateway answered 503")
    assert cell_mod.SIM_WAIT_S <= sum(waits) <= cell_mod.SIM_WAIT_S + cell_mod.SIM_PAUSE_S


def test_a_run_cancelled_while_its_simulated_user_waits_stops_as_cancelled(conn):
    """The wait holds the lease, so it hears of a cancel, or of another worker taking the run, as a run's end does."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs, sim_down=10**6)
    ctx = dataclasses.replace(h.context(), sleep=lambda s: conn.execute("update replay_runs set status = 'cancelled'"))
    out = cell_mod.run(ctx, claimed)
    assert (out.status, out.stopped_reason) == ("cancelled", "the run was cancelled")
    assert "grade" not in out.detail


def lagging(ctx: cell_mod.Context, behind: int) -> tuple[cell_mod.Context, list[str]]:
    """The context with capture `behind` rebuilds behind the calls: each of those lacks the agent run's last call,
    and each after it holds it, its reply marked as capture's own; and the sessions asked for."""
    rebuild, asked = ctx.document_of, []

    def document_of(org, session):
        asked.append(session)
        doc = rebuild(org, session)
        *before, last = doc["events"]
        if len(asked) <= behind:
            return {**doc, "events": before}
        said = last["blocks"][0]["text"]
        return {**doc, "events": [*before, {**last, "blocks": [{"type": "text", "text": f"{said}, from capture"}]}]}

    return dataclasses.replace(ctx, document_of=document_of), asked


def test_a_rebuild_without_the_runs_last_call_is_made_again_a_moment_later(conn):
    """AL-263: the cell counted the run's calls in capture by its header, a scan of all of `requests`, every second
    until they were all there. It rebuilds the candidate's session instead, a moment after the run, and again a
    little later while the rebuild lacks the reply the harness printed."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs)
    ctx, waits = clocked(h.context())
    ctx, asked = lagging(ctx, behind=1)
    out = cell_mod.run(ctx, claimed)
    assert (out.status, out.stopped_reason) == ("ok", "the simulated user ended"), out.error
    assert asked == ["sess-1"] * 4, "after run 1 twice, after run 2, and for the grader"
    assert waits == list(cell_mod.RERUN_TRIES[:2]) + list(cell_mod.RERUN_TRIES[:1]) + [
        d for d in cell_mod.TRANSCRIPT_TRIES[:1] if d
    ]
    assert "reply 1, from capture" in h.contexts[0][-1], "the simulated user read the rebuild that caught up"
    assert "capture_behind" not in out.detail


def test_a_cell_whose_capture_never_catches_up_is_graded_on_what_it_holds(conn):
    """The simulated user reads the replies the harness printed instead; the grader, and the transcript kept,
    what capture held at the last try. The cell says so."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs)
    ctx, waits = clocked(h.context())
    ctx, asked = lagging(ctx, behind=10**6)
    out = cell_mod.run(ctx, claimed)
    assert (out.status, out.stopped_reason) == ("ok", "the simulated user ended"), out.error
    assert waits == list(cell_mod.RERUN_TRIES) * 2 + [d for d in cell_mod.TRANSCRIPT_TRIES if d]
    assert "from capture" not in h.contexts[0][-1] and "CANDIDATE: reply 1" in h.contexts[0][-1]
    assert out.verdict != "ungraded" and out.detail["grade"]["ok"]
    assert out.detail["capture_behind"] == "the rebuilt session lacks agent run 2's reply"
    kept = json.loads(gzip.decompress(blobs.get(out.blobs["transcript"])))
    assert [e["kind"] for e in kept["events"]] == ["user", "assistant", "user"], "as capture held it"


def test_a_support_model_the_gateway_does_not_serve_is_an_error_before_any_sandbox(conn):
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs, listed={m: {"id": m} for m in (MODEL, "bedrock/sim", "bedrock/env")})
    out = cell_mod.run(h.context(), claimed)
    assert out.status == "error" and "bedrock/grader" in out.error
    assert h.provider.started == []


def test_a_candidate_blocked_on_its_environment_is_ended_by_the_simulated_user(conn):
    """826f2adf (the first study, S6): the candidate found no branch to start from and asked what to do; the
    simulated user could only answer "use your judgment", again and again until max_runs. Blocked on something
    nothing the user said would supply, it ends the run, with a reason of its own."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    why = "the candidate can't find the branch `x`, and nothing the user said supplies it"
    h = Harness(conn, blobs, steps=[{"action": "blocked", "message": "", "why": why}])
    out = cell_mod.run(h.context(), claimed)
    assert (out.status, out.stopped_reason) == ("ok", f"blocked: {why}")
    assert [r["message"] for r in out.detail["runs"]] == ["add a parser"]
    assert [(d["action"], d["script_index"]) for d in out.detail["simulator"]] == [("blocked", 0)]


def _image_on_the_message(conn, blobs):
    """The seeded task, its one later message carrying an image; and the line its message ends with once sent."""
    task = task_mod.load(conn, "o1", "tr-1")
    sent = [{"type": "image", "media_type": "image/png", "blob": blobs.put(b"the fix")}]
    task.host["replay"][0]["attachments"] = sent
    return task, f"\n\n[Image: {attachments.path(sent[0])}]"


NO_MESSAGE = object()


@pytest.mark.parametrize(
    "action, wrote, sent",
    [
        ("send", NO_MESSAGE, "use option 2"),
        ("send", "", "use option 2"),
        ("send", "use option two", "use option 2"),  # a copy that drifted: shortened, reworded
        ("rewrite", "use the second one", "use the second one"),
    ],
)
def test_a_send_is_the_developers_message_as_it_is_and_a_rewrite_the_simulated_users_own(conn, action, wrote, sent):
    """For `send`, the model wrote the whole message back out, and the run sent its copy (AL-249): a long one came
    back shortened or reworded, and a copy of a pasted thinking block once tripped Bedrock's reasoning-extraction
    refusal. The developer's message is in hand: `send` gives none, and what a model writes there anyway is not
    sent. A rewrite is the simulated user's own text. Either way, what the message carried goes with it."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    task, image = _image_on_the_message(conn, blobs)
    step = {"action": action, "why": "fits", **({} if wrote is NO_MESSAGE else {"message": wrote})}
    h = Harness(conn, blobs, steps=[step])
    out = cell_mod.run(h.context(), claimed, task=task)
    assert (out.status, out.stopped_reason) == ("ok", "the simulated user ended"), out.error
    assert [r["message"] for r in out.detail["runs"]] == ["add a parser", sent + image]
    assert [d["action"] for d in out.detail["simulator"]] == [action, "end"]


def _declined(action: str | None = None) -> Declined:
    """A refusal, as `llm.Model` raises it: with the decision it was writing when it stopped, if any."""
    calls = [{"type": "tool_use", "name": "next_step", "input": {"action": action, "message": "use opt"}}]
    return Declined("bedrock/sim declined the request", Reply(calls if action else [], "refusal", Usage()))


def test_a_decision_the_simulated_user_declines_is_asked_again_and_the_run_goes_on(conn):
    """e0f76b69 (the DeepSeek study, AL-249): a decision declined once errored the run after two agent runs. Three
    other runs asked the same decision of the same message and were answered: a refusal is asked once more, at
    once. Only a model that was out waits (AL-247)."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs, steps=[_declined("send"), {"action": "send", "message": "", "why": "fits"}])
    ctx, waits = clocked(h.context())
    out = cell_mod.run(ctx, claimed)
    assert (out.status, out.stopped_reason, out.error) == ("ok", "the simulated user ended", None)
    assert [r["message"] for r in out.detail["runs"]] == ["add a parser", "use option 2"]
    assert [d["action"] for d in out.detail["simulator"]] == ["send", "end"]
    assert cell_mod.SIM_PAUSE_S not in waits


def test_a_send_declined_twice_goes_out_as_it_is(conn):
    """Declined again, a decision that was sending the message needs nothing of the model: the message goes as the
    developer wrote it, with what it carried."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    task, image = _image_on_the_message(conn, blobs)
    h = Harness(conn, blobs, steps=[_declined("send"), _declined("send")])
    out = cell_mod.run(h.context(), claimed, task=task)
    assert (out.status, out.stopped_reason, out.error) == ("ok", "the simulated user ended", None)
    assert [r["message"] for r in out.detail["runs"]] == ["add a parser", "use option 2" + image]
    assert [d["action"] for d in out.detail["simulator"]] == ["send", "end"]


@pytest.mark.parametrize("writing", [None, "rewrite"])
def test_any_other_decision_declined_twice_ends_the_run_graded_on_what_the_candidate_did(conn, writing):
    """No answer to send, the run ends there, as a blocked one does: an error is never graded, and run again from
    scratch the same decision may be declined again."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs, steps=[_declined(), _declined(writing)])
    out = cell_mod.run(h.context(), claimed)
    assert (out.status, out.error) == ("ok", None)
    assert out.stopped_reason == "the simulated user gave no answer: bedrock/sim declined the request, twice"
    assert [r["message"] for r in out.detail["runs"]] == ["add a parser"]
    assert h.grader_parts == ["cell_1/grader"], "graded"


LIMITS = {"task": cell_mod.TASK_LIMITS, "session": cell_mod.SESSION_LIMITS}


@pytest.mark.parametrize("limits", ["task", "session"])
def test_the_third_answer_to_one_message_ends_the_run_as_blocked(conn, limits):
    """The backstop, should the simulated user keep answering: each answer is a whole agent run spent on one
    blocker, so the third to one message ends the run, unsent. A session run's budget lets the first two through
    (AL-243)."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    answer = lambda n: {"action": "answer", "message": f"use your judgment {n}", "why": "not settled"}  # noqa: E731
    h = Harness(conn, blobs, steps=[answer(1), answer(2), answer(3)])
    out = cell_mod.run(h.context(), claimed, limits=LIMITS[limits])
    assert out.status == "ok"
    assert out.stopped_reason == "blocked: the simulated user answered the candidate 3 times in a row"
    assert [r["message"] for r in out.detail["runs"]] == ["add a parser", "use your judgment 1", "use your judgment 2"]
    assert [d["action"] for d in out.detail["simulator"]] == ["answer", "answer", "blocked"]
    assert out.detail["simulator"][-1]["message"] == "", "the third answer, never sent"
    assert "use your judgment 3" in out.detail["simulator"][-1]["why"]


def test_answers_count_per_message_and_once_no_message_is_left(conn):
    """A candidate that keeps asking once the session's messages are all sent loops the same way."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    answer = {"action": "answer", "message": "use your judgment", "why": "not settled"}
    send = {"action": "send", "message": "use option 2", "why": "fits"}
    h = Harness(conn, blobs, steps=[answer, answer, send, answer, answer, answer])
    out = cell_mod.run(h.context(), claimed)
    assert out.stopped_reason == "blocked: the simulated user answered the candidate 3 times in a row"
    assert [d["script_index"] for d in out.detail["simulator"]] == [0, 0, 0, None, None, None]
    assert len(out.detail["runs"]) == 6, "two answers to the session's message, then it, then two answers more"


def test_a_session_runs_answer_to_its_last_message_is_sent(conn):
    """7c5771d3 and c8ce6dd9 (the fifth study, AL-243): one-message sessions, so one agent run. Each candidate
    ended it with a question, the simulated user answered, and the run stopped at max_runs with the answer unsent,
    graded as if the candidate had stopped there by choice. An answer is a run of its own, beside the user's."""
    blobs = Blobs()
    claimed = seed(conn, blobs, script=[])
    answer = {"action": "answer", "message": "use your judgment", "why": "not settled"}
    end = {"action": "end", "message": "", "why": "done"}
    h = Harness(conn, blobs, steps=[answer, end])
    out = cell_mod.run(h.context(), claimed, limits=cell_mod.SESSION_LIMITS)
    assert (out.status, out.stopped_reason) == ("ok", "the simulated user ended")
    assert [r["message"] for r in out.detail["runs"]] == ["add a parser", "use your judgment"]


def test_a_session_runs_answer_takes_no_run_of_a_later_message(conn):
    """An answer between two of the user's messages: before AL-243 it spent the run the last message needed."""
    blobs = Blobs()
    claimed = seed(conn, blobs, session=MID_TURN_SESSION, script=TWO_MESSAGES)
    answer = {"action": "answer", "message": "use your judgment", "why": "not settled"}
    send = lambda m: {"action": "send", "message": m, "why": "fits"}  # noqa: E731
    h = Harness(conn, blobs, steps=[answer, send("use option 2"), send("thanks")])
    out = cell_mod.run(h.context(), claimed, limits=cell_mod.SESSION_LIMITS)
    assert (out.status, out.stopped_reason) == ("ok", "the simulated user ended")
    assert [r["message"] for r in out.detail["runs"]] == ["add a parser", "use your judgment", "use option 2", "thanks"]


def test_a_session_run_stops_at_its_answers_bound_whatever_the_simulated_user_says(conn):
    """The backstop: each user turn and the answers ANSWERS_BLOCKED lets through after it, should the final
    decisions keep finding something to send: answers, a held message between them, a nudge (AL-264)."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    answer = {"action": "answer", "message": "use your judgment", "why": "not settled"}
    steps = [
        {"action": "skip", "why": "nothing to use it on yet"},
        answer,
        answer,
        {"action": "send", "held": 2, "why": "it applies now"},
        answer,
        answer,
        {"action": "nudge", "why": "it stopped at a plan"},
    ]
    h = Harness(conn, blobs, steps=steps, changed=0)
    out = cell_mod.run(h.context(), claimed, limits=cell_mod.SESSION_LIMITS)
    assert out.stopped_reason == "max_runs"
    assert len(out.detail["runs"]) == 2 * cell_mod.ANSWERS_BLOCKED, "two user turns, three runs each"
    assert out.detail["simulator"][-1]["action"] == "nudge", "decided, never sent"


MID_TURN = "The user sent a new message while you were working:\nuse option 2\n\nThis is how Claude Code surfaces …"
MID_TURN_SESSION = {
    "events": [
        {"kind": "user", "text": "set up the project", "requestId": "r0", "ts": "2026-10-01T10:00:00Z", "blocks": []},
        {"kind": "assistant", "blocks": [{"type": "text", "text": "Done."}]},
        {"kind": "user", "text": "add a parser", "requestId": "r1", "ts": "2026-10-01T11:00:00Z", "blocks": []},
        {"kind": "assistant", "blocks": [{"type": "tool_use", "id": "t1", "name": "Read", "input": {"file": "a.py"}}]},
        {
            "kind": "user",
            "text": MID_TURN,
            "requestId": "r2",
            "ts": "2026-10-01T11:05:00Z",
            "blocks": [
                {"type": "tool_result", "toolUseId": "t1", "content": "1\tx = 1"},
                {"type": "text", "text": MID_TURN},
            ],
        },
        {"kind": "assistant", "blocks": [{"type": "text", "text": "Option 2 it is."}]},
        {"kind": "user", "text": "thanks", "requestId": "r3", "ts": "2026-10-01T11:10:00Z", "blocks": []},
    ],
    "toolCalls": [
        {
            "id": "t1",
            "name": "Read",
            "input": {"file": "a.py"},
            "result": {"raw": "<system-reminder>…</system-reminder>"},
        }
    ],
}
TWO_MESSAGES = [
    {"request_id": "r2", "user": "use option 2", "replying_to": "", "answers": []},
    {"request_id": "r3", "user": "thanks", "replying_to": "Option 2 it is.", "answers": []},
]


def test_each_decision_of_the_simulated_user_sends_what_the_one_before_sent_and_appends_the_new(conn):
    """a6f94d73 (the second study, S8): a message typed mid-turn broke the session's increments, and each decision
    was sent the whole original session as one block, new every time: about 900k tokens written to the cache a
    call, and none read back. And with the original's blocks first, each new one moved the whole re-run behind
    it, so it was written again too. Each decision now sends everything the one before it sent, in place, and
    appends a block for the message's part of the original and one for the agent run it got. And what the decision
    before was asked stays in place, ending its message (AL-265): OpenAI reads its cache back only at a message end."""
    blobs = Blobs()
    claimed = seed(conn, blobs, session=MID_TURN_SESSION, script=TWO_MESSAGES)
    h = Harness(conn, blobs)
    out = cell_mod.run(h.context(), claimed)
    assert out.status == "ok", out.error
    first, second = h.contexts[:2]  # then the final decision's
    assert second[: len(first)] == first, "all the decision before was sent, in place, so read from the cache"
    assert len(second) == len(first) + 4
    assert second[len(first)].endswith("Call next_step.") and "use option 2" in second[len(first)]
    assert h.starts[:2] == [[], [len(first) + 1]], "the first decision's ask ends its message; the second's after"
    assert h.starts[2] == [len(first) + 1, len(second) + 1], "the final decision's appends too (AL-264)"
    assert second[-3].startswith("ORIGINAL SESSION") and "Option 2 it is." in second[-3]
    assert second[-2] == "YOUR DECISION on the user's message 2: send. Why: fits"
    assert second[-1].startswith("RE-RUN") and "reply 2" in second[-1]


def test_a_message_the_simulated_user_skipped_shows_as_skipped_in_its_next_decision(conn):
    """AL-261: a skipped message's part of the original went on like any message the user sent, and the decision
    to skip it, with its reason, went nowhere: the next decision read it as part of the re-run."""
    blobs = Blobs()
    claimed = seed(conn, blobs, session=MID_TURN_SESSION, script=TWO_MESSAGES)
    skip = {"action": "skip", "message": "", "why": "the candidate already took option 2"}
    h = Harness(conn, blobs, steps=[skip, {"action": "send", "why": "fits"}])
    out = cell_mod.run(h.context(), claimed)
    assert (out.status, out.stopped_reason) == ("ok", "the simulated user ended"), out.error
    first, second = h.contexts[:2]  # then the final decision's
    assert second[: len(first)] == first
    ask, part, decision = second[len(first) :]
    assert ask.endswith("Call next_step.")
    assert part.startswith("ORIGINAL SESSION, the user's message 2") and "Option 2 it is." in part
    assert decision == (
        "YOUR DECISION on the user's message 2: skip, so it never reached the candidate. "
        "Why: the candidate already took option 2"
    )


def test_a_session_longer_than_the_simulated_users_window_is_squeezed_into_it(conn):
    """1f2ec641 and d2d481d9 (the second study) render past the simulated user's window: the gateway would refuse
    its decision, and the run end as an error, ungraded. Its context is kept within a share of its window, the
    oldest blocks in brief or left out, and the run says it was squeezed."""
    blobs = Blobs()
    claimed = seed(conn, blobs, session=MID_TURN_SESSION, script=TWO_MESSAGES)
    window = 300  # tokens: the second decision doesn't fit whole
    listed = {m: {"id": m} for m in (MODEL, *SUPPORT)} | {
        "bedrock/sim": {"id": "bedrock/sim", "max_input_tokens": window}
    }
    h = Harness(conn, blobs, listed=listed)
    out = cell_mod.run(h.context(), claimed)
    assert out.status == "ok", out.error
    budget = window * cell_mod.SIM_CONTEXT_AT * history.CHARS_PER_TOKEN
    assert [sum(len(c) for c in context) <= budget for context in h.contexts] == [True, True, True], "and the final"
    assert out.detail["simulator_context"]["brief"] > 0


def test_the_asks_each_decision_resends_count_against_the_simulated_users_window(conn):
    """AL-265: each decision's ask stays in place in the ones after it, and never goes brief: beside a long message
    the user wrote, the blocks alone fitting the window was not enough, and the gateway would refuse the decision.
    The blocks leave room for the asks, and the squeeze that makes it starts the messages again as one."""
    blobs = Blobs()
    long = [{**TWO_MESSAGES[0], "user": "use option 2. " + "the log said this. " * 200}, TWO_MESSAGES[1]]
    claimed = seed(conn, blobs, session=MID_TURN_SESSION, script=long)
    window = 2700  # tokens: the second decision's blocks fit, but not beside the first decision's ask
    listed = {m: {"id": m} for m in (MODEL, *SUPPORT)} | {
        "bedrock/sim": {"id": "bedrock/sim", "max_input_tokens": window}
    }
    h = Harness(conn, blobs, listed=listed)
    out = cell_mod.run(h.context(), claimed)
    assert out.status == "ok", out.error
    budget = window * cell_mod.SIM_CONTEXT_AT * history.CHARS_PER_TOKEN
    assert [sum(len(c) for c in context) <= budget for context in h.contexts] == [True, True, True], "and the final"
    assert h.starts[1] == [], "the squeeze rewrote the blocks the first decision was sent: one message again"


NUDGE = "Go ahead and implement it."
SEND = {"action": "send", "why": "fits"}


@pytest.mark.parametrize("chose", ["nudge", "end"])
def test_a_candidate_that_changed_nothing_is_nudged_once_no_message_is_left(conn, chose):
    """c69bd351 and b47d72f9 (AL-264): the candidate agreed a plan and stopped, asking nothing, where the original
    agent went on to make the change. With no message left, a cheap look at its last reply found it not waiting,
    and the run ended on an empty patch, scored 0. The final decision reads both sessions; while the candidate has
    changed nothing and the session did, it nudges in place of an end, in a fixed message, once."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs, steps=[SEND, {"action": chose, "message": "", "why": "it stopped at a plan"}], changed=0)
    out = cell_mod.run(h.context(), claimed)
    assert (out.status, out.stopped_reason) == ("ok", "the simulated user ended"), out.error
    assert [r["message"] for r in out.detail["runs"]] == ["add a parser", "use option 2", NUDGE]
    assert [(d["action"], d["script_index"]) for d in out.detail["simulator"]] == [
        ("send", 0),
        ("nudge", None),
        ("end", None),
    ]
    assert "A nudge is open" in h.prompts[1] and "No nudge is open" in h.prompts[2], "once"
    assert h.contexts[2][-2].startswith(
        'YOUR DECISION, with none of the user\'s messages left: nudge ("Go ahead and implement it.")'
    ), "shown before the run it started"
    assert h.contexts[2][-1].startswith("RE-RUN, agent run 3")


@pytest.mark.parametrize("changed, reference", [(1, True), (None, True), (0, False)])
def test_no_nudge_is_open_once_the_candidate_has_changed_something_or_when_the_session_changed_nothing(
    conn, changed, reference
):
    """A candidate with changes of its own, one whose changes can't be counted, or a session that changed no file:
    the final decision may end."""
    blobs = Blobs()
    claimed = seed(conn, blobs, reference=reference)
    h = Harness(conn, blobs, steps=[SEND, {"action": "end", "message": "", "why": "done"}], changed=changed)
    out = cell_mod.run(h.context(), claimed)
    assert (out.status, out.stopped_reason) == ("ok", "the simulated user ended"), out.error
    assert [d["action"] for d in out.detail["simulator"]] == ["send", "end"]
    assert len(out.detail["runs"]) == 2
    assert "No nudge is open" in h.prompts[1]
    sb = h.provider.started[-1][2]
    counted = any("changes.py changed" in c for c in sb.commands)
    assert counted == reference, "nothing to count against a session that changed no file"


def test_a_study_runs_session_changed_files_when_its_prep_has_reference_patches():
    """A study's session run reads its reference from the prep (`study/run.py`), as patches, where a task has a
    patch of its reference's."""
    of = lambda ref: task_mod.ReplayTask("t", {}, {"study": {"reference": ref}})  # noqa: E731
    assert cell_mod._reference_changes(of({"patches": [{"file": "patch-0.patch"}], "flags": []}))
    assert not cell_mod._reference_changes(of({"patches": [], "empty": "its prep has no reference", "flags": []}))


@pytest.mark.parametrize(
    "action, wrote, sent",
    [("send", "", "use option 2"), ("rewrite", "use the second option", "use the second option")],
)
def test_a_message_the_simulated_user_skipped_is_held_for_the_final_decision_and_goes_once(conn, action, wrote, sent):
    """b47d72f9 and c69bd351 (AL-264): a message skipped for want of what it refers to ("rebase … and make sure
    everything's still kosher", with no change made yet) was gone for good, though the candidate might do that
    work later. The final decision is shown the messages skipped, held, and may send or rewrite one, once."""
    blobs = Blobs()
    claimed = seed(conn, blobs, session=MID_TURN_SESSION, script=TWO_MESSAGES)
    skip = {"action": "skip", "message": "", "why": "the candidate has no option 2 yet"}
    again = {"action": action, "message": wrote, "held": 2, "why": "the candidate has option 2 now"}
    h = Harness(conn, blobs, steps=[skip, SEND, again, {"action": "end", "message": "", "why": "done"}])
    out = cell_mod.run(h.context(), claimed)
    assert (out.status, out.stopped_reason) == ("ok", "the simulated user ended"), out.error
    assert [r["message"] for r in out.detail["runs"]] == ["add a parser", "thanks", sent]
    assert [(d["action"], d["script_index"], d.get("held")) for d in out.detail["simulator"]] == [
        ("skip", 0, None),
        ("send", 1, None),
        (action, 0, 2),
        ("end", None, None),
    ]
    assert "The user's message 2, which you skipped:\n<<<\nuse option 2\n>>>" in h.prompts[2]
    assert "which you skipped" not in h.prompts[3], "gone once sent"
    assert h.contexts[3][-2] == (
        f"YOUR DECISION, with none of the user's messages left: {action} the user's message 2, which you had "
        "skipped. Why: the candidate has option 2 now"
    )
    assert h.contexts[3][-1].startswith("RE-RUN, agent run 3")


@pytest.mark.parametrize(
    "steps, chose",
    [
        ([{"action": "nudge", "why": "a plan"}] * 2, "nudge"),  # a nudge is the final decision's only
        ([SEND, *[{"action": "send", "held": 5, "why": "applies"}] * 2], "send of the user's message 5"),
        ([SEND, *[{"action": "rewrite", "message": "go on", "why": "applies"}] * 2], "rewrite"),
    ],
)
def test_a_move_its_decision_does_not_offer_is_asked_again_then_ends_the_run(conn, steps, chose):
    """The tool is the same for every decision, so each reads the one before it from the cache: what a decision may
    choose is in its ask. A choice it doesn't offer is asked once more; made again, the run ends there, graded on
    what the candidate did, as a declined one does."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs, steps=steps)
    out = cell_mod.run(h.context(), claimed)
    assert (out.status, out.error) == ("ok", None)
    assert out.stopped_reason == f"the simulated user chose {chose}, which its decision doesn't offer, twice"
    assert h.grader_parts == ["cell_1/grader"], "graded"


def test_a_move_its_decision_does_not_offer_once_is_asked_again_and_the_run_goes_on(conn):
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs, steps=[{"action": "nudge", "why": "a plan"}, SEND])
    out = cell_mod.run(h.context(), claimed)
    assert (out.status, out.stopped_reason) == ("ok", "the simulated user ended"), out.error
    assert [r["message"] for r in out.detail["runs"]] == ["add a parser", "use option 2"]
    assert [d["action"] for d in out.detail["simulator"]] == ["send", "end"]


def test_a_run_whose_support_spend_runs_away_stops_with_a_reason_of_its_own(conn):
    """a6f94d73's candidate (S8): the simulated user's calls cost $182.61 beside the candidate's $34.88 before
    anyone looked. Past a ceiling, the run stops before the next decision, and is graded on what it did."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs, sim_cost=3.0)
    out = cell_mod.run(h.context(), claimed, limits=dataclasses.replace(cell_mod.TASK_LIMITS, support_ceiling_usd=2.5))
    assert (out.status, out.stopped_reason) == ("ok", "support spend: $3.00, past the $2.50 ceiling")
    assert len(out.detail["runs"]) == 2 and len(h.contexts) == 1, "the agent's 2 runs at $0.50, a decision at $3"
    assert out.detail.get("grade") is not None, "graded on what it did, as a timed-out run is"


def test_support_spend_many_times_the_candidates_own_does_not_stop_a_run(conn):
    """A stop measured against the candidate's spend cut short only candidates cheaper than their support: one on
    a model a fifth the price of the simulated user's spent less, so its support passed the multiple sooner, and
    the comparison graded it on less of the session than the baseline beside it. Below the ceiling, the run goes
    on whatever the candidate spends."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs, sim_cost=12.0)  # a decision at $12: 12× the agent's 2 runs at $0.50, under $100
    out = cell_mod.run(h.context(), claimed)
    assert (out.status, out.stopped_reason) == ("ok", "the simulated user ended")
    assert len(out.detail["runs"]) == 2 and len(h.contexts) == 2, "the message's decision, then the final one"


def test_a_cancel_seen_after_an_agent_run_stops_the_cell(conn):
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs, cancel_after=1)
    ctx, waits = clocked(h.context())
    ctx, asked = lagging(ctx, behind=10**6)
    out = cell_mod.run(ctx, claimed)
    assert (out.status, out.stopped_reason) == ("cancelled", "the run was cancelled")
    assert len(out.detail["runs"]) == 1
    # ungraded, its transcript is only the result page's: one rebuild, a moment later, kept as capture holds it
    assert (asked, waits) == (["sess-1"], list(cell_mod.RERUN_TRIES[:1]))
    assert "transcript" in out.blobs and out.detail["capture_behind"]


def test_a_cell_whose_start_cannot_be_recorded_is_an_error_and_the_candidate_never_runs(conn):
    """Without it the candidate's work could not be told from what the sandbox already held."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = Harness(conn, blobs)
    start = h.provider.start

    def unrecordable(image, **kw):
        sb = start(image, **kw)
        sb.answers.insert(0, ("changes.py record", Exec(127, "", "python3: not found")))
        return sb

    h.provider.start = unrecordable
    out = cell_mod.run(h.context(), claimed)
    assert out.status == "error" and "python3: not found" in out.error
    assert not [c for c in h.provider.started[-1][2].commands if "claude -p" in c]


def test_every_harness_a_run_may_name_has_an_adapter():
    (migration,) = (Path(__file__).parents[2] / "migrations").glob("*_replay_runs.sql")
    sql = migration.read_text()
    allowed = re.search(r"harness\s+text\s+not null check \(harness in \(([^)]*)\)\)", sql).group(1)
    assert {h.strip(" '") for h in allowed.split(",")} == set(harness.ADAPTERS)


def test_a_task_frozen_on_another_provider_is_an_error(conn):
    blobs = Blobs()
    claimed = seed(conn, blobs, provider="modal")
    out = cell_mod.run(Harness(conn, blobs).context(), claimed)
    assert out.status == "error" and "frozen on modal" in out.error


def test_a_cell_waits_while_another_worker_makes_its_harness_layer(conn):
    blobs = Blobs()
    claimed = seed(conn, blobs)
    conn.execute(
        "insert into replay_images (org_id, snapshot_key, bundle, provider, status, claimed_at, attempts) "
        "values ('o1', 'sk', %s, 'docker', 'running', now(), 1)",
        (cell_mod.layer.bundle(),),
    )
    out = cell_mod.run(Harness(conn, blobs).context(), claimed)
    assert out.status == "waiting"


from tuneloop_mining.replay import loop  # noqa: E402


def outcome(status, **kw):
    return cell_mod.Outcome(status, **kw)


def test_a_cells_outcome_is_written_with_its_costs_as_the_gateway_priced_them(conn):
    blobs = Blobs()
    claimed = seed(conn, blobs)
    conn.execute(
        "insert into requests (id, org_id, turn_kind, received_at, key_prefix, provider_id, upstream, "
        "model_upstream, path, stream, status, duration_ms, usage_source, request_bytes, response_bytes, "
        "cost_usd, record) values ('q1', 'o1', 'user', now(), 'k', 'p', 'u', 'm', '/v1/messages', true, 200, 1, "
        "'gateway', 1, 1, 0.75, %s)",
        (json.dumps({"request_headers": {"x-tuneloop-replay-cell": "cell_1/agent-1"}}),),
    )
    checks = [
        {
            "name": "grader:implement",
            "kind": "judge",
            "score": 0.9,
            "weight": 3.0,
            "passed": True,
            "detail": "d",
            "informational": False,
        }
    ]
    line = loop.replay_one(
        Harness(conn, blobs).context(),
        claimed,
        runner=lambda ctx, c: outcome(
            "ok",
            stopped_reason="the simulated user ended",
            detail={"runs": [1]},
            blobs={"transcript": "sha"},
            score=0.9,
            verdict="resolved",
            checks=checks,
        ),
    )
    assert "ok" in line
    row = conn.execute(
        "select status, stopped_reason, agent_cost_usd, detail, blobs, score, verdict, checks from replay_cells"
    ).fetchone()
    assert row[:3] == ("ok", "the simulated user ended", 0.75)
    assert (row[3], row[4]) == ({"runs": [1]}, {"transcript": "sha"})
    assert (round(row[5], 3), row[6], row[7]) == (0.9, "resolved", checks)
    assert loop.close(conn, boot=10) == {"judging": [("o1", "run_1")], "done": [("o1", "run_1")], "rated": []}, (
        "one model: nothing to judge, so rated and done at once"
    )
    assert conn.execute("select status from replay_runs").fetchone() == ("done",)


def test_a_cell_waiting_on_its_layer_is_handed_back_and_one_that_crashed_is_an_error(conn):
    blobs = Blobs()
    claimed = seed(conn, blobs)
    loop.replay_one(Harness(conn, blobs).context(), claimed, runner=lambda ctx, c: outcome("waiting", error="layer"))
    assert conn.execute("select status, attempts from replay_cells").fetchone() == ("queued", 0)
    again = db.claim_cell(conn)

    def crash(ctx, c):
        raise RuntimeError("boom")

    loop.replay_one(Harness(conn, blobs).context(), again, runner=crash)
    assert conn.execute("select status, error from replay_cells").fetchone() == ("error", "RuntimeError: boom")


def test_a_cells_lease_outlives_its_sandbox():
    """A cell's test stages run without a renewal: the baseline (every test command twice) before its first agent
    run, the verifier phase after its last. A lease as long as the sandbox lives can't lapse under a live cell, however
    many commands it has."""
    assert db.LEASE_S >= cell_mod.SANDBOX_S
