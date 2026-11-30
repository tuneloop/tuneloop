# Connecting GitHub and Jira

An organization connects GitHub and Jira in **Settings**. Only owners and
admins can do it.

- **GitHub** gives the pull requests your sessions worked on:
  - their state;
  - their cost on the Artifacts tab;
  - how much of each one an agent wrote;
  - the repo history that Session Replay needs.
- **Jira** gives the tickets those pull requests and commits name their
  titles, statuses, story points and epics.

Both are read-only, and both are read by polling: tuneloop asks GitHub and Jira
every few minutes. Neither sends anything to tuneloop, so a deployment needs
no inbound access from either, only outbound HTTPS to them.

How it works underneath is in [docs/artifacts.md](../docs/artifacts.md).

---

## GitHub

Each organization uses a GitHub App of its own. It is private to one GitHub
account (an organization's or a person's), installed only on the repos you
choose, and read-only:

| Permission | Why |
|---|---|
| Contents: read | The repos' history, for Session Replay and for matching your sessions' code to pull requests |
| Metadata: read | The repos the App reaches |
| Pull requests: read | Each pull request's state, size and commits |

The App subscribes to no events and has no webhook. Only github.com is
supported, not GitHub Enterprise Server.

### What you need

- **A deployment with `TUNELOOP_CONFIG_KEY` set** on the control plane. The
  App's private key is kept encrypted with it.
- **Outbound HTTPS to `github.com` and `api.github.com`,** from the control
  plane and from the mining service.
- **The right role on GitHub.** You must be an owner of the GitHub
  organization the App will belong to, or the setup link below must go to
  someone who is.

### Steps

1. In tuneloop, open **Settings → GitHub**.
2. In **GitHub organization**, enter the GitHub organization the App should
   belong to. Leave it empty to register the App on your personal account.
3. Click **Connect GitHub**.
   - GitHub opens with the App ready to create. Create it there.
   - GitHub then brings you back to tuneloop and sends you to install the App.
4. Install it on the repos your sessions work in. You can add or remove repos
   later on GitHub, under the App's installation settings.
5. Back in **Settings → GitHub**, the panel says **GitHub is connected**, with
   the repos the App reaches.
   - If it says **not installed**, use **Install it**.
   - If someone else installed it from GitHub, click **Check again**.

**Not an owner of the GitHub organization?**
- Click **Make a setup link** and send it to someone who is. They can open it
  without a tuneloop account and register the App for your organization.
- The link works once and lasts a week.
- Making a new one replaces the old one.

On GitHub, someone who isn't an owner may only be able to *request* the
installation. A GitHub owner then approves it. Afterwards, **Check again**
in Settings finds the installation.

### What happens next

- **Within a few minutes,** pull requests are read from GitHub.
  - The panel then shows "Pull requests last updated from GitHub …".
  - The first read goes back 30 days; after that, every 10 minutes.
  - The Artifacts tab's **Pull requests** view fills with the PRs your sessions
    opened, merged or reviewed, with their status and cost.
- **Matching your sessions' code to merged pull requests:**
  - For each session of the last 30 days that ran a shell command or edited a
    file, tuneloop replays it in a sandbox to see what it changed.
  - The lines it changed are matched to the lines of merged pull requests.
  - This gives each PR its **AI %**, and links sessions to PRs their developer
    opened by hand.
  - It needs a sandbox setup (the **Sandboxes** panel on the **Session
    Replay** tab). It runs only on sandboxes no study is waiting for, and a
    running one gives way when a study needs its sandbox.
- **Older sessions need nothing more.** Every session's PR links, from the
  `gh pr` commands and GitHub tools it ran, are already worked out. They show
  once their repos are reached.

### Who your commits are

Pull requests are matched to people by the email on their commits, which is
assumed to be their sign-in email.

Someone who commits under another email, or wants to be matched by their
GitHub username, sets **Commit email or GitHub username** under **Settings →
Your account**. Their pull requests are matched again once they save it.

