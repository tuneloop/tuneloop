#!/usr/bin/env bash
#
# Build the current commit, push it, and roll it into the cluster.
#
# The commands are the ones in README.md; what this adds is the checks around
# them. Three of the four exist because the failure they catch is *silent* —
# it does not stop the deploy, it ships the wrong thing and reports success:
#
#   - an expired ECR token fails at the push, after the whole build has run
#   - a failed --push leaves an older image in the local store under the same
#     tag, so a `docker push` retry ships stale code under :latest
#   - a migration that does not run leaves the writer inserting against columns
#     that do not exist, and every insert fails one at a time in a log nobody
#     is reading (this is the 004 failure; see PLAN.md §1a)
#
# Usage:
#   deploy/deploy.sh              build, push, roll out, verify
#   deploy/deploy.sh --dry-run    print what it would do and stop
#   deploy/deploy.sh --skip-build roll out the image already in ECR

set -euo pipefail

ECR=762233744949.dkr.ecr.us-east-1.amazonaws.com/tuneloop-router
REGION=us-east-1
NAMESPACE=tuneloop
EXPECTED_CONTEXT=bbhat@tuneloop-router.us-east-1.eksctl.io
AWS_PROFILE=AdministratorAccess-762233744949

DRY_RUN=false
SKIP_BUILD=false
for arg in "$@"; do
  case "$arg" in
    --dry-run)    DRY_RUN=true ;;
    --skip-build) SKIP_BUILD=true ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
