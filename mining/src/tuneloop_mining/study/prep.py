"""A kept session's prep (docs/internal/studies.md, "From a kept session to its runs"):
what its runs read, made once per prep version for every study that runs it.

It is a frozen task's two halves (`replay/task.py`), built from what already
exists rather than a pipeline of its own:

- the session snapshot, made as task mining makes one (`image.session_snapshot`,
  shared through `tr_session_snapshots`): the repo at the session's start;
- `draft.draft` over the whole main thread, from its first turn to its last,
  against that snapshot: the first message, the simulated user's script of every
  later message, and the environment agent's captured calls. The session's calls
  are classified first, and kept per session (`db.findings`);
- `freeze.halves` over that spec, with no verification: there is no verifier,
  and a run guesses its test command from the checkout (`replay/prep.py`);
- its reference (`reference`): the whole main thread replayed by the driver
  from the session snapshot, as a task's own calls are (`snapshot.py`), with
  nothing before it. What its calls changed is what a run is graded against.
  The gates that drop a task are flags here: the session is kept whatever
  they say, so we learn how often each happens;
- its decision list (`decisions.py`): the developer's choices, extracted by
  the mining model from the session's conversation, which every run is graded
  against too.

There is no task snapshot: a run starts where the session did, and its
candidate makes its own worktrees, branches and commits.

The orchestration is `worker.prep_one`, beside the task stages, since it needs
the worker's mirrors, sandbox provider and mining model.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import threading
import time
from collections.abc import Callable
from functools import cache

from .. import image, snapshot
from ..blobs import Blobs
from ..draft import DRAFT_VERSION, Candidate, Snapshot
from ..freeze import halves as frozen_halves
from ..mirror import Mirror
from ..plan import build_plan, unix_of
from ..replay import cell as cell_mod
from ..replay import instructions as replay_instructions
from ..session import Document, SpanError
from ..spec import TaskSpec
from ..start import Checkout, Others

# 2: the session's reference, replayed, with its gates as flags; 3: the decision list; 4: a background task's event
# opens no turn; 5: branches GitHub deleted before a sync saw them, from their pull requests, in the snapshot, and
# refs it still lacks flagged (`missing_ref`); 6: a patch per branch, from where the session's own commits on it
# begin, each fetch at its own call's time, and how much of its branches on GitHub it holds (`uncovered`); 7: the
# images and files the developer sent, from their requests; 8: the other mirrored repos the session used, each a
# checkout of its own (AL-223), and the ones no mirror holds flagged (`unmirrored_repo`); 9: the worktrees of the
# start's repo that were there before the session (a sibling `../repo-x`), each a worktree in the snapshot, and one
# the session made no longer flagged (AL-230); 10: coverage reads each branch by the names the session pushed it as
# (AL-229); 11: each captured call names the outside programs it ran, which get stand-ins on a run's PATH (AL-236);
# 12: a folder the shell expands (`git -C $w`) names no repo, so it's no longer flagged `unmirrored_repo` (AL-234);
# 13: the reads of a file in a checkout that git lacks (a gitignored handoff) are recorded, and one read whole is in
# the reference's start, as in every run's (AL-235); 15: a worktree inside the start's checkout under a folder git
# ignores (`.claude/worktrees/x`) no longer fails the session snapshot, so a session the cap left failed at an earlier
# version is prepped again (AL-241); 16: none of those files in a worktree the session made, which its own
# `git worktree add` then found already there (AL-242); 17: a relative folder goes from where Claude Code's shell
# stood after the calls before, so a `cd ..` from a worktree's subfolder no longer flags `unmirrored_repo`, and a
# result that only quotes "Shell cwd was reset to" moves no shell in the reference (AL-244); 18: the instruction files
# Claude Code loaded at the start (the user's CLAUDE.md, the auto-memory index), from the first request, which every
# run lays in (AL-269); 19: a Claude Code line's `cd`s move the replay's shell only when the line exits 0 and is the
# main thread's (also where the session's other repos are looked for), its zsh keeps `nomatch` on as Claude Code's
# does (AL-273), and a relative EnterWorktree path goes from where the shell stands (AL-246).
VERSION = 19

# A prep's steps, in the order it takes them (`Steps`), each as its log lines name it.
STEPS = {
    "snapshot": "session snapshot",
    "classify": "call classification",
    "draft": "draft",
    "reference": "reference replay",
    "decisions": "decision list",
}


class Steps:
    """What a developer sees of a prep while it runs (docs/internal/studies.md, "A prep's progress"; AL-274): the step it is
    on, written for its study's page as `{step, since}` as each starts and then every `PROGRESS_S` while `ticking`,
    changed or not, as a run's progress is (`cell.Progress`); and in the worker's log, each step as it finishes,
    with how long it took, and a failure with the step it was in. A write that fails is left for the next, never
    the prep's error."""

    def __init__(
        self,
        name: str,
        write: Callable[[dict], None] | None = None,
        clock: Callable[[], float] = time.time,
        log: Callable[[str], None] | None = None,
    ):
        self._name, self._write, self._clock = name, write, clock
        self._log = log or (lambda line: print(line, flush=True))
        self._lock = threading.Lock()
        self._step: str | None = None
        self._since = 0.0

    def step(self, step: str) -> None:
        """`step` begun: the one before it logged as done, and this one written at once."""
        self.done()
        with self._lock:  # never a step without its own start in what the timer writes
            self._step, self._since = step, self._clock()
        self.write()

    def done(self) -> None:
        """The step it is on finished: logged with how long it took."""
        with self._lock:
            step, self._step = self._step, None
        if step:
            self._log(f"{self._name}: {STEPS[step]} took {self._clock() - self._since:.1f}s")

    def failed(self, why: str) -> str:
        """The line a failure is logged as: the step it was in, and how long into it."""
        where = f" in the {STEPS[self._step]} after {self._clock() - self._since:.1f}s" if self._step else ""
        return f"{self._name}: failed{where} ({why[:200]})"

    def write(self) -> None:
        if self._write is None:
            return
        with self._lock:  # one write at a time, so the timer's never lands after a newer step's
            if self._step is None:
                return
            try:
                self._write({"step": self._step, "since": self._since})
            except Exception as e:  # its study's page a beat behind, never the prep's error
                print(f"progress not written: {type(e).__name__}: {e}"[:300], flush=True)

    def ticking(self, every: float = cell_mod.PROGRESS_S):
        """Written now, then every `every` until the block ends."""
        return cell_mod.beating(self.write, every, self)


