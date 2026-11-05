"""Mining a dataset's candidates end to end, against a real Postgres
(TUNELOOP_TEST_DATABASE_URL), with the organization's classifier
(`router labels`) played by a fake."""

import gzip
import json
from pathlib import Path

import pytest

from test_datasets_db import dataset_row, key_of, org, rebuilt_session, status
from test_db import URL, conn  # noqa: F401  (the schema fixture)
from tuneloop_mining import db, mine
from tuneloop_mining.llm import Answer, ModelError, Usage
from tuneloop_mining.segment import SEGMENTER_VERSION

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")

FIXTURE = Path(__file__).parent / "fixtures" / "router_labels.json"
SIGNALS = {"task_type": ["coding:implement", "coding:debug"], "complexity": ["trivial", "routine"]}
DEFINITIONS = {
    "task_type": {"description": "", "values": [{"name": v, "description": ""} for v in SIGNALS["task_type"]]}
}


class Models:
    """The organization's mining model, made for a dataset: every ask cuts a
    thread at `cuts`, (first turn, task type) each. `error` is what making it
    raises instead."""

    def __init__(self, cuts=((0, "coding:implement"),), error=None):
        self.cuts, self.error, self.made, self.asked = list(cuts), error, [], 0

    def __call__(self, org_id, dataset_id):
        self.made.append((org_id, dataset_id))
        if self.error:
            raise self.error
        return self

    def structured(self, system, context, prompt, tool, **kw):
        self.asked += 1
        tasks = [{"first_turn": i, "title": "a task", "labels": {"task_type": t}} for i, t in self.cuts]
        return Answer({"tasks": tasks}, Usage(10, 2))


def with_document(c, session, *turns):
    """`session`'s document: one developer message per request, in order."""
    events = [
        {"kind": "user", "isSidechain": False, "requestId": r, "text": t, "blocks": [{"type": "text", "text": t}]}
        for r, t in turns
    ]
    c.execute(
        "update session_blobs set gz = %s where session_id = %s",
        (gzip.compress(json.dumps({"sessionId": session, "events": events}).encode()), session),
    )


class Classifier:
    """`router labels`, played: each session's turns labelled from `labels`,
    at `cost` a session, under `fingerprint`."""

    def __init__(self, labels, fingerprint="fp_1", signals=SIGNALS, cost=0.5, on_call=None):
        self.labels, self.fingerprint, self.signals, self.cost, self.on_call = (
            labels,
            fingerprint,
            signals,
            cost,
            on_call,
        )
        self.calls = []

    def __call__(self, org_id, sessions):
        self.calls.append(list(sessions))
        if self.on_call:
            self.on_call(len(self.calls))
        return mine.Answer(
            self.fingerprint,
            self.signals,
            self.cost * len(sessions),
            {s: self.labels.get(s, {}) for s in sessions},
            DEFINITIONS,
        )


def setup(c, sessions, size=10):
    org(c, "o1")
    key_of(c, "o1", "k1", "u1")
    for s in sessions:
        rebuilt_session(c, "o1", s, "k1", 1)
    dataset_row(c, "o1", "d1")
    c.execute("update datasets set size = %s", (size,))
    return db.claim_dataset(c)


def candidates(c):
    return c.execute(
        "select session_id, first_request_id, last_request_id, turns, task_type, fingerprint, "
        "segmenter_version from tr_candidates order by session_id, first_request_id"
    ).fetchall()


def test_the_routers_answer_reads_as_the_fixture_says():
    answer = mine.Answer.parse(FIXTURE.read_text())
    assert answer.fingerprint == "fp_1"
    assert answer.signals["task_type"] == ["coding:implement", "coding:debug"]
    assert answer.spent_usd == 0.25
    assert answer.sessions == {"s1": {"r1": {"repo": "acme/api", "task_type": "coding:implement"}, "r2": None}}
    assert answer.definitions["task_type"]["values"][1] == {
        "name": "coding:debug",
        "description": "why something is broken",
    }, "the question's own definitions, which the segmenter asks the mining model with"


