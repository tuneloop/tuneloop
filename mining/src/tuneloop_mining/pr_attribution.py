"""Content match (docs/internal/artifacts.md §6): one merged PR in, its line-provenance ledger out. Ported from enterprise's
`apps/worker/src/pr-attribution.ts` (design in its `docs/plans/pr-attribution.md`).

The PR's net change is matched against the references of its committers' sessions (`session_reference_lines`, §5),
and each line goes to at most one session:

  1. net-new: a line the PR adds that its file already held at the base (moved, re-indented, duplicated, reverted)
     is not new content, and counts for no one
  2. timeline gate: a session's claim on a line needs the line's step before the merge; an unknown time is kept
  3. exclusive assignment: the PR author's session first, then the earliest edit, then the session id
  4. evidence floor, iterated: a session left with fewer than MIN_MATCHED lines is pruned and its lines go to the
     next candidate, until it is stable; CONF_THRESHOLD then gates the links no tool call made

Removed lines are matched against the references' removed side, so a cleanup a session made earns it credit.
Everything is recomputed whole each run, so a run again converges.

**Ours, not enterprise's:** the PR's side comes from the organization's mirror (`mirror.py`), not the App's API: the
three-dot diff of its head against the base it merged into, and that base's blobs, which git names in full. So no
file's base is ever out of reach, as one was when GitHub abbreviated it. Its committers come from the PR's commits as
the control plane's poll recorded them (`pr_commits`). A line's time is that of the step that last wrote it, where
enterprise's index took the first. And a line in a session's reference that none of its own steps wrote (git brought
it in) is no candidate: it would take the session's start as its time, which beats its real author's edit.
"""

from __future__ import annotations

import math
import re
from collections.abc import Callable
from dataclasses import dataclass

from . import pr_attribution_db as db
from .lines import is_generated, line_hash, meaningful
from .mirror import Mirror, Mirrors

# Bump to make every stored rollup due again (`pr_attributions.version`).
ATTRIBUTION_VERSION = 2  # 2: a line no step of the session's wrote is no candidate
# Evidence floor: a session must hold at least this many assigned lines of a PR for its claim to stand (a share from
# one or two lines is coincidence).
MIN_MATCHED = 3
# Precision gate for inferred links only: the session must account for at least this share of the PR's change.
CONF_THRESHOLD = 0.1

# A GitHub privacy email embeds the login: `12345+login@` (new) or `login@` (old).
_NOREPLY = re.compile(r"^(?:[0-9]+\+)?([^@]+)@users\.noreply\.github\.com$", re.IGNORECASE)
_NO_BLOB = re.compile(r"^0+$")


class AttributionError(Exception):
    """The run couldn't finish: kept on the PR's row, and tried again once its claim lapses."""


class MirrorLacksPR(AttributionError):
    """The mirror hasn't fetched what the PR needs yet; a later sync does, so the try costs no attempt."""


@dataclass
class DiffFile:
    """One file of a unified diff: its +/- lines, and its pre-image blob from the `index` header (None: unknown;
    all zeros: new at the base)."""

    path: str
    added: list[str]
    removed: list[str]
    old_blob: str | None


def attribute_one(conn, job: db.Job, mirrors_of: Callable[[str], Mirrors]) -> str:
    """A claimed PR attributed (`attribute`), against the mirrors `mirrors_of` gives for its organization. A failure
    is kept on its row and tried again once the claim lapses; a log line either way."""
    name = f"pr attribution {job.org_id} {job.repo_owner}/{job.repo_name}#{job.number}"
    try:
        return f"{name}: {attribute(conn, job, mirrors_of(job.org_id))}"
    except MirrorLacksPR as e:
        db.fail(conn, job, str(e), spend=False, version=ATTRIBUTION_VERSION)
        return f"{name}: waiting ({e})"
    except Exception as e:  # one PR's failure is said and kept, not the end of the others
        why = f"{type(e).__name__}: {e}"[:500]
        db.fail(conn, job, why, version=ATTRIBUTION_VERSION)
        return f"{name}: failed ({why})"


