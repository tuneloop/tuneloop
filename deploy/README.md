# Building and deploying

Client setup lives in [../docs/user/integrations/overview.md](../docs/user/integrations/overview.md). This is the other half: getting
a release, or a build of your own, into the cluster.

`deploy/deploy.sh` rolls out the published release by default: the router,
control-plane and mining images on ghcr.io at the version `docker-compose.yml`
names, the same ones `docker compose up` pulls. Nothing is built. With
`--build` it builds this commit instead and pushes it to your own registry, as
`docker-compose.build.yml` does locally. The builder, ECR login and build
sections below are for `--build` only.

## Builder — once per machine, for `--build`

Registry cache export needs the `docker-container` driver. Docker Desktop's
default builder uses the `docker` driver, which rejects `--cache-to` with
"cache export feature is currently not supported":

```bash
docker buildx create --name tuneloop --driver docker-container --bootstrap --use
```

## Log in to ECR — every 12 hours, for `--build`

Set your AWS account and region once per shell (plus `AWS_PROFILE` if you use
named profiles):

```bash
export AWS_ACCOUNT_ID=123456789012
export AWS_REGION=us-east-1
export REGISTRY="${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com"
```

Not one-time setup. The token expires after 12 hours, and an expired one fails
at the *push*, after the entire build has run:

```bash
aws ecr get-login-password --region "$AWS_REGION" \
  | docker login --username AWS --password-stdin "$REGISTRY"
```

Run it whenever a build ends in `denied: Your authorization token has expired`
or `no basic auth credentials`, then re-run the build command below — the
build is cached, so the retry goes straight to pushing.

## Three images

The gateway, the mining service and the control plane are separate images from
one repository, and `deploy/deploy.sh` rolls all three (and with `--build`,
builds them).

| | Image | Built from | Runs |
|---|---|---|---|
| data plane | `tuneloop-router` | `Dockerfile` | `tuneloop-gateway`, `router migrate`, and `router classify` as a one-off Job |
| data plane | `tuneloop-mining` | `mining/Dockerfile`, on the router image of the same commit | the mining service, with that `router` for labelling turns with each organization's classifier; and task replay's worker, in a Deployment of its own |
| control plane | `tuneloop-control-plane` | `control-plane/Dockerfile` | the Fastify API + the built SPA, and its own migrator |

Separate because they are separate languages with independent release
cadences: a change to a form should not roll the data plane. For `--build`,
create the three repositories once:

```bash
aws ecr create-repository --repository-name tuneloop-router --region "$AWS_REGION"
aws ecr create-repository --repository-name tuneloop-control-plane --region "$AWS_REGION"
aws ecr create-repository --repository-name tuneloop-mining --region "$AWS_REGION"
```

The mining service needs more than its repository once: see
[k8s/MINING.md](k8s/MINING.md).

What the two share is one Postgres and one `TUNELOOP_CONFIG_KEY`. That sharing
*is* the architecture — the control plane seals credentials and publishes
snapshots, the gateway opens and reads them — and it has one operational
consequence worth knowing in advance: **if the two ever hold different values
of that key, the symptom is a 503 on the configuration screens naming the
variable**, not a credential that silently fails to open half an hour later.
The validator's bearer token is derived from the same key, so the mismatch is
caught at the first edit.

## Build and push

```bash
ECR="${REGISTRY}/tuneloop-router"
COMMIT=$(git rev-parse --short HEAD)

docker buildx build \
  --platform linux/amd64 \
  --cache-from type=registry,ref=${ECR}:buildcache \
  --cache-to   type=registry,ref=${ECR}:buildcache,mode=max,image-manifest=true,oci-mediatypes=true \
  -t ${ECR}:${COMMIT} \
  --push .
```

Images are tagged by commit only. `deploy.sh` stopped pushing `:latest` once
each cluster had its overlay: two clusters pull from one registry, and a
moving tag would change what one runs whenever the other deployed.

`image-manifest=true,oci-mediatypes=true` is not optional on ECR — it rejects
BuildKit's default cache manifest type, and the export fails after the build
has already succeeded.

The braces around `${ECR}` are not style. In zsh, `$ECR:latest` applies the
`:l` parameter modifier — lowercase — and leaves `atest` behind, so the tag
silently becomes `tuneloop-routeratest` and the push fails on a repository
that does not exist. `:buildcache` escapes it only because `:b` is not a
modifier. `${ECR}` ends the name before the colon and is safe in both shells.

### If the push fails, re-run the build — do not `docker push`

The `docker-container` builder does not put its result in the local image
store, so a failed `--push` leaves nothing new there. `docker images` may
still list an image under the ECR tag, but that is an *older* build from
whenever the `docker` driver last ran, and pushing it ships stale code under
that tag — silently, since the tag looks right.

Re-running the build command is the correct retry. Every layer is a cache hit
and it goes straight to the push. To confirm what you are about to ship,
compare the tagged image's timestamp against the commit you meant to deploy:

```bash
docker images --format '{{.Repository}}:{{.Tag}} {{.CreatedAt}}' | grep tuneloop
git log -1 --format='%h %ad %s' --date=iso
```

## Why builds are slow, and what each fix buys

Three separate costs, worth keeping apart:

**Dependency recompilation.** `COPY . .` invalidates the build layer on every
source change, so the whole dependency graph used to rebuild each time. The
cache mounts in the Dockerfile fix this: a rebuild now compiles the three
workspace crates and links. This is the big win for local iteration.

**Emulation.** The cluster runs `linux/amd64` and development machines are
arm64, so `--platform linux/amd64` builds under QEMU — several times slower
than native, on top of everything else. Cache mounts reduce how much code is
compiled under emulation but do not remove the multiplier. The actual fix is a
native amd64 builder:

