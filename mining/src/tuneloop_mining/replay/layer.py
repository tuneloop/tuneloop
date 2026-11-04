"""A task's harness layer (docs/task-replay.md §5.2): its snapshot with the
pinned harnesses installed, made once per bundle of harness versions and
started by every cell of the task, for every model and run.

Not in the base image: that image's reference is part of every session
snapshot's key, so adding a harness there would make every snapshot again,
and again at each harness upgrade. A layer costs one sandbox per task and
bundle, with network for the install alone. Enterprise's per-task image
cache, made with each provider's own snapshots.
"""

from __future__ import annotations

from ..sandbox import Limits, Provider, SandboxError
from . import db, harness

INSTALL_TIMEOUT_S = 900


def bundle() -> str:
    """The harnesses a layer holds, at their versions: a new version is a new layer."""
    return ",".join(sorted(f"{name}={a.install.rsplit('@', 1)[-1]}" for name, a in harness.ADAPTERS.items()))


def build(provider: Provider, snapshot_ref: str, labels: dict[str, str] | None = None) -> str:
    """Install every harness on the task's snapshot and snapshot that."""
    sb = provider.start(snapshot_ref, network=True, limits=Limits(cpu=2, memory_mb=4096, timeout_s=3600),
                        labels=labels)
    try:
        for name, adapter in sorted(harness.ADAPTERS.items()):
            got = sb.exec(adapter.install, timeout=INSTALL_TIMEOUT_S)
            if got.code != 0:
                raise SandboxError(f"installing {name} failed: {(got.stderr or got.stdout).strip()[-500:]}")
            got = sb.exec(adapter.check, timeout=120)
            if got.code != 0:
                raise SandboxError(f"{name} does not run once installed: {(got.stderr or got.stdout).strip()[-500:]}")
        return sb.snapshot()
    finally:
        sb.close()


def ensure(conn, provider: Provider, org_id: str, snapshot: dict) -> tuple[str, str | None]:
    """(`ok`, ref) when the task's layer is ready, making it now if no worker is; (`wait`, None) while another
    worker makes it; (`failed`, why) once it has failed as often as it may."""
    key, b = snapshot["key"], bundle()
    state, got = db.claim_layer(conn, org_id, key, b, provider.name)
    if state != "mine":
        return state, got
    try:
        ref = build(provider, snapshot["ref"], labels={"tuneloop.dev/org": org_id, "tuneloop.dev/kind": "harness-layer"})
    except SandboxError as e:
        db.finish_layer(conn, org_id, key, b, ref=None, error=str(e)[:500])
        return "failed", str(e)
    db.finish_layer(conn, org_id, key, b, ref=ref, error=None)
    return "ok", ref
