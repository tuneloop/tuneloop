"""A study's comparisons (docs/internal/session-grading.md, "The pairwise judge"), against a real Postgres: once its runs
have all ended, every two configs' graded runs of each session are queued and it is judging; each is judged in a
sandbox from the session's harness layer (fakes here), with a worktree per place each side changed; once none is
left, the study is rated as one pool, its baseline at 1000, and it is done."""

import gzip
import json

import psycopg
import pytest

from test_replay_cell import URL, Blobs, Relay, conn  # noqa: F401  (conn: the schema fixture)
from tuneloop_mining.replay import attachments, pairwise
from tuneloop_mining.replay import cell as cell_mod
from tuneloop_mining.sandbox.base import Built, Exec, Recorded, SandboxError
from tuneloop_mining.study import db, judge, judging, prep

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")
JUDGES = ["bedrock/judge-a", "bedrock/judge-b"]
HOME = "/Users/dev/app"
PATCH = "diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-x = 1\n+x = 2\n"
OTHER = "diff --git a/b.py b/b.py\n--- a/b.py\n+++ b/b.py\n@@ -1 +1 @@\n-y = 1\n+y = 2\n"
DECISIONS = [{"id": "D1", "turn": 1, "decided": "x is 2", "made": "unprompted"}]


def captured(conn, rid: str, part: str, cost: float) -> None:
    """One call in the gateway's capture, tagged `part` and priced at `cost`."""
    conn.execute(
        "insert into requests (id, org_id, turn_kind, received_at, key_prefix, provider_id, upstream, "
        "model_upstream, path, stream, status, duration_ms, usage_source, request_bytes, response_bytes, "
        "cost_usd, record) values (%s, 'o1', 'user', now(), 'k', 'p', 'u', 'm', '/v1/messages', true, 200, 1, "
        "'gateway', 1, 1, %s, %s)",
        (rid, cost, json.dumps({"request_headers": {"x-tuneloop-replay-cell": part}})),
    )


def seed(conn, blobs, configs=("std_1-b", "std_1-c", "std_1-d"), sessions=("s1", "s2"), rubrics=None):
    """A study done running: its configs' runs of each session, graded unless `ungraded` names them. `rubrics`:
    the study's own grading and judging, in its settings."""
    conn.execute(
        "insert into org_sandbox (org_id, provider, max_sandboxes, mining_model, mining_key, updated_by, judges) "
        "values ('o1', 'docker', 4, 'bedrock/claude-opus-5-5', '{\"sealed\": true}', 'u', %s)",
        (JUDGES,),
    )
    conn.execute("insert into organizations (id, name, slug) values ('o1', 'o1', 'o1')")
    conn.execute(
        "insert into api_keys (id, org_id, user_id, name, prefix, hash) values ('k1', 'o1', 'u', 'm', 'p', 'h')"
    )
    conn.execute("insert into routing_drafts (org_id, id, key_id, routing) values ('o1', 'base1', 'k1', '{}')")
    conn.execute(
        "insert into studies (org_id, id, label, rule, base_draft_id, sessions_wanted, settings, created_by, status) "
        "values ('o1', 'std_1', 'l', '{}', 'base1', 2, %s, 'u', 'running')",
        (json.dumps({"parallel": 4} | ({"rubrics": rubrics} if rubrics is not None else {})),),
    )
    for n, c in enumerate(configs):
        conn.execute(
            "insert into study_configs (org_id, study_id, id, role, model, label, position) "
            "values ('o1', 'std_1', %s, %s, %s, %s, %s)",
            (c, "baseline" if n == 0 else "candidate", f"bedrock/m{n}", c, n),
        )
    doc = {
        "sessionId": "cand",
        "events": [
            {"kind": "user", "text": "set x", "requestId": "q", "blocks": []},
            {"kind": "assistant", "blocks": [{"type": "text", "text": "Done."}]},
        ],
        "toolCalls": [],
    }
    places = [
        {"checkout": HOME, "branch": "main", "from": "start", "base": "a1", "rebuild": "r1", "files": ["a.py"],
         "file": "patch-0.patch"},
        {"checkout": f"{HOME}/.claude/worktrees/w", "branch": "w", "from": "made", "base": "b2", "files": ["b.py"],
         "file": "patch-1.patch"},
    ]  # fmt: skip
    kept = {
        "transcript": blobs.put(gzip.compress(json.dumps(doc).encode())),
        "verifier/patches/patch-0.patch": blobs.put(PATCH.encode()),
        "verifier/patches/patch-1.patch": blobs.put(OTHER.encode()),
        "verifier/agent.patch": blobs.put(PATCH.encode()),
        "verifier/bases.bundle": blobs.put(b"the bases the candidate made"),
    }
    session_doc = {"events": [{"kind": "user", "requestId": "r1", "text": "set x"}], "toolCalls": []}
    for s in sessions:
        conn.execute(
            "insert into sessions (org_id, session_id, source, first_request_at, last_request_at) "
            "values ('o1', %s, 'claude-code', now(), now())",
            (s,),
        )
        conn.execute(
            "insert into study_sessions (org_id, study_id, session_id, kept, labelled_at) "
            "values ('o1', 'std_1', %s, true, now())",
            (s,),
        )
        sandbox = {
            "snapshot": {"provider": "docker", "ref": f"img-{s}", "key": f"sk-{s}"},
            "input": "set x",
            "cwd": HOME,
            "checkouts": [{"path": HOME, "repo": "acme/app", "base": "abc"}],
        }
        host = {
            "session": {"blob": blobs.put(json.dumps(session_doc).encode())},
            "source": {"first_request_id": "r1"},
            "replay": [],
            "captured_calls": [],
        }
        # s1's calls changed a.py; s2's changed nothing
        reference = {
            "patches": [{"checkout": HOME, "branch": "main", "from": "start", "base": "a1", "files": ["a.py"],
                         "patch_blob": blobs.put(PATCH.encode()), "evidence": None, "files_without_evidence": []}]
            if s == "s1" else [],
            "empty": None if s == "s1" else "its calls changed nothing",
            "flags": [],
            "summary": {},
        }  # fmt: skip
        conn.execute(
            "insert into session_prep (org_id, session_id, version, status, snapshot_key, sandbox, host, attempts, "
            "reference, decisions) values ('o1', %s, %s, 'ok', %s, %s, %s, 1, %s, %s)",
            (s, prep.VERSION, f"sk-{s}", json.dumps(sandbox), json.dumps(host), json.dumps(reference),
             json.dumps(DECISIONS)),
        )  # fmt: skip
        for n, c in enumerate(configs):
            conn.execute(
                "insert into study_runs (org_id, id, study_id, session_id, config_id, harness, status, score, "
                "agent_cost_usd, seconds, detail, blobs, finished_at) values ('o1', %s, 'std_1', %s, %s, "
                "'claude-code', 'ok', %s, 1.5, 90, %s, %s, now())",
                (
                    f"srun_{s}_{c[-1]}",
                    s,
                    c,
                    0.9 - 0.2 * n,
                    json.dumps({"runs": [{"message": "set x", "reply": "Done."}], "verifier": {"patches": places}}),
                    json.dumps(kept),
                ),
            )
    return places


