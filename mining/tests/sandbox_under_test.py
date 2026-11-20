"""The provider the replay's sandbox tests (`-m docker`) run their sandboxes on: Docker, or Modal with
`TR_TEST_PROVIDER=modal`, on the Modal CLI's own login and in its workspace (the organization's token is sealed in
the database; nothing here reads a credential). With Modal the stubs still run on this host, reached through the
relay as a deployed worker reaches the gateway.

  TR_TEST_IMAGE            the base image (default: the worker's, DEFAULT_BASE_IMAGE)
  TR_TEST_REGISTRY_SECRET  Modal: the Secret that pulls it, for a private registry
"""

from __future__ import annotations

import os

import docker
import pytest

from test_sandbox_fakes import docker_answers
from tuneloop_mining.sandbox.docker import DockerProvider
from tuneloop_mining.sandbox.modal import ModalProvider
from tuneloop_mining.worker import DEFAULT_BASE_IMAGE

NAME = os.environ.get("TR_TEST_PROVIDER", "docker")
IMAGE = os.environ.get("TR_TEST_IMAGE", DEFAULT_BASE_IMAGE)


class CliModal(ModalProvider):
    """Modal, on the CLI's login rather than an organization's token."""

    def __init__(self):
        super().__init__("cli", "cli", registry_secret=os.environ.get("TR_TEST_REGISTRY_SECRET") or None)

    def client(self):
        if self._client is None:
            self._client = self.sdk.Client.from_env()
        return self._client


def provider():
    """The provider to test on; skips the test when Docker doesn't answer."""
    if NAME == "modal":
        return CliModal()
    if not docker_answers():
        pytest.skip("`docker version` did not answer within 5 seconds")
    return DockerProvider()


def remove(refs: list[str]) -> None:
    """The images a test made, children first. Modal's are left: its images are not deleted by id."""
    if NAME == "modal":
        return
    for ref in refs:
        try:
            docker.from_env().images.remove(ref, force=True)
        except docker.errors.DockerException:
            pass
