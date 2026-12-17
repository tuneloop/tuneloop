"""A reference for every session (docs/internal/artifacts.md §5): the reference-only prep (`worker.reference_one`), which makes
the session snapshot and replays the session, and nothing else of a study's prep; and a study's prep using a current
one. Real Postgres and git; a scripted sandbox, and no mining model."""

import gzip
import json
import threading

import pytest

from test_db import URL, conn, seed  # noqa: F401  (the schema fixture)
from test_outside import Scripted as ScriptedModel
from test_snapshot import Scripted as ScriptedDriver
from test_study_prep import HOME, NO_DECISIONS, PATCH, Provider, kept_in_a_study, prep_one, talked
from test_worker import KEY_HEX, GitHub, document, mirrors, requested  # noqa: F401  (mirrors: the fixture)
from tuneloop_mining import references, worker
from tuneloop_mining.blobs import LocalBlobs
from tuneloop_mining.lines import line_hash, normalize
from tuneloop_mining.sandbox.base import Exec, Recorded, SandboxUnavailable
from tuneloop_mining.sealed import ConfigKey
from tuneloop_mining.study import prep

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def installed(c, org_id="o1"):
    """The organization's GitHub App, installed: a reference is made only where content match can read it."""
    c.execute(
        "insert into org_github (org_id, app_id, app_slug, client_id, owner_login, owner_type, private_key, "
        "client_secret, installation_id, installed_at, created_by) values (%s, 1, 'a', 'c', 'acme', 'Organization', "
        "'{}', '{}', 9, now() - interval '1 day', 'u') on conflict (org_id) do nothing",
        (org_id,),
    )


@pytest.fixture(autouse=True)
def _github_installed(conn):  # noqa: F811
    for org_id in ("o1", "o2"):
        installed(conn, org_id)


def h(text):
    return line_hash(normalize(text))


EDITED = [  # the edit's own diff, as the driver logs it
    {"n": 0, "kind": "read", "status": "ok"},
    {"n": 1, "kind": "edit", "status": "ok", "changed": {HOME: ["M a.py"]}, "lines": {HOME: {"a.py": ["-" + h("x = 1"), "+" + h("x = 2")]}}},
]  # fmt: skip


def replayed(records=EDITED, patch=PATCH):
    """The driver's two phases for a whole session: nothing before it, then its calls, which changed a.py on main."""
    before = {
        "log-before.jsonl": json.dumps({"phase": "before", "prepare": []}) + "\n",
        "before.json": json.dumps({"cwd": HOME, "task_checkout": HOME}),
        "state.json": json.dumps({"checkouts": {}, "outside": [], "skipped": []}),
    }
    log = [json.dumps({"phase": "task"}), *(json.dumps({"in_task": True, **r}) for r in records)]
    label = {"repo": "acme/router", "checkout": HOME, "branch": "main", "from": "start", "base": "b" * 40}
    task = {
        "log-task.jsonl": "\n".join(log) + "\n",
        "task.json": json.dumps(
            {
                "checkout": HOME,
                "start": {HOME: "t0"},
                "patches": [{**label, "files": ["a.py"], "file": "patch-0.patch"}],
                "repos": {HOME: "acme/router"},
            }
        ),
        "reference.patch": patch,
        "patch-0.patch": patch,
    }
    return ScriptedDriver([before, task])


def a_session(conn, doc, setup=True, content="h1"):  # noqa: F811
    """Session s1, rebuilt (its document and `content_hash`) and started a day ago, with its turns' requests."""
    if setup:
        seed(conn)
    conn.execute(
        "insert into sessions (org_id, session_id, source, first_request_at, last_request_at, started_at, "
        "content_hash, n_tool_calls) values ('o1', 's1', 'claude-code', now(), now(), now() - interval '1 day', %s, 2)",
        (content,),
    )
    conn.execute(
        "insert into session_blobs (org_id, session_id, gz) values ('o1', 's1', %s)",
        (gzip.compress(json.dumps(doc).encode()),),
    )
    requested(conn, ("s1-r1", "s1-r2"))


def reference_one(conn, root, tmp_path, box=None, replay=None, provider=None):  # noqa: F811
    job = references.claim(conn, prep.VERSION)
    assert job is not None
    settings = worker.Settings(database_url=URL, mirror_dir=str(root), base_image="base:1")  # no gateway: no model
    return worker.reference_one(
        conn,
        job,
        settings,
        GitHub(),
        LocalBlobs(tmp_path / "blobs"),
        ConfigKey.from_hex(KEY_HEX),
        provider_of=lambda setup, key: provider or Provider(box or Recorded(), replay or replayed()),
    )


