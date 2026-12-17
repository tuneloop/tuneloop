"""The harness image (docs/internal/sandbox-images.md, AL-284): every harness a run can use, at the versions `harness.py`
pins, on a Node of its own, built from `harness.Dockerfile` once per organization, provider and bundle of
versions, and mounted read-only into every sandbox that runs a harness (a study's runs, their grading and
judging). Built when one of the organization's studies starts (`prebuild`, on the replay worker's thread of its
own), so it is ready by the time the study's sessions are prepped; a run that finds none builds it then.

Not in the base image, and not a layer on each session's snapshot: either way every harness version bump would
make every session's snapshot or layer again, and a layer per session was 1.88 GB to save (AL-284). The row is its
own claim, as a session snapshot's is: a run that finds another worker making it waits its turn.

Published (AL-288): CI pushes each bundle's image, public, for linux/amd64 and linux/arm64, tagged by the bundle's
digest (`published`, .github/workflows/images.yml), so every install on the same pins runs the same bytes (a
build resolves each harness's own dependencies on the day it runs). A Docker organization pulls it, and builds it
from the Dockerfile (`Provider.build`) only when the pull fails: offline, or pins nobody has published, as on a
change not yet merged. A Modal organization builds it in its own workspace, as before, until a registry image is
known to mount there.
"""

from __future__ import annotations

import hashlib
import os
from pathlib import Path

from .. import db as mining_db
from ..sandbox import Limits, Provider, Sandbox, SandboxError
from ..sandbox.base import KIND
from . import db, harness

DOCKERFILE = Path(__file__).with_name("harness.Dockerfile")
NODE_VERSION = "24.22.3"  # the harnesses' own; an LTS line every one of them supports
MOUNT = "/opt/tuneloop"
MOUNTS = ("docker", "kubernetes", "modal")  # the providers whose sandboxes mount one: every organization's studies
PULLS = ("docker", "kubernetes")  # of those, the ones that pull the published one first (Kubernetes only pulls)
BUILDS = ("docker", "modal")  # the ones that can build an image: the recipe agent's repo images too (`recipe_job`)
REPOSITORY = "ghcr.io/tuneloop/harness"
# Where npm put them before (`npm install -g`), so every command that names one, a harness's or the grader's,
# finds it on any PATH a sandbox's image sets. `-f`: a base image that has one of its own (a dev image with Claude
# Code) runs ours.
LINK = f"mkdir -p /usr/local/bin && ln -sf {MOUNT}/bin/* /usr/local/bin/"


def args() -> dict[str, str]:
    """The Dockerfile's build arguments: every version it installs."""
    return {
        "NODE_VERSION": NODE_VERSION,
        "CLAUDE_CODE_VERSION": harness.CLAUDE_CODE_VERSION,
        "CODEX_VERSION": harness.CODEX_VERSION,
        "OPENCODE_VERSION": harness.OPENCODE_VERSION,
        "RIPGREP_VERSION": harness.RIPGREP_VERSION,
        "PI_VERSION": harness.PI_VERSION,
        "ANTIGRAVITY_RELEASE": harness.ANTIGRAVITY_RELEASE,
        "ANTIGRAVITY_AMD64_SHA512": harness.ANTIGRAVITY_AMD64_SHA512,
        "ANTIGRAVITY_ARM64_SHA512": harness.ANTIGRAVITY_ARM64_SHA512,
    }


def bundle() -> str:
    """What the image holds, as its row names it: each harness at its version, its Node and ripgrep, and the
    Dockerfile's own digest, so a change to how it installs them is a new image too."""
    parts = [f"{name}={a.version}" for name, a in harness.ADAPTERS.items()]
    parts += [f"node={NODE_VERSION}", f"ripgrep={harness.RIPGREP_VERSION}"]
    parts.append(f"dockerfile={hashlib.sha256(DOCKERFILE.read_bytes()).hexdigest()[:12]}")
    return ",".join(sorted(parts))


def published() -> str:
    """The image CI publishes of this bundle, tagged by its digest.

    Set `SANDBOX_HARNESS_IMAGE` to override: a bare repository (no tag or digest)
    gets the bundle's digest tag appended; a full ref (`repo:tag` or `repo@digest`)
    is used as given.
    """
    tag = hashlib.sha256(bundle().encode()).hexdigest()[:12]
    override = os.environ.get("SANDBOX_HARNESS_IMAGE", "").strip()
    if not override:
        return f"{REPOSITORY}:{tag}"
    if "@" in override or ":" in override.rsplit("/", 1)[-1]:
        return override
    return f"{override}:{tag}"


def ensure(conn, provider: Provider, org_id: str) -> tuple[str, str | None]:
    """(`ok`, ref) when the organization has the image, pulling or building it now if no worker is; (`wait`, None)
    while another worker makes it; (`failed`, why) once it has failed as often as it may."""
    b = bundle()
    state, got = db.claim_image(conn, org_id, provider.name, b, "pull" if provider.name in PULLS else "build")
    if state != "mine":
        return state, got
    if provider.name in PULLS:
        try:
            ref = provider.pull(published())
        except SandboxError as e:
            print(f"harness image {org_id} {provider.name}: building it, since {e}"[:500], flush=True)
            db.image_built(conn, org_id, provider.name, b)
        else:
            db.finish_image(conn, org_id, provider.name, b, ref=ref, error=None)
            return "ok", ref
    try:
        ref = provider.build(
            DOCKERFILE.read_text(), args=args(), labels={"tuneloop.dev/org": org_id, KIND: "harness-image"}
        ).ref
    except SandboxError as e:
        db.finish_image(conn, org_id, provider.name, b, ref=None, error=str(e)[:500])
        return "failed", str(e)
    db.finish_image(conn, org_id, provider.name, b, ref=ref, error=None)
    return "ok", ref


def prebuild(conn, provider_of) -> list[str]:
    """Each organization's image, built now when one of its studies has started and it has none
    (`db.images_wanted`), one organization after another: a line for each. One whose provider won't open is said,
    and the next built."""
    b, out = bundle(), []
    for org_id in db.images_wanted(conn, b, MOUNTS):
        try:
            provider = provider_of(mining_db.setup(conn, org_id))
        except SandboxError as e:
            out.append(f"harness image {org_id}: no provider: {e}"[:500])
            continue
        state, got = ensure(conn, provider, org_id)
        out.append(
            f"harness image {org_id} {provider.name}: {state}" + (f" ({got})"[:500] if state == "failed" else "")
        )
    return out


def start(provider: Provider, image: str, ref: str, *, limits: Limits, labels: dict[str, str] | None) -> Sandbox:
    """A sandbox from `image` (a session's snapshot), with no network, the harness image `ref` mounted at MOUNT and
    its commands linked onto PATH. Closed again when they won't link."""
    sb = provider.start(image, network=False, limits=limits, labels=labels, mounts={MOUNT: ref})
    got = sb.exec(LINK, timeout=60)
    if got.code != 0:
        sb.close()
        raise SandboxError(f"the harnesses would not link onto the sandbox's PATH: {(got.stderr or got.stdout)[-300:]}")
    return sb
