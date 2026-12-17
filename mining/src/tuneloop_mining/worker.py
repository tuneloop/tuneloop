"""The mining worker: `python -m tuneloop_mining snapshot`. Its claims are
the studies' (docs/internal/studies.md), each pass in turn:

  setups    each sandbox setup saved since it last looked: does the provider
            answer, and does the mining model answer on its key
  pick      a selecting study's sessions labelled by the organization's own
            classifier (`router labels`, `labels.py`) and routed by its drafts,
            those the rule touches kept (`study/pick.py`)
  prep      a kept session prepped for its runs (`prep_one`): its session
            snapshot, made once against the organization's mirrors, kept from
            its GitHub App (`GitHub`), whose installation token git carries for
            the contents it fetches, and from the repos its developers
            imported (docs/internal/local-session-import.md, piece 6); what its calls
            reached outside (`outside.py`); `draft.draft` over its whole main
            thread; its
            reference, replayed from the snapshot; and its decision list
  title     a kept session titled (`title_one`), for every page that shows it
  reference any recent session's reference (`reference_one`, `references.py`): its
            session snapshot and its replay alone, on sandbox capacity no
            study waits for, which content match reads (docs/internal/artifacts.md §5)

Beside them, and needing neither a sandbox nor the mining model, a merged PR's attribution
(`pr_attribution.attribute_one`, docs/internal/artifacts.md §6): its lines, read from the organization's mirror, matched to
the references of its committers' sessions.

A prep waiting on another worker's session snapshot is handed back without
spending an attempt, and a pass that did nothing else pauses `WAIT_S` before
the next, as the replay worker's does: else it takes the same prep again at
once, as fast as the database answers.

Model calls go through the gateway (`llm.py`), on the organization's Mining
key.

Beside the claims, a thread syncs every organization's mirrors every
`mirror_every_s` (`GitHub.keep_synced`), so a branch is recorded while GitHub
still has it, and an imported repo is taken in, not only when a snapshot
happens to be made.
"""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
import threading
import time
from dataclasses import dataclass, field, replace
from pathlib import Path

from . import (
    db,
    github,
    image,
    labels,
    outside,
    pr_attribution,
    pr_attribution_db,
    recipe,
    recipe_job,
    references,
    sandbox,
    snapshot,
    titles,
)
from .blobs import Blobs
from .draft import Candidate, draft, start_reads
from .llm import Model, ModelError, Unavailable
from .mirror import Mirrors
from .plan import anchored
from .replay import cell as cell_mod
from .replay import stand_ins
from .replay.loop import WAIT_S, WAITING
from .sandbox import SandboxUnavailable
from .sealed import ConfigKey
from .session import Document, SpanError, unix
from .start import Checkout, Others, StartError, home_of, others, resolve
from .study import db as study_db
from .study import decisions as study_decisions
from .study import pick as study_pick
from .study import prep as study_prep

# mining/sandbox-image, published for linux/amd64 and linux/arm64, and public
# (.github/workflows/images.yml): an organization needs no credentials to start
# from it. `SANDBOX_BASE_IMAGE` names another, as it does
# to the control plane, which shows it (DEFAULT_BASE_IMAGE in cp-store).
DEFAULT_BASE_IMAGE = "ghcr.io/tuneloop/sandbox:2"


@dataclass
class Settings:
    database_url: str
    mirror_dir: str = "mirrors"
    # The image sessions start from when an organization names none of its own.
    base_image: str = DEFAULT_BASE_IMAGE
    router: str = "router"
    mirror_every_s: int = 600
    # The gateway the mining model is asked through; none: no drafting.
    gateway_url: str = ""

    @classmethod
    def from_env(cls) -> Settings:
        return cls(
            database_url=os.environ["DATABASE_URL"],
            mirror_dir=os.environ.get("ROUTER_MIRROR_DIR", "mirrors"),
            base_image=os.environ.get("SANDBOX_BASE_IMAGE", "").strip() or DEFAULT_BASE_IMAGE,
            router=os.environ.get("ROUTER_BIN", "router"),
            gateway_url=os.environ.get("TUNELOOP_GATEWAY_URL", ""),
        )


# Tries at taking one imported repo's bundle into its mirror before it is given up on.
BUNDLE_ATTEMPTS = 3