def kept_lines(conn):  # noqa: F811
    return conn.execute(
        "select repo_owner, repo_name, path, side, line_hash, nth, branch, step, call_id, ts is not null "
        "from session_reference_lines order by side, nth"
    ).fetchall()


class Stalled(ScriptedDriver):
    """A replay whose task runs until its sandbox is closed under it, as a container removed mid-command ends."""

    def __init__(self, phases):
        super().__init__(phases)
        self.running, self.gone = threading.Event(), threading.Event()

    def exec(self, command, *, timeout, env=None):
        if "driver.py" in command and self.plans and self.plans[-1].get("phase") == "task":
            self.running.set()
            assert self.gone.wait(10), "the sandbox was never closed"
            return Exec(137, "", "killed")
        return super().exec(command, timeout=timeout, env=env)

    def close(self):
        super().close()
        self.gone.set()


def test_a_running_reference_gives_way_to_a_study_waiting_for_its_sandbox(conn, mirrors, tmp_path, monkeypatch):  # noqa: F811
    """At a renewal of its claim, a reference a study now waits for (`references.gives_way`) stops its replay, its
    sandbox closed under it, and hands the claim back unspent: the study waits a renewal, not a whole replay."""
    root, commit = mirrors
    a_session(conn, talked(commit))
    stalled = Stalled(replayed().phases)
    monkeypatch.setattr(references, "RENEW_S", 0.05)
    monkeypatch.setattr(references, "gives_way", lambda conn, org_id, prep_version: stalled.running.is_set())
    line = reference_one(conn, root, tmp_path, replay=stalled)
    assert worker.WAITING in line and "study" in line, line
    assert stalled.closed
    status, attempts = conn.execute("select status, attempts from session_references").fetchone()
    assert (status, attempts) == ("failed", 0), "handed back, no attempt spent"


def test_a_reference_a_study_waits_for_before_its_replay_starts_none(conn, mirrors, tmp_path, monkeypatch):  # noqa: F811
    """One a study came to wait for while its session snapshot was built gives way before the replay starts."""
    root, commit = mirrors
    a_session(conn, talked(commit))
    replay = replayed()
    monkeypatch.setattr(references, "gives_way", lambda conn, org_id, prep_version: True)
    line = reference_one(conn, root, tmp_path, replay=replay)
    assert worker.WAITING in line and "study" in line, line
    assert replay.plans == [], "no replay"


def test_a_sessions_reference_is_its_snapshot_and_replay_with_each_line_on_the_call_that_wrote_it(
    conn, mirrors, tmp_path
):  # noqa: F811
    root, commit = mirrors
    a_session(conn, talked(commit))
    box, replay = Recorded(), replayed()
    line = reference_one(conn, root, tmp_path, box=box, replay=replay)
    assert "ok" in line, line
    assert box.snapshots == 1, "the session snapshot"
    assert replay.snapped == 0, "and nothing snapshotted after the replay"
    before, task = replay.plans
    assert (task["phase"], [s["kind"] for s in task["steps"]]) == ("task", ["read", "edit"])
    assert [s["call"] for s in task["steps"]] == ["c1", "c2"]

    status, version, content_hash, reference, steps_blob = conn.execute(
        "select status, version, content_hash, reference, steps_blob from session_references"
    ).fetchone()
    assert (status, version, content_hash) == ("ok", references.REFERENCE_VERSION, "h1")
    (patch,) = reference["patches"]
    assert LocalBlobs(tmp_path / "blobs").get(patch["patch_blob"]) == PATCH.encode()
    assert {k: patch[k] for k in ("repo", "checkout", "branch", "files")} == {
        "repo": "acme/router",
        "checkout": HOME,
        "branch": "main",
        "files": ["a.py"],
    }
    assert (reference["empty"], reference["flags"], reference["summary"]["steps"]) == (
        None,
        [],
        {"before": 0, "task": 2},
    )
    assert "steps_blob" not in reference, "the step log is a column of its own"
    kept = LocalBlobs(tmp_path / "blobs").get(steps_blob).decode().splitlines()
    assert [json.loads(x)["n"] for x in kept] == [0, 1]
    assert kept_lines(conn) == [
        ("acme", "router", "a.py", "added", h("x = 2"), 0, "main", 1, "c2", True),
        ("acme", "router", "a.py", "removed", h("x = 1"), 0, "main", 1, "c2", True),
    ]
    assert conn.execute("select count(*) from tr_call_classes").fetchone()[0] == 0, "no call classified"
    assert conn.execute("select count(*) from session_prep").fetchone()[0] == 0, "no study's prep"
    assert references.claim(conn, prep.VERSION) is None, "made once"


