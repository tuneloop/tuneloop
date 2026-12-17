"""The verifier phase (docs/internal/task-replay.md §5.5): after a cell's last agent
run, in its sandbox, the candidate's own patch (`changes.py`: what is new or
moved since the cell started, from where it stood then), the repo's tests, and
fail-on-base, which puts the candidate's tree back afterwards for the grader.
Enterprise's `gen.VERIFIER_SH`, with a test command per project (prep's,
`tests_check` reads what each left) where it had one, and but for how the patch
is found: enterprise kept the largest diff from `start` in any worktree or
branch, whoever made it.
"""

from __future__ import annotations

import io
import json
import shlex
import tarfile
from pathlib import Path

from ..sandbox import Sandbox
from . import files_check, tests_check

TIMEOUT_S = 600  # the patch's capture, on top of the test runs
RECORD_S = 600  # a tree per worktree, each file hashed once
OUT = "/logs/verifier"
CHANGES = "/tr/changes.py"
STOOD = "/tr/stood.json"
SEEN = "/tr/seen.json"  # each branch's tip after each of the candidate's runs (`follow`)
_SCRIPT = (Path(__file__).resolve().parent / "changes.py").read_bytes()


class RecordError(RuntimeError):
    """What stood before the candidate's first run could not be read: its work could not be told from the rest."""


