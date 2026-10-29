"""The snapshot worker: `python -m tuneloop_mining snapshot`.

Each pass checks the sandbox setups saved since it last looked, then claims a
task (`db.claim_task`) and takes it through:

  document  the session's stored document, and which of its requests open a
            turn, for the task's span
  start     where the session started, against the organization's mirrors
            (`router mirror` keeps them; `router github-token` gives git a
            token for the contents it fetches)
  session   the session's snapshot, made once and shared by its tasks
  run       the plan, the commits it needs, both phases, the gates
  rows      the task's snapshot row: its image, starting state and reference

A task the evidence can't place is `dropped` with the reason; one whose run
broke is `failed`, and tried again up to its cap.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import threading
import time
from dataclasses import dataclass, field

from . import db, image, sandbox, snapshot
from .blobs import Blobs
from .mirror import Mirrors
from .plan import build_plan
from .sealed import ConfigKey
from .session import Document, SpanError, unix
from .start import StartError, resolve

VERSION = snapshot.VERSION


@dataclass
class Settings:
    database_url: str
    mirror_dir: str = "mirrors"
    # The image sessions start from when an organization names none of its own.
    base_image: str = ""
    router: str = "router"
    mirror_every_s: int = 600

    @classmethod
    def from_env(cls) -> Settings:
        return cls(database_url=os.environ["DATABASE_URL"], mirror_dir=os.environ.get("ROUTER_MIRROR_DIR", "mirrors"),
                   base_image=os.environ.get("SANDBOX_BASE_IMAGE", ""), router=os.environ.get("ROUTER_BIN", "router"))


@dataclass
class GitHub:
    """Tokens and mirrors, through the router's own CLI: it holds the App's
    signing, which stays in one language."""

    settings: Settings
    _tokens: dict[str, tuple[str, float]] = field(default_factory=dict)
    _synced: dict[str, float] = field(default_factory=dict)
    _lock: threading.Lock = field(default_factory=threading.Lock)

    def _router(self, *args: str) -> str:
        env = {**os.environ, "DATABASE_URL": self.settings.database_url, "ROUTER_MIRROR_DIR": self.settings.mirror_dir}
        r = subprocess.run([self.settings.router, *args], capture_output=True, text=True, env=env, timeout=3600)
        if r.returncode:
            raise RuntimeError(f"router {args[0]} failed: {r.stderr.strip()[-300:]}")
        return r.stdout

    def token(self, org: str) -> str | None:
        with self._lock:
            held = self._tokens.get(org)
            if held and held[1] - time.time() > 600:  # a fetch can take a while
                return held[0]
            answer = json.loads(self._router("github-token", "--org", org))
            expires = unix(answer["expires_at"]) or time.time() + 3000
            self._tokens[org] = (answer["token"], expires)
            return answer["token"]

    def sync(self, org: str) -> None:
        with self._lock:
            if time.time() - self._synced.get(org, 0) < self.settings.mirror_every_s:
                return
            self._router("mirror", "--org", org)
            self._synced[org] = time.time()


def provider_for_setup(setup: db.Setup, key: ConfigKey | None):
    secret = key.open(setup.modal_token_secret, setup.org_id) if setup.provider == "modal" and key else None
    return sandbox.provider_for(setup.provider, modal_token_id=setup.modal_token_id, modal_token_secret=secret)


def _session_key(setup: db.Setup | None, base: str, start, tips: dict[str, str]) -> str:
    """A session snapshot is the provider's own: another provider, or another
    Modal workspace, can't start it."""
    made_by = [setup.provider, setup.modal_token_id or ""] if setup else []
    body = json.dumps([made_by, base, start.repo, start.path, start.commit, sorted(tips.items()), image.RECIPE_VERSION])
    return hashlib.sha256(body.encode()).hexdigest()[:24]