def task_id(session_id: str) -> str:
    """The id a session's runs read their prep under: as a frozen task's, so the
    cell's per-task tables (its tests and baseline, the environment agent's
    decisions) serve every run of the session unchanged."""
    return f"ses:{session_id}"


def candidate(doc: Document, openings: set[str], session_id: str) -> Candidate:
    """The whole main thread, as one span for `draft.draft`."""
    turns = doc.turns(openings)
    if not turns:
        raise SpanError("the session's main thread has no turns")
    return Candidate(session_id, "main", turns[0].request_id, turns[-1].request_id, "", len(turns), {})


def snapshot_of(doc: Document, key: str, repo: str, root: str, others: list[Checkout] = ()) -> Snapshot:
    """The session snapshot as drafting reads it: the start's checkout and the
    session's other repos' (AL-223), each at its start, since nothing ran
    before the session's first turn."""
    cwd = (doc.git.get("start") or {}).get("cwd") or doc.project.get("cwd") or root
    return Snapshot(key, repo, root, cwd, {"checkouts": checkouts_of(others)}, None, None)


def untracked_of(start: Checkout, others: list[Checkout] = (), made: list[str] = ()) -> Callable[[str], bool]:
    """Whether git lacks a file in one of the session's checkouts (the deepest
    that holds it) at the commit it started on: a gitignored handoff, which a
    snapshot made from git doesn't hold (AL-235). A commit its mirror lacks
    says no: what git holds there is not known. So does a worktree the session
    made (`made`, `start.others`), though inside a checkout whose git lacks it
    (`.claude/worktrees/x`): it had no start, and its `git worktree add`
    needs the folder not there yet (AL-242). Trees only, which a partial clone
    holds whole."""
    roots = [(c.path.rstrip("/"), c.commit, c.mirror or start.mirror) for c in (start, *others)]
    roots += [(d.rstrip("/"), None, None) for d in made]

    @cache
    def untracked(path: str) -> bool:
        inside = [r for r in roots if path.startswith(r[0] + "/")]
        if not inside:
            return False
        root, commit, mirror = max(inside, key=lambda r: len(r[0]))
        if mirror is None or not mirror.full_sha(commit):
            return False
        return not mirror.git("ls-tree", commit, "--", path[len(root) + 1 :]).strip()

    return untracked


