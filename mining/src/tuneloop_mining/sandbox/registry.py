"""Images in a registry, for the Kubernetes provider's snapshots
(docs/internal/session-analytics.md, E5).

containerd starts pods only from registry images, so a snapshot is an image
pushed to the deployment's registry (`SNAPSHOT_REGISTRY`): the image the pod
started from, plus one layer of what changed in it. That is two operations,
both over the registry HTTP API v2, with no image builder:

  ensure   make an image the pod can start from, and later append to: copy it
           into the snapshot repository if it lives anywhere else (manifest
           and blobs, linux/amd64 only), and pin it by digest
  append   upload a layer, add it to a copy of the base's config
           (`rootfs.diff_ids`, history) and manifest, push both

Manifests are pushed as the exact bytes, under a tag that is their own digest
(`sha256-<hex>`), so a lifecycle rule for untagged images never expires one.
Docker v2 and OCI types are both accepted; an appended layer takes the
flavour of the manifest it joins, since registries refuse a mix.

Auth is per host. An ECR host uses `ecr:GetAuthorizationToken` (Basic,
refreshed before its 12 hours run out). Any other host answers a 401 with its
challenge: Basic, or the Bearer token handshake, sending the host's
credentials if it has some and going anonymous otherwise, which is how
public registries serve pulls. Credentials are only ever sent to the host
they belong to.
"""

from __future__ import annotations

import base64
import datetime
import hashlib
import io
import json
import os
import re
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, BinaryIO
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

import requests

from .base import SandboxError
from .layer import Layer

DOCKER_MANIFEST = "application/vnd.docker.distribution.manifest.v2+json"
DOCKER_LIST = "application/vnd.docker.distribution.manifest.list.v2+json"
OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json"
OCI_INDEX = "application/vnd.oci.image.index.v1+json"
IMAGES = {
    DOCKER_MANIFEST: "application/vnd.docker.image.rootfs.diff.tar.gzip",
    OCI_MANIFEST: "application/vnd.oci.image.layer.v1.tar+gzip",
}  # manifest type -> its gzip layer type
INDEXES = {DOCKER_LIST, OCI_INDEX}
ACCEPT = ", ".join([OCI_INDEX, DOCKER_LIST, OCI_MANIFEST, DOCKER_MANIFEST])

PLATFORM = {"os": "linux", "architecture": "amd64"}
ECR_HOST = re.compile(r"\d{12}\.dkr\.ecr(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?")


@dataclass(frozen=True)
class ImageRef:
    """`[host/]repo[:tag][@digest]`, with Docker Hub's defaults filled in."""

    host: str
    repo: str
    tag: str | None
    digest: str | None

    @classmethod
    def parse(cls, ref: str) -> ImageRef:
        name, _, digest = ref.partition("@")
        first, _, rest = name.partition("/")
        if rest and ("." in first or ":" in first or first == "localhost"):
            host, path = first, rest
        else:
            host, path = "docker.io", name
        path, _, tag = path.rpartition(":") if ":" in path.rsplit("/", 1)[-1] else (path, "", "")
        if host in ("docker.io", "index.docker.io"):
            host = "registry-1.docker.io"
            if "/" not in path:
                path = "library/" + path
        if not tag and not digest:
            tag = "latest"
        return cls(host, path, tag or None, digest or None)

    @property
    def reference(self) -> str:
        """What the API's `/manifests/<reference>` wants: the digest if pinned."""
        return self.digest or self.tag or "latest"

    def __str__(self) -> str:
        return f"{self.host}/{self.repo}" + (f"@{self.digest}" if self.digest else f":{self.tag}")


