# Sandboxes on EKS

What the mining service's Kubernetes provider needs
(`mining/src/tuneloop_mining/sandbox/kubernetes.py`; design in
`docs/internal/session-analytics.md`, E5), on top of the service's own setup
([MINING.md](MINING.md)). The in-cluster objects are the
[`sandboxes`](sandboxes/kustomization.yaml) component, which a cluster's
overlay takes ([README.md](README.md), "Overlays"); this is what sits outside
it, in order. On AWS from nothing, deploy/aws/README.md step 6 runs through
it.

## 1. A gVisor node group

A managed node group on the Amazon Linux 2023 EKS AMI, with a launch template
whose user data installs gVisor and registers its containerd handler. Give it
the label `tuneloop.dev/sandboxes=true` and the taint
`tuneloop.dev/sandboxes=true:NoSchedule`. The `gvisor` RuntimeClass schedules
its pods onto that label and tolerates that taint; the taint keeps everything
else off.

```
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="BOUNDARY"

--BOUNDARY
Content-Type: application/node.eks.aws

apiVersion: node.eks.aws/v1alpha1
kind: NodeConfig
spec:
  containerd:
    config: |
      [plugins."io.containerd.cri.v1.runtime".containerd.runtimes.runsc]
        runtime_type = "io.containerd.runsc.v1"

--BOUNDARY
Content-Type: text/x-shellscript; charset="us-ascii"

#!/bin/bash
set -euo pipefail
dnf install -y zstd
# A dated release (releases/release/<yyyymmdd>) rather than latest keeps nodes alike.
URL=https://storage.googleapis.com/gvisor/releases/release/latest/$(uname -m)
cd /tmp
curl -fsSL -O "$URL/gvisor.tar.zstd" -O "$URL/gvisor.tar.zstd.sha512"
sha512sum -c gvisor.tar.zstd.sha512
# runsc, containerd-shim-runsc-v1, and the gvisor-bin/ runsc expects beside it
tar --zstd -xf gvisor.tar.zstd -C /usr/local/bin
rm -f gvisor.tar.zstd gvisor.tar.zstd.sha512

--BOUNDARY--
```

- **The containerd key.** Current AL2023 AMIs run containerd 2.x, and nodeadm
  writes its config as version 3, where CRI runtimes live under
  `io.containerd.cri.v1.runtime`. The containerd 1.x key
  (`io.containerd.grpc.v1.cri`, in most gVisor guides) is ignored there without
  an error. On a node, `containerd config dump | grep -A2 runsc` shows whether
  it took.
- **Ordering.** containerd looks the shim up when a pod starts, not when it
  starts, so the script only has to finish before the first sandbox lands.

## 2. NetworkPolicy enforcement

NetworkPolicy needs the VPC CNI at 1.21 or later, with policies enabled:

```bash
aws eks update-addon --cluster-name <cluster> --addon-name vpc-cni \
  --configuration-values '{"enableNetworkPolicy":"true"}'
```

**Not strict mode** (`NETWORK_POLICY_ENFORCING_MODE=strict`), though it would
shut a new sandbox until its policies are in place. Strict mode is
cluster-wide: every pod in every namespace starts denied and stays so until
a policy allows its traffic, so CoreDNS, the load balancer controller and
every pod in `tuneloop` (which has no policies) lose their network as they
restart. In the default mode a new pod is open until its policies are
applied.

Then patch the `SET-*-CIDR` placeholders in
[`sandboxes/sandboxes.yaml`](sandboxes/sandboxes.yaml)'s `egress-to-internet`
policy in the cluster's overlay with the cluster's VPC, pod and service CIDRs
(plus any peered VPCs, VPNs or Transit Gateway routes; keep
`169.254.169.254/32` for instance metadata):

```yaml
- target: {kind: NetworkPolicy, name: egress-to-internet, namespace: tuneloop-sandboxes}
  patch: |
    - op: replace
      path: /spec/egress/0/to/0/ipBlock/except
      value:
        - 169.254.169.254/32
        - <vpc-cidr>
        - <pod-cidr>
        - <service-cidr>
```

`deploy.sh` refuses to deploy while any `SET-` placeholder remains, and applies
the component's objects before mining and replay.

## 3. ECR and IAM

```bash
aws ecr create-repository --repository-name tuneloop-snapshots --region <region>
```

Snapshots, and the base and harness images copied in, are tagged with their
own digest (`sha256-<hex>`), so a lifecycle rule that expires untagged images
leaves them alone. Don't add one that expires tagged images: a study's runs
and judgments start from its sessions' snapshots, and so do the runs added to
it later and a later study's of the same sessions, since a session's prep
serves every study (docs/internal/studies.md, "Adding to a study"). Leave tags mutable;
two copies of the same image push the same tag.