### Disconnecting

**Disconnect** in Settings forgets the App in tuneloop. To remove it from
GitHub too, delete it there, under the account's Developer settings → GitHub
Apps. Pull requests already read stay on the Artifacts tab.

### If something goes wrong

The panel shows the last error from reading GitHub, for example:

- **"GitHub refused to list the pull requests of acme/widgets (403)":** the App
  isn't installed on that repo any more, or its permissions were changed on
  GitHub.
- **"GitHub refused an installation token (401)":** the App was deleted on
  GitHub, or its installation removed. Install it again, or disconnect and
  connect again.
- **"Only the 5000 most recently updated pull requests of acme/widgets were
  read; older ones were left out.":** more pull requests changed in one window
  than a read takes in. The newest are kept.

---

## Jira

Tickets come from your sessions and pull requests, not from a Jira sync:

- a key in a commit message (`AL-142: fix the retry`);
- a key in a pull request's title, branch or commits.

Without Jira connected, those tickets show with their key only, and their cost
where a pull request names them. Connecting Jira gives them their titles,
statuses, story points, assignees and epics, and gives the Artifacts tab its
**Cost per closed Jira item**.

Only Jira Cloud (`*.atlassian.net`) is supported, not Jira Data Center.

### What you need

- **A deployment with `TUNELOOP_CONFIG_KEY` set** on the control plane. The
  API token is kept encrypted with it.
- **Outbound HTTPS** from the control plane to your `atlassian.net` site.
- **A Jira account that can browse the projects your tickets are in,** and an
  API token for it.
  - A service account is best, so the connection keeps working when people
    leave.
  - Read access is enough: tuneloop never writes to Jira.
- **Outbound HTTPS to `api.atlassian.com`** as well, if the token has scopes.
  Atlassian takes a token with scopes only through its API, not at your site.

### Steps

1. Sign in to Atlassian as that account and create an API token at
   <https://id.atlassian.com/manage-profile/security/api-tokens>. Either kind
   works:
   - **Create API token with scopes** (a service account's token must have
     them): choose Jira, and the scopes `read:jira-work` and `read:jira-user`;
   - **Create API token**, without scopes.
2. In tuneloop, open **Settings → Jira** and fill in:
   - **Jira site:** `your-team.atlassian.net`;
   - **Email:** the email of the Atlassian account the token belongs to;
   - **API token:** the token. It is kept encrypted and never shown again.
3. Click **Connect Jira**, then **Check connection**. It should say "Jira
   accepted the email and token".

### What happens next

- **Within a few minutes,** every ticket already found is read from Jira,
  however old.
  - The panel then shows "Tickets last updated from Jira …".
  - Their parents and epics are read too, so the Tickets view becomes a tree.
- **Every 10 minutes after that,** tickets Jira changed are read again. A
  ticket reopened in Jira reopens here, and one moved out of its epic leaves it.
- **A key Jira won't show stays,** with its links, showing its key alone as it
  would without Jira. It is asked about again a day later. That covers a typo,
  a lookalike such as `UTF-8`, another tracker's key, and a ticket in a project
  the account can't browse.
- **No session needs reprocessing.** Their ticket keys were already found.

### Changing or disconnecting

- **Change** asks for all three fields again. A new site never gets the old
  token.
- **Disconnect** stops the updates. Tickets already read stay as they were.

### If something goes wrong

The panel shows the last error from reading Jira, for example:

- **"Jira refused the email and API token (401)":** the token was revoked,
  expired or mistyped, or the email isn't the token's account. Make a new
  token.
- **"The API token is missing a scope":** a token with scopes needs both
  `read:jira-work` and `read:jira-user`. Make a new one with both.
- **"Jira refused this account (403)":** the account can't browse the projects
  your tickets are in.
- **"No Jira site answered at this address (404)":** check the site.
- **"Jira asked for fewer requests (429)":** Jira is limiting the account. It
  is tried again shortly.
