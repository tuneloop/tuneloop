# Generalizing: what assumes our data or our environment

We mean to open-source this repository. Someone outside the team should be able
to clone it, run it on their own machine or cluster, point their own agents and
providers at it, and read the code. This lists what stands in the way:

- **Our data:** constants, lists, regexes and heuristics set from our own
  traffic, sessions, repos, Jira and PRs, which may not hold for someone else's.
- **Our environment:** names, hosts, accounts and defaults specific to how we
  deploy and test.

It replaces the earlier `generalizing.md`, which covered only task mining and
was deleted after task mining was removed (read it with
`git show 7faf4b1^:docs/generalizing.md`). Its rows that still hold are carried
over here; the last section lists the ones that don't.

Status as of 2026-12-11, at `7176cef`. Every row was found by reading the code;
nothing was run. *(inferred)* marks a consequence that wasn't traced to the end.
Rows name a file and a symbol rather than a line, so they survive edits. This is
a living doc: when a row is fixed, delete it in the same PR.

**Kind:** `data` (set from our data) or `env` (specific to our environment).

**Impact:**

- **blocks**: another organization can't use the feature, or run or deploy the
  stack, without changing code.
- **quality**: it runs, but worse on someone else's traffic, sessions or repos.
- **tuning**: a number set on our data; re-check it on new data.
- **bug**: wrong for everyone, ours included.
- **cosmetic**: an internal name or reference; no behaviour depends on it.

## Summary

### Before the repository is public

None of these is a generalization, but each one leaks something of ours or
stops a stranger at the first step.

1. **A gateway key is committed.** `.claude.env.local` has been tracked since
   `00e0f68` and holds an `x-tuneloop-key` for a local gateway. `.gitignore`
   covers `.claude.env` but not `.claude.env.local`. Revoke the key, delete the
   file, ignore `.claude.env*` except the examples, and decide whether to
   rewrite history.
2. **No license.** There is no LICENSE, CONTRIBUTING or SECURITY file.
   `Cargo.toml` says `license = "UNLICENSED"`, `mining/pyproject.toml` names no
   license, and `control-plane/package.json` is `private`.
3. **The quick start pulls private images.** `docker-compose.yml` pulls
   `ghcr.io/tuneloop/{router,control-plane,mining}`, and the README says to sign
   in to ghcr first. A package's visibility is set apart from the repository's
   *(inferred)*. Building from source (`docker-compose.build.yml`) needs no
   registry.
4. **Our deployment is in the tree.** `deploy/clusters/` holds only our two
   overlays (account, ECR, hosts, certificate and role ARNs), and no example.
   `deploy/README.md` and `deploy/aws/README.md` give our account id, SSO
   profile and bucket as the commands to run. `deploy/aws/cluster.yaml` attaches
   our account's policy ARN, `deploy/k8s/studies-nodegroup.yaml` targets our
   first cluster, and `deploy/k8s/classify-job.yaml` names our ECR image.
5. **Our team's onboarding is the connection guide.** `deploy/CONNECT.md` opens
   by telling the reader to ask a named team member for a key, names our gateway
   host 13 times, and lists our organization's models and billing.
   `.claude.env.example` points at our gateway too.
6. **Our people and resources in code.**
   - A team member's email is the example in `crates/core/src/classify.rs`
     `mentions_in`'s doc comment.
   - A developer's home path and name are in `crates/core/src/session/git.rs`'s
     tests and in `mining/tests/fixtures/harness/pi-*.jsonl`.
   - Our Azure resource name is in `control-plane/packages/config/src/snapshots.ts`,
     `crates/core/data/compiled-snapshots.json` and `crates/core/src/compile.rs`'s tests.
   - A person's key name is in `docs/synthetic-traffic.md`.
   - The control plane's footer links our site and mails feedback to our
     founders' address, from every deployment (`web/src/App.tsx`).
7. **References an outsider can't follow.**
   - About 280 Jira `AL-###` refs in non-test code (most in `mining/` and the
     studies code), and 220 in `docs/`.
   - PR numbers, which point nowhere if the public repository starts from fresh
     history.
   - The private codebase that much of the analysis and import code was ported
     from: `~/projects/tuneloop-enterprise` and `newCo-X` in docs, and the
     `enterprise/` folders in `control-plane/packages/analysis` and `import`.
     `control-plane/scripts/import-drift.ts` diffs against that checkout, and
     `scripts/classifier-replay.py` sources its `.env`.

### What blocks another organization

- **GitHub and Jira Cloud only.** Live repo mirroring, branch recovery, PR
  attribution, blame and the PR metrics go through one GitHub App per
  organization, on github.com. Tickets come from Jira Cloud, and defect tracing
  needs both. GitLab, Bitbucket, Azure DevOps, GitHub Enterprise Server, Jira
  Data Center and Linear have no path. Repos on other hosts come in only as
  local-import bundles, which never sync and carry no PRs.
- **Five harnesses.** These are Claude Code, Codex, opencode, pi and
  Antigravity. Session identity is read from their headers, the working
  directory from their system prompts, and a study replays only their sessions.
  Any other client is anonymous: `tuneloop-auto` routes it by header rules or
  the default, with no classifier, pin or EV. It also can't be studied.
- **No inbound Chat Completions.** The gateway serves Messages, Responses and
  Gemini. A client that speaks only Chat Completions can't use it.
- **Bedrock and Azure as we used them.**
  - A typed provider enables only models in the catalog.
  - Bedrock takes static keys only: no IRSA or instance role.
  - It takes catalog profile ids only: no application inference profile ARNs.
  - A `us.` profile is refused outside `us-`, `eu-` and `ap-` regions, and the
    China and FIPS hosts are unknown.
  - Azure endpoints must be commercial ones.
- **Public CAs and no proxy.** Outbound TLS trusts only the bundled web-PKI
  roots, and nothing reads `HTTPS_PROXY`.
- **AWS to deploy.** `deploy.sh` is EKS and ECR, the Ingresses are ALB, the blob
  store is S3 (or a local folder), and ambient registry auth is ECR's.
- **Kubernetes sandboxes can't build images.** So there's no recipe agent and no
  per-repo image there, and the harness image can only be pulled from our ghcr.
- **Private package registries.** Nothing hands a snapshot install or a recipe
  build a registry token *(inferred)*.
- **Non-Latin names.** Signal values must be printable ASCII, so task types
  can't be named in a non-Latin script.
- **A bug is an issue of type `Bug`.** The defect sweep's JQL is
  `issuetype = Bug`, so a site with another type gets no defect rate.

### Bugs found on the way

1. **A declared repo hides better git evidence.**
   - `crates/core/src/session/git.rs` `start_of` returns the `x-tuneloop-*`
     header's start first, even when only the repo is declared. That's what
     `deploy/CONNECT.md` tells Claude Code users to send.
   - So Claude Code's branch, commit and dirty files, and Codex's workspace
     header, are dropped.
   - Mining can't resolve the declared name either: `mirror.repo_of_remote`
     takes only URLs and `host:path`.