def comparisons(conn):
    return conn.execute(
        "select session_id, side_a, side_b, run_a, run_b, judge_model, rubric, status from study_comparisons "
        "order by session_id, side_a, side_b"
    ).fetchall()


def test_when_a_studys_runs_end_every_two_configs_graded_runs_of_each_session_are_queued(conn):  # noqa: F811
    seed(conn, Blobs())
    conn.execute("update study_runs set score = null where id = 'srun_s2_d'")  # ungraded: no side
    assert judging.close(conn) == {"judging": [("o1", "std_1")], "done": []}
    assert conn.execute("select status from studies").fetchone() == ("judging",)
    got = comparisons(conn)
    assert {(s, frozenset((a, b))) for s, a, b, *_ in got} == {
        ("s1", frozenset(("std_1-b", "std_1-c"))),
        ("s1", frozenset(("std_1-b", "std_1-d"))),
        ("s1", frozenset(("std_1-c", "std_1-d"))),
        ("s2", frozenset(("std_1-b", "std_1-c"))),
    }, "the baseline is one more config; an ungraded run is no side"
    for s, a, b, run_a, run_b, who, rubric, status in got:
        task = prep.task_id(s)
        assert (a, b) == pairwise.assign(task, a, b), "A and B as drawn"
        assert who == pairwise.judge_of(task, a, b, JUDGES), "the judge from the panel"
        assert (run_a, run_b) == (f"srun_{s}_{a[-1]}", f"srun_{s}_{b[-1]}")
        assert rubric == ("session" if s == "s1" else "session_answer"), "a session whose calls changed nothing"
        assert status == "queued"
    assert judging.close(conn) == {"judging": [], "done": []}, "queued once"


def test_with_no_comparison_left_the_study_is_rated_as_one_pool_on_its_baseline_and_done(conn):  # noqa: F811
    seed(conn, Blobs())
    judging.close(conn)
    conn.execute("update study_comparisons set status = 'ok', preference = 'A_clearly'")
    assert judging.close(conn, boot=50) == {"judging": [], "done": [("o1", "std_1")]}
    assert conn.execute("select status, rated_at is not null from studies").fetchone() == ("done", True)
    rows = conn.execute("select pool, metric, scope, ratings, method from replay_ratings order by metric").fetchall()
    assert [(p, m, s) for p, m, s, *_ in rows] == [
        ("study:std_1", "combined", "overall"),
        ("study:std_1", "pairwise", "overall"),
        ("study:std_1", "per-cell", "overall"),
    ], "one pool per study, overall only"
    combined = rows[0][3]
    assert set(combined) == {"std_1-b", "std_1-c", "std_1-d"}
    assert combined["std_1-b"]["elo"] == 1000 and rows[0][4]["anchor"] == "std_1-b", "the baseline at 1000"
    assert combined["std_1-b"]["score"] == pytest.approx(0.9), "its runs' mean grade"


def test_another_worker_never_sees_a_study_judging_before_its_comparisons_are_queued(conn, monkeypatch):  # noqa: F811
    """Each of the replay loop's threads closes studies after every claim. One that looked while another was
    queuing saw a judging study with nothing queued, and marked it done unjudged."""
    seed(conn, Blobs())
    schema = conn.execute("select current_schema()").fetchone()[0]
    seen = []
    queue = judging.queue

    def racing(c, st):
        with psycopg.connect(URL, autocommit=True, options=f"-c search_path={schema}") as other:
            seen.extend(db.finish_judging(other))  # another thread's pass, mid-queue
        return queue(c, st)

    monkeypatch.setattr(judging, "queue", racing)
    assert judging.close(conn)["judging"] == [("o1", "std_1")]
    assert seen == [], "it saw the study still running"
    assert conn.execute("select status from studies").fetchone() == ("judging",)
    assert len(comparisons(conn)) == 6, "every two of its three configs, on each of its two sessions"


