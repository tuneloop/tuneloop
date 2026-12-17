---
title: Integrations Overview
---

# Integrations Overview

Tuneloop connects to two parts of your engineering stack: **coding agents** on developer workstations (or background agent workers) and **systems of record** (GitHub and Jira).

## Coding Agents

Unlike hook-only analytics tools that upload transcripts after a session ends, Tuneloop sits directly on the wire as your **model gateway** — routing turns across providers, preserving subscriptions, and capturing full sessions automatically.

All five supported coding agents work with live gateway session capture, turn-level `tuneloop-auto` routing, local transcript import (**Sessions → Import transcripts**), and [Session Replay](/features/session-replay).

| Coding Agent | Wire Protocol | Subscription Pass-Through | Live Routing Visibility | Guide |
|---|---|---|---|---|
| **Claude Code** | Anthropic Messages | Claude subscription | Terminal & subagent statusline | [Claude Code →](/integrations/claude-code) |
| **Codex** | OpenAI Responses | ChatGPT subscription | `x-tuneloop-*` response headers | [Codex →](/integrations/codex) |
| **OpenCode** | Anthropic Messages / Responses | — | `x-tuneloop-*` response headers | [OpenCode →](/integrations/opencode) |
| **pi** | Anthropic Messages / Responses | — | `x-tuneloop-*` response headers *(enable `sendSessionAffinityHeaders`)* | [pi →](/integrations/pi) |
| **Antigravity** | Google GenAI (`v1beta`) | — | Terminal statusline | [Antigravity →](/integrations/antigravity) |

::: info Inbound protocols
The gateway natively serves **Anthropic Messages** (`/v1/messages`), **OpenAI Responses** (`/v1/responses`), and **Google GenAI** (`/v1beta/models`), translating onward to any configured upstream (including Chat Completions upstreams such as DeepSeek, GLM, Qwen, or OpenRouter). Clients that speak *only* legacy inbound Chat Completions should use an agent adapter speaking Messages or Responses.
:::

## Systems of Record

Connect GitHub and Jira under **Settings → Integrations** to attribute token spend to shipped work and unlock [Engineering Metrics](/features/engineering-metrics):

| Integration | Connection Method | What It Powers |
|---|---|---|
| **[GitHub](/integrations/github)** | Private read-only GitHub App (outbound polling, **no inbound webhooks**) | PR lifecycle & cost per merged PR, line-level code matching, repo history for Session Replay, and defect tracing |
| **[Jira](/integrations/jira)** | Jira Cloud API token (outbound polling, **no inbound webhooks**) | Ticket & epic spend rollups, median ticket time to ship, and closed-bug ingestion for PR defect rates |

Because Tuneloop polls GitHub and Jira outbound over HTTPS every few minutes, your Tuneloop deployment can run inside a private VPC or behind a corporate firewall with **zero inbound webhook ports** exposed to the public internet.

## Listing Available Models

Once you have a gateway key (`tl_sk_…`) from **Gateway → Keys**, query `GET /v1/models` to list every model and routing alias enabled for your organization:

```sh
curl -s https://gateway.example.com/v1/models \
  -H "Authorization: Bearer $TUNELOOP_API_KEY" \
  | python3 -c 'import sys, json; print("\n".join(m["id"] for m in json.load(sys.stdin)["data"]))'
```

*(Replace `https://gateway.example.com` with `http://localhost:4318` for a local Docker Compose deployment.)*

## Inspecting Routing Decisions on Any Client

Every response served by the gateway carries two headers showing what happened under the hood:

| Response Header | Description |
|---|---|
| `x-tuneloop-route-model` | The concrete `<provider>/<model>` that served this request (never `tuneloop-auto`). |
| `x-tuneloop-task-type` | The task type assigned by the turn classifier (present whenever classification ran). |

## Marking Non-Developer (Synthetic) Traffic

If you run automated eval pipelines, CI smoke checks, or benchmark scripts through the gateway, tag those requests with:

```http
x-tuneloop-synthetic: eval
```

Any non-empty reason (such as `eval`, `test`, or `replay`) keeps the session routed, priced, and visible on **Gateway → Usage**, while excluding it from developer analytics (**Sessions**, **Artifacts**, **Metrics**, and random **Session Replay** sampling).
