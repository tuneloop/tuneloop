---
title: Sessions & Transcripts
---

# Sessions & Transcripts

The **Sessions** tab lets you search and inspect every coding-agent session across Claude Code, Codex, OpenCode, pi, and Antigravity, whether captured live through the [Model Gateway](/features/model-gateway) or uploaded via local transcript import.

![Tuneloop Sessions browser and turn-by-turn transcript inspection drawer](/images/sessions-drawer.png)

## Capturing vs. Importing Sessions

Sessions enter Tuneloop in two ways:

1. **Live Gateway capture (`Source: Gateway`):** Built automatically by the `sessions` worker from raw request and response blobs captured on the wire. Includes exact provider pricing, per-turn routing decisions, subagent threads, and ongoing updates as sessions continue.
2. **Local transcript import (`Source: Imported`):** Click **Import transcripts** on **Sessions** to generate a short-lived import token (`tl_imp_…`) and `npx` command. Running it on your workstation parses local transcripts (and bundles local git repo commits needed for replay) so you can inspect sessions and launch [Session Replay](/features/session-replay) studies immediately.
   - Imported sessions carry an `Imported` badge and do not inflate live **Gateway → Usage** spend reports. If a live session later continues through the gateway, the gateway capture supersedes the import.

## Filtering & Search

Filter sessions with URL-synced controls:
- **Global scope:** Time window (`7d | 14d | 30d | 90d | All | Custom`), **Team**, and **Person**.
- **Facets & search:** Filter by **Source** (`All | Gateway | Imported`), **Agent**, **Repository**, or full-text search across session titles, opening prompts, and repo names.
- **Artifact drill-ins:** Clicking `{N} →` on any PR or ticket in **Artifacts** or **Metrics** opens **Sessions** filtered to that item, displaying `$X.XX of $Y.YY` (attributed spend on that artifact vs. whole-session spend).

## Session Detail Drawer

Click any row to open the slide-over inspection drawer:

- **Summary tab:** Key session facts (`Started`, `Duration`, `Spend`, `Source`, `Owner`, `Agent`, `Repository`, `Models`, `Tool calls`, `Tokens`) alongside linked **Pull requests** and **Tickets** with status badges and drill-in links.
- **Transcript tab:** Full turn-by-turn conversation between the developer and the agent, including collapsible tool inputs/outputs, shell commands, subagent threads, error indicators, and live instant text search.
- **Files tab:** Summary of `{N} files changed · +A −D` with expandable unified diffs for every file modified during the session.

## Launching a Replay Study from Sessions

Every replayable session row (and the detail drawer header) includes a selection checkbox:
1. Select 1 or more sessions in the **Sessions** table.
2. The table header shows the selected count and total original spend alongside **Try models or routing configs on N sessions →**.
3. Click it to jump straight into **Benchmarks → New study** with those sessions pre-loaded.

## Role-Based Access & Privacy

Session transcripts frequently contain works-in-progress and local debugging context, so visibility follows organization roles (**Settings → People** and **Settings → Teams**):

| Role | Sessions They Can Open |
|---|---|
| **Owner / Admin** | All sessions in the organization (and manages providers, routing, teams, and integrations). |
| **Team Lead** | Their own sessions plus sessions belonging to members of the team they currently lead (along with their team's Artifacts and Metrics). |
| **Member** | Only their own sessions (and their own activity on Artifacts, Metrics, and Benchmarks). |
