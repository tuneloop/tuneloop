"""The candidate's own changes (`replay/changes.py`) against real git repos in a temporary folder, run as the
cell's sandbox runs it: `python3 changes.py record <home>` before the candidate's first run, `pick` after its last.

Each test starts from a sandbox like a replay's: the task's checkout on the session's branch with the session's
uncommitted work in it, a local `main` and `origin/main` ahead of it, a branch an earlier step of the session left
(`synthetic-traffic`), and a worktree the session made inside the checkout (`.claude/worktrees/old`).
"""

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from test_driver import commit, git, make_repo
from tuneloop_mining.replay import changes, score

SCRIPT = changes.__file__


@pytest.fixture
def sandbox(tmp_path, monkeypatch):
    gitconfig = tmp_path / "gitconfig"  # the developer's own git config (signing, hooks) stays out of it
    gitconfig.write_text("")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(gitconfig))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    home = Path(os.path.realpath(tmp_path)) / "app"
    make_repo(home, {"a.py": "a = 1\n", "b.py": "b = 1\n"})
    git(home, "switch", "-q", "-c", "feature")
    commit(home, {"a.py": "a = 2\n"}, "the session's commit")
    git(home, "switch", "-q", "main")
    commit(home, {f"m{i}.py": f"m = {i}\n" for i in range(5)}, "main, ahead")
    git(home, "update-ref", "refs/remotes/origin/main", "main")
    git(home, "switch", "-q", "-c", "synthetic-traffic", "feature")
    commit(home, {f"s{i}.py": f"s = {i}\n" for i in range(4)}, "an earlier step's branch")
    git(home, "switch", "-q", "feature")
    git(home, "worktree", "add", "-q", ".claude/worktrees/old", "-b", "old")
    (home / ".claude/worktrees/old/o.py").write_text("the session's work there\n")
    (home / "b.py").write_text("b = 'the session, uncommitted'\n")
    (home / "notes.txt").write_text("the session's untracked file\n")
    return home


def record(home, *others):
    r = subprocess.run([sys.executable, SCRIPT, "record", str(home), *map(str, others)], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout)


def follow(home, tmp_path, *others):
    """`changes.py follow`, as the cell runs it after each agent run: each branch's tip, into seen.json."""
    r = subprocess.run(
        [sys.executable, SCRIPT, "follow", str(home), str(tmp_path / "seen.json"), *map(str, others)],
        capture_output=True,
        text=True,
    )
    assert r.returncode == 0, r.stderr


def pick(home, stood, tmp_path):
    """(the patch, where the work is, the tree it is diffed from)."""
    (tmp_path / "stood.json").write_text(json.dumps(stood))
    out = tmp_path / "verifier"
    out.mkdir(exist_ok=True)
    r = subprocess.run(
        [
            sys.executable,
            SCRIPT,
            "pick",
            str(home),
            str(tmp_path / "stood.json"),
            str(out),
            str(tmp_path / "seen.json"),
        ],
        capture_output=True,
        text=True,
    )
    assert r.returncode == 0, r.stderr
    return (out / "agent.patch").read_text(), (out / "work_dir").read_text().strip(), r.stdout.strip()


def changed(home, stood, tmp_path):
    """`changes.py changed`, as the cell runs it before a final decision: how many places the candidate changed."""
    (tmp_path / "stood.json").write_text(json.dumps(stood))
    r = subprocess.run(
        [sys.executable, SCRIPT, "changed", str(home), str(tmp_path / "stood.json"), str(tmp_path / "seen.json")],
        capture_output=True,
        text=True,
    )
    assert r.returncode == 0, r.stderr
    return int(r.stdout)


def files_of(patch):
    return sorted(line.split(" b/", 1)[1] for line in patch.splitlines() if line.startswith("diff --git "))


