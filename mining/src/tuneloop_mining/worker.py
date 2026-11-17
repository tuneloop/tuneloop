"""The mining worker: `python -m tuneloop_mining snapshot`.

Each pass first claims a dataset the control plane queued (`db.claim_dataset`)
and mines its candidates (`mine.py`): its sessions labelled by the
organization's own classifier (`router labels`) and segmented into tasks,
until the dataset is `ready`.

Then it checks the setups saved since it last looked (the sandbox provider
answers; the mining model answers on its key), and claims a task of a ready
dataset to snapshot (`db.claim_task`) and takes it through:

  document  the session's stored document, and which of its requests open a
            turn, for the task's span
  start     where the session started, against the organization's mirrors
            (`GitHub`): the repos its GitHub App reaches, whose installation
            token git carries for the contents it fetches, and the repos its
            developers imported (docs/local-session-import.md, piece 6)
  session   the session's snapshot, made once and shared by its tasks
  run       the plan, the commits it needs, both phases, the gates
  rows      the task's snapshot row: its image, starting state and reference

A task the evidence can't place is `dropped` with the reason; one whose run
broke is `failed`, and tried again up to its cap.

Then it claims a snapshotted task to draft (`db.claim_draft`), in an
organization that has chosen its mining model, and takes it through:

  calls     what the session's calls reached that the rules can't tell
            (`outside.py`), asked of the model once per session and call
  draft     the task's spec (`draft.py`), kept when it changed
  curate    a text task's reference (`curate.py`), written again only when
            its draft changed

Then it claims a drafted task's latest spec to verify (`db.claim_verify`):

  checks    the mechanical checks (`verify.py`); a drop ends it there
  verifier  the model's judgement (`verify_agent.py`), in a sandbox started
            from the task's snapshot with no network: the loop runs here, and
            the sandbox only runs its commands
  freeze    a task that passed, into its immutable row (`freeze.py`), with a
            title (`titles.py`), and into the ready datasets that hold it

and a task judged fix (`db.claim_fix`), through what the verifier asked for
(`fix.py`): a new spec version, or a new span that is a task of its own. A
dataset is done once it holds the tasks it asked for, or once every one of its
tasks has come to an end (`Tidy`, which also gives a dataset the tasks frozen
for another before it picked their session).

Then the studies' claims (docs/studies.md): a selecting study's sessions
picked (`study/pick.py`), a kept session prepped for its runs (`prep_one`),
and a kept session titled (`title_one`), for every page that shows it.

Model calls go through the gateway (`llm.py`), on the organization's Mining
key, each tagged with the dataset the claim came from.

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
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path

from . import db, fix, freeze, github, image, mine, outside, sandbox, snapshot, titles, verify, verify_agent
from .blobs import Blobs
from .curate import CURATE_VERSION, curate, reference_kind
from .draft import DRAFT_VERSION, Candidate, Snapshot, draft
from .llm import Model, ModelError, Usage
from .mirror import Mirror, MirrorError, Mirrors
from .plan import anchored, build_plan
from .replay import stand_ins
from .replay import task as replay_task
from .sealed import ConfigKey
from .session import Document, SpanError, unix
from .spec import SPEC_VERSION, Provenance, Reference, load_spec
from .start import StartError, home_of, others, resolve
from .study import db as study_db
from .study import decisions as study_decisions
from .study import pick as study_pick
from .study import prep as study_prep

VERSION = snapshot.VERSION
VERIFY_VERSION = verify.VERSION
MAX_FILE = 256 * 1024  # a starting file read for the leakage scan, at most
# mining/sandbox-image, published, and public: an organization needs no
# credentials to start from it. `SANDBOX_BASE_IMAGE` names another, as it does
# to the control plane, which shows it (DEFAULT_BASE_IMAGE in cp-store).
DEFAULT_BASE_IMAGE = "ghcr.io/tuneloop/sandbox:1"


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


def mirror_of(github: GitHub, settings: Settings, org: str, repo: str | None) -> Mirror:
    """The repo's mirror, synced first when it isn't here: on a volume new since the task's snapshot was made, or for
    a repo first mirrored since. Missing even then, an error: no mirror isn't no such path."""
    mirrors = Mirrors(settings.mirror_dir, org)
    if (held := mirrors.named(repo)) is None:
        github.sync(org)
        held = mirrors.named(repo)
    if held is None:
        raise MirrorError(f"{repo} is not mirrored, even after a sync")
    return held