def checkouts_of(others: list[Checkout]) -> dict[str, dict]:
    """The other repos' checkouts as a starting state names them: {path: {base, repo}}."""
    return {o.path: {"base": o.commit, "repo": o.repo} for o in others}


def halves(
    spec: TaskSpec,
    raw: dict,
    openings: set[str],
    *,
    provider: str,
    ref: str,
    start: dict,
    started: float | None,
    blobs,
    others: list[Checkout] = (),
) -> tuple[dict, dict]:
    """(sandbox, host): a frozen task's halves for the whole session, with no
    verification. `start` is `{path, repo, commit}`; `others` the session's
    other repos, each a checkout of the sandbox's too."""
    state = {"checkouts": checkouts_of(others)}
    row = {"provider": provider, "ref": ref, "state": state, "summary": {"start": start, "started": started}}
    sandbox, host = frozen_halves(spec, DRAFT_VERSION, raw, openings, row, {}, blobs)
    host.pop("frozen_by", None)
    host["prepared_by"] = f"session prep v{VERSION}"
    return sandbox, host


def reference(
    doc: Document,
    cand: Candidate,
    openings: set[str],
    start: Checkout,
    provider,
    session_ref: str,
    have: list[str],
    blobs: Blobs,
    labels: dict[str, str] | None = None,
    others: Others | None = None,
    files: dict[str, str] | None = None,
    started=None,
) -> dict:
    """The session's reference, as its prep keeps it: every call of its main
    thread replayed in order from the session snapshot (`build_plan` with
    `skip`, so a call the replay can't take is left out and flagged, and
    `reference`, so each fetch finds origin as it stood then), and
    `snapshot.verdict` of what came out, whatever the session's labels: a
    patch per branch its calls moved, each into the blob store and kept
    with its label (checkout, branch, what it was diffed from), files and
    landing evidence, and how much of what its branches on GitHub changed
    it holds (`snapshot.coverage`, flagged `uncovered` when too little),
    and every step's record (`steps_blob`, `snapshot.step_log`, AL-282).
    `have` are the commits the snapshot holds of the start's repo. `others`
    (AL-223) are the session's other repos, each a checkout the replay has
    at its commit (`plan.anchored`, as the snapshot was made), whose
    patches are checked against its own mirror; a folder the session
    ran git in that no mirror holds is flagged `unmirrored_repo`. `files`
    ({path: text}) are the files in a checkout that git lacks which the
    session read whole (`stand_ins.whole_of`): the replay starts with them, as
    every run does (AL-235). Also `lines`, each changed line of the patches
    with the step that wrote it (`snapshot.reference_lines`), which the
    session's reference keeps in rows of their own, not with the rest.
    Raises `snapshot.RunError` when the run doesn't finish."""
    others = others or Others([], [])
    span = doc.span("main", cand.first_request_id, cand.last_request_id, openings)
    plan = build_plan(doc, span, start, skip=True, reference=True, others=others.checkouts)
    if plan.get("drop"):
        raise SpanError(plan["drop"])
    if files:
        plan["files"] = dict(files)
    pack = image.needs_pack(start.mirror, plan["needs"], have=have)
    ran = snapshot.run(provider, session_ref, plan, pack, labels=labels, task_image=False, started=started)
    ended = max((t for st in plan["task"] if (t := unix_of(st.get("time")))), default=None)
    mirrors: dict[str, Mirror] = {o.repo: o.mirror for o in others.checkouts}
    mirrors[start.repo] = start.mirror
    mirror_of = lambda repo: mirrors.get(repo or start.repo)  # noqa: E731

    def coverage_of(patches):
        by_repo: dict[str, list] = {}
        for p in patches:
            by_repo.setdefault(p.get("repo") or start.repo, []).append(p)
        return snapshot.combined_coverage(
            {repo: snapshot.coverage(mirror_of(repo), ps, plan["started"], ended) for repo, ps in by_repo.items()}
        )

    v = snapshot.verdict(
        plan,
        ran,
        None,
        evidence_of=lambda files, repo=None: snapshot.evidence(mirror_of(repo), files, plan["started"]),
        coverage_of=coverage_of,
    )
    flags = v["flags"]
    if others.unmirrored:
        n = len(others.unmirrored)
        why = (
            f"the session ran git in {n} folder{'s' * (n != 1)} no mirror holds, so {'they are' if n != 1 else 'it is'} "
            f"not in the snapshot and {'their' if n != 1 else 'its'} reads stay recorded ones: {', '.join(others.unmirrored)}"
        )
        flags = [*flags, {"kind": "unmirrored_repo", "why": why, "folders": others.unmirrored}]
    r = v["reference"]
    return {
        "patches": [
            {**{k: p[k] for k in p if k != "patch"}, "patch_blob": blobs.put(p["patch"].encode())} for p in r["patches"]
        ],
        "empty": r["empty"],
        "flags": flags,
        "summary": {**v["summary"], "seconds": ran["seconds"]},
        # Every step's record, a JSON line each (`snapshot.step_log`, AL-282)
        "steps_blob": blobs.put("".join(json.dumps(s) + "\n" for s in snapshot.step_log(plan, ran)).encode()),
        "lines": snapshot.reference_lines(plan, ran, r["patches"]),
    }