def test_a_study_whose_rating_fails_stays_judging_to_be_rated_again(conn, monkeypatch):  # noqa: F811
    seed(conn, Blobs())
    judging.close(conn)
    conn.execute("update study_comparisons set status = 'ok', preference = 'tie'")

    def broken(*a, **kw):
        raise RuntimeError("the worker died mid-rating")

    with monkeypatch.context() as m:
        m.setattr(judging.pairwise, "rated", broken)
        with pytest.raises(RuntimeError):
            judging.close(conn, boot=50)
    assert conn.execute("select status, rated_at from studies").fetchone() == ("judging", None), (
        "not done without its ratings"
    )
    assert judging.close(conn, boot=50)["done"] == [("o1", "std_1")]
    assert conn.execute("select count(*) from replay_ratings").fetchone()[0] == 3


def test_a_study_with_nothing_to_compare_is_rated_and_done_at_once(conn):  # noqa: F811
    seed(conn, Blobs(), configs=("std_1-b", "std_1-c"), sessions=("s1",))
    conn.execute("update study_runs set status = 'error', score = null where config_id = 'std_1-c'")
    assert judging.close(conn) == {"judging": [("o1", "std_1")], "done": [("o1", "std_1")]}
    assert conn.execute("select status from studies").fetchone() == ("done",)


def test_once_a_study_is_done_its_runs_and_comparisons_are_costed_again_from_what_capture_holds(conn):  # noqa: F811
    """As a replay run's are (AL-263): each wrote its cost as it finished, while capture could still be writing."""
    seed(conn, Blobs(), configs=("std_1-b", "std_1-c"), sessions=("s1",))
    judging.close(conn)
    first, *others = [r[0] for r in conn.execute("select id from study_comparisons order by id").fetchall()]
    conn.execute("update study_comparisons set status = 'ok', preference = 'A_clearly', cost_usd = 0.1")
    for rid, part, cost in [
        ("q1", "srun_s1_b/agent-1", 0.5),
        ("q2", "srun_s1_b/grader", 0.25),
        ("q3", "srun_s1_b/simulator", 0.125),
        ("q4", f"{first}/judge", 0.375),
    ]:
        captured(conn, rid, part, cost)
    assert judging.close(conn, boot=50)["done"] == [("o1", "std_1")]
    costs = conn.execute("select id, agent_cost_usd, grade_cost_usd, replay_cost_usd from study_runs order by id")
    assert [(i, *(None if c is None else float(c) for c in cs)) for i, *cs in costs.fetchall()] == [
        ("srun_s1_b", 0.5, 0.25, 0.125),
        ("srun_s1_c", 1.5, None, None),  # capture holds none of its calls: what it wrote stands
    ]
    judged = dict(conn.execute("select id, cost_usd from study_comparisons").fetchall())
    assert {i: float(c) for i, c in judged.items()} == {first: 0.375, **{i: 0.1 for i in others}}


def test_a_run_a_study_reuses_is_judged_against_its_own_candidate_and_rated_in_its_own_pool(conn):  # noqa: F811
    """AL-245: std_2 reads std_1's baseline run of s1 and runs a candidate of its own. The reused run is std_2's
    baseline: judged against that candidate under std_2's configs, and rated in std_2's pool on its own grade."""
    seed(conn, Blobs(), configs=("std_1-b", "std_1-c"), sessions=("s1",))
    judging.close(conn)
    conn.execute("update study_comparisons set status = 'ok', preference = 'A_clearly'")
    assert judging.close(conn, boot=50)["done"] == [("o1", "std_1")]
    conn.execute(
        "insert into studies (org_id, id, label, rule, baseline_model, sessions_wanted, settings, created_by, status) "
        "values ('o1', 'std_2', 'l', '{}', 'bedrock/m0', 1, '{\"parallel\": 4}', 'u', 'running')"
    )
    for n, (c, model) in enumerate((("std_2-b", "bedrock/m0"), ("std_2-x", "bedrock/m9"))):
        conn.execute(
            "insert into study_configs (org_id, study_id, id, role, model, label, position) "
            "values ('o1', 'std_2', %s, %s, %s, %s, %s)",
            (c, "baseline" if n == 0 else "candidate", model, c, n),
        )
    conn.execute(
        "insert into study_sessions (org_id, study_id, session_id, kept, labelled_at) "
        "values ('o1', 'std_2', 's1', true, now())"
    )
    conn.execute(
        "insert into study_runs (org_id, id, study_id, session_id, config_id, harness, status, reuses, finished_at) "
        "values ('o1', 'srun_2_b', 'std_2', 's1', 'std_2-b', 'claude-code', 'reused', 'srun_s1_b', now())"
    )
    conn.execute(
        "insert into study_runs (org_id, id, study_id, session_id, config_id, harness, status, score, finished_at) "
        "values ('o1', 'srun_s1_x', 'std_2', 's1', 'std_2-x', 'claude-code', 'ok', 0.5, now())"
    )

    assert judging.close(conn) == {"judging": [("o1", "std_2")], "done": []}
    got = [r for r in comparisons(conn) if "std_2-x" in r[1:3]]
    assert [(frozenset(r[1:3]), frozenset(r[3:5])) for r in got] == [
        (frozenset(("std_2-b", "std_2-x")), frozenset(("srun_s1_b", "srun_s1_x")))
    ], "std_1's run, as std_2's baseline"
    conn.execute("update study_comparisons set status = 'ok', preference = 'A_clearly' where status = 'queued'")
    assert judging.close(conn, boot=50)["done"] == [("o1", "std_2")]
    combined, method = conn.execute(
        "select ratings, method from replay_ratings where pool = 'study:std_2' and metric = 'combined'"
    ).fetchone()
    assert set(combined) == {"std_2-b", "std_2-x"} and method["anchor"] == "std_2-b"
    assert combined["std_2-b"]["score"] == pytest.approx(0.9), "the reused run's own grade"