def provider_for_setup(setup: db.Setup, key: ConfigKey | None):
    secret = key.open(setup.modal_token_secret, setup.org_id) if setup.provider == "modal" and key else None
    return sandbox.provider_for(
        setup.provider,
        modal_token_id=setup.modal_token_id,
        modal_token_secret=secret,
        modal_registry_secret=setup.modal_registry_secret,
    )


def _session_key(setup: db.Setup | None, base: str, start, tips: dict[str, str], others=(), started=None) -> str:
    """A session snapshot is the provider's own: another provider, or another
    Modal workspace, can't start it. The session's other repos (AL-223) are
    part of it too, each where its branches stood, and the worktrees of the
    start's (AL-230), each on its branch at its commit; with none, the key is
    the one a snapshot of the start alone always had."""
    made_by = [setup.provider, setup.modal_token_id or ""] if setup else []
    parts = [made_by, base, start.repo, start.path, start.commit, sorted(tips.items()), image.RECIPE_VERSION]
    for o in others:
        if o.worktree:
            parts.append(["worktree", o.path, o.branch, o.commit])
        else:
            parts.append([o.repo, o.path, o.commit, sorted(image.tips_at(o.mirror, started).items())])
    return hashlib.sha256(json.dumps(parts).encode()).hexdigest()[:24]


def snapshot_one(
    conn, task: db.Task, settings: Settings, github, blobs: Blobs, key: ConfigKey | None, provider_of=provider_for_setup
) -> str:
    """Take one claimed task to its row. A log line."""
    name = f"{task.org_id} {task.session_id} {task.agent_id} {task.first_request_id}"
    t0 = time.time()

    def finish(status: str, reasons: list[str], **fields) -> str:
        db.finish_task(
            conn,
            task,
            status=status,
            reasons=reasons,
            seconds=round(time.time() - t0, 1),
            ref=fields.get("ref"),
            state=fields.get("state"),
            reference=fields.get("reference"),
            ended=fields.get("ended"),
            summary=fields.get("summary"),
            session_key=fields.get("session_key"),
        )
        return f"{name}: {status}" + (f" ({'; '.join(reasons)[:200]})" if reasons else "")

    try:
        raw = db.document(conn, task.org_id, task.session_id)
        if raw is None:
            return finish("dropped", ["the session's document is gone"])
        doc = Document(raw)
        span = doc.span(task.agent_id, task.first_request_id, task.last_request_id, _openings(conn, task.org_id, doc))
        started = unix(raw.get("startedAt")) or (doc.calls[0].ts if doc.calls else None) or span.start
        github.sync(task.org_id)
        mirrors = Mirrors(settings.mirror_dir, task.org_id, github.token(task.org_id))
        start = resolve(doc, mirrors, started)
        plan = build_plan(doc, span, start)
        if plan.get("drop"):
            return finish("dropped", [plan["drop"]])
    except (SpanError, StartError) as e:
        return finish("dropped", [str(e)])
    except Exception as e:  # one task's failure is reported, not the end of the others
        return finish("failed", [f"{type(e).__name__}: {e}"[:500]])

    try:
        setup = db.setup(conn, task.org_id)
        provider = provider_of(setup, key)
        base = (setup.base_image if setup else None) or settings.base_image
        tips = image.tips_at(start.mirror, started)
        session_key = _session_key(setup, base, start, tips)
        made, session_ref = _session_snapshot(
            conn, task.org_id, task.session_id, task.provider, provider, base, start, started, session_key
        )
        if made == "waiting":
            # Not a failure: the claim leaves the session's tasks alone until it's made.
            db.release_task(conn, task, "waiting for its session's snapshot, which another worker is making")
            return f"{name}: waiting for its session's snapshot"
        if made == "failed":
            return finish(
                "failed",
                [f"its session's snapshot could not be made: {'; '.join(session_ref)}"[:500]],
                session_key=session_key,
            )
        pack = image.needs_pack(start.mirror, plan["needs"], have=[start.commit, *tips.values()])
        ran = snapshot.run(provider, session_ref, plan, pack, labels={"tuneloop.dev/org": task.org_id})
        v = snapshot.verdict(
            plan, ran, task.task_type, evidence_of=lambda files: snapshot.evidence(start.mirror, files, plan["started"])
        )
        reference = None
        if v["reference"]:
            r = v["reference"]
            reference = {
                "patch_blob": blobs.put(r["patch"].encode()),
                "files": r["files"],
                "evidence": r["evidence"],
                "files_without_evidence": r["files_without_evidence"],
            }
        summary = {
            **v["summary"],
            "start": {
                "how": start.how,
                "guessed": start.guessed,
                "dirty": start.dirty,
                "commit": start.commit,
                "repo": start.repo,
                "path": start.path,
            },
        }
        return finish(
            v["status"],
            v["reasons"],
            ref=ran["ref"],
            state=snapshot.state_of(ran, blobs),
            reference=reference,
            ended=snapshot.ended_of(ran, blobs),
            summary=summary,
            session_key=session_key,
        )
    except Exception as e:
        return finish("failed", [f"{type(e).__name__}: {e}"[:500]])