@dataclass
class GitHub:
    """An organization's repo mirrors, shared by the worker's threads: the repos its GitHub App reaches
    (`github.py`), with an installation token git carries for the contents it fetches, and the repos its developers
    imported (`repo_bundles`, `mirror.Mirrors.intake`). An organization may have either, or both, in one mirror."""

    settings: Settings
    key: ConfigKey | None = None  # opens the App's sealed key
    http: github.Http = github.send  # GitHub's API
    blobs: Blobs | None = None  # where imported repos' bundles are; none: no imports are taken
    _tokens: dict[str, github.Token] = field(default_factory=dict)
    _synced: dict[str, float] = field(default_factory=dict)
    _lock: threading.RLock = field(default_factory=threading.RLock)

    def _app(self, org: str) -> github.App | None:
        """The organization's App, or None while it has none installed."""
        with db.connect(self.settings.database_url) as conn:
            if not github.installed_for(conn, org):
                return None
            return github.app_for(conn, self.key, org, http=self.http)

    def _token(self, org: str) -> github.Token | None:
        with self._lock:
            held = self._tokens.get(org)
            if held is None or not held.fresh(600):  # a fetch can take a while
                app = self._app(org)
                if app is None:
                    return None
                held = self._tokens[org] = app.token()
            return held

    def token(self, org: str) -> str | None:
        """The installation token git carries to GitHub; None with no App installed."""
        held = self._token(org)
        return held.token if held else None

    def sync(self, org: str) -> None:
        """Every repo the App reaches, cloned or fetched, at most every `mirror_every_s` (a repo that won't clone
        is said and left out), then every imported repo's bundles the mirrors haven't taken (`take_bundles`)."""
        with self._lock:
            if time.time() - self._synced.get(org, 0) >= self.settings.mirror_every_s:
                app = self._app(org)
                if app is not None:
                    token = self._token(org)
                    repos = app.repos(token)
                    pulls = lambda name, since: app.pulls(token, name, since)  # noqa: E731
                    for repo, error in Mirrors(self.settings.mirror_dir, org, token.token).sync(repos, pulls=pulls):
                        if error is not None:
                            print(f"{org} {repo.full_name}: {error}", flush=True)
                self._synced[org] = time.time()
            self.take_bundles(org)

    def take_bundles(self, org: str) -> None:
        """Each imported repo's bundles that its mirror hasn't taken (`Mirror.taken`), oldest first, so a mirror
        lost since is made again from all of them. One that won't take is said and tried again at the next sync, up
        to BUNDLE_ATTEMPTS; what comes after it in its repo waits until then, since it builds on it."""
        if self.blobs is None:
            return
        with self._lock, db.connect(self.settings.database_url) as conn:
            mirrors = Mirrors(self.settings.mirror_dir, org)
            done: set[str] = set()  # repos whose next bundle didn't take this round
            for b in db.repo_bundles(conn, org, BUNDLE_ATTEMPTS):
                if b.repo in done or b.id in mirrors.at(b.repo).taken():
                    continue
                try:
                    with tempfile.TemporaryDirectory() as tmp:
                        path = None
                        if b.blob:
                            path = Path(tmp) / "repo.bundle"
                            self.blobs.save(b.blob, path)
                        mirrors.intake(b.repo, path, b.machine_id, b.refs, b.shallow, b.default_branch, bundle_id=b.id)
                except Exception as e:  # one bundle's failure is said, not the end of the others
                    db.bundle_failed(conn, org, b.id, f"{type(e).__name__}: {e}")
                    print(f"{org} {b.repo}: bundle {b.id} not taken: {type(e).__name__}: {e}"[:500], flush=True)
                    done.add(b.repo)
                    continue
                db.bundle_taken(conn, org, b.id)

    def keep_synced(self, sleep=time.sleep) -> None:
        """Each organization whose App is installed or that has imported a repo, synced every `mirror_every_s`,
        whether or not a snapshot is being made: a sync records each branch under `mirror.SEEN` before its fetch
        prunes the ones GitHub deleted, so a branch deleted after its merge is kept once any sync has seen it, and an
        imported repo is in its mirror before a study asks for it. One organization's failure, or the database's,
        is said, and the next round tries again."""
        while True:
            try:
                with db.connect(self.settings.database_url) as conn:
                    orgs = sorted({*github.installed(conn), *db.importing_orgs(conn)})
                for org in orgs:
                    try:
                        self.sync(org)
                    except Exception as e:
                        print(f"{org}: mirrors not synced: {type(e).__name__}: {e}"[:500], flush=True)
            except Exception as e:
                print(f"mirrors not synced: {type(e).__name__}: {e}"[:500], flush=True)
            sleep(self.settings.mirror_every_s)


