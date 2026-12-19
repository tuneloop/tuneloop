# The mining service

What the mining service (`mining/`, [`mining.yaml`](mining.yaml); design in
`docs/internal/studies.md`) needs once, before `deploy/deploy.sh` can
roll it. Every deploy after that rolls it after the gateway: the release's
image, whose `router` is the release's, or with `--build`, an image built on
the router image of the same commit.

Sandboxes run on **Modal**, in each organization's own workspace, unless the
deployment sets up its own: for Kubernetes sandboxes, add
[SANDBOXES.md](SANDBOXES.md) to what is here.

## 1. The image's repository, for `--build`

Only to deploy builds of your own; the published release's image is on
ghcr.io.

```bash
aws ecr create-repository --repository-name tuneloop-mining --region <region>
```

`deploy.sh --build` pushes and deploys `:<commit>`, never `:latest`: each
cluster runs the commit last deployed to it ([README.md](README.md),
"Overlays").

## 2. The service account

The mining service reads session documents from the blob store and writes
each session's prep to it, so its ServiceAccount, `tuneloop/mining`, needs the same
S3 access as the gateway's: Get, Put, Head and List on the blobs bucket.
With eksctl and IRSA, attach the gateway's policy:

```bash
eksctl create iamserviceaccount --cluster <cluster> --region <region> \
  --namespace tuneloop --name mining --role-name tuneloop-mining \
  --attach-policy-arn arn:aws:iam::<account>:policy/<the gateway's S3 policy> \
  --approve
```

This creates the ServiceAccount with its role annotation, which the
cluster's overlay states too (`deploy/clusters/<name>`): the manifests make
the `mining` ServiceAccount (`mining.yaml`), and an apply without the
annotation would leave a new cluster's without its role. On a new cluster,
`--role-only` makes just the role (deploy/aws/cluster.yaml does). For Modal,
leave out the [`sandboxes`](sandboxes) component: it is the Kubernetes
provider's (a namespace, a RuntimeClass, NetworkPolicies and RBAC).

The pod reads `DATABASE_URL`, `TUNELOOP_CONFIG_KEY` and `BLOB_S3_BUCKET` from
`tuneloop-secrets`, as the gateway does.

## 3. The base image

Sandboxes start from ours, `ghcr.io/tuneloop/sandbox:<n>`, which is public:
nothing to set up. A deployment that mirrors it, or starts from another,
names it in `SANDBOX_BASE_IMAGE` on both the mining Deployment and the control
plane (which shows it on the Benchmarks tab). It must be public too, since an
organization keeps a registry secret only for an image of its own.

A tag is never pushed twice: the image reference is part of every session
snapshot's key, so new contents get the next number, and every session is
snapshotted again from it.

## 4. A GitHub App, per organization

Snapshots check repos out from mirrors the service keeps, cloned with the
organization's GitHub App. An owner or admin registers it in the control
plane's Settings for their GitHub organization, then installs it on the repos
to replay.

## 5. The sandbox setup, per organization

On the Benchmarks tab, in its "Replay sandboxes" card, an owner or admin
chooses:

- **Where sandboxes run.** Modal, with a token from their own Modal workspace
  (Settings → API Tokens). The token's secret is sealed under the organization
  and never shown again.