def test_a_refusal_from_the_router_is_one():
    with pytest.raises(mine.Refused, match="no classifier"):
        mine.Answer.parse('{"refused": "the organization publishes no classifier"}')


S1 = (("r1", "add the endpoint"), ("r2", "and its test"), ("r3", "why does it fail?"))
S1_LABELS = {"r1": {"task_type": "coding:implement"}, "r2": None, "r3": {"task_type": "coding:implement"}}


def test_a_datasets_sessions_are_labelled_and_cut_by_the_mining_model_into_candidates(conn):  # noqa: F811
    ds = setup(conn, ["s1", "s2"])
    with_document(conn, "s1", *S1)
    with_document(conn, "s2", ("q1", "fix the writer"))
    label = Classifier({"s1": S1_LABELS, "s2": {"q1": {"task_type": "coding:debug"}}})
    models = Models([(0, "coding:implement"), (2, "coding:debug")])

    assert mine.mine_one(conn, ds, label, models) == "dataset o1 d1: ready"
    assert candidates(conn) == [
        ("s1", "r1", "r2", 2, "coding:implement", "fp_1", SEGMENTER_VERSION),
        ("s1", "r3", "r3", 1, "coding:debug", "fp_1", SEGMENTER_VERSION),
        ("s2", "q1", "q1", 1, "coding:debug", "fp_1", SEGMENTER_VERSION),
    ]
    reached = conn.execute("select type_reached_at from tr_candidates order by session_id, first_request_id")
    assert [r[0] for r in reached] == [0, None, 0], "s1's debug task: its turn was labelled implement"
    assert (models.made, models.asked) == ([("o1", "d1")], 1), "on the dataset's account, for s1's thread alone"
    assert status(conn, "d1") == ("ready", None, 1.0, True), "each session's labels paid for"
    assert sorted(label.calls) == [[], ["s1"], ["s2"]], "the question first, then a session at a time"
    assert conn.execute("select count(*) from dataset_sessions where segmented_at is null").fetchone()[0] == 0
    assert conn.execute("select fingerprint, segmenter_version from datasets").fetchone() == ("fp_1", SEGMENTER_VERSION)


def test_a_session_cut_under_the_question_before_is_not_asked_about_again(conn):  # noqa: F811
    """Another dataset picking it keeps its cuts, and the tasks in flight on them."""
    ds = setup(conn, ["s1"])
    with_document(conn, "s1", *S1)
    label = Classifier({"s1": S1_LABELS})
    models = Models([(0, "coding:implement"), (2, "coding:debug")])
    mine.mine_one(conn, ds, label, models)

    dataset_row(conn, "o1", "d2")
    again = Models([(0, "coding:plan")])
    assert mine.mine_one(conn, db.claim_dataset(conn), label, again) == "dataset o1 d2: ready"
    assert again.asked == 0
    assert [c[1:5] for c in candidates(conn)] == [("r1", "r2", 2, "coding:implement"), ("r3", "r3", 1, "coding:debug")]


def test_an_organization_with_no_mining_model_is_refused_once_a_thread_needs_cutting(conn):  # noqa: F811
    ds = setup(conn, ["s1"])
    with_document(conn, "s1", *S1)
    models = Models(error=ModelError("no mining model chosen: pick one on the Benchmarks tab"))
    got = mine.mine_one(conn, ds, Classifier({"s1": S1_LABELS}), models)
    assert got == "dataset o1 d1: refused (no mining model chosen: pick one on the Benchmarks tab)"
    assert status(conn, "d1")[:2] == ("failed", "no mining model chosen: pick one on the Benchmarks tab")


def test_mining_stops_at_the_batch_that_holds_enough_candidates(conn):  # noqa: F811
    sessions = [f"s{n}" for n in range(12)]
    ds = setup(conn, sessions, size=1)  # 2.5 candidates asked for: three
    for s in sessions:
        with_document(conn, s, (f"{s}-a", "a"), (f"{s}-b", "b"))
    label = Classifier(
        {s: {f"{s}-a": {"task_type": "coding:implement"}, f"{s}-b": {"task_type": "coding:debug"}} for s in sessions}
    )

    assert mine.mine_one(conn, ds, label, Models([(0, "coding:implement"), (1, "coding:debug")])) == (
        "dataset o1 d1: ready"
    )
    assert len(label.calls) == 1 + mine.BATCH, "one batch held enough"
    assert len(candidates(conn)) == 2 * mine.BATCH