**The mining service** (ServiceAccount `tuneloop/mining`, through IRSA): its
role's trust policy names `system:serviceaccount:tuneloop:mining`, and its
policy allows

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {"Effect": "Allow", "Action": "ecr:GetAuthorizationToken", "Resource": "*"},
    {"Effect": "Allow",
     "Action": ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer",
                "ecr:ListImages", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart",
                "ecr:CompleteLayerUpload", "ecr:PutImage"],
     "Resource": "arn:aws:ecr:<region>:<account>:repository/tuneloop-snapshots"}
  ]
}
```

plus the first three actions on any other ECR repository a base image comes
from (a deployment's mirror of ours, an organization's own). Public images
(our base image, `ghcr.io/tuneloop/sandbox`, and the harness image,
`ghcr.io/tuneloop/harness`) are pulled anonymously, so the service needs
egress to them. It copies each image from elsewhere into `tuneloop-snapshots`
once: a base image before its first pod, the harness image once per harness
bundle, when an organization's study starts (`KubernetesProvider.pull`;
docs/internal/sandbox-images.md).

**The nodes** pull sandbox images from `tuneloop-snapshots` with the node
role. A managed node group's role has `AmazonEC2ContainerRegistryPullOnly` (or
`ReadOnly`) by default; keep it on the gVisor group's role. A repository in
another account needs a repository policy allowing that role too.

**Mining and the replay workers** run as `serviceAccountName: mining`. The
component sets the provider's settings on both and leaves `SNAPSHOT_REGISTRY`
to the cluster's overlay,
`<account>.dkr.ecr.<region>.amazonaws.com/tuneloop-snapshots`. The other
settings have working defaults; all are listed in
`mining/src/tuneloop_mining/sandbox/__init__.py`.

## 4. Where sandboxes run

On the gVisor node group, never the gateway's. Only those nodes have runsc;
sandboxes run untrusted code and whole dependency installs, and their noisy
neighbour must not be the gateway. The RuntimeClass's node selector and the
taint enforce it both ways. Size the group by the organizations' concurrent
sandbox caps times `Limits` (2 CPU and 8 GiB each by default). That is what
a sandbox requests, and its memory limit. Its CPU limit is twice the request
(`SANDBOX_CPU_BURST`), so a busy sandbox takes the cores its neighbours
leave idle, and still gets its own when they are all busy.

A node holds fewer than its size suggests: an m6i.2xlarge (8 vCPU, 32 GiB)
has 7.9 CPU and 29.8 GiB allocatable, less its own pods (the CNI, kube-proxy,
the EBS driver: 0.2 CPU), so three sandboxes, not four. Keep the sum of the
organizations' "Sandboxes at once" (the Benchmarks tab's "Replay sandboxes"
card; 4 by default for Kubernetes) within what the group holds. A sandbox no
node has room for stays Pending; after `start_timeout` (15 minutes) its pod
is deleted and its work handed back to wait for room, its attempt not spent.
A cluster autoscaler (AWS: [../aws/README.md](../aws/README.md), step 6) adds
a node for it, up to the group's maximum (on EKS a sandbox ran 76 s after it
was asked for, from no nodes), and takes a node away once no sandbox has run
on it for 10 minutes, so the group costs nothing between studies. Without
one, the group stays at its size, and the wait lasts until a running sandbox
ends.

**What a sandbox uses**, measured over one study on EKS (3 sessions and 4
configs: 12 runs and 18 judgments; the kubelets' figures every 10 s):

| | runs | judgments |
|---|---|---|
| CPU, the median sandbox's average | 0.3 | 0.2 |
| memory, the median sandbox's peak | 1.4 GiB | 0.7 GiB |
| memory, the highest peak | 4.9 GiB | 7.2 GiB |

The session decides, not the model: in the one that builds and tests, every
run and every judgment reached its 2 CPU, at the time its limit as well as
its request, and was throttled in 31–57% of the scheduler's periods; its
judgments peaked at up to 7.2 GiB of their 8. The nodes never used more than 4.0 of their 7.9 CPU
meanwhile. That is why the CPU limit is now twice the request: the request
decides how many sandboxes fit on a node, the limit how fast a busy one
goes. gVisor gives a sandbox as many CPUs as its limit: on an idle node,
4 busy processes went 3.6–3.9 times as fast as one with a 4-CPU limit, and
1.9 times with 2. More busy processes than that slow it down at either limit
(6 went 2.5 and 1.3 times as fast). Memory can't come down without risking
the heaviest. A sandbox started in
2–27 s on a node with room, and 45–110 s when a node had to be added. Under
gVisor a pod's memory is the sentry's memory file: read its working set, not
its RSS, which stays near zero.
