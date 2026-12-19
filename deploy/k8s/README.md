# The stack on Kubernetes

What runs, what a cluster must provide for it, and how one cluster's values
are kept apart from another's. Setting a cluster up from nothing on AWS is
[../aws/README.md](../aws/README.md); building and deploying is
[../README.md](../README.md).

## What runs

All in the `tuneloop` namespace:

| | What | Notes |
|---|---|---|
| `gateway` | the data plane: every model call | its init container runs `router migrate` |
| `control-plane` | the web app and its API | its init container runs its own migrations, after the gateway's |
| `sessions` | rebuilds each session's document | |
| `mining` | labels, snapshots and drafts studies' sessions | one replica: its repo mirrors are one volume ([MINING.md](MINING.md)) |
| `replay` | a study's runs, grading and judging | any number of replicas |
| `postgres` | the one database | a StatefulSet with a 20 GiB volume |
| `redis` | the gateway's routing tables, shared by its pods | no persistence |

Sandboxes, where sessions are prepared and replayed, run on **Modal** in each
organization's own workspace, or in the cluster itself when it is set up for
them ([SANDBOXES.md](SANDBOXES.md)).

## What a cluster must provide

- **A default StorageClass** with ReadWriteOnce volumes: Postgres's and the
  mining mirrors' name none.
- **An object store with S3's API**, and credentials for the pods that use it
  (the gateway, sessions, mining, replay and the control plane) without
  keys in the Secret: on EKS, IRSA roles on their ServiceAccounts.
- **An ingress controller** for the gateway's and the control plane's hosts,
  with TLS. The Ingresses here are the AWS Load Balancer Controller's (`alb`
  class and annotations); on another cloud, the cluster's overlay replaces
  those.
- **Nodes that can pull from ghcr.io**, where the published release's three
  images are; or, to deploy builds of your own (`deploy.sh --build`), a
  registry of yours.
- **A node pool for mining and replay**, labelled and tainted
  `tuneloop.io/pool=studies`: a study is hours of CPU, kept off the nodes the
  gateway and Postgres serve from. One zone, as the mirrors' volume attaches
  only in its own.
- For sandboxes in the cluster: a gVisor node pool, NetworkPolicy
  enforcement, and a registry for snapshots ([SANDBOXES.md](SANDBOXES.md)).

## Overlays: one per cluster

The manifests here are a [Kustomize](https://kustomize.io) base
([kustomization.yaml](kustomization.yaml)) that names no cluster: images are
bare names, hosts are `example.com`, and no ServiceAccount names an IAM role.
Start from [`deploy/clusters/example/`](../clusters/example) to create an
overlay for your cluster (either in a separate private deploy repository passed
via `deploy/deploy.sh --overlay <dir>`, or under `deploy/clusters/<name>/`):

- `kustomization.yaml`: the hosts and certificates, the control plane's
  origin, the ServiceAccounts' roles, and, for sandboxes in the cluster, the
  [`sandboxes`](sandboxes) component and its snapshot registry;
- `cluster.env`: what `deploy.sh` needs besides — its cloud name, region,
  optional default AWS profile, and, for `--build`, the registry it pushes to;
- `secrets.yaml`: the cluster's Secret, which git ignores
  ([secrets.example.yaml](secrets.example.yaml)).

`deploy/deploy.sh --overlay <dir>` (or `--cluster <name>`, reading from
`$CLUSTERS_DIR`, default `deploy/clusters`) renders the overlay with each of
our images pinned to what it deploys: the published release
`docker-compose.yml` names (or `--version`'s), or, with `--build`, this commit,
built and pushed to the registry `cluster.env` names. Never a shared `:latest`,
which a deploy to one cluster would change under another. It refuses a render
that still holds a placeholder, and applies it one part at a time. Each object
is labelled `tuneloop.dev/part`, so a part is
`kubectl apply -l tuneloop.dev/part=<part>`:

1. `namespace`, then the cluster's `secrets.yaml`;
2. `accounts`, the ServiceAccounts, before the pods that run as them;
3. `sandboxes`, when the overlay takes the component;
4. `postgres`, only when its StatefulSet doesn't exist: applied to a running
   one, a change could restart the database under everything else;
5. `redis`, `gateway`, `sessions`, `mining`, `replay`, `control-plane`, each
   waited for; mining and replay only while they hold nothing.

To see what a deploy would change before it does:

```bash
deploy/deploy.sh --overlay <dir> --dry-run         # renders deploy/.render/<name>/all.yaml, pinned to the release
kubectl diff -f deploy/.render/<name>/all.yaml --context <its context>
```

Left out of the base: [classify-job.yaml](classify-job.yaml), a one-off Job
template run with `kubectl create` (substituting the gateway's running image);
and [studies-nodegroup.yaml](studies-nodegroup.yaml), an eksctl template for the
studies node pool.
