"""Judging a run, and rating what it judged (docs/task-replay.md §6), against a real Postgres
(TUNELOOP_TEST_DATABASE_URL): when a run's cells have all ended, its comparisons are queued between the latest graded
sides on its dataset's tasks and the run is judging; each is claimed and judged in a sandbox (fakes here); once none
is left, the pools holding its tasks are rated, their routing evidence refreshed, and the run is done."""

import gzip
import json

import pytest

from test_replay_cell import URL, Blobs, Relay, conn  # noqa: F401  (conn: the schema fixture)
from tuneloop_mining.replay import cell as cell_mod
from tuneloop_mining.replay import db, judging, pairwise
from tuneloop_mining.sandbox.base import Exec, Recorded

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")
OPUS, SONNET, HAIKU = "bedrock/claude-opus-5-5", "bedrock/claude-sonnet-5-5", "bedrock/claude-haiku-5-5"
CC = "claude-code"
PATCH = "diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-x = 1\n+x = 2\n"


def seed(conn, blobs, tasks=("tr-1", "tr-2"), judges=("bedrock/judge-a", "bedrock/judge-b")):
    conn.execute(
        "insert into org_sandbox (org_id, provider, max_sandboxes, mining_model, mining_key, updated_by, judges) "
        "values ('o1', 'docker', 4, %s, '{\"sealed\": true}', 'u', %s)",
        (OPUS, list(judges)),
    )
    conn.execute(
        "insert into datasets (org_id, id, name, created_by, size, status) values ('o1', 'd1', 'd', 'u', 2, 'done')"
    )
    doc = {
        "sessionId": "c",
        "events": [
            {"kind": "user", "text": "fix it", "requestId": "q", "blocks": []},
            {"kind": "assistant", "blocks": [{"type": "text", "text": "Fixed."}]},
        ],
        "toolCalls": [],
    }
    kept = {
        "transcript": blobs.put(gzip.compress(json.dumps(doc).encode())),
        "verifier/agent.patch": blobs.put(PATCH.encode()),
    }
    for t in tasks:
        sandbox = {
            "snapshot": {"provider": "docker", "ref": "img-task", "key": "sk"},
            "input": "fix it",
            "task_type": "coding:implement",
            "cwd": "/Users/dev/app",
            "checkouts": [{"path": "/Users/dev/app", "repo": "acme/app", "base": "abc"}],
        }
        host = {
            "reference": {"kind": "code", "data": {"patch_blob": kept["verifier/agent.patch"]}},
            "captured_calls": [],
        }
        conn.execute(
            "insert into tr_tasks (org_id, id, task_key, draft_version, spec_hash, session_id, task_type, labels, "
            "repo, spec_version, sandbox, host, frozen_by) values ('o1', %s, %s, 1, 'h', 's', 'coding:implement', "
            "'{\"complexity\": \"routine\"}', 'acme/app', 1, %s, %s, 'freeze v2')",
            (t, t, json.dumps(sandbox), json.dumps(host)),
        )
        conn.execute("insert into dataset_tasks (org_id, dataset_id, task_id) values ('o1', 'd1', %s)", (t,))
    return kept


def run_with(conn, run_id, models, tasks, kept, scores, status="running"):
    """A run whose cells have ended, graded as `scores` says: {(task, model): score | None (ungraded) | 'error'}."""
    settings = {"effort": None, "parallel": 4, "grader": OPUS, "simulator": OPUS, "environment": OPUS}
    conn.execute(
        "insert into replay_runs (org_id, id, dataset_id, label, harness, models, settings, cells, created_by, "
        "status) values ('o1', %s, 'd1', 'l', %s, %s, %s, %s, 'u', %s)",
        (run_id, CC, list(models), json.dumps(settings), len(models) * len(tasks), status),
    )
    for t in tasks:
        for m in models:
            s = scores.get((t, m), 0.8)
            conn.execute(
                "insert into replay_cells (org_id, id, run_id, task_id, model, harness, status, score, "
                "agent_cost_usd, detail, blobs, started_at, finished_at) values ('o1', %s, %s, %s, %s, %s, %s, %s, "
                "%s, %s, %s, now(), now())",
                (
                    f"{run_id}-{t}-{m.split('-')[-3]}",
                    run_id,
                    t,
                    m,
                    CC,
                    "error" if s == "error" else "ok",
                    None if s == "error" else s,
                    1.0 if "opus" in m else 0.2,
                    json.dumps({"runs": [{"message": "fix it", "reply": "Fixed."}]}),
                    json.dumps(kept),
                ),
            )