def attribute(conn, job: db.Job, mirrors: Mirrors) -> str:
    """The PR's lines, matched to its committers' sessions and written (`db.save`). Raises MirrorLacksPR when the
    mirror hasn't what the PR needs yet, AttributionError when the PR can't be read; nothing is written then, and an
    earlier run's result stands. A PR with no candidates still gets its real, all-human result."""
    pr = db.pull_request(conn, job)
    if pr is None or pr.state != "merged":
        raise AttributionError("the PR is no longer a merged one")

    # Committers -> candidate users. The PR's author may have committed nothing (it opened someone else's branch)
    # but is still the first candidate.
    users = db.users(conn, job.org_id)
    identities, author = committers(pr, db.commits(conn, job))
    candidates = resolve_committers(users, identities)
    author_user = resolve_git_user(users, *author) if pr.author_login else None

    files, degraded, base = pr_side(mirrors, pr)
    lines, base_degraded = pr_lines(files, base)
    hits = (
        db.reference_lines(
            conn, job.org_id, pr.repo_owner, pr.repo_name, sorted(candidates), sorted({p for p, _, _ in lines})
        )
        if candidates and lines
        else []
    )
    assigned = assign_lines(lines, hits, author_user, pr.merged_at)
    credited = {x.session_id for x in assigned if x.session_id}
    shares = compute_shares(
        assigned, db.explicit(conn, job.org_id, pr.artifact_id), db.block_counts(conn, job.org_id, credited)
    )
    if not db.save(conn, job, pr, ATTRIBUTION_VERSION, assigned, degraded or base_degraded, shares):
        return "lost its claim"
    n = sum(1 for x in assigned if x.session_id)
    note = " (degraded: its base was read from its branch)" if degraded else ""
    note = note or (" (degraded: a file's base could not be read)" if base_degraded else "")
    return f"{n}/{len(assigned)} lines across {len(shares)} session(s){note}"


# ---- committer -> user ----------------------------------------------------------


def committers(pr: db.PullRequest, commits: list[db.Commit]) -> tuple[list[tuple], tuple]:
    """The PR's identities as (login, email): each commit's author and committer, then the PR's author. The author is
    paired with the email of a commit of theirs, so they resolve as an email does too (enterprise's
    `authorIdentity`). Returns (identities, the author's)."""
    out = []
    for c in commits:
        out.append((c.author_login, c.author_email))
        out.append((c.committer_login, c.committer_email))
    email = next((c.author_email for c in commits if c.author_login and c.author_login == pr.author_login), None)
    author = (pr.author_login, email)
    if pr.author_login:
        out.append(author)
    return out, author


def resolve_git_user(users: list[db.User], login: str | None, email: str | None) -> str | None:
    """The member a git identity is (enterprise's `resolveGitUser`), the first way that finds one:

      1. their commit identity is a username, and GitHub resolved the commit to that login
      2. their commit identity is this email
      3. they have none, and this is their sign-in email
      4. their commit identity is a username, and this is its GitHub noreply address

    Enterprise's 1 and 4 read a GitHub login it kept for each user, and its 2 the emails its upload hook saw; the
    profile field stands in for both (docs/internal/artifacts.md §6). Of two members found the same way, the first by id. None
    when nothing matches: a missing identity under-claims, never mis-claims."""
    login = (login or "").strip().lower() or None
    email = (email or "").strip().lower() or None
    by_name = lambda name: next(
        (u.id for u in users if u.identity and "@" not in u.identity and u.identity == name), None
    )
    found = by_name(login) if login else None
    if not found and email:
        found = next((u.id for u in users if u.identity and "@" in u.identity and u.identity == email), None)
    if not found and email:
        found = next((u.id for u in users if not u.identity and u.email.lower() == email), None)
    if not found and email and (m := _NOREPLY.match(email)):
        found = by_name(m.group(1).lower())
    return found