def _session_snapshot(
    conn, org_id, session_id, provider_name, provider, base, start, started, key, others=()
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
            provider, base, start, started, labels={"tuneloop.dev/org": org_id}, others=list(others)
        )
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
    run, so it isn't kept. Raises `StartError` with the reason."""

    def resolve_start(org_id: str, session_id: str) -> None:
        raw = db.document(conn, org_id, session_id)
        if raw is None:
            raise StartError("the session's document is gone")
        doc = Document(raw)
        started = unix(raw.get("startedAt")) or (doc.calls[0].ts if doc.calls else None)
        github.sync(org_id)
        resolve(doc, Mirrors(settings.mirror_dir, org_id, github.token(org_id)), started)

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
    halves its runs read, then its reference, replayed from the snapshot, and
    its decision list. A replay that doesn't finish, or a mining model that
    gives no list, fails the prep, to be tried again. A log line, after one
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

    steps.step("snapshot")
    try:
        raw = db.document(conn, job.org_id, job.session_id)
        if raw is None:
            return fail("the session's document is gone")
        doc = Document(raw)
        # Only what the developer sent opens a turn, for every part of the prep: a background task's event the
        # gateway read as a turn would be an empty message in the script, and the end of a span.
        openings = doc.asks(_openings(conn, job.org_id, doc))
        cand = study_prep.candidate(doc, openings, job.session_id)
        started = unix(raw.get("startedAt")) or (doc.calls[0].ts if doc.calls else None)
        github.sync(job.org_id)
        mirrors = Mirrors(settings.mirror_dir, job.org_id, github.token(job.org_id))
        start = resolve(doc, mirrors, started)
        # The session's other repos, each a checkout of its own (AL-223), where the session's reads of it fit: the
        # snapshot, the reference and every run start each one there.
        elsewhere = others(doc, start, mirrors, started)
        span = doc.span("main", cand.first_request_id, cand.last_request_id, openings)
        elsewhere = replace(elsewhere, checkouts=anchored(doc, span, start, elsewhere.checkouts))
    except (SpanError, StartError) as e:
        return fail(str(e))
    except Exception as e:  # one session's failure is reported, not the end of the others
        return fail(f"{type(e).__name__}: {e}")

    try:
        setup = db.setup(conn, job.org_id)
        provider = provider_of(setup, key)
        base = (setup.base_image if setup else None) or settings.base_image
        tips = image.tips_at(start.mirror, started)
        session_key = _session_key(setup, base, start, tips, elsewhere.checkouts, started)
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
            )
        except Exception as e:
            return fail(f"its session's snapshot could not be made: {type(e).__name__}: {e}")
        if made == "waiting":
            study_db.release_prep(conn, job, "waiting for its session's snapshot, which another worker is making")
            return f"{name}: waiting for its session's snapshot"
        if made == "failed":
            return fail(f"its session's snapshot could not be made: {'; '.join(ref)}")

        snap = study_prep.snapshot_of(doc, session_key, start.repo, start.path, elsewhere.checkouts)
        # Trees only, which a partial clone holds whole: nothing is fetched.
        present = lambda base, rel: bool(start.mirror.git("ls-tree", base, "--", rel).strip())  # noqa: E731
        steps.step("classify")
        model = model_of(setup, key, settings, None)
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
        # The gitignored files the session read whole, which every run lays in (`stand_ins.make`): its start too.
        found_whole = stand_ins.whole(
            replay_task.ReplayTask(study_prep.task_id(job.session_id), sandbox, host), blobs.get, home_of(snap.root)
        )
        steps.step("reference")
        reference = study_prep.reference(
            doc,
            cand,
            openings,
            start,
            provider,
            ref,
            have=[start.commit, *tips.values()],
            blobs=blobs,
            labels={"tuneloop.dev/org": job.org_id},
            others=elsewhere,
            files=found_whole,
        )
        steps.step("decisions")
        decided = study_decisions.extract(model, raw, cand.first_request_id)
    except snapshot.RunError as e:
        return fail(f"its replay did not finish: {e}")
    except (SpanError, ModelError) as e:
        return fail(str(e))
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
        title, used = titles.of_session(model_of(setup, key, settings, None), raw, start)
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