def comparisons(conn):
    return conn.execute(
        "select task_id, side_a, side_b, judge_model, status, run_id from replay_comparisons "
        "order by task_id, side_a, side_b"
    ).fetchall()


def test_when_a_runs_cells_end_its_pairs_are_queued_and_it_is_judging(conn):  # noqa: F811
    blobs = Blobs()
    kept = seed(conn, blobs)
    run_with(conn, "run_1", [OPUS, SONNET, HAIKU], ["tr-1", "tr-2"], kept, {("tr-2", HAIKU): None})
    assert judging.close(conn) == {"judging": [("o1", "run_1")], "done": [], "rated": []}
    assert conn.execute("select status from replay_runs").fetchone() == ("judging",)
    got = comparisons(conn)
    pairs = {(t, frozenset((a, b))) for t, a, b, *_ in got}
    s = lambda m: pairwise.side_key(m, CC)  # noqa: E731
    assert pairs == {
        ("tr-1", frozenset((s(OPUS), s(SONNET)))),
        ("tr-1", frozenset((s(OPUS), s(HAIKU)))),
        ("tr-1", frozenset((s(SONNET), s(HAIKU)))),
        ("tr-2", frozenset((s(OPUS), s(SONNET)))),
    }, "an ungraded cell is no side"
    for t, a, b, judge, status, run in got:
        assert (a, b) == pairwise.assign(t, a, b), "A and B as drawn"
        assert judge == pairwise.judge_of(t, a, b, ["bedrock/judge-a", "bedrock/judge-b"]), "the judge from the panel"
        assert (status, run) == ("queued", "run_1")


def test_a_pair_judged_before_is_not_queued_again_and_a_cell_a_later_run_redid_replaces_its_side(conn):  # noqa: F811
    blobs = Blobs()
    kept = seed(conn, blobs, tasks=("tr-1",))
    run_with(conn, "run_1", [OPUS, SONNET], ["tr-1"], kept, {}, status="done")
    judging.queue(conn, db.run_of(conn, "o1", "run_1"))
    conn.execute("update replay_comparisons set status = 'ok', preference = 'tie'")
    run_with(conn, "run_2", [HAIKU], ["tr-1"], kept, {})
    judging.close(conn)
    s = lambda m: pairwise.side_key(m, CC)  # noqa: E731
    new = [(frozenset((a, b)), run) for _, a, b, _, status, run in comparisons(conn) if status == "queued"]
    by_members = lambda pair: (sorted(pair[0]), pair[1])  # noqa: E731  (a frozenset's str follows the hash seed)
    assert sorted(new, key=by_members) == sorted(
        [(frozenset((s(OPUS), s(HAIKU))), "run_2"), (frozenset((s(SONNET), s(HAIKU))), "run_2")], key=by_members
    )
    run_with(conn, "run_3", [SONNET], ["tr-1"], kept, {})  # sonnet again: its newer cell is the side now
    conn.execute("update replay_comparisons set status = 'ok', preference = 'tie' where status = 'queued'")
    judging.close(conn)
    redone = [c for c in comparisons(conn) if c[5] == "run_3"]
    assert len(redone) == 2 and all(s(SONNET) in (c[1], c[2]) for c in redone)


