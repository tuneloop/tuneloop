#!/usr/bin/env bash
#
# Roll a published release, or this commit built from source, into a cluster.
#
# Which images, split as docker-compose.yml and docker-compose.build.yml split
# them:
#
#   - by default, the published release: the router, control-plane and mining
#     images docker-compose.yml's `x-images` names (ghcr.io), at its version or
#     --version's. CI built and tested them, so nothing is built or tested here.
#   - with --build, this commit: tested, built for linux/amd64, pushed to the
#     registry cluster.env names (REGISTRY) and tagged by the commit.
#   - with --images <commit>, that commit's images, pushed by an earlier
#     --build: a rollback, or images another cluster's deploy built.
#
# The manifests are this checkout's either way. For a release, check out its
# tag (`git checkout v<version>`) so they are the ones it was cut with.
#
# The commands are the ones in README.md; what this adds is the checks around
# them. Three of the four exist because the failure they catch is *silent* —
# it does not stop the deploy, it ships the wrong thing and reports success:
#
#   - (--build) an expired ECR token fails at the push, after the whole build
#     has run
#   - (--build) a failed --push leaves an older image in the local store under
#     the same tag, so a `docker push` retry ships stale code under that tag
#   - a migration that does not run leaves the writer inserting against columns
#     that do not exist, and every insert fails one at a time in a log nobody
#     is reading (this is the 004 failure; see docs/internal/v0-plan.md §1a)
#
# Three images are rolled: the gateway (Rust), and the mining service (Python)
# and the control plane (Node), each with the gateway image's `router` binary
# copied in. They are deployed together, at one version or one commit (with
# --build the preflight refuses a dirty tree, so "this commit" is one thing)
# -- but the data plane and the control plane can each be skipped when only
# the other changed, which is most days. Mining belongs to the data plane: it
# reads the tables the gateway's migrations make, and it runs the gateway's
# `router`. The replay worker (`replay`) runs the mining image, in a
# Deployment of its own.
#
# Which cluster is always named: each is an overlay of deploy/k8s, either under
# $CLUSTERS_DIR/<name> (default deploy/clusters/<name>) or at any directory
# passed via --overlay <dir> (for example in a separate private deploy repo),
# with a cluster.env beside its kustomization.yaml (deploy/k8s/README.md).
# Every image is deployed by a tag that never moves, the release's version or
# the commit's, never `:latest`, so a deploy to one cluster never changes what
# another runs on its next restart.
#
# Usage:
#   deploy/deploy.sh --cluster <name>                    roll out the published release, verify -- all
#   deploy/deploy.sh --overlay <dir>                     same, using an overlay directory anywhere on disk
#   deploy/deploy.sh --cluster <name> --version <v>      another published release than docker-compose.yml's
#   deploy/deploy.sh --cluster <name> --build            test, build and push this commit to REGISTRY, roll it out
#   deploy/deploy.sh --cluster <name> --images <commit>  roll out that commit's images, already in REGISTRY,
#                                                        with this commit's manifests: a rollback, or images
#                                                        another cluster's deploy built from the same code
#   deploy/deploy.sh --cluster <name> --dry-run          print what it would do and stop
#   deploy/deploy.sh --cluster <name> --only gateway     the data plane: gateway, workers, mining
#   deploy/deploy.sh --cluster <name> --only mining      mining and replay
#   deploy/deploy.sh --cluster <name> --only replay      the replay worker alone
#   deploy/deploy.sh --cluster <name> --only control-plane   leave the data plane alone
#
# With --build, `--only mining`, `replay` and `control-plane` build on the
# router image the cluster's gateway runs; with a release, they roll only when
# the gateway runs that release's router.
#
# Builds run on the buildx builder BUILDER (default `tuneloop`, made once as
# deploy/README.md says), named on each build rather than taken from
# `docker buildx use`, which Docker Desktop resets.

set -euo pipefail

NAMESPACE=tuneloop
CLUSTER=""
OVERLAY_ARG=""
DRY_RUN=false
BUILD=false
VERSION=""
IMAGES=""
ONLY=""
BUILDER=${BUILDER:-tuneloop}
while [ $# -gt 0 ]; do
  case "$1" in
    --cluster)    shift; CLUSTER="${1:-}" ;;
    --overlay)    shift; OVERLAY_ARG="${1:-}" ;;
    --dry-run)    DRY_RUN=true ;;
    --build)      BUILD=true ;;
    --version)
      shift
      VERSION="${1:-}"
      [ -n "$VERSION" ] || { echo "--version takes a published version, e.g. 0.1.7" >&2; exit 2; }
      ;;
    --images)
      shift
      IMAGES="${1:-}"
      [ -n "$IMAGES" ] || { echo "--images takes the commit whose images to roll out" >&2; exit 2; }
      ;;
    --only)
      shift
      case "${1:-}" in
        gateway|control-plane|mining|replay) ONLY="$1" ;;
        *) echo "--only takes 'gateway', 'mining', 'replay' or 'control-plane'" >&2; exit 2 ;;
      esac
      ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