def _sha(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()


def _tag_for(digest: str) -> str:
    return digest.replace(":", "-")


class Registry:
    """The registry HTTP API v2, on any host.

    `credentials` maps a host to (username, password). `ecr` makes a boto3
    ECR client for a region. `endpoints` maps a host to the URL it is served
    at, for tests; otherwise it is https, or http for localhost as Docker
    does. Blobs move through temp files and upload in `chunk_size` pieces,
    so neither side of a copy holds a layer in memory.
    """

    def __init__(
        self,
        *,
        credentials: dict[str, tuple[str, str]] | None = None,
        ecr: Callable[[str], Any] | None = None,
        endpoints: dict[str, str] | None = None,
        chunk_size: int = 64 << 20,
        session: requests.Session | None = None,
    ):
        self._credentials = credentials or {}
        self._ecr = ecr or _boto3_ecr
        self._endpoints = endpoints or {}
        self.chunk_size = chunk_size
        self._session = session or requests.Session()
        self._auth: dict[tuple[str, str], tuple[str, float]] = {}  # (host, scope) -> (header, expiry)

    # Manifests and blobs.

    def manifest(self, host: str, repo: str, reference: str) -> tuple[str, bytes, str]:
        """(media type, exact bytes, digest)."""
        r = self._request("GET", host, repo, f"/v2/{repo}/manifests/{reference}", headers={"Accept": ACCEPT})
        _expect(r, 200, f"manifest {host}/{repo}:{reference}")
        body = r.content
        digest = _sha(body)
        if reference.startswith("sha256:") and digest != reference:
            raise SandboxError(f"{host}/{repo}@{reference}: the manifest served has digest {digest}")
        media_type = r.headers.get("Content-Type", "").split(";")[0].strip()
        if media_type not in IMAGES and media_type not in INDEXES:
            doc = json.loads(body)
            media_type = doc.get("mediaType") or (OCI_INDEX if "manifests" in doc else OCI_MANIFEST)
        return media_type, body, digest

    def has_manifest(self, host: str, repo: str, reference: str) -> bool:
        r = self._request("HEAD", host, repo, f"/v2/{repo}/manifests/{reference}", headers={"Accept": ACCEPT})
        return r.status_code == 200

    def put_manifest(self, host: str, repo: str, reference: str, media_type: str, body: bytes) -> str:
        r = self._request(
            "PUT",
            host,
            repo,
            f"/v2/{repo}/manifests/{reference}",
            push=True,
            headers={"Content-Type": media_type},
            data=body,
        )
        _expect(r, 201, f"pushing manifest {host}/{repo}:{reference}")
        digest = _sha(body)
        served = r.headers.get("Docker-Content-Digest")
        if served and served != digest:
            raise SandboxError(f"{host}/{repo}: pushed manifest {digest}, registry says {served}")
        return digest

    def has_blob(self, host: str, repo: str, digest: str) -> bool:
        r = self._request("HEAD", host, repo, f"/v2/{repo}/blobs/{digest}")
        return r.status_code == 200

    def get_blob(self, host: str, repo: str, digest: str, out: BinaryIO) -> None:
        """Download a blob into `out`, checking its digest. Registries often
        redirect to storage elsewhere; requests drops our Authorization header
        when the redirect changes host, as presigned URLs require."""
        r = self._request("GET", host, repo, f"/v2/{repo}/blobs/{digest}", stream=True)
        with r:
            _expect(r, 200, f"blob {host}/{repo}@{digest}")
            sha = hashlib.sha256()
            for chunk in r.iter_content(1 << 20):
                sha.update(chunk)
                out.write(chunk)
        if "sha256:" + sha.hexdigest() != digest:
            raise SandboxError(f"blob {host}/{repo}@{digest} arrived with digest sha256:{sha.hexdigest()}")

    def put_blob(self, host: str, repo: str, digest: str, data: BinaryIO, size: int) -> None:
        """Upload a blob unless it is there: monolithic when it fits in one
        chunk, else chunked PATCHes, then the closing PUT."""
        if self.has_blob(host, repo, digest):
            return
        r = self._request("POST", host, repo, f"/v2/{repo}/blobs/uploads/", push=True)
        _expect(r, 202, f"starting an upload to {host}/{repo}")
        location = self._location(host, r)
        if size > self.chunk_size:
            offset = 0
            while offset < size:
                chunk = data.read(self.chunk_size)
                r = self._request(
                    "PATCH",
                    host,
                    repo,
                    location,
                    push=True,
                    data=chunk,
                    headers={
                        "Content-Type": "application/octet-stream",
                        "Content-Range": f"{offset}-{offset + len(chunk) - 1}",
                    },
                )
                # 202 Accepted, as the distribution spec says; ECR answers 201 Created, with the same Location and
                # Range, and the upload goes on (seen 2026-11-20).
                _expect(r, (202, 201), f"uploading to {host}/{repo}")
                location = self._location(host, r)
                offset += len(chunk)
            body = b""
        else:
            body = data.read()
        r = self._request(
            "PUT",
            host,
            repo,
            _with_query(location, digest=digest),
            push=True,
            data=body,
            headers={"Content-Type": "application/octet-stream"},
        )
        _expect(r, 201, f"finishing the upload of {digest} to {host}/{repo}")

    def ping(self, host: str, repo: str) -> None:
        """Signed in, and the repository exists."""
        r = self._request("GET", host, repo, f"/v2/{repo}/tags/list?n=1")
        if r.status_code == 404:
            raise SandboxError(f"{host} has no repository {repo}: create it")
        _expect(r, 200, f"listing {host}/{repo}")

    # Transport and auth.

    def _url(self, host: str, path: str) -> str:
        if path.startswith(("http://", "https://")):
            return path
        base = self._endpoints.get(host)
        if base is None:
            scheme = "http" if host.split(":")[0] in ("localhost", "127.0.0.1") else "https"
            base = f"{scheme}://{host}"
        return base + path

    def _location(self, host: str, r: requests.Response) -> str:
        return urljoin(self._url(host, "/"), r.headers["Location"])

    def _request(
        self,
        method: str,
        host: str,
        repo: str,
        path: str,
        *,
        push: bool = False,
        headers: dict[str, str] | None = None,
        **kw,
    ) -> requests.Response:
        scope = f"repository:{repo}:pull,push" if push else f"repository:{repo}:pull"
        url = self._url(host, path)
        try:
            r = self._send(method, url, self._header(host, scope), headers, kw)
            if r.status_code == 401 and not ECR_HOST.fullmatch(host):
                if self._sign_in(host, scope, r.headers.get("WWW-Authenticate", "")):
                    r.close()
                    r = self._send(method, url, self._header(host, scope), headers, kw)
        except requests.RequestException as e:
            raise SandboxError(f"registry {host} unreachable: {e}") from e
        return r

    def _send(self, method, url, auth, headers, kw) -> requests.Response:
        headers = dict(headers or {})
        if auth:
            headers["Authorization"] = auth
        return self._session.request(method, url, headers=headers, timeout=(30, 300), **kw)

    def _header(self, host: str, scope: str) -> str | None:
        if m := ECR_HOST.fullmatch(host):
            cached = self._auth.get((host, ""))
            if cached and cached[1] > time.time():
                return cached[0]
            try:
                data = self._ecr(m.group(1)).get_authorization_token()["authorizationData"][0]
            except Exception as e:  # botocore's errors, or no credentials at all
                raise SandboxError(f"ECR refused an authorization token for {host}: {e}") from e
            expires = data["expiresAt"].timestamp() - 600
            self._auth[(host, "")] = ("Basic " + data["authorizationToken"], expires)
            return self._auth[(host, "")][0]
        cached = self._auth.get((host, scope)) or self._auth.get((host, "*"))
        if cached and cached[1] > time.time():
            return cached[0]
        return None

    def _sign_in(self, host: str, scope: str, challenge: str) -> bool:
        """Answer a 401's challenge; False if there is no way to."""
        scheme, _, params = challenge.partition(" ")
        params = dict(re.findall(r'(\w+)="([^"]*)"', params))
        user = self._credentials.get(host)
        basic = "Basic " + base64.b64encode(":".join(user).encode()).decode() if user else None
        if scheme.lower() == "basic":
            if not basic:
                return False
            self._auth[(host, "*")] = (basic, float("inf"))
            return True
        if scheme.lower() != "bearer" or "realm" not in params:
            return False
        query = {"scope": scope}
        if "service" in params:
            query["service"] = params["service"]
        r = self._session.get(
            params["realm"], params=query, timeout=(30, 60), headers={"Authorization": basic} if basic else {}
        )
        _expect(r, 200, f"a token from {params['realm']}")
        body = r.json()
        token = body.get("token") or body.get("access_token")
        # Docker's default lifetime is 60 seconds when none is given.
        expires = time.time() + max(int(body.get("expires_in") or 60) - 10, 10)
        self._auth[(host, scope)] = (f"Bearer {token}", expires)
        return True


def _boto3_ecr(region: str):
    import boto3

    return boto3.client("ecr", region_name=region)


def _expect(r: requests.Response, status: int | tuple[int, ...], what: str) -> None:
    if r.status_code not in (status if isinstance(status, tuple) else (status,)):
        raise SandboxError(f"{what}: HTTP {r.status_code} {r.text[:300]}".strip())


def _with_query(url: str, **params: str) -> str:
    parts = urlsplit(url)
    query = parse_qsl(parts.query) + list(params.items())
    return urlunsplit(parts._replace(query=urlencode(query)))


class Snapshots:
    """The snapshot repository (`<host>/<repo>`) and what is done to images
    in it."""

    def __init__(self, target: str, registry: Registry):
        host, _, repo = target.partition("/")
        if not repo or "@" in target or ":" in repo:
            raise SandboxError(f"SNAPSHOT_REGISTRY should be <host>/<repository>, with no tag: {target!r}")
        self.host, self.repo, self.registry = host, repo, registry

    def check(self) -> None:
        self.registry.ping(self.host, self.repo)

    def ensure(self, image: str) -> str:
        """`image`, pinned by digest in the snapshot repository: copied there
        first if it lives anywhere else."""
        ref = ImageRef.parse(image)
        media_type, body, digest = self.registry.manifest(ref.host, ref.repo, ref.reference)
        for _ in range(3):  # an index may point at another index
            if media_type not in INDEXES:
                break
            digest = _pick_platform(json.loads(body), image)
            media_type, body, digest = self.registry.manifest(ref.host, ref.repo, digest)
        if media_type not in IMAGES:
            raise SandboxError(f"{image}: unsupported manifest type {media_type}")
        if (ref.host, ref.repo) != (self.host, self.repo):
            self._copy(ref, media_type, body, digest)
        return f"{self.host}/{self.repo}@{digest}"

    def _copy(self, source: ImageRef, media_type: str, body: bytes, digest: str) -> None:
        if self.registry.has_manifest(self.host, self.repo, digest):
            return
        manifest = json.loads(body)
        for blob in [manifest["config"], *manifest["layers"]]:
            if self.registry.has_blob(self.host, self.repo, blob["digest"]):
                continue
            with tempfile.TemporaryFile() as f:
                self.registry.get_blob(source.host, source.repo, blob["digest"], f)
                size = f.tell()
                f.seek(0)
                self.registry.put_blob(self.host, self.repo, blob["digest"], f, size)
        self.registry.put_manifest(self.host, self.repo, _tag_for(digest), media_type, body)

    def append(self, base: str, layer: Layer, *, comment: str) -> str:
        """A new image: `base` (pinned, in this repository) plus `layer`."""
        ref = ImageRef.parse(base)
        if (ref.host, ref.repo) != (self.host, self.repo) or not ref.digest:
            raise SandboxError(f"can only append to an image pinned in {self.host}/{self.repo}: {base}")
        media_type, body, _ = self.registry.manifest(self.host, self.repo, ref.digest)
        manifest = json.loads(body)
        buf = io.BytesIO()
        self.registry.get_blob(self.host, self.repo, manifest["config"]["digest"], buf)
        config = json.loads(buf.getvalue())

        now = datetime.datetime.now(datetime.UTC).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        config["created"] = now
        config.setdefault("rootfs", {"type": "layers", "diff_ids": []})["diff_ids"].append(layer.diff_id)
        # History is optional; where an image has it, each layer has an entry.
        if "history" in config:
            config["history"].append({"created": now, "created_by": "tuneloop snapshot", "comment": comment})
        config_bytes = json.dumps(config, separators=(",", ":")).encode()
        config_digest = _sha(config_bytes)

        manifest["config"] = {**manifest["config"], "digest": config_digest, "size": len(config_bytes)}
        manifest["layers"].append({"mediaType": IMAGES[media_type], "size": layer.size, "digest": layer.digest})
        manifest_bytes = json.dumps(manifest, separators=(",", ":")).encode()

        with open(layer.path, "rb") as f:
            self.registry.put_blob(self.host, self.repo, layer.digest, f, os.path.getsize(layer.path))
        self.registry.put_blob(self.host, self.repo, config_digest, io.BytesIO(config_bytes), len(config_bytes))
        digest = self.registry.put_manifest(
            self.host, self.repo, _tag_for(_sha(manifest_bytes)), media_type, manifest_bytes
        )
        return f"{self.host}/{self.repo}@{digest}"


def _pick_platform(index: dict, image: str) -> str:
    for m in index.get("manifests", []):
        p = m.get("platform") or {}
        if p.get("os") == PLATFORM["os"] and p.get("architecture") == PLATFORM["architecture"]:
            return m["digest"]
    raise SandboxError(f"{image} has no {PLATFORM['os']}/{PLATFORM['architecture']} image")
