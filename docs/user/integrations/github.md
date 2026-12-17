---
title: GitHub
---

# GitHub Integration

Connecting GitHub unlocks pull request state tracking, **Cost per merged PR**, **Time to ship**, **Defect rate** (with Jira), and live repository mirroring for [Session Replay](/features/session-replay).

::: tip Read-only outbound polling — no webhooks required
Tuneloop connects via a private, read-only **GitHub App** created in your own GitHub organization and polls GitHub every 10 minutes over outbound HTTPS (`github.com` and `api.github.com`). No webhooks are configured, so you never need to open inbound firewall ports to your Tuneloop cluster.
:::

## Permissions Used

The auto-configured GitHub App requests three read-only permissions on the repositories you select (currently supported on `github.com`):

| Permission | Why Tuneloop reads it |
|---|---|
| **Contents: Read** | Mirrors git history for Session Replay, matches session-authored code lines to merged PRs, and runs `git blame` to trace bug fixes back to introducing PRs. |
| **Pull requests: Read** | Tracks PR lifecycle (open, merged, closed), line counts, authors, and commit SHAs. |
| **Metadata: Read** | Lists the repositories the App installation is authorized to access. |

## Setup Steps

You need owner or admin permissions in Tuneloop (**Settings → Integrations**):

1. Open **Settings → Integrations** and locate the **GitHub** card.
2. Enter your **GitHub organization** name (or leave blank to register the App under your personal GitHub account).
3. Click **Connect GitHub**:
   - GitHub opens with the App manifest pre-filled. Create the App.
   - GitHub redirects back to Tuneloop and prompts you to **Install** the App.
4. Select the repositories your team works in and complete installation.
5. Back in Tuneloop, the panel displays **GitHub is connected** along with the list of accessible repositories.

### Not a GitHub Organization Owner?

If you are a Tuneloop admin without owner permissions on your GitHub organization:
1. Click **Create setup link** in the GitHub panel and send the one-time URL (valid for 7 days) to a GitHub org owner.
2. They can register and install the App directly without needing a Tuneloop login.
3. Once installed, click **Refresh** in **Settings → Integrations**.

## What Happens After Connecting

1. **Immediate PR sync:** Within a few minutes, Tuneloop syncs the last 30 days of pull requests across connected repositories (and polls updates every 10 minutes thereafter). Sessions that ran `gh pr` commands or GitHub MCP tools link immediately on the **Artifacts** tab.
2. **Line-level content matching:** When developers use a coding agent to write code and then open the PR manually in their browser or terminal, Tuneloop still links the session and attributes its spend. Using idle replay sandboxes (configured on **Benchmarks**), Tuneloop reconstructs recent file-editing sessions, diffs their net changes against merged PRs, and links matching sessions automatically (yielding immediately whenever a live replay study needs sandbox capacity).

## Matching Developer Commit Identities

Tuneloop matches PR authors to Tuneloop users via their commit email (defaulting to their Tuneloop sign-in email). If a developer commits using a different email address or GitHub `noreply` handle, they can set **Commit email or GitHub username** under **Settings → Your account** to re-match their historical PRs immediately.

## Troubleshooting Sync Messages

- **`GitHub refused to list the pull requests of <owner/repo> (403)`** — The App was uninstalled from that repository or its permissions were modified on GitHub. Check **Manage repositories**.
- **`GitHub refused an installation token (401)`** — The GitHub App or installation was deleted on GitHub. Disconnect and reconnect in **Settings → Integrations**.