def test_with_no_comparison_left_the_pools_are_rated_and_the_run_is_done(conn):  # noqa: F811
    blobs = Blobs()
    tasks = tuple(f"tr-{i}" for i in range(10))
    kept = seed(conn, blobs, tasks=tasks)
    run_with(conn, "run_1", [OPUS, HAIKU], list(tasks), kept, {(t, HAIKU): 0.6 for t in tasks[:3]})
    judging.close(conn, boot=20)
    conn.execute(
        "update replay_comparisons set status = 'ok', preference = case when side_a like '%%opus%%' "
        "then 'A_slightly' else 'B_slightly' end"
    )
    assert judging.close(conn, boot=20) == {"judging": [], "done": [("o1", "run_1")], "rated": []}
    assert conn.execute("select status from replay_runs").fetchone() == ("done",)
    rows = conn.execute(
        "select pool, metric, scope, ratings from replay_ratings order by pool, metric, scope"
    ).fetchall()
    assert {(p, m) for p, m, _, _ in rows} >= {
        ("dataset:d1", "combined"),
        ("dataset:d1", "pairwise"),
        ("dataset:d1", "per-cell"),
        ("all", "combined"),
    }
    combined = next(r for p, m, sc, r in rows if (p, m, sc) == ("dataset:d1", "combined", "overall"))
    assert combined[pairwise.side_key(OPUS, CC)]["elo"] > combined[pairwise.side_key(HAIKU, CC)]["elo"]
    assert combined[pairwise.side_key(HAIKU, CC)]["score"] == pytest.approx(0.74)
    routes = conn.execute(
        "select pool, slice, baseline, candidate, tasks, cost from replay_routing "
        "where pool = 'dataset:d1' and slice = '{}'"
    ).fetchall()
    assert [(r[2], r[3], r[4]) for r in routes] == [(pairwise.side_key(OPUS, CC), pairwise.side_key(HAIKU, CC), 10)]
    assert routes[0][5]["savings"] == 0.8


def test_a_run_cancelled_while_judging_is_rated_with_what_it_judged_once_its_running_comparisons_end(conn):  # noqa: F811
    blobs = Blobs()
    tasks = tuple(f"tr-{i}" for i in range(4))
    kept = seed(conn, blobs, tasks=tasks)
    run_with(conn, "run_1", [OPUS, HAIKU], list(tasks), kept, {})
    judging.close(conn, boot=20)
    ids = [r[0] for r in conn.execute("select id from replay_comparisons order by task_id").fetchall()]
    conn.execute(
        "update replay_comparisons set status = 'ok', preference = 'A_slightly' where id = any(%s)", (ids[:2],)
    )
    conn.execute(
        "update replay_comparisons set status = 'running', claimed_at = now(), attempts = 1 where id = %s", (ids[2],)
    )
    # the control plane's cancel: the run, and its comparisons not yet started
    conn.execute("update replay_runs set status = 'cancelled', finished_at = now()")
    conn.execute("update replay_comparisons set status = 'cancelled', finished_at = now() where status = 'queued'")

    assert judging.close(conn, boot=20)["rated"] == [], "a judgment still coming is waited for"
    conn.execute("update replay_comparisons set status = 'ok', preference = 'B_slightly' where id = %s", (ids[2],))
    assert judging.close(conn, boot=20)["rated"] == [("o1", "run_1")]
    assert conn.execute("select count(*) from replay_ratings where pool = 'dataset:d1'").fetchone()[0] > 0
    assert judging.close(conn, boot=20)["rated"] == [], "and rated once"
    assert conn.execute("select status from replay_runs").fetchone() == ("cancelled",)


def captured(conn, rid: str, part: str, cost: float) -> None:
    """One call in the gateway's capture, tagged `part` and priced at `cost`."""
    conn.execute(
        "insert into requests (id, org_id, turn_kind, received_at, key_prefix, provider_id, upstream, "
        "model_upstream, path, stream, status, duration_ms, usage_source, request_bytes, response_bytes, "
        "cost_usd, record) values (%s, 'o1', 'user', now(), 'k', 'p', 'u', 'm', '/v1/messages', true, 200, 1, "
        "'gateway', 1, 1, %s, %s)",
        (rid, cost, json.dumps({"request_headers": {"x-tuneloop-replay-cell": part}})),
    )