def test_a_candidate_that_changed_nothing_has_an_empty_patch_whatever_else_the_sandbox_holds(sandbox, tmp_path):
    patch, work_dir, base = pick(sandbox, record(sandbox), tmp_path)
    assert (patch, work_dir, base) == ("", str(sandbox), "")
    gate = score.check_patch_nonempty(score.Evidence({"type": "implement", "gt_git": True}, "Done.", patch, ""), {})
    assert not gate.passed, "a candidate that did nothing fails the gate"


def test_a_worktree_the_candidate_made_inside_the_checkout_and_left_as_it_was_is_no_change(sandbox, tmp_path):
    stood = record(sandbox)
    git(sandbox, "worktree", "add", "-q", str(sandbox / ".claude/worktrees/cand"), "-b", "worktree-cand", "feature")
    assert pick(sandbox, stood, tmp_path)[0] == "", "the checkout's tree never takes it as an embedded repo"


def test_recording_leaves_the_checkouts_own_index_alone(sandbox):
    before = git(sandbox, "status", "--porcelain")
    record(sandbox)
    assert git(sandbox, "status", "--porcelain") == before, "the candidate starts on the tree as the session left it"


def test_a_file_rewritten_at_its_size_in_the_second_the_index_was_written_is_still_a_change(sandbox, tmp_path):
    """Git trusts an index entry whose stat matches the file unless the entry is as new as the index file itself
    ("racy git"): then it reads the file. A sandbox's setup, its commit and the candidate's work can fall in one
    second, and `a = 2` → `a = 3` keeps a.py's size, so the stat matches. The scratch index `tree` reads must keep
    the index file's own date, or the entry no longer looks racy and the change is missed (the stand-ins docker
    test's empty agent.patch on CI). Faked here: a.py and the index dated one moment, ctime not compared."""
    git(sandbox, "config", "core.trustctime", "false")
    then = os.stat(sandbox / "a.py").st_mtime_ns - 100 * 10**9
    os.utime(sandbox / "a.py", ns=(then, then))
    git(sandbox, "update-index", "-q", "--refresh")  # the entry takes a.py's date (b.py's work stays as it is)
    index = sandbox / ".git" / "index"
    os.utime(index, ns=(then, then))  # written in that same moment
    stood = record(sandbox)
    (sandbox / "a.py").write_text("a = 3\n")
    os.utime(sandbox / "a.py", ns=(then, then))
    assert files_of(pick(sandbox, stood, tmp_path)[0]) == ["a.py"]


def test_a_worktree_the_candidate_made_from_origin_main_reads_as_its_own_edits(sandbox, tmp_path):
    stood = record(sandbox)
    new = sandbox / ".claude/worktrees/cand"
    git(sandbox, "worktree", "add", "-q", str(new), "-b", "worktree-cand", "origin/main")  # EnterWorktree's base
    (new / "m0.py").write_text("m = 'edited'\n")
    (new / "added.py").write_text("x = 1\n")
    patch, work_dir, base = pick(sandbox, stood, tmp_path)
    assert files_of(patch) == ["added.py", "m0.py"], "not origin/main's difference from the session's branch"
    assert work_dir == str(new)
    assert base == git(sandbox, "rev-parse", "origin/main^{tree}"), "fail-on-base reverts to the worktree's own base"
    assert "added.py" in git(new, "diff", "--cached", "--name-only"), "staged, so fail-on-base's stash keeps it"


def test_work_in_the_checkout_is_diffed_from_its_tree_when_the_cell_started(sandbox, tmp_path):
    stood = record(sandbox)
    (sandbox / "a.py").write_text("a = 3\n")
    git(sandbox, "commit", "-qam", "the candidate's commit, the session's uncommitted b.py in it")
    patch, work_dir, _ = pick(sandbox, stood, tmp_path)
    assert files_of(patch) == ["a.py"], "the session's own uncommitted work is not the candidate's"
    assert work_dir == str(sandbox)


