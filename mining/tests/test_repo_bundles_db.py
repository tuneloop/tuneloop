"""Repos an import sent (`repo_bundles`, docs/internal/local-session-import.md piece 6), taken into the organization's mirrors
by the worker as it syncs them, with or without a GitHub App, against a real Postgres (TUNELOOP_TEST_DATABASE_URL)."""

import json
import shutil

import pytest

from test_db import URL, conn  # noqa: F401  (the schema fixture)
from test_github_db import TOKEN, connected
from test_mirror import Upstream, git
from test_mirror_import import MACHINE, bundle
from test_worker import KEY_HEX
from tuneloop_mining import worker
from tuneloop_mining.blobs import LocalBlobs
from tuneloop_mining.sealed import ConfigKey

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def sent(c, blobs, n, path, refs, org="org_alpha", repo="acme/router", shallow=()):
    """The row the control plane writes for an upload, its bundle (None: nothing new) in the blob store."""
    blob = blobs.put(path.read_bytes()) if path else None
    c.execute(
        "insert into repo_bundles (org_id, id, user_id, key_id, machine_id, repo, remote, default_branch, refs, "
        "shallow, blob, bytes, received_at) values (%s, %s, 'u1', 'k1', %s, %s, %s, 'main', %s, %s, %s, %s, "
        "now() + make_interval(secs => %s))",
        (
            org,
            f"rb_{n}",
            MACHINE,
            repo,
            f"git@github.com:{repo}.git",
            json.dumps(refs),
            list(shallow),
            blob,
            path.stat().st_size if path else 0,
            n,
        ),
    )


def gh_for(c, tmp_path, http=None):
    schema = c.execute("show search_path").fetchone()[0]
    url = f"{URL}{'&' if '?' in URL else '?'}options=-csearch_path%3D{schema}"
    settings = worker.Settings(database_url=url, mirror_dir=str(tmp_path / "mirrors"))
    blobs = LocalBlobs(tmp_path / "blobs")
    return worker.GitHub(settings, ConfigKey.from_hex(KEY_HEX), http=http or (lambda *a: pytest.fail(a)), blobs=blobs)


@pytest.fixture
def dev(tmp_path):
    d = Upstream(tmp_path, "dev")
    d.one = d.commit("src/a.rs", 1_790_000_000)
    d.two = d.commit("src/b.rs", 1_790_001_000)
    return d


def rows(c, org="org_alpha"):
    return c.execute(
        "select id, taken_at is not null, attempts, error from repo_bundles where org_id = %s order by id", (org,)
    ).fetchall()


def test_an_organization_with_no_app_has_its_imported_repos_mirrored_when_it_syncs(conn, tmp_path, dev):  # noqa: F811
    gh = gh_for(conn, tmp_path)
    refs = {"refs/heads/main": dev.two}
    sent(conn, gh.blobs, 1, bundle(dev.dir, tmp_path / "1.bundle", refs), refs)

    assert gh.token("org_alpha") is None, "no App, no token: and nothing asked of GitHub"
    gh.sync("org_alpha")
    mirror = worker.Mirrors(tmp_path / "mirrors", "org_alpha").named("acme/router")
    assert mirror.full_sha(f"refs/imported/{MACHINE}/heads/main") == dev.two
    assert mirror.default_branch() == "main"
    assert rows(conn) == [("rb_1", True, 0, None)]

    gh.sync("org_alpha")  # taken: not again
    assert mirror.taken() == ["rb_1"]


def test_a_mirror_lost_since_is_made_again_from_its_bundles_oldest_first(conn, tmp_path, dev):  # noqa: F811
    gh = gh_for(conn, tmp_path)
    first = {"refs/heads/main": dev.one}
    sent(conn, gh.blobs, 1, bundle(dev.dir, tmp_path / "1.bundle", first), first)
    gh.sync("org_alpha")
    second = {"refs/heads/main": dev.two}
    sent(conn, gh.blobs, 2, bundle(dev.dir, tmp_path / "2.bundle", second, have=[dev.one]), second)
    gh.sync("org_alpha")

    shutil.rmtree(tmp_path / "mirrors")  # a new volume
    gh.sync("org_alpha")
    mirror = worker.Mirrors(tmp_path / "mirrors", "org_alpha").named("acme/router")
    assert mirror.taken() == ["rb_1", "rb_2"]
    assert mirror.full_sha(f"refs/imported/{MACHINE}/heads/main") == dev.two