class SessionJudge:
    """The judge's fakes: a sandbox whose Claude Code answers with the session pair rubric's criteria, its calls
    through the relay."""

    def __init__(self):
        self.parts, self.relay, self.started, self.mounts = [], None, [], []

    def context(self, conn, blobs):
        test = self

        class Provider:
            name = "docker"

            def pull(self, ref, *, timeout=3600):
                raise SandboxError(f"{ref}: manifest unknown")  # not published: the harness image is built

            def build(self, dockerfile, *, args, labels=None, context=None, contexts=None, cache=True, timeout=3600):
                return Built("sha256:harness-1", "")

            def start(self, image, *, network=False, limits=None, labels=None, mounts=None):
                sb = Recorded() if network else SessionSandbox(test)
                test.mounts.append(mounts)
                test.started.append((image, network, labels, sb))
                return sb

        def open_relay(sb, url, key, tag, environment):
            test.relay = Relay(test, tag, environment, key)
            return test.relay

        return cell_mod.Context(
            conn=conn,
            blobs=blobs,
            gateway_url="http://gateway",
            provider_of=lambda s: Provider(),
            mining_key_of=lambda s: "tl_sk_mining",
            document_of=lambda o, s: None,
            open_relay=open_relay,
            listing_of=lambda u, k: {m: {"id": m} for m in JUDGES},
            sleep=lambda s: None,
        )


class SessionSandbox(Recorded):
    def __init__(self, test, **kw):
        super().__init__(**kw)
        self.test = test

    def exec(self, command, *, timeout, env=None):
        if "claude -p" in command:
            self.commands.append(command)
            self.envs.append(env)
            self.test.parts.append(self.test.relay.tag())
            answer = {
                "criteria": {c: {"evidence": "e", "preference": "B"} for c, _ in judge.CRITERIA["session"]},
                "overall": {"evidence": "e", "preference": "B_slightly"},
                "analysis": "B kept to the decisions.",
            }
            final = {"type": "result", "subtype": "success", "num_turns": 7, "structured_output": answer}
            return Exec(0, json.dumps(final), "")
        if "git apply --whitespace=nowarn /tmp/b-1.patch" in command:
            self.commands.append(command)
            return Exec(1, "", "error: patch failed: b.py:1")
        return super().exec(command, timeout=timeout, env=env)


def test_a_comparison_is_judged_in_the_sessions_snapshot_with_a_worktree_per_place_per_side(conn):  # noqa: F811
    blobs = Blobs()
    seed(conn, blobs, configs=("std_1-b", "std_1-c"), sessions=("s1",))
    judging.close(conn)
    cmp = db.claim_comparison(conn)
    assert cmp is not None
    conn.execute(
        "insert into requests (id, org_id, turn_kind, received_at, key_prefix, provider_id, upstream, "
        "model_upstream, path, stream, status, duration_ms, usage_source, request_bytes, response_bytes, "
        "cost_usd, record) values ('qj', 'o1', 'user', now(), 'k', 'p', 'u', 'm', '/v1/messages', true, 200, 1, "
        "'gateway', 1, 1, 0.4, %s)",
        (json.dumps({"request_headers": {"x-tuneloop-replay-cell": f"{cmp.id}/judge"}}),),
    )
    j = SessionJudge()
    line = judging.judge_one(j.context(conn, blobs), cmp)
    assert "ok" in line, line
    image, network, labels, sb = j.started[-1]
    assert (image, network, labels["tuneloop.dev/kind"]) == (f"img-{cmp.session_id}", False, "study-judge"), (
        "the session's own snapshot, the one its runs started from, with no network"
    )
    assert j.mounts[-1] == {"/opt/tuneloop": "sha256:harness-1"}, "and the harness image its runs had"
    assert j.parts == [f"{cmp.id}/judge"]
    worktrees = [c for c in sb.commands if "worktree add" in c]
    assert worktrees == [
        f"mkdir -p /judge/{k} && git -C {HOME} worktree add --detach /judge/{k}/place-{i} {base}"
        for k in ("a", "b")
        for i, base in ((0, "r1"), (1, "b2"))
    ], "a worktree per place per side: at the commit its patch applies on (`rebuild`), else where it was made"
    assert sb.files["/tmp/a-bases.bundle"] == b"the bases the candidate made"
    fetched = next(i for i, c in enumerate(sb.commands) if "fetch -q /tmp/a-bases.bundle" in c)
    assert fetched < sb.commands.index(worktrees[0]), "a base the candidate made is there before its worktree"
    assert sb.files["/tmp/a-1.patch"].decode() == OTHER
    md = sb.files["/judge/JUDGE.md"].decode()
    assert "whole coding session" in md and "/judge/a/place-1" in md and "D1" not in md
    assert sb.files["/judge/reference/patch-0.patch"].decode() == PATCH
    assert json.loads(sb.files["/judge/decisions.json"]) == DECISIONS
    assert sb.files["/judge/session.txt"].decode().startswith("[turn 1] USER: set x")
    assert "/judge/a/conversation.txt" in sb.files and "/judge/b/simulator.txt" in sb.files
    row = conn.execute(
        "select status, preference, criteria, analysis, cost_usd, turns, rubric, blobs, detail from study_comparisons"
    ).fetchone()
    status, preference, criteria, analysis, cost, turns, rubric, kept, detail = row
    assert (status, preference, analysis, float(cost), turns, rubric) == (
        "ok",
        "B_slightly",
        "B kept to the decisions.",
        0.4,
        7,
        "session",
    )
    assert criteria["outcome"] == {"preference": "B", "evidence": "e"}
    assert set(kept) == {"session", "judge"}
    assert detail["budget_usd"] == 8.0
    assert "part of its patches did not apply" in detail["patch_notes"]["b"]