def provider_for_setup(setup: db.Setup, key: ConfigKey | None):
    secret = key.open(setup.modal_token_secret, setup.org_id) if setup.provider == "modal" and key else None
    return sandbox.provider_for(
        setup.provider,
        modal_token_id=setup.modal_token_id,
        modal_token_secret=secret,
        modal_registry_secret=setup.modal_registry_secret,
        base_image=setup.base_image,
    )


def _session_key(
    setup: db.Setup | None, base: str, start, tips: dict[str, str], others=(), started=None, scripts=None
) -> str:
    """A session snapshot is the provider's own: another provider, or another
    Modal workspace, can't start it. The session's other repos (AL-223) are
    part of it too, each where its branches stood, and the worktrees of the
    start's (AL-230), each on its branch at its commit; with none, the key is
    the one a snapshot of the start alone always had. So is the start repo's
    install script from its sandbox recipe (AL-289), whose image is then
    `base`; with none, the key is as it was before recipes."""
    made_by = [setup.provider, setup.modal_token_id or ""] if setup else []
    parts = [made_by, base, start.repo, start.path, start.commit, sorted(tips.items()), image.RECIPE_VERSION]
    for o in others:
        if o.worktree:
            parts.append(["worktree", o.path, o.branch, o.commit])
        else:
            parts.append([o.repo, o.path, o.commit, sorted(image.tips_at(o.mirror, started).items())])
    if scripts:
        parts.append(["scripts", sorted(scripts.items())])
    return hashlib.sha256(json.dumps(parts).encode()).hexdigest()[:24]


def _session_snapshot(
    conn, org_id, session_id, provider_name, provider, base, start, started, key, others=(), scripts=None
) -> tuple[str, str | list[str] | None]:
    """The session's snapshot, made now if no one has: `("ok", ref)`;
    `("waiting", None)` while another worker makes it; `("failed", reasons)`
    when it can't be made, its attempts spent, so what waits on it (a task, a
    study's session prep) fails too rather than wait on what no one will make."""
    held = db.session_snapshot(conn, org_id, key)
    if held and held[0] == "ok":
        return "ok", held[1]
    checkouts = [{"path": c.path, "repo": c.repo, "commit": c.commit} for c in [start, *others]]
    if not db.claim_session_snapshot(conn, org_id, key, session_id, provider_name, checkouts):
        held = db.session_snapshot(conn, org_id, key)
        if held and held[0] == "ok":
            return "ok", held[1]
        if held and held[0] == "failed":
            return "failed", held[2] or ["it failed"]
        return "waiting", None
    t0 = time.time()
    try:
        ref, made = image.session_snapshot(
            provider, base, start, started, labels={"tuneloop.dev/org": org_id}, others=list(others), scripts=scripts
        )
    except SandboxUnavailable as e:  # the provider's failure, not the snapshot's (AL-291)
        db.release_session_snapshot(conn, org_id, key, f"{type(e).__name__}: {e}"[:500])
        raise
    except Exception as e:
        db.finish_session_snapshot(
            conn,
            org_id,
            key,
            status="failed",
            ref=None,
            reasons=[f"{type(e).__name__}: {e}"[:500]],
            seconds=round(time.time() - t0, 1),
        )
        raise
    db.finish_session_snapshot(conn, org_id, key, status="ok", ref=ref, reasons=made["failed"], seconds=made["seconds"])
    return "ok", ref


def start_resolver(conn, github, settings: Settings) -> study_pick.Resolve:
    """Whether a session's start places in its organization's mirror
    (`start.resolve`), for picking: a touched session with no start can't be
    run, so it isn't kept. The repo it is in, which its study asks the recipe
    agent for (AL-289); else raises `StartError` with the reason."""

    def resolve_start(org_id: str, session_id: str) -> str:
        raw = db.document(conn, org_id, session_id)
        if raw is None:
            raise StartError("the session's document is gone")
        doc = Document(raw)
        started = unix(raw.get("startedAt")) or (doc.calls[0].ts if doc.calls else None)
        github.sync(org_id)
        return resolve(doc, Mirrors(settings.mirror_dir, org_id, github.token(org_id)), started).repo

    return resolve_start