def resolve_committers(users: list[db.User], identities) -> set[str]:
    """The members the PR's identities resolve to: whose sessions are its candidates. One nobody resolves adds none."""
    return {u for login, email in identities if (u := resolve_git_user(users, login, email))}


# ---- the PR's side, from the mirror --------------------------------------------------


def pr_side(mirrors: Mirrors, pr: db.PullRequest) -> tuple[list[DiffFile], bool, Callable[[str], list[str] | None]]:
    """The PR's three-dot diff, as GitHub shows it: its head against the merge base of its head and the base it merged
    into, with renames followed and each pre-image blob named in full. Returns (files, degraded, its base's blob
    contents by sha).

    The base it merged into is the base commit GitHub records for it (`base.sha`: the base branch's tip as the PR
    merged), as enterprise's is. With none recorded, it is the base branch as it stood when the PR opened, and the
    result is marked degraded: what the base gained since and the PR's branch merged in reads as the PR's."""
    repo = f"{pr.repo_owner}/{pr.repo_name}"
    mirror = mirrors.named(repo)
    if mirror is None:
        raise MirrorLacksPR(f"there is no mirror of {repo} yet")
    pull_head = f"refs/pull/{pr.number}/head"
    head = mirror.full_sha(pr.head_sha) if pr.head_sha else mirror.full_sha(pull_head)
    if head is None:
        what = f"its head {pr.head_sha[:12]}" if pr.head_sha else pull_head
        raise MirrorLacksPR(f"the mirror of {repo} lacks {what}: the next sync fetches it")
    onto = mirror.full_sha(pr.base_sha) if pr.base_sha else None
    if pr.base_sha and onto is None:
        raise MirrorLacksPR(f"the mirror of {repo} lacks its base commit {pr.base_sha[:12]}: the next sync fetches it")
    degraded = onto is None
    opened = pr.opened_at or pr.merged_at
    if onto is None and pr.base_ref and opened:
        onto = mirrors.tip_at(mirror, pr.base_ref, opened.timestamp())
    if onto is None:
        raise AttributionError(f"the mirror of {repo} has neither its base commit nor its base branch to diff against")
    base = mirror.git("merge-base", head, onto).strip()
    if not base:
        raise AttributionError(f"{head[:12]} and {onto[:12]} have no merge base in the mirror of {repo}")
    diff = mirror.run(
        *("-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv"),
        *("--src-prefix=a/", "--dst-prefix=b/", "--full-index", "--find-renames", "--unified=0", base, head),
        text=False,
    )
    if diff.returncode:
        raise AttributionError(f"git could not diff {repo}#{pr.number}: {diff.stderr.decode(errors='replace')[-300:]}")
    files = parse_unified_diff(diff.stdout.decode("utf-8", "replace"))
    blobs = _blobs(mirror, sorted({f.old_blob for f in files if f.old_blob and not _NO_BLOB.match(f.old_blob)}))
    return files, degraded, blobs.get


def _blobs(mirror: Mirror, shas: list[str]) -> dict[str, list[str]]:
    """{sha: its content's lines} for each blob the mirror can read, in one batch. One it can't is left out."""
    if not shas:
        return {}
    r = mirror.run("cat-file", "--batch", input="".join(f"{s}\n" for s in shas).encode(), text=False)
    out, data, at = {}, r.stdout, 0
    for sha in shas:
        end = data.find(b"\n", at)
        if end < 0:
            break
        header = data[at:end].split()
        at = end + 1
        if len(header) != 3 or header[1] != b"blob":
            continue  # `<sha> missing`
        size = int(header[2])
        out[sha] = data[at : at + size].decode("utf-8", "replace").split("\n")
        at += size + 1
    return out