def test_the_default_judges_prompt_hashes_as_before_so_earlier_comparisons_are_still_read():
    assert judge.version("session", judge.defaults()) == "s7835b0e0274"
    assert judge.version("session_answer", judge.defaults()) == "s004de31da2b"


def own_judging() -> dict:
    return {**judge.defaults(), "session": [{"name": "speed", "question": "Which got there in fewer steps?"}]}


def test_a_studys_own_judge_criteria_are_what_its_judge_is_asked():
    md = judge.judge_md(
        "session",
        judging=own_judging(),
        home={"path": HOME, "repo": "acme/app"},
        reference={"patches": [], "flags": []},
        sides={"a": {"places": []}, "b": {"places": []}},
        notes={},
    )
    assert "**speed**: Which got there in fewer steps?" in md and "**outcome**" not in md
    assert list(judge.schema("session", own_judging())["properties"]["criteria"]["properties"]) == ["speed"]
    assert judge.version("session", own_judging()) != judge.version("session", judge.defaults())
    assert judge.version("session_answer", own_judging()) == judge.version("session_answer", judge.defaults())


def test_a_study_with_its_own_judge_criteria_has_its_pairs_judged_by_them(conn):  # noqa: F811
    blobs = Blobs()
    seed(conn, blobs, configs=("std_1-b", "std_1-c"), sessions=("s1",), rubrics={"judging": own_judging()})
    judging.close(conn)
    (version,) = conn.execute("select judge_version from study_comparisons").fetchone()
    assert version == judge.version("session", own_judging()), "a comparison under its own criteria"
    cmp = db.claim_comparison(conn)
    assert "ok" in judging.judge_one(SessionJudge().context(conn, blobs), cmp)
    md = conn.execute("select blobs ->> 'judge' from study_comparisons").fetchone()[0]
    assert "**speed**: Which got there in fewer steps?" in blobs.get(md).decode()


def test_a_study_with_its_own_judging_is_rated_on_its_own_comparisons_alone(conn):  # noqa: F811
    """std_2 reuses both of std_1's runs of s1 and judges them again under its own criteria: std_1's comparison of
    the pair, judged under the defaults, is not std_2's to rate on."""
    seed(conn, Blobs(), configs=("std_1-b", "std_1-c"), sessions=("s1",))
    judging.close(conn)
    # std_1's judge prefers the baseline
    conn.execute(
        "update study_comparisons set status = 'ok', "
        "preference = case when side_a = 'std_1-b' then 'A_clearly' else 'B_clearly' end"
    )
    assert judging.close(conn, boot=50)["done"] == [("o1", "std_1")]
    conn.execute(
        "insert into studies (org_id, id, label, rule, baseline_model, sessions_wanted, settings, created_by, status) "
        "values ('o1', 'std_2', 'l', '{}', 'bedrock/m0', 1, %s, 'u', 'running')",
        (json.dumps({"parallel": 4, "rubrics": {"judging": own_judging()}}),),
    )
    conn.execute(
        "insert into study_sessions (org_id, study_id, session_id, kept, labelled_at) "
        "values ('o1', 'std_2', 's1', true, now())"
    )
    for n, c in enumerate(("std_2-b", "std_2-c")):
        conn.execute(
            "insert into study_configs (org_id, study_id, id, role, model, label, position) "
            "values ('o1', 'std_2', %s, %s, %s, %s, %s)",
            (c, "baseline" if n == 0 else "candidate", f"bedrock/m{n}", c, n),
        )
        conn.execute(
            "insert into study_runs (org_id, id, study_id, session_id, config_id, harness, status, reuses, "
            "finished_at) values ('o1', %s, 'std_2', 's1', %s, 'claude-code', 'reused', %s, now())",
            (f"srun_2_{c[-1]}", c, f"srun_s1_{c[-1]}"),
        )
    assert judging.close(conn) == {"judging": [("o1", "std_2")], "done": []}
    # std_2's judge, under its own criteria, prefers the candidate
    conn.execute(
        "update study_comparisons set status = 'ok', "
        "preference = case when side_a = 'std_2-c' then 'A_clearly' else 'B_clearly' end where study_id = 'std_2'"
    )
    assert judging.close(conn, boot=50)["done"] == [("o1", "std_2")]
    ratings, n = conn.execute(
        "select ratings, comparisons from replay_ratings where pool = 'study:std_2' and metric = 'pairwise'"
    ).fetchone()
    assert n == 1, "the pair counted once, under std_2's judging"
    assert [ratings["std_2-c"][k] for k in ("wins", "ties", "losses")] == [1, 0, 0]


