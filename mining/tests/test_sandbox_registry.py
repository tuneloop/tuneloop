"""Images in a registry, over the HTTP API v2: copying a base image into the
snapshot repository, and appending a snapshot's layer to an image there.
Every test talks HTTP to the in-process fake in test_sandbox_fakes."""

import base64
import datetime
import hashlib
import json

import pytest

from test_sandbox_fakes import (
    DOCKER_LAYER,
    DOCKER_MANIFEST,
    OCI_LAYER,
    OCI_MANIFEST,
    FakeRegistry,
    layer_files,
    push_image,
    push_index,
    tar_of,
)
from tuneloop_mining.sandbox.base import SandboxError
from tuneloop_mining.sandbox.layer import build_layer
from tuneloop_mining.sandbox.registry import ImageRef, Registry, Snapshots

FILES = {"etc": None, "etc/os-release": b"ID=debian\n", "bin": None, "bin/sh": b"#!sh"}


@pytest.fixture
def registries():
    made = []

    def make(**kw):
        made.append(FakeRegistry(**kw))
        return made[-1]

    yield make
    for r in made:
        r.close()


def test_parse_references():
    assert ImageRef.parse("ubuntu") == ImageRef("registry-1.docker.io", "library/ubuntu", "latest", None)
    assert ImageRef.parse("docker.io/foo/bar:1") == ImageRef("registry-1.docker.io", "foo/bar", "1", None)
    assert ImageRef.parse("ghcr.io/org/img:1.2") == ImageRef("ghcr.io", "org/img", "1.2", None)
    assert ImageRef.parse("localhost:5000/a/b@sha256:ab") == ImageRef("localhost:5000", "a/b", None, "sha256:ab")
    assert ImageRef.parse("img:tag@sha256:ab") == ImageRef("registry-1.docker.io", "library/img", "tag", "sha256:ab")
    ecr = "123456789012.dkr.ecr.us-east-1.amazonaws.com/tuneloop-snapshots@sha256:ab"
    assert str(ImageRef.parse(ecr)) == ecr
    assert ImageRef.parse("a.io/x:1").reference == "1"
    assert ImageRef.parse("a.io/x:1@sha256:ab").reference == "sha256:ab"


def test_copies_a_public_index_into_the_snapshot_repo(registries):
    public = registries(auth="token")
    ours = registries(auth="token", user=("mining", "secret"))
    ours.repos.add("snaps")
    _, amd64 = push_index(public, "library/base", "1", FILES)
    snaps = Snapshots(f"{ours.host}/snaps", Registry(credentials={ours.host: ("mining", "secret")}))

    pinned = snaps.ensure(f"{public.host}/library/base:1")

    assert pinned == f"{ours.host}/snaps@{amd64}"
    media_type, manifest = ours.manifest("snaps", amd64)
    assert media_type == DOCKER_MANIFEST
    # The same bytes, so the same digest, and a tag so lifecycle rules for
    # untagged images leave it alone.
    assert ours.manifests[("snaps", amd64)] == public.manifests[("library/base", amd64)]
    assert ("snaps", "sha256-" + amd64.removeprefix("sha256:")) in ours.manifests
    for blob in [manifest["config"], *manifest["layers"]]:
        assert ours.blob("snaps", blob["digest"]) == public.blob("library/base", blob["digest"])
    assert "etc/amd64" in layer_files(ours.blob("snaps", manifest["layers"][0]["digest"]))
    # Only linux/amd64 came across: nothing from the arm64 image.
    _, arm = public.manifest("library/base", "1-arm64")
    assert ("snaps", arm["layers"][0]["digest"]) not in ours.blobs
    # Pulls from the public registry were anonymous: it refuses a credential
    # it doesn't know, so ours never went there.
    assert public.calls("GET", "/token")


