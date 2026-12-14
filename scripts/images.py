#!/usr/bin/env python3
"""What .github/workflows/images.yml publishes: every image a pin in this checkout names that the registry
doesn't have yet. A tag is never pushed twice.

  python3 scripts/images.py plan

prints `router=`, `on_router=` and `rest=` lines (for $GITHUB_OUTPUT), each a JSON list of the images to build,
and says on stderr what it found. The mining and control-plane images are built after the router (`on_router`),
since each copies the router's `router` binary.

The pins:

  router, control-plane, mining   the version in docker-compose.yml's `x-images`, the same for all three; private
                                  until the repository is public
  sandbox                         DEFAULT_BASE_IMAGE, the same in mining's worker.py and cp-store's sandbox.ts
  harness                         harness_image.published(), named by the digest of the versions it installs
                                  (read with mining's own Python, so `uv` must be installed)

A published sandbox number must still be its Dockerfile's: a change to its instructions (comments aside) under
a number already published would never reach anyone, so it fails here, asking for the next number.

The registry is read over its HTTP API, signed in as GHCR_USER with GHCR_TOKEN when both are set (CI: the
workflow's own token), anonymously otherwise. A package that doesn't exist yet and one this token may not read
both answer "denied"; either is planned, and the push says which it was.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REGISTRY = "ghcr.io"
OWNER = os.environ.get("GITHUB_REPOSITORY_OWNER", "tuneloop").lower()
_REPOSITORY = os.environ.get("GITHUB_REPOSITORY", f"{OWNER}/tuneloop-router")
_SERVER_URL = os.environ.get("GITHUB_SERVER_URL", "https://github.com").rstrip("/")
SOURCE = f"{_SERVER_URL}/{_REPOSITORY}"
SANDBOX_DOCKERFILE = "mining/sandbox-image/Dockerfile"
HARNESS_DOCKERFILE = "mining/src/tuneloop_mining/replay/harness.Dockerfile"
ACCEPT = ", ".join(
    [
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
    ]
)


class Refused(Exception):
    pass


def stack_version() -> str:
    """The one version docker-compose.yml's `x-images` names for the router, control plane and mining."""
    text = (ROOT / "docker-compose.yml").read_text()
    found = dict(
        re.findall(rf"{REGISTRY}/[^/\s]+/(router|control-plane|mining):\$\{{TUNELOOP_VERSION:-([^}}]+)\}}", text)
    )
    if set(found) != {"router", "control-plane", "mining"}:
        raise Refused(f"docker-compose.yml names {sorted(found)} of router, control-plane and mining")
    if len(set(found.values())) != 1:
        raise Refused(f"docker-compose.yml names more than one version: {found}")
    return found["router"]


def sandbox_ref() -> str:
    py = re.search(
        r'^DEFAULT_BASE_IMAGE = "([^"]+)"', (ROOT / "mining/src/tuneloop_mining/worker.py").read_text(), re.M
    )
    ts = re.search(
        r"^export const DEFAULT_BASE_IMAGE = '([^']+)'",
        (ROOT / "control-plane/packages/store/src/sandbox.ts").read_text(),
        re.M,
    )
    if not py or not ts:
        raise Refused("DEFAULT_BASE_IMAGE not found in worker.py or sandbox.ts")
    if py[1] != ts[1]:
        raise Refused(f"the mining service starts sandboxes from {py[1]} and the control plane says {ts[1]}")
    match = re.fullmatch(rf"{re.escape(REGISTRY)}/[^/]+/sandbox:(.+)", py[1])
    if not match:
        raise Refused(f"DEFAULT_BASE_IMAGE {py[1]} is not a {REGISTRY}/<owner>/sandbox:<tag> reference")
    return f"{REGISTRY}/{OWNER}/sandbox:{match[1]}"


def instructions(path: str) -> str:
    """A Dockerfile's digest, comments and blank lines aside."""
    lines = [
        line for line in (ROOT / path).read_text().splitlines() if line.strip() and not line.lstrip().startswith("#")
    ]
    return hashlib.sha256("\n".join(lines).encode()).hexdigest()


def harness() -> dict:
    code = (
        "import json; from tuneloop_mining.replay import harness_image as h; "
        "print(json.dumps({'ref': h.published(), 'args': h.args(), 'bundle': h.bundle()}))"
    )
    env = {**os.environ, "SANDBOX_HARNESS_IMAGE": f"{REGISTRY}/{OWNER}/harness"}
    got = subprocess.run(
        ["uv", "run", "--frozen", "python", "-c", code], cwd=ROOT / "mining", capture_output=True, text=True, env=env
    )
    if got.returncode:
        raise Refused(f"mining's Python would not say the harness image: {got.stderr.strip()[-500:]}")
    return json.loads(got.stdout.strip().splitlines()[-1])