def test_a_branch_whose_worktree_the_candidate_removed_is_diffed_from_where_it_was_made(sandbox, tmp_path):
    stood = record(sandbox)
    gone = sandbox.parent / "wt"
    git(sandbox, "worktree", "add", "-q", str(gone), "-b", "fix", "main")
    commit(gone, {"m1.py": "m = 'fixed'\n"}, "the candidate's fix")
    git(sandbox, "worktree", "remove", str(gone))
    patch, work_dir, _ = pick(sandbox, stood, tmp_path)
    assert files_of(patch) == ["m1.py"]
    assert work_dir == str(sandbox), "no folder holds it: the checkout's"


def test_a_branch_the_candidate_moved_is_diffed_from_its_old_tip(sandbox, tmp_path):
    stood = record(sandbox)
    gone = sandbox.parent / "wt"
    git(sandbox, "worktree", "add", "-q", str(gone), "synthetic-traffic")
    commit(gone, {"s0.py": "s = 'moved'\n"}, "the candidate's commit on the session's branch")
    git(sandbox, "worktree", "remove", str(gone))
    patch, _, _ = pick(sandbox, stood, tmp_path)
    assert files_of(patch) == ["s0.py"], "not the branch's own work from before the cell"


def test_the_change_with_the_most_files_is_kept_and_the_deeper_worktree_on_a_tie(sandbox, tmp_path):
    stood = record(sandbox)
    old = sandbox / ".claude/worktrees/old"
    (sandbox / "a.py").write_text("a = 'home'\n")
    (old / "a.py").write_text("a = 'old'\n")
    patch, work_dir, _ = pick(sandbox, stood, tmp_path)
    assert (files_of(patch), work_dir) == (["a.py"], str(old)), "a tie: the worktree inside the checkout"
    (sandbox / "b.py").write_text("b = 'home'\n")
    patch, work_dir, _ = pick(sandbox, stood, tmp_path)
    assert (files_of(patch), work_dir) == (["a.py", "b.py"], str(sandbox))


def test_a_folder_that_is_not_a_repo_has_no_change(tmp_path):
    (tmp_path / "plain").mkdir()
    stood = record(tmp_path / "plain")
    assert pick(tmp_path / "plain", stood, tmp_path) == ("", str(tmp_path / "plain"), "")


def patches(tmp_path):
    """patches.json, each entry with its patch read in."""
    out = tmp_path / "verifier"
    kept = json.loads((out / "patches.json").read_text())
    return [{**p, "patch": (out / "patches" / p["file"]).read_text()} for p in kept]


def test_every_worktree_and_branch_the_candidate_changed_is_kept_each_labelled(sandbox, tmp_path):
    head = git(sandbox, "rev-parse", "HEAD")
    old_tip = git(sandbox, "rev-parse", "synthetic-traffic")
    stood = record(sandbox)
    (sandbox / "a.py").write_text("a = 'home'\n")
    new = sandbox / ".claude/worktrees/cand"
    git(sandbox, "worktree", "add", "-q", str(new), "-b", "worktree-cand", "origin/main")
    (new / "m0.py").write_text("m = 'edited'\n")
    (new / "added.py").write_text("x = 1\n")
    gone = sandbox.parent / "wt"
    git(sandbox, "worktree", "add", "-q", str(gone), "synthetic-traffic")
    commit(gone, {f"s{i}.py": f"s = 'moved {i}'\n" for i in range(3)}, "the candidate's commit on the session's branch")
    git(sandbox, "worktree", "remove", str(gone))
    git(sandbox, "branch", "-q", "fresh", "main")
    patch, work_dir, _ = pick(sandbox, stood, tmp_path)

    got = patches(tmp_path)
    assert [{k: p[k] for k in ("checkout", "branch", "from", "base", "files", "file")} for p in got] == [
        {
            "checkout": None,
            "branch": "synthetic-traffic",
            "from": "start",
            "base": old_tip,
            "files": ["s0.py", "s1.py", "s2.py"],
            "file": "patch-0.patch",
        },
        {
            "checkout": str(new),
            "branch": "worktree-cand",
            "from": "made",
            "base": git(sandbox, "rev-parse", "origin/main"),
            "files": ["added.py", "m0.py"],
            "file": "patch-1.patch",
        },
        {
            "checkout": str(sandbox),
            "branch": "feature",
            "from": "start",
            "base": head,
            "files": ["a.py"],
            "file": "patch-2.patch",
        },
    ], "most files first; a new branch that holds nothing new is no one's work"
    assert [files_of(p["patch"]) for p in got] == [p["files"] for p in got]
    assert got[0]["patch"] == patch, "agent.patch is still the one with the most files, where the tests run"
    assert work_dir == str(sandbox), "a branch no worktree has is the checkout's"


