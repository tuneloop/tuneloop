"""The verifier phase (docs/task-replay.md §5.5): after a cell's last agent
run, in its sandbox, the candidate's patch from `start` across every checkout
and worktree, the repo's tests, and fail-on-base, which puts the candidate's
tree back afterwards for the grader. Enterprise's `gen.VERIFIER_SH`, as it is.
"""

from __future__ import annotations

import io
import tarfile

from ..sandbox import Sandbox

TIMEOUT_S = 1800
OUT = "/logs/verifier"


VERIFIER_SH = r"""#!/usr/bin/env bash
set -uo pipefail
mkdir -p /logs/verifier
OUT=/logs/verifier/agent.patch
: > "$OUT"
# The tree the test stages operate on. Capture may find the work in a WORKTREE
# rather than /app, and tests must then run where the work actually is.
# TR_HOME/TR_BASE: the checkout and the ref the candidate's work is diffed from
# (v2 replay: the task's checkout at its original path, and `start`, base + overlay).
# TR_SOURCE: the checkout a home the task makes (a worktree it adds) is added from,
# for when the candidate added its worktree somewhere else; it lists that worktree.
HOME_DIR=${TR_HOME:-/app}
if [ -n "${TR_SOURCE:-}" ] && ! git -C "$HOME_DIR" rev-parse --git-dir >/dev/null 2>&1; then HOME_DIR=$TR_SOURCE; fi
BASE=${TR_BASE:-base}
BEST_DIR="$HOME_DIR"

# Worktree-aware diff capture (B3). The mined workflow often runs `git worktree add
# /tmp/... -b <branch>` and does the work OUTSIDE /app, so a plain `git diff base` in
# /app comes up empty and the change is lost (scored 0). Worktrees and branches share
# /app's object store and the `base` tag, so we can recover the work from any of them:
#   1) stage + diff `base` in EVERY worktree (including /app);
#   2) diff `base` against every non-base branch tip (catches committed work whose
#      worktree was removed);
# and keep the largest non-empty diff. Still a clean, GT-comparable git diff.
if git -C "$HOME_DIR" rev-parse --git-dir >/dev/null 2>&1; then
  tmpd=$(mktemp -d)
  best=0
  consider() {  # $1 = candidate patch file, $2 = the dir it came from ("" = a branch)
    local n; n=$(grep -cE '^[+-]' "$1" 2>/dev/null || true)
    if [ "${n:-0}" -gt "$best" ]; then
      best="$n"; cp "$1" "$OUT"
      [ -n "${2:-}" ] && BEST_DIR="$2"
    fi
  }
  while read -r kind path _rest; do
    [ "$kind" = "worktree" ] && [ -d "$path" ] || continue
    git -C "$path" add -A 2>/dev/null || true
    git -C "$path" diff --cached "$BASE" > "$tmpd/c" 2>/dev/null || true
    consider "$tmpd/c" "$path"
  done < <(git -C "$HOME_DIR" worktree list --porcelain 2>/dev/null)
  # a branch some worktree has checked out is covered above; one whose tip the start
  # already contains holds no work (diffing to it would read as undoing the start)
  checked_out=$(git -C "$HOME_DIR" worktree list --porcelain 2>/dev/null | sed -n 's#^branch refs/heads/##p')
  while read -r br; do
    [ -n "$br" ] || continue
    printf '%s\n' "$checked_out" | grep -qxF "$br" && continue
    git -C "$HOME_DIR" merge-base --is-ancestor "$br" "$BASE" 2>/dev/null && continue
    git -C "$HOME_DIR" diff "$BASE" "$br" > "$tmpd/c" 2>/dev/null || true
    consider "$tmpd/c" ""
  done < <(git -C "$HOME_DIR" for-each-ref --format='%(refname:short)' refs/heads 2>/dev/null)
fi
echo "$BEST_DIR" > /logs/verifier/work_dir

# shortstat derived from the chosen patch (+++/--- headers excluded), one awk pass
if [ -s "$OUT" ]; then
  awk '/^diff --git /{f++} /^\+\+\+/{next} /^---/{next} /^\+/{i++} /^-/{d++} \
       END{printf " %d file(s) changed, %d insertion(+), %d deletion(-)\n", f, i, d}' \
    "$OUT" > /logs/verifier/agent.diffstat
else
  : > /logs/verifier/agent.diffstat
fi

# Run the repo's own suite and keep the JUnit report. Ordering is load-bearing:
# agent.patch is captured ABOVE, before anything here touches the tree, so a test
# run can never contaminate what we record as the agent's work.
if [ -n "${TR_TEST_CMD:-}" ]; then
  cd "$BEST_DIR" && ( eval "$TR_TEST_CMD" ) > /logs/verifier/tests.log 2>&1
  echo $? > /logs/verifier/tests.exit
  echo "ran: $TR_TEST_CMD in $BEST_DIR -> exit $(cat /logs/verifier/tests.exit)"
fi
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
if [ -n "${TR_TEST_CMD:-}" ] && [ -s "$OUT" ]; then
  cd "$BEST_DIR" || exit 0
  sed -n 's#^diff --git a/.* b/##p' "$OUT" \
    | grep -Ei '(\.|/)(test|spec)s?(\.|/)|(^|/)tests?/' > /logs/verifier/new_tests.txt || true
  sed -n 's#^diff --git a/.* b/##p' "$OUT" \
    | grep -Eiv '(\.|/)(test|spec)s?(\.|/)|(^|/)tests?/' > /logs/verifier/new_src.txt || true
  if [ -s /logs/verifier/new_tests.txt ] && [ -s /logs/verifier/new_src.txt ]; then
    # the candidate's tree as it is now (its work is staged above; HEAD when it is all committed), to put
    # back afterwards: a grader may read the tree after this stage
    SNAP=$(git stash create 2>/dev/null); SNAP=${SNAP:-HEAD}
    # base SOURCE + candidate TESTS, one file at a time: one `git checkout base -- a b c` with a path absent at base
    # reverts nothing at all. A source file the candidate ADDED goes (it is not in base), or the tests would still
    # run against the candidate's own code and read as decorative.
    while IFS= read -r f; do
      if git cat-file -e "$BASE:$f" 2>/dev/null; then git checkout "$BASE" -- "$f" 2>/dev/null || true; else rm -f -- "$f"; fi
    done < /logs/verifier/new_src.txt
    CMD=$(printf '%s' "$TR_TEST_CMD" | sed 's#/logs/verifier/junit.xml#/logs/verifier/junit-onbase.xml#')
    # shellcheck disable=SC2046
    ( eval "$CMD $(tr '\n' ' ' < /logs/verifier/new_tests.txt)" ) \
      > /logs/verifier/tests-onbase.log 2>&1
    echo $? > /logs/verifier/tests-onbase.exit
    echo "fail-on-base: re-ran $(wc -l < /logs/verifier/new_tests.txt) test file(s) against base source -> exit $(cat /logs/verifier/tests-onbase.exit)"
    xargs -a /logs/verifier/new_src.txt -r -n1 git checkout "$SNAP" -- 2>/dev/null || true  # the candidate's source back
  else
    echo "fail-on-base: skipped (candidate wrote no test files, or no source to revert)"
  fi
fi
echo '{"reward": 0}' > /logs/verifier/reward.json
echo 0 > /logs/verifier/reward.txt
echo "task-replay verifier: captured agent.patch (worktree-aware) + tests when configured; scored post-hoc"

"""