def snapshot_one(conn, task: db.Task, settings: Settings, github, blobs: Blobs, key: ConfigKey | None,
                 provider_of=provider_for_setup) -> str:
    """Take one claimed task to its row. A log line."""
    name = f"{task.org_id} {task.session_id} {task.agent_id} {task.first_request_id}"
    t0 = time.time()

    def finish(status: str, reasons: list[str], **fields) -> str:
        db.finish_task(conn, task, status=status, reasons=reasons, seconds=round(time.time() - t0, 1),
                       ref=fields.get("ref"), state=fields.get("state"), reference=fields.get("reference"),
                       summary=fields.get("summary"), session_key=fields.get("session_key"))
        return f"{name}: {status}" + (f" ({'; '.join(reasons)[:200]})" if reasons else "")

    try:
        raw = db.document(conn, task.org_id, task.session_id)
        if raw is None:
            return finish("dropped", ["the session's document is gone"])
        doc = Document(raw)
        ids = [e["requestId"] for e in doc.events if e.get("kind") == "user" and e.get("requestId")]
        span = doc.span(task.agent_id, task.first_request_id, task.last_request_id, db.openings(conn, task.org_id, ids))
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
        made, session_ref = _session_snapshot(conn, task, provider, base, start, started, session_key)
        if made == "waiting":
            # Not a failure: the claim leaves the session's tasks alone until it's made.
            db.release_task(conn, task, "waiting for its session's snapshot, which another worker is making")
            return f"{name}: waiting for its session's snapshot"
        if made == "failed":
            return finish("failed", [f"its session's snapshot could not be made: {'; '.join(session_ref)}"[:500]],
                          session_key=session_key)
        pack = image.needs_pack(start.mirror, plan["needs"], have=[start.commit, *tips.values()])
        ran = snapshot.run(provider, session_ref, plan, pack, labels={"tuneloop.dev/org": task.org_id})
        v = snapshot.verdict(plan, ran, task.task_type,
                             evidence_of=lambda files: snapshot.evidence(start.mirror, files, plan["started"]))
        reference = None
        if v["reference"]:
            r = v["reference"]
            reference = {"patch_blob": blobs.put(r["patch"].encode()), "files": r["files"], "evidence": r["evidence"],
                         "files_without_evidence": r["files_without_evidence"]}
        summary = {**v["summary"], "start": {"how": start.how, "guessed": start.guessed, "dirty": start.dirty,
                                              "commit": start.commit, "repo": start.repo, "path": start.path}}
        return finish(v["status"], v["reasons"], ref=ran["ref"], state=snapshot.state_of(ran, blobs),
                      reference=reference, summary=summary, session_key=session_key)
    except Exception as e:
        return finish("failed", [f"{type(e).__name__}: {e}"[:500]])


def _session_snapshot(conn, task, provider, base, start, started, key) -> tuple[str, str | list[str] | None]:
    """The session's snapshot, made now if no one has: `("ok", ref)`;
    `("waiting", None)` while another worker makes it; `("failed", reasons)`
    when it can't be made, its attempts spent, so its tasks fail too rather
    than wait on what no one will make."""
    held = db.session_snapshot(conn, task.org_id, key)
    if held and held[0] == "ok":
        return "ok", held[1]
    checkouts = [{"path": start.path, "repo": start.repo, "commit": start.commit}]
    if not db.claim_session_snapshot(conn, task.org_id, key, task.session_id, task.provider, checkouts):
        held = db.session_snapshot(conn, task.org_id, key)
        if held and held[0] == "ok":
            return "ok", held[1]
        if held and held[0] == "failed":
            return "failed", held[2] or ["it failed"]
        return "waiting", None
    t0 = time.time()
    try:
        ref, made = image.session_snapshot(provider, base, start, started, labels={"tuneloop.dev/org": task.org_id})
    except Exception as e:
        db.finish_session_snapshot(conn, task.org_id, key, status="failed", ref=None,
                                   reasons=[f"{type(e).__name__}: {e}"[:500]], seconds=round(time.time() - t0, 1))
        raise
    db.finish_session_snapshot(conn, task.org_id, key, status="ok", ref=ref, reasons=made["failed"],
                               seconds=made["seconds"])
    return "ok", ref


def check_setups(conn, key: ConfigKey | None, provider_of=provider_for_setup) -> None:
    """Each setup saved since the last check: does its provider answer?"""
    for setup in db.unchecked(conn):
        try:
            provider_of(setup, key).check()
            db.checked(conn, setup.org_id, None)
        except Exception as e:
            db.checked(conn, setup.org_id, f"{type(e).__name__}: {e}"[:500])


def run(settings: Settings, blobs: Blobs, key: ConfigKey | None, once: bool = False, parallel: int = 1,
        interval: float = 30.0) -> None:
    github = GitHub(settings)

    def loop() -> None:
        conn = db.connect(settings.database_url)
        while True:
            check_setups(conn, key)
            task = db.claim_task(conn, version=VERSION)
            if task is None:
                if once:
                    return
                time.sleep(interval)
                continue
            print(snapshot_one(conn, task, settings, github, blobs, key), flush=True)

    threads = [threading.Thread(target=loop, daemon=True) for _ in range(parallel)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