# Where the images come from: `published` (a release, the default), `build`
# (this commit, built here) or `images` (a commit built here before).
if $BUILD && [ -n "$IMAGES" ]; then
  echo "--build builds this commit and --images rolls one built before: pass one of them" >&2; exit 2
fi
if [ -n "$VERSION" ] && { $BUILD || [ -n "$IMAGES" ]; }; then
  echo "--version picks a published release; --build and --images roll REGISTRY's images: pass one of them" >&2; exit 2
fi
if $BUILD; then SOURCE=build; elif [ -n "$IMAGES" ]; then SOURCE=images; else SOURCE=published; fi

do_gateway()       { [ -z "$ONLY" ] || [ "$ONLY" = gateway ]; }
do_mining()        { [ -z "$ONLY" ] || [ "$ONLY" = gateway ] || [ "$ONLY" = mining ]; }
# The replay worker runs the mining image: built whenever either rolls.
do_replay()        { do_mining || [ "$ONLY" = replay ]; }
do_control_plane() { [ -z "$ONLY" ] || [ "$ONLY" = control-plane ]; }

say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
run()  {
  if $DRY_RUN; then local cmd="$*"; printf '   would run: %s\n' "${cmd/#k /kubectl --context $CTX }"; else "$@"; fi
}
die()  { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

CALLER_PWD=$PWD
cd "$(dirname "$0")/.."
REPO_ROOT=$PWD

# Resolve a caller-supplied path relative to where deploy.sh was invoked.
resolve_dir() {
  local raw="$1"
  case "$raw" in
    /*) (cd "$raw" 2>/dev/null && pwd -P) ;;
    *)  (cd "$CALLER_PWD/$raw" 2>/dev/null && pwd -P) ;;
  esac
}

# --------------------------------------------------------------- the cluster
if [ -n "$CLUSTER" ] && [ -n "$OVERLAY_ARG" ]; then
  die "pass either --cluster <name> or --overlay <dir>, not both"
fi

if [ -n "$OVERLAY_ARG" ]; then
  OVERLAY=$(resolve_dir "$OVERLAY_ARG") || die "overlay directory not found: $OVERLAY_ARG"
  CLUSTER=$(basename "$OVERLAY")
  TARGET_ARGS="--overlay $OVERLAY_ARG"
else
  if [ -n "${CLUSTERS_DIR:-}" ]; then
    CLUSTERS_ROOT=$(resolve_dir "$CLUSTERS_DIR") || die "CLUSTERS_DIR not found: $CLUSTERS_DIR"
  else
    CLUSTERS_ROOT="$REPO_ROOT/deploy/clusters"
  fi
  CLUSTERS=$(ls "$CLUSTERS_ROOT" 2>/dev/null | grep -v '^example$' | tr '\n' ' ' || true)
  [ -n "$CLUSTER" ] || die "which cluster? pass --cluster <name> (under $CLUSTERS_ROOT: ${CLUSTERS:-none}) or --overlay <dir>"
  OVERLAY="$CLUSTERS_ROOT/$CLUSTER"
  [ -d "$OVERLAY" ] || die "no cluster '$CLUSTER' ($OVERLAY): available: ${CLUSTERS:-none} (or pass --overlay <dir>)"
  TARGET_ARGS="--cluster $CLUSTER"
fi

[ -f "$OVERLAY/cluster.env" ] || die "missing $OVERLAY/cluster.env"
[ -f "$OVERLAY/kustomization.yaml" ] || die "missing $OVERLAY/kustomization.yaml"
# CLUSTER_NAME (its EKS name), REGION, optional REGISTRY (where --build pushes),
# and optional DEFAULT_AWS_PROFILE.
REGISTRY=""
# shellcheck source=/dev/null
. "$OVERLAY/cluster.env"
AWS_PROFILE=${AWS_PROFILE:-${DEFAULT_AWS_PROFILE:-}}
AWS_PROFILE_ARGS=()
if [ -n "$AWS_PROFILE" ]; then
  export AWS_PROFILE
  AWS_PROFILE_ARGS=(--profile "$AWS_PROFILE")
fi
case "$REGISTRY" in *SET-*) REGISTRY="" ;; esac

if [ "$SOURCE" = published ]; then
  # docker-compose.yml's `x-images`: the one version of the three that CI
  # publishes (scripts/images.py), and where, so a release is the same one
  # `docker compose up` runs.
  published() {  # router|control-plane|mining -> <repository>:<version>
    grep -oE '[^[:space:]]+/'"$1"':\$\{TUNELOOP_VERSION:-[^}]+\}' docker-compose.yml \
      | sed -E 's/\$\{TUNELOOP_VERSION:-([^}]+)\}$/\1/'
  }
  ROUTER_PUB=$(published router)
  CP_PUB=$(published control-plane)
  MINING_PUB=$(published mining)
  for ref in "$ROUTER_PUB" "$CP_PUB" "$MINING_PUB"; do
    case "$ref" in *$'\n'*|'') die "docker-compose.yml's x-images doesn't name the router, control-plane and mining once each" ;; esac
  done
  [ "${ROUTER_PUB##*:}" = "${CP_PUB##*:}" ] && [ "${ROUTER_PUB##*:}" = "${MINING_PUB##*:}" ] \
    || die "docker-compose.yml names more than one version: $ROUTER_PUB $CP_PUB $MINING_PUB"
  ROUTER_REPO=${ROUTER_PUB%:*}
  CP_REPO=${CP_PUB%:*}
  MINING_REPO=${MINING_PUB%:*}
else
  [ -n "$REGISTRY" ] \
    || die "--build and --images use the registry $OVERLAY/cluster.env names (REGISTRY), and it names none"
  ROUTER_REPO=${REGISTRY}/tuneloop-router
  # A second repository, because the control plane is a second image: Node and a
  # `node_modules` rather than two Rust binaries on debian-slim. Create it once:
  #
  #   aws ecr create-repository --repository-name tuneloop-control-plane --region <region>
  CP_REPO=${REGISTRY}/tuneloop-control-plane
  # The third, for the mining service (`mining/Dockerfile`). Create it once, as
  # the control plane's; the rest of mining's one-time setup is in
  # deploy/k8s/MINING.md.
  MINING_REPO=${REGISTRY}/tuneloop-mining
fi

# ---------------------------------------------------------------- preflight
say "preflight"

# Building a dirty tree ships code that is in no commit, so the thing running
# in the cluster cannot be reproduced from git. Only --build ships this
# checkout's code; a release or --images deploys images built elsewhere.
if [ "$SOURCE" = build ]; then
  [ -z "$(git status --porcelain)" ] || die "working tree is dirty; commit or stash first (--build ships this commit)"
fi

# The kubectl context is the one whose API server is this cluster's, whatever
# the current context is, and every kubectl call below names it: switching
# contexts in another terminal mid-deploy (the current context is one setting
# in ~/.kube/config) must not move the rest of a deploy to another cluster.
ENDPOINT=$(aws eks describe-cluster --name "$CLUSTER_NAME" --region "$REGION" ${AWS_PROFILE_ARGS[@]+"${AWS_PROFILE_ARGS[@]}"} \
             --query cluster.endpoint --output text) \
  || die "cannot read cluster $CLUSTER_NAME in $REGION from EKS (signed in? aws sso login)"
CTX=""
for c in $(kubectl config get-contexts -o name); do
  if [ "$(kubectl config view --minify --context "$c" -o jsonpath='{.clusters[0].cluster.server}')" = "$ENDPOINT" ]; then
    CTX=$c; break
  fi
done
[ -n "$CTX" ] || die "no kubectl context for $CLUSTER_NAME: aws eks update-kubeconfig --name $CLUSTER_NAME --region $REGION"
k() { kubectl --context "$CTX" "$@"; }

COMMIT=$(git rev-parse --short HEAD)
# The images' tag: the release's version, this commit's, or the one --images
# names.
case "$SOURCE" in
  published) TAG=${VERSION:-${ROUTER_PUB##*:}}; FROM="the published release" ;;
  build)     TAG=$COMMIT; FROM="built from this commit" ;;
  images)    TAG=$IMAGES; FROM="built before, by --build at $IMAGES" ;;
esac
printf '   commit    %s  %s\n' "$COMMIT" "$(git log -1 --format='%s')"
printf '   images    %s:%s, %s\n' "$ROUTER_REPO" "$TAG" "$FROM"
printf '             %s:%s\n' "$MINING_REPO" "$TAG" "$CP_REPO" "$TAG"
# The release's images with newer manifests: what they run may need code the
# release hasn't got. Comments aside.
if [ "$SOURCE" = published ] && git rev-parse -q --verify "refs/tags/v$TAG^{commit}" >/dev/null \
   && ! git diff --quiet -I '^[[:space:]]*#' "v$TAG" HEAD -- 'deploy/k8s/*.yaml'; then
  printf '   \033[33mnote\033[0m      deploy/k8s has changed since v%s: git checkout v%s for its own manifests\n' "$TAG" "$TAG"
fi
printf '   cluster   %s (%s)\n' "$CLUSTER" "$OVERLAY"
printf '   context   %s\n' "$CTX"
printf '   namespace %s\n' "$NAMESPACE"

# The overlay, with each of our images pinned to TAG. Kustomize takes
# no absolute paths and rejects files outside the kustomization root, so the
# wrapper sits inside deploy/.render/ (gitignored). When the overlay lives
# outside deploy/clusters/<name> (e.g. via --overlay or CLUSTERS_DIR), stage a
# copy (without secrets.yaml) into deploy/.render/<cluster>-overlay/, which is
# the same depth below deploy/ as deploy/clusters/<name>/ so `../../k8s`
# resolves unchanged.
RENDER=deploy/.render/$CLUSTER
mkdir -p "$RENDER"
if [ "$OVERLAY" = "$REPO_ROOT/deploy/clusters/$CLUSTER" ]; then
  OVERLAY_RESOURCE="../../clusters/$CLUSTER"
else
  STAGED="deploy/.render/${CLUSTER}-overlay"
  rm -rf "$STAGED"
  mkdir -p "$STAGED"
  for f in "$OVERLAY"/*; do
    [ -e "$f" ] || continue
    base=$(basename "$f")
    [ "$base" = "secrets.yaml" ] && continue
    cp -R "$f" "$STAGED/$base"
  done
  OVERLAY_RESOURCE="../${CLUSTER}-overlay"
fi
# Each image by the base's bare name, and by REGISTRY's, which an overlay that
# names its registry has renamed it to.
pin() {  # name repository
  printf '  - {name: %s, newName: %s, newTag: %s}\n' "$1" "$2" "$TAG"
  [ -z "$REGISTRY" ] || printf '  - {name: %s/%s, newName: %s, newTag: %s}\n' "$REGISTRY" "$1" "$2" "$TAG"
}
{
  printf 'apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources:\n  - %s\nimages:\n' "$OVERLAY_RESOURCE"
  pin tuneloop-router "$ROUTER_REPO"
  pin tuneloop-mining "$MINING_REPO"
  pin tuneloop-control-plane "$CP_REPO"
} > "$RENDER/kustomization.yaml"
RENDERED=$RENDER/all.yaml
kubectl kustomize "$RENDER" > "$RENDERED" || die "$OVERLAY does not render"
# A value the overlay was to fill in (deploy/k8s's example.com hosts, a
# SET-… placeholder) would deploy as it is.
if grep -nE 'SET-|example\.com' "$RENDERED"; then die "$OVERLAY leaves the placeholders above"; fi
# An image the pin missed (the overlay names another registry than
# cluster.env's) would run whatever that tag holds.
UNPINNED=$(awk -v pinned="${ROUTER_REPO}:${TAG} ${MINING_REPO}:${TAG} ${CP_REPO}:${TAG}" '
  BEGIN { n = split(pinned, p, " "); for (i = 1; i <= n; i++) ok[p[i]] = 1 }
  $1 == "image:" || ($1 == "-" && $2 == "image:") {
    image = $1 == "-" ? $3 : $2
    if (image ~ /(tuneloop-|\/)(router|mining|control-plane)([:@]|$)/ && !(image in ok)) print image
  }' "$RENDERED")
[ -z "$UNPINNED" ] || die "images not pinned to ${ROUTER_REPO}:${TAG} and its kin: $UNPINNED"
printf '   rendered  %s\n' "$RENDERED"

# Migrations that ship with this image but the cluster has not applied. The
# init container runs them; this is so you know what is about to change.
PENDING=$(ls migrations/*.sql | xargs -n1 basename | sed 's/\.sql$//')
printf '   migrations in this image: %s\n' "$(echo "$PENDING" | tr '\n' ' ')"

# The Rust tests, for the router this deploy builds: only with --build, as a
# release was tested by CI and --images ships none of this commit's code, and
# not with --only mining, replay or control-plane, which ship no Rust.
if ! $DRY_RUN && [ "$SOURCE" = build ] && do_gateway; then
  say "tests"
  # `cargo test --workspace` prints one summary per target, and the last of
  # them is the doc-tests run, which has no tests -- so a `tail` of the output
  # reports "0 passed" and reads like nothing ran. Total them instead.
  cargo test --workspace --quiet 2>&1 \
    | awk '/^test result:/ { p += $4; f += $6 }
           END { printf "   %d passed, %d failed\n", p, f; exit (f > 0) }'
fi

# ------------------------------------------------------------- build & push
if [ "$SOURCE" = build ]; then
  docker buildx inspect "$BUILDER" >/dev/null 2>&1 \
    || die "no buildx builder '$BUILDER': docker buildx create --name tuneloop --driver docker-container --bootstrap (deploy/README.md)"
  # Not one-time setup: the token expires after 12 hours, and an expired one
  # fails at the push rather than at login.
  say "ECR login (expires every 12h)"
  if ! $DRY_RUN; then
    aws ecr get-login-password --region "$REGION" ${AWS_PROFILE_ARGS[@]+"${AWS_PROFILE_ARGS[@]}"} \
      | docker login --username AWS --password-stdin "${ROUTER_REPO%%/*}"
  fi

  # Braces around ${ROUTER_REPO} are not style: in zsh `$ROUTER_REPO:latest`
  # would apply the `:l` lowercase modifier and leave `atest`, silently tagging
  # a repository that does not exist.
  #
  # An array rather than backslash continuations. The continuation form is one
  # wrapped line away from disaster: break it inside the --cache-to value and
  # the tags and --push land on an orphaned line, so docker builds happily,
  # pushes nothing, and the shell reports `command not found` for the remains.
  # An array has no continuations to break.
  CACHE_FROM="type=registry,ref=${ROUTER_REPO}:buildcache"
  CACHE_TO="${CACHE_FROM},mode=max,image-manifest=true,oci-mediatypes=true"
  BUILD_ARGS=(
    --builder "$BUILDER"
    --platform linux/amd64
    --cache-from "$CACHE_FROM"
    --cache-to "$CACHE_TO"
    -t "${ROUTER_REPO}:${COMMIT}"
    --push .
  )

  if do_gateway; then
    say "build and push ${ROUTER_REPO}:${COMMIT}"
    run docker buildx build "${BUILD_ARGS[@]}"
  fi

  # The router that mining and the control plane copy in: the one this run just
  # pushed, so the `router` they run is the one whose migrations the gateway
  # applies. `--only mining` or `--only control-plane` builds on the one this
  # cluster's gateway runs instead, since there is no router image for a commit
  # whose build was skipped. Not :latest, which is pushed no more and was the
  # last one built for any cluster.
  if do_replay || do_control_plane; then
    if do_gateway; then
      ROUTER_IMAGE="${ROUTER_REPO}:${COMMIT}"
    else
      ROUTER_IMAGE=$(k get deployment/gateway -n "$NAMESPACE" \
                       -o jsonpath='{.spec.template.spec.containers[0].image}' 2>/dev/null) \
        || die "--only ${ONLY} builds on the router $CLUSTER runs, and it has no gateway yet: deploy it all first"
    fi
  fi

  if do_control_plane; then
    # Built from `control-plane/` rather than the repository root: its
    # Dockerfile copies the pnpm workspace, and a root context would ship the
    # Rust tree and `target/` into the build.
    CP_CACHE_FROM="type=registry,ref=${CP_REPO}:buildcache"
    CP_BUILD_ARGS=(
      --builder "$BUILDER"
      --platform linux/amd64
      --build-arg "ROUTER_IMAGE=${ROUTER_IMAGE}"
      --cache-from "$CP_CACHE_FROM"
      --cache-to "${CP_CACHE_FROM},mode=max,image-manifest=true,oci-mediatypes=true"
      -t "${CP_REPO}:${COMMIT}"
      --push control-plane
    )
    say "build and push ${CP_REPO}:${COMMIT}, on ${ROUTER_IMAGE}"
    run docker buildx build "${CP_BUILD_ARGS[@]}"
  fi

  if do_replay; then
    MINING_CACHE_FROM="type=registry,ref=${MINING_REPO}:buildcache"
    MINING_BUILD_ARGS=(
      --builder "$BUILDER"
      --platform linux/amd64
      --build-arg "ROUTER_IMAGE=${ROUTER_IMAGE}"
      --cache-from "$MINING_CACHE_FROM"
      --cache-to "${MINING_CACHE_FROM},mode=max,image-manifest=true,oci-mediatypes=true"
      -t "${MINING_REPO}:${COMMIT}"
      --push mining
    )
    say "build and push ${MINING_REPO}:${COMMIT}, on ${ROUTER_IMAGE}"
    run docker buildx build "${MINING_BUILD_ARGS[@]}"
  fi

  # `--push` is inside BUILD_ARGS, so a build that ran without pushing is a
  # broken invocation rather than a normal outcome. Confirm the tag actually
  # landed in the registry instead of trusting that it did.
  if ! $DRY_RUN; then
    do_gateway && { aws ecr describe-images --region "$REGION" ${AWS_PROFILE_ARGS[@]+"${AWS_PROFILE_ARGS[@]}"} \
        --repository-name "${ROUTER_REPO#*/}" --image-ids imageTag="$COMMIT" \
        --query 'imageDetails[0].imagePushedAt' --output text \
      || die "no image tagged $COMMIT in ECR: the gateway build did not push"; }
    do_control_plane && { aws ecr describe-images --region "$REGION" ${AWS_PROFILE_ARGS[@]+"${AWS_PROFILE_ARGS[@]}"} \
        --repository-name "${CP_REPO#*/}" --image-ids imageTag="$COMMIT" \
        --query 'imageDetails[0].imagePushedAt' --output text \
      || die "no image tagged $COMMIT in ECR: the control-plane build did not push"; }
    do_replay && { aws ecr describe-images --region "$REGION" ${AWS_PROFILE_ARGS[@]+"${AWS_PROFILE_ARGS[@]}"} \
        --repository-name "${MINING_REPO#*/}" --image-ids imageTag="$COMMIT" \
        --query 'imageDetails[0].imagePushedAt' --output text \
      || die "no image tagged $COMMIT in ECR: the mining build did not push"; }
  fi

  # If this fails, re-run the script — every layer is a cache hit and it goes
  # straight to the push. Do NOT `docker push`: the docker-container builder
  # leaves nothing new in the local store, so that ships an older image.
fi

# The repositories this deploy rolls an image from. Never empty: every --only
# rolls something.
ROLLED_REPOS=()
if do_gateway; then ROLLED_REPOS+=("$ROUTER_REPO"); fi
if do_replay; then ROLLED_REPOS+=("$MINING_REPO"); fi
if do_control_plane; then ROLLED_REPOS+=("$CP_REPO"); fi

if [ "$SOURCE" = images ]; then
  # The images this deploy rolls must have been built: by a --build at the
  # commit --images names.
  for repo in "${ROLLED_REPOS[@]}"; do
    aws ecr describe-images --region "$REGION" ${AWS_PROFILE_ARGS[@]+"${AWS_PROFILE_ARGS[@]}"} --repository-name "${repo#*/}" \
        --image-ids imageTag="$TAG" --query 'imageDetails[0].imagePushedAt' --output text >/dev/null 2>&1 \
      || die "${repo}:${TAG} isn't in ECR: build it (--build, at that commit)"
  done
fi

if [ "$SOURCE" = published ]; then
  # Each image this deploy rolls, read from its registry before anything is
  # applied: a version that was never published would otherwise be an
  # ImagePullBackOff that each rollout waits out its timeout on.
  for repo in "${ROLLED_REPOS[@]}"; do
    docker buildx imagetools inspect "${repo}:${TAG}" >/dev/null 2>&1 \
      || die "${repo}:${TAG} isn't published, or can't be read from here (a private registry needs docker login)"
  done
  # `--only mining`, `replay` or `control-plane` rolls the release's image,
  # and the `router` in it is the release's. The gateway's migrations must be
  # the ones that `router` knows, so the gateway runs the same release.
  if [ -n "$ONLY" ] && [ "$ONLY" != gateway ]; then
    GATEWAY_IMAGE=$(k get deployment/gateway -n "$NAMESPACE" \
                      -o jsonpath='{.spec.template.spec.containers[0].image}' 2>/dev/null) || GATEWAY_IMAGE=""
    [ "$GATEWAY_IMAGE" = "${ROUTER_REPO}:${TAG}" ] \
      || die "--only ${ONLY} rolls ${TAG}, and ${CLUSTER}'s gateway runs ${GATEWAY_IMAGE:-nothing yet}: deploy ${TAG} whole (without --only), or pass the --version the gateway runs"
  fi
fi

# ------------------------------------------------------------------ rollout
# Order matters when the ConfigMap and the Secret change together, and the
# restart is required rather than hygiene: secretKeyRef values are injected at
# container start, so a Secret change never reaches a running pod on its own.
say "rollout"
# One part of the render at a time (`tuneloop.dev/part`, deploy/k8s), in the
# order below.
has_part()   { grep -q "tuneloop.dev/part: $1\$" "$RENDERED"; }
apply_part() { run k apply -f "$RENDERED" -l "tuneloop.dev/part=$1"; }
# A part with a Deployment, applied and waited for. A new image (or any change
# to its pod template) rolls it; when the template is as it was -- the same
# commit again, or only a Secret changed -- it is restarted instead, since
# secretKeyRef values are read when a container starts.
roll() {  # part deployment timeout
  local before after
  before=$(k get "deployment/$2" -n "$NAMESPACE" -o jsonpath='{.spec.template}' 2>/dev/null || true)
  apply_part "$1"
  if $DRY_RUN; then
    printf '   would run: kubectl --context %s rollout restart deployment/%s, if its pod template is unchanged\n' "$CTX" "$2"
  else
    after=$(k get "deployment/$2" -n "$NAMESPACE" -o jsonpath='{.spec.template}')
    [ "$before" != "$after" ] || k rollout restart "deployment/$2" -n "$NAMESPACE"
  fi
  run k rollout status "deployment/$2" -n "$NAMESPACE" --timeout="$3"
}

# First, so pods created below get the ALB readiness gate its label turns on.
apply_part namespace
SECRETS=$OVERLAY/secrets.yaml
if [ -f "$SECRETS" ]; then
  run k apply -f "$SECRETS"
else
  echo "   $SECRETS absent (not in git) — skipping"
  k get secret/tuneloop-secrets -n "$NAMESPACE" >/dev/null 2>&1 || $DRY_RUN \
    || die "no Secret tuneloop-secrets in the cluster, and no $SECRETS to make it from (deploy/k8s/secrets.example.yaml)"
fi
# Before the pods that run as them, so each starts with its IAM role.
apply_part accounts
# With sandboxes in the cluster (deploy/k8s/sandboxes): their namespace and
# policies, and mining's RBAC there, before mining and replay start.
if has_part sandboxes; then apply_part sandboxes; fi
# Postgres only when it isn't there: a new cluster's first deploy. Applying it
# to a running one could change its pod and restart the database under
# everything else, so a change to postgres.yaml is applied by hand.
if ! k get statefulset/postgres -n "$NAMESPACE" >/dev/null 2>&1; then
  apply_part postgres
  run k rollout status statefulset/postgres -n "$NAMESPACE" --timeout=10m
fi

if do_gateway; then
  # Redis first, and waited for. The gateway is configured with REDIS_URL and
  # refuses to start when it cannot reach it, so a gateway rolled out ahead of
  # this one crashloops until Redis happens to come up. Applying is idempotent
  # and costs a second; getting the order wrong costs a failed deploy that looks
  # like a gateway bug.
  # Not restarted: its image is Redis's own, and a restart empties the
  # routing tables it holds.
  apply_part redis
  run k rollout status deployment/redis -n "$NAMESPACE" --timeout=5m
  roll gateway gateway 10m
  # After the gateway, whose init container creates the tables it works from.
  roll sessions sessions 5m
  # `router mine` is retired: the mining service took its work over, and the
  # router image has no `mine` to run. Removed where it still runs; this line
  # can go once every cluster has been deployed past it.
  run k delete deployment/mine -n "$NAMESPACE" --ignore-not-found
fi

MINING_LEFT=""
if do_mining; then
  # After the gateway, whose migrations make the tables mining works from.
  #
  # **Not while it holds claims.** A restart strands each claim it is in the
  # middle of: the claim stays `running` until its lease lapses (up to four
  # hours for a session's prep), holding one of its organization's sandbox slots,
  # and its sandbox runs on to its own timeout. So the running pod is asked
  # first (`busy` exits 3 while anything is held); a busy one keeps its image,
  # and this says how to roll it later. One that can't be asked -- absent,
  # crashlooping, or older than `busy` -- is rolled.
  BUSY_RC=0
  if ! $DRY_RUN && k get deployment/mining -n "$NAMESPACE" >/dev/null 2>&1; then
    BUSY_LINE=$(k exec -n "$NAMESPACE" deployment/mining -- python -m tuneloop_mining busy 2>&1) \
      || BUSY_RC=$?
    case "$BUSY_RC" in
      0) ;;
      3) MINING_LEFT="$BUSY_LINE" ;;
      *) echo "   could not ask mining what it holds (exit $BUSY_RC), so rolling it:"
         printf '%s\n' "$BUSY_LINE" | sed 's/^/     /' ;;
    esac
  fi
  if [ -n "$MINING_LEFT" ]; then
    echo "   mining left on its current image -- $MINING_LEFT"
  else
    roll mining mining 5m
  fi
