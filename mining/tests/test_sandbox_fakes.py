"""Fakes shared by the sandbox tests: a registry speaking the HTTP API v2 from
a dict, and helpers that build real images in it.

The registry is a real `http.server` in a thread, so the client's own HTTP
code runs: Accept negotiation on manifests, blob HEAD and GET (GET redirects
to a "storage" host that refuses an Authorization header, as S3 does),
monolithic and chunked uploads, manifest PUT that checks its blobs are there,
and either auth scheme: Basic, or the Bearer token handshake.
"""

from __future__ import annotations

import base64
import functools
import gzip
import hashlib
import io
import json
import re
import subprocess
import tarfile
import threading
import uuid
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

DOCKER_MANIFEST = "application/vnd.docker.distribution.manifest.v2+json"
DOCKER_LIST = "application/vnd.docker.distribution.manifest.list.v2+json"
DOCKER_CONFIG = "application/vnd.docker.container.image.v1+json"
DOCKER_LAYER = "application/vnd.docker.image.rootfs.diff.tar.gzip"
OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json"
OCI_INDEX = "application/vnd.oci.image.index.v1+json"
OCI_CONFIG = "application/vnd.oci.image.config.v1+json"
OCI_LAYER = "application/vnd.oci.image.layer.v1.tar+gzip"