2. **pi is recognised by the wrong label.**
   - `crates/core/src/session/assemble.rs` `Vocabulary::of` and mining's
     `rules.FRESH_SHELL` key on `Anthropic`, the Anthropic JS SDK's default
     user agent.
   - pi 1.1 sends `pi (darwin …)` (the fixture in `lineage.rs`), which
     `record.rs` `harness_from_user_agent` labels `pi`.
   - So every tool in a captured pi session reads as `other`, and pi replays
     with a persistent shell. Any other client on the SDK's default user agent
     is read with pi's tool names.
3. **The Codex title check scans the whole history.** `turn.rs`
   `responses_requests_a_title` tests every input item, not the last. Once a
   developer's own "Generate a … title" message is in the history, every later
   Responses turn reads as a title side call, and the rebuild skips it
   *(inferred)*.
4. **Patch and notebook writes have no path.** Mining's `session.path_of` reads
   neither `target.paths` nor `notebook_path`. opencode's `apply_patch`
   (`patchText`) gets no path in the gateway or the import. So the grader's
   outside-writes list and the viewer's Files tab miss these writes.
5. **No empty-repo base.** `plan.py` always writes `"empty": False`, so a
   session that created its repo can't be replayed.
6. **The worker's home stands in for the developer's.** `outside.Files.scripts`
   expands `cd ~/x` with the worker's `HOME`. The two `home_of` functions
   (`start.py`, `replay/cell.py`) also disagree on `/root`.
7. **The decision list isn't redacted.** `study/decisions.py` `extract` gets the
   raw session document from `worker.py` and sends its conversation to the
   mining model without `rules.redact`. Every other mining model call is
   redacted.
8. **`PRICE_TABLE_VERSION` has never been bumped.** It is still `2026-08-05.1`
   though `crates/core/data/models.json` has changed 24 times since, so a stored
   cost can't say which rates priced it.
9. **The defect code is inconsistent.**
   - The sweep and the trace disagree on what a bug is: the sweep asks for
     `issuetype = Bug`, and the trace accepts `/bug|defect/i`.
   - Ticket keys match case-insensitively when looking for a fix
     (`defects.ts`), and case-sensitively when linking a PR (`ticket-keys.ts`).
10. **The footer's "Control plane docs" link** (`/docs/control-plane.md`) gets
    the app's own page, since the server serves no docs.
11. **The deploy docs are wrong in three places.**
    - `deploy/README.md` says `ANTHROPIC_API_KEY` in the Secret switches
      subscription fallback, but no manifest reads it.
    - `deploy/aws/README.md` says to replace `SET-FROM-STEP-4` in an overlay
      that already holds our certificate ARN.
    - `BLOB_S3_BUCKET` is marked optional everywhere, but on Kubernetes the
      sessions worker can't rebuild without it, and mining silently falls back
      to a pod-local folder.

## Running it locally (Compose)

| What | Where | Kind | Impact | General version |
|---|---|---|---|---|
| The compose file suggests `http://host.docker.internal:<port>` for a custom provider, but no service sets `extra_hosts`. On Linux Docker Engine that name doesn't resolve *(inferred)*. | `docker-compose.yml` | env | quality | `extra_hosts: ["host.docker.internal:host-gateway"]` on gateway, mining and replay |
| The memory and disk guidance is for macOS Docker Desktop only (`footprint`, `vm_stat`, `Docker.raw`). | `README.md` "Memory and disk" | env | quality | Linux equivalents (`docker stats`, `df /var/lib/docker`) |
| Sizes and timings come from our machines: the first build's 14 minutes, the ~2 GB pull, the 1.2 GB stack, 2.5 GB and 5 GB per Rust sandbox. The Docker default of one sandbox at a time was set for an 8 GB Mac. | `README.md`; `docker-compose.yml`; `control-plane/packages/store/src/sandbox.ts` `DEFAULT_MAX_SANDBOXES` | data | tuning | Say where each was measured |
| The Docker sandbox provider needs Docker 28 or later (image mounts) and the buildx CLI. Its one-save-at-a-time lock was tuned on Docker Desktop's containerd store. | `mining/src/tuneloop_mining/sandbox/docker.py` | env | quality | State the requirement in the README |

## Deploying (Kubernetes and AWS)