fi

REPLAY_LEFT=""
if do_replay; then
  # After the gateway: its migrations make the replay tables, and its model
  # listing carries each model's window, which a run sizes its candidate by.
  #
  # Not while it holds anything, as mining: a restart strands each run it is
  # in until its lease lapses (four hours), and what the run spent so far is
  # lost; its sandbox runs on to its own timeout. So it is asked first (`busy
  # --replay` exits 3 while any run, comparison or harness image build is held). A
  # busy one keeps its image, and this says how to roll it later.
  BUSY_RC=0
  if ! $DRY_RUN && k get deployment/replay -n "$NAMESPACE" >/dev/null 2>&1; then
    BUSY_LINE=$(k exec -n "$NAMESPACE" deployment/replay -- python -m tuneloop_mining busy --replay 2>&1) \
      || BUSY_RC=$?
    case "$BUSY_RC" in
      0) ;;
      3) REPLAY_LEFT="$BUSY_LINE" ;;
      *) echo "   could not ask replay what it holds (exit $BUSY_RC), so rolling it:"
         printf '%s\n' "$BUSY_LINE" | sed 's/^/     /' ;;
    esac
  fi
  if [ -n "$REPLAY_LEFT" ]; then
    echo "   replay left on its current image -- $REPLAY_LEFT"
  else
    roll replay replay 5m
  fi