def test_once_a_run_is_done_its_costs_are_read_again_from_what_capture_holds(conn):  # noqa: F811
    """A cell reads its costs as it finishes, and a comparison as it does, while capture can still be writing their
    last calls (AL-263). Once the run is done, each is costed again from capture, before its pools are rated."""
    blobs = Blobs()
    kept = seed(conn, blobs, tasks=("tr-1",), judges=("bedrock/judge-a",))
    run_with(conn, "run_1", [OPUS, HAIKU], ["tr-1"], kept, {})
    judging.close(conn, boot=20)
    opus, haiku = (f"run_1-tr-1-{m.split('-')[-3]}" for m in (OPUS, HAIKU))
    (cmp,) = [r[0] for r in conn.execute("select id from replay_comparisons").fetchall()]
    conn.execute("update replay_comparisons set status = 'ok', preference = 'A_slightly', cost_usd = 0.1")
    for rid, part, cost in [
        ("q1", f"{opus}/agent-1", 0.5),
        ("q2", f"{opus}/agent-2", 0.25),
        ("q3", f"{opus}/grader", 0.125),  # written after the cell finished
        ("q4", f"{opus}/simulator", 0.0625),
        ("q5", f"{opus}/environment", 0.0625),
        ("q6", f"{cmp}/judge", 0.375),
    ]:
        captured(conn, rid, part, cost)
    assert judging.close(conn, boot=20)["done"] == [("o1", "run_1")]
    costs = conn.execute(
        "select id, agent_cost_usd, grade_cost_usd, replay_cost_usd from replay_cells order by id"
    ).fetchall()
    assert [(i, *(None if c is None else float(c) for c in cs)) for i, *cs in costs] == [
        (haiku, 0.2, None, None),  # capture holds none of its calls: what it wrote stands
        (opus, 0.75, 0.125, 0.125),
    ]
    assert float(conn.execute("select cost_usd from replay_comparisons").fetchone()[0]) == 0.375


def test_a_cancelled_runs_comparison_whose_worker_stopped_answering_ends_and_does_not_hold_its_rating(conn):  # noqa: F811
    blobs = Blobs()
    kept = seed(conn, blobs, tasks=("tr-1",))
    run_with(conn, "run_1", [OPUS, HAIKU], ["tr-1"], kept, {})
    judging.close(conn, boot=20)
    conn.execute(
        "update replay_comparisons set status = 'running', attempts = 1, "
        "claimed_at = now() - make_interval(secs => %s)",
        (db.JUDGE_LEASE_S + 60,),
    )
    conn.execute("update replay_runs set status = 'cancelled', finished_at = now()")
    judging.close(conn, boot=20)
    assert conn.execute("select status from replay_comparisons").fetchone() == ("cancelled",), (
        "nothing claims a cancelled run's comparison again"
    )


class JudgeSandbox(Recorded):
    """The judge's sandbox: its Claude Code run answers with a judgment, and its calls go through the relay."""

    def __init__(self, test, **kw):
        super().__init__(**kw)
        self.test = test

    def exec(self, command, *, timeout, env=None):
        if "claude -p" in command:
            self.commands.append(command)
            self.envs.append(env)
            self.test.parts.append(self.test.relay.tag())
            answer = {
                "criteria": {c: {"evidence": "e", "preference": "A"} for c, _ in pairwise.CRITERIA["implement"]},
                "overall": {"evidence": "e", "preference": "A_clearly"},
                "analysis": "A fixed it at its cause.",
            }
            return Exec(
                0, json.dumps({"type": "result", "subtype": "success", "num_turns": 9, "structured_output": answer}), ""
            )
        return super().exec(command, timeout=timeout, env=env)