def model_for_setup(setup: db.Setup | None, key: ConfigKey | None, settings: Settings, dataset: str | None) -> Model:
    """The organization's mining model, on its Mining key, through the gateway."""
    if setup is None or not setup.mining_model or not setup.mining_key:
        raise ModelError("no mining model chosen: pick one on the Benchmarks tab")
    if key is None:
        raise ModelError("TUNELOOP_CONFIG_KEY is not set, so the Mining key cannot be opened")
    if not settings.gateway_url:
        raise ModelError("TUNELOOP_GATEWAY_URL is not set")
    return Model(settings.gateway_url, key.open(setup.mining_key, setup.org_id), setup.mining_model, dataset=dataset)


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
            problems.append("no mining model chosen: pick one on the Benchmarks tab")
        else:
            try:
                model_of(setup, key, settings, None).ping()
            except Exception as e:
                problems.append(f"the mining model: {type(e).__name__}: {e}")
        db.checked(conn, setup.org_id, "; ".join(problems)[:500] or None)


def draft_one(
    conn, job: db.DraftJob, settings: Settings, github, blobs: Blobs, key: ConfigKey | None, model_of=model_for_setup
) -> str:
    """Take one claimed task through classify-calls, draft and curate. A log line."""
    name = f"{job.org_id} {job.session_id} {job.agent_id} {job.first_request_id}"
    t0, used = time.time(), Usage()

    def finish(status: str, reasons: list[str]) -> str:
        db.finish_draft(
            conn,
            job,
            status=status,
            reasons=reasons,
            input_tokens=used.input + used.cache_read + used.cache_write,
            output_tokens=used.output,
            seconds=round(time.time() - t0, 1),
        )
        return f"{name}: draft {status}" + (f" ({'; '.join(reasons)[:200]})" if reasons else "")

    try:
        raw = db.document(conn, job.org_id, job.session_id)
        row = db.snapshot_row(conn, job.org_id, job.snapshot_key)
        if raw is None or row is None:
            return finish("dropped", ["the session's document or the task's snapshot is gone"])
        doc = Document(raw)
        openings = _openings(conn, job.org_id, doc)
        snap = _snapshot_of(doc, row, job.snapshot_key)
        root = snap.root
        mirror = mirror_of(github, settings, job.org_id, snap.repo)
        # Trees only, which a partial clone holds whole: nothing is fetched.
        present = lambda base, rel: bool(mirror.git("ls-tree", base, "--", rel).strip())
        setup = db.setup(conn, job.org_id)
        model = model_of(setup, key, settings, job.dataset_id)

        with db.session_lock(conn, job.org_id, job.session_id):
            have, learned = db.findings(conn, job.org_id, job.session_id), db.org_programs(conn, job.org_id)
            found = outside.classify(
                model,
                outside.Project(sorted(snap.checkouts), home_of(root), snap.cwd, snap.repo, learned),
                doc.calls,
                have.classified,
                have.judged,
            )
            db.save_findings(conn, job.org_id, job.session_id, setup.mining_model, found)
        used = used.add(found.usage)
        if found.failed:
            return finish("failed", ["classify-calls: " + f for f in found.failed[:3]])
        have = db.findings(conn, job.org_id, job.session_id)

        cand = Candidate(
            job.session_id,
            job.agent_id,
            job.first_request_id,
            job.last_request_id,
            job.task_type,
            job.turns,
            job.labels,
        )
        spec = draft(doc, cand, snap, openings, present, have.classes, have.writes, learned)
        # What fixes changed in the messages holds while what they changed is as drafted.
        edits = [e for e in db.edits(conn, job.org_id, job.task_key) if e.field != "reference"]
        if stale := fix.apply_edits(spec, edits):
            spec.provenance.notes = f"edits left out as stale: {', '.join(stale)}"
        db.save_draft(conn, job.org_id, job.task_key, spec)
        drafted = db.latest_draft(conn, job.org_id, job.task_key, stage="draft")
        # A code task its own calls changed nothing for has no reference: verify drops it, so it isn't curated.
        if spec.reference.kind == "text" and spec.task_type not in snapshot.CODE_TYPES:
            done = db.latest_draft(conn, job.org_id, job.task_key, stage="curated")
            if not done or done.parent_version != drafted.version:
                if carried := db.carried_reference(conn, job.org_id, job.task_key):
                    data, came_from = carried
                    spec.reference = Reference(
                        reference_kind(spec.task_type), "curated", {**data, "raw": spec.reference.data}
                    )
                    spec.provenance = Provenance("curated", f"fix v{fix.VERSION}: kept from {came_from}")
                else:
                    spec.reference, cost = curate(model, spec, doc, doc.turns(openings), snap, blobs)
                    used = used.add(cost)
                    spec.provenance = Provenance("curated", f"curate v{CURATE_VERSION}", setup.mining_model)
                db.save_draft(conn, job.org_id, job.task_key, spec, parent=drafted.version)
        return finish("ok", [])
    except SpanError as e:
        return finish("dropped", [str(e)])
    except Exception as e:  # one task's failure is reported, not the end of the others; tried again up to its cap
        return finish("failed", [f"{type(e).__name__}: {e}"[:500]])


