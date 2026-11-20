"""A study comparison's ownership through a slow harness image, sandbox startup and pair preparation."""

import psycopg
import pytest

import test_study_judging as study
from test_replay_cell import URL, Blobs, conn  # noqa: F401
from tuneloop_mining.replay import db as replay_db

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


@pytest.fixture
def comparison(conn):
    blobs = Blobs()
    study.seed(conn, blobs, configs=("std_1-b", "std_1-c"), sessions=("s1",))
    module, judge, table = study, study.SessionJudge(), "study_comparisons"
    module.judging.close(conn, boot=20)
    claimed = module.db.claim_comparison(conn)
    assert claimed is not None
    return module, judge, table, claimed, judge.context(conn, blobs)


def age(conn, table, seconds):
    conn.execute(f"update {table} set claimed_at = now() - make_interval(secs => %s)", (seconds,))


def fresh(conn, table):
    return conn.execute(f"select claimed_at > now() - interval '5 seconds' from {table}").fetchone()[0]


def test_a_slow_harness_image_start_and_preparation_keep_the_comparison_owned(conn, comparison, monkeypatch):
    module, judge, table, claimed, ctx = comparison
    original_image = module.judging.harness_image.ensure

    def slow_image(*args, **kwargs):
        got = original_image(*args, **kwargs)
        age(conn, table, replay_db.JUDGE_LEASE_S - 60)
        return got

    monkeypatch.setattr(module.judging.harness_image, "ensure", slow_image)
    provider = ctx.provider_of(None)
    with psycopg.connect(URL, autocommit=True, options=conn.info.options) as rival:

        class SlowProvider:
            name = provider.name

            def pull(self, *args, **kwargs):
                return provider.pull(*args, **kwargs)

            def build(self, *args, **kwargs):
                return provider.build(*args, **kwargs)

            def start(self, image, *, network=False, limits=None, labels=None, mounts=None):
                if not network:
                    assert fresh(conn, table), "the harness image must not consume the judge sandbox's lease"
                    assert limits.timeout_s == 2 * 3600
                sb = provider.start(image, network=network, limits=limits, labels=labels, mounts=mounts)
                if not network:
                    age(conn, table, replay_db.JUDGE_LEASE_S - 60)
                    original_exec = sb.exec

                    def slow_pair(command, *, timeout, env=None):
                        if "claude -p" in command:
                            # The sandbox is still alive near its lifetime limit: the old one-hour lease let
                            # a rival claim this pair while its judge was running, discarding the first verdict.
                            age(conn, table, limits.timeout_s - 60)
                            assert module.db.claim_comparison(rival) is None
                        return original_exec(command, timeout=timeout, env=env)

                    sb.exec = slow_pair
                return sb

        ctx.provider_of = lambda setup: SlowProvider()
        original_relay = ctx.open_relay

        def relay(*args, **kwargs):
            assert fresh(conn, table), "sandbox startup must not consume the lease for pair preparation and judging"
            return original_relay(*args, **kwargs)

        ctx.open_relay = relay
        line = module.judging.judge_one(ctx, claimed)
    assert ": ok" in line and "lease" not in line
    assert conn.execute(f"select status, attempts from {table}").fetchone() == ("ok", 1)


@pytest.mark.parametrize("stage", ("image", "start"))
def test_a_reclaimed_attempt_never_calls_the_judge_or_overwrites_the_new_owner(conn, comparison, monkeypatch, stage):
    module, judge, table, claimed, ctx = comparison
    with psycopg.connect(URL, autocommit=True, options=conn.info.options) as rival:

        def take_over():
            age(conn, table, replay_db.JUDGE_LEASE_S + 60)
            next_claim = module.db.claim_comparison(rival)
            assert next_claim is not None and next_claim.attempts == claimed.attempts + 1

        if stage == "image":
            original_image = module.judging.harness_image.ensure

            def lost_image(*args, **kwargs):
                got = original_image(*args, **kwargs)
                take_over()
                return got

            monkeypatch.setattr(module.judging.harness_image, "ensure", lost_image)
        else:
            provider = ctx.provider_of(None)

            class LostProvider:
                name = provider.name

                def pull(self, *args, **kwargs):
                    return provider.pull(*args, **kwargs)

                def build(self, *args, **kwargs):
                    return provider.build(*args, **kwargs)

                def start(self, image, *, network=False, limits=None, labels=None, mounts=None):
                    sb = provider.start(image, network=network, limits=limits, labels=labels, mounts=mounts)
                    if not network:
                        take_over()
                    return sb

            ctx.provider_of = lambda setup: LostProvider()
        line = module.judging.judge_one(ctx, claimed)
    assert "lost its lease" in line
    assert judge.parts == [], "a stale worker must not spend on the judge"
    assert conn.execute(f"select status, attempts, preference from {table}").fetchone() == ("running", 2, None)
    sandboxes = [sb for _, network, _, sb in judge.started if not network]
    if stage == "image":
        assert sandboxes == []
    else:
        assert sandboxes and all(sb.closed for sb in sandboxes)
