---
title: Spend Attribution
---

# Spend Attribution

Token graphs and per-key API bills measure *activity*, not *output*. Once [GitHub](/integrations/github) and [Jira](/integrations/jira) are connected, Tuneloop links coding sessions directly to the **pull requests**, **tickets**, and **epics** they produced — visible on both the **Artifacts** tab and **Metrics → Cost per shipped artifact**.

## How Sessions Link to Pull Requests

Tuneloop combines deterministic action detection with code-level diff matching so PRs are linked regardless of whether the agent or the human opened the PR:

| Link Method | How It Works |
|---|---|
| **PR created / merged by agent** | High-confidence link when the session executes `gh pr create`, `gh pr merge`, or equivalent GitHub MCP tool calls. |
| **PR reviewed by agent** | Linked when the session runs `gh pr review`, submits a review via MCP, or (when optional **Session enrichment** is enabled) inspects a PR diff during a review session. |
| **Line-level content match** | When an agent writes code locally and the developer later pushes and opens the PR manually, Tuneloop reconstructs the session's net lines in an idle replay sandbox and matches them against merged PR diffs to establish provenance and attribute cost. |

## How Sessions Link to Tickets & Epics

Tickets appear on **Artifacts → Tickets** strictly when referenced by your sessions or linked PRs (never via a noisy full-Jira import):

- **Direct git & PR keys:** Jira issue keys found in commit messages (`PLAT-230: ...`), branch names (`plat-230-postgres-upgrade`), or linked PR titles and commits.
- **Optional LLM session enrichment (`Settings → Analysis`):** Matches untagged sessions against tickets named in related commits/PRs and up to 10 active tickets assigned to the session owner while the session ran.
- **Automatic epic trees:** Tuneloop fetches parent issues and epics from Jira automatically, rendering expandable epic → story → subtask hierarchies with rolled-up spend and session counts.

## Block-Level Cost Partitioning (No Double-Counting)

Developers frequently work on more than one PR or ticket inside a single long-lived terminal session. Charging the entire session's cost to every touched PR would double-count spend; charging it all to the first PR would misattribute later work.

Tuneloop partitions each session into deterministic **work blocks** at natural boundaries (commits, PR creations/merges, ticket transitions, and distinct task boundaries). Each block's token spend is charged to the specific artifact it advanced, ensuring artifact costs reconcile cleanly without double-counting.

## Team Attribution: The Spender Rule

Teams are managed under **Settings → Teams** with **dated memberships** (moving a developer to a new team applies from that date forward without rewriting their previous team's historical spend or metrics).

Tuneloop applies a single consistent attribution rule everywhere — **the spender rule**:
- Spend always belongs to the team of the session that spent it.
- If a developer on Team B reviews a PR opened by Team A, Team A's metrics reflect Team A's spend on that PR while Team B's review spend is accounted to Team B.
- On the **Artifacts** tab, filtering by a team displays both each artifact's **whole cost** across the organization and that **team's share**, alongside a `{N} →` drill-in link that opens **Sessions** showing exact `$X.XX of $Y.YY` attributed vs. total session spend.

## Reconciling 100% of Session Spend

Not every coding session results in a merged PR or closed ticket. On **Metrics → Cost per shipped artifact**, the **Session spend by outcome** chart accounts for 100% of non-synthetic developer session spend in the selected time window (reconciling directly with **Gateway → Usage**) across three plain-language bands:

1. **Shipped** — Spend attributed to merged pull requests or closed/done tickets.
2. **Open / unmerged** — Spend on currently open PRs/tickets, or closed-unmerged PRs and `Won't do` tickets.
3. **Unlinked sessions** — Exploratory Q&A, research, prototypes, or debugging sessions not tied to a PR or ticket.