def sha(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()


@dataclass
class FakeRegistry:
    """`auth`: None (open), "token" (Bearer handshake, anonymous pulls,
    pushes need `user`), or "basic" (every request needs `user`)."""

    auth: str | None = None
    user: tuple[str, str] | None = None
    repos: set[str] = field(default_factory=set)
    blobs: dict[tuple[str, str], bytes] = field(default_factory=dict)
    manifests: dict[tuple[str, str], tuple[str, bytes]] = field(default_factory=dict)
    uploads: dict[str, bytearray] = field(default_factory=dict)
    log: list[tuple[str, str]] = field(default_factory=list)
    tokens: dict[str, str] = field(default_factory=dict)
    # What a chunk's PATCH answers: 202 Accepted, as the distribution spec says; ECR answers 201 (seen 2026-11-20).
    patch_status: int = 202

    def __post_init__(self) -> None:
        registry = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                registry._handle(self, "GET")

            def do_HEAD(self):
                registry._handle(self, "HEAD")

            def do_POST(self):
                registry._handle(self, "POST")

            def do_PATCH(self):
                registry._handle(self, "PATCH")

            def do_PUT(self):
                registry._handle(self, "PUT")

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True)
        self.thread.start()

    @property
    def port(self) -> int:
        return self.server.server_address[1]

    @property
    def host(self) -> str:
        return f"127.0.0.1:{self.port}"

    @property
    def url(self) -> str:
        return f"http://{self.host}"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    # What tests look at.

    def calls(self, method: str, pattern: str = "") -> list[str]:
        return [p for m, p in self.log if m == method and pattern in p]

    def manifest(self, repo: str, ref: str) -> tuple[str, dict]:
        media_type, body = self.manifests[(repo, ref)]
        return media_type, json.loads(body)

    def blob(self, repo: str, digest: str) -> bytes:
        return self.blobs[(repo, digest)]

    # The server.

    def _handle(self, h: BaseHTTPRequestHandler, method: str) -> None:
        url = urlsplit(h.path)
        query = {k: v[0] for k, v in parse_qs(url.query).items()}
        body = h.rfile.read(int(h.headers.get("Content-Length") or 0))
        self.log.append((method, h.path))

        if url.path == "/token":
            return self._token(h, query)
        if url.path.startswith("/storage/"):
            # Like a presigned S3 URL: a second credential is an error.
            if h.headers.get("Authorization"):
                return self._reply(h, 400, b"two credentials")
            repo, digest = url.path[len("/storage/") :].rsplit("/", 1)
            return self._reply(h, 200, self.blobs[(repo, digest)])

        if url.path == "/v2/":
            if not self._authorized(h, "", "pull"):
                return self._challenge(h, "")
            return self._reply(h, 200, b"{}")

        m = re.fullmatch(r"/v2/(.+)/(manifests|blobs|tags)/(.*)", url.path)
        if not m:
            return self._reply(h, 404, b"no route")
        repo, kind, rest = m.groups()
        action = "pull" if method in ("GET", "HEAD") else "push"
        if not self._authorized(h, repo, action):
            return self._challenge(h, repo, action)
        if repo not in self.repos:
            return self._error(h, 404, "NAME_UNKNOWN")

        if kind == "tags":
            tags = sorted(r for (n, r), _ in self.manifests.items() if n == repo and not r.startswith("sha256:"))
            return self._reply(h, 200, json.dumps({"name": repo, "tags": tags}).encode())
        if kind == "manifests":
            return self._manifests(h, method, repo, rest, body)
        if rest.startswith("uploads/"):
            return self._upload(h, method, repo, rest[len("uploads/") :], query, body)
        return self._blob(h, method, repo, rest)

    def _manifests(self, h, method, repo, ref, body):
        if method in ("GET", "HEAD"):
            found = self.manifests.get((repo, ref))
            accept = {a.split(";")[0].strip() for a in h.headers.get("Accept", "").split(",")}
            # Registries answer only in a type the client said it accepts.
            if not found or found[0] not in accept:
                return self._error(h, 404, "MANIFEST_UNKNOWN")
            media_type, data = found
            return self._reply(h, 200, data, media_type, {"Docker-Content-Digest": sha(data)}, method == "HEAD")
        media_type = h.headers.get("Content-Type", "")
        doc = json.loads(body)
        wanted = [d["digest"] for d in [doc.get("config"), *doc.get("layers", [])] if d]
        if any((repo, d) not in self.blobs for d in wanted):
            return self._error(h, 400, "MANIFEST_BLOB_UNKNOWN")
        if any((repo, d["digest"]) not in self.manifests for d in doc.get("manifests", [])):
            return self._error(h, 400, "MANIFEST_UNKNOWN")
        self.manifests[(repo, ref)] = (media_type, body)
        self.manifests[(repo, sha(body))] = (media_type, body)
        return self._reply(
            h, 201, b"", headers={"Docker-Content-Digest": sha(body), "Location": f"/v2/{repo}/manifests/{sha(body)}"}
        )

    def _blob(self, h, method, repo, digest):
        if (repo, digest) not in self.blobs:
            return self._error(h, 404, "BLOB_UNKNOWN")
        data = self.blobs[(repo, digest)]
        if method == "HEAD":
            return self._reply(h, 200, data, head=True)
        # A different host name, so a client that forwards its credential
        # on the redirect gets refused.
        return self._reply(h, 307, b"", headers={"Location": f"http://localhost:{self.port}/storage/{repo}/{digest}"})

    def _upload(self, h, method, repo, upload, query, body):
        if method == "POST":
            if "digest" in query:  # monolithic, in one POST
                return self._finish(h, repo, query["digest"], bytearray(body))
            upload = uuid.uuid4().hex
            self.uploads[upload] = bytearray()
            return self._reply(
                h,
                202,
                b"",
                headers={
                    "Location": f"/v2/{repo}/blobs/uploads/{upload}?_state=0",
                    "Docker-Upload-UUID": upload,
                    "Range": "0-0",
                },
            )
        data = self.uploads.get(upload)
        if data is None:
            return self._error(h, 404, "BLOB_UPLOAD_UNKNOWN")
        if method == "PATCH":
            if "Content-Range" in h.headers:
                start = int(h.headers["Content-Range"].split("-")[0])
                if start != len(data):
                    return self._reply(h, 416, b"out of order")
            data += body
            return self._reply(
                h,
                self.patch_status,
                b"",
                headers={
                    "Location": f"/v2/{repo}/blobs/uploads/{upload}?_state={len(data)}",
                    "Range": f"0-{len(data) - 1}",
                },
            )
        data += body  # PUT may carry the last bytes, or all of them
        del self.uploads[upload]
        return self._finish(h, repo, query.get("digest", ""), data)

    def _finish(self, h, repo, digest, data):
        if sha(bytes(data)) != digest:
            return self._error(h, 400, "DIGEST_INVALID")
        self.blobs[(repo, digest)] = bytes(data)
        return self._reply(
            h, 201, b"", headers={"Location": f"/v2/{repo}/blobs/{digest}", "Docker-Content-Digest": digest}
        )

    # Auth.

    def _authorized(self, h, repo: str, action: str) -> bool:
        given = h.headers.get("Authorization", "")
        if self.auth is None:
            return True
        if self.auth == "basic":
            return given == "Basic " + base64.b64encode(":".join(self.user).encode()).decode()
        scope = self.tokens.get(given.removeprefix("Bearer "))
        return scope is not None and (not repo or (scope.split(":")[1] == repo and action in scope.split(":")[2]))

    def _challenge(self, h, repo: str, action: str = "pull") -> None:
        if self.auth == "basic":
            challenge = 'Basic realm="fake"'
        else:
            challenge = f'Bearer realm="{self.url}/token",service="fake"'
            if repo:
                challenge += f',scope="repository:{repo}:{action}"'
        return self._error(h, 401, "UNAUTHORIZED", {"WWW-Authenticate": challenge})

    def _token(self, h, query) -> None:
        scope = query.get("scope", "")
        given = h.headers.get("Authorization", "")
        signed_in = self.user and given == "Basic " + base64.b64encode(":".join(self.user).encode()).decode()
        if given and not signed_in:
            return self._reply(h, 401, b"bad credentials")
        if "push" in scope and not signed_in:
            # Anonymous callers get a token, but for pull only.
            scope = scope.replace(",push", "").replace("push", "pull")
        token = uuid.uuid4().hex
        self.tokens[token] = scope
        return self._reply(h, 200, json.dumps({"token": token, "expires_in": 300}).encode())

    # Replies.

    def _error(self, h, status: int, code: str, headers: dict | None = None) -> None:
        return self._reply(h, status, json.dumps({"errors": [{"code": code}]}).encode(), headers=headers)

    def _reply(self, h, status, data: bytes, content_type="application/json", headers=None, head=False):
        h.send_response(status)
        h.send_header("Content-Type", content_type)
        h.send_header("Content-Length", str(len(data)))
        for k, v in (headers or {}).items():
            h.send_header(k, v)
        h.end_headers()
        if not head:
            h.wfile.write(data)