class Judge:
    def __init__(self):
        self.parts, self.relay, self.started = [], None, []

    def context(self, conn, blobs):
        test = self

        class Provider:
            name = "docker"

            def start(self, image, *, network=False, limits=None, labels=None):
                sb = Recorded(answers=[("claude --version", Exec(0, "2.1.318", ""))]) if network else JudgeSandbox(test)
                test.started.append((image, network, labels, sb))
                return sb

        def open_relay(sb, url, key, tag, environment):
            test.relay = Relay(test, tag, environment, key)
            return test.relay

        listed = {m: {"id": m} for m in (OPUS, "bedrock/judge-a", "bedrock/judge-b")}
        return cell_mod.Context(
            conn=conn,
            blobs=blobs,
            gateway_url="http://gateway",
            provider_of=lambda s: Provider(),
            mining_key_of=lambda s: "tl_sk_mining",
            document_of=lambda o, s: None,
            open_relay=open_relay,
            listing_of=lambda u, k: listed,
            sleep=lambda s: None,
        )


def test_a_comparison_is_judged_by_claude_code_in_a_sandbox_and_written_with_its_cost(conn):  # noqa: F811
    blobs = Blobs()
    kept = seed(conn, blobs, tasks=("tr-1",))
    run_with(conn, "run_1", [OPUS, SONNET], ["tr-1"], kept, {})
    judging.close(conn)
    claimed = db.claim_comparison(conn)
    assert claimed is not None
    j = Judge()
    conn.execute(
        "insert into requests (id, org_id, turn_kind, received_at, key_prefix, provider_id, upstream, "
        "model_upstream, path, stream, status, duration_ms, usage_source, request_bytes, response_bytes, "
        "cost_usd, record) values ('qj', 'o1', 'user', now(), 'k', 'p', 'u', 'm', '/v1/messages', true, 200, 1, "
        "'gateway', 1, 1, 0.4, %s)",
        (json.dumps({"request_headers": {"x-tuneloop-replay-cell": f"{claimed.id}/judge"}}),),
    )
    line = judging.judge_one(j.context(conn, blobs), claimed)
    assert "ok" in line, line
    image, network, labels, sb = j.started[-1]
    assert (network, labels["tuneloop.dev/kind"]) == (False, "replay-judge")
    assert j.parts == [f"{claimed.id}/judge"]
    command, env = next((c, e) for c, e in zip(sb.commands, sb.envs) if "claude -p" in c)
    assert f"--model {claimed.judge_model} " in command and "cd /judge" in command
    assert env["CLAUDE_CONFIG_DIR"] == "/judge/.claude"
    assert b"Comparing two replays" in sb.files["/judge/JUDGE.md"]
    assert "/judge/a/conversation.txt" in sb.files and "/tmp/a.patch" in sb.files
    row = conn.execute(
        "select status, preference, criteria, analysis, cost_usd, turns, blobs from replay_comparisons where id = %s",
        (claimed.id,),
    ).fetchone()
    assert row[:2] == ("ok", "A_clearly")
    assert row[2]["correctness"] == {"preference": "A", "evidence": "e"}
    assert (row[3], float(row[4]), row[5]) == ("A fixed it at its cause.", 0.4, 9)
    assert set(row[6]) == {"session", "judge"}
    assert j.relay.closed


def test_a_judge_the_gateway_does_not_serve_is_an_error_and_ends_the_comparison(conn):  # noqa: F811
    blobs = Blobs()
    kept = seed(conn, blobs, tasks=("tr-1",), judges=("bedrock/nobody",))
    run_with(conn, "run_1", [OPUS, SONNET], ["tr-1"], kept, {})
    judging.close(conn)
    line = judging.judge_one(Judge().context(conn, blobs), db.claim_comparison(conn))
    assert "error" in line
    assert conn.execute("select status, error from replay_comparisons").fetchone()[0] == "error"
    assert "bedrock/nobody" in conn.execute("select error from replay_comparisons").fetchone()[0]
