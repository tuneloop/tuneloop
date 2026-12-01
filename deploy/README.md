# Building and deploying

Client setup lives in [CONNECT.md](CONNECT.md). This is the other half: getting
a new build into the cluster.

## Builder — once per machine

Registry cache export needs the `docker-container` driver. Docker Desktop's
default builder uses the `docker` driver, which rejects `--cache-to` with
"cache export feature is currently not supported":

```bash
docker buildx create --name tuneloop --driver docker-container --bootstrap --use
```

## Log in to ECR — every 12 hours

Not one-time setup. The token expires after 12 hours, and an expired one fails
at the *push*, after the entire build has run:

```bash
aws ecr get-login-password --region us-east-1 \
  | docker login --username AWS --password-stdin \
      762233744949.dkr.ecr.us-east-1.amazonaws.com
```

Run it whenever a build ends in `denied: Your authorization token has expired`
or `no basic auth credentials`, then re-run the build command below — the
build is cached, so the retry goes straight to pushing.

## Three images

The gateway, the mining service and the control plane are separate images from
one repository, and `deploy/deploy.sh` builds and rolls all three.

| | Image | Built from | Runs |
|---|---|---|---|
| data plane | `tuneloop-router` | `Dockerfile` | `tuneloop-gateway`, `router migrate`, and `router classify` as a one-off Job |
| data plane | `tuneloop-mining` | `mining/Dockerfile`, on the router image of the same commit | the mining service, with that `router` for labelling turns with each organization's classifier; and task replay's worker, in a Deployment of its own |
| control plane | `tuneloop-control-plane` | `control-plane/Dockerfile` | the Fastify API + the built SPA, and its own migrator |

Separate because they are separate languages with independent release
cadences: a change to a form should not roll the data plane. Create the other
two repositories once:

```bash
aws ecr create-repository --repository-name tuneloop-control-plane \
    --region us-east-1 --profile AdministratorAccess-762233744949
aws ecr create-repository --repository-name tuneloop-mining \
    --region us-east-1 --profile AdministratorAccess-762233744949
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
ECR=762233744949.dkr.ecr.us-east-1.amazonaws.com/tuneloop-router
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

Every deploy names its cluster. Each is an overlay of `deploy/k8s`,
`deploy/clusters/<name>`, holding its images' registry, hosts, certificates
and IAM roles, and a `cluster.env` and git-ignored `secrets.yaml` beside it
([k8s/README.md](k8s/README.md)):

```bash
deploy/deploy.sh --cluster tuneloop-router     # the first cluster: Modal sandboxes
deploy/deploy.sh --cluster tuneloop-k8s        # the second: sandboxes in the cluster
```

It renders the overlay with each of our images pinned to this commit, and
applies it one part at a time. By hand, the same for the gateway:

```bash
deploy/deploy.sh --cluster <name> --dry-run                     # renders deploy/.render/<name>/all.yaml, pinned
kubectl apply -f deploy/clusters/<name>/secrets.yaml           # not in git; see k8s/secrets.example.yaml
kubectl apply -f deploy/.render/<name>/all.yaml -l tuneloop.dev/part=gateway
kubectl rollout restart deployment/gateway -n tuneloop
kubectl rollout status  deployment/gateway -n tuneloop
```

The restart is required, not hygiene: `secretKeyRef` values are injected at
container start, so a Secret change never reaches a running pod on its own.
`deploy.sh` restarts a Deployment when the apply left its pod template as it
was; a new image rolls it anyway.

The first cluster's Secret was `deploy/k8s/secrets.yaml` before clusters
had overlays. Move it once, to `deploy/clusters/tuneloop-router/secrets.yaml`;
until then `deploy.sh` says it is absent and leaves the cluster's Secret as
it is.

Either half alone: `--only gateway` (the data plane, mining and replay
included) or `--only control-plane`. `--only mining` rebuilds and rolls mining
and the replay worker, and `--only replay` the replay worker alone. Those and
`--only control-plane` build on the router image this cluster's gateway runs,
since their images carry `router`. Each is rolled only while idle: a
busy one keeps its image, and the script ends by saying how to roll it.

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
the file's `:latest` is no longer pushed.

`--hours` widens the window: edit the Job's `command` before creating it. One
run at a time.

It used to be a Deployment, `classify`, draining the queue around the clock.
`kubectl apply` does not prune, so removing it from `gateway.yaml` left the
object in the cluster: `kubectl delete deployment/classify -n tuneloop`, once.

### First time only: DNS and the certificate

Two things in `control-plane.yaml` cannot be checked from this repository.

- **The ACM certificate must cover `control-int.tuneloop.io`.** Done, as its
  own certificate (`bb06a3f8-…`) rather than by reissuing the gateway's, which
  stays single-SAN — a second certificate leaves a working one untouched. If
  this ever has to be redone, `aws acm wait certificate-validated` prints
  nothing on success; the silence *is* the confirmation, and the certificate id
  the Ingress wants is the UUID at the end of the ARN.
- **DNS lives at GoDaddy, not Route53** — this account has no hosted zone for
  `tuneloop.io`, so both the validation CNAME and the host record are manual
  edits there, and GoDaddy appends the zone itself (enter `control-int`, not
  the FQDN, and no trailing dot on the value). Leave the validation CNAME in
  place: ACM re-validates through it at renewal, so deleting it after issuance
  presents as an expiry 13 months later.
- **The Ingress creates its own ALB**, so `control-int.tuneloop.io` needs a
  record pointing at it once it exists. Sharing the gateway's would mean adding
  `alb.ingress.kubernetes.io/group.name` to *both* Ingresses, and adding that
  annotation to an existing one recreates its load balancer — a new DNS name,
  and every client pointed at the old one broken until the record catches up.
  Worth doing deliberately, not as a side effect of adding a second service.

### Signing up is open

Anyone who can reach `control-int.tuneloop.io` can create an organization. What
they get is an empty one — no providers, no credentials, no keys, and no query
in this codebase that reaches across `org_id` — but that is an argument rather
than a control, and this Ingress is `internet-facing`. `TBD.md` carries it.

### Switching the Anthropic provider between subscription-only and fallback

`ANTHROPIC_API_KEY` in the Secret is the switch, and nothing else has to
change:

| Secret entry | Behaviour for a caller who brings no credential |
| --- | --- |
| set to a key | falls back to it, billed to the org account |
| blank, or absent | 403 `permission_error` from the gateway |

Subscription callers are unaffected either way — their own `Authorization` is
forwarded and takes priority over the org key whenever both exist.

Deleting the key from the Secret works only because the env reference in
`gateway.yaml` is marked `optional: true`; without that the pod fails with
`CreateContainerConfigError` instead of applying the policy.

**Deleting the line from `secrets.yaml` and re-applying does not remove it.**
`kubectl apply` reports `secret/tuneloop-secrets configured` and leaves the key
exactly where it was. The file writes `stringData:`, the API server
materialises that into `data:` and drops `stringData` from the stored object,
and the `last-applied-configuration` annotation records the `stringData` form.
So the three-way merge resolves to "remove `ANTHROPIC_API_KEY` from
`stringData`" — a field the live object does not have — and `.data` is never
touched. Apply can never prune a `stringData` key, and it says nothing about
having skipped it.

Remove it explicitly, then restart so the change reaches a container:

```bash
kubectl patch secret tuneloop-secrets -n tuneloop --type=json \
  -p='[{"op":"remove","path":"/data/ANTHROPIC_API_KEY"}]'

kubectl rollout restart deployment/gateway -n tuneloop
kubectl rollout status deployment/gateway -n tuneloop --timeout=5m
```

Verify, rather than trusting the apply output:

```bash
kubectl get secret tuneloop-secrets -n tuneloop -o jsonpath='{.data.ANTHROPIC_API_KEY}'
```

Empty output means it is gone. To put the key back, add it to `secrets.yaml`
and apply — that direction works, because adding a `stringData` key does
overwrite `data`. Only removal is one-way.