def turn_counter(conn) -> study_pick.Count:
    """A session's main-thread turns, from its document, as its prep reads them (`study_prep.candidate`): what
    picking counts for a study that labels nothing, models alone against a one-model baseline. A session with no
    document has none."""

    def count(org_id: str, session_id: str) -> int:
        raw = db.document(conn, org_id, session_id)
        if raw is None:
            return 0
        doc = Document(raw)
        return len(doc.turns(doc.asks(_openings(conn, org_id, doc))))

    return count


@dataclass
class Placed:
    """A session placed for its replay: its document, the requests that open a turn, its whole main thread, when it
    started, and its checkouts (the start's, and its other repos' at the commits its reads fit)."""

    raw: dict
    doc: Document
    openings: set[str]
    cand: Candidate
    started: float | None
    start: Checkout
    elsewhere: Others


def placed(conn, org_id: str, session_id: str, raw: dict, settings: Settings, github) -> Placed:
    """Where the session's replay starts, against the organization's mirrors, synced first. Raises `SpanError` (no
    turns) or `StartError` (no mirrored repo holds its start)."""
    doc = Document(raw)
    # Only what the developer sent opens a turn, for every part of the prep: a background task's event the
    # gateway read as a turn would be an empty message in the script, and the end of a span.
    openings = doc.asks(_openings(conn, org_id, doc))
    cand = study_prep.candidate(doc, openings, session_id)
    started = unix(raw.get("startedAt")) or (doc.calls[0].ts if doc.calls else None)
    github.sync(org_id)
    mirrors = Mirrors(settings.mirror_dir, org_id, github.token(org_id))
    start = resolve(doc, mirrors, started)
    # The session's other repos, each a checkout of its own (AL-223), where the session's reads of it fit: the
    # snapshot, the reference and every run start each one there.
    elsewhere = others(doc, start, mirrors, started)
    span = doc.span("main", cand.first_request_id, cand.last_request_id, openings)
    elsewhere = replace(elsewhere, checkouts=anchored(doc, span, start, elsewhere.checkouts))
    return Placed(raw, doc, openings, cand, started, start, elsewhere)


def snapshot_key(conn, org_id: str, setup: db.Setup, settings: Settings, p: Placed) -> tuple[str, dict, dict, str]:
    """(the image the session snapshot starts from, the install scripts it runs, the start repo's tips when the
    session started, its key): the start repo's own image and script, from its sandbox recipe (AL-289), when one is
    built, else the setup's image. The session's other repos install by the rules."""
    base = (setup.base_image if setup else None) or settings.base_image
    made_from = recipe.current(conn, org_id, p.start.repo, setup.provider, base)
    scripts = {p.start.repo: made_from.install} if made_from else {}
    base = made_from.image_ref if made_from else base
    tips = image.tips_at(p.start.mirror, p.started)
    return base, scripts, tips, _session_key(setup, base, p.start, tips, p.elsewhere.checkouts, p.started, scripts)


def make_reference(p: Placed, snap, provider, ref: str, tips: dict, blobs: Blobs, org_id: str, started=None) -> dict:
    """The session's reference (`study_prep.reference`), its lines (`lines`) beside it, replayed from the session
    snapshot `ref`. The gitignored files the session read whole are laid in first (AL-235), from its own reads
    (`draft.start_reads`), so a reference made without a draft starts as one made with it."""
    untracked = study_prep.untracked_of(p.start, p.elsewhere.checkouts, p.elsewhere.made)
    recorded = start_reads(p.doc, p.cand, snap, p.openings, untracked)
    files = stand_ins.whole_of(recorded, sorted(snap.checkouts), home_of(snap.root))
    return study_prep.reference(
        p.doc,
        p.cand,
        p.openings,
        p.start,
        provider,
        ref,
        have=[p.start.commit, *tips.values()],
        blobs=blobs,
        labels={"tuneloop.dev/org": org_id},
        others=p.elsewhere,
        files=files,
        started=started,
    )


# Why a reference was handed back to give way to a study.
GAVE_WAY = "a study is waiting for its sandbox"