@pytest.mark.parametrize("budget_stop", [False, True])
def test_a_long_pair_gets_a_larger_budget_and_a_stop_without_a_verdict_stays_an_error(conn, monkeypatch, budget_stop):
    blobs = Blobs()
    seed(conn, blobs, configs=("std_1-b", "std_1-c"), sessions=("s1",))
    host = conn.execute("select host from session_prep").fetchone()[0]
    host["session"]["blob"] = blobs.put(
        json.dumps({"events": [{"kind": "user", "requestId": "r1", "text": "x" * 1_160_000}]}).encode()
    )
    conn.execute("update session_prep set host = %s", (json.dumps(host),))
    judging.close(conn)
    j = SessionJudge()
    if budget_stop:
        original = SessionSandbox.exec

        def stopped(sb, command, *, timeout, env=None):
            got = original(sb, command, timeout=timeout, env=env)
            if "claude -p" in command:
                final = {"type": "result", "subtype": "error_max_budget_usd", "is_error": True, "num_turns": 63}
                return Exec(1, json.dumps(final), "")
            return got

        monkeypatch.setattr(SessionSandbox, "exec", stopped)
    line = judging.judge_one(j.context(conn, blobs), db.claim_comparison(conn))
    sb = j.started[-1][-1]
    commands = [c for c in sb.commands if "claude -p" in c]
    assert "--max-budget-usd 24.0" in commands[0]
    assert f"timeout -k 10 {pairwise.TIMEOUT_S}" in commands[0]
    status, preference, error, detail = conn.execute(
        "select status, preference, error, detail from study_comparisons"
    ).fetchone()
    assert detail["budget_usd"] == 24.0
    if budget_stop:
        assert status == "error" and preference is None
        assert error == "no judgment: error_max_budget_usd" and error in line
    else:
        assert (status, preference, error) == ("ok", "B_slightly", None)


def test_the_judge_has_every_image_the_developer_sent_where_the_session_and_each_side_point_at_it(conn):  # noqa: F811
    """At the path both sides' runs had them, so `<side>/conversation.txt` names a file the judge can read."""
    blobs = Blobs()
    seed(conn, blobs, configs=("std_1-b", "std_1-c"), sessions=("s1",))
    png = blobs.put(b"the error")
    session = {
        "events": [{"kind": "user", "requestId": "r1", "text": "set x as [Image #1] shows",
                    "blocks": [{"type": "text", "text": "set x as [Image #1] shows"},
                               {"type": "image", "mediaType": "image/png", "sha256": png}]}],
        "toolCalls": [],
    }  # fmt: skip
    conn.execute(
        "update session_prep set sandbox = sandbox || %s, host = jsonb_set(host, '{session,blob}', %s)",
        (
            json.dumps({"input_attachments": [{"type": "image", "media_type": "image/png", "blob": png}]}),
            json.dumps(blobs.put(json.dumps(session).encode())),
        ),
    )
    judging.close(conn)
    j = SessionJudge()
    line = judging.judge_one(j.context(conn, blobs), db.claim_comparison(conn))
    assert "ok" in line, line
    sb = j.started[-1][3]
    at = attachments.path({"type": "image", "media_type": "image/png", "blob": png})
    assert sb.files[at] == b"the error"
    assert sb.files["/judge/session.txt"].decode().startswith(f"[turn 1] USER: set x as [Image #1: {at}] shows")
    assert attachments.DIR in sb.files["/judge/JUDGE.md"].decode()


def test_a_judge_the_gateway_does_not_serve_is_an_error(conn):  # noqa: F811
    blobs = Blobs()
    seed(conn, blobs, configs=("std_1-b", "std_1-c"), sessions=("s1",))
    judging.close(conn)
    ctx = SessionJudge().context(conn, blobs)
    ctx.listing_of = lambda u, k: {}
    line = judging.judge_one(ctx, db.claim_comparison(conn))
    assert "error" in line
    assert "does not serve the judge" in conn.execute("select error from study_comparisons").fetchone()[0]