def pr_lines(files: list[DiffFile], base: Callable[[str], list[str] | None]) -> tuple[list[tuple[str, str, str]], bool]:
    """The PR's attributable lines as (path, normalized line, side): its meaningful net-new added lines, each file's
    once, and its meaningful removed lines, each file's once. Generated files are left out. An added line its file
    held at the base, or that the file also removes, is not new. Returns (lines, degraded): degraded when a modified
    file's base could not be read, so only its removed lines ruled out what was there."""
    out, degraded = [], False
    for f in files:
        if is_generated(f.path):
            continue
        removed = meaningful(f.removed)
        excluded = set(removed)
        if f.old_blob:
            content = [] if _NO_BLOB.match(f.old_blob) else base(f.old_blob)  # all zeros: the file is new
            if content is not None:
                excluded.update(meaningful(content))
            else:
                degraded = True
        out.extend((f.path, line, "added") for line in dict.fromkeys(meaningful(f.added)) if line not in excluded)
        # The removed side has no base question: a removed line was there by definition.
        out.extend((f.path, line, "removed") for line in dict.fromkeys(removed))
    return out, degraded


def parse_unified_diff(diff: str) -> list[DiffFile]:
    """A unified diff's per-file +/- lines and pre-image blob (enterprise's `parseUnifiedDiff`, ported from its OSS
    matcher): a deleted file's lines go nowhere, and a changed line whose content starts `++` or `--` is not taken
    for a header, which ends ` a/`, ` b/` or `/dev/null`. Unlike enterprise's, a path holding a space is read
    without the tab git ends it with."""
    by_file: dict[str, DiffFile] = {}
    cur: DiffFile | None = None
    pending: str | None = None  # `index` comes before `+++ b/`
    for line in diff.split("\n"):
        if m := re.match(r"^\+\+\+ b/(.+)$", line):
            cur = None
            path = m.group(1).removesuffix("\t")  # git ends a path holding a space with a tab, for patch(1)
            if path != "/dev/null":
                cur = by_file.setdefault(path, DiffFile(path, [], [], None))
                cur.old_blob = cur.old_blob or pending
            pending = None
            continue
        if line.startswith("diff --git"):
            cur, pending = None, None  # a deleted file's lines must not leak into the file before
            continue
        if m := re.match(r"^index ([0-9a-f]+)\.\.[0-9a-f]+", line):
            pending = m.group(1)
            continue
        if re.match(r"^--- (a/|/dev/null)", line) or line.startswith("@@"):
            continue
        if cur and line.startswith("+") and not re.match(r"^\+\+\+ (b/|/dev/null)", line):
            cur.added.append(line[1:])
        elif cur and line.startswith("-"):
            cur.removed.append(line[1:])
    return list(by_file.values())


# ---- assignment ------------------------------------------------------------------