def reference_one(
    conn,
    job: references.Job,
    settings: Settings,
    github,
    blobs: Blobs,
    key: ConfigKey | None,
    provider_of=provider_for_setup,
) -> str:
    """A session's reference for content match (docs/internal/artifacts.md §5): its session snapshot, made or shared as a
    study's prep makes it, then the replay of its whole main thread (`make_reference`), and nothing else of a prep,
    so no mining model is asked. A session that can't have one is skipped, saying why: its organization has no
    sandbox setup, none of its calls can change a file, it has no turns, or no mirrored repo holds its start. A
    provider that doesn't answer, or a snapshot another worker is making, hands the claim back unspent. A log line."""
    name = f"session reference {job.org_id} {job.session_id}"

    def skip(why: str) -> str:
        references.skip(conn, job, why)
        return f"{name}: skipped ({why})"

    def fail(why: str) -> str:
        references.fail(conn, job, why)
        return f"{name}: failed ({why[:200]})"

    def wait(why: str) -> str:
        references.release(conn, job, why)
        return f"{name}{WAITING}{why})"

    # The replay's sandbox, once it runs, and whether a study came to wait for it: then the sandbox is closed under
    # the replay, which stops, and the claim goes back unspent, to be made later (`references.gives_way`).
    held: dict = {}
    gave_way = threading.Event()

    def started(box) -> None:
        held["box"] = box
        if gave_way.is_set():  # it came to wait as this one started
            box.close()

    def renew() -> None:
        try:
            references.renew(conn, job)
            if not gave_way.is_set() and references.gives_way(conn, job.org_id, study_prep.VERSION):
                gave_way.set()
                if (box := held.get("box")) is not None:
                    box.close()
        except Exception as e:  # the next renewal tries again, well inside the lease
            print(f"{name}: claim not renewed: {type(e).__name__}: {e}"[:300], flush=True)

    def make() -> str:
        try:
            setup = db.setup(conn, job.org_id)
            if setup is None:
                return skip("its organization has no sandbox setup")
            raw = db.document(conn, job.org_id, job.session_id)
            if raw is None:
                return skip("the session's document is gone")
            if not references.changes_files(Document(raw)):
                return skip("none of its calls is a shell command, a program or a file edit, so it changed no file")
            p = placed(conn, job.org_id, job.session_id, raw, settings, github)
        except (SpanError, StartError) as e:
            return skip(str(e))
        except Exception as e:  # one session's failure is reported, not the end of the others
            return fail(f"{type(e).__name__}: {e}")
        try:
            provider = provider_of(setup, key)
            base, scripts, tips, session_key = snapshot_key(conn, job.org_id, setup, settings, p)
            try:
                made, ref = _session_snapshot(
                    conn, job.org_id, job.session_id, setup.provider, provider, base, p.start, p.started,
                    session_key, p.elsewhere.checkouts, scripts,
                )  # fmt: skip
            except SandboxUnavailable as e:
                return wait(f"{type(e).__name__}: {e}")
            except Exception as e:
                return fail(f"its session's snapshot could not be made: {type(e).__name__}: {e}")
            if made == "waiting":
                return wait("another worker is making its session's snapshot")
            if made == "failed":
                return fail(f"its session's snapshot could not be made: {'; '.join(ref)}")
            snap = study_prep.snapshot_of(p.doc, session_key, p.start.repo, p.start.path, p.elsewhere.checkouts)
            # A study came to wait for the sandbox while the snapshot was made: the snapshot stays, for its prep.
            if gave_way.is_set() or references.gives_way(conn, job.org_id, study_prep.VERSION):
                return wait(GAVE_WAY)
            try:
                made_ref = make_reference(p, snap, provider, ref, tips, blobs, job.org_id, started=started)
            except Exception:
                if gave_way.is_set():  # its sandbox closed under it, for a study
                    return wait(GAVE_WAY)
                raise
        except snapshot.RunError as e:
            return fail(f"its replay did not finish: {e}")
        except SpanError as e:  # its plan can't be replayed: so it stays until the session changes
            return skip(str(e))
        except SandboxUnavailable as e:
            return wait(f"{type(e).__name__}: {e}")
        except Exception as e:
            return fail(f"{type(e).__name__}: {e}")
        lines, steps_blob = made_ref.pop("lines"), made_ref.pop("steps_blob")
        if not references.finish(conn, job, made_ref, steps_blob, lines):
            return f"{name}: lost its claim"
        return f"{name}: ok ({len(made_ref['patches'])} patches, {len(lines)} lines)"

    with cell_mod.beating(renew, references.RENEW_S):  # its claim held while it works (`db.LEASE_REFERENCE_S`)
        return make()


