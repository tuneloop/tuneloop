"""Sandbox providers (docs/internal/session-analytics.md, E5). The contract is base.py.

An organization uses one provider, and each provider's snapshots are in its
own native format: an image in our registry (kubernetes), a local image
(docker), a Modal image (modal). `provider_for` builds the one asked for from
the deployment's settings. It contacts nothing; `check()` does.

Settings, from the environment:

  kubernetes (setup: deploy/k8s/SANDBOXES.md)
    SNAPSHOT_REGISTRY      Required. The repository snapshots are pushed to,
                           `<host>/<repository>`, e.g.
                           `<acct>.dkr.ecr.<region>.amazonaws.com/tuneloop-snapshots`.
                           A pod's image from anywhere else is copied in first.
    SANDBOX_NAMESPACE      Where sandbox pods run. Default `tuneloop-sandboxes`.
    SANDBOX_RUNTIME_CLASS  Their RuntimeClass. Default `gvisor`; empty for none,
                           on a development cluster.
    SANDBOX_NODE_SELECTOR  `key=value[,key=value…]`, to keep them on the gVisor
                           node group. Default none.
    SANDBOX_CPU_BURST      How many times its CPU request a sandbox may use when
                           its node has cores idle. Default 2; 1 holds it to its
                           request.
    REGISTRY_USERNAME      Credentials for SNAPSHOT_REGISTRY's host when it is
    REGISTRY_PASSWORD      not ECR, sent to that host only. An ECR host signs in
                           with the AWS credentials boto3 finds (in the cluster,
                           IRSA's AWS_ROLE_ARN and AWS_WEB_IDENTITY_TOKEN_FILE).
                           Every other registry, such as a public base image's,
                           is anonymous.
    The cluster itself: in-cluster config when KUBERNETES_SERVICE_HOST is set
    (any pod), else KUBECONFIG or ~/.kube/config.

  docker
    The Docker SDK's own: DOCKER_HOST, DOCKER_TLS_VERIFY, DOCKER_CERT_PATH.
    The Docker CLI with buildx on PATH, for its builds, which reads the same.
    DATABASE_URL       The workers' database, where the engine's save lock is
                       (`docker.engine_lock`). Unset: no lock.

  modal
    None. The organization's token id and secret are arguments, since every
    organization brings its own account, and so is the name of the Secret in
    that account that pulls a private base image, when it has one.
"""

from __future__ import annotations

import os
from collections.abc import Mapping

from .base import Built, Exec, Limits, Provider, Sandbox, SandboxError, SandboxUnavailable, Stream

__all__ = [
    "Built", "Exec", "Limits", "Provider", "Sandbox", "SandboxError", "SandboxUnavailable", "Stream", "provider_for",
]  # fmt: skip

NAMES = ("docker", "kubernetes", "modal")


def provider_for(
    name: str,
    *,
    modal_token_id: str | None = None,
    modal_token_secret: str | None = None,
    modal_registry_secret: str | None = None,
    base_image: str | None = None,
    environ: Mapping[str, str] | None = None,
) -> Provider:
    env = os.environ if environ is None else environ
    if name == "docker":
        from .docker import DockerProvider, engine_lock

        return DockerProvider(lock=engine_lock(env["DATABASE_URL"]) if env.get("DATABASE_URL") else None)
    if name == "kubernetes":
        return _kubernetes(env)
    if name == "modal":
        from .modal import ModalProvider

        if not modal_token_id or not modal_token_secret:
            raise SandboxError("the Modal provider needs the organization's token id and token secret")
        return ModalProvider(
            modal_token_id, modal_token_secret, registry_secret=modal_registry_secret, base_image=base_image
        )
    raise SandboxError(f"no sandbox provider {name!r}: the choices are {', '.join(NAMES)}")


def _kubernetes(env: Mapping[str, str]) -> Provider:
    from .kubernetes import KubernetesProvider
    from .registry import Registry, Snapshots

    target = env.get("SNAPSHOT_REGISTRY", "").strip()
    if not target:
        raise SandboxError("SNAPSHOT_REGISTRY is not set: the repository Kubernetes snapshots are pushed to")
    user, password = env.get("REGISTRY_USERNAME", ""), env.get("REGISTRY_PASSWORD", "")
    host = target.split("/", 1)[0]
    registry = Registry(credentials={host: (user, password)} if user and password else {})

    selector = {}
    for pair in filter(None, (p.strip() for p in env.get("SANDBOX_NODE_SELECTOR", "").split(","))):
        key, eq, value = pair.partition("=")
        if not eq or not key:
            raise SandboxError(f"SANDBOX_NODE_SELECTOR should be key=value[,key=value…], not {pair!r}")
        selector[key.strip()] = value.strip()

    try:
        burst = float(env.get("SANDBOX_CPU_BURST") or 2)
    except ValueError:
        burst = 0.0
    if not burst >= 1:  # a limit below the request is one Kubernetes refuses
        raise SandboxError(f"SANDBOX_CPU_BURST should be a number of at least 1, not {env['SANDBOX_CPU_BURST']!r}")

    return KubernetesProvider(
        snapshots=Snapshots(target, registry),
        namespace=env.get("SANDBOX_NAMESPACE") or "tuneloop-sandboxes",
        runtime_class=env.get("SANDBOX_RUNTIME_CLASS", "gvisor"),
        node_selector=selector,
        cpu_burst=burst,
    )