class Registry:
    def __init__(self):
        user, token = os.environ.get("GHCR_USER"), os.environ.get("GHCR_TOKEN")
        self.basic = base64.b64encode(f"{user}:{token}".encode()).decode() if user and token else None
        self.tokens: dict[str, str | None] = {}

    def _token(self, repo: str) -> str | None:
        if repo not in self.tokens:
            req = urllib.request.Request(f"https://{REGISTRY}/token?service={REGISTRY}&scope=repository:{repo}:pull")
            if self.basic:
                req.add_header("Authorization", f"Basic {self.basic}")
            try:
                with urllib.request.urlopen(req, timeout=30) as r:
                    self.tokens[repo] = json.load(r).get("token")
            except urllib.error.HTTPError as e:
                if e.code not in (401, 403):
                    raise
                self.tokens[repo] = None
        return self.tokens[repo]

    def get(self, repo: str, path: str, accept: str | None = None) -> tuple[int, bytes]:
        token = self._token(repo)
        if token is None:
            return 403, b""
        req = urllib.request.Request(
            f"https://{REGISTRY}/v2/{repo}/{path}", headers={"Authorization": f"Bearer {token}"}
        )
        if accept:
            req.add_header("Accept", accept)
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            if e.code in (401, 403, 404):
                return e.code, b""
            raise

    def manifest(self, ref: str) -> dict | None:
        """The tag's manifest (an index, for ours), or None when it isn't published or this token can't see it."""
        repo, tag = ref.removeprefix(f"{REGISTRY}/").rsplit(":", 1)
        code, body = self.get(repo, f"manifests/{tag}", ACCEPT)
        return json.loads(body) if code == 200 else None

    def labels(self, ref: str, manifest: dict) -> dict:
        """The linux/amd64 image's labels."""
        repo = ref.removeprefix(f"{REGISTRY}/").rsplit(":", 1)[0]
        if "manifests" in manifest:
            amd64 = [m for m in manifest["manifests"] if (m.get("platform") or {}).get("architecture") == "amd64"]
            if not amd64:
                return {}
            code, body = self.get(repo, f"manifests/{amd64[0]['digest']}", ACCEPT)
            manifest = json.loads(body) if code == 200 else {}
        config = (manifest.get("config") or {}).get("digest")
        if not config:
            return {}
        code, body = self.get(repo, f"blobs/{config}")
        return (json.loads(body).get("config") or {}).get("Labels") or {} if code == 200 else {}


def image(
    name: str, ref: str, context: str, file: str, *, args: dict | None = None, labels: dict | None = None
) -> dict:
    labels = {
        "org.opencontainers.image.source": SOURCE,
        "org.opencontainers.image.revision": os.environ.get("GITHUB_SHA", ""),
        **(labels or {}),
    }
    return {
        "name": name,
        "ref": ref,
        "repository": ref.rsplit(":", 1)[0],
        "context": context,
        "file": file,
        "build_args": "\n".join(f"{k}={v}" for k, v in (args or {}).items()),
        "labels": "\n".join(f"{k}={v}" for k, v in labels.items()),
    }


def plan() -> dict[str, list[dict]]:
    v = stack_version()
    router_ref = f"{REGISTRY}/{OWNER}/router:{v}"
    sandbox = sandbox_ref()
    h = harness()
    sandbox_digest = instructions(SANDBOX_DOCKERFILE)
    wanted = {
        "router": [image("router", router_ref, ".", "Dockerfile")],
        "on_router": [
            image(
                "mining",
                f"{REGISTRY}/{OWNER}/mining:{v}",
                "mining",
                "mining/Dockerfile",
                args={"ROUTER_IMAGE": router_ref},
            ),
            image(
                "control-plane",
                f"{REGISTRY}/{OWNER}/control-plane:{v}",
                "control-plane",
                "control-plane/Dockerfile",
                args={"ROUTER_IMAGE": router_ref},
            ),
        ],
        "rest": [
            image(
                "sandbox",
                sandbox,
                "mining/sandbox-image",
                SANDBOX_DOCKERFILE,
                labels={"tuneloop.dev/dockerfile": sandbox_digest},
            ),
            image(
                "harness",
                h["ref"],
                str(Path(HARNESS_DOCKERFILE).parent),
                HARNESS_DOCKERFILE,
                args=h["args"],
                labels={"tuneloop.dev/kind": "harness-image", "tuneloop.dev/bundle": h["bundle"]},
            ),
        ],
    }
    registry, out = Registry(), {}
    for group, images in wanted.items():
        out[group] = []
        for img in images:
            manifest = registry.manifest(img["ref"])
            if manifest is None:
                print(f"{img['ref']}: not published (or not readable with this token), so planned", file=sys.stderr)
                out[group].append(img)
                continue
            if img["name"] == "sandbox":
                was = registry.labels(img["ref"], manifest).get("tuneloop.dev/dockerfile")
                if was != sandbox_digest:
                    raise Refused(
                        f"{SANDBOX_DOCKERFILE} has changed since {sandbox} was published (its instructions' digest "
                        f"{sandbox_digest[:12]}, the image's {(was or 'none')[:12]}): a tag is never pushed twice, so "
                        "name the next number in DEFAULT_BASE_IMAGE (worker.py and sandbox.ts)"
                    )
            print(f"{img['ref']}: published", file=sys.stderr)
    return out


def main(argv: list[str]) -> int:
    if argv[1:] != ["plan"]:
        print(__doc__, file=sys.stderr)
        return 2
    try:
        out = plan()
    except Refused as e:
        print(f"::error::{e}", file=sys.stderr)
        return 1
    for group, images in out.items():
        print(f"{group}={json.dumps(images, separators=(',', ':'))}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