def prep_one(
    conn,
    job: study_db.PrepJob,
    settings: Settings,
    github,
    blobs: Blobs,
    key: ConfigKey | None,
    provider_of=provider_for_setup,
    model_of=None,
) -> str:
    """A study's kept session prepped (`study/prep.py`): its session snapshot,
    then `draft.draft` over its whole main thread against it, kept as the
    halves its runs read, then its reference (the session's own when one is
    current, `references.current`; else replayed from the snapshot and kept as
    the session's), and its decision list. A replay that doesn't finish, or a
    mining model that gives no list, fails the prep, to be tried again. A log line, after one
    as each step finishes; the step it is on written for its study's page as
    it goes (`study_prep.Steps`)."""
    steps = study_prep.Steps(
        f"session prep {job.org_id} {job.session_id}", lambda p: study_db.note_prep_progress(conn, job, p)
    )
    with steps.ticking():
        return _prep(conn, job, settings, github, blobs, key, provider_of, model_of or model_for_setup, steps)


def _prep(conn, job, settings, github, blobs, key, provider_of, model_of, steps: study_prep.Steps) -> str:
    name = f"session prep {job.org_id} {job.session_id}"

    def fail(why: str) -> str:
        study_db.finish_prep(conn, job, status="failed", snapshot_key=None, sandbox=None, host=None, error=why[:500])
        return steps.failed(why)

    def wait(e: SandboxUnavailable) -> str:
        """The provider's failure, not the prep's (AL-291): handed back, to be made again from the start."""
        why = f"{type(e).__name__}: {e}"[:500]
        study_db.release_prep(conn, job, why)
        return f"{name}: waiting ({why})"

    steps.step("snapshot")
    try:
        # What the session's reference is made from, read before its document: if it changes meanwhile, the
        # reference kept says the older, and is made again (`references.keep`).
        content_hash = references.content_hash(conn, job.org_id, job.session_id)
        raw = db.document(conn, job.org_id, job.session_id)
        if raw is None:
            return fail("the session's document is gone")
        p = placed(conn, job.org_id, job.session_id, raw, settings, github)
        doc, openings, cand, started, start, elsewhere = p.doc, p.openings, p.cand, p.started, p.start, p.elsewhere
    except (SpanError, StartError) as e:
        return fail(str(e))
    except Exception as e:  # one session's failure is reported, not the end of the others
        return fail(f"{type(e).__name__}: {e}")

    try:
        setup = db.setup(conn, job.org_id)
        provider = provider_of(setup, key)
        # The prep was claimed once its study's first step ended (`study_db.claim_prep`): its repo's recipe is built.
        base, scripts, tips, session_key = snapshot_key(conn, job.org_id, setup, settings, p)
        try:
            made, ref = _session_snapshot(
                conn,
                job.org_id,
                job.session_id,
                setup.provider,
                provider,
                base,
                start,
                started,
                session_key,
                elsewhere.checkouts,
                scripts,
            )
        except SandboxUnavailable as e:
            return wait(e)
        except Exception as e:
            return fail(f"its session's snapshot could not be made: {type(e).__name__}: {e}")
        if made == "waiting":
            study_db.release_prep(conn, job, "waiting for its session's snapshot, which another worker is making")
            return f"{name}: waiting (another worker is making its session's snapshot)"
        if made == "failed":
            return fail(f"its session's snapshot could not be made: {'; '.join(ref)}")

        snap = study_prep.snapshot_of(doc, session_key, start.repo, start.path, elsewhere.checkouts)
        # Trees only, which a partial clone holds whole: nothing is fetched.
        present = lambda base, rel: bool(start.mirror.git("ls-tree", base, "--", rel).strip())  # noqa: E731
        steps.step("classify")
        model = model_of(setup, key, settings)
        with db.session_lock(conn, job.org_id, job.session_id):
            have, learned = db.findings(conn, job.org_id, job.session_id), db.org_programs(conn, job.org_id)
            found = outside.classify(
                model,
                outside.Project(sorted(snap.checkouts), home_of(snap.root), snap.cwd, snap.repo, learned),
                doc.calls,
                have.classified,
                have.judged,
            )
            db.save_findings(conn, job.org_id, job.session_id, setup.mining_model, found)
        if found.failed:
            return fail("classify-calls: " + "; ".join(found.failed[:3]))
        steps.step("draft")
        have = db.findings(conn, job.org_id, job.session_id)
        untracked = study_prep.untracked_of(start, elsewhere.checkouts, elsewhere.made)
        spec = draft(doc, cand, snap, openings, present, have.classes, have.writes, learned, untracked)
        sandbox, host = study_prep.halves(
            spec,
            raw,
            openings,
            provider=setup.provider,
            ref=ref,
            start={"path": start.path, "repo": start.repo, "commit": start.commit},
            started=started,
            blobs=blobs,
            others=elsewhere.checkouts,
        )
        body_of = lambda rid: db.request_body(conn, job.org_id, rid, blobs)  # noqa: E731
        study_prep.attachments(doc, sandbox, host, body_of, blobs)
        study_prep.instructions(sandbox, host, body_of, blobs)
        steps.step("reference")
        # The session's own reference when one is current (docs/internal/artifacts.md §5); else made here, and kept as the
        # session's, so it isn't replayed again for content match.
        reference = references.current(conn, job.org_id, job.session_id)
        if reference is None:
            reference = make_reference(p, snap, provider, ref, tips, blobs, job.org_id)
            lines = reference.pop("lines")
            kept = {k: v for k, v in reference.items() if k != "steps_blob"}
            references.keep(conn, job.org_id, job.session_id, content_hash, kept, reference["steps_blob"], lines)
        steps.step("decisions")
        try:
            decided = study_decisions.extract(model, raw, cand.first_request_id)
        except Unavailable:
            raise
        except ModelError as e:
            print(f"{name}: decision list skipped ({e}); continuing with none"[:500], flush=True)
            decided = []
    except snapshot.RunError as e:
        return fail(f"its replay did not finish: {e}")
    except (SpanError, ModelError) as e:
        return fail(str(e))
    except SandboxUnavailable as e:
        return wait(e)
    except Exception as e:
        return fail(f"{type(e).__name__}: {e}")
    steps.done()
    if not study_db.finish_prep(
        conn,
        job,
        status="ok",
        snapshot_key=session_key,
        sandbox=sandbox,
        host=host,
        error=None,
        reference=reference,
        decisions=decided,
    ):
        return f"{name}: lost its lease"
    return f"{name}: ok"


