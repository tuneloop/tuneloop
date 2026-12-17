---
title: Jira
---

# Jira Integration

Connect Jira Cloud (`*.atlassian.net`) to enrich ticket keys detected across your coding sessions and pull requests with titles, statuses, story points, assignees, and parent/epic hierarchies — powering **Cost per closed ticket**, **Time to ship**, and **Defect rate**.

::: tip Read-only outbound polling — no bulk dump, no webhooks
Tuneloop never bulk-imports your entire Jira workspace and never writes to Jira. It polls Jira Cloud over outbound HTTPS every 10 minutes strictly for ticket keys referenced by your sessions and PRs (plus closed Bug issues when GitHub is also connected for Defect Rate).
:::

## Prerequisites

- A Tuneloop deployment with `TUNELOOP_CONFIG_KEY` set (encrypts your Jira API token at rest).
- Outbound HTTPS from the Control Plane to `https://<your-site>.atlassian.net` (and `https://api.atlassian.com` if using a scoped service-account token).
- A Jira Cloud account (ideally a dedicated read-only **service account**) with Browse Projects permission on your engineering projects. *(Jira Cloud is supported; Jira Data Center is not currently supported.)*

## Setup Steps

1. Sign in to Atlassian as your service account and create an API token at `https://id.atlassian.com/manage-profile/security/api-tokens`:
   - **Scoped API token (recommended / required for service accounts):** Select **Jira** and grant both `read:jira-work` and `read:jira-user`.
   - **Unscoped API token:** Standard Atlassian API tokens also work.
2. In Tuneloop, open **Settings → Integrations** and fill in the **Jira** card:
   - **Jira Cloud site:** `your-team.atlassian.net`
   - **Atlassian account email:** Email of the account that owns the token
   - **API token:** Paste the token (sealed immediately and never displayed again)
3. Click **Connect Jira**, then **Check connection** to confirm `"Jira connection verified"`.

## How Tickets Link to Sessions

Tickets enter Tuneloop through your actual engineering work:

1. **Deterministic git & PR references (always on):**
   - Ticket keys in commit messages (e.g., `PLAT-142: fix retry backoff`)
   - Ticket keys in pull request titles, branch names (e.g., `plat-142-fix-retry`), or PR commits
2. **LLM session enrichment (optional, off by default):**
   - Enable **Session enrichment** under **Settings → Analysis** and pick a model.
   - During idle passes, Tuneloop evaluates sessions against referenced PR/commit tickets, parent epics, and up to 10 active Jira tickets assigned to the session's owner (matched by sign-in email) while the session ran — catching exploratory or coding sessions where the developer never typed the ticket key into git.

Parents and epics are fetched automatically so **Artifacts → Tickets** renders full epic → story → subtask cost trees.

## Closed Bugs & Defect Rate

When both **GitHub** and **Jira** are connected, Tuneloop also polls closed Jira issues whose issue type matches `Bug` or `Defect` (starting with the past 30 days, then incremental updates every 10 minutes) to trace defects back to introducing pull requests on the **Metrics → Defect rate** view.

## Troubleshooting Sync Messages

- **`Jira refused the email and API token (401)`** — Token expired/revoked, or the email does not match the token's Atlassian account.
- **`The API token is missing a scope`** — Scoped tokens require **both** `read:jira-work` and `read:jira-user`.
- **`Jira refused this account (403)`** — Grant the service account Browse Projects permission on the relevant Jira projects.
