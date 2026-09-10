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

## Build and push

```bash
ECR=762233744949.dkr.ecr.us-east-1.amazonaws.com/tuneloop-router

docker buildx build \
  --platform linux/amd64 \
  --cache-from type=registry,ref=${ECR}:buildcache \
  --cache-to   type=registry,ref=${ECR}:buildcache,mode=max,image-manifest=true,oci-mediatypes=true \
  -t ${ECR}:latest \
  --push .
```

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
`:latest` — silently, since the tag looks right.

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

Order matters when the ConfigMap and the Secret change together:

```bash
kubectl apply -f deploy/k8s/gateway.yaml     # ConfigMap + Deployment
kubectl apply -f deploy/k8s/secrets.yaml     # not in git; see secrets.example.yaml
kubectl rollout restart deployment/gateway -n tuneloop
kubectl rollout status deployment/gateway -n tuneloop
```

The restart is required, not hygiene: `secretKeyRef` values are injected at
container start, so a Secret change never reaches a running pod on its own.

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
