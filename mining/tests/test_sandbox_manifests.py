"""deploy/k8s/sandboxes/sandboxes.yaml agrees with the provider: the names it uses,
the label its NetworkPolicies select on, and the RBAC its calls need. Each
object is validated against the client's models, which refuse unknown
fields, so a misspelt key fails here rather than being dropped."""

from pathlib import Path

import pytest
import yaml
from kubernetes import client

from tuneloop_mining.sandbox.kubernetes import NETWORK_LABEL, KubernetesProvider

DEPLOY = Path(__file__).resolve().parents[2] / "deploy" / "k8s"
MANIFESTS = DEPLOY / "sandboxes" / "sandboxes.yaml"
# The account the RoleBinding names is the base's, since mining has it with or without sandboxes in the cluster.
ACCOUNTS = DEPLOY / "mining.yaml"
MODELS = {
    "Namespace": client.V1Namespace,
    "RuntimeClass": client.V1RuntimeClass,
    "NetworkPolicy": client.V1NetworkPolicy,
    "ServiceAccount": client.V1ServiceAccount,
    "Role": client.V1Role,
    "RoleBinding": client.V1RoleBinding,
}


@pytest.fixture(scope="module")
def objects():
    docs = [d for d in yaml.safe_load_all(MANIFESTS.read_text()) if d]
    docs += [d for d in yaml.safe_load_all(ACCOUNTS.read_text()) if d and d["kind"] == "ServiceAccount"]
    for d in docs:
        MODELS[d["kind"]].model_validate(d)
    return {(d["kind"], d["metadata"]["name"]): d for d in docs}


def defaults():
    return KubernetesProvider(snapshots=None)


def test_namespace_and_runtime_class(objects):
    assert ("Namespace", defaults().namespace) in objects
    rc = objects[("RuntimeClass", defaults().runtime_class)]
    assert rc["handler"] == "runsc"


def policies(objects):
    return [d for (kind, _), d in objects.items() if kind == "NetworkPolicy"]


def test_every_sandbox_pod_is_denied_by_default(objects):
    deny = [p for p in policies(objects) if p["spec"]["podSelector"] == {}]
    assert len(deny) == 1
    assert deny[0]["metadata"]["namespace"] == defaults().namespace
    assert sorted(deny[0]["spec"]["policyTypes"]) == ["Egress", "Ingress"]
    assert not deny[0]["spec"].get("ingress") and not deny[0]["spec"].get("egress")


def test_egress_pods_reach_the_internet_but_not_the_cluster(objects):
    allow = [p for p in policies(objects) if p["spec"]["podSelector"] == {"matchLabels": {NETWORK_LABEL: "egress"}}]
    assert len(allow) == 1
    spec = allow[0]["spec"]
    assert not spec.get("ingress")
    blocks = [to["ipBlock"] for rule in spec["egress"] for to in rule.get("to", []) if "ipBlock" in to]
    assert blocks and all(b["cidr"] == "0.0.0.0/0" for b in blocks)
    for b in blocks:
        assert {"169.254.169.254/32", "SET-VPC-CIDR", "SET-POD-CIDR", "SET-SERVICE-CIDR"} <= set(b["except"])
        assert len(b["except"]) >= 4  # metadata, VPC, pod and service CIDRs
    dns = [rule for rule in spec["egress"] if any(p.get("port") == 53 for p in rule.get("ports", []))]
    assert {p["protocol"] for rule in dns for p in rule["ports"]} == {"UDP", "TCP"}
    assert all(to.get("podSelector") == {"matchLabels": {"k8s-app": "kube-dns"}} for rule in dns for to in rule["to"])


def test_the_mining_service_account_can_do_what_the_provider_does(objects):
    sa = objects[("ServiceAccount", "mining")]
    assert sa["metadata"]["namespace"] == "tuneloop"
    role = objects[("Role", "mining-sandboxes")]
    assert role["metadata"]["namespace"] == defaults().namespace
    verbs = {r: set(rule["verbs"]) for rule in role["rules"] for r in rule["resources"]}
    assert verbs["pods"] >= {"create", "get", "list", "watch", "delete"}
    assert verbs["pods/exec"] >= {"create", "get"}
    assert verbs["pods/log"] >= {"get"}
    binding = objects[("RoleBinding", "mining-sandboxes")]
    assert binding["roleRef"] == {"apiGroup": "rbac.authorization.k8s.io", "kind": "Role", "name": "mining-sandboxes"}
    assert binding["subjects"] == [{"kind": "ServiceAccount", "name": "mining", "namespace": "tuneloop"}]