def test_a_place_in_another_repo_is_a_worktree_of_that_repo_with_that_repos_bases():
    """AL-223: each side's places in the session's other repo are worktrees of that repo's checkout, made where
    their patches were diffed from, with the bases the side made there fetched into it first."""
    from tuneloop_mining.replay.task import ReplayTask
    from tuneloop_mining.sandbox.base import Recorded

    web = "/Users/dev/web"
    task = ReplayTask(
        "t",
        {
            "cwd": HOME,
            "repo": "acme/app",
            "checkouts": [{"path": HOME, "repo": "acme/app", "base": "s"}, {"path": web, "repo": "acme/web"}],
        },
        {"replay": []},
    )
    places = [
        {"repo": "acme/app", "checkout": HOME, "branch": "main", "from": "start", "base": "s", "files": ["a.py"]},
        {"repo": "acme/web", "checkout": web, "branch": "main", "from": "start", "base": "w", "files": ["b.py"]},
        {"repo": "acme/web", "checkout": None, "branch": "two", "from": "made", "base": "c1", "files": ["two.py"]},
    ]
    places = [p | {"file": f"patch-{i}.patch"} for i, p in enumerate(places)]
    files = {f"verifier/patches/patch-{i}.patch": b"" for i in range(3)}
    files["verifier/bases.acme.web.bundle"] = b"web's bases"
    run = {"detail": {"verifier": {"patches": places}}, "blobs": {name: name for name in files}}
    s = judge.side(files.get, task, run)
    assert s["bases"] == {"acme/web": b"web's bases"}
    sb = Recorded()
    judge.prepare(sb, HOME, {"a": s}, homes=judge.homes_of(task))
    assert [c for c in sb.commands if "worktree add" in c] == [
        f"mkdir -p /judge/a && git -C {HOME} worktree add --detach /judge/a/place-0 start",
        f"mkdir -p /judge/a && git -C {web} worktree add --detach /judge/a/place-1 start",
        f"mkdir -p /judge/a && git -C {web} worktree add --detach /judge/a/place-2 c1",
    ]
    fetched = next(c for c in sb.commands if "fetch -q" in c)
    assert fetched.startswith(f"git -C {web} fetch -q /tmp/a-bases-1.bundle")
    assert sb.files["/tmp/a-bases-1.bundle"] == b"web's bases"
    md = judge.judge_md(
        "session", judging=judge.defaults(), home={"path": HOME, "repo": "acme/app"}, reference={"patches": []},
        sides={"a": s}, notes={},
        checkouts=task.sandbox["checkouts"],
    )  # fmt: skip
    assert f"`{HOME}` (acme/app)" in md and f"`{web}` (acme/web)" in md
    assert "/judge/a/place-1` (its changes: `git -C /judge/a/place-1 diff HEAD`): in acme/web" in md


def test_a_session_is_queued_and_judged_once_its_own_runs_end_while_the_study_still_runs(conn):  # noqa: F811
    """AL-368: s1's runs have all ended while s2 still has one running. s1's pairs are queued and judged without
    waiting for s2; a pair of s1's that fails is not queued again on later passes; ratings wait until the end."""
    seed(conn, Blobs())
    conn.execute(
        "update study_runs set status = 'running', claimed_at = now(), score = null, finished_at = null "
        "where id = 'srun_s2_d'"
    )
    assert judging.close(conn) == {"judging": [], "done": []}
    assert conn.execute("select status from studies").fetchone() == ("running",)
    assert {s for s, *_ in comparisons(conn)} == {"s1"}, "s2 still has a run in flight, so none of s2's pairs yet"
    assert len(comparisons(conn)) == 3
    assert conn.execute("select count(*) from replay_ratings").fetchone()[0] == 0

    claimed = [db.claim_comparison(conn) for _ in range(3)]
    assert all(c is not None and c.session_id == "s1" for c in claimed)
    assert db.claim_comparison(conn) is None
    db.finish_comparison(conn, claimed[0], status="ok", preference="A_clearly")
    db.finish_comparison(conn, claimed[1], status="ok", preference="A_slightly")
    db.finish_comparison(conn, claimed[2], status="error", error="no judgment: error_max_budget_usd")

    assert judging.close(conn) == {"judging": [], "done": []}
    statuses = [status for *_, status in comparisons(conn)]
    assert sorted(statuses) == ["error", "ok", "ok"], "its own failed comparison is not queued again while it runs"

    conn.execute("update study_runs set status = 'ok', score = 0.5, finished_at = now() where id = 'srun_s2_d'")
    assert judging.close(conn) == {"judging": [("o1", "std_1")], "done": []}
    by_session = {(s, status) for s, *_, status in comparisons(conn)}
    assert ("s1", "queued") not in by_session, "moving to judging does not re-queue s1's failed or finished pairs"
    assert [s for s, *_, status in comparisons(conn) if status == "queued"] == ["s2", "s2", "s2"]

    conn.execute("update study_comparisons set status = 'ok', preference = 'tie' where session_id = 's2'")
    assert judging.close(conn, boot=50) == {"judging": [], "done": [("o1", "std_1")]}
    (tasks,) = conn.execute(
        "select tasks from replay_ratings where pool = 'study:std_1' and metric = 'combined'"
    ).fetchone()
    assert tasks == 2