```bash
# a remote amd64 host over SSH
docker buildx create --name amd64 --driver docker-container \
  --platform linux/amd64 ssh://user@amd64-host --bootstrap
```

Docker Build Cloud (`--driver cloud`) gives the same thing without running the
host yourself. Either way, add `--builder amd64` to the build command.

**Cold machines and CI.** Cache mounts are local to a builder and are *not*
exported by `--cache-to type=registry` — that carries layers, not mount
contents. A fresh machine or a CI runner still pays a full cargo build. If
that becomes the bottleneck, the fix is
[cargo-chef](https://github.com/LukeMathWalker/cargo-chef), which turns
dependency compilation into a real layer that registry cache can carry.

## Deploy

Every deploy names its cluster overlay. Each is an overlay of `deploy/k8s`
(starting from [`deploy/clusters/example/`](clusters/example)) holding its
hosts, certificates and IAM roles, with `cluster.env` (and for `--build`, the
registry it names) and a git-ignored `secrets.yaml` beside it
([k8s/README.md](k8s/README.md)). Keep
live overlays in a separate private repository and pass `--overlay <dir>` (or
set `CLUSTERS_DIR`), or place them under `deploy/clusters/<name>`:

```bash
deploy/deploy.sh --overlay ../my-deploy-repo/clusters/prod                    # the release docker-compose.yml names
deploy/deploy.sh --overlay ../my-deploy-repo/clusters/prod --version <v>      # another release
deploy/deploy.sh --overlay ../my-deploy-repo/clusters/prod --build            # this commit, built and pushed to REGISTRY
deploy/deploy.sh --overlay ../my-deploy-repo/clusters/prod --images <commit>  # a commit --build pushed before
# or, with CLUSTERS_DIR or an in-tree overlay:
deploy/deploy.sh --cluster <name>
```

It renders the overlay with each of our images pinned to the release (or to
the commit), and applies it one part at a time. The manifests are this
checkout's either way: for a release, check out its tag (`git checkout
v<version>`) so they are the ones it was cut with. The preflight says when
`deploy/k8s` has changed since. By hand, the same for the gateway:

```bash
deploy/deploy.sh --overlay <dir> --dry-run                      # renders deploy/.render/<name>/all.yaml, pinned
kubectl apply -f <dir>/secrets.yaml                             # not in git; see k8s/secrets.example.yaml
kubectl apply -f deploy/.render/<name>/all.yaml -l tuneloop.dev/part=gateway
kubectl rollout restart deployment/gateway -n tuneloop
kubectl rollout status  deployment/gateway -n tuneloop
```

The restart is required, not hygiene: `secretKeyRef` values are injected at
container start, so a Secret change never reaches a running pod on its own.
`deploy.sh` restarts a Deployment when the apply left its pod template as it
was; a new image rolls it anyway.

Either half alone: `--only gateway` (the data plane, mining and replay
included) or `--only control-plane`. `--only mining` rolls mining and the
replay worker, and `--only replay` the replay worker alone. Their images and
the control plane's carry `router`, which must know the gateway's migrations:
with a release, those three roll only when the gateway runs the same release,
and with `--build`, they are built on the router image the gateway runs.
Mining and replay are rolled only while idle: a busy one keeps its image, and
the script ends by saying how to roll it.

### The control plane goes after the gateway

Not a preference. The control plane's migrate init container **refuses a
database where `organizations` is missing** — the gateway owns that table —
with a message naming `router migrate` rather than letting a foreign key fail
three files later. On a fresh cluster, rolling it first means a crashloop
until the gateway's own init container has run. It recovers by itself and says
why in its logs, but a deploy that has to recover is a deploy somebody has to
interpret.

### Classifying offline

`router classify` labels the last day's unlabelled turns with each
organization's published classifier, then exits. Nothing served or routed reads
those labels; run it when you want the distribution. Every turn in the window
is one classifier call: a day was about 800 calls, roughly $2, in October 2026.

```bash
GATEWAY=$(kubectl get deployment/gateway -n tuneloop -o jsonpath='{.spec.template.spec.containers[0].image}')
sed "s#image: .*tuneloop-router:.*#image: ${GATEWAY}#" deploy/k8s/classify-job.yaml | kubectl create -f -
kubectl logs -n tuneloop -f job/<the name it printed>
```

The Job runs the router the gateway runs: images are tagged by commit, and
`classify-job.yaml` holds a placeholder image.

`--hours` widens the window: edit the Job's `command` before creating it. One
run at a time.

### First time only: DNS and the certificate

Two things in `control-plane.yaml` and `gateway.yaml` cannot be checked from
this repository (see [aws/README.md](aws/README.md) step 4 for the full
walkthrough):

- **The ACM certificate must cover both your gateway and control-plane
  hostnames** (either one SAN certificate for both, or one certificate per
  Ingress). Leave the DNS validation CNAME records in place after issuance so
  ACM can re-validate at renewal.
- **Shared vs. separate ALBs.** Adding `alb.ingress.kubernetes.io/group.name`
  to both Ingresses (as [`deploy/clusters/example`](clusters/example) does)
  shares a single ALB. Avoid adding `group.name` to an already-live Ingress
  without a migration window: changing the group recreates the load balancer
  with a new DNS name.

### Signing up is open

If your Ingresses are exposed on the public internet (`scheme: internet-facing`),
anyone who can reach the control plane can create an organization unless
signups are restricted or the Ingresses are kept internal to your VPC.

### Provider credentials

Provider credentials are stored sealed inside each organization's published
configuration snapshot (sealed with `TUNELOOP_CONFIG_KEY`), not in
`tuneloop-secrets`. Configure or rotate them in the control plane UI (or via
`router publish`; see [k8s/secrets.example.yaml](k8s/secrets.example.yaml)).
