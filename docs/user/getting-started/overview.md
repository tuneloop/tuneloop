---
title: Getting Started Overview
---

# Getting Started Overview

Tuneloop gives engineering teams a single model gateway for coding agents paired with offline session replay and online engineering metrics. Everything runs self-hosted on your own machine or cluster.

## How Tuneloop Fits Together

1. **Connect or Import** — Route live traffic from [Claude Code](/integrations/claude-code), [Codex](/integrations/codex), [OpenCode](/integrations/opencode), [pi](/integrations/pi), or [Antigravity](/integrations/antigravity) through the gateway, or import past transcripts directly from a developer machine.
2. **Replay & Benchmark** — Pick real coding sessions and replay them inside network-isolated sandboxes across candidate models or routing rules to measure quality (Elo rating & rubric score) vs. cost per session.
3. **Auto-Route** — Point agents at `tuneloop-auto` to route turns dynamically based on custom signals, prompt cache warmth, ordered fallback chains, and active subscriptions.
4. **Measure Outcomes** — Connect [GitHub](/integrations/github) and [Jira](/integrations/jira) (read-only outbound polling, no inbound webhooks required) to track spend per merged PR or closed ticket, median time to ship, and PR defect rate.

## Choose Your Deployment

- **[Docker Compose](/getting-started/docker)** — Best for trying Tuneloop locally on a laptop or single workstation. Brings up Postgres, the gateway, control plane, session builder, and local Docker sandbox workers in one command.
- **[Kubernetes](/getting-started/kubernetes)** — Best for multi-developer teams in production. Uses a Kustomize base + cluster overlay with S3 blob storage, Redis shared routing state, and either **Modal** or **in-cluster gVisor** sandboxes.

## Your Data & Privacy

Tuneloop runs entirely on infrastructure you control:

- **Full capture stays local to your deployment:** The gateway stores full request and response bodies in your Postgres database and blob store (a local Docker volume or your private S3 bucket), which is what makes sessions replayable and inspectable.
- **No Tuneloop telemetry:** Nothing phones home to Tuneloop servers.
- **Clear external boundaries:** Session content is sent only to the model providers you explicitly connect — plus Modal *only* if you choose Modal as your replay sandbox backend instead of local Docker or in-cluster Kubernetes gVisor sandboxes.
- **Encrypted credentials:** Provider API keys, GitHub App keys, and Jira tokens are sealed at rest with `TUNELOOP_CONFIG_KEY`.

## Next Steps

1. Start Tuneloop via [Docker Compose](/getting-started/docker) or [Kubernetes](/getting-started/kubernetes).
2. Configure your [model providers and gateway keys](/getting-started/configuration).
3. Point your [coding agents](/integrations/overview) at the gateway.