def test_a_bundle_that_wont_take_is_tried_up_to_its_cap_and_what_builds_on_it_waits(conn, tmp_path, dev, capsys):  # noqa: F811
    gh = gh_for(conn, tmp_path)
    (tmp_path / "junk.bundle").write_bytes(b"not a bundle\n")
    sent(conn, gh.blobs, 1, tmp_path / "junk.bundle", {"refs/heads/main": dev.one})
    later = {"refs/heads/main": dev.two}
    sent(conn, gh.blobs, 2, bundle(dev.dir, tmp_path / "2.bundle", later), later)

    gh.sync("org_alpha")
    assert [r[:3] for r in rows(conn)] == [("rb_1", False, 1), ("rb_2", False, 0)], "the next waits on it"
    assert "org_alpha acme/router: bundle rb_1 not taken" in capsys.readouterr().out
    for _ in range(worker.BUNDLE_ATTEMPTS):
        gh.sync("org_alpha")
    got = rows(conn)
    assert got[0][2] == worker.BUNDLE_ATTEMPTS and "could not read the bundle" in got[0][3]
    assert got[1][:3] == ("rb_2", True, 0), "once it is given up on, the next is taken"


def test_an_app_mirror_takes_an_import_beside_githubs_branches(conn, tmp_path, dev):  # noqa: F811
    connected(conn)
    up = Upstream(tmp_path, "router")
    up.commit("src/a.rs", 1_790_000_000)
    listing = {
        "total_count": 1,
        "repositories": [{"full_name": "acme/router", "default_branch": "main", "clone_url": up.url}],
    }
    gh = gh_for(conn, tmp_path, http=lambda m, url, h: [] if "/pulls?" in url else TOKEN if "token" in url else listing)
    refs = {"refs/heads/feature": dev.two}
    sent(conn, gh.blobs, 1, bundle(dev.dir, tmp_path / "1.bundle", refs), refs)

    gh.sync("org_alpha")
    mirror = worker.Mirrors(tmp_path / "mirrors", "org_alpha").named("acme/router")
    assert set(mirror.branches()) == {"main", "feature"}
    assert mirror.has_origin()


class Stop(Exception):
    pass


def test_the_background_sync_takes_the_imports_of_an_organization_with_no_app(conn, tmp_path, dev):  # noqa: F811
    gh = gh_for(conn, tmp_path)
    gh.settings.mirror_every_s = 0
    refs = {"refs/heads/main": dev.two}
    sent(conn, gh.blobs, 1, bundle(dev.dir, tmp_path / "1.bundle", refs), refs, org="org_beta")

    def sleep(_):
        raise Stop

    with pytest.raises(Stop):
        gh.keep_synced(sleep=sleep)
    assert rows(conn, org="org_beta") == [("rb_1", True, 0, None)]


def test_an_import_with_nothing_new_moves_its_refs_alone(conn, tmp_path, dev):  # noqa: F811
    gh = gh_for(conn, tmp_path)
    first = {"refs/heads/main": dev.two, "refs/heads/old": dev.one}
    sent(conn, gh.blobs, 1, bundle(dev.dir, tmp_path / "1.bundle", first), first)
    sent(conn, gh.blobs, 2, None, {"refs/heads/main": dev.one})
    gh.sync("org_alpha")
    mirror = worker.Mirrors(tmp_path / "mirrors", "org_alpha").named("acme/router")
    assert mirror.full_sha(f"refs/imported/{MACHINE}/heads/main") == dev.one
    assert git(mirror.path, "rev-parse", f"refs/imported/{MACHINE}/heads/old") == dev.one
