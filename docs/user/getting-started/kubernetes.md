---
title: Kubernetes
---

# Kubernetes Deployment

For multi-developer production deployments, Tuneloop ships a [Kustomize](https://kustomize.io/) base in `deploy/k8s/` paired with per-cluster overlays (`deploy/clusters/example/`) and an end-to-end AWS EKS guide in `deploy/aws/README.md`.

## What Runs in the Cluster

All workloads deploy into the `tuneloop` namespace:

| Workload | Kind | Purpose |
|---|---|---|
| `gateway` | Deployment | Rust data plane serving `/v1/messages`, `/v1/responses`, and `/v1beta/models`. Its init container runs `router migrate`. |
| `control-plane` | Deployment | Web UI and Fastify API. Its init container runs control-plane migrations after the gateway's. |
| `sessions` | Deployment | Rebuilds session transcripts from captured request/response blobs once sessions go idle. |
| `mining` | Deployment (1 replica) | Classifies turns, mirrors GitHub repositories onto a persistent volume, and prepares session replay snapshots. |
| `replay` | Deployment (N replicas) | Executes session replay study runs, rubric grading, and pairwise Elo judging. |
| `postgres` | StatefulSet | Primary database (20 GiB PVC in the base manifest, or point `DATABASE_URL` at a managed RDS / Cloud SQL instance). |
| `redis` | Deployment | Ephemeral shared routing state (prefix cache warmth and session model pins across gateway replicas). |

## Choosing a Sandbox Backend

Session replays execute untrusted agent commands with **no outbound network access** (model and recorded-environment calls tunnel back over the sandbox execution stream). On Kubernetes, you can run sandboxes in two ways:

1. **Modal (fastest setup)** — Every organization connects its own [Modal](https://modal.com) token in the UI (**Benchmarks → Replay environment**). No special Kubernetes node runtime or snapshot registry is required in your cluster.
2. **In-cluster Kubernetes sandboxes (data stays in your VPC)** — Add the `deploy/k8s/sandboxes` Kustomize component, a **gVisor (`runsc`)** RuntimeClass node pool, a CNI enforcing `NetworkPolicy`, and a private container registry for session snapshots. Repositories and session snapshots never leave your cloud account.

Organizations can even enable both and choose between Modal and Kubernetes in the Control Plane.

## Cluster Prerequisites

Any Kubernetes cluster running Tuneloop needs:

1. **Default `StorageClass`** supporting `ReadWriteOnce` PVCs (used by `postgres` and `mining`'s repository mirrors).
2. **S3-compatible object storage** (`BLOB_S3_BUCKET`) accessible by `gateway`, `sessions`, `mining`, `replay`, and `control-plane` (on AWS EKS, via IRSA ServiceAccount roles).
3. **Ingress controller with TLS** for two hostnames: the gateway (e.g., `gateway.example.com`) and the control plane (e.g., `control.example.com`).
   - *Note:* Set your ingress idle timeout to **at least 10 minutes** so long silent reasoning turns on non-Anthropic streams are not severed mid-turn.
4. **Container registry** from which cluster nodes pull `tuneloop-router`, `tuneloop-control-plane`, and `tuneloop-mining`.
5. **Dedicated `studies` node pool** labeled and tainted `tuneloop.io/pool=studies` (single availability zone so `mining`'s ReadWriteOnce mirror volume reattaches cleanly). Isolates multi-hour replay CPU bursts from live gateway traffic.

## Creating a Cluster Overlay

The manifests in `deploy/k8s/` contain no cluster-specific account IDs, domains, or secrets. Copy `deploy/clusters/example/` to a new overlay directory (either `deploy/clusters/<name>/`, which is gitignored, or a separate private infrastructure repo):

```sh
cp -R deploy/clusters/example deploy/clusters/prod
cp deploy/k8s/secrets.example.yaml deploy/clusters/prod/secrets.yaml
```

Edit three files in your overlay:

1. **`kustomization.yaml`** — Set your container registry, gateway and control-plane Ingress hostnames, TLS certificate annotations, `CONTROL_PLANE_ORIGIN`, `PUBLIC_GATEWAY_URL`, `BLOB_S3_BUCKET`, and IAM/IRSA ServiceAccount annotations. Uncomment the `../../k8s/sandboxes` component if running in-cluster gVisor sandboxes.
2. **`cluster.env`** — Set `CLUSTER`, `AWS_REGION`, and `REGISTRY` for `deploy/deploy.sh`.
3. **`secrets.yaml`** — Generate a 64-hex-character `TUNELOOP_CONFIG_KEY` (`openssl rand -hex 32`) and set `DATABASE_URL` (plus Postgres credentials if using the in-cluster `postgres` StatefulSet).

::: danger Match `TUNELOOP_CONFIG_KEY` everywhere
Both `gateway`, `control-plane`, `mining`, and `replay` read `TUNELOOP_CONFIG_KEY` from the same `tuneloop` Secret. Never rotate it without re-entering stored provider credentials, and never give the gateway and control plane different values (configuration edits will immediately return `503` naming the mismatch).
:::

## Deploying

Preview what `deploy.sh` will render and change before touching the cluster:

```sh
deploy/deploy.sh --overlay deploy/clusters/prod --dry-run
```

Build, push commit-pinned images, and roll out in dependency order (`namespace` → `secrets` → `accounts` → `sandboxes` → `postgres` → `redis` → `gateway` → `sessions` → `mining` → `replay` → `control-plane`):

```sh
deploy/deploy.sh --overlay deploy/clusters/prod
```

Key safety guarantees built into `deploy/deploy.sh`:
- Refuses any rendered manifest that still contains an `example.com` or `SET-` placeholder.
- Tags images strictly by git commit SHA (never a mutable `:latest` tag).
- Never reapplies `postgres` once its StatefulSet exists, avoiding accidental database restarts.
- Waits for active `mining` or `replay` claims to finish before rolling those workers.

## Full AWS EKS Walkthrough

If you are standing up a fresh AWS EKS cluster from scratch — including the S3 blob bucket and IAM policies, `eksctl` cluster creation with the `studies` and optional gVisor `sandboxes` node groups, AWS Load Balancer Controller, ACM certificates, and Route 53 DNS — follow the step-by-step runbook in the repository at [`deploy/aws/README.md`](https://github.com/tuneloop/tuneloop-router/blob/main/deploy/aws/README.md), alongside the in-cluster sandbox guide at [`deploy/k8s/SANDBOXES.md`](https://github.com/tuneloop/tuneloop-router/blob/main/deploy/k8s/SANDBOXES.md).