| What | Where | Kind | Impact | General version |
|---|---|---|---|---|
| There's no example overlay: `deploy.sh` needs one in `deploy/clusters/`, and both there are ours. | `deploy/clusters/*` | env | blocks | `deploy/clusters/example/` with `SET-…` values, which `deploy.sh` already refuses |
| `deploy.sh` works only with EKS and ECR: `aws eks describe-cluster`, `aws ecr get-login-password`, `aws ecr describe-images`. Even `--dry-run` calls AWS. | `deploy/deploy.sh` | env | blocks off AWS | The kube context in `cluster.env`; `docker buildx imagetools inspect`; a render-only dry run |
| `deploy.sh` always builds, for `linux/amd64` only, and pushes to the overlay's registry. It can't deploy the published images. | `deploy/deploy.sh` | env | quality | Let an overlay name a published version and skip the build; multi-arch, as CI already builds |
| The eksctl and Helm files are applied as they are, and they name our cluster, `us-east-1`, two zones and our policy ARN. | `deploy/aws/cluster.yaml`, `sandboxes-nodegroup.yaml`, `autoscaler*.yaml` | env | blocks as written | Templates, or placeholders eksctl refuses |
| The base Ingresses are AWS Load Balancer Controller ones (class, annotations, the namespace's readiness-gate label). | `deploy/k8s/gateway.yaml`, `control-plane.yaml`, `namespace.yaml` | env | quality off AWS | An `aws` component, as `sandboxes` is |
| The blob store is S3 or a local folder, in the gateway and in mining, with no GCS or Azure backend. The deploy docs cover S3 through IRSA only. | `crates/core/src/blob.rs`; `mining/src/tuneloop_mining/blobs.py`; `deploy/k8s/README.md` | env | blocks other clouds' storage | An S3-compatible endpoint documented (MinIO *(inferred)*); a backend per cloud |
| The sandbox egress policy excludes eksctl's default CIDRs. They're commented as placeholders, but they're real values, so `deploy.sh`'s `SET-` guard can't catch a VPC that differs, and sandboxes there could reach it. | `deploy/k8s/sandboxes/sandboxes.yaml` | env | quality (security) | `SET-VPC-CIDR` values, patched per overlay |
| On Kubernetes, "no network" is a pod label the namespace's NetworkPolicies select. A cluster that doesn't enforce NetworkPolicy gives every sandbox the network *(inferred)*. | `mining/src/tuneloop_mining/sandbox/kubernetes.py` `NETWORK_LABEL` | env | quality (security) | Check enforcement in the provider's `check()` |
| The sandbox guide covers EKS, AL2023 and ECR only. `REGISTRY_USERNAME`/`REGISTRY_PASSWORD`, which the code takes, go unmentioned. | `deploy/k8s/SANDBOXES.md` | env | quality | A generic section: any `runsc` RuntimeClass, any registry |
| Both Ingresses are `internet-facing`, and anyone who reaches the control plane can sign up. | `deploy/k8s/gateway.yaml`, `control-plane.yaml`; `TBD.md` | env | quality (security) | Internal by default, or signup closed after the first admin |
| Our clusters' history is written as steps: moving an old Secret, deleting old Deployments, a certificate id, our DNS registrar. | `deploy/README.md`; `deploy/deploy.sh` | env | cosmetic | A changelog |

## CI and images

| What | Where | Kind | Impact | General version |
|---|---|---|---|---|
| The image plan hard-codes the registry owner and source repo. A fork's Images workflow plans `ghcr.io/tuneloop/*`, and its push is denied *(inferred)*. | `scripts/images.py` `OWNER`, `SOURCE`; `.github/workflows/image.yml`, `images.yml` | env | blocks a fork publishing | `GITHUB_REPOSITORY_OWNER` |
| Four places name our registry: compose's `x-images`, `DEFAULT_BASE_IMAGE` in mining and in the control plane, and the harness image's `REPOSITORY`. `SANDBOX_BASE_IMAGE` overrides the base, and nothing overrides the harness image. | `docker-compose.yml`; `mining/src/tuneloop_mining/worker.py`; `control-plane/packages/store/src/sandbox.ts`; `mining/src/tuneloop_mining/replay/harness_image.py` | env | quality; blocks a fork that changes harness pins on Kubernetes | One registry setting |
| `images.yml` still publishes from a branch merged on 2026-11-20, and its comments carry one-off setup for the package owners. | `.github/workflows/images.yml` | env | cosmetic | Drop both |

## Gateway: harnesses on the wire

Paths are under `crates/`.

| What | Where | Kind | Impact | General version |
|---|---|---|---|---|
| Session identity comes from five harnesses' own headers, plus a short generic list. A client that sends none of them is anonymous: no classifier, pin or EV. pi is anonymous on Messages unless `sendSessionAffinityHeaders` is set. | `core/src/lineage.rs` `Lineage::read`, `GENERIC_SESSION`; `gateway/src/app.rs` `Basis::Anonymous` | data | blocks signal routing for other clients | A declared `x-tuneloop-session`/`-agent` any client can set |
| Turn kinds come from verbatim strings of the versions we captured: openings for the security monitor, away notification, summariser, suggestion mode, activity summary and title generator; the synthetic-text regex; Antigravity's prompt; Claude Code's tool search. Another harness's housekeeping calls read as developer asks, and are classified and routed. A release that rewords one does the same. Both have happened: Claude Code's activity-summary opening stopped matching at 2.1.281, and its compaction call was never recognised. | `core/src/turn.rs` opening constants, `is_synthetic`, `MID_TURN_*`, `harness_prompt`, `read_gemini`; `core/src/gemini.rs` `is_antigravity_body`; `core/src/translate.rs` `CLAUDE_CODE_TOOL_SEARCH` | data | quality | An adapter per harness holding its strings and the versions they were seen in; an alert when a harness's `harness_prompt_kind` drops to zero |
| A caller's own credential is recognised only as Claude Code's (user agent `claude-cli`, or the OAuth beta). Any other is forwarded only to `openai-subscription`. Those are the only two subscription types. | `gateway/src/auth.rs` `ClientCredential::of`; `gateway/src/app.rs` `subscription_refusal` | data | blocks other vendors' subscriptions | The provider type declares which credential shape it accepts |
| Inbound wires are Messages, Responses and Gemini. A Chat Completions request is relayed but never read as a turn. | `gateway/src/app.rs` `router_inner`; `core/src/turn.rs` `read_of`; `core/src/cache.rs` `anchoring` | data | blocks Chat-only clients | An inbound Chat Completions adapter |
| Text is assumed to be ASCII or Latin. Signal and header-signal values must be printable ASCII. The bytes/4 token floor and "four characters a token" undercount CJK *(inferred)*. The not-enough-data line is English even inside an organization's own template. | `core/src/signal.rs` `is_value`, `read_headers`; `core/src/capability.rs` `tokens_from_bytes`; `core/src/classify.rs` `NOT_ENOUGH_DATA_LINE` | data | blocks non-Latin signal values; quality | Unicode values; the provider's token count; the line as part of the template |
| Repo names are GitHub-shaped: a remote must have exactly two path segments, so GitLab subgroups and Azure DevOps remotes give none. The classifier takes the last `/` segment of Codex's workspace path, so a Windows path stays whole. | `core/src/github.rs` `repo_of_remote`; `core/src/classify.rs` `repo_of` | data | quality | Host-aware parsing that keeps the namespace; a platform-aware basename |
| Header redaction is a fixed list. A credential in any other header, such as `x-litellm-api-key` or `Ocp-Apim-Subscription-Key`, is stored in the captured headers in plaintext. | `core/src/record.rs` `SENSITIVE_HEADERS` | data | quality (security) | Also redact every provider's `auth_header` |

## Gateway: providers, catalog and prices

| What | Where | Kind | Impact | General version |
|---|---|---|---|---|
| A typed provider enables only catalog models, and `custom` providers are HTTP-only, with no region or signing. A Bedrock model missing from the catalog can't be reached without a code change, and a new vendor release waits for a catalog update. | `core/src/compile.rs` `UnknownModel`, `CUSTOM_FIELDS`; `core/data/providers.json` | data | blocks (Bedrock); quality elsewhere | Let a typed provider enable an unlisted model that declares nothing |
| Bedrock takes a sealed API key or access key only, never the AWS default chain (only the S3 blob store uses that). Only Azure may override `upstream_id`, so application inference profile and provisioned-throughput ARNs are refused, and couldn't be priced anyway. | `core/src/compile.rs` `UpstreamIdNotApplicable`; `core/src/config.rs` `Credential`; `core/src/pricing.rs` `bedrock_model_name` | env | blocks teams that forbid long-lived keys or use profiles | A default-chain credential; `upstream_id` with an explicit price key |
| Geographies and partitions are hard-coded. The catalog writes US cross-region profiles. `inference_profile_geography` knows only `us-gov-`, `us-`, `eu-` and `ap-`. The host is always `bedrock-runtime.<region>.amazonaws.com`, with no China or FIPS host. Azure must be one of three commercial suffixes. | `core/src/bedrock.rs` `inference_profile_geography`; `core/src/compile.rs` `in_geography`; `providers.json` `azure-foundry` | env | blocks those regions and clouds | A region-to-geography table; per-partition hosts |
| Bedrock's forwarded betas and stripped fields were grown from Claude Code's failures on our account. | `core/src/bedrock.rs` `SUPPORTED_BETAS`, `UNSUPPORTED_FIELDS` | data | quality | Extend from AWS's documented betas and other harnesses' captures |
| Capability flags were measured on our accounts, and some never were. For example, a model that answers our account with a 403 is declared like its siblings, hosted search on Azure was declined untested, and one model was measured only from us-east-1. | `core/src/catalog.rs` tests that pin `providers.json` | data | quality | Mark unmeasured flags; a probe command for the deployer's account |
| Every Responses and Gemini request is taken to leave its prefix cached for 24 hours (OpenAI's retention), whatever host serves it, and a pin lives as long. | `core/src/cache.rs` `anchoring`, `IMPLICIT_TTL_MS`; `core/src/pin.rs` `pin_ttl_ms` | data | quality | Retention per host or model in the catalog |
| Prices are US list prices, fixed per type: a typed provider takes no `rates`. Some Bedrock models are priced at the `global.` or US rate. | `core/data/models.json` `_comment`; `core/src/compile.rs` `parse_rates` | env | quality | A rate override or discount per provider |
| Outbound TLS trusts the bundled web-PKI roots only, and nothing reads `HTTPS_PROXY` or `NO_PROXY`. A provider behind an internal CA fails the handshake. | `gateway/src/client.rs` `pool`; `cli/src/http.rs` | env | blocks those networks | Native roots plus an extra-CA setting; the proxy variables |
| Keepalive pings go only on Anthropic streams. A folded translated request, and Responses, Chat and Gemini streams, get none, so an ingress idle timeout under ten minutes cuts a silent reasoning stream. | `gateway/src/app.rs`; `gateway/src/keepalive.rs` `PING_INTERVAL` | env | quality | Pings on every streamed wire; the idle requirement in the deploy docs |
| Output limits are fixed: a Responses request reaching a Messages upstream gets `max_tokens` 32,000, and `/v1beta/models` lists every model with `outputTokenLimit` 65,535 and thinking on. | `core/src/translate.rs` `DEFAULT_MAX_TOKENS`; `gateway/src/app.rs` `gemini_model_entry` | data | tuning | Both from the catalog |

## Routing and the classifier

| What | Where | Kind | Impact | General version |
|---|---|---|---|---|
| The routing template every new organization starts from has Anthropic-only tiers and a rule that matches Claude Code's `harness_prompt`. Its EV seeds are our cluster's numbers (see the thresholds). | `control-plane/packages/store/migrations/005_routing.sql`, `014_tierless_routing.sql`; `crates/core/src/routing.rs` | data | tuning | Seed from the organization's own traffic after a warm-up |
| The seeded signals (task types with their descriptions, complexity levels) were written for our sessions. They are editable per organization. | `control-plane/packages/store/migrations/011_signal_definitions.sql`; `control-plane/packages/store/src/config-signals.ts` `seedDefaultSignals` | data | tuning | Re-check agreement on the organization's turns |
| The Usage page's savings are priced against our default-model history: Opus 5 until 2026-09-24, then Opus 5.5, at literal prices. The code says it's hard-coded "to one organization's shape". | `control-plane/packages/store/src/usage.ts` `DEFAULT_MODELS`; `web/src/pages/Usage.tsx` | data | quality: a wrong saving for anyone else | The gateway records each request's default model; price it from the catalog |
| A stated recovery is read only from Anthropic's rate-limit headers, so other providers' reset headers are ignored. | `crates/core/src/health.rs` `worth_avoiding`, `cooldown_ms` | data | quality | Other providers' reset headers too |

## Sessions: rebuild and import

Rows here cover the gateway's rebuild, the local importer and mining's session
parsing. `session/` and `turn.rs` are under `crates/core/src/`; `import/`,
`import-client/` and `store/` under `control-plane/packages/`; `routes/` under
`control-plane/apps/server/src/`; and `.py` files under
`mining/src/tuneloop_mining/`.

| What | Where | Kind | Impact | General version |
|---|---|---|---|---|
| The working directory comes only from known prompt labels: Claude Code's, opencode's, pi's, Antigravity's and Codex's `<environment_context>`. No header declares one. Mining refuses a session without one ("names no working directory"), even when it declares repo and commit. That includes Claude Code run with a replaced system prompt. | `session/git.rs` `working_directory`, `codex_environment_cwd`; `start.py` `resolve` | data | blocks other harnesses | An `x-tuneloop-cwd` header, or the SessionStart hook's cwd |
| The machinery regex exists in four hand copies that differ. Mining's lacks `<environment_context>` and Antigravity's `<SYSTEM_MESSAGE>`; the rebuild's first-prompt copy lacks three tags. | `turn.rs` `is_synthetic`; `session/assemble.rs` `is_machinery`; `store/src/session-doc.ts` `SYNTHETIC_USER_RE`; `replay/history.py` `_SYNTHETIC` | data | quality | One list, or adapters flag machinery as they build the document |
| The text history keys on Claude Code's tags. Its `isMeta` checks never fire, because the import's `event()` drops the flag. | `replay/history.py`; `import/src/event.ts` `event` | data | quality | A machinery flag every adapter sets and the document keeps |
| Tool vocabularies are pinned to the versions we ran. Codex's older `shell` tool and `local_shell_call` items are dropped. The import's opencode adapter maps only `task`, though the gateway also maps `subagent`. New Claude Code tools read as `other`. | `session/codex.rs` `map_action`; `session/opencode.rs`; `session/claude_code.rs`; `import/src/enterprise/adapters/*/actions.ts` | data | quality | One table shared by gateway and import; count unknown tool names per harness version |
| On the Responses wire, a user message that is wholly one `<tag>…</tag>` is read as injected context, so a pasted `<template>` opens no turn *(inferred)*. | `session/responses.rs` `injected`; `import/src/codex.ts` | data | quality | Codex's own tag list |
| Read results are parsed only in Claude Code's, opencode's and Antigravity's formats. pi's yield no lines in mining, though replay has a reader for them. | `session.py` `numbered_lines`; `replay/file_reads.py` `_pi_lines` | data | quality | One reader per harness, shared |
| User decisions come only from Claude Code's `AskUserQuestion` and `ExitPlanMode`, and its English refusal text. Codex's `request_user_input` never becomes a decision. | `study/decisions.py` `ASKING`, `REFUSED`; `draft.py` `answers`; `replay/simulator.py` | data | quality | A normalized "question to the user" action |
| Claude Code's worktree vocabulary is applied to every harness (`isolation: "worktree"`, `EnterWorktree`, "Shell cwd was reset to"). | `session.py`; `start.py`; `rules.py` `WORKTREE_CREATED`, `cwd_reset` | data | quality | Adapters emit worktree and cwd events |
| Git's output is parsed in English: `git status`, `git worktree list`, commits, pulls and pushes. A missing ref is read from git 2.39's error wording. | `start.py` `_LISTED`, `_ON_BRANCH`, `_REMOTE_LINE`; `plan.py` `_COMMIT_LINE`, `_UPDATING`, `_PUSH_FAILED`; `snapshot.py` `_MISSING_REF` | data | quality for other locales and git versions | Porcelain forms and refs from the mirror; `LC_ALL=C` |
| Developers are assumed to be on a POSIX laptop. A home is only `/Users/<n>`, `/home/<n>` or `/root`, so a devcontainer's `/workspaces/<repo>` has none, and every folder git ran in counts as unmirrored. The importer keeps only paths under this machine's home. Fixed root lists recur across mining. Windows paths fail throughout *(inferred)*. | `start.py` `home_of`; `import-client/src/reads.ts` `HOME_PATH`; `draft.py`; `outside.py`; `rules.py` `_CREDENTIAL_FILE`; `replay/env_agent.py`; `replay/hook.py`; `replay/stand_ins.py` | env | quality; blocks Windows | Record the home and OS with the session (the SessionStart hook can send them) |
| The remote is assumed to be `origin`. The importer sends only `refs/heads` and `refs/remotes/origin`, and names the repo by `origin`'s URL. The control plane accepts only those ref spaces, and the sandbox checkout gets one remote. | `import-client/src/repos.ts` `planRepo`; `routes/import-repos.ts` `REF_SPACES`; `plan.py` `ORIGIN`, `_WORKTREE_BASE`; `image.py` `build_checkout` | data | quality for fork workflows | Every remote, matched to a mirror by URL |
| The importer's disk layout is fixed per harness. pi is read only from `~/.pi/agent/sessions`, with no env override. opencode is read with one SQLite schema. Claude Code's start comes only from a `session_context` attachment. Codex's `session_meta` must be in the first 64 KiB. | `import-client/src/backfill.ts` `fileSources`; `import-client/src/opencode.ts`; `import/src/start.ts` `claudeCodeStart`; `import-client/src/codex.ts` `HEADER_BYTES` | env | quality | Each harness's env override; detect and state supported versions |
| A Codex subagent whose task was sent encrypted can't be studied. | `session.py` `_ENCRYPTED` | data | quality | None known |
| Session titles are asked for in English. | `titles.py` | data | cosmetic | The session's own language |

## Replay and studies

Paths are under `mining/src/tuneloop_mining/`.

### Repos and mirrors

| What | Where | Kind | Impact | General version |
|---|---|---|---|---|
| Live mirroring is GitHub only: one App per organization, and an API host nothing overrides. Deleted branches are recovered from GitHub's PR listing. PR attribution reads `refs/pull/<n>/head` and maps committers through GitHub's noreply emails. Draft flags only `github.com` links as input issues. | `github.py` `API`, `app_for`; `mirror.py` `REFSPECS`, `remember_pulls`; `pr_attribution.py` `_NOREPLY`, `pr_side`; `draft.py` `input_issues` | env | blocks other hosts | A git-host interface: token, repo list, PR refs, noreply rule |
| A repo's identity is its `owner/name`, so a renamed repo loses its mirror and its snapshots. | `github.py` `Repo`; `mirror.py` | env | quality | The host's repo id |
| SSH host aliases (`git@github-work:org/repo`) and enterprise hosts name a mirror other than the App's, so lookup falls back to the commit, then the folder. | `mirror.py` `repo_of_remote` | data | quality | Map aliases to their hosts |
| Other repos a session used are placed only if mirrored, below the home folder, and in a folder named like the mirror. Only the start repo gets a recipe. With no remote and no commit (opencode, pi), a folder of the cwd must equal a mirror's name. | `start.py` `_repo_folder`, `_repo_and_commit` | data | quality for multi-repo sessions | Match by remote or commit; a recipe per repo |
| The checkout gets no tags and no PR refs, and the mirror fetches GitHub's `refs/pull/*` but not GitLab's `refs/merge-requests/*`. | `image.py` `build_checkout`; `mirror.py` `REFSPECS` | env | quality | Per-host PR refs; the tags the session used |
| Submodules and LFS aren't set up, so submodule folders come up empty and LFS files stay pointers *(inferred)*. | `mirror.py`; `image.py` | data | quality | Submodules from their mirrors; LFS through the App's token |

### Developer machines

| What | Where | Kind | Impact | General version |
|---|---|---|---|---|
| The shims assume Macs: BSD `sed -i ''` and `stat -f`, and no-op `open`, `pbcopy`, `osascript`. The known local programs include macOS tools. Windows and WSL commands get nothing. | `shims.py` `SHIMS`; `reach.py` `LOCAL_PROGRAMS` | data | quality | Shims per recorded OS |
| Toolchain caches and system folders come from fixed macOS and Linux lists. | `outside.py` `_TOOLCHAIN`; `replay/env_agent.py` `_SYSTEM_DIR`; `replay/stand_ins.py` `_TEMPORARY` | data | quality | Per-platform defaults plus per-organization additions |
| Commands read without running them resolve against the session's start cwd. | `outside.py` `Files._here`; `draft.py` `_resolve` | data | quality | Each call's cwd from the driver |
| Read-only commands are a fixed list, so `awk -i inplace`, `git remote add` and `git branch -D` count as reads. | `rules.py` `_QUIET`, `_QUIET_GIT`, `_part` | data | quality | The same lists, per stack |
| Tests, builds and lint are recognised only for JS/TS, Python, Rust, Go and `make`. `mvn test`, `gradle test`, `dotnet test`, `rspec`, `phpunit`, `swift test` and `bazel test` replay as ordinary commands. | `rules.py` `_CHECK`, `_FORMAT`, `_RUNNERS` | data | quality | Per-ecosystem check lists |
| Every replayed line runs in zsh, with Claude Code's options, when the image has `/usr/bin/zsh`, whatever shell the developer used. | `driver.py`; `rules.py` `ZSH_OPTIONS` | data | quality | The harness's shell, found on PATH |
| Recorded `ls -l` lines are parsed with English month names. | `replay/stand_ins.py` `_MONTHS` | data | quality | Locale-free recordings |

### Sandbox and images

| What | Where | Kind | Impact | General version |
|---|---|---|---|---|
| The hand-written toolchain rules cover Node 18/20/22/24, Debian's Python 3.11, and Rust with a root `Cargo.toml`. `.python-version` and `requires-python` go unread, and there's no Go, Ruby, JDK, .NET, PHP, bun or deno. Bun lockfiles get `bun install` with no bun, or fall to `npm install`. Python gets no extras or dev requirements. The recipe agent writes a Dockerfile and install script that replace these rules, but only on Docker or Modal, with a mining model set, for the start repo, once, from the default branch's tip. | `toolchain.py` `NODE_MAJORS`, `LOCKFILES`; `mining/sandbox-image/Dockerfile`; `recipe_agent.py`; `recipe_job.py` | data | quality | Recipes on every provider and for every repo |
| No services are started; the recipe agent is told to answer `blocked` when tests need one. | `recipe_agent.py` | data | quality | Start what a repo's compose or devcontainer declares |
| Sandbox scripts assume a GNU userland and Debian's paths: `stat -c`, `base64 -w0`, `find -printf`, `tar --null`, libfaketime at Debian's multiarch path, zsh at `/usr/bin/zsh`. A non-Debian base silently loses faketime and zsh. | `replay/grader.py`; `replay/harness.py`; `replay/stand_ins.py`; `sandbox/capture.sh`; `driver.py` `FAKETIME_LIB` | env | quality for other base images | Portable forms; tools found on PATH |
| Kubernetes copies only the `linux/amd64` image into the snapshot registry. Only ECR signs in through ambient IAM, and `REGISTRY_USERNAME`/`REGISTRY_PASSWORD` cover the snapshot host alone. The runtime class defaults to gVisor. | `sandbox/registry.py` `PLATFORM`, `ECR_HOST`; `sandbox/__init__.py` | env | quality; blocks arm64 nodes | Per-platform copies; registry auth per provider |
| Kubernetes can't build images, so it has no recipes and no repo images, and the harness image is only pulled. The harness mount needs image volumes, checked on one EKS version. | `sandbox/kubernetes.py` `build`; `replay/harness_image.py` `PULLS`, `BUILDS` | env | blocks Kubernetes orgs needing toolchains or their own pins | A builder job (BuildKit, kaniko) |
| Building and installing need the public internet: ghcr, Docker Hub, rustup, nodejs.org, npm, Google storage. An install step's only environment is `HOME`, and a recipe build's only argument is `BASE`. | `image.py`; `recipe.py`; `replay/harness.Dockerfile` | env | blocks private dependencies and air-gapped installs | Per-organization install secrets; mirrorable image references |
| Harness versions are pinned in code, each the latest on 2026-11-18. One image holds all five, so one failed install fails them all. | `replay/harness.py` `*_VERSION`; `replay/harness_image.py` | data | quality | Versions as configuration; a layer per harness |
| A repo's tests don't run in studies. The dormant path guesses runners, reads JUnit in vitest's shape, and has lost the step that named a test command per project. Turning tests back on would fall back to guessing *(inferred)*. | `replay/cell.py` `SESSION_LIMITS`; `replay/score.py` `SESSION_GATES`; `replay/prep.py` `test_command`; `replay/tests_check.py` | data | none today | Per-runner report adapters |

### Replay and grading

| What | Where | Kind | Impact | General version |
|---|---|---|---|---|
| The grader, the pairwise judge and the recipe agent always run Claude Code at effort `high`. Their caps are `--max-budget-usd`, priced from Claude Code's own table. The simulated user and environment agent are capped from gateway spend. | `replay/grader.py`; `replay/pairwise.py`; `recipe_agent.py` | env | quality | A gateway-spend cap for every role |
| Context windows come from the catalog's `max_input_tokens`, which few entries declare, so most models get 200k (or 1M). `CHARS_PER_TOKEN = 3` is too high for CJK text, so a history can overflow. | `replay/cell.py` `window_of`; `replay/history.py` | data | quality | Windows in the catalog; a real token count |
| Every Codex candidate gets a copy of the bundled `gpt-5.5` model entry. pi and opencode declare `MAX_OUTPUT = 32000` and all five effort rungs for every model. | `replay/codex_catalog.py` `REFERENCE`; `replay/harness.py` | data | quality | Both built from the catalog |
| MCP stand-ins offer the recorded tool names with an open schema, though the capture holds the real `tools` arrays. | `replay/mcp_stub.py` | data | quality for MCP-heavy teams | Freeze the recorded schemas |
| The judge links only `node_modules`, `.venv`, `venv`, `vendor` and `target` into its worktrees. | `replay/pairwise.py` `LINKED` | data | quality | Every ignored folder the install made |
| On Kubernetes, the relay's stream is the exec websocket through the API server, held open for hours, with no reconnect. It's unmeasured. | `sandbox/kubernetes.py` `KubernetesStream` | env | quality | The sandbox dialling the worker over the pod network |

### Outside systems

`reach.py` came from the internal codebase with its lists unchanged; they grow
per organization only through the programs classify-calls names.

| What | Where | Kind | Impact | General version |
|---|---|---|---|---|
| Unwrapping removes only `VAR=`, `sudo`, `env`, `time`, `exec`, `npx`, `uvx` and loop words. So `timeout 30 curl`, `bunx`, `nohup`, `xargs`, `bash -c` and `sudo -u postgres psql` hide the program, from mining and from the environment agent. | `reach.py` `NETWORK_BINARIES`, `_WRAPS`, `binaries`; `replay/env_agent.py` `request_targets` | data | quality | One unwrapper |
| "Known" programs are one machine's fixed list: `INTERPRETERS` has no bash, sh, zsh or java, and `RUNNERS` has no mvn, gradle, dotnet or make. A program the model found local is asked about again in every call. | `reach.py` `LOCAL_PROGRAMS`, `INTERPRETERS`, `RUNNERS`, `TOOLING`; `outside.py` `unknown_programs` | data | quality | Programs found local remembered per organization |
| Whether a call wrote is settled by fixed rules (`gh`, `kubectl`, `aws` and `helm` reads; `curl` and `gh api` sends) and English verbs in MCP tool names. | `outside.py` `_CLEAR_READ`, `_READ_VERBS`, `_WRITE_VERBS`; `reach.py` `WRITE_HINT` | data | quality | The same lists, extended per organization |
| `docker` and `sqlite3` count as local. `MIGRATION` has no `manage.py migrate`, flyway, liquibase, sqlx, diesel, goose or drizzle-kit. Every remote git command is kind `github`, and MCP servers map to github or jira by substring. | `reach.py` `LOCAL_HOST`, `MIGRATION`, `GIT_REMOTE`; `replay/env_agent.py` `_GITHUB`, `_mcp` | data | quality | The git host from the remote |
| Registry lookups cover npm, pnpm, yarn, bun, pip, cargo and gem only. | `reach.py` `REGISTRY` | data | quality | Extended |
| Playback windows are per kind: a write to any database withholds reads of every database. | `draft.py` `_scope`, `_overlap` | data | quality with several databases | Scope by host, database or kube context |
| Prompts give our own environment as examples (`~/.tuneloop`, its SQLite file, Jira). | `outside.py` `SYSTEM`, `WRITE_SYSTEM`; `replay/env_agent.py` `SYSTEM_TOOL`; `replay/rubrics.py` `ENVIRONMENT_RULES`; `replay/hook.py` | data | quality | Examples from the organization's observed systems |

### Credentials and language

| What | Where | Kind | Impact | General version |
|---|---|---|---|---|
| The secret patterns are the internal codebase's list, unchanged. They miss `glpat-`, `sk_live_`, JWTs, passwords in URLs, gcloud, az and vault token commands, `kubectl get secret` and `.git-credentials`. | `rules.py` `SECRET_NAME`, `SECRET_TEXT`, `_CREDENTIAL_FILE`, `_ASKS_FOR_TOKENS` | data | quality (security) | A maintained secret-scanner rule set plus per-organization patterns |
| Not redacted: the decision list (bug 7), and `router labels`' classifier calls, which see what live routing sees. | `study/decisions.py`; `crates/cli/src/labels.rs` | data | quality (security) | Redact before every model call |
| Every prompt and fixed message is English: grader, judge, simulated user and its nudge, environment agent, decision list, classify-calls, recipe agent, the `[Current time: …]` stamp. | `study/grade.py`; `study/judge.py`; `replay/simulator.py`; `replay/env_agent.py`; `study/decisions.py`; `outside.py`; `recipe_agent.py`; `replay/cell.py` `stamped` | data | quality | Prompts per language |

## Control plane

Paths are under `control-plane/`; `web/` is `apps/server/src/web/`.

### Jira and GitHub

| What | Where | Kind | Impact | General version |
|---|---|---|---|---|
| Jira Cloud only: a `*.atlassian.net` site (a bare name becomes one), email and API token, REST v3. | `packages/store/src/jira.ts` `normalizeJiraSite`; `packages/store/src/jira-gateway.ts` | env | blocks Jira Data Center | A deployment type with PAT auth |
| GitHub.com only. `GITHUB_WEB` and `GITHUB_API` are constants. Blame and merge commits come from GitHub GraphQL, and github.com is also written inline in defect URLs, PR parsing and the UI's links. | `packages/store/src/github.ts`; `apps/server/src/github-api.ts`; `apps/server/src/defect-blame.ts`; `apps/server/src/defect-trace.ts`; `packages/analysis/src/enterprise/processors/github-pr.ts`; `web/src/components/GithubPanel.tsx` | env | blocks GHES, GitLab, Bitbucket, Azure DevOps | A forge interface with per-host bases |
| Any `PROJ-123` is taken for a Jira ticket. Linear, YouTrack and Shortcut keys get rows Jira answers 404 for, and the enrichment prompt says to attribute work to Jira tickets. | `packages/store/src/pull-requests.ts`; `packages/analysis/src/store.ts`; `enterprise/processors/enrich-session.ts` | data | quality | A tracker per organization |
| Keys must be uppercase, so a lowercase branch (`al-123-fix`) links no ticket (bug 9). A hand-made list of key-shaped words is skipped (`SHA`, `UTF`, `CVE`, …), and `X86-64` still reads as a key *(inferred)*. | `packages/store/src/ticket-keys.ts` `ISSUE_KEY_SCAN`, `LOOKALIKE_PROJECTS` | data | quality | Case-insensitive, keeping only projects the site has |
| "Won't do" is recognised by English resolution and status names only, so a localized cancelled ticket counts as shipped, and a cancelled bug as a defect. | `packages/store/src/jira-issue.ts` `NEGATIVE_OUTCOMES` | data | quality | The resolution's id, or a per-site list |
| Story points come from `customfield_10016` or a field named like "Story Points". | `packages/store/src/jira-issue.ts` `STORY_POINTS_FIELD` | env | quality | Discover the field, or a setting |
| The issue-type key keeps only `[a-z0-9]`, so non-ASCII type names collapse together. | `packages/store/src/artifacts.ts` `itypeKeySql`, `canonItype` | data | quality | Key on the type's id |
| PR and ticket actions are recognised only from `gh pr …`, GitHub MCP `pull_request` tools, `acli jira workitem …` and Atlassian MCP names, and PR URLs must be `/pull/N`. PRs made in the browser, with `glab`, or through GitLab or Linear tools close no block and link nothing. | `packages/analysis/src/enterprise/core/blocks.ts` `boundaryKind`; `enterprise/processors/github-pr.ts` `PR_URL`; `enterprise/processors/jira-ticket.ts` | data | quality | A per-forge and per-tracker action table |
| The GitHub App is registered as `tuneloop-<org>`, described as reading history "for tuneloop task mining" (which is gone), and calls send `user-agent: tuneloop`. | `packages/store/src/github.ts`; `packages/store/src/jira-gateway.ts` | env | cosmetic | The product name from configuration |

### Metrics and defects

| What | Where | Kind | Impact | General version |
|---|---|---|---|---|
| A bug is an issue of type `Bug`: the sweep's JQL is `issuetype = Bug`, and a site without that type fails every sweep *(inferred)*. Label-based bug tracking isn't seen. | `apps/server/src/defect-loop.ts` `sweepJql`; `apps/server/src/defect-trace.ts` | data | blocks teams without a `Bug` type | A per-organization bug definition (types, labels or JQL), shared by sweep and trace |
| The fix PR is found by the ticket key in its branch or title, then a session that touched both, then a PR the ticket names. Jira's development panel and smart commits aren't read. | `packages/store/src/defects.ts` `findFixPrCandidates`; `apps/server/src/defect-trace.ts` `pickFixPr` | data | quality | Also read Jira's dev-info links |
| In ticket text, fix and origin are told apart by English verbs within 40 characters of the PR link, and links must be github.com. | `apps/server/src/defect-trace.ts` `resolveTextFixes` | data | quality | The clock alone; per-forge URLs |
| Review inference keys on the signal value `coding:review` by name, so an organization that renames it gets no derived reviews. | `packages/analysis/src/enterprise/processors/enrich-session.ts` `REVIEW_TASK_TYPE` | data | quality | Mark the review value on the signal |
| The backlog pool queries Jira for the person's control-plane sign-in email, which may not be their Jira email. | `packages/analysis/src/enrich-store.ts`; `enterprise/jira/backlog.ts` | data | quality | A per-person Jira account id |

### Defaults and UI

| What | Where | Kind | Impact | General version |
|---|---|---|---|---|
| Onboarding picks the "workhorse" and small models by regex over our providers' model names, falls back to two fixed ids, and treats one model as text-only by name. | `web/src/lib/onboarding-gateway.ts` | env | quality: stale as catalogs change | Roles and modalities from the catalog |
| The analysis model is offered from a fixed ranking of five ids. | `packages/store/src/analysis-setup.ts` `DEFAULT_ANALYSIS_MODELS` | env | cosmetic (the admin picks) | Rank from the catalog |
| The header names the repo, and the footer links our site and our feedback address. | `web/src/App.tsx` | env | cosmetic | Product name and feedback address from configuration |

## Scripts and docs

| What | Where | Kind | Impact | General version |
|---|---|---|---|---|
| `classifier-replay.py --prod` runs psql in our cluster's Postgres pod and reads our bucket with our admin profile. Its usage sources a `.env` from the private codebase. | `scripts/classifier-replay.py` | env | blocks `--prod` (the local mode works) | `--bucket`, `--profile`, the default AWS chain |
| `live-smoke.py` sources a `.env` from another private path, fixes Bedrock to `us-east-1`, names our Azure test deployment, and lists the models our accounts reach. | `scripts/live-smoke.py` | env | quality | `--region`; names from the environment; lists as examples |
| `routing-replay.py` and `show-body.py` read bodies only from `./blobs`, never S3, so against a cluster every body is missing. | `scripts/routing-replay.py`; `scripts/show-body.py` | env | quality | Read through `router` or `BLOB_S3_BUCKET` |
| `shadow-report.py` prints our corpus's monitor share as the baseline, and `--since` defaults to our first shadow day. | `scripts/shadow-report.py` | data | tuning | The baseline from the window; 30 days |
| The AWS guide uses our values throughout (it does say to change them), plus macOS-only tooling notes. Design records give our host and AWS profile as instructions, and cite our prod measurements and the private codebase. | `deploy/aws/README.md`; `docs/control-plane.md`; `docs/statusline.md`; `TBD.md`; `deploy/codex-models.py` | env | quality in the guide; cosmetic in records | Variables set once at the top; generic hosts |
| There's no docs index. README points at three docs, and `docs/` mixes living docs, frozen design records and `*-ux` PR records. | `README.md`; `docs/` | env | quality | A `docs/README.md` listing each doc and its tier |

## Thresholds tuned on our data

All **tuning**: right for our traffic and machines, unchecked for anyone else's.
`mining/…` is `mining/src/tuneloop_mining/`.

| What | Where |
|---|---|
| EV seeds: `horizon_calls = 3` (our cluster's median calls per decision), `output_tokens_per_call = 350` (the mean over 406 of our priced rows); appended tokens counted as output only | `crates/core/src/routing.rs`; `crates/core/data/example-config.yaml`; `control-plane/packages/store/migrations/005_routing.sql` |
| Classifier: a 1,200 ms deadline (Haiku on Bedrock); clips of 48,000 / 8,000 / 1,500 / 800 / 1,500 / 500 characters; a re-check every 2nd continuation, at most 3, in 5 s | `crates/core/src/config.rs` `default_classifier_timeout_ms`; `crates/core/src/classify.rs` `MAX_*`; `crates/core/src/recheck.rs` |
| Health cooldown 60 s, set between two of our incidents; a quota probe is `max_tokens` ≤ 4 | `crates/core/src/constants.rs` `DEFAULT_HEALTH_COOLDOWN_MS`; `crates/core/src/turn.rs` `QUOTA_PROBE_MAX_TOKENS` |
| Import: a 30-day reach-back with a 1 h margin when no start is recorded | `control-plane/packages/import-client/src/repos.ts` |
| Start-commit search: `ANCHOR_DAYS = 120`, `SKEW = 3600`, `MAX_COMMITS = 4000` | `mining/…/plan.py` |
| Reference flags: `LANDING_DAYS = 14`, `MIN_KEPT = 0.7`, `MIN_LINES = 10`, the first 200 files, `MIN_COVERED = 0.7` over 2,000 commits | `mining/…/snapshot.py` |
| Mirrors: 90-day fill, `MAX_PULL_PAGES = 10`, a sync every 600 s | `mining/…/mirror.py`; `github.py`; `worker.py` |
| Mining-model calls: 900 s, 7 retries from 2 s to 60 s (sized for Bedrock busy spells), `max_tokens = 32000`, effort `medium` | `mining/…/llm.py` |
| Clips: `REPLY_CLIP = 2000`; classify-calls batches of 10 at 6,000 / 8,000 / 2,500; `INLINE = 4000`; `MAX_FILE = 2_000_000`, `LINES_MAX = 20_000`; decision list 3,000 per reply, 400,000 in all | `mining/…/draft.py`; `outside.py`; `freeze.py`; `driver.py`; `study/decisions.py` |
| Session runs: 2 h per agent run, a 24 h sandbox, `SUPPORT_CEILING_USD = 100`, the simulator's 30 min wait and 3 blocked answers, compaction at 0.8, `CHARS_PER_TOKEN = 3`, text-history cuts 6,000 / 2,000 / 500; context windows 200k and 1M | `mining/…/replay/cell.py`; `replay/history.py` |
| Simulated user: results clipped to 2,000, squeezed to 0.5; environment agent 30,000 per recording, 150,000 in all | `mining/…/replay/simulator.py`; `replay/env_agent.py` |
| Grader: $5, 40 min, `TRACE_MAX = 150_000`, `OUTSIDE_CLIP = 6_000`. Judge: $8 per 500,000 evidence characters up to $32, 50 min, `PRIOR = 1.0`, 1,000 resamples. Recipe agent: $10, 45 min, 2 rounds, 2 h build | `mining/…/replay/grader.py`; `replay/pairwise.py`; `study/judging.py`; `recipe_agent.py`; `recipe.py` |
| Sandboxes: 2 CPUs, 8 GB, 3 h, a 2× CPU burst on Kubernetes; at once, 1 on Docker and 4 on Kubernetes and Modal | `mining/…/sandbox/base.py`; `sandbox/__init__.py`; `control-plane/packages/store/src/sandbox.ts` |
| PR attribution: `MIN_MATCHED = 3`, `CONF_THRESHOLD = 0.1` | `mining/…/pr_attribution.py` |
| Defects: a fix may merge up to 1 h after close; the blame gate's 60% and 3 lines; 30 files, 3 refactor hops, 8 re-blamed pairs; 8 agent steps at effort `high`; daily retries for 14 days, 5 per pass, 20 traces per pass; a 30-day first sweep | `control-plane/apps/server/src/defect-*.ts`; `packages/store/src/defects.ts` |
| Metrics: a 14-day defect lookback; PR size bands at 10 / 100 / 500 / 1,500 lines, in two copies | `control-plane/apps/server/src/routes/metrics.ts`; `packages/store/src/defect-rate.ts` `CX_BANDS`; `packages/store/src/artifacts.ts` `COMPLEXITY_RANGES` |
| Analysis: the backlog's 10 tickets, 7 days and 1 day (set on one person's 40 sessions); link confidences 0.4 / 0.8 / 0.5 / 0.4 / 0.6; a 30-day backfill | `control-plane/packages/analysis/src/enterprise/jira/backlog.ts`; `enterprise/processors/*`; `packages/store/src/analysis-setup.ts` |
| GitHub poll: a 30-day first pass, 50 pages of 100 PRs, 200 detail reads per pass | `control-plane/apps/server/src/github-poll.ts`; `packages/store/src/pull-requests.ts` |
| Kubernetes: gateway grace 720 s and ALB idle 600 s; control-plane memory 1280Mi (after one OOM); mining 4Gi (never measured); replay `--parallel 8`; sandbox nodes sized from one study | `deploy/k8s/*.yaml`; `deploy/k8s/SANDBOXES.md`; `deploy/aws/sandboxes-nodegroup.yaml` |

## Checked and found general

- **Configuration.** Every deployment value comes from the environment: the
  gateway's `DATABASE_URL`, `TUNELOOP_CONFIG_KEY`, `REDIS_URL` and
  `BLOB_S3_*`, and the control plane's `CONTROL_PLANE_ORIGIN`,
  `PUBLIC_GATEWAY_URL` and `SANDBOX_*`. No bucket, account, region or cluster
  is baked into `crates/` or the control-plane server.
- **No default provider, model or region.** A Bedrock provider without a region
  is refused, and the classifier's and routing's models are required.
- **Auth.** Local email and password, with no cookie domain. SSO is missing, not
  assumed.
- **Migrations.** The only seeded rows are the routing template, signals and
  classifier settings above; no organizations, users or names.
- **CI.** `ci.yml` and `nightly.yml` need nothing beyond `GITHUB_TOKEN`, and the
  `scripts/*-check.py` scripts run against mock upstreams with dummy keys.
- **Protocol code.** The prefix-cache emulation follows Anthropic's documented
  walk, and the spool, writer, SigV4, sealed config and key handling encode no
  data of ours.
- **Session rebuild placement and readers.** Placement works by tool-call id or
  text, and the wire readers are general. The importer honours
  `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `XDG_DATA_HOME`, `GEMINI_CONFIG_DIR` and
  `ANTIGRAVITY_HOME`, and names mirrors for any host.
- **Jira state** comes from `statusCategory`, so custom workflows map without
  configuration. The lists of generated files and noise paths span many
  ecosystems.

## No longer applies (from the 2026-11-09 doc)

- **Task mining.** The segmenter, curate, verify, fix, task freezing and the
  dataset builder were removed. With them went:
  - the segmenter's unredacted call and stored first prompt;
  - the leakage shingles;
  - the segmenter's fixed prompt;
  - the rubrics keyed on `coding:*` and the `strategy` rubric;
  - the verifier's thresholds;
  - "a task replays only on the provider it was frozen on";
  - stopped subagent runs left to the verifier.

  `CODE_TYPES` is still in the code, but nothing on the study path reads it.
- **Only the start's repo is placed.** Other repos and pre-existing worktrees are
  placed now, each at its own commit (narrowed above).
- **Harnesses run on the repo's Node.** They run on their own Node, from one
  harness image.
- **The Elo anchor `sonnet`.** A study anchors on its baseline config.
- **Remotes parse only as github.com.** A remote on any host names a mirror, and
  the checkout's `origin` points at that host.
- **The mirror is lost on every deploy.** It's on a persistent volume, synced in
  the background.
- **The deploy files hard-code one account.** `deploy/k8s` is a base that names
  no cluster, with an overlay per cluster. Our overlays are still the only ones
  (above).
