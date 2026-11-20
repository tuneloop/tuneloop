"""The worker's own pieces, and the helpers the study tests share: a session's
document and requests, a mirror to place its start in, and the setup check.
Real Postgres and git."""

import gzip
import json
import os
import subprocess

import pytest
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from test_db import URL, conn, seed  # noqa: F401  (the schema fixture)
from tuneloop_mining import db, worker
from tuneloop_mining.sealed import ConfigKey

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def git(d, *a):
    env = {**os.environ, "GIT_AUTHOR_DATE": "1761700000 +0000", "GIT_COMMITTER_DATE": "1761700000 +0000"}
    return subprocess.run(["git", "-C", str(d), *a], capture_output=True, text=True, check=True, env=env).stdout.strip()


def at(second):
    return f"2025-10-29T10:00:{second:02d}.000Z"  # after the repo's one commit


@pytest.fixture
def mirrors(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    git(work, "init", "-q", "-b", "main")
    (work / "a.py").write_text("x = 1\n")
    git(work, "add", "-A")
    git(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "one")
    (tmp_path / "mirrors" / "o1" / "acme").mkdir(parents=True)
    git(tmp_path, "clone", "-q", "--bare", str(work), str(tmp_path / "mirrors" / "o1" / "acme" / "router.git"))
    return tmp_path / "mirrors", git(work, "rev-parse", "HEAD")


def document(commit):
    return {
        "source": "claude-code",
        "sessionId": "s1",
        "startedAt": at(0),
        "project": {"cwd": "/Users/b/router"},
        "git": {
            "start": {
                "source": "claude_code_git_status",
                "cwd": "/Users/b/router",
                "branch": "main",
                "commit": commit[:7],
            }
        },
        "events": [
            {"kind": "user", "requestId": "s1-r1", "ts": at(1), "blocks": []},
            {"kind": "assistant", "ts": at(2), "blocks": [{"type": "tool_use", "id": "c1"}]},
            {"kind": "user", "requestId": "s1-r2", "ts": at(10), "blocks": []},
            {"kind": "assistant", "ts": at(11), "blocks": [{"type": "tool_use", "id": "c2"}]},
        ],
        "toolCalls": [
            {
                "id": "c1",
                "name": "Read",
                "action": "file_read",
                "input": {"file_path": "/Users/b/router/a.py"},
                "result": {"raw": "1\tx = 1\n"},
                "ts": at(2),
            },
            {
                "id": "c2",
                "name": "Edit",
                "action": "file_write",
                "input": {"file_path": "/Users/b/router/a.py", "old_string": "x = 1", "new_string": "x = 2"},
                "result": {"raw": "ok"},
                "ts": at(11),
            },
        ],
    }


def stored(conn, doc):  # noqa: F811
    conn.execute(
        "insert into sessions (org_id, session_id, source, first_request_at, last_request_at) "
        "values ('o1', 's1', 'claude-code', now(), now())"
    )
    conn.execute(
        "insert into session_blobs (org_id, session_id, gz) values ('o1', 's1', %s)",
        (gzip.compress(json.dumps(doc).encode()),),
    )


def test_an_imported_session_opens_its_turns_where_its_document_says(conn):  # noqa: F811
    # No request rows: an import names its turns on the developer's messages (`turnKind`).
    doc = document("a" * 40)
    doc["events"][0]["turnKind"] = "user"
    doc["events"][2]["turnKind"] = "subagent"
    doc["events"].append({"kind": "user", "requestId": "s1-r1", "ts": at(12), "blocks": []})  # joins s1-r1's turn
    assert worker._openings(conn, "o1", worker.Document(doc)) == {"s1-r1", "s1-r2"}
    assert worker._openings(conn, "o1", worker.Document(document("a" * 40))) == set()


def test_a_study_that_labels_nothing_counts_a_sessions_turns_from_its_document(conn):  # noqa: F811
    """Models alone against a one-model baseline: picking reads the main thread's turns as prep does, an import's
    from what its document declares."""
    seed(conn)  # the organization's sandbox setup
    count = worker.turn_counter(conn)
    assert count("o1", "s1") == 0, "no document"
    doc = document("a" * 40)
    doc["events"][0]["blocks"] = doc["events"][2]["blocks"] = [{"type": "text", "text": "go"}]
    doc["events"][0]["turnKind"] = doc["events"][2]["turnKind"] = "user"
    stored(conn, doc)
    assert count("o1", "s1") == 2


class GitHub:
    def sync(self, org):
        pass

    def token(self, org):
        return None


def requested(conn, ids):  # noqa: F811
    for rid in ids:
        conn.execute(
            "insert into requests (id, org_id, turn_kind, received_at, key_prefix, provider_id, upstream, "
            "model_upstream, path, stream, status, duration_ms, usage_source, request_bytes, response_bytes, "
            "record) values (%s, 'o1', 'user', now(), 'k', 'p', 'u', 'm', '/v1/messages', false, 200, 1, "
            "'gateway', 1, 1, '{}')",
            (rid,),
        )


KEY_HEX = "11" * 32


def sealed(text, org):
    nonce = os.urandom(12)
    return {
        "nonce": nonce.hex(),
        "ciphertext": AESGCM(bytes.fromhex(KEY_HEX)).encrypt(nonce, text.encode(), org.encode()).hex(),
        "key_version": 1,
    }


def with_mining_model(conn, minutes_ago=0):  # noqa: F811
    conn.execute(
        "update org_sandbox set mining_model = 'bedrock/claude-opus-5-5', mining_key_id = 'k1', mining_key = %s, "
        "updated_at = now() - make_interval(mins => %s) where org_id = 'o1'",
        (json.dumps(sealed("tl_sk_mining", "o1")), minutes_ago),
    )


def test_the_setup_check_asks_the_mining_model_once_its_key_has_reached_the_gateway(conn):  # noqa: F811
    seed(conn)
    settings = worker.Settings(database_url=URL, gateway_url="http://gateway")

    class Provider:
        def check(self):
            pass

    class Refusing:
        def ping(self):
            raise RuntimeError("the gateway answered 401: unknown key")

    check = lambda: worker.check_setups(
        conn,
        ConfigKey.from_hex(KEY_HEX),
        settings,
        provider_of=lambda s, k: Provider(),
        model_of=lambda s, k, st: Refusing(),
    )
    check()
    assert conn.execute("select checked_at is not null, check_error from org_sandbox").fetchone() == (False, None), (
        "saved just now: its key may not be live yet"
    )
    conn.execute("update org_sandbox set updated_at = now() - interval '2 minutes'")
    check()
    assert "no mining model" in conn.execute("select check_error from org_sandbox").fetchone()[0]
    with_mining_model(conn, minutes_ago=2)
    conn.execute("update org_sandbox set checked_at = null")
    check()
    assert (
        "the mining model: RuntimeError: the gateway answered 401"
        in conn.execute("select check_error from org_sandbox").fetchone()[0]
    )


def test_a_modal_setup_pulls_with_the_registry_secret_it_names(conn):  # noqa: F811
    seed(conn)
    conn.execute(
        "update org_sandbox set provider = 'modal', modal_token_id = 'ak-1', modal_token_secret = %s, "
        "base_image = 'acme.example/base:1', modal_registry_secret = 'ecr-pull'",
        (json.dumps(sealed("as-2", "o1")),),
    )
    provider = worker.provider_for_setup(db.setup(conn, "o1"), ConfigKey.from_hex(KEY_HEX))
    assert provider.name == "modal" and provider.registry_secret == "ecr-pull"
    assert provider.base_image == "acme.example/base:1", "the image the secret pulls, its builds' too (AL-299)"


def test_sessions_start_from_our_published_image_unless_the_deployment_names_its_own(monkeypatch):
    monkeypatch.setenv("DATABASE_URL", URL)
    monkeypatch.delenv("SANDBOX_BASE_IMAGE", raising=False)
    assert worker.Settings.from_env().base_image == "ghcr.io/tuneloop/sandbox:2"
    monkeypatch.setenv("SANDBOX_BASE_IMAGE", " ")
    assert worker.Settings.from_env().base_image == "ghcr.io/tuneloop/sandbox:2"
    monkeypatch.setenv("SANDBOX_BASE_IMAGE", "registry.internal/sandbox:7")
    assert worker.Settings.from_env().base_image == "registry.internal/sandbox:7"