def title_one(conn, job: study_db.TitleJob, settings: Settings, key: ConfigKey | None, model_of=None) -> str:
    """A kept session's title (`titles.of_session`), from its conversation from
    the start of the main thread its study runs. A model that gives none
    leaves the claim to lapse, for the session to be tried again. A log line."""
    model_of = model_of or model_for_setup
    name = f"session title {job.org_id} {job.session_id}"
    try:
        raw = db.document(conn, job.org_id, job.session_id)
        if raw is None:
            return f"{name}: no title (the session's document is gone)"
        doc = Document(raw)
        try:
            first = study_prep.candidate(doc, doc.asks(_openings(conn, job.org_id, doc)), job.session_id)
            start = first.first_request_id
        except SpanError:
            start = None
        setup = db.setup(conn, job.org_id)
        title, used = titles.of_session(model_of(setup, key, settings), raw, start)
    except Exception as e:  # one session's failure is reported, not the end of the others
        return f"{name}: no title ({type(e).__name__}: {e})"
    if not title:
        return f"{name}: no title (the model gave an empty one)"
    if not study_db.finish_title(
        conn,
        job,
        title,
        f"session titles v{titles.SESSION_VERSION}",
        setup.mining_model,
        used.input + used.cache_read + used.cache_write,
        used.output,
    ):
        return f"{name}: lost its claim"
    return f"{name}: {title}"


def model_for_setup(setup: db.Setup | None, key: ConfigKey | None, settings: Settings) -> Model:
    """The organization's mining model, on its Mining key, through the gateway."""
    if setup is None or not setup.mining_model or not setup.mining_key:
        raise ModelError("no mining model chosen: pick one on the Session Replay tab")
    if key is None:
        raise ModelError("TUNELOOP_CONFIG_KEY is not set, so the Mining key cannot be opened")
    if not settings.gateway_url:
        raise ModelError("TUNELOOP_GATEWAY_URL is not set")
    return Model(settings.gateway_url, key.open(setup.mining_key, setup.org_id), setup.mining_model)


