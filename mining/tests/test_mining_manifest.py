"""deploy/k8s/mining.yaml keeps the repo mirrors when the pod is replaced (AL-200). On an emptyDir they went with
every pod, each deploy's included: every repo cloned again, and the record of deleted branches (`mirror.SEEN`) lost.
Each object is validated against the client's models, which refuse unknown fields, so a misspelt key fails here
rather than being dropped."""

from pathlib import Path

import pytest
import yaml
from kubernetes import client

MANIFEST = Path(__file__).resolve().parents[2] / "deploy" / "k8s" / "mining.yaml"
MODELS = {
    "Deployment": client.V1Deployment,
    "PersistentVolumeClaim": client.V1PersistentVolumeClaim,
    "ServiceAccount": client.V1ServiceAccount,
}


@pytest.fixture(scope="module")
def objects():
    docs = [d for d in yaml.safe_load_all(MANIFEST.read_text()) if d]
    for d in docs:
        MODELS[d["kind"]].model_validate(d)
    return {d["kind"]: d for d in docs}


def test_the_mirrors_are_on_a_claim_the_pod_outlives(objects):
    pod = objects["Deployment"]["spec"]["template"]["spec"]
    container = next(c for c in pod["containers"] if c["name"] == "mining")
    mirror_dir = next(e["value"] for e in container["env"] if e["name"] == "ROUTER_MIRROR_DIR")
    mount = next(m for m in container["volumeMounts"] if m["mountPath"] == mirror_dir)
    volume = next(v for v in pod["volumes"] if v["name"] == mount["name"])
    assert (
        volume.get("persistentVolumeClaim", {}).get("claimName") == objects["PersistentVolumeClaim"]["metadata"]["name"]
    )


def test_a_rollout_stops_the_old_pod_before_the_new_one_mounts_the_claim(objects):
    """The claim attaches to one node. Rolling, the new pod would wait on another node for the volume the old pod
    holds, and the old pod wait for the new one to be ready."""
    spec = objects["Deployment"]["spec"]
    assert spec["strategy"]["type"] == "Recreate"
    assert spec["replicas"] == 1