fi

if do_control_plane; then
  # **After the gateway, and the order is load-bearing on a fresh database.**
  # The control plane's migrate init container refuses a database where
  # `organizations` is missing -- the gateway owns that table -- so rolling it
  # first means a crashloop until the gateway's own init container has run.
  # It recovers on its own and says why in its logs, but a deploy that has to
  # recover is a deploy somebody has to interpret.
  roll control-plane control-plane 10m
fi

$DRY_RUN && { say "dry run — stopping here"; exit 0; }

# ----------------------------------------------------------------- verify
# `rollout status` says the pod is running, not that it is correct. These three
# say that.
say "verify"

# A port-forward to a deployment, open once kubectl says it is listening, until
# unforward. Two things the first version got wrong, each of which failed a
# deploy that had succeeded:
#  - It gave the forward 6s. Before it listens, kubectl fetches an EKS token
#    and opens a stream to the pod, which has taken 7-18s.
#  - It ran `k port-forward ... &`. Backgrounding a function forks a subshell
#    around kubectl, so `$!` named the subshell, and killing it left kubectl
#    running on its own, holding the port. Hence kubectl directly here.
# Ready means kubectl itself printed "Forwarding from 127.0.0.1:<port>": a
# curl that merely connects might have reached a stale forward on that port.
FWD=""
forward() {  # deployment local-port remote-port
  kubectl --context "$CTX" port-forward -n "$NAMESPACE" "deployment/$1" "$2:$3" \
    >"$RENDER/forward.log" 2>&1 &
  FWD=$!
  trap unforward EXIT
  for _ in $(seq 120); do
    grep -q "^Forwarding from 127.0.0.1:$2 " "$RENDER/forward.log" && return 0
    kill -0 "$FWD" 2>/dev/null \
      || die "port-forward to $1 exited: $(tr '\n' ' ' <"$RENDER/forward.log")"
    sleep 0.5
  done
  die "port-forward to $1 was not listening after 60s"
}
unforward() { [ -z "$FWD" ] || kill "$FWD" 2>/dev/null; FWD=""; trap - EXIT; }