def assign_lines(pr_lines, hits: list[db.Hit], author_user: str | None, merged_at) -> list[db.Line]:
    """Each PR line to at most one session (enterprise's `assignLines`), with the iterated evidence floor. Pure:
    everything it needs arrives as data."""
    # (path, hash, side) -> qualifying candidates, timeline-gated. Hits are only path-scoped by the lookup, so only
    # the lines the PR holds count: else a session's unrelated edits in the same files would count toward the floor.
    in_pr = {(p, line_hash(text), side) for p, text, side in pr_lines}
    by_line: dict[tuple, list[db.Hit]] = {}
    for h in hits:
        key = (h.path, h.line_hash, h.side)
        if key not in in_pr:
            continue
        # Strictly before the merge: an edit at or after it can't have shipped in it. Unknown on either side keeps it.
        if h.ts is not None and merged_at is not None and h.ts >= merged_at:
            continue
        by_line.setdefault(key, []).append(h)

    # The PR author's own session wins a contested line, then the earliest edit (an unknown time last), then the
    # session id, for the same answer every run. A session's copies of a line rank by their own times.
    def rank(h: db.Hit):
        return (0 if h.user_id and h.user_id == author_user else 1, h.ts is None, h.ts, h.session_id)

    # Phase 1, potential: a session with fewer qualifying lines than MIN_MATCHED can never clear the floor however
    # the contested lines fall. Pruned up front, so an unwinnable author claim (the author touched 2 lines of a PR
    # someone else's session wrote) does not starve the session that holds the evidence.
    potential: dict[str, int] = {}
    for candidates in by_line.values():
        for sid in {c.session_id for c in candidates}:
            potential[sid] = potential.get(sid, 0) + 1
    pruned = {sid for sid, n in potential.items() if n < MIN_MATCHED}

    # Phase 2, on the actual assignment: prune ONE weakest below-floor session a round (fewest assigned, then id) and
    # reflow its lines. Pruning all at once could drop a runner-up the reflow would have lifted over the floor. Each
    # round removes a session, so it ends.
    while True:
        counts: dict[str, int] = {}
        winners: dict[tuple, db.Hit] = {}
        for key, candidates in by_line.items():
            alive = [c for c in candidates if c.session_id not in pruned]
            if not alive:
                continue
            w = min(alive, key=rank)
            winners[key] = w
            counts[w.session_id] = counts.get(w.session_id, 0) + 1
        below = sorted((n, sid) for sid, n in counts.items() if n < MIN_MATCHED)
        if not below:
            break
        pruned.add(below[0][1])

    out = []
    for path, text, side in pr_lines:
        h = line_hash(text)
        w = winners.get((path, h, side))
        out.append(
            db.Line(
                path,
                h,
                side,
                w.session_id if w else None,
                w.user_id if w else None,
                w.ts if w else None,
                w.block_idx if w else None,
            )
        )
    return out


def compute_shares(lines: list[db.Line], explicit: set[str], block_counts: dict[str, int]) -> list[db.Share]:
    """Each credited session's share of the PR's attributable lines (enterprise's `computeShares`), CONF_THRESHOLD
    gating the inferred ones: a session a tool call linked to the PR (`explicit`) is certain to have worked on it,
    and keeps any share. Each carries the blocks whose spend the PR claims (`attribute_blocks`). Largest first."""
    if not lines:
        return []
    per: dict[str, tuple[str | None, int, list[int]]] = {}
    for x in lines:
        if not x.session_id:
            continue
        user, n, blocks = per.get(x.session_id, (x.user_id, 0, []))
        per[x.session_id] = (user, n + 1, [*blocks, x.block_idx] if x.block_idx is not None else blocks)
    out = []
    for sid, (user, n, blocks) in per.items():
        inferred = sid not in explicit
        share = n / len(lines)
        if inferred and share < CONF_THRESHOLD:
            continue
        out.append(db.Share(sid, user, share, inferred, attribute_blocks(blocks, block_counts.get(sid, 0))))
    return sorted(out, key=lambda s: (-s.share, s.session_id))


def attribute_blocks(matched: list[int], total_blocks: int) -> list[int]:
    """The blocks of a session whose spend the PR claims (enterprise's `attributeBlocks`): the densest cluster of the
    blocks holding lines the PR shipped, filled whole, since its internal gaps were part of producing the same change.
    The matched blocks split into runs wherever two are more than `gap` apart (usually another PR's work), and the
    run with the most matched blocks wins, the earliest on a tie: a sparse wide run filled by span alone would
    over-claim. `gap` scales to the session's size: 2 when tiny, about 10% when large."""
    if not matched:
        return []
    asc = sorted(set(matched))
    if len(asc) == 1:
        return [asc[0]]
    gap = max(2, math.ceil(total_blocks * 0.1))
    best_start = best_end = best_count = run_start = 0
    for i in range(1, len(asc) + 1):
        if i < len(asc) and asc[i] - asc[i - 1] <= gap:
            continue
        if i - run_start > best_count:
            best_count, best_start, best_end = i - run_start, run_start, i - 1
        run_start = i
    return list(range(asc[best_start], asc[best_end] + 1))