def test_a_candidate_that_changed_nothing_has_no_patches(sandbox, tmp_path):
    pick(sandbox, record(sandbox), tmp_path)
    assert patches(tmp_path) == []


def test_branches_made_in_turn_in_one_worktree_are_a_patch_each_from_where_each_was_made(sandbox, tmp_path):
    """As a session's reference reads them (the driver's `own_start`): stacked branches, one after another in one
    worktree, are each their own place, and none holds another's commits. The base the candidate made (`one`'s tip)
    goes into a bundle beside the patches, for the judge, whose sandbox lacks the candidate's commits."""
    stood = record(sandbox)
    wt = sandbox.parent / "stack"
    git(sandbox, "worktree", "add", "-q", str(wt), "-b", "one", "main")
    commit(wt, {"one.py": "one\n"}, "one")
    one = git(wt, "rev-parse", "HEAD")
    git(wt, "switch", "-q", "-c", "two")
    commit(wt, {"two.py": "two\n"}, "two")
    pick(sandbox, stood, tmp_path)
    assert [{k: p[k] for k in ("checkout", "branch", "from", "base", "files")} for p in patches(tmp_path)] == [
        {"checkout": str(wt), "branch": "two", "from": "made", "base": one, "files": ["two.py"]},
        {
            "checkout": None,
            "branch": "one",
            "from": "made",
            "base": git(sandbox, "rev-parse", "main"),
            "files": ["one.py"],
        },
    ]
    heads = git(sandbox, "bundle", "list-heads", str(tmp_path / "verifier" / "bases.bundle"))
    assert one in heads and git(sandbox, "rev-parse", "main") not in heads, "only the bases the candidate made"


def test_a_worktree_removed_and_added_again_on_its_branch_is_diffed_from_where_the_branch_was_made(sandbox, tmp_path):
    """The cleanup rule, then a review round (AL-217): the new worktree's HEAD reflog starts where the old one
    ended; the branch's own reflog has where it was made."""
    stood = record(sandbox)
    wt = sandbox.parent / "fix"
    git(sandbox, "worktree", "add", "-q", str(wt), "-b", "fix", "main")
    commit(wt, {"m1.py": "m = 'one'\n"}, "first life")
    git(sandbox, "worktree", "remove", str(wt))
    git(sandbox, "worktree", "add", "-q", str(wt), "fix")
    commit(wt, {"m2.py": "m = 'two'\n"}, "second life")
    pick(sandbox, stood, tmp_path)
    assert [{k: p[k] for k in ("checkout", "branch", "from", "base", "files")} for p in patches(tmp_path)] == [
        {
            "checkout": str(wt),
            "branch": "fix",
            "from": "made",
            "base": git(sandbox, "rev-parse", "main"),
            "files": ["m1.py", "m2.py"],
        },
    ]
    assert not (tmp_path / "verifier" / "bases.bundle").exists(), "its base was there before the candidate"


def labelled(tmp_path):
    return [{k: p[k] for k in ("checkout", "branch", "from", "base", "files")} for p in patches(tmp_path)]