def run(sb: Sandbox, home: str, test_cmd: str | None, user_home: str | None = None) -> dict:
    """{exit, log, tests, diffstat, files: {name: bytes}}: what the phase left in /logs/verifier. `home` is the
    task's checkout; `user_home` the developer's, where the session snapshot's install left the tools' caches
    under `~` (corepack's pnpm): the tests run there, as the candidate's runs did."""
    sb.put("/tr/verify.sh", VERIFIER_SH.encode(), mode=0o755)
    env = {
        "TR_HOME": home,
        "TR_BASE": "start",
        **({"TR_TEST_CMD": test_cmd} if test_cmd else {}),
        **({"HOME": user_home} if user_home else {}),
    }
    ran = sb.exec("bash /tr/verify.sh", timeout=TIMEOUT_S, env=env)
    files = _files(sb.get_tar(OUT))
    return {
        "exit": ran.code,
        "log": (ran.stdout + ran.stderr)[-2000:],
        "tests": bool(test_cmd),
        "diffstat": files.get("agent.diffstat", b"").decode(errors="replace").strip(),
        "files": files,
    }


def _files(tar: bytes) -> dict[str, bytes]:
    out = {}
    if not tar:
        return out
    with tarfile.open(fileobj=io.BytesIO(tar)) as t:
        for m in t:
            if m.isfile():
                out[m.name.removeprefix("./")] = t.extractfile(m).read()
    return out