VERIFIER_SH = r"""#!/usr/bin/env bash
set -uo pipefail
mkdir -p /logs/verifier
OUT=/logs/verifier/agent.patch
: > "$OUT"
# The tree the test stages operate on. Capture may find the work in a WORKTREE
# rather than /app, and tests must then run where the work actually is.
# TR_HOME: the checkout whose repo the candidate's work is found in (v2 replay: the
# task's checkout at its original path).
# TR_SOURCE: the checkout a home the task makes (a worktree it adds) is added from,
# for when the candidate added its worktree somewhere else; it lists that worktree.
HOME_DIR=${TR_HOME:-/app}
if [ -n "${TR_SOURCE:-}" ] && ! git -C "$HOME_DIR" rev-parse --git-dir >/dev/null 2>&1; then HOME_DIR=$TR_SOURCE; fi

# The candidate's own change (changes.py, against /tr/stood.json, what stood before its
# first run): each worktree and branch that is new or moved, diffed from where it stood,
# and of those the one with the most files changed. The mined workflow often does the
# work in a worktree (`git worktree add`, EnterWorktree from origin/main), so the
# change can be anywhere in the repo; diffing from `start` instead would credit the
# candidate with a worktree's base and with branches already in the sandbox. It writes
# a patch per place with changes (patches/, labelled in patches.json), for the grader
# and the judge, and the one with the most files again as agent.patch, with work_dir,
# where the tests run; it prints the tree agent.patch is from, which fail-on-base
# reverts the candidate's source to.
FROM=$(python3 /tr/changes.py pick "$HOME_DIR" /tr/stood.json /logs/verifier /tr/seen.json)
BEST_DIR=$(cat /logs/verifier/work_dir 2>/dev/null)
BEST_DIR=${BEST_DIR:-$HOME_DIR}
echo "$BEST_DIR" > /logs/verifier/work_dir

# shortstat derived from the chosen patch (+++/--- headers excluded), one awk pass
if [ -s "$OUT" ]; then
  awk '/^diff --git /{f++} /^\+\+\+/{next} /^---/{next} /^\+/{i++} /^-/{d++} \
       END{printf " %d file(s) changed, %d insertion(+), %d deletion(-)\n", f, i, d}' \
    "$OUT" > /logs/verifier/agent.diffstat
else
  : > /logs/verifier/agent.diffstat
fi

# Run the repo's own suites and keep their JUnit reports. Ordering is load-bearing:
# agent.patch is captured ABOVE, before anything here touches the tree, so a test
# run can never contaminate what we record as the agent's work.
# /tr/tests/<n>/: one test command per project (`command`), and its folder in the
# checkout (`workdir`, relative to its root; empty for the root). Each runs there,
# stopped at TEST_S seconds, and leaves /logs/verifier/tests/<n>/: workdir, command,
# log, exit (124 when stopped) and junit.xml (`$TR_JUNIT`) when its runner writes one.
T=/logs/verifier/tests
TEST_S=${TR_TEST_S:-600}
for d in /tr/tests/*/; do
  [ -f "$d/command" ] || continue
  n=$(basename "$d"); o="$T/$n"; mkdir -p "$o"
  cp "$d/workdir" "$d/command" "$o/"
  wd=$(cat "$d/workdir")
  ( cd "$BEST_DIR/$wd" && TR_JUNIT="$o/junit.xml" timeout -k 10 "$TEST_S" bash -c "$(cat "$d/command")" ) \
    > "$o/log" 2>&1
  echo $? > "$o/exit"
  echo "ran: $(cat "$d/command") in $BEST_DIR/$wd -> exit $(cat "$o/exit")"
done
# FAIL-ON-BASE (f2p, the candidate's OWN tests). A test that passes with the change
# AND without it does not test the change — `expect(true).toBe(true)` passes too. So
# revert only the SOURCE the candidate touched, keep its test files, and re-run just
# those tests: they must now FAIL.
#
# This MUTATES the tree, so it runs dead last — after agent.patch is captured and
# after the full-suite run above — and puts the candidate's source back when it is done
# (a replay cell's grader reads the tree next).
#
# Paths come from the CHOSEN PATCH, not from `git diff` in /app: when the work was done
# in a worktree, /app's index is empty and re-querying it would silently split zero
# files and skip the whole stage.
#
# Each new test file is re-run by the command whose folder holds it most closely (each,
# when two share that folder), named relative to it: <n>/new_tests.txt. A file no
# command's folder holds is not re-run.
if [ -d "$T" ] && [ -s "$OUT" ]; then
  cd "$BEST_DIR" || exit 0
  # test files by path: files_check's TEST_PATH, put in where this script is loaded
  sed -n 's#^diff --git a/.* b/##p' "$OUT" \
    | grep -Ei '@TEST_PATH@' > /logs/verifier/new_tests.txt || true
  sed -n 's#^diff --git a/.* b/##p' "$OUT" \
    | grep -Eiv '@TEST_PATH@' > /logs/verifier/new_src.txt || true
  holds() { [ -z "$1" ] || [ "${2#"$1"/}" != "$2" ]; }  # $1 = a folder ("" = the root), $2 = a path
  own=
  while IFS= read -r f; do
    best=-1
    for o in "$T"/*/; do
      wd=$(cat "$o/workdir"); holds "$wd" "$f" && [ "${#wd}" -gt "$best" ] && best=${#wd}
    done
    for o in "$T"/*/; do
      wd=$(cat "$o/workdir")
      if [ "${#wd}" -eq "$best" ] && holds "$wd" "$f"; then
        if [ -n "$wd" ]; then printf '%s\n' "${f#"$wd"/}"; else printf '%s\n' "$f"; fi >> "$o/new_tests.txt"
        own=1
      fi
    done
  done < /logs/verifier/new_tests.txt
  if [ -n "$own" ] && [ -s /logs/verifier/new_src.txt ]; then
    # the candidate's tree as it is now (its work is staged above; HEAD when it is all committed), to put
    # back afterwards: a grader may read the tree after this stage
    SNAP=$(git stash create 2>/dev/null); SNAP=${SNAP:-HEAD}
    # base SOURCE + candidate TESTS, one file at a time: one `git checkout base -- a b c` with a path absent at base
    # reverts nothing at all. A source file the candidate ADDED goes (it is not in base), or the tests would still
    # run against the candidate's own code and read as decorative. Base is the patch's own (FROM): a worktree made
    # from origin/main goes back to origin/main's source, not the session branch's.
    while IFS= read -r f; do
      if git cat-file -e "$FROM:$f" 2>/dev/null; then git checkout "$FROM" -- "$f" 2>/dev/null || true; else rm -f -- "$f"; fi
    done < /logs/verifier/new_src.txt
    for o in "$T"/*/; do
      [ -s "$o/new_tests.txt" ] || continue
      wd=$(cat "$o/workdir")
      files=$(while IFS= read -r f; do printf '%q ' "$f"; done < "$o/new_tests.txt")
      ( cd "$BEST_DIR/$wd" && TR_JUNIT="$o/junit-onbase.xml" timeout -k 10 "$TEST_S" \
          bash -c "$(cat "$o/command") $files" ) > "$o/onbase.log" 2>&1
      echo $? > "$o/onbase.exit"
      echo "fail-on-base: re-ran $(wc -l < "$o/new_tests.txt") test file(s) in $BEST_DIR/$wd against base source -> exit $(cat "$o/onbase.exit")"
    done
    xargs -a /logs/verifier/new_src.txt -r -n1 git checkout "$SNAP" -- 2>/dev/null || true  # the candidate's source back
  else
    echo "fail-on-base: skipped (candidate wrote no test files a command covers, or no source to revert)"
  fi
fi
echo '{"reward": 0}' > /logs/verifier/reward.json
echo 0 > /logs/verifier/reward.txt
echo "task-replay verifier: captured agent.patch (worktree-aware) + tests when configured; scored post-hoc"

""".replace("@TEST_PATH@", files_check.TEST_PATH)