def test_copies_oci_in_chunks(registries):
    public = registries()
    ours = registries()
    ours.repos.add("snaps")
    big = {"blob": b"".join(hashlib.sha256(bytes([i])).digest() for i in range(200))}  # gzip can't shrink it
    _, amd64 = push_index(public, "base", "1", big, oci=True)
    snaps = Snapshots(f"{ours.host}/snaps", Registry(chunk_size=1000))

    pinned = snaps.ensure(f"{public.host}/base:1")

    _, manifest = ours.manifest("snaps", pinned.split("@")[1])
    assert manifest["mediaType"] == OCI_MANIFEST
    assert layer_files(ours.blob("snaps", manifest["layers"][0]["digest"]))["blob"] == big["blob"]
    assert len(ours.calls("PATCH")) > 1


def test_a_registry_that_answers_each_chunk_201_is_uploaded_to_as_well(registries):
    """ECR answers a chunk's PATCH with 201 Created, its Location and Range, where the spec says 202 Accepted; the
    upload goes on (checked against ECR, 2026-11-20). A snapshot of any size is chunked, so this is every push."""
    public = registries()
    ours = registries()
    ours.repos.add("snaps")
    ours.patch_status = 201
    big = {"blob": b"".join(hashlib.sha256(bytes([i])).digest() for i in range(200))}
    _, amd64 = push_index(public, "base", "1", big, oci=True)
    pinned = Snapshots(f"{ours.host}/snaps", Registry(chunk_size=1000)).ensure(f"{public.host}/base:1")
    _, manifest = ours.manifest("snaps", pinned.split("@")[1])
    assert layer_files(ours.blob("snaps", manifest["layers"][0]["digest"]))["blob"] == big["blob"]
    assert len(ours.calls("PATCH")) > 1


def test_an_image_already_there_is_only_pinned(registries):
    ours = registries()
    digest = push_image(ours, "snaps", "base", FILES)
    snaps = Snapshots(f"{ours.host}/snaps", Registry())

    assert snaps.ensure(f"{ours.host}/snaps:base") == f"{ours.host}/snaps@{digest}"
    assert snaps.ensure(f"{ours.host}/snaps@{digest}") == f"{ours.host}/snaps@{digest}"
    assert not ours.calls("POST") and not ours.calls("PUT")


def test_no_linux_amd64_is_an_error(registries):
    public = registries()
    ours = registries()
    ours.repos.add("snaps")
    push_index(public, "base", "1", FILES)
    index_type, index = public.manifest("base", "1")
    index["manifests"] = [m for m in index["manifests"] if m["platform"]["architecture"] != "amd64"]
    public.manifests[("base", "1")] = (index_type, json.dumps(index).encode())

    with pytest.raises(SandboxError, match="linux/amd64"):
        Snapshots(f"{ours.host}/snaps", Registry()).ensure(f"{public.host}/base:1")


def test_a_manifest_that_does_not_match_its_digest_is_refused(registries):
    ours = registries()
    digest = push_image(ours, "snaps", "base", FILES)
    media_type, body = ours.manifests[("snaps", digest)]
    ours.manifests[("snaps", digest)] = (media_type, body + b" ")

    with pytest.raises(SandboxError, match="digest"):
        Snapshots(f"{ours.host}/snaps", Registry()).ensure(f"{ours.host}/snaps@{digest}")


def snapshot_layer(tmp_path, gone=()):
    capture = tmp_path / "capture.tar"
    capture.write_bytes(tar_of({"srv/repo": None, "srv/repo/a.py": b"print(1)\n"}))
    return build_layer(str(capture), list(gone), str(tmp_path / "layer.gz"))


