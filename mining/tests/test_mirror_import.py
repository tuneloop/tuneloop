"""Repos imported from a developer's machine (docs/internal/local-session-import.md, piece 6): git bundles the client cut from
the developer's own clone, fetched into the organization's mirrors beside, or in place of, the GitHub App's."""

import json
import subprocess
from pathlib import Path

import pytest

from test_mirror import Upstream, git, missing
from tuneloop_mining import image
from tuneloop_mining.mirror import MirrorError, Mirrors, MissingHistory, repo_of_remote
from tuneloop_mining.start import Checkout

FIXTURES = Path(__file__).parent / "fixtures"
MACHINE = "a1" * 16
OTHER_MACHINE = "b2" * 16


def bundle(dev: Path, out: Path, refs: dict[str, str], have: list[str] = ()) -> Path | None:
    """What the client sends: `refs` (as the developer's repo names them), cut from a bare repo that borrows the
    developer's objects, less what the server already holds (`have`). None when nothing is new."""
    tmp = out.with_suffix(".tmp.git")
    git(tmp.parent, "init", "-q", "--bare", str(tmp))
    (tmp / "objects" / "info" / "alternates").write_text(str(dev / ".git" / "objects") + "\n")
    if (dev / ".git" / "shallow").exists():
        (tmp / "shallow").write_bytes((dev / ".git" / "shallow").read_bytes())
    for ref, sha in refs.items():
        git(tmp, "update-ref", ref, sha)
    r = subprocess.run(
        ["git", "-C", str(tmp), "bundle", "create", str(out), "--all", *[f"^{h}" for h in have]],
        capture_output=True,
        text=True,
    )
    if "empty bundle" in r.stderr:
        return None
    assert r.returncode == 0, r.stderr
    return out


@pytest.fixture
def dev(tmp_path):
    """A developer's clone: main, a feature branch, and its first commit amended away."""
    d = Upstream(tmp_path, "router")
    d.main1 = d.commit("src/a.rs", 1_790_000_000)
    d.main2 = d.commit("src/b.rs", 1_790_001_000)
    git(d.dir, "checkout", "-q", "-b", "feature")
    d.amended = d.commit("src/c.rs", 1_790_002_000)
    git(d.dir, "commit", "-q", "--amend", "-m", "c again", when=1_790_002_500)
    d.feature = git(d.dir, "rev-parse", "HEAD")
    git(d.dir, "checkout", "-q", "main")
    return d


def first_import(tmp_path, dev, mirrors):
    refs = {
        "refs/heads/main": dev.main2,
        "refs/heads/feature": dev.feature,
        "refs/remotes/origin/main": dev.main1,
        f"refs/tuneloop/kept/{dev.amended}": dev.amended,
    }
    b = bundle(dev.dir, tmp_path / "1.bundle", refs)
    return mirrors.intake("tuneloop/router", b, MACHINE, refs, shallow=[], default_branch="main"), refs


def test_a_remote_names_its_mirror_on_any_host():
    cases = json.loads((FIXTURES / "remote-names.json").read_text())["cases"]
    assert [repo_of_remote(remote) for remote, _ in cases] == [name for _, name in cases]


def test_a_bundle_makes_a_mirror_that_answers_what_resolving_a_start_asks(tmp_path, dev):
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    mirror, _ = first_import(tmp_path, dev, mirrors)

    assert [m.name for m in mirrors.all()] == ["tuneloop/router"]
    assert mirror.full_sha(dev.amended[:7]) == dev.amended, "a commit no branch reaches any more"
    assert mirror.default_branch() == "main"
    assert mirror.branches() == {
        "main": f"refs/imported/{MACHINE}/remotes/origin/main",  # origin's, as the sandbox's origin/main
        "feature": f"refs/imported/{MACHINE}/heads/feature",  # never pushed: the developer's own
    }
    assert mirrors.tip_at(mirror, "main", 1_790_000_500) == dev.main1
    assert mirrors.tip_at(mirror, "feature", 1_799_000_000) == dev.feature
    assert missing(mirror) == 0, "a bundle carries every file it reaches"
    assert not (tmp_path / "mirrors" / "org_alpha" / "tuneloop" / "router.git.cloning").exists()