def _openings(conn, org_id: str, doc: Document) -> set[str]:
    """The requests that open a turn: the captured ones' rows say (`turn_kind`), and an imported document, which
    has no rows, says itself (`turnKind`)."""
    ids = [e["requestId"] for e in doc.events if e.get("kind") == "user" and e.get("requestId")]
    return db.openings(conn, org_id, ids) | doc.declared_openings()


def _snapshot_of(doc: Document, row: dict, key: str) -> Snapshot:
    """The snapshot row as drafting and verifying read it."""
    start, state = (row["summary"] or {}).get("start") or {}, row["state"] or {}
    root = start["path"]
    cwd = (doc.git.get("start") or {}).get("cwd") or doc.project.get("cwd") or root
    return Snapshot(key, start["repo"], root, cwd, state, row["reference"], row["ended"])


def verify_one(
    conn,
    job: db.VerifyJob,
    settings: Settings,
    blobs: Blobs,
    key: ConfigKey | None,
    model_of=model_for_setup,
    provider_of=provider_for_setup,
) -> str:
    """Take one claimed spec version through the checks, the verifier and, if
    it passed, freezing. A log line."""
    name = f"{job.org_id} {job.task_key} v{job.version}"
    t0, used = time.time(), Usage()
    out = {"verdict": job.verdict, "checks": None, "findings": None, "model": None, "session": None, "ref": None}

    def finish(status: str, reasons: list[str]) -> str:
        db.finish_verify(
            conn,
            job,
            status=status,
            verdict=out["verdict"],
            checks=out["checks"],
            findings=out["findings"],
            model=out["model"],
            session=out["session"],
            reasons=reasons,
            input_tokens=used.input + used.cache_read + used.cache_write,
            output_tokens=used.output,
            seconds=round(time.time() - t0, 1),
            snapshot_ref=out["ref"],
        )
        return f"{name}: verify {status} {out['verdict'] or ''}".rstrip() + (
            f" ({'; '.join(reasons)[:200]})" if reasons else ""
        )

    try:
        held = db.draft_version(conn, job.org_id, job.task_key, job.version)
        row = db.snapshot_row(conn, job.org_id, job.snapshot_key)
        spec = load_spec(held.spec) if held else None
        raw = db.document(conn, job.org_id, spec.source.session_id) if spec else None
        if raw is None or row is None:
            out["verdict"] = "drop"
            return finish("ok", ["the task's spec, its snapshot or its session's document is gone"])
        if spec.content_hash() != job.spec_hash:
            raise RuntimeError("the spec version no longer hashes to what was claimed")
        doc = Document(raw)
        openings = _openings(conn, job.org_id, doc)
        snap = _snapshot_of(doc, row, job.snapshot_key)
        setup = db.setup(conn, job.org_id)
        model = model_of(setup, key, settings, job.dataset_id)
        out["ref"], out["model"] = row["ref"], setup.mining_model
        if job.verdict != "pass":
            used = used.add(
                _judge(conn, job, spec, doc, openings, snap, row, blobs, provider_of(setup, key), model, out)
            )
        if out["verdict"] == "pass":
            findings = out["findings"] or db.verification(conn, job).get("findings") or {}
            used = used.add(_freeze(conn, job, spec, raw, openings, row, findings, setup.mining_model, blobs, model))
        return finish("ok", [])
    except SpanError as e:
        out["verdict"] = "drop"
        return finish("ok", [str(e)])
    except Exception as e:  # one task's failure is reported, not the end of the others; tried again up to its cap
        return finish("failed", [f"{type(e).__name__}: {e}"[:500]])