def record(sb: Sandbox, home: str, user_home: str | None = None, others: list[str] = ()) -> dict:
    """What stood in the repo of `home`, the task's checkout, before the candidate's first run (`changes.py
    record`): the phase finds the candidate's work against it. Read in `user_home`, as the phase is: the
    developer's git config (a global excludes file) decides what a tree holds. `others`: the checkouts of the
    other repos the session used (AL-223), recorded too."""
    sb.put(CHANGES, _SCRIPT, mode=0o755)
    got = sb.exec(
        f"python3 {CHANGES} record {shlex.join([home, *others])}",
        timeout=RECORD_S,
        env={"HOME": user_home} if user_home else None,
    )
    try:
        stood = json.loads(got.stdout) if got.code == 0 else None
    except ValueError:
        stood = None
    if not isinstance(stood, dict):
        raise RecordError(
            f"could not record the repo before the candidate ran: {(got.stderr or got.stdout).strip()[-300:]}"
        )
    return stood


def follow(sb: Sandbox, home: str, user_home: str | None = None, others: list[str] = ()) -> None:
    """After each of the candidate's runs: each branch's tip in the repo of `home` (`changes.py follow`, into SEEN),
    so a branch it deletes in a later run (the cleanup once a pull request merged) is a place still. A failure here
    only loses that."""
    sb.exec(
        f"python3 {CHANGES} follow {shlex.quote(home)} {SEEN}" + "".join(f" {shlex.quote(o)}" for o in others),
        timeout=RECORD_S,
        env={"HOME": user_home} if user_home else None,
    )


def changed(sb: Sandbox, home: str, user_home: str | None = None, *, stood: dict) -> bool | None:
    """Between the candidate's runs: whether it has changed anything since `stood` (`changes.py changed`, the
    places the phase would keep, in every repo, its commits included); None when the count fails."""
    sb.put(CHANGES, _SCRIPT, mode=0o755)
    sb.put(STOOD, json.dumps(stood).encode())
    got = sb.exec(
        f"python3 {CHANGES} changed {shlex.quote(home)} {STOOD} {SEEN}",
        timeout=RECORD_S,
        env={"HOME": user_home} if user_home else None,
    )
    try:
        return int(got.stdout.strip()) > 0 if got.code == 0 else None
    except ValueError:
        return None


def run(sb: Sandbox, home: str, tests: list[dict], user_home: str | None = None, *, stood: dict) -> dict:
    """{exit, log, tests, diffstat, patches, files: {name: bytes}}: what the phase left in /logs/verifier, `patches`
    the labels of each place the candidate changed (`changes.py pick`; each patch is in `files` as
    `patches/<file>`). `home` is the task's checkout; `tests` its test commands ([{workdir, command}], prep's);
    `user_home` the developer's, where the session snapshot's install left the tools' caches under `~` (corepack's
    pnpm): the tests run there, as the candidate's runs did; `stood`, `record`'s."""
    sb.put("/tr/verify.sh", VERIFIER_SH.encode(), mode=0o755)
    sb.put(CHANGES, _SCRIPT, mode=0o755)
    sb.put(STOOD, json.dumps(stood).encode())
    for n, t in enumerate(tests):
        sb.put(f"/tr/tests/{n}/workdir", (t.get("workdir") or "").encode())
        sb.put(f"/tr/tests/{n}/command", t["command"].encode())
    env = {"TR_HOME": home, **({"HOME": user_home} if user_home else {})}
    # each command runs twice at most (its suite, then fail-on-base), each stopped at TEST_S
    ran = sb.exec("bash /tr/verify.sh", timeout=TIMEOUT_S + len(tests) * 2 * (tests_check.TEST_S + 15), env=env)
    files = _files(sb.get_tar(OUT))
    return {
        "exit": ran.code,
        "log": (ran.stdout + ran.stderr)[-2000:],
        "tests": bool(tests),
        "diffstat": files.get("agent.diffstat", b"").decode(errors="replace").strip(),
        "patches": _labels(files.get("patches.json")),
        "files": files,
    }


def _labels(data: bytes | None) -> list[dict]:
    try:
        got = json.loads(data) if data else []
    except ValueError:
        return []
    return [p for p in got if isinstance(p, dict)] if isinstance(got, list) else []


def _files(tar: bytes) -> dict[str, bytes]:
    out = {}
    if not tar:
        return out
    with tarfile.open(fileobj=io.BytesIO(tar)) as t:
        for m in t:
            if m.isfile():
                out[m.name.removeprefix("./")] = t.extractfile(m).read()
    return out