if do_gateway; then
POD=$(k get pod -n "$NAMESPACE" -l app=gateway \
        -o jsonpath='{.items[0].metadata.name}')

echo "-- migrations the init container applied"
k logs -n "$NAMESPACE" "$POD" -c migrate 2>&1 | tail -5 \
  || die "could not read the migrate init container's logs"

echo
echo "-- health, and the one number that must never be quietly nonzero"
# Not `kubectl exec ... wget`: the runtime image is debian-slim with only
# ca-certificates added, so wget does not exist and the exec fails with
# "executable file not found" -- which this then reported as "the gateway is
# not answering", failing a deploy that had in fact succeeded. A check that
# cries wolf is worse than no check, because the next person rolls back a good
# release on the strength of it.
#
# Reachability is already proven by the time we get here: gateway.yaml has a
# readinessProbe on /healthz, and the kubelet performs that GET itself, so
# `rollout status` returning means /healthz answered 200. What it does not
# surface is the body, and `traces_dropped` is in the body -- a lost trace is
# a lost eval sample, so it is a release-blocking number rather than a metric.
forward gateway 18318 4318
HEALTH=$(curl -s http://127.0.0.1:18318/healthz) || die "gateway is not answering /healthz"
unforward
echo "   $HEALTH"
case "$HEALTH" in
  *'"traces_dropped":0'*) ;;
  *) die "traces are being dropped: $HEALTH" ;;