# Building images.


def tar_of(files: dict[str, bytes | None]) -> bytes:
    """A tar; a None value is a directory."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w", format=tarfile.GNU_FORMAT) as t:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.mtime = 1_600_000_000
            if data is None:
                info.type, info.mode = tarfile.DIRTYPE, 0o755
                t.addfile(info)
            else:
                info.size, info.mode = len(data), 0o644
                t.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def push_blob(reg: FakeRegistry, repo: str, data: bytes) -> dict:
    reg.repos.add(repo)
    reg.blobs[(repo, sha(data))] = data
    return {"size": len(data), "digest": sha(data)}


def push_image(
    reg: FakeRegistry,
    repo: str,
    tag: str,
    files: dict[str, bytes | None],
    *,
    oci: bool = False,
    history: bool = True,
    platform: str = "amd64",
) -> str:
    """A one-layer image; returns its manifest digest."""
    layer_tar = tar_of(files)
    layer = gzip.compress(layer_tar, mtime=0)
    config = {
        "architecture": platform,
        "os": "linux",
        "config": {"Cmd": ["bash"], "Env": ["PATH=/usr/bin:/bin"]},
        "rootfs": {"type": "layers", "diff_ids": [sha(layer_tar)]},
    }
    if history:
        config["history"] = [{"created": "2026-01-01T00:00:00Z", "created_by": "base"}]
    config_bytes = json.dumps(config).encode()
    manifest = {
        "schemaVersion": 2,
        "mediaType": OCI_MANIFEST if oci else DOCKER_MANIFEST,
        "config": {"mediaType": OCI_CONFIG if oci else DOCKER_CONFIG, **push_blob(reg, repo, config_bytes)},
        "layers": [{"mediaType": OCI_LAYER if oci else DOCKER_LAYER, **push_blob(reg, repo, layer)}],
    }
    body = json.dumps(manifest).encode()
    media_type = manifest["mediaType"]
    reg.manifests[(repo, tag)] = (media_type, body)
    reg.manifests[(repo, sha(body))] = (media_type, body)
    return sha(body)


def push_index(
    reg: FakeRegistry, repo: str, tag: str, files: dict[str, bytes | None], *, oci: bool = False
) -> tuple[str, str]:
    """An arm64 image, an attestation and an amd64 image behind one index,
    in that order; returns (index digest, amd64 manifest digest)."""
    entries = []
    amd64 = ""
    for platform in ("arm64", "unknown", "amd64"):
        digest = push_image(
            reg, repo, f"{tag}-{platform}", {**files, f"etc/{platform}": b"x"}, oci=oci, platform=platform
        )
        media_type, body = reg.manifests[(repo, digest)]
        entries.append(
            {
                "mediaType": media_type,
                "size": len(body),
                "digest": digest,
                "platform": {"architecture": platform, "os": "unknown" if platform == "unknown" else "linux"},
            }
        )
        if platform == "amd64":
            amd64 = digest
    index = {"schemaVersion": 2, "mediaType": OCI_INDEX if oci else DOCKER_LIST, "manifests": entries}
    body = json.dumps(index).encode()
    reg.manifests[(repo, tag)] = (index["mediaType"], body)
    reg.manifests[(repo, sha(body))] = (index["mediaType"], body)
    return sha(body), amd64


def layer_files(blob: bytes) -> dict[str, bytes | None]:
    """A gzipped layer's entries: name to content, None for a directory."""
    out: dict[str, bytes | None] = {}
    with tarfile.open(fileobj=io.BytesIO(gzip.decompress(blob))) as t:
        for m in t:
            out[m.name] = t.extractfile(m).read() if m.isfile() else None
    return out


@functools.cache
def docker_answers() -> bool:
    """Whether a Docker daemon answers `docker version` within 5 seconds;
    asked once per run, for every `-m docker` test."""
    try:
        return subprocess.run(["docker", "version"], capture_output=True, timeout=5).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False
