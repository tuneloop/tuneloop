"""`provider_for`: one provider per deployment, its settings from the
environment, and nothing contacted until `check()`."""

import pytest

import tuneloop_mining.sandbox as sandbox
from tuneloop_mining.sandbox import SandboxError, provider_for
from tuneloop_mining.sandbox.docker import DockerProvider
from tuneloop_mining.sandbox.kubernetes import KubernetesProvider
from tuneloop_mining.sandbox.modal import ModalProvider

ECR = "123456789012.dkr.ecr.us-east-1.amazonaws.com"


class Watched(dict):
    """An environment that remembers what was asked of it."""

    def __init__(self, *a, **kw):
        super().__init__(*a, **kw)
        self.read = set()

    def get(self, key, default=None):
        self.read.add(key)
        return super().get(key, default)

    def __getitem__(self, key):
        self.read.add(key)
        return super().__getitem__(key)

    def __contains__(self, key):
        self.read.add(key)
        return super().__contains__(key)


def test_kubernetes_defaults():
    p = provider_for("kubernetes", environ={"SNAPSHOT_REGISTRY": f"{ECR}/tuneloop-snapshots"})
    assert isinstance(p, KubernetesProvider) and p.name == "kubernetes"
    assert (p.namespace, p.runtime_class, p.node_selector) == ("tuneloop-sandboxes", "gvisor", {})
    assert p.cpu_burst == 2.0
    assert (p.snapshots.host, p.snapshots.repo) == (ECR, "tuneloop-snapshots")


def test_kubernetes_settings():
    p = provider_for(
        "kubernetes",
        environ={
            "SNAPSHOT_REGISTRY": "registry.example.com:5000/team/snaps",
            "SANDBOX_NAMESPACE": "sbx",
            "SANDBOX_RUNTIME_CLASS": "",
            "SANDBOX_NODE_SELECTOR": "pool=gvisor, zone=a",
            "SANDBOX_CPU_BURST": "1.5",
            "REGISTRY_USERNAME": "u",
            "REGISTRY_PASSWORD": "p",
        },
    )
    assert (p.namespace, p.runtime_class, p.node_selector) == ("sbx", "", {"pool": "gvisor", "zone": "a"})
    assert p.cpu_burst == 1.5
    assert (p.snapshots.host, p.snapshots.repo) == ("registry.example.com:5000", "team/snaps")
    # The credentials are for the snapshot registry's host and no other.
    assert p.snapshots.registry._credentials == {"registry.example.com:5000": ("u", "p")}


def test_kubernetes_needs_a_registry_and_a_readable_selector():
    with pytest.raises(SandboxError, match="SNAPSHOT_REGISTRY"):
        provider_for("kubernetes", environ={})
    with pytest.raises(SandboxError, match="SANDBOX_NODE_SELECTOR"):
        provider_for("kubernetes", environ={"SNAPSHOT_REGISTRY": f"{ECR}/s", "SANDBOX_NODE_SELECTOR": "pool"})
    # A limit below the request is one Kubernetes refuses.
    for burst in ("0.5", "two"):
        with pytest.raises(SandboxError, match="SANDBOX_CPU_BURST"):
            provider_for("kubernetes", environ={"SNAPSHOT_REGISTRY": f"{ECR}/s", "SANDBOX_CPU_BURST": burst})


def test_docker_contacts_nothing():
    p = provider_for("docker", environ={})
    assert isinstance(p, DockerProvider) and p.name == "docker"
    assert p._lock is None, "no database: no other worker to share the engine with"


def test_docker_saves_under_a_lock_in_the_workers_database():
    p = provider_for("docker", environ={"DATABASE_URL": "postgres://db/tuneloop"})
    assert p._lock is not None
    assert p._client is None


def test_modal_takes_the_organization_credentials():
    p = provider_for("modal", modal_token_id="ak-1", modal_token_secret="as-2", environ={})
    assert isinstance(p, ModalProvider) and p.name == "modal"
    assert p._client is None and p.registry_secret is None
    with pytest.raises(SandboxError, match="token"):
        provider_for("modal", environ={})


def test_modal_takes_the_organization_registry_secret_and_the_image_it_pulls():
    p = provider_for(
        "modal",
        modal_token_id="ak-1",
        modal_token_secret="as-2",
        modal_registry_secret="ecr-pull",
        base_image="acme.example/base:1",
        environ={},
    )
    assert (p.registry_secret, p.base_image) == ("ecr-pull", "acme.example/base:1")


def test_unknown_names_the_choices():
    with pytest.raises(SandboxError, match="docker, kubernetes, modal"):
        provider_for("lambda", environ={})


def test_every_variable_read_is_documented():
    env = Watched({"SNAPSHOT_REGISTRY": f"{ECR}/s", "REGISTRY_USERNAME": "u", "REGISTRY_PASSWORD": "p"})
    for name in ("kubernetes", "docker"):
        provider_for(name, environ=env)
    provider_for("modal", modal_token_id="a", modal_token_secret="b", environ=env)
    assert env.read  # it does read some
    for key in env.read:
        assert key in sandbox.__doc__, key