def _judge(conn, job, spec, doc, openings, snap, row, blobs, provider, model, out) -> Usage:
    """The checks, then the verifier in the task's sandbox; what they found, into `out`."""
    turns = doc.turns(openings)
    data = spec.reference.data
    patch = (
        blobs.get(data["patch_blob"]).decode("utf-8", "replace")
        if spec.reference.kind == "code" and data.get("patch_blob")
        else ""
    )
    starting = {}
    if spec.reference.kind != "code":  # what the leakage scan reads: the files changed before the task
        for root, checkout in snap.checkouts.items():
            for rel, ref in (checkout.get("files") or {}).items():
                text = blobs.get(ref)
                if len(text) <= MAX_FILE:
                    starting[f"{root.rstrip('/')}/{rel}"] = text.decode("utf-8", "replace")
    facts = verify.Facts(
        turns,
        row["summary"] or {},
        [snap.root, *sorted(r for r in snap.checkouts if r != snap.root)],
        sorted(snap.state.get("outside") or {}),
        starting,
        patch,
    )
    checks = verify.checks(spec, facts)
    out["checks"], out["findings"] = [asdict(c) for c in checks], {}
    if verify.verdict(checks) == "drop":
        out["verdict"] = "drop"
        return Usage()
    box = provider.start(row["ref"], network=False, labels={"tuneloop.dev/org": job.org_id})
    try:
        if verify.needs_files(spec):
            checks += verify.citation_checks(spec, verify.SandboxFiles(box), facts)
            out["checks"] = [asdict(c) for c in checks]
        run = doc.run(spec.source.agent_id) if spec.source.agent_id != "main" else None
        fixed = db.fix_history(conn, job.org_id, db.root_of(conn, job.org_id, job.task_key))
        verify_agent.prepare(
            box, spec, snap, turns, run, doc.source, checks, fixed, patch, verify_agent.recordings(spec, doc.calls)
        )
        judged = verify_agent.judge(model, box, home=home_of(snap.cwd))  # the session snapshot installed there
        out["findings"] = {**judged.result, "verify_version": VERIFY_VERSION}
        out["verdict"] = verify_agent.verdict_of(judged.result)
        if out["verdict"] == "pass":  # only a task that freezes needs them: each named one, run once at the start
            # in the checkout replay runs them in: the one holding the task's start folder, from what freeze keeps
            work = replay_task.checkout_holding(snap.state.get("cwd") or snap.cwd, facts.checkouts)
            kept, dropped = verify_agent.run_tests(box, judged.result.get("tests") or [], work, home_of(snap.cwd))
            out["findings"].update(tests=kept, tests_dropped=dropped)
    finally:
        box.close()
    out["session"] = {
        "blob": blobs.put(json.dumps(judged.messages).encode()),
        "turns": judged.turns,
        "tool_calls": judged.tool_calls,
    }
    return judged.usage


