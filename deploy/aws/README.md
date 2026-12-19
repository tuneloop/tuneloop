# Tuneloop on AWS, from nothing

A new EKS cluster running the whole stack: the gateway, the control plane,
Postgres, Redis, the sessions worker, mining and the replay workers. Each
command is run from the repository's root. What any cluster must provide,
whatever the cloud, is in [../k8s/README.md](../k8s/README.md); this is how
AWS provides it.

The steps, in order:

1. [The blob bucket and its policy](#1-the-blob-bucket-and-its-policy)
2. [The cluster](#2-the-cluster)
3. [The load balancer controller and the default StorageClass](#3-the-load-balancer-controller-and-the-default-storageclass)
4. [The certificate and DNS](#4-the-certificate-and-dns)
5. [The cluster's overlay, its secrets, and the first deploy](#5-the-clusters-overlay-its-secrets-and-the-first-deploy)
6. [*Optional:* sandboxes in the cluster, instead of Modal](#6-optional-sandboxes-in-the-cluster)

Sandboxes run on **Modal** after step 5, in each organization's own Modal
workspace: steps 1–5 are a complete installation. Step 6 adds what it takes
to run them in this cluster instead, under gVisor, so that repositories,
sessions and snapshots never leave the AWS account. With it, an organization
can pick either.

Set these variables once per shell before running the commands below (pick
names for your cluster, region, availability zones, and domain):

```bash
export CLUSTER=tuneloop-prod
export AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
export AWS_REGION=us-east-1
export AZ_A="${AWS_REGION}a"
export AZ_B="${AWS_REGION}b"
export DOMAIN=example.com               # serves gateway.$DOMAIN and control.$DOMAIN
export BUCKET="${CLUSTER}-blobs-${AWS_ACCOUNT_ID}"
```

## 0. Tools

- `aws` (v2), signed in to your AWS account. If you use an SSO or named
  profile, export it once so `aws`, `eksctl`, `kubectl`, and `helm` all pick it
  up:

  ```bash
  export AWS_PROFILE=<your-aws-profile>
  aws sso login        # if using SSO; re-run whenever the token expires
  aws sts get-caller-identity
  ```

  An expired SSO session shows up in eksctl as `InvalidGrantException`.
- `eksctl` new enough to know the cluster's Kubernetes version (0.232.0 for
  1.37), `kubectl` within one minor version of the cluster, and `helm`.

  eksctl's own instructions install it from AWS's tap, which brings
  `kubernetes-cli` (`kubectl`) along as a dependency:

  ```bash
  brew tap aws/tap
  brew install aws/tap/eksctl helm
  eksctl version && kubectl version --client && helm version --short
  ```

  - **On a macOS Homebrew no longer builds packages for** (its "Tier 3",
    macOS 14 among them), eksctl itself is still its release binary, but its
    dependencies compile, Go and `kubectl` among them: about 20 minutes. It needs the Command Line Tools it names, and stops with "Your
    Command Line Tools are too outdated" until they are updated. eksctl's
    installation page also has its release binaries, with checksums.
  - An older `eksctl` or `kubectl` elsewhere on the PATH (Docker Desktop links
    its own `kubectl` into `/usr/local/bin`) can still answer after the
    install: a shell that ran it before remembers where it was. `rehash` (zsh)
    or `hash -r` (bash), then check that `which eksctl kubectl` are
    Homebrew's and the versions are the new ones.
  - Helm 3 or 4 (4.3.2 here).

## 1. The blob bucket and its policy

The gateway writes every captured request and response to S3, and the control
plane, the sessions worker, mining and the replay workers read and write it.
The bucket is private, and objects are encrypted with S3's own keys (both are
S3's defaults for a new bucket).

```bash
aws s3api create-bucket --bucket "$BUCKET" --region "$AWS_REGION"
```

Outside `us-east-1`, add `--create-bucket-configuration LocationConstraint="$AWS_REGION"`.

One policy, for every pod that touches it: read, write and list. A `HEAD`
request is authorized by `s3:GetObject`. Nothing deletes.

```bash
aws iam create-policy --policy-name "${CLUSTER}-blobs" --policy-document "{
  \"Version\": \"2012-10-17\",
  \"Statement\": [{
    \"Effect\": \"Allow\",
    \"Action\": [\"s3:GetObject\", \"s3:PutObject\", \"s3:ListBucket\"],
    \"Resource\": [\"arn:aws:s3:::${BUCKET}\",
                 \"arn:aws:s3:::${BUCKET}/*\"]
  }]
}"
```

Its ARN, `arn:aws:iam::${AWS_ACCOUNT_ID}:policy/${CLUSTER}-blobs`, is the one
`cluster.yaml` attaches to the pods' roles.

## 2. The cluster

[`cluster.yaml`](cluster.yaml) is a template for the whole cluster: its VPC,
the control plane, the pods' IAM roles, the add-ons, and two node groups. Its
comments say why each part is as it is. Copy it (for example into your private
deploy repository or a working copy) and replace every `SET-*` placeholder
(`SET-CLUSTER-NAME`, `SET-AWS-REGION`, `SET-AZ-A`, `SET-AZ-B`,
`SET-AWS-ACCOUNT-ID`), then run:

```bash
eksctl create cluster -f <your-cluster.yaml> --dry-run   # checks it, makes nothing
caffeinate -i eksctl create cluster -f <your-cluster.yaml>
```

It takes about 20 minutes, and it adds a context for the cluster to
`~/.kube/config` and switches to it. Keep the machine awake and online until
it ends (`caffeinate -i` keeps a Mac from sleeping): each CloudFormation stack
goes on in AWS by itself, but eksctl starts the next one, the IAM roles, the
add-ons and the node groups after the control plane, only once the one before
is done. Then:

```bash
kubectl get nodes -L tuneloop.io/pool     # two system nodes, one studies node
eksctl get addons --cluster "$CLUSTER" --region "$AWS_REGION"
eksctl get iamserviceaccount --cluster "$CLUSTER" --region "$AWS_REGION"
```

The three `tuneloop` roles are listed with no ServiceAccount behind them yet:
the manifests make those in step 5.

- **IAM role names are per account.** A second cluster in an account that
  already has one needs role names of its own, or `create cluster` fails
  halfway, at the role that exists.
- **A failed `create cluster`** leaves its CloudFormation stacks behind.
  `eksctl delete cluster -f <your-cluster.yaml>` removes what it made,
  before trying again.

## 3. The load balancer controller and the default StorageClass

**The AWS Load Balancer Controller** turns the gateway's and the control
plane's Ingresses into an ALB. `cluster.yaml` made its ServiceAccount, with
its IAM role, so the chart uses that one rather than making its own. The
region and the VPC are given rather than looked up from the node's instance
metadata, which a pod may not be able to reach.

```bash
VPC=$(aws eks describe-cluster --name "$CLUSTER" --region "$AWS_REGION" \
        --query cluster.resourcesVpcConfig.vpcId --output text)
helm repo add eks https://aws.github.io/eks-charts && helm repo update eks
helm install aws-load-balancer-controller eks/aws-load-balancer-controller \
  -n kube-system \
  --set clusterName="$CLUSTER" \
  --set serviceAccount.create=false \
  --set serviceAccount.name=aws-load-balancer-controller \
  --set region="$AWS_REGION" \
  --set vpcId="$VPC"
kubectl rollout status deployment/aws-load-balancer-controller -n kube-system
```

`helm list -n kube-system` shows the chart's version. If the controller's
log (`kubectl logs -n kube-system deployment/aws-load-balancer-controller`)
shows `AccessDenied` once an Ingress exists, its IAM policy is older than the
controller: the controller's release notes list the permissions a version
added.

**The default StorageClass.** Postgres's volume and the mining mirrors' name
no class, so they are made from the default one: [`storageclass.yaml`](storageclass.yaml),
EBS gp3, encrypted.

```bash
kubectl apply -f deploy/aws/storageclass.yaml
kubectl get storageclass     # gp3 (default), and nothing else marked default
```

If a `gp2` class is also marked `(default)`, take the mark off it, as two
defaults leave which one a volume gets to Kubernetes:
`kubectl annotate storageclass gp2 storageclass.kubernetes.io/is-default-class-`.

## 4. The certificate and DNS

The gateway and the control plane each get a hostname (`gateway.${DOMAIN}` and
`control.${DOMAIN}`), served by one ALB with one certificate for both:

```bash
CERT=$(aws acm request-certificate --region "$AWS_REGION" \
         --domain-name "gateway.${DOMAIN}" \
         --subject-alternative-names "control.${DOMAIN}" \
         --validation-method DNS --query CertificateArn --output text)
echo "$CERT"
aws acm describe-certificate --region "$AWS_REGION" --certificate-arn "$CERT" \
  --query 'Certificate.DomainValidationOptions[].ResourceRecord' --output table
```

`describe-certificate` can list the records empty for a few seconds after the
request; run it again. Add each record as a CNAME in your DNS provider (Route 53
or an external registrar — note that many registrars append your zone
automatically, so strip `.${DOMAIN}` from the record name if required). Then:

```bash
aws acm wait certificate-validated --region "$AWS_REGION" --certificate-arn "$CERT"
```

It prints nothing when the certificate is issued: the silence is the
confirmation. Leave the validation records in place, as ACM validates
through them again at renewal.

The certificate's ARN goes in the cluster's overlay (step 5). The two
hostnames' own records point at the ALB, which exists only once step 5 has
deployed the Ingresses.

## 5. The cluster's overlay, its secrets, and the first deploy

The manifests in [`deploy/k8s`](../k8s) are a base that names no cluster.
Each cluster is an overlay of them with a `cluster.env` beside its
`kustomization.yaml`. Keep your cluster overlays in a separate private deploy
repository and pass `--overlay <dir>` (or place them under
`deploy/clusters/<name>` and pass `--cluster <name>`): `deploy/deploy.sh`
renders the overlay with each of the three images pinned to the published
release (or, with `--build`, to this commit, built and pushed to your ECR), and
applies it part by part ([../k8s/README.md](../k8s/README.md)).

**The overlay.** Copy [`deploy/clusters/example`](../clusters/example) to your
overlay directory (for example `OVERLAY=../my-deploy-repo/clusters/$CLUSTER`),
and replace every `SET-*` and `example.com` placeholder:

- in `kustomization.yaml`: the two hosts, both `SET-CERT-ARN` values (from
  step 4's `$CERT`), the control plane's origin and public gateway URL, and the
  three role ARNs (`cluster.yaml`'s `roleName`s);
- in `cluster.env`: `CLUSTER_NAME`, `REGION`, (optionally)
  `DEFAULT_AWS_PROFILE`, and, to deploy builds of your own with `--build`,
  `REGISTRY`.

`deploy.sh` refuses a render that still holds a `SET-…` or `example.com`.
Check that your overlay renders cleanly (if your overlay lives in a separate
repo, `deploy/deploy.sh --overlay "$OVERLAY" --dry-run` stages and renders it
for you):

```bash
deploy/deploy.sh --overlay "$OVERLAY" --dry-run
grep -E 'host:|certificate-arn|role-arn' "deploy/.render/${CLUSTER}/all.yaml"
```

The base Ingresses default to `alb.ingress.kubernetes.io/scheme: internal`
(reachable only from inside the VPC, e.g. over a corporate VPN or Tailscale).
If clients reach the cluster without a VPC VPN, patch
`/metadata/annotations/alb.ingress.kubernetes.io~1scheme` to `internet-facing`
on both Ingresses in your overlay. Signup closes automatically after the first
organization is created unless `OPEN_SIGNUP=true` is set on the control plane.

**The secrets**, one Secret the pods read, in a file git ignores (`secrets.yaml`
beside `kustomization.yaml`). The database password and the configuration key
are made here and never printed:

```bash
umask 077
PG=$(openssl rand -hex 24)
cat > "${OVERLAY}/secrets.yaml" <<SECRET
apiVersion: v1
kind: Secret
metadata:
  name: tuneloop-secrets
  namespace: tuneloop
type: Opaque
stringData:
  DATABASE_URL: "postgres://router:${PG}@postgres:5432/router"
  POSTGRES_PASSWORD: "${PG}"
  TUNELOOP_CONFIG_KEY: "$(openssl rand -hex 32)"
  BLOB_S3_BUCKET: "${BUCKET}"
SECRET
unset PG
```

Keep a copy of `TUNELOOP_CONFIG_KEY` somewhere safe outside the repository.
Every credential an organization enters is sealed with it, so losing it means
entering them all again ([secrets.example.yaml](../k8s/secrets.example.yaml)
says more). `POSTGRES_PASSWORD` is read only when the database is first made:
changing it later changes nothing in Postgres.

**The first deploy.** `deploy.sh` checks that the release's three images are
published, then applies: the namespace, the secrets, the ServiceAccounts,
Postgres (only when it doesn't exist yet), Redis, the gateway, the sessions
worker, mining, the replay workers and the control plane, each waited for.
Check out the release's tag first (`git checkout v<version>`), so the manifests
are the ones it was cut with.

```bash
deploy/deploy.sh --overlay "$OVERLAY" --dry-run   # what it would do
deploy/deploy.sh --overlay "$OVERLAY"
```

It finds the kubectl context by the cluster's API endpoint, whatever the
current context is, and names it in every call.

**To deploy a build of your own**, `--build` runs the Rust tests, builds this
commit's three images for `linux/amd64` and pushes them to `REGISTRY` before
it applies (the ECR repositories, ECR login and the `tuneloop` buildx builder
are in [../README.md](../README.md)):

```bash
deploy/deploy.sh --overlay "$OVERLAY" --build
```

If that build fails on a small machine (on a Mac with 8 GB, the router's
compile under amd64 emulation is killed: `cc` exits 4 in `aws-lc-sys`),
deploy images already in ECR, built from an earlier commit whose code is the
same, with this commit's manifests; it skips the tests:

```bash
deploy/deploy.sh --overlay "$OVERLAY" --images <commit>
```

**The hosts' records.** The Ingresses now have their ALB, one for both:

```bash
kubectl get ingress -n tuneloop    # ADDRESS: k8s-tuneloop-….elb.amazonaws.com
```

Add `gateway.${DOMAIN}` and `control.${DOMAIN}` as CNAMEs (or Route 53 Alias
records) pointing to that address. The ALB takes a few minutes to become
active. Then:

```bash
curl -s "https://gateway.${DOMAIN}/healthz"
open "https://control.${DOMAIN}"
```

`/healthz` answers with the gateway's counters, `traces_dropped` among them.
Signing up is open to anyone who can reach the control plane
([../README.md](../README.md), "Signing up is open").

That is a whole installation, with sandboxes on Modal: an organization's
owner sets up the "Replay sandboxes" card on the Benchmarks tab with their
own Modal token.

## 6. Optional: sandboxes in the cluster

Sessions are prepared, replayed and judged in sandboxes. After step 5 those
run on Modal. This step runs them in the cluster instead, each a pod under
gVisor in the `tuneloop-sandboxes` namespace, with no network unless a step
needs one, and their snapshots in this account's ECR
([../k8s/SANDBOXES.md](../k8s/SANDBOXES.md) says why each piece is as it
is). Organizations can then pick Kubernetes or Modal.

**NetworkPolicy enforcement.** A sandbox's network is its NetworkPolicies,
which the VPC CNI enforces only once asked. The default ("standard") mode,
not strict: strict mode denies every pod in every namespace until a policy
allows it, CoreDNS and the `tuneloop` pods (which have none) included.

```bash
ROLE=$(aws eks describe-addon --cluster-name "$CLUSTER" --region "$AWS_REGION" \
         --addon-name vpc-cni --query addon.serviceAccountRoleArn --output text)
aws eks update-addon --cluster-name "$CLUSTER" --region "$AWS_REGION" --addon-name vpc-cni \
  --service-account-role-arn "$ROLE" --configuration-values '{"enableNetworkPolicy":"true"}'
kubectl rollout status ds/aws-node -n kube-system
aws eks wait addon-active --cluster-name "$CLUSTER" --region "$AWS_REGION" --addon-name vpc-cni
kubectl get ds aws-node -n kube-system -o yaml | grep -- --enable-network-policy   # =true
```

**Name the add-on's role on the update**, even though it already has one
(eksctl's, from `cluster.yaml`'s OIDC). Without `--service-account-role-arn`,
the update on 2026-11-20 rewrote the `aws-node` ServiceAccount without its
role annotation, though `describe-addon` still listed the role. Each
`aws-node` pod the rollout made then ran on the node's own role, which can't
manage network interfaces (`MissingIAMPermissions ... ec2:DescribeNetworkInterfaces`
in its events); its health check killed it, and the rollout stopped on the
first node. To recover from that: annotate the ServiceAccount
(`kubectl annotate sa aws-node -n kube-system eks.amazonaws.com/role-arn=$ROLE`),
delete the crashing pod, let the rollout end, then run the update above with
the role, so the add-on keeps the annotation. Deleting is the step that
matters: a pod's role is added when the pod is made, so the crashing one
restarts without it however long it loops (55 times here) until it is
deleted and made again.

**The snapshot repository**, and the mining role's right to push to it.
Mining and the replay workers append each sandbox's snapshot to the image it
started from and push it here; the nodes pull from it with their own role,
which eksctl gave read access to ECR. Tags stay mutable (two copies of one
base image push the same tag), and no lifecycle rule expires tagged images,
since a task's snapshot is its benchmark.

```bash
aws ecr create-repository --repository-name "${CLUSTER}-snapshots" --region "$AWS_REGION"
aws iam create-policy --policy-name "${CLUSTER}-snapshots" --policy-document "{
  \"Version\": \"2012-10-17\",
  \"Statement\": [
    {\"Effect\": \"Allow\", \"Action\": \"ecr:GetAuthorizationToken\", \"Resource\": \"*\"},
    {\"Effect\": \"Allow\",
     \"Action\": [\"ecr:BatchCheckLayerAvailability\", \"ecr:BatchGetImage\", \"ecr:GetDownloadUrlForLayer\",
                \"ecr:ListImages\", \"ecr:InitiateLayerUpload\", \"ecr:UploadLayerPart\",
                \"ecr:CompleteLayerUpload\", \"ecr:PutImage\"],
     \"Resource\": \"arn:aws:ecr:${AWS_REGION}:${AWS_ACCOUNT_ID}:repository/${CLUSTER}-snapshots\"}
  ]
}"
aws iam attach-role-policy --role-name "${CLUSTER}-mining" \
  --policy-arn "arn:aws:iam::${AWS_ACCOUNT_ID}:policy/${CLUSTER}-snapshots"
```

Our base image is public (`ghcr.io/tuneloop/sandbox`) and is copied into the
repository anonymously. An organization's own base image in another ECR
repository needs the first three actions on that one too.

**The gVisor node group**, [`sandboxes-nodegroup.yaml`](sandboxes-nodegroup.yaml):
m6i.2xlarge nodes, labelled and tainted so that only sandboxes land on them,
with gVisor installed and registered with containerd before each joins. It
starts with no nodes; the cluster autoscaler below adds them. A node holds
**three sandboxes** (2 CPU and 8 GiB each; a fourth doesn't fit beside the
node's own pods), and the group's `maxSize` of 2 caps it at six at once.
Keep the organizations' "Sandboxes at once" within that, or raise `maxSize`.
A sandbox with no room waits 15 minutes, then is handed back to wait again
([../k8s/SANDBOXES.md](../k8s/SANDBOXES.md), "Where sandboxes run").

Replace `SET-CLUSTER-NAME` and `SET-AWS-REGION` in a copy of
[`sandboxes-nodegroup.yaml`](sandboxes-nodegroup.yaml), then run:

```bash
caffeinate -i eksctl create nodegroup -f <your-sandboxes-nodegroup.yaml>
```

**The cluster autoscaler**, so the group has nodes only while sandboxes
need them (an idle m6i.2xlarge is about $0.38 an hour). It sizes this group
alone: the others hold Postgres and mining's volume. Three parts:

- its IAM role and ServiceAccount, [`autoscaler.yaml`](autoscaler.yaml);
- three tags on the group's Auto Scaling group: one that makes the group the
  autoscaler's, and the label and taint a node of it would have, which the
  autoscaler can't see on a group with no nodes. (It can also read them from
  EKS, but has misread a zero-node group's taints:
  [kubernetes/autoscaler#6481](https://github.com/kubernetes/autoscaler/issues/6481).)
  eksctl's `tags` on a managed group go on the group and its instances, not
  its Auto Scaling group, so they're set here;
- the chart, at the cluster's minor version,
  [`autoscaler-values.yaml`](autoscaler-values.yaml).

Replace `SET-CLUSTER-NAME` and `SET-AWS-REGION` in copies of
[`autoscaler.yaml`](autoscaler.yaml) and
[`autoscaler-values.yaml`](autoscaler-values.yaml), then run:

```bash
eksctl create iamserviceaccount -f <your-autoscaler.yaml> --approve
ASG=$(aws eks describe-nodegroup --cluster-name "$CLUSTER" --region "$AWS_REGION" --nodegroup-name sandboxes \
        --query 'nodegroup.resources.autoScalingGroups[0].name' --output text)
tag() { echo "ResourceId=$ASG,ResourceType=auto-scaling-group,Key=$1,Value=$2,PropagateAtLaunch=false"; }
aws autoscaling create-or-update-tags --region "$AWS_REGION" --tags \
  "$(tag tuneloop.dev/autoscaled true)" \
  "$(tag k8s.io/cluster-autoscaler/node-template/label/tuneloop.dev/sandboxes true)" \
  "$(tag k8s.io/cluster-autoscaler/node-template/taint/tuneloop.dev/sandboxes true:NoSchedule)"
helm repo add autoscaler https://kubernetes.github.io/autoscaler && helm repo update autoscaler
helm install cluster-autoscaler autoscaler/cluster-autoscaler --version 9.60.0 \
  -n kube-system -f <your-autoscaler-values.yaml>
kubectl rollout status deployment/cluster-autoscaler -n kube-system
kubectl logs -n kube-system deployment/cluster-autoscaler | grep 'Registering ASG'   # eks-sandboxes-…, and no other
```

A sandbox pod waiting for room then shows `TriggeredScaleUp` in its events
(`kubectl get events -n tuneloop-sandboxes`), and `kubectl get nodes -L
tuneloop.dev/sandboxes` the node joining. Measured on 2026-11-21, with no
sandbox node: the autoscaler asked for one 11 s after the pod was made, the
new node took the pod at 68 s, and the sandbox ran at 76 s (its 470 MB base
image pulled in 8 s). The idle node had gone 11½ minutes after the
autoscaler started: 10 minutes unneeded, once it had looked. The autoscaler never removes a node
a sandbox runs on: sandbox pods have no controller, and say
`cluster-autoscaler.kubernetes.io/safe-to-evict: "false"` as well.

**The cluster's overlay** takes the `sandboxes` component and names the
repository (uncomment the optional block in
[`deploy/clusters/example/kustomization.yaml`](../clusters/example/kustomization.yaml)):
under `resources`,

```yaml
components:
  - ../../k8s/sandboxes
```

and under `patches`, one for mining and one like it for the replay workers
(`name: replay` in both places):

```yaml
  - patch: |
      apiVersion: apps/v1
      kind: Deployment
      metadata:
        name: mining
        namespace: tuneloop
      spec:
        template:
          spec:
            containers:
              - name: mining
                env:
                  - name: SNAPSHOT_REGISTRY
                    value: <AWS_ACCOUNT_ID>.dkr.ecr.<AWS_REGION>.amazonaws.com/<CLUSTER>-snapshots
```

The component's egress policy keeps sandboxes out of the VPC, the pods and
the services, by CIDR. [`sandboxes.yaml`](../k8s/sandboxes/sandboxes.yaml)
leaves `SET-VPC-CIDR`, `SET-POD-CIDR` and `SET-SERVICE-CIDR` placeholders so
`deploy.sh` refuses to deploy until the cluster overlay patches
`NetworkPolicy/egress-to-internet` with the cluster's real CIDRs (keeping
`169.254.169.254/32`):

```bash
aws ec2 describe-vpcs --region "$AWS_REGION" --vpc-ids "$VPC" \
  --query 'Vpcs[].CidrBlockAssociationSet[].CidrBlock'                      # 192.168.0.0/16
aws eks describe-cluster --name "$CLUSTER" --region "$AWS_REGION" \
  --query cluster.kubernetesNetworkConfig.serviceIpv4Cidr                   # 10.100.0.0/16
```

Deploy, as in step 5. The sandbox namespace, its policies and mining's RBAC
there go in before mining and the replay workers roll.

```bash
deploy/deploy.sh --overlay "$OVERLAY"
```

**A pod under gVisor**, to see the runtime work before a session does:

```bash
kubectl run gvisor-check -n tuneloop-sandboxes --rm -it --restart=Never \
  --image=public.ecr.aws/docker/library/busybox:stable \
  --overrides='{"spec":{"runtimeClassName":"gvisor"}}' -- dmesg | head -3
```

Its first line is gVisor's own (`Starting gVisor...`), not Linux's.

**What the policies do, as measured on 2026-11-20** (pods under gVisor on
the sandbox node, our base image, the harness image mounted):

- A pod labelled `none` reaches nothing, and one labelled `egress` reaches
  the internet and DNS, but not the metadata service or the gateway's,
  Redis's or Postgres's Services. The harnesses all run from the read-only
  harness mount.
- **A new pod is open at first**, until the CNI applies its policies: about
  1 s under runc and under 3 s under gVisor, probed every few seconds. The
  first sandbox pods on a newly made node were still open 8 s in. That is
  the default ("standard") mode's trade: strict mode would close the window,
  but shuts every pod in the cluster that no policy allows.
- **A pod's own node is always reachable**, as Kubernetes NetworkPolicy
  allows by design: the kubelet answered on port 10250. It needs
  credentials, and sandbox pods have none (no ServiceAccount token).

**In the control plane**, an organization's owner picks Kubernetes in the
"Replay sandboxes" card on the Benchmarks tab; Modal stays on offer beside
it.

**What has run on them.** A whole study, on 2026-11-26: 3 sessions and 4
configs. Its preps, its 12 runs (every one finished and graded) and its 18
judgments all ran in gVisor sandboxes, 4 at once, on a group that grew from no
nodes to two and back. A run took 6–38 minutes; a judgment 4–8 minutes with a
GPT judge and 9–30 with a Gemini one. From picking its sessions to its ratings,
the study took 2 h 07 min. Repo images aren't built on Kubernetes yet, so every
prep installs its repo by the rules. What the sandboxes used is in
[../k8s/SANDBOXES.md](../k8s/SANDBOXES.md), "Where sandboxes run".