def check_setups(
    conn, key: ConfigKey | None, settings: Settings, provider_of=provider_for_setup, model_of=model_for_setup
) -> None:
    """Each setup saved since the last check, once its key can be live: does
    its provider answer, and does its mining model?"""
    for setup in db.unchecked(conn, settle_s=db.SETTLE_S):
        problems = []
        try:
            provider_of(setup, key).check()
        except Exception as e:
            problems.append(f"{type(e).__name__}: {e}")
        if not setup.mining_model or not setup.mining_key:
            problems.append("no mining model chosen: pick one on the Session Replay tab")
        else:
            try:
                model_of(setup, key, settings).ping()
            except Exception as e:
                problems.append(f"the mining model: {type(e).__name__}: {e}")
        db.checked(conn, setup.org_id, "; ".join(problems)[:500] or None)


def _openings(conn, org_id: str, doc: Document) -> set[str]:
    """The requests that open a turn: the captured ones' rows say (`turn_kind`), and an imported document, which
    has no rows, says itself (`turnKind`)."""
    ids = [e["requestId"] for e in doc.events if e.get("kind") == "user" and e.get("requestId")]
    return db.openings(conn, org_id, ids) | doc.declared_openings()


def run(
    settings: Settings,
    blobs: Blobs,
    key: ConfigKey | None,
    once: bool = False,
    parallel: int = 1,
    interval: float = 30.0,
    label: labels.Label | None = None,
) -> None:
    github = GitHub(settings, key, blobs=blobs)
    label = label or labels.router_labels(settings.router, settings.database_url)

    def loop() -> None:
        conn = db.connect(settings.database_url)
        while True:
            check_setups(conn, key, settings)
            # Studies (docs/internal/studies.md): sessions picked, then each kept one prepped for its runs and titled.
            st = study_db.claim_study(conn)
            if st is not None:
                resolve, count = start_resolver(conn, github, settings), turn_counter(conn)
                ask = lambda org_id, repos: recipe_job.for_study(conn, org_id, repos, settings.base_image)  # noqa: E731
                print(study_pick.pick_one(conn, st, label, resolve, count, ask), flush=True)
            prepping = study_db.claim_prep(conn, study_prep.VERSION) if settings.gateway_url else None
            waited = False
            if prepping is not None:
                line = prep_one(conn, prepping, settings, github, blobs, key)
                print(line, flush=True)
                waited = WAITING in line
            titling = study_db.claim_title(conn) if settings.gateway_url else None
            if titling is not None:
                print(title_one(conn, titling, settings, key), flush=True)
            # Content match and references (docs/internal/artifacts.md §5–6) are beside a study's work, never in its way:
            # one that fails (a column the control plane's migrations haven't added yet, as when mining rolls
            # before them) is said and the loop goes on, where it would end the thread and, with every thread,
            # the service.
            # Content match: a merged PR's lines against its committers' references.
            attributing = None
            try:
                attributing = pr_attribution_db.claim(conn, pr_attribution.ATTRIBUTION_VERSION)
                if attributing is not None:
                    mirrors_of = lambda org: Mirrors(settings.mirror_dir, org, github.token(org))  # noqa: E731
                    print(pr_attribution.attribute_one(conn, attributing, mirrors_of), flush=True)
            except Exception as e:
                print(f"pr attribution: the pass failed: {type(e).__name__}: {e}"[:500], flush=True)
            # Any recent session's reference, on what sandboxes no study waits for: no mining model needed.
            referencing = None
            held = False  # handed back: its session's snapshot is another worker's, or the provider didn't answer
            try:
                referencing = references.claim(conn, study_prep.VERSION)
                if referencing is not None:
                    line = reference_one(conn, referencing, settings, github, blobs, key)
                    print(line, flush=True)
                    held = WAITING in line
            except Exception as e:
                print(f"session reference: the pass failed: {type(e).__name__}: {e}"[:500], flush=True)
            idle = st is None and (prepping is None or waited) and titling is None and attributing is None
            if idle and (referencing is None or held):
                if once:
                    return
                time.sleep(min(interval, WAIT_S) if waited or held else interval)

    threads = [threading.Thread(target=loop, daemon=True) for _ in range(parallel)]
    for t in threads:
        t.start()
    if not once:  # beside the claims, not one of them: a claim can hold its thread for hours
        threading.Thread(target=github.keep_synced, daemon=True, name="mirrors").start()
        if settings.gateway_url:  # the recipe agent's model calls go through the gateway
            recipe_job.thread(settings, github, key).start()
    for t in threads:
        t.join()