def test_a_later_bundle_carries_only_what_is_new_and_a_branch_deleted_since_stays(tmp_path, dev):
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    _, before = first_import(tmp_path, dev, mirrors)

    main3 = dev.commit("src/d.rs", 1_790_003_000)
    git(dev.dir, "branch", "-q", "-D", "feature")
    refs = {"refs/heads/main": main3, "refs/remotes/origin/main": dev.main1}
    b = bundle(dev.dir, tmp_path / "2.bundle", refs, have=sorted(set(before.values())))
    assert b.stat().st_size < (tmp_path / "1.bundle").stat().st_size
    mirror = mirrors.intake("tuneloop/router", b, MACHINE, refs, shallow=[], default_branch="main")

    assert mirror.full_sha(f"refs/imported/{MACHINE}/heads/main") == main3
    assert mirror.full_sha(f"refs/imported/{MACHINE}/heads/feature") == dev.feature, "an older session had it"


def test_refs_alone_move_a_branch_to_a_commit_the_mirror_holds(tmp_path, dev):
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    _, before = first_import(tmp_path, dev, mirrors)

    refs = {**before, "refs/heads/feature": dev.main2}
    assert bundle(dev.dir, tmp_path / "2.bundle", refs, have=sorted(set(before.values()))) is None
    mirror = mirrors.intake("tuneloop/router", None, MACHINE, refs, shallow=[], default_branch="main")
    assert mirror.full_sha(f"refs/imported/{MACHINE}/heads/feature") == dev.main2


def test_a_bundle_whose_history_the_mirror_lacks_says_so(tmp_path, dev):
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    main3 = dev.commit("src/d.rs", 1_790_003_000)
    refs = {"refs/heads/main": main3}
    b = bundle(dev.dir, tmp_path / "2.bundle", refs, have=[dev.main2])
    with pytest.raises(MissingHistory):
        mirrors.intake("tuneloop/router", b, MACHINE, refs, shallow=[], default_branch="main")
    assert mirrors.all() == [], "no mirror made from a bundle that can't be taken"


def test_a_shallow_clones_bundle_is_taken_with_its_shallow_list(tmp_path, dev):
    shallow_dir = tmp_path / "shallow"
    git(tmp_path, "clone", "-q", "--depth", "1", "--no-local", f"file://{dev.dir}", str(shallow_dir))
    tip = git(shallow_dir, "rev-parse", "HEAD")
    listed = (shallow_dir / ".git" / "shallow").read_text().split()
    refs = {"refs/heads/main": tip}
    b = bundle(shallow_dir, tmp_path / "s.bundle", refs)

    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    mirror = mirrors.intake("tuneloop/router", b, MACHINE, refs, shallow=listed, default_branch="main")
    assert mirror.full_sha("refs/imported/" + MACHINE + "/heads/main") == tip
    assert git(mirror.path, "rev-list", "--count", tip) == "1", "as shallow as the developer's clone"


def test_a_shallow_mark_goes_once_the_mirror_holds_what_lies_behind_it(tmp_path, dev):
    shallow_dir = tmp_path / "shallow"
    git(tmp_path, "clone", "-q", "--depth", "1", "--no-local", f"file://{dev.dir}", str(shallow_dir))
    listed = (shallow_dir / ".git" / "shallow").read_text().split()
    refs = {"refs/heads/main": dev.main2}
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    mirrors.intake("tuneloop/router", bundle(shallow_dir, tmp_path / "s.bundle", refs), OTHER_MACHINE, refs, listed)

    # The whole history, from another machine's full clone.
    mirror, _ = first_import(tmp_path, dev, mirrors)
    assert git(mirror.path, "rev-list", "--count", dev.main2) == "2"
    assert not (mirror.path / "shallow").exists() or not (mirror.path / "shallow").read_text().strip()