def _freeze(conn, job, spec, raw, openings, row, findings, model_id, blobs, model) -> Usage:
    """A passed spec version, frozen and titled, and into its datasets."""
    task_id = freeze.task_id(job.task_key, job.spec_hash, row["ref"], VERIFY_VERSION)
    verification = {"verdict": "pass", "findings": findings, "model": model_id, "verify_version": VERIFY_VERSION}
    sandbox_half, host = freeze.halves(spec, job.version, raw, openings, row, verification, blobs)
    db.save_task(
        conn,
        db.Frozen(
            job.org_id,
            task_id,
            job.task_key,
            job.version,
            job.spec_hash,
            spec.source.session_id,
            spec.task_type,
            spec.source.labels,
            spec.repo,
            SPEC_VERSION,
            sandbox_half,
            host,
            f"freeze v{freeze.VERSION}",
            snapshot_version=VERSION,  # the claim's snapshot is this version's (`claim_verify`)
            verify_version=VERIFY_VERSION,
        ),
    )
    used = Usage()
    if not db.has_title(conn, job.org_id, task_id):
        try:  # a title for lists; the first message's first line when the model gives none
            title, used = titles.write(model, sandbox_half, host)
        except ModelError:
            title = ""
        db.save_title(
            conn,
            job.org_id,
            task_id,
            title or freeze.title_of(spec),
            f"titles v{titles.VERSION}",
            model_id,
            used.input + used.cache_read + used.cache_write,
            used.output,
        )
    db.add_to_datasets(conn, job.org_id, task_id, job.task_key)
    return used


def fix_one(
    conn, job: db.FixJob, settings: Settings, blobs: Blobs, key: ConfigKey | None, model_of=model_for_setup
) -> str:
    """Apply what the verifier asked of a task judged fix (`fix.py`). A log line."""
    name = f"{job.org_id} {job.task_key} v{job.version}"
    t0, used = time.time(), Usage()

    def finish(status: str, reasons: list[str], actions=(), result=None, model=None) -> str:
        db.finish_fix(
            conn,
            job,
            status=status,
            actions=list(actions),
            result=result or {},
            model=model,
            reasons=reasons,
            input_tokens=used.input + used.cache_read + used.cache_write,
            output_tokens=used.output,
            seconds=round(time.time() - t0, 1),
        )
        what = (result or {}).get("derived") or ", ".join((result or {}).get("edits") or []) or "nothing applied"
        return f"{name}: fix {status} ({what})" + (f" ({'; '.join(reasons)[:200]})" if reasons else "")

    try:
        held = db.draft_version(conn, job.org_id, job.task_key, job.version)
        findings = db.findings_at(conn, job.org_id, job.task_key, job.version, VERIFY_VERSION)
        fixes = fix.asked(findings)
        cand = db.mining_candidate(conn, job.org_id, job.task_key)
        if not fixes or held is None or cand is None:
            return finish("ok", [], fixes, {"edits": [], "skipped": [{"action": "all", "why": "nothing to apply"}]})
        spec = load_spec(held.spec)
        raw = db.document(conn, job.org_id, spec.source.session_id)
        if raw is None:
            return finish("ok", ["the session's document is gone"], fixes)
        doc = Document(raw)
        turns = doc.turns(_openings(conn, job.org_id, doc))
        setup = db.setup(conn, job.org_id)
        model = model_of(setup, key, settings, job.dataset_id)
        answer, cost = fix.ask(model, spec, fixes, turns, doc)
        used = used.add(cost)
        curated = db.latest_draft(conn, job.org_id, job.task_key, stage="curated")
        base = fix.originals(doc, spec, turns, load_spec(curated.spec) if curated else None)
        live = db.session_tasks(conn, job.org_id, cand["session_id"], cand["fingerprint"], cand["segmenter_version"])
        frozen = db.frozen_keys(conn, job.org_id, [c["task_key"] for c in live])
        done = fix.apply(
            spec,
            job.version,
            answer,
            fixes,
            turns,
            cand,
            base,
            live,
            frozen,
            job.org_id,
            held=db.edits(conn, job.org_id, job.task_key),
        )
        with conn.transaction():  # all of a fix or none of it: a half-written one would count as a round
            if done.span:
                db.save_fix_span(conn, done.span)
            db.save_edits(conn, job.org_id, done.edits, fix_key=job.task_key, fix_version=job.version)
            if done.spec:
                done.spec.provenance.model = setup.mining_model
                db.save_draft(conn, job.org_id, job.task_key, done.spec, parent=job.version)
            return finish("ok", [], fixes, done.result, setup.mining_model)
    except Exception as e:  # one task's failure is reported, not the end of the others; tried again up to its cap
        return finish("failed", [f"{type(e).__name__}: {e}"[:500]])