def applies_on(home, commit_, patch, tmp_path):
    """Whether `patch` applies on a worktree at `commit_`, as the judge builds a place."""
    wt = tmp_path / f"judge-{commit_[:7]}"
    git(home, "worktree", "add", "-q", "--detach", str(wt), commit_)
    (tmp_path / "place.patch").write_text(patch)
    return (
        subprocess.run(["git", "-C", str(wt), "apply", str(tmp_path / "place.patch")], capture_output=True).returncode
        == 0
    )


def test_a_branch_the_candidate_deleted_keeps_the_tip_it_was_followed_at(sandbox, tmp_path):
    """The cleanup once its pull request merged, in a later turn: the worktree removed and `git branch -D`. `follow`,
    after each agent run, kept the branch's tip, as the driver keeps a deleted branch's for the reference."""
    stood = record(sandbox)
    wt = sandbox.parent / "fix"
    git(sandbox, "worktree", "add", "-q", str(wt), "-b", "fix", "main")
    commit(wt, {"m1.py": "m = 'fixed'\n"}, "the candidate's fix")
    follow(sandbox, tmp_path)
    git(sandbox, "worktree", "remove", str(wt))
    git(sandbox, "branch", "-q", "-D", "fix")
    pick(sandbox, stood, tmp_path)
    main = git(sandbox, "rev-parse", "main")
    assert labelled(tmp_path) == [{"checkout": None, "branch": "fix", "from": "made", "base": main, "files": ["m1.py"]}]


def test_a_patch_whose_base_had_starting_work_laid_over_it_names_a_commit_it_applies_on(sandbox, tmp_path):
    """The checkout started with the session's uncommitted b.py; the candidate made a branch there and changed b.py
    again. The patch is from the base with b.py as it started, which no commit holds: `rebuild` is one that does,
    in the bundle, for the judge."""
    stood = record(sandbox)
    feature = git(sandbox, "rev-parse", "feature")
    git(sandbox, "switch", "-q", "-c", "cand")
    (sandbox / "b.py").write_text("b = 'the candidate'\n")
    patch, _, _ = pick(sandbox, stood, tmp_path)
    (got,) = patches(tmp_path)
    assert {k: got[k] for k in ("checkout", "branch", "from", "base", "files")} == {
        "checkout": str(sandbox), "branch": "cand", "from": "made", "base": feature, "files": ["b.py"]
    }  # fmt: skip
    assert got["rebuild"] and got["rebuild"] != feature
    assert got["rebuild"] in git(sandbox, "bundle", "list-heads", str(tmp_path / "verifier" / "bases.bundle"))
    assert not applies_on(sandbox, feature, patch, tmp_path), "the base alone lacks the starting b.py"
    assert applies_on(sandbox, got["rebuild"], patch, tmp_path)


def test_a_stacked_branch_that_merged_origin_main_holds_only_its_own_work(sandbox, tmp_path):
    """`two`, made from `one`, merges origin/main: neither one's tip nor origin/main alone is where its own work
    begins, but the two merged."""
    stood = record(sandbox)
    wt = sandbox.parent / "stack"
    git(sandbox, "worktree", "add", "-q", str(wt), "-b", "one", "feature")
    one = commit(wt, {"one.py": "one\n"}, "one")
    git(wt, "switch", "-q", "-c", "two")
    commit(wt, {"two.py": "two\n"}, "two")
    git(wt, "merge", "-q", "--no-edit", "origin/main")
    pick(sandbox, stood, tmp_path)
    two = next(p for p in patches(tmp_path) if p["branch"] == "two")
    assert {k: two[k] for k in ("from", "base", "files")} == {"from": "made", "base": one, "files": ["two.py"]}
    assert applies_on(sandbox, two["rebuild"], two["patch"], tmp_path)