def test_an_app_mirror_takes_a_bundle_and_githubs_branch_wins_its_name(tmp_path, dev):
    up = Upstream(tmp_path, "upstream")
    pushed = up.commit("src/a.rs", 1_790_000_000)
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    mirrors.open("tuneloop/router", up.url)

    mirror, _ = first_import(tmp_path, dev, mirrors)
    assert mirror.branches()["main"] == "refs/heads/main", "what GitHub has"
    assert mirror.branches()["feature"] == f"refs/imported/{MACHINE}/heads/feature"
    assert mirror.full_sha(pushed) == pushed and mirror.full_sha(dev.amended) == dev.amended

    mirrors.open("tuneloop/router", up.url)  # the App's next sync prunes GitHub's refs, never imported ones
    assert mirror.full_sha(f"refs/imported/{MACHINE}/heads/feature") == dev.feature


def test_a_mirror_made_by_an_import_takes_the_app_once_it_is_installed(tmp_path, dev):
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    first_import(tmp_path, dev, mirrors)

    up = Upstream(tmp_path, "upstream")
    up.commit("only/on/github.txt", 1_790_005_000)
    mirror = mirrors.open("tuneloop/router", up.url)
    assert mirror.branches()["main"] == "refs/heads/main"
    assert missing(mirror) == 1, "GitHub's history comes as a partial clone's does: files when read"
    assert mirror.full_sha(f"refs/imported/{MACHINE}/heads/feature") == dev.feature


def test_mirrors_of_other_hosts_and_of_repos_with_no_remote_are_listed_by_their_names(tmp_path, dev):
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    refs = {"refs/heads/main": dev.main2}
    for name in ["gitlab.example.com/group/sub/name", f"local/{MACHINE[:12]}/scratch", "acme/web"]:
        mirrors.intake(name, bundle(dev.dir, tmp_path / f"{len(name)}.bundle", refs), MACHINE, refs, [], "main")
    (tmp_path / "mirrors" / "org_alpha" / "acme" / "half.git.cloning").mkdir()

    assert [m.name for m in mirrors.all()] == [
        "acme/web",
        "gitlab.example.com/group/sub/name",
        f"local/{MACHINE[:12]}/scratch",
    ]
    assert mirrors.named("GITLAB.example.com/group/sub/name").name == "gitlab.example.com/group/sub/name"


def test_a_name_that_could_leave_the_mirrors_folder_is_refused(tmp_path, dev):
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    refs = {"refs/heads/main": dev.main2}
    for name in ["../escape", "acme/../../x", "/abs/path", "acme/x.git/y"]:
        with pytest.raises(MirrorError):
            mirrors.intake(name, bundle(dev.dir, tmp_path / "b.bundle", refs), MACHINE, refs, [], "main")
    with pytest.raises(MirrorError):
        mirrors.intake("acme/web", None, "../x", refs, [], "main")


def test_a_checkout_of_a_repo_with_no_remote_has_its_branches_as_the_developer_did(tmp_path, dev):
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    refs = {"refs/heads/main": dev.main2, "refs/heads/feature": dev.feature}
    name = f"local/{MACHINE[:12]}/router"
    mirror = mirrors.intake(name, bundle(dev.dir, tmp_path / "b.bundle", refs), MACHINE, refs, [], "main")
    start = Checkout("/Users/me/router", "/Users/me/router", name, dev.main2, "main", "/Users/me", "x", False)
    start.mirror = mirror
    into = tmp_path / "checkout"
    image.build_checkout(start, 1_799_000_000, into)

    assert git(into, "remote") == ""
    assert git(into, "for-each-ref", "--format=%(refname)") == "refs/heads/feature\nrefs/heads/main\nrefs/tags/base"


def test_a_checkout_of_another_hosts_repo_names_its_remote(tmp_path, dev):
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    refs = {"refs/heads/main": dev.main2, "refs/remotes/origin/main": dev.main2}
    name = "gitlab.com/group/router"
    mirror = mirrors.intake(name, bundle(dev.dir, tmp_path / "b.bundle", refs), MACHINE, refs, [], "main")
    start = Checkout("/Users/me/router", "/Users/me/router", name, dev.main2, "main", "/Users/me", "x", False)
    start.mirror = mirror
    into = tmp_path / "checkout"
    image.build_checkout(start, 1_799_000_000, into)

    assert git(into, "remote", "get-url", "origin") == "https://gitlab.com/group/router.git"
    assert git(into, "rev-parse", "origin/main") == dev.main2