def test_adding_configs_to_a_study_that_already_has_comparisons_judges_only_the_new_pairs(conn):  # noqa: F811
    """AL-368 + AL-286: s1 was judged while s2 ran; then a third config is added (`selecting` before `queue_missing`
    adds its runs, then `running`). Only pairs with the added config are queued once its run on s1 ends."""
    seed(conn, Blobs(), configs=("std_1-b", "std_1-c"), sessions=("s1", "s2"))
    conn.execute(
        "update study_runs set status = 'running', claimed_at = now(), score = null, finished_at = null "
        "where id = 'srun_s2_c'"
    )
    judging.close(conn)
    first = db.claim_comparison(conn)
    assert first is not None and first.session_id == "s1"
    db.finish_comparison(conn, first, status="ok", preference="A_clearly")

    conn.execute(
        "insert into study_configs (org_id, study_id, id, role, model, label, position) "
        "values ('o1', 'std_1', 'std_1-d', 'candidate', 'bedrock/m2', 'std_1-d', 2)"
    )
    conn.execute("update studies set status = 'selecting' where id = 'std_1'")
    assert judging.close(conn) == {"judging": [], "done": []}
    assert len(comparisons(conn)) == 1, "s1 has no run row for the added config yet"

    for s, status, score in (("s1", "queued", None), ("s2", "queued", None)):
        conn.execute(
            "insert into study_runs (org_id, id, study_id, session_id, config_id, harness, status, score) "
            "values ('o1', %s, 'std_1', %s, 'std_1-d', 'claude-code', %s, %s)",
            (f"srun_{s}_d", s, status, score),
        )
    conn.execute("update studies set status = 'running' where id = 'std_1'")
    assert judging.close(conn) == {"judging": [], "done": []}
    assert len(comparisons(conn)) == 1, "s1's new run has not ended yet"

    conn.execute("update study_runs set status = 'ok', score = 0.6, finished_at = now() where id = 'srun_s1_d'")
    assert judging.close(conn) == {"judging": [], "done": []}
    s1_pairs = {(frozenset((a, b)), status) for s, a, b, *_, status in comparisons(conn) if s == "s1"}
    assert s1_pairs == {
        (frozenset(("std_1-b", "std_1-c")), "ok"),
        (frozenset(("std_1-b", "std_1-d")), "queued"),
        (frozenset(("std_1-c", "std_1-d")), "queued"),
    }

    conn.execute(
        "update study_runs set status = 'ok', score = 0.6, finished_at = now() where id in ('srun_s2_c', 'srun_s2_d')"
    )
    assert judging.close(conn) == {"judging": [("o1", "std_1")], "done": []}
    conn.execute("update study_comparisons set status = 'ok', preference = 'tie' where status = 'queued'")
    assert judging.close(conn, boot=50) == {"judging": [], "done": [("o1", "std_1")]}
    (combined,) = conn.execute(
        "select ratings from replay_ratings where pool = 'study:std_1' and metric = 'combined'"
    ).fetchone()
    assert set(combined) == {"std_1-b", "std_1-c", "std_1-d"}


def test_concurrent_closing_passes_do_not_deadlock(conn, monkeypatch):  # noqa: F811
    """Worker 1 closes completed std_2, then std_1 (< std_2) finishes its last run so Worker 2 locks std_1 and waits
    on std_2 in `close_studies`; Worker 1's `running_studies` skips locked std_1 instead of deadlocking."""
    import threading

    seed(conn, Blobs(), configs=("std_1-b", "std_1-c"), sessions=("s1", "s2"))
    conn.execute(
        "update study_runs set status = 'running', claimed_at = now(), score = null, finished_at = null "
        "where id = 'srun_s2_c'"
    )
    conn.execute(
        "insert into studies (org_id, id, label, rule, baseline_model, sessions_wanted, settings, created_by, status) "
        "values ('o1', 'std_2', 'l2', '{}', 'bedrock/m0', 1, '{\"parallel\": 4}', 'u', 'running')"
    )
    conn.execute(
        "insert into study_sessions (org_id, study_id, session_id, kept, labelled_at) "
        "values ('o1', 'std_2', 's1', true, now())"
    )
    for n, c in enumerate(("std_2-b", "std_2-c")):
        conn.execute(
            "insert into study_configs (org_id, study_id, id, role, model, label, position) "
            "values ('o1', 'std_2', %s, %s, %s, %s, %s)",
            (c, "baseline" if n == 0 else "candidate", f"bedrock/m{n}", c, n),
        )
        conn.execute(
            "insert into study_runs (org_id, id, study_id, session_id, config_id, harness, status, score, finished_at) "
            "values ('o1', %s, 'std_2', 's1', %s, 'claude-code', 'ok', 0.8, now())",
            (f"srun_2_{c[-1]}", c),
        )

    schema = conn.execute("select current_schema()").fetchone()[0]
    opts = f"-c search_path={schema}"
    real_running = db.running_studies
    errors: list[BaseException] = []
    other_thread: list[threading.Thread] = []

    def interleaved_running(c):
        if other_thread:
            return real_running(c)
        with psycopg.connect(URL, autocommit=True, options=opts) as finisher:
            finisher.execute(
                "update study_runs set status = 'ok', score = 0.7, finished_at = now() where id = 'srun_s2_c'"
            )
        other = psycopg.connect(URL, autocommit=True, options=opts)

        def run_other():
            try:
                judging.close(other)
            except BaseException as exc:
                errors.append(exc)
            finally:
                other.close()

        t = threading.Thread(target=run_other)
        other_thread.append(t)
        t.start()
        # Wait until Worker 2 holds std_1 and is blocked on Worker 1's lock on std_2.
        with psycopg.connect(URL, autocommit=True, options=opts) as probe:
            for _ in range(100):
                waiting = probe.execute(
                    "select count(*) from pg_locks where not granted and relation = 'studies'::regclass"
                ).fetchone()[0]
                if waiting:
                    break
                t.join(0.02)
        return real_running(c)

    monkeypatch.setattr(db, "running_studies", interleaved_running)
    judging.close(conn)
    other_thread[0].join(10)
    assert not other_thread[0].is_alive()
    assert errors == []
    assert dict(conn.execute("select id, status from studies order by id").fetchall()) == {
        "std_1": "judging",
        "std_2": "judging",
    }
    assert len(comparisons(conn)) == 3