def attachments(doc: Document, sandbox: dict, host: dict, body_of: Callable[[str], dict | None], blobs: Blobs) -> None:
    """The images and files the developer sent (AL-215), each on the message it came with: the first message's in
    the sandbox half (`input_attachments`), a later one's on its script entry (`attachments`), as
    `replay/attachments.py` reads them. The document marks each by the sha256 of its bytes (`Document.attached`);
    the bytes are in the captured request that carried the message, `body_of(request_id)`, and go into the blob
    store, which names them by that same hash. One the request doesn't hold (sent by URL or file id) has no blob."""
    first = host["source"]["first_request_id"]
    sandbox["input_attachments"] = _fetched(doc.attached(first), lambda: body_of(first), blobs)
    for m in host["replay"]:
        m["attachments"] = _fetched(doc.attached(m["request_id"]), lambda rid=m["request_id"]: body_of(rid), blobs)


def instructions(sandbox: dict, host: dict, body_of: Callable[[str], dict | None], blobs: Blobs) -> None:
    """The instruction files Claude Code loaded at the session's start (AL-269), from the instructions block of the
    captured request that opened it (`replay.instructions.of`): `sandbox["instructions"]`, [{path, kind, blob}],
    which every run lays in where its sandbox lacks them. The developer's own copies never reach the gateway."""
    found = replay_instructions.of(body_of(host["source"]["first_request_id"]))
    sandbox["instructions"] = [
        {"path": f["path"], "kind": f["kind"], "blob": blobs.put(f["text"].encode())} for f in found
    ]


def _fetched(markers: list[dict], body: Callable[[], dict | None], blobs: Blobs) -> list[dict]:
    held = held_in(body()) if any(m.get("sha256") for m in markers) else {}
    out = []
    for m in markers:
        data = held.get(m.get("sha256") or "")
        out.append(
            {
                "type": m.get("type"),
                "media_type": m.get("mediaType"),
                "blob": blobs.put(data) if data is not None else None,
            }
        )
    return out


def held_in(body) -> dict[str, bytes]:
    """{sha256: bytes} of every image and file a request body holds, in each wire's spelling: a Messages `image`
    or `document` block's `base64` source (or a document's `text` one), a Responses `input_image`'s `image_url` or
    an `input_file`'s `file_data` as a `data:` URL. As the rebuild decodes them (`attachment.rs`), so the hashes
    agree."""
    out: dict[str, bytes] = {}
    stack = [body]
    while stack:
        v = stack.pop()
        if isinstance(v, list):
            stack += v
        elif isinstance(v, dict):
            if (data := _bytes_of(v)) is not None:
                out[hashlib.sha256(data).hexdigest()] = data
            stack += list(v.values())
    return out


def _b64(text) -> bytes | None:
    try:
        return base64.b64decode(text, validate=True) if isinstance(text, str) else None
    except (binascii.Error, ValueError):
        return None


def _data_url(url) -> bytes | None:
    if not isinstance(url, str) or not url.startswith("data:") or "," not in url:
        return None
    head, data = url[5:].split(",", 1)
    return _b64(data) if head.endswith(";base64") else None


def _bytes_of(part: dict) -> bytes | None:
    kind = part.get("type")
    if kind in ("image", "document") and isinstance(source := part.get("source"), dict):
        if source.get("type") == "base64":
            return _b64(source.get("data"))
        if kind == "document" and source.get("type") == "text" and isinstance(source.get("data"), str):
            return source["data"].encode()
    if kind == "input_image":
        return _data_url(part.get("image_url"))
    if kind == "input_file":
        return _data_url(part.get("file_data"))
    if isinstance(inline := part.get("inlineData") or part.get("inline_data"), dict):
        return _b64(inline.get("data"))
    return None