def test_append_adds_one_layer_to_the_base(registries, tmp_path):
    ours = registries(auth="token", user=("mining", "secret"))
    base = push_image(ours, "snaps", "base", FILES)
    base_type, base_manifest = ours.manifest("snaps", base)
    base_config = json.loads(ours.blob("snaps", base_manifest["config"]["digest"]))
    layer = snapshot_layer(tmp_path, gone=["etc/os-release"])
    snaps = Snapshots(f"{ours.host}/snaps", Registry(credentials={ours.host: ("mining", "secret")}))

    ref = snaps.append(f"{ours.host}/snaps@{base}", layer, comment="task 7")

    host_repo, digest = ref.split("@")
    assert host_repo == f"{ours.host}/snaps"
    media_type, manifest = ours.manifest("snaps", digest)
    assert media_type == base_type == DOCKER_MANIFEST
    assert manifest["layers"][:-1] == base_manifest["layers"]
    assert manifest["layers"][-1] == {"mediaType": DOCKER_LAYER, "size": layer.size, "digest": layer.digest}
    assert ours.blob("snaps", layer.digest) == (tmp_path / "layer.gz").read_bytes()
    assert ("snaps", "sha256-" + digest.removeprefix("sha256:")) in ours.manifests

    config_bytes = ours.blob("snaps", manifest["config"]["digest"])
    assert manifest["config"]["size"] == len(config_bytes)
    assert manifest["config"]["mediaType"] == base_manifest["config"]["mediaType"]
    config = json.loads(config_bytes)
    assert config["rootfs"]["diff_ids"] == base_config["rootfs"]["diff_ids"] + [layer.diff_id]
    assert config["history"][:-1] == base_config["history"]
    assert config["history"][-1]["comment"] == "task 7"
    assert config["config"] == base_config["config"]  # Cmd, Env: what the image runs is unchanged
    assert config["created"] != base_config.get("created")
    assert set(layer_files(ours.blob("snaps", layer.digest))) == {"srv/repo", "srv/repo/a.py", "etc/.wh.os-release"}


def test_append_keeps_oci_types_and_absent_history(registries, tmp_path):
    ours = registries()
    base = push_image(ours, "snaps", "base", FILES, oci=True, history=False)
    snaps = Snapshots(f"{ours.host}/snaps", Registry())

    ref = snaps.append(f"{ours.host}/snaps@{base}", snapshot_layer(tmp_path), comment="x")

    _, manifest = ours.manifest("snaps", ref.split("@")[1])
    assert manifest["mediaType"] == OCI_MANIFEST
    assert manifest["layers"][-1]["mediaType"] == OCI_LAYER
    assert "history" not in json.loads(ours.blob("snaps", manifest["config"]["digest"]))


class FakeECR:
    def __init__(self, password):
        self.password, self.calls = password, []

    def __call__(self, region):
        self.calls.append(region)
        return self

    def get_authorization_token(self, **kw):
        token = base64.b64encode(f"AWS:{self.password}".encode()).decode()
        expires = datetime.datetime.now(datetime.UTC) + datetime.timedelta(hours=12)
        return {"authorizationData": [{"authorizationToken": token, "expiresAt": expires}]}


def test_ecr_hosts_use_an_ecr_token(registries, tmp_path):
    ours = registries(auth="basic", user=("AWS", "ecr-password"))
    base = push_image(ours, "tuneloop-snapshots", "base", FILES)
    host = "123456789012.dkr.ecr.us-west-2.amazonaws.com"
    ecr = FakeECR("ecr-password")
    snaps = Snapshots(f"{host}/tuneloop-snapshots", Registry(ecr=ecr, endpoints={host: ours.url}))

    snaps.check()
    ref = snaps.append(f"{host}/tuneloop-snapshots@{base}", snapshot_layer(tmp_path), comment="x")

    assert ref.startswith(f"{host}/tuneloop-snapshots@sha256:")
    assert ecr.calls == ["us-west-2"]  # one token, reused


def test_check_says_what_is_wrong(registries):
    ours = registries(auth="basic", user=("AWS", "right"))
    host = "123456789012.dkr.ecr.us-east-1.amazonaws.com"

    with pytest.raises(SandboxError, match="tuneloop-snapshots"):
        Snapshots(f"{host}/tuneloop-snapshots", Registry(ecr=FakeECR("right"), endpoints={host: ours.url})).check()
    ours.repos.add("tuneloop-snapshots")
    with pytest.raises(SandboxError, match="401"):
        Snapshots(f"{host}/tuneloop-snapshots", Registry(ecr=FakeECR("wrong"), endpoints={host: ours.url})).check()
    Snapshots(f"{host}/tuneloop-snapshots", Registry(ecr=FakeECR("right"), endpoints={host: ours.url})).check()