def record_versions(conn) -> None:
    """What this worker's claims take, for where each task stands to be read
    at (`db.record_versions`)."""
    db.record_versions(
        conn,
        snapshot_version=VERSION,
        draft_version=DRAFT_VERSION,
        verify_version=VERIFY_VERSION,
        max_rounds=fix.MAX_ROUNDS,
    )


class Tidy:
    """What no claim does, now and then, busy or not: each ready dataset, in
    turn, takes the frozen tasks it may hold but lacks, its own or reused, and
    once its tasks have all come to an end short of its size is mined again
    or done short (`db.close_datasets`). Every `every` seconds, and whenever
    the worker finds nothing to claim."""

    def __init__(self, every: float = 60.0, clock=time.time):
        self.every, self.clock, self.last = every, clock, None

    def __call__(self, conn, idle: bool) -> None:
        if not idle and self.last is not None and self.clock() - self.last < self.every:
            return
        self.last = self.clock()
        for dataset in db.close_datasets(conn):
            print(f"dataset {dataset}: done", flush=True)


def run(
    settings: Settings,
    blobs: Blobs,
    key: ConfigKey | None,
    once: bool = False,
    parallel: int = 1,
    interval: float = 30.0,
    label: mine.Label | None = None,
) -> None:
    github = GitHub(settings, key, blobs=blobs)
    label = label or mine.router_labels(settings.router, settings.database_url)

    def loop() -> None:
        conn = db.connect(settings.database_url)
        record_versions(conn)
        tidy = Tidy()
        while True:
            ds = db.claim_dataset(conn)
            if ds is not None:
                # The segmenter's cuts are asked of the mining model on the dataset's account.
                model_of = lambda org, dataset: model_for_setup(db.setup(conn, org), key, settings, dataset)  # noqa: E731
                print(mine.mine_one(conn, ds, label, model_of), flush=True)
            check_setups(conn, key, settings)
            task = db.claim_task(conn, version=VERSION)
            if task is not None:
                print(snapshot_one(conn, task, settings, github, blobs, key), flush=True)
            job = (
                db.claim_draft(conn, draft_version=DRAFT_VERSION, snapshot_version=VERSION)
                if settings.gateway_url
                else None
            )
            if job is not None:
                print(draft_one(conn, job, settings, github, blobs, key), flush=True)
            judged = (
                db.claim_verify(
                    conn, verify_version=VERIFY_VERSION, draft_version=DRAFT_VERSION, snapshot_version=VERSION
                )
                if settings.gateway_url
                else None
            )
            if judged is not None:
                print(verify_one(conn, judged, settings, blobs, key), flush=True)
            fixing = (
                db.claim_fix(conn, verify_version=VERIFY_VERSION, max_rounds=fix.MAX_ROUNDS, snapshot_version=VERSION)
                if settings.gateway_url
                else None
            )
            if fixing is not None:
                print(fix_one(conn, fixing, settings, blobs, key), flush=True)
            # Studies (docs/studies.md): sessions picked, then each kept one prepped for its runs.
            st = study_db.claim_study(conn)
            if st is not None:
                resolve, count = start_resolver(conn, github, settings), turn_counter(conn)
                print(study_pick.pick_one(conn, st, label, resolve, count), flush=True)
            prepping = study_db.claim_prep(conn, study_prep.VERSION) if settings.gateway_url else None
            if prepping is not None:
                print(prep_one(conn, prepping, settings, github, blobs, key), flush=True)
            titling = study_db.claim_title(conn) if settings.gateway_url else None
            if titling is not None:
                print(title_one(conn, titling, settings, key), flush=True)
            idle = (
                ds is None
                and task is None
                and job is None
                and judged is None
                and fixing is None
                and st is None
                and prepping is None
                and titling is None
            )
            tidy(conn, idle)
            if idle:
                if once:
                    return
                time.sleep(interval)

    threads = [threading.Thread(target=loop, daemon=True) for _ in range(parallel)]
    for t in threads:
        t.start()
    if not once:  # beside the claims, not one of them: a claim can hold its thread for hours
        threading.Thread(target=github.keep_synced, daemon=True, name="mirrors").start()
    for t in threads:
        t.join()