def test_a_question_with_no_task_type_is_refused_before_anything_is_labelled(conn):  # noqa: F811
    ds = setup(conn, ["s1"])
    label = Classifier({}, signals={"complexity": ["trivial"]})
    assert (
        mine.mine_one(conn, ds, label, Models())
        == "dataset o1 d1: refused (its signals have no `task_type` to split tasks on)"
    )
    assert label.calls == [[]]
    assert status(conn, "d1")[:2] == ("failed", "its signals have no `task_type` to split tasks on")


def test_a_refusal_ends_the_dataset_and_a_failure_queues_it_again(conn):  # noqa: F811
    ds = setup(conn, ["s1"])

    def refuses(org_id, sessions):
        raise mine.Refused("the organization has published no configuration")

    mine.mine_one(conn, ds, refuses, Models())
    assert status(conn, "d1")[:2] == ("failed", "the organization has published no configuration")

    conn.execute("update datasets set status = 'queued', attempts = 0, error = null, finished_at = null")
    ds = db.claim_dataset(conn)

    def breaks(org_id, sessions):
        raise RuntimeError("router labels failed: connection refused")

    assert mine.mine_one(conn, ds, breaks, Models()).startswith(
        "dataset o1 d1: failed (RuntimeError: router labels failed"
    )
    assert status(conn, "d1")[0] == "queued"


def test_a_republish_while_mining_fails_the_attempt(conn):  # noqa: F811
    """Its labels would be another question's, which the dataset's recorded
    question does not count; the retry records the new one."""
    ds = setup(conn, ["s1"])
    with_document(conn, "s1", ("r1", "a"))
    label = Classifier({"s1": {"r1": {"task_type": "coding:implement"}}})
    label.on_call = lambda n: setattr(label, "fingerprint", "fp_2") if n == 2 else None  # after the question

    assert "republished" in mine.mine_one(conn, ds, label, Models())
    assert status(conn, "d1")[0] == "queued"
    assert candidates(conn) == []


def test_a_worker_that_lost_its_lease_stops_without_a_say_in_how_the_dataset_ends(conn):  # noqa: F811
    ds = setup(conn, ["s1", "s2"])
    with_document(conn, "s1", ("r1", "a"))
    with_document(conn, "s2", ("q1", "b"))

    def taken_over(n):
        if n == 2:  # while the first session is being labelled
            conn.execute("update datasets set claimed_at = now() + interval '1 second'")

    label = Classifier(
        {"s1": {"r1": {"task_type": "coding:implement"}}, "s2": {"q1": {"task_type": "coding:debug"}}},
        on_call=taken_over,
    )

    assert mine.mine_one(conn, ds, label, Models()) == "dataset o1 d1: lost its lease"
    assert len(label.calls) == 2, "it stopped at its next write"
    assert status(conn, "d1")[:3] == ("running", None, 0.0)
    assert conn.execute("select count(*) from dataset_sessions where segmented_at is not null").fetchone()[0] == 0


def test_a_session_whose_document_went_is_done_with_nothing_cut(conn):  # noqa: F811
    ds = setup(conn, ["s1"])
    conn.execute("delete from session_blobs")
    conn.execute("insert into dataset_sessions (org_id, dataset_id, session_id) values ('o1', 'd1', 's1')")
    assert mine.mine_one(conn, ds, Classifier({}), Models()) == "dataset o1 d1: ready"
    assert candidates(conn) == []
    assert conn.execute("select count(*) from dataset_sessions where segmented_at is null").fetchone()[0] == 0