esac

echo
echo "-- image actually running"
k get deployment/gateway -n "$NAMESPACE" \
  -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'
fi

if do_mining && [ -z "$MINING_LEFT" ]; then
  echo
  # Reaching Postgres with this image's code: `busy` reads every step's table.
  echo "-- mining, asked what it holds"
  MINING_SAYS=$(k exec -n "$NAMESPACE" deployment/mining -- python -m tuneloop_mining busy 2>&1) \
    || [ $? -eq 3 ] || die "the mining service cannot read its tables: $MINING_SAYS"
  echo "   $MINING_SAYS"
fi

if do_replay && [ -z "$REPLAY_LEFT" ]; then
  echo
  # Reaching Postgres with this image's code: `busy --replay` reads the replay tables.
  echo "-- replay, asked what it holds"
  REPLAY_SAYS=$(k exec -n "$NAMESPACE" deployment/replay -- python -m tuneloop_mining busy --replay 2>&1) \
    || [ $? -eq 3 ] || die "the replay worker cannot read its tables: $REPLAY_SAYS"
  echo "   $REPLAY_SAYS"
fi

if do_control_plane; then
  echo
  echo "-- control-plane migrations the init container applied"
  CP_POD=$(k get pod -n "$NAMESPACE" -l app=control-plane \
             -o jsonpath='{.items[0].metadata.name}')
  k logs -n "$NAMESPACE" "$CP_POD" -c migrate 2>&1 | tail -3 \
    || die "could not read the control plane's migrate init container's logs"

  echo
  # `rollout status` says the pod is running. This says the app inside it is
  # answering -- which for this image is also the only check that the SPA
  # bundle made it in, since `app.ts` serves API-only with a log line when
  # `dist/client/index.html` is missing.
  forward control-plane 18400 4400
  curl -sf http://127.0.0.1:18400/api/health >/dev/null \
    || die "the control plane is not answering /api/health"
  CLIENT=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18400/)
  unforward
  echo "   /api/health ok; SPA shell answered $CLIENT"
  [ "$CLIENT" = "200" ] || die "the SPA bundle is missing from the image (GET / answered $CLIENT)"
fi

if [ "$SOURCE" = published ]; then
  say "deployed — release $TAG, with $COMMIT's manifests, to $CLUSTER"
  AGAIN="--version $TAG"
else
  say "deployed — $TAG to $CLUSTER"
  AGAIN="--images $TAG"
fi
if [ -n "$MINING_LEFT" ]; then
  printf '\033[33mmining was busy and is still on its previous image.\033[0m Once it is idle:\n'
  echo "  deploy/deploy.sh $TARGET_ARGS --only mining $AGAIN"
fi
if [ -n "$REPLAY_LEFT" ]; then
  printf '\033[33mreplay was busy and is still on its previous image.\033[0m Once it is idle:\n'
  echo "  deploy/deploy.sh $TARGET_ARGS --only replay $AGAIN"
fi
cat <<'NEXT'
Shadow-mode columns land on traffic served from now on. After a real session
has gone through, score them against what the provider actually did:

  select cache_warmth, count(*),
         count(*) filter (where (cache_read_tokens > 0) = (cache_warmth = 'warm')) as agreed
  from requests where cache_warmth is not null group by 1;

`agreed` should equal `count` on the warm row. Anything in the
predicted-warm-but-read-nothing direction is the expensive kind of error and
worth looking at immediately.
NEXT
