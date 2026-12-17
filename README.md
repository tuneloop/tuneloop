# Tuneloop

Tuneloop is an open-source, self-hosted model gateway for coding agents that helps you run your software factory efficiently. Evaluate new models on your own workloads via [session replay](#session-replay), deploy turn-level [auto model routing](#auto-model-routing) tested on your data, and track [engineering metrics](#engineering-metrics) like cost per shipped PR or ticket, time to ship, and defect rate.

![Tuneloop Session Replay: quality vs. cost efficiency frontier across candidate models](docs/user/public/images/session-replay.png)

## Quick Start

### Run locally (Docker Compose)

Requires **Docker 28+** (with Compose and Buildx), **Node 22+** (to import local transcripts), and ~10 GB of free disk space.

```sh
git clone https://github.com/tuneloop/tuneloop.git
cd tuneloop
echo "TUNELOOP_CONFIG_KEY=$(openssl rand -hex 32)" > .env   # run once and keep it: encrypts your provider keys
docker compose up -d
```

Open **http://localhost:4400** and follow onboarding to either:
1. **Import and replay local sessions** from transcripts already on your machine *(replays require a per-token API key rather than a Claude or ChatGPT subscription, and show an estimated cost before starting)*, or
2. **Route live agent traffic** through the gateway at `http://localhost:4318` *(works with both subscriptions and API keys)*.

### Kubernetes deployment

For a production deployment on Kubernetes (with S3 blob storage and Modal or in-cluster gVisor sandboxes), follow the [Kubernetes deployment guide](https://tuneloop.io/docs/getting-started/kubernetes).

### Connect your coding agents

[Claude Code](https://tuneloop.io/docs/integrations/claude-code) · [Codex](https://tuneloop.io/docs/integrations/codex) · [OpenCode](https://tuneloop.io/docs/integrations/opencode) · [pi](https://tuneloop.io/docs/integrations/pi) · [Antigravity](https://tuneloop.io/docs/integrations/antigravity)

## Features

### Model Gateway

* **Any agent, any model:** One endpoint connects your coding harnesses to any provider, so you can run DeepSeek or GPT-6.2 Astra inside Claude Code, or Claude via Bedrock inside Codex. Translates across Anthropic Messages, OpenAI Responses, Gemini, and Chat Completions upstreams while preserving tool calls, reasoning effort, and prompt caching.
* **15+ providers & subscriptions:** Works with Claude and ChatGPT subscriptions alongside API keys and cloud credits (Anthropic, OpenAI, AWS Bedrock, Google Gemini, Azure AI Foundry, DeepSeek, Fireworks, Together, Moonshot, Z.ai, OpenCode Go, and custom endpoints like OpenRouter or LiteLLM).
* **Production ready:** Low-latency Rust data plane, automatic model fallbacks, and real-time spend and usage tracking by user, team, key, and repository.
* **Open source & self-hosted:** Apache 2.0 licensed; your code, prompts, and session transcripts stay in your infrastructure.

### Session Replay

Evaluate newly released models and routing rules on your actual codebase and workflows instead of public benchmarks. Import local transcripts or pick sessions captured by the gateway to replay them across candidate models or routing configs.

* **What Tuneloop handles automatically:**
  * Reconstructing the exact repository, branch, and worktree state
  * Executing replays in network-isolated sandboxes (local Docker, Modal, or Kubernetes with gVisor)
  * Simulating follow-up user turns and decisions
  * Mocking external dependencies: calls to outside tools and services are answered from the original session's recording or refused. This keeps real systems safe and ensures models don't have access to data newer than when the session ran, while still letting the model do its job.
  * Rubric-based grading and pairwise judging across candidate runs
* **What you get:**
  * Models plotted on the **cost vs. Elo efficiency frontier** for your own tasks
  * Validated routing configurations with measured cost and quality tradeoffs before you roll them out
* Learn more: [Session Replay docs](https://tuneloop.io/docs/features/session-replay)

### Auto Model Routing

Point your agent at `tuneloop-auto`, and Tuneloop routes each turn using rules and ordered fallback lists you define:

```yaml
default: [anthropic/claude-opus-5-5]
rules:
  - match: {task_type: [coding:explore]}
    models: [fireworks/deepseek-v4.1-flash, anthropic/claude-haiku-4-5]
```

* **Cut spend by 30–40% with turn-level routing:** Route lighter turns automatically, such as sending `coding:explore` turns to DeepSeek V4.1 Flash (with automatic fallback) while keeping architecture and planning on frontier models.
* **Configurable signals & classifiers:** Route on custom signals derived from LLM classifiers or request headers. Define task types, complexity tiers, and classifier instructions tailored to your workflow.
* **Cache-aware turn arbitration:** Routing happens on every turn. Escalations take effect immediately, while downgrades weigh token savings against warm prompt-cache reuse so switching models never costs more than staying put.
* **Subscription-aware:** Keep using developer Claude and ChatGPT subscriptions as usual. `tuneloop-auto` prioritizes active subscriptions first to stretch usage limits, then falls back to API or cloud billing when limits are hit. Optional terminal statuslines show which model served each turn in real time.
* Learn more: [Auto Model Routing docs](https://tuneloop.io/docs/features/auto-routing)

### Engineering Metrics

Connect GitHub and Jira to link coding sessions directly to shipped engineering output:

* **Spend attribution:** Track token spend attributed to every merged PR and closed ticket, alongside open/unmerged and exploratory spend.
* **Time to ship:** Monitor median cycle time over time, broken down by team, repository, PR size, and ticket type.
* **Defect rate:** Automatically trace bug tickets back to their introducing PRs and coding sessions to measure defect rates across coding agents, repositories, PR sizes, and teams.
* Learn more: [Engineering Metrics docs](https://tuneloop.io/docs/features/engineering-metrics)

## Your Data

Tuneloop runs on your machine or in your cloud. It stores every request and response in full in your own database and blob storage, which is what makes sessions replayable. Session content goes only to the model providers you connect, and to Modal only if you choose it for sandboxes.

## Architecture

* **Gateway (`crates/`):** Rust data plane (`tuneloop-gateway`) and CLI (`router`) for wire translation, turn classification, cache-aware routing, and full request/response capture.
* **Control Plane (`control-plane/`):** TypeScript/Fastify API and React UI for managing providers, keys, routing drafts, session analytics, and engineering metrics.
* **Replay & Grading (`mining/`):** Python workers that prepare repo snapshots, orchestrate isolated sandbox replays, simulate users, and run grading and pairwise Elo judging.

## Links

* [Documentation](https://tuneloop.io/docs/)
* [Website (tuneloop.io)](https://tuneloop.io)
* [Contributing](CONTRIBUTING.md) · [License (Apache 2.0)](LICENSE)
* Follow [@bharathpbhat](https://x.com/bharathpbhat) on X