def test_a_gitignored_file_the_session_read_whole_is_in_its_references_start_from_its_own_reads(
    conn, mirrors, tmp_path
):  # noqa: F811
    """AL-235 without a draft: the handoff the session read whole in its checkout's gitignored `.claude/` is laid in
    from the document's own read of it."""
    root, commit = mirrors
    handoff = f"{HOME}/.claude/x/HANDOFF.md"
    doc = talked(commit)
    doc["events"][1]["blocks"].insert(0, {"type": "tool_use", "id": "c0"})
    doc["toolCalls"].insert(
        0,
        {
            "id": "c0",
            "name": "Read",
            "action": "file_read",
            "input": {"file_path": handoff},
            "result": {"raw": "1\t# Handoff\n2\tset x to 2\n"},
            "ts": "2025-10-29T10:00:02.000Z",
        },
    )
    a_session(conn, doc)
    replay = replayed()
    assert "ok" in reference_one(conn, root, tmp_path, replay=replay)
    before, task = replay.plans
    assert before["files"] == {handoff: "# Handoff\nset x to 2\n"}


@pytest.mark.parametrize(
    "why",
    ["no setup", "no mirrored repo", "no file-changing call"],
)
def test_a_session_that_cannot_have_a_reference_is_skipped_saying_why(conn, mirrors, tmp_path, why):  # noqa: F811
    root, commit = mirrors
    doc = talked(commit)
    if why == "no mirrored repo":
        doc["git"]["start"]["commit"] = "0000000"
        doc["git"]["start"]["cwd"] = doc["project"]["cwd"] = "/Users/b/elsewhere"
    if why == "no file-changing call":
        doc["toolCalls"] = doc["toolCalls"][:1]  # the Read alone
    a_session(conn, doc, setup=why != "no setup")
    replay = replayed()
    line = reference_one(conn, root, tmp_path, replay=replay)
    assert "skipped" in line, line
    assert replay.plans == [], "nothing replayed"
    status, saying = conn.execute("select status, why from session_references").fetchone()
    assert status == "skipped" and saying, saying
    assert {"no setup": "sandbox setup", "no mirrored repo": "repo", "no file-changing call": "file"}[why] in saying


def test_a_reference_whose_sandbox_provider_does_not_answer_is_handed_back(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    a_session(conn, talked(commit))

    class Down(Provider):
        def start(self, image, *, network=False, limits=None, labels=None):
            raise SandboxUnavailable("the daemon did not answer")

    line = reference_one(conn, root, tmp_path, provider=Down(None))
    assert "waiting" in line, line
    assert conn.execute("select status, attempts from session_references").fetchone() == ("failed", 0)
    assert references.claim(conn, prep.VERSION).attempts == 1, "claimed again, its attempt unspent"


def test_a_studys_prep_uses_the_sessions_current_reference_instead_of_replaying_it(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    kept_in_a_study(conn, commit, talked(commit))
    conn.execute("update sessions set content_hash = 'h1'")
    made = {"patches": [{"repo": "acme/router", "patch_blob": "p"}], "empty": None, "flags": [], "summary": {"x": 1}}
    assert references.keep(conn, "o1", "s1", "h1", made, "steps", [])
    replay = replayed()
    line = prep_one(conn, root, tmp_path, Recorded(), model=ScriptedModel(NO_DECISIONS), replay=replay)
    assert "ok" in line, line
    assert replay.plans == [], "no replay of its own"
    assert conn.execute("select reference from session_prep").fetchone()[0] == {**made, "steps_blob": "steps"}


def test_a_studys_prep_keeps_the_reference_it_made_as_the_sessions(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    kept_in_a_study(conn, commit, talked(commit))
    conn.execute("update sessions set content_hash = 'h1', started_at = now(), n_tool_calls = 2")
    replay = replayed()
    line = prep_one(conn, root, tmp_path, Recorded(), model=ScriptedModel(NO_DECISIONS), replay=replay)
    assert "ok" in line, line
    assert len(replay.plans) == 2, "replayed"
    reference = conn.execute("select reference from session_prep").fetchone()[0]
    assert "lines" not in reference
    status, kept, steps_blob = conn.execute("select status, reference, steps_blob from session_references").fetchone()
    assert status == "ok" and steps_blob == reference["steps_blob"]
    assert kept == {k: v for k, v in reference.items() if k != "steps_blob"}
    assert [r[8] for r in kept_lines(conn)] == ["c2", "c2"]
    assert references.claim(conn, prep.VERSION) is None, "current: the reference-only prep has nothing to make"
