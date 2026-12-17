---
title: Documentation
prev: false
next:
  text: Getting Started Overview
  link: /getting-started/overview
---

<script setup>
import { withBase } from 'vitepress'
</script>

# Tuneloop Documentation

Tuneloop is an open-source, self-hosted model gateway for coding agents that helps you run your software factory efficiently.

Evaluate newly released models on your own repositories via **session replay**, deploy turn-level **auto model routing** tested on your data, and connect GitHub and Jira to measure **engineering metrics** such as cost per shipped PR or ticket, time to ship, and defect rate.

## Explore the Docs

<div class="tl-cards">
  <a class="tl-card" :href="withBase('/getting-started/overview')">
    <p class="tl-card-title">Getting Started →</p>
    <p class="tl-card-desc">Run locally with Docker Compose in two minutes, deploy on Kubernetes, and connect your model providers.</p>
  </a>
  <a class="tl-card" :href="withBase('/integrations/overview')">
    <p class="tl-card-title">Integrations →</p>
    <p class="tl-card-desc">Connect Claude Code, Codex, OpenCode, pi, and Antigravity to the gateway, and link GitHub and Jira.</p>
  </a>
  <a class="tl-card" :href="withBase('/features/model-gateway')">
    <p class="tl-card-title">Features →</p>
    <p class="tl-card-desc">Learn how protocol translation, session replay studies, cache-aware auto routing, and outcome metrics work.</p>
  </a>
</div>

## Architecture at a Glance

A Tuneloop deployment runs three application components over PostgreSQL and blob storage (a local directory on Docker Compose, or S3 on Kubernetes):

| Component | Language | What it does |
|---|---|---|
| **Gateway** (`tuneloop-gateway`) | Rust | High-throughput, low-latency data plane. Serves Anthropic Messages, OpenAI Responses, and Gemini endpoints, translates across provider wires, runs turn classification and cache-aware routing, and captures full request/response blobs. |
| **Control Plane** | TypeScript / React | Web UI and Fastify API for managing organizations, teams, model providers, gateway keys, routing drafts, session transcripts, PR/ticket attribution, and engineering metrics. |
| **Replay & Grading** (`mining` / `replay`) | Python | Prepares repository snapshots, runs network-isolated sandbox replays (local Docker, Modal, or Kubernetes with gVisor), simulates user turns, mocks external tool dependencies, and grades/judges candidate runs. |

## Two Ways to Start

1. **Import and replay existing local sessions** — Run `docker compose up -d`, open `http://localhost:4400`, and import transcripts already on your machine from Claude Code, Codex, OpenCode, pi, or Antigravity to benchmark new models side by side.
2. **Route live coding-agent traffic** — Connect your model providers (including Claude and ChatGPT subscriptions, AWS Bedrock, Gemini, OpenAI, Anthropic, Fireworks, DeepSeek, or custom gateways), create a gateway key, and point your coding agents at Tuneloop.