def test_the_worker_mines_a_queued_dataset(conn, tmp_path):  # noqa: F811
    from tuneloop_mining import worker
    from tuneloop_mining.blobs import LocalBlobs

    org(conn, "o1")
    key_of(conn, "o1", "k1", "u1")
    rebuilt_session(conn, "o1", "s1", "k1", 1)
    with_document(conn, "s1", ("r1", "add the endpoint"))
    dataset_row(conn, "o1", "d1")
    schema = conn.execute("show search_path").fetchone()[0]
    url = f"{URL}{'&' if '?' in URL else '?'}options=-csearch_path%3D{schema}"
    label = Classifier({"s1": {"r1": {"task_type": "coding:implement"}}})

    worker.run(
        worker.Settings(database_url=url, mirror_dir=str(tmp_path)), LocalBlobs(tmp_path), None, once=True, label=label
    )
    # Ready, and then done at once: an organization with no sandbox setup has no task to wait on.
    assert status(conn, "d1")[0] in ("ready", "done")
    assert status(conn, "d1")[2] == 0.5, "its session's labels paid for"
    assert [c[:2] for c in candidates(conn)] == [("s1", "r1")]


def test_the_worker_refuses_a_dataset_whose_organization_has_no_mining_model_to_cut_with(conn, tmp_path):  # noqa: F811
    from tuneloop_mining import worker
    from tuneloop_mining.blobs import LocalBlobs

    org(conn, "o1")
    key_of(conn, "o1", "k1", "u1")
    rebuilt_session(conn, "o1", "s1", "k1", 1)
    with_document(conn, "s1", *S1)
    dataset_row(conn, "o1", "d1")
    schema = conn.execute("show search_path").fetchone()[0]
    url = f"{URL}{'&' if '?' in URL else '?'}options=-csearch_path%3D{schema}"
    settings = worker.Settings(database_url=url, mirror_dir=str(tmp_path), gateway_url="http://gateway")

    worker.run(settings, LocalBlobs(tmp_path), None, once=True, label=Classifier({"s1": S1_LABELS}))
    assert status(conn, "d1")[:2] == ("failed", "no mining model chosen: pick one on the Benchmarks tab")


def one_each(c, sessions, value):
    """Each session's document one ask, labelled `value` for complexity."""
    for s in sessions:
        with_document(c, s, (f"{s}-a", "a"))
    return Classifier({s: {f"{s}-a": {"task_type": "coding:implement", "complexity": value}} for s in sessions})


def test_a_dataset_holding_reused_tasks_mines_only_for_the_rest(conn):  # noqa: F811
    """It asked for 4 and holds 3 frozen for another: 2.5 candidates for the
    one left, which the first batch holds."""
    sessions = [f"s{n}" for n in range(12)]
    ds = setup(conn, sessions, size=4)
    for n in range(3):
        conn.execute(
            "insert into tr_tasks (org_id, id, task_key, draft_version, spec_hash, session_id, task_type, "
            "labels, repo, spec_version, sandbox, host, frozen_by) values ('o1', %s, %s, 1, 'h', 'elsewhere', "
            "'coding:implement', '{}', 'r', 1, '{}', '{}', 'f')",
            (f"tr-{n}", f"k{n}"),
        )
        conn.execute("insert into dataset_tasks (org_id, dataset_id, task_id) values ('o1', 'd1', %s)", (f"tr-{n}",))
    label = one_each(conn, sessions, "routine")

    assert mine.mine_one(conn, ds, label, Models()) == "dataset o1 d1: ready"
    assert len(label.calls) == 1 + mine.BATCH, "one batch held enough"


def test_a_candidate_the_filters_do_not_take_does_not_count_toward_enough(conn):  # noqa: F811
    """Every session's one candidate is routine, and the dataset wants
    substantial ones: it labels the whole range looking for them."""
    sessions = [f"s{n}" for n in range(12)]
    ds = setup(conn, sessions, size=1)
    conn.execute('update datasets set filters = \'{"complexity": ["substantial"]}\'')
    label = one_each(conn, sessions, "routine")

    assert mine.mine_one(conn, ds, label, Models()) == "dataset o1 d1: ready"
    assert len(label.calls) == 1 + len(sessions)
    assert len(candidates(conn)) == len(sessions), "cut and kept all the same"