def test_another_repos_changes_are_patches_of_their_own_labelled_with_their_repo(sandbox, tmp_path):
    """AL-223: a study's run has every repo its session used. Each one's places are patches, labelled with the repo
    its `origin` names; a branch deleted there keeps the tip `follow` saw; the bases the candidate made there go in a
    bundle of that repo's. agent.patch, where the tests run, is still the start repo's."""
    git(sandbox, "remote", "add", "origin", "https://github.com/acme/app.git")
    web = sandbox.parent / "web"
    first = make_repo(web, {"src/agent.py": "x = 1\n"})
    git(web, "remote", "add", "origin", "https://github.com/acme/web.git")
    stood = record(sandbox, web)
    (sandbox / "a.py").write_text("a = 'home'\n")
    (web / "src" / "agent.py").write_text("x = 'edited'\n")  # another size: a same-size edit within the second hides
    (web / "src" / "new.py").write_text("n = 1\n")
    git(web, "branch", "-q", "one", "main")
    git(web, "worktree", "add", "-q", str(sandbox.parent / "web-one"), "one")
    one = commit(sandbox.parent / "web-one", {"one.py": "1\n"}, "one")
    git(web, "branch", "-q", "two", "one")
    git(web, "worktree", "add", "-q", str(sandbox.parent / "web-two"), "two")
    commit(sandbox.parent / "web-two", {"two.py": "2\n"}, "two, stacked on one")
    git(web, "worktree", "remove", str(sandbox.parent / "web-one"))
    follow(sandbox, tmp_path, web)
    git(web, "branch", "-q", "-D", "one")
    patch, work_dir, _ = pick(sandbox, stood, tmp_path)

    got = patches(tmp_path)
    assert [{k: p[k] for k in ("repo", "checkout", "branch", "from", "base", "files")} for p in got] == [
        {"repo": "acme/web", "checkout": str(web), "branch": "main", "from": "start", "base": first}
        | {"files": ["src/agent.py", "src/new.py"]},
        {"repo": "acme/web", "checkout": str(sandbox.parent / "web-two"), "branch": "two", "from": "made"}
        | {"base": one, "files": ["two.py"]},
        {"repo": "acme/app", "checkout": str(sandbox), "branch": "feature", "from": "start"}
        | {"base": git(sandbox, "rev-parse", "HEAD"), "files": ["a.py"]},
        {"repo": "acme/web", "checkout": None, "branch": "one", "from": "made", "base": first, "files": ["one.py"]},
    ], "ranked across repos as within one: the most files, then a worktree, then the deeper one"
    assert [p["file"] for p in got] == [f"patch-{i}.patch" for i in range(4)]
    assert patch == got[2]["patch"], "agent.patch is the start repo's: the tests are its"
    assert work_dir == str(sandbox)
    out = tmp_path / "verifier"
    assert (out / "bases.acme.web.bundle").exists(), "`two` is based on a commit the candidate made in acme/web"
    assert (
        subprocess.run(["git", "-C", str(web), "bundle", "verify", str(out / "bases.acme.web.bundle")]).returncode == 0
    )


def test_changed_counts_the_places_pick_would_keep_in_every_repo(sandbox, tmp_path):
    """AL-264: whether the candidate has changed anything yet, between its runs: the places `pick` keeps, its commits
    included, in every repo; never the session's own work, nor a worktree it made and left as it was."""
    web = sandbox.parent / "web"
    make_repo(web, {"w.py": "w = 1\n"})
    stood = record(sandbox, web)
    assert changed(sandbox, stood, tmp_path) == 0, "the session's uncommitted work and branches are no change"
    cand = sandbox / ".claude/worktrees/cand"
    git(sandbox, "worktree", "add", "-q", str(cand), "-b", "worktree-cand", "feature")
    assert changed(sandbox, stood, tmp_path) == 0, "a worktree made and left as it was"
    commit(cand, {"c.py": "c = 1\n"}, "the candidate's commit")
    assert changed(sandbox, stood, tmp_path) == 1, "a commit, with nothing left uncommitted"
    (web / "w.py").write_text("w = 'edited'\n")
    assert changed(sandbox, stood, tmp_path) == 2, "another repo's edit"