- **The base image.** Ours, or one of their own. On Modal, an image of their
  own in a private registry is pulled with a **registry secret**: the name of
  a Secret in that same Modal workspace. Its keys say which registry it is
  for. For ECR, a pull-only IAM user is enough:

  ```json
  {
    "Version": "2012-10-17",
    "Statement": [
      {"Effect": "Allow", "Action": "ecr:GetAuthorizationToken", "Resource": "*"},
      {"Effect": "Allow",
       "Action": ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"],
       "Resource": "arn:aws:ecr:<region>:<account>:repository/<their repository>"}
    ]
  }
  ```

  with its access key going straight into Modal, never onto a screen (zsh):

  ```zsh
  aws iam create-access-key --user-name <the user> \
    --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text | read AKID SAK
  modal secret create <name> AWS_ACCESS_KEY_ID=$AKID AWS_SECRET_ACCESS_KEY=$SAK AWS_REGION=<region>
  unset AKID SAK
  ```

  `AWS_ROLE_ARN` with `AWS_REGION` (Modal's OIDC) works in place of the keys;
  `SERVICE_ACCOUNT_JSON` is Google Artifact Registry's, and
  `REGISTRY_USERNAME` with `REGISTRY_PASSWORD` any other registry's.
- **How many sandboxes at once**, across all its studies.
- **The mining model**, one its published configuration serves on a
  credential of its own. Saving mints a "Mining" key for the admin who saved,
  and mining's calls show on Usage under it.

About a minute after a save, the mining service checks the setup: the token
answers, the registry secret exists, and the model answers on the Mining key.
The tab shows the result.

## 6. The studies node group

Mining and the replay workers run on a tainted node group of their own,
[`studies-nodegroup.yaml`](studies-nodegroup.yaml). Pin it to the same
availability zone as the mirrors EBS volume. Create it before the first deploy
that asks for it, or both Deployments' pods stay Pending:

```bash
AWS_PROFILE=<profile> eksctl create nodegroup -f deploy/k8s/studies-nodegroup.yaml
```

On the first deploy after this, mining moves off its old node. `Recreate`
stops the old pod first, so the volume detaches before the new pod attaches
it.

## Deploys

`deploy.sh` restarts the mining service only when it is idle. A restart
strands each claim in progress until its lease lapses (up to four hours for a
session's prep), so the script first asks the running pod
(`python -m tuneloop_mining busy`). A busy one keeps its previous image, and
the script ends by saying so. Roll it once it's idle:

```bash
deploy/deploy.sh --cluster <name> --only mining --version <the release>  # or --images <commit>
```

The script's last lines print this command with the same release or commit
filled in. With `--build`, `--only mining` rebuilds the mining image on the
router image the cluster's gateway runs, for a change to `mining/` only.

## Replay

The replay worker ([`replay.yaml`](replay.yaml); design in `docs/internal/studies.md`)
runs a study's session runs: a kept session replayed under each config in its
own harness (Claude Code, Codex, opencode, pi or Antigravity), graded, then
judged against the other configs on the same sessions and rated. It is the
mining image in a Deployment of its own, with the same ServiceAccount, so it
needs nothing beyond sections 1, 2 and 5:

- **Sandboxes on Modal, Kubernetes or Docker.** A run's sandbox has no
  network: the harness's calls come back over the provider's exec stream to
  the worker, which sends them to the gateway on the organization's Mining
  key. On Kubernetes that stream is the exec websocket, through the API
  server.
- **The worker reaches the gateway's Service and Modal's API.** Nothing has to
  reach the sandbox, and the sandbox reaches nothing.
- **The models**, picked per study from those the organization's published
  configuration serves. The grader, simulated user and environment agent
  default to the mining model, and the judges to the Benchmarks tab's judge
  panel (the mining model when none is chosen). All are asked on the Mining
  key and show on Usage under it, marked `x-tuneloop-synthetic: replay` so
  they are never mined.
- **The sandbox cap** on the Benchmarks tab counts mining's sandboxes and
  replay's together: session preps and references, harness images being
  made, runs and judgments.

The harnesses are one image per organization and harness bundle
(`replay/harness.Dockerfile`, docs/internal/sandbox-images.md), made when one of the
organization's studies starts, on a thread of the replay worker's own, and
mounted read-only into every run's sandbox. Docker pulls the published one
and builds it only when the pull fails; Modal builds it in the
organization's workspace. On Kubernetes, which builds no images, the
published one is copied into the snapshot repository and mounted as an image
volume.

`deploy.sh` rolls the worker after the gateway, whose migrations make its
tables and whose model listing carries each model's window, and only while it
holds nothing: it asks `python -m tuneloop_mining busy --replay`, as it asks
mining. A busy one keeps its image (a run goes for hours, and a restart loses
what it spent); roll it once it's idle:

```bash
deploy/deploy.sh --cluster <name> --only replay --version <the release>  # or --images <commit>
```

## The first studies

Studies start from rebuilt sessions. A release that bumps the session parser
(`PARSE_VERSION`) rebuilds every session once, oldest first, so a study of
recent sessions waits for the whole backlog. The sessions worker is
I/O-bound and safe to run several of; scale it up for the backlog, and back
to one after (`deploy.sh` resets it too):

```bash
kubectl -n tuneloop scale deployment/sessions --replicas=3
```