run()  { if $DRY_RUN; then printf '   would run: %s\n' "$*"; else "$@"; fi; }
die()  { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

cd "$(dirname "$0")/.."

# ---------------------------------------------------------------- preflight
say "preflight"

# Deploying a dirty tree ships code that is in no commit, so the thing running
# in the cluster cannot be reproduced from git.
[ -z "$(git status --porcelain)" ] || die "working tree is dirty; commit or stash first"

ACTUAL_CONTEXT=$(kubectl config current-context)
[ "$ACTUAL_CONTEXT" = "$EXPECTED_CONTEXT" ] \
  || die "kubectl context is '$ACTUAL_CONTEXT', expected '$EXPECTED_CONTEXT'"

COMMIT=$(git rev-parse --short HEAD)
printf '   commit    %s  %s\n' "$COMMIT" "$(git log -1 --format='%s')"
printf '   context   %s\n' "$ACTUAL_CONTEXT"
printf '   namespace %s\n' "$NAMESPACE"

# Migrations that ship with this image but the cluster has not applied. The
# init container runs them; this is so you know what is about to change.
PENDING=$(ls migrations/*.sql | xargs -n1 basename | sed 's/\.sql$//')
printf '   migrations in this image: %s\n' "$(echo "$PENDING" | tr '\n' ' ')"

if ! $DRY_RUN; then
  say "tests"
  # `cargo test --workspace` prints one summary per target, and the last of
  # them is the doc-tests run, which has no tests -- so a `tail` of the output
  # reports "0 passed" and reads like nothing ran. Total them instead.
  cargo test --workspace --quiet 2>&1 \
    | awk '/^test result:/ { p += $4; f += $6 }
           END { printf "   %d passed, %d failed\n", p, f; exit (f > 0) }'
fi

# ------------------------------------------------------------- build & push
if ! $SKIP_BUILD; then
  # Not one-time setup: the token expires after 12 hours, and an expired one
  # fails at the push rather than at login.
  say "ECR login (expires every 12h)"
  if ! $DRY_RUN; then
    aws ecr get-login-password --region "$REGION" --profile "$AWS_PROFILE" \
      | docker login --username AWS --password-stdin "${ECR%%/*}"
  fi

  # Braces around ${ECR} are not style: in zsh `$ECR:latest` applies the `:l`
  # lowercase modifier and leaves `atest`, silently tagging a repository that
  # does not exist.
  #
  # An array rather than backslash continuations. The continuation form is one
  # wrapped line away from disaster: break it inside the --cache-to value and
  # the tags and --push land on an orphaned line, so docker builds happily,
  # pushes nothing, and the shell reports `command not found` for the remains.
  # An array has no continuations to break.
  CACHE_FROM="type=registry,ref=${ECR}:buildcache"
  CACHE_TO="${CACHE_FROM},mode=max,image-manifest=true,oci-mediatypes=true"
  BUILD_ARGS=(
    --platform linux/amd64
    --cache-from "$CACHE_FROM"
    --cache-to "$CACHE_TO"
    -t "${ECR}:latest"
    -t "${ECR}:${COMMIT}"
    --push .
  )

  say "build and push ${ECR}:latest"
  run docker buildx build "${BUILD_ARGS[@]}"

  # `--push` is inside BUILD_ARGS, so a build that ran without pushing is a
  # broken invocation rather than a normal outcome. Confirm the tag actually
  # landed in the registry instead of trusting that it did.
  if ! $DRY_RUN; then
    aws ecr describe-images --region "$REGION" --profile "$AWS_PROFILE" \
        --repository-name "${ECR#*/}" --image-ids imageTag="$COMMIT" \
        --query 'imageDetails[0].imagePushedAt' --output text \
      || die "no image tagged $COMMIT in ECR: the build did not push"
  fi

  # If this fails, re-run the script — every layer is a cache hit and it goes
  # straight to the push. Do NOT `docker push`: the docker-container builder
  # leaves nothing new in the local store, so that ships an older image.
fi

# ------------------------------------------------------------------ rollout
# Order matters when the ConfigMap and the Secret change together, and the
# restart is required rather than hygiene: secretKeyRef values are injected at
# container start, so a Secret change never reaches a running pod on its own.
say "rollout"
# Redis first, and waited for. The gateway is configured with REDIS_URL and
# refuses to start when it cannot reach it, so a gateway rolled out ahead of
# this one crashloops until Redis happens to come up. Applying is idempotent
# and costs a second; getting the order wrong costs a failed deploy that looks
# like a gateway bug.
run kubectl apply -f deploy/k8s/redis.yaml
run kubectl rollout status deployment/redis -n "$NAMESPACE" --timeout=5m
run kubectl apply -f deploy/k8s/gateway.yaml
if [ -f deploy/k8s/secrets.yaml ]; then
  run kubectl apply -f deploy/k8s/secrets.yaml
else
  echo "   deploy/k8s/secrets.yaml absent (not in git) — skipping"
fi
run kubectl rollout restart deployment/gateway -n "$NAMESPACE"
run kubectl rollout status deployment/gateway -n "$NAMESPACE" --timeout=10m

# The classifier worker runs the same image and is restarted for the same
# reason. Easy to leave out, and leaving it out fails quietly: the tag is
# `:latest`, so a pod that is never restarted keeps serving whatever it pulled
# first while the deploy reports success. Same class of silent staleness as an
# expired ECR token or a build that did not push.
run kubectl rollout restart deployment/classify -n "$NAMESPACE"
run kubectl rollout status deployment/classify -n "$NAMESPACE" --timeout=5m

$DRY_RUN && { say "dry run — stopping here"; exit 0; }

# ----------------------------------------------------------------- verify
# `rollout status` says the pod is running, not that it is correct. These three
# say that.
say "verify"

POD=$(kubectl get pod -n "$NAMESPACE" -l app=gateway \
        -o jsonpath='{.items[0].metadata.name}')

echo "-- migrations the init container applied"
kubectl logs -n "$NAMESPACE" "$POD" -c migrate 2>&1 | tail -5 \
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
kubectl port-forward -n "$NAMESPACE" deployment/gateway 18318:4318 >/dev/null 2>&1 &
PF=$!
trap 'kill $PF 2>/dev/null' EXIT
for _ in $(seq 20); do
  curl -sf http://127.0.0.1:18318/healthz >/dev/null 2>&1 && break
  sleep 0.3
done
HEALTH=$(curl -s http://127.0.0.1:18318/healthz) || die "gateway is not answering /healthz"
kill $PF 2>/dev/null || true
trap - EXIT
echo "   $HEALTH"
case "$HEALTH" in
  *'"traces_dropped":0'*) ;;
  *) die "traces are being dropped: $HEALTH" ;;
esac

echo
echo "-- image actually running"
kubectl get deployment/gateway -n "$NAMESPACE" \
  -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'

say "deployed — $COMMIT"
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
