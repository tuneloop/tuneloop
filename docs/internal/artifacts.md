# Artifacts: PRs, tickets and what they cost

The plan of record for linking sessions to the PRs and Jira tickets they
worked on, the Artifacts tab, and cost per artifact: E4 in
[session-analytics.md](session-analytics.md), less its webhooks, with E6's line
matching brought forward onto the session replay's reference. Decided in the
discussion of 2026-11-28.

Status (2026-12-11): built (PR #245, merged 2026-11-29) and deployed to
`tuneloop-router`, with the fixes its deploy turned up (#248, merged
2026-11-30). Since then:
- #249 (AL-313): a background-task notification is never a prompt.
- #250: Jira signed in to first, tickets it won't show kept, scoped tokens
  taken (§7).
- #251: the list's numbers computed in one pass.
- #252 (AL-308): the LLM layers (§13).
- #253: a PR's lines credited only to a session that wrote them (§6), and
  references past 30 days for a session that opened a PR merged after it
  started (§2).
- #254: AI% no longer shown or served (§6).
- #260 (AL-311): unconverted spend, on the Metrics tab
  ([metrics.md](metrics.md) §4).
- #289 (AL-330, merged 2026-12-07): the tab's UX, in
  [artifacts-ux.md](artifacts-ux.md).
- #296 (merged 2026-12-07): Settings split into sub-tabs. The GitHub and
  Jira panels are under Settings → Integrations, and §13's switch under
  Settings → Analysis.

Every piece in §3–8 is in, with these changes from the plan as first
written:
- **Each assistant reply names the request it answers** (`requestId`, parse
  version 9), so a request's cost lands in its reply's block exactly. The bump
  rebuilds every session once.
- **One reconcile rule, in a view** (`block_artifacts_resolved`, migration
  071). Ticket block rows are derived there from PR block rows and
  `pr_ticket`, never stored.
- **The polls claim organizations as rows** (`github_polls`;
  `org_jira.claimed_at`), so two control planes never poll one site at once.
- **Step 1 was measured from prod's existing references** rather than by
  making new ones (§12).
- **Step 8, parity (2026-11-29), for tool-call PR links:**
  - 66 sessions are in both the enterprise prod dump and prod capture. For
    those, the analysis loop's links were set against enterprise's
    `outcomes-git` links.
  - 22 agree, and the analysis loop has none that enterprise lacks.
  - Enterprise has 17 more. All come from sessions that began in July to
    September.
  - **Corrected 2026-11-30:** what capture holds of those sessions isn't a
    later resumption, as first written, but enterprise's task replays of
    them, run through the gateway on 9–22 October under the same ids and not
    marked synthetic.
    - A replay re-runs a transcript's calls, so its links match enterprise's
      only where it reached the same `gh pr create`. The 22 that agree say
      less about capture than they seemed to.
    - The same replays make 6 of prod's 196 `created` links point at PRs
      opened months before, and charge replay spend to them.
    - 2026-11-04's decision not to mark past replays synthetic stands for now.
  - Content match was not compared: that needs references for those sessions.
  - The dump also holds 96 links from a `demo-boost` producer, left out.

Paths below that start `packages/` or `apps/` are in
`~/projects/tuneloop-enterprise`. How an organization connects GitHub and Jira
is in [github.md](../user/integrations/github.md) and [jira.md](../user/integrations/jira.md).

## 1. What this is

- Every session is linked to the PRs and Jira tickets it worked on. Each PR
  and ticket is charged with the spend of the blocks of sessions that
  produced it.
- The Artifacts tab lists PRs and tickets with their sessions and cost. The
  headline numbers, cost per merged PR and cost per done ticket, are on the
  Metrics tab ([metrics.md](metrics.md) §4, `/api/metrics/cost-artifact`).
  `/api/artifacts/summary` still serves them, and nothing in the UI calls
  it.
- **Ported from enterprise:**
  - its block partition (`packages/core/src/core/blocks.ts`);
  - its PR links from tool calls (`processors/github-pr.ts`,
    `processors/outcomes-git.ts`);
  - its content-match attribution (`apps/worker/src/pr-attribution.ts`,
    `packages/store/src/pr-attribution.ts`, design in
    `docs/plans/pr-attribution.md`);
  - its cost queries (`artifactList` and `costPerArtifact` in
    `packages/store/src/store.ts`).
  - The numbers are computed exactly as enterprise computes them. Its code
    is ported, not re-derived.
- **Ours, not enterprise's:**
  - What a session changed comes from its replay's reference
    ([studies.md](studies.md), "The session's reference"), not from the
    inputs of its edit tools. That counts shell edits, worktrees and other
    repos.
  - GitHub and Jira are polled. Neither sends us webhooks.

## 2. Decisions

All made on 2026-11-28.

### Integrations

- **No webhooks, from GitHub or from Jira.**
  - A deployment may sit in a VPC, and either would need inbound access to
    it. Both are polled instead, outbound.
  - What that costs is one poll interval's lag on a PR's or a ticket's
    state, and nothing else:
    - enterprise's Jira webhook only updated tickets it already held, and
      never created one;
    - enterprise also fetched a PR's state when it analysed a session.
  - So this work brings no events to queue either (session-analytics.md,
    open decision 8). Work is rows claimed with a lease, as everywhere else.
- **The GitHub App we already register is enough.** It has `contents: read`,
  `metadata: read` and `pull_requests: read`. No new permission and no
  webhook.
- **Jira Cloud first, one site per organization.**
  - A service account's email and API token, sealed under the organization
    as provider credentials are.
  - Data Center comes later. The client is written so that it is an auth
    header and an API path away.
- **No Linear.**

### Links

- **PR links come from tool calls and from content match,** as in enterprise.
  - Tool calls: `gh pr create`, `merge` and `review`, and the GitHub MCP
    pull-request tools.
  - Reading a PR (`gh pr view`, a pasted link) is not a link. Enterprise
    left reads to its LLM step, which is not ported (§11).
- **Content match keeps enterprise's committer scoping.**
  - A PR's candidates are the sessions of its author and committers.
  - Without it, a session's lines would be tried against far too many PRs.
  - Our own PRs are nearly all one person's, so precision without scoping
    could not be measured on them anyway.
  - A committer is matched to a user by the session owner's sign-in email. A
    profile field overrides it (§6).
- **Tickets, for now, come only from explicit mentions in PRs and commits:**
  - a key in a PR's title, head branch or commit messages;
  - a key in a session's own commit messages or `gh pr create --title`.
  - Enterprise's LLM layers came next (§13, AL-308). Its other ticket
    evidence is still to come (§11, AL-307).
- **No links added or removed by hand yet.**
- **PRs in repos the App can't reach are dropped.** That covers open source,
  personal repos and other organizations' repos.

### Cost

- **A PR's or ticket's cost is enterprise's:**
  - the distinct model calls in the blocks charged to it, summed;
  - for a ticket, over its subtree.
  - Its production blocks and the blocks that reviewed it count alike.
- **A model call's cost is what the gateway recorded** (`requests.cost_usd`).
  - Imported sessions count, at the cost the import estimated for them.
    Their share is marked as estimated.
  - Synthetic sessions are left out (`sessions.synthetic`), as E4 already
    says.
- **A side call goes to the block that was running when it was made.**
- **When two sources charge the same block, enterprise's ranking decides.**
  - Content match beats an explicit review, which beats the tool-call fill.
  - A tie goes to the lower PR number.
  - The rule is applied in one place (§3), not by each writer.
- **No unconverted-spend view here.** It was built on the Metrics tab
  instead (AL-311, #260; [metrics.md](metrics.md) §4).

### Who sees what

- **Owners and admins see every artifact,** or pick a team's.
- **A member sees the artifacts their own sessions link to,** and a team
  lead their team's.
  - Enterprise's tab is unscoped. This follows our Sessions tab instead.
  - An owner's or admin's numbers are enterprise's exactly.
- **Revised 2026-12-01 ([metrics.md](metrics.md) §3):** every row shows its
  whole cost, whoever is looking. Under a team or a member's own view, a
  second column shows that scope's share, which is what the headline counts.
  Until then a member's cost column was their slice alone.

### References

- **Every session gets a reference,** not only one a study keeps, once the
  organization has its GitHub App installed. Content match, which reads
  references, needs the App's pull requests; without it a reference would
  spend a sandbox (in local onboarding, often the laptop's only one) for
  nothing but a study's prep, which makes its own (2026-11-29).
  - Filtering on edit-tool calls would miss sessions that edited only
    through the shell.
  - The only sessions skipped are those with no shell, program or edit call
    at all, since they cannot change a file.
  - On connecting GitHub, references go back 30 days, and further for a
    session that opened a PR merged after it started: content match credits
    a PR's lines only to a session that wrote them (§6), so the one that
    opened it needs a reference whatever its age.
  - A session that resumes gets a new reference once it is idle again, since
    a reference covers the whole session.
- **A reference-only prep is the session snapshot and the replay.**
  Classifying calls, the draft and the decision list are not needed for a
  patch, so no mining-model calls are made and no mining model need be
  chosen.
- **References use only idle sandbox capacity, and give way to studies.**
  - A reference starts only while the organization has a sandbox to spare
    and no study is waiting for one.
  - One already running stops for a study that comes to wait for its
    sandbox: at its next claim renewal (every minute) its sandbox is closed
    under the replay, and the claim goes back unspent, to be made later.
    The session snapshot it was building is let finish, for the study's
    prep to reuse.
  - On Docker, no reference starts while a study's repo image is being
    worked out or built, since those builds share the one machine and run
    outside the cap.
  - Added 2026-11-29, so that local onboarding's first study is never held
    up behind references.
- **A session without a reference gets tool-call links only.** This covers no
  sandbox provider, a repo the mirror doesn't hold, or a failed prep. An
  edit-tool fallback is added only if such sessions turn out to be many.

## 3. Blocks and cost (control plane)

A new loop in the control plane, `analysis-loop.ts` beside the import loop.
It runs there because the ported code is TypeScript.

- **What it claims.**
  - A session whose analysis is behind its rebuild, or behind
    `ANALYSIS_VERSION`, claimed under a lease as `router sessions` claims
    one.
  - Synthetic sessions are skipped.
- **Usage rows: one per model call in the session.** This is enterprise's
  `usage_facts`.
  - A captured session's rows are its `requests`. Their costs then sum to
    `sessions.cost_usd`, which is the invariant enterprise relies on: blocks
    partition every dollar.
  - An imported session has no requests. Its rows are its document's replies,
    at their estimated cost.
- **Blocks: `core/blocks.ts`, ported whole.**
  - `deterministicBlocks` and `boundaryKind`. That includes the
    ticket-create and ticket-transition boundaries (`ticketBoundaryKind`
    from `jira-ticket.ts`), so porting the rest of the ticket evidence later
    doesn't move block numbers.
  - `blockMembership`.
  - A real user turn is decided by the rule the Sessions drawer already
    uses.
  - A subagent's calls roll up to the block of the call that spawned it
    (the document's `subagents[].toolUseId`).
  - A request the document doesn't place (a side call, a reply the client
    dropped, one never answered) goes to the main thread's block running at
    its time.
- **Tables, gateway ledger, all with `org_id`:** `usage_facts`, `blocks`,
  `block_usage`, `block_tool` (each call's block) and `artifacts`, plus:
  - `session_artifacts` and `block_artifacts`, whose rows carry their
    producer and source;
  - `pr_ticket` (a PR's tickets, §7).
  - In the gateway ledger because both the control plane and the mining
    service write them, as `sessions` is.
  - An artifact's id is unique per organization: `pr:owner/repo:N`,
    `jira:KEY`.
- **PR links from tool calls: `parsePrRefs` and `outcomes-git`, ported
  exactly.**
  - A create or merge is a `created` link (explicit). A `gh pr review` or
    MCP review is a `reviewed` link, with its verdict.
  - Blocks are backward-filled to the next create or merge (`contributed`)
    or review (`reviewed`). Blocks after the session's last PR event are
    charged to no PR.
- **One reconcile rule.**
  - Both writers insert their own block rows, each deleting only its own.
  - A view picks each block's PR by enterprise's ranks: content match 4,
    explicit review 3, tool-call fill 1; ties to the lower PR number. This
    is `packages/store/src/block-reconcile.ts`'s rule, written once in SQL.
  - Enterprise's rank 2, its derived reviews, is the idle pass's (§13).
  - Every cost query reads through the view.
- **Ticket keys from the session's own commits.**
  - Ported from `parseKeySightings` in `jira-ticket.ts`:
    - the commit-message forms: `-m`, `-F -` with a heredoc the commit owns,
      and `printf | git commit`;
    - `gh pr create --title`;
    - `ISSUE_KEY_SCAN` and `LOOKALIKE_PROJECTS`.
  - Each is a `contributed` link (derived, confidence 0.4), as enterprise
    writes a sighting. Being a link, not a block charge, it adds no cost
    (§7).

## 4. GitHub: the PR record (control plane)

- **A poll per organization with an installation,** every 10 minutes, tuned
  by a setting.
  - The repos come from `GET /installation/repositories`.
  - Each repo's PRs come from `GET /repos/{o}/{r}/pulls?state=all&sort=updated&direction=desc`,
    paged back to the last poll. The first poll goes back 30 days.
- **`pull_requests`: enterprise's 014, with `org_id`.**
  - State is open, merged or closed, merged meaning closed with `merged_at`
    set.
  - Also kept: draft, author login, head and base branch, the base commit
    (`base_sha`, migration 072, #248), and opened, merged and closed times.
  - `updated_at` guards against an older page overwriting a newer one.
- **More for a PR that is an artifact:**
  - `GET /pulls/{n}`, for additions and deletions, which give its
    complexity pill;
  - `GET /pulls/{n}/commits`, for its commit messages (ticket keys, §7) and
    its committers (§6).
- **The `artifacts` row is kept current from it,** as enterprise's
  `applyPrWebhookUpdate` kept it from the webhook.
- **Settings shows when the poll last ran.**

## 5. What a session changed: a reference for every session (mining service)

### Each line's step

- **The driver already writes each checkout's tree after every step.**
  - `Trees.changed` (`mining/src/tuneloop_mining/driver.py`) uses a scratch
    index (`git add -A`, `write-tree`) and then
    `diff-tree --name-status` from the previous tree.
  - The same diff with `-p --unified=0` gives each step's set of line edits:
    side (added or removed), repo, repo-relative path, and a hash of the
    normalized line.
- **File-tool steps get a diff of their own.**
  - Today an Edit, Write or patch step's change is taken into the diff
    before the next shell command and discarded.
  - `trees.changed()` is run after those steps too.
  - The tree diff is used rather than the call's `new_string`, since a misfit
    edit lands differently from how it was written.
- **Steps that only move content git already holds are not candidates:**
  checkout and switch, stash, reset, restore, merge, rebase, pull,
  cherry-pick, and the driver's own moves and worktree removals.
  - Their diffs are still taken, so the next step's diff starts from the
    right content.
  - So a line git moved (a cherry-pick, a stash pop, a rebase) points to the
    step that first wrote it, on whatever branch.
- **At the end, each line of each patch gets the latest such step** with the
  same side, repo, path and hash.
  - Lines are keyed by repo, not by checkout, so a line written in a
    worktree and cherry-picked elsewhere still matches.
  - Copies are counted. Two copies of `return err` written by two steps go
    one to each, newest first.
  - A line with no such step has no step: git brought it in (a pull, a
    merge, a checkout of someone's branch), or the replay found it already
    there. Content match leaves it out (§6).
- **Normalization is enterprise's** (`meaningful()` in
  `packages/core/src/attribution/authored-lines.ts`): whitespace collapsed,
  and blank and bracket-only lines dropped.
  - `GENERATED_FILES` and the generated-code patterns are excluded.
  - A PR's lines are hashed the same way.
- **A formatter's step** (`cargo fmt`, `prettier --write`) owns the lines it
  rewrote. That is usually the block of the edits it reformatted.

### The reference-only prep

- **The session snapshot, then the reference** (`study/prep.py`'s
  `reference`), as a study's prep makes them, with nothing else.
  - The gitignored files the session read whole, which the replay lays in
    first (AL-235), are read from the document's own reads. Today
    `prep_one` takes them from the draft.
- **Claimed under a lease.**
  - Newest session first.
  - Only when the organization's sandbox cap has room and no study prep or
    run is waiting.
- **Its own version, `REFERENCE_VERSION`,** separate from the prep's.
  - Today a reference is keyed by its study prep's version, so any prep
    change would remake every session's reference.
  - A study's prep reuses a current reference instead of making one.
- **Stored in two tables.**
  - `session_references`: the patches, flags and summary as
    `session_prep.reference` keeps them, the step log, what rebuild it was
    made from, and the claim's state.
  - `session_reference_lines`: one row per patch line, with its repo,
    repo-relative path, side, line hash, and its step's call id and time.
    This is enterprise's `session_authored_lines`, filled from the reference.
- **Flags are kept and never drop a reference.** A misfit or diverged step
  under-credits: its lines won't match a PR exactly.

## 6. Content match (mining service)

`apps/worker/src/pr-attribution.ts` and `packages/store/src/pr-attribution.ts`,
ported, with `session_reference_lines` in place of `session_authored_lines`.
It runs in the mining service, which holds both the references and the
mirror.

- **When a PR is due:**
  - when it newly merges;
  - when a merged PR has a candidate whose reference changed since the PR
    was matched, and that candidate's session started before the merge;
  - when `ATTRIBUTION_VERSION` changes.
- **Candidates:** the sessions of the PR's resolved author and committers
  that have a reference in its repo.
- **The PR's side comes from the mirror,** not the App API: the three-dot
  diff of its head against its base, with the base's blobs.
  - The mirror already fetches `refs/pull/*`. It reads every base blob in
    one call and follows renames, where enterprise fetches each file's base
    from the API and degrades a renamed one; and GitHub refuses the diff of
    a very large PR, which the mirror doesn't.
  - The base is the PR's `base.sha` as GitHub records it, as enterprise's
    is: the base branch's tip as the PR merged. With none recorded, it is
    the base branch as the PR opened, and the result is marked degraded.
- **The rules are enterprise's,** with two differences below:
  - only lines new against the base count, matched exactly;
  - a line's step must come before the merge;
  - each line goes to one session: the PR author's first, then the earliest
    edit, then the session id;
  - a session needs 3 assigned lines (`MIN_MATCHED`), pruned and reassigned
    until stable;
  - an inferred link needs a 10% share (`CONF_THRESHOLD`), while a session
    linked by a tool call keeps any share.
  - A line's time is that of the step that last wrote it, where
    enterprise's index took the first.
  - Only a line one of the session's own steps wrote is a candidate. A line
    git brought in would take the session's start as its time (enterprise's
    fallback, kept for a step with no time), and so beat its real author's
    edit: a session that pulled `main` won the lines of PRs merged into it.
    Enterprise's lines came from its edit hook, so nearly all had a time of
    their own.
- **What it writes:**
  - `pr_attribution_lines`, each PR line and the session it went to, and
    `pr_attributions`, the PR's line counts (all and credited, added and
    removed). Defect rate reads them ([metrics.md](metrics.md) §6): for the
    session that wrote a bug's origin, and for a PR's agent. No AI% is shown
    or served (#254), since nearly every PR is agent-written and the figure
    invites scrutiny without adding much (2026-12-01).
  - a session link, `edited`, derived, with the session's share as its
    confidence (the share gates the link; it isn't shown);
  - block rows by enterprise's cluster rule (`attributeBlocks`). Each
    session's matched blocks are split into runs wherever the gap between
    them exceeds max(2, ⌈total blocks × 0.1⌉). The run with the most matched
    blocks wins (the earliest on ties), and its whole span is charged, at
    rank 4.

### Committer → user

Enterprise tries four things in order: a GitHub login, a git identity, the
sign-in email, and the login in a GitHub noreply address. It filled the first
two from a settings field and from its upload hook. We have neither, so:

- **By default, a commit's author email is matched to the sign-in email of
  the user who owns the session.**
- **A profile field overrides it:** the email or GitHub username the user
  commits under, used in place of the sign-in email.
  - A username also matches GitHub's noreply addresses
    (`12345+login@users.noreply.github.com`) and the login GitHub resolves
    for a commit.
- **A committer nobody resolves adds no candidates.** That under-claims,
  as enterprise does. Someone who commits under a personal email gets no
  content-match credit until they set the field.

## 7. Jira (control plane)

- **Settings → Integrations → Jira:** the site URL, the service account's
  email and API token, and a connection check.
  - The token may have scopes or not. One without signs in at the site. One
    with scopes, which a service account's must have, works only through
    Atlassian's API (`api.atlassian.com/ex/jira/<cloudId>`), and needs
    `read:jira-work` and `read:jira-user`. The site's public tenant lookup
    (`/_edge/tenant_info`) gives the cloud id.
  - `org_jira` goes in the control-plane ledger beside the credentials,
    since only the control plane reads it.
  - Settings shows when the poll last ran.
- **The client is `packages/core/src/jira/gateway.ts`, ported:**
  - Basic auth;
  - `issuesByKeys` through `/rest/api/3/search/jql`, 100 keys at a time,
    and `issue()`;
  - a 404 recorded in `jira_missing_keys` and asked about again after a day
    (enterprise: 30);
  - one retry on a 429.
  - Also ported: `parseJiraIssue`, `normalizeJiraState` with
    `NEGATIVE_OUTCOMES`, and the climb to parents and epics
    (`jira/ancestors.ts`, up to 5 rungs).
- **Fetch and poll.**
  - Each pass signs in first: at the site, then, on a 401, through Atlassian's
    API. A token neither takes stops the pass with its reason, before anything
    is read.
    - Added after 2026-11-30, when a token with scopes saved against the site
      had every issue answer 404, and the poll dropped all 107 tickets of one
      organization, with their links.
  - A key is fetched when it is first linked.
  - Every 10 minutes, linked tickets updated since the last poll are read
    again (`key in (…) AND updated >= …`).
  - As enterprise's authoritative path allows, status may move backwards,
    and a reopen clears `completed_at`.
  - A key Jira won't show is kept, its key alone, as without Jira. Jira
    answers 404 alike for a key it doesn't know and one this account can't
    see, so a 404 is no reason to drop anything. Enterprise dropped such a
    key with its links.
    - Choosing a PR's ticket, a key Jira answered 404 for within the day loses
      to any other the PR names.
- **A ticket is a `jira:KEY` artifact** with its parent as
  `parent_artifact_id`.
- **A PR's ticket, for now.** It is the key in the PR's title, else in its
  head branch, else the key its commit messages name most.
  - This is a first-version simplification, not a rule. It keeps
    enterprise's rule of at most one ticket per block without deciding yet
    how a PR's blocks are shared among several tickets.
  - A PR can fix several tickets, so `pr_ticket` holds any number of
    tickets per PR, and nothing downstream assumes one. The follow-on that
    names them all (§11) decides the sharing.
- **A ticket's block rows are its PRs' block rows,** from every session.
  - Ticket cost is then enterprise's ticket query, unchanged: the subtree's
    distinct model calls.
  - What changes when the LLM layer is ported is where those rows come from,
    not the query. Since §13, a block no PR's ticket reached can also be
    charged to a ticket directly.
- **A ticket named only in a session's commits** is linked to that session
  but charged nothing. Enterprise's Tickets view lists it as "not measured"
  and hides such tickets by default.

## 8. The Artifacts tab

Enterprise's `apps/server/src/client/artifacts.ts` and `ticket-table.ts`,
rewritten in the control plane's React app. The server queries are ported
from `artifactList` and `costPerArtifact`. The tab's layout, since AL-330
(#289, merged 2026-12-07), is in [artifacts-ux.md](artifacts-ux.md).

- **PRs and tickets, each with its sessions and cost.** Tickets are the
  epic → story → subtask tree, and a ticket's drill-in covers its subtree.
- **Tickets charged nothing** ("not measured", §7) are hidden by default,
  with a toggle.
- **"Sessions →"** opens the Sessions tab filtered to the artifact's
  sessions, each with what it spent on the artifact. Enterprise's drill-in
  lists the sessions with blocks charged to it; since AL-330 it also lists
  those only linked to it, so both tabs list the same sessions.
- **The window:** the last 30 days by default (14 until AL-330). A merged
  or closed item is listed by when it merged or closed; since AL-330, an
  open one is listed too, by its latest session activity, else its
  creation.
- **The headline numbers** left the tab on 2026-12-01 for the Metrics tab
  (§1):
  - cost per merged PR (`costPerArtifact('pr')`): the merged PRs with a
    session link, and the distinct model calls charged to them;
  - cost per done ticket (`costPerArtifact('ticket')`): done tickets at
    every level.
- **The session drawer** shows its PRs and tickets as chips, without
  enterprise's add and remove buttons.
- **Without the GitHub App** the PRs view is empty, since every PR is in a
  repo it doesn't reach, and it says so: owners and admins are offered
  "Connect GitHub", members told an owner or admin can.
- **Scoping is §2's** "who sees what".
- **The UI wording is agreed as a table** before the PR that adds the tab.

## 9. Order of work

Each step is a PR, except the first.

1. **Measure on a prod sample** (approved 2026-11-28).
   - Make references for about 30 sessions from the last 30 days, each of
     which created a PR in a repo the App reaches, using the existing
     snapshot and reference steps without the rest of the prep.
   - Record per session: time and sandbox cost, failures and flags, and how
     much of its explicitly linked PR's lines its reference holds.
   - Results are in §12.
2. **The analysis loop, without network calls** (control plane):
   - usage rows;
   - blocks;
   - tool-call PR links and the reconcile view;
   - ticket keys from commits.
3. **The GitHub poll** (control plane).
4. **The PRs view, its headline number, the drawer's chips and the
   drill-in** (control plane).
5. **Per-step lines and line provenance in the driver; references for every
   session; a study's prep reusing them** (mining service).
6. **The profile field, then content match** (control plane, then
   mining service).
7. **Jira:**
   - the connection, the client and the poll;
   - PR tickets and ticket block rows;
   - the Tickets view and its headline number.
8. **Parity against the enterprise prod dump.**

Steps 5 and 6 can run beside 2–4. Step 7 needs 2 and 3.

## 10. Exit

- **A session that runs `gh pr create`** shows that PR on the PRs view
  within the idle timeout plus one analysis pass, charged with the blocks up
  to the create.
- **A PR merged on GitHub** reads merged within one poll interval.
- **A session whose edits were all made by `python3 - <<EOF` scripts,** and
  whose developer opened its PR by hand, is linked to that PR by content
  match, which credits it those lines.
  - Enterprise's index would credit nobody: that is the red→green pair.
- **In a session that edited only through Edit,** every line of its
  reference points to the Edit call whose `new_string` holds it.
- **Each captured session's usage rows sum to `sessions.cost_usd`.**
- **Enterprise's own tests pass, ported:**
  - for `artifactList` and `costPerArtifact`: `review-cost`,
    `artifact-drill-in`, `ticket-cost-*` and `cost-breakdown`'s
    per-artifact cases;
  - for attribution: `pr-attribution`.
- **A ticket named in a merged PR's title** is on the Tickets view with that
  PR's cost, and its epic's row includes it.
- **Isolation:** a second organization sees none of it. A member sees only
  the artifacts their sessions link to, with their share of each cost.
- **Parity:** for sessions in both the enterprise prod dump and gateway
  capture, tool-call PR links agree. Each difference is listed and
  explained.

## 11. Next, not in this plan

- **The rest of enterprise's ticket evidence** (`jira-ticket.ts` in full,
  AL-307):
  - Jira MCP and `acli` creates, transitions, edits and reads;
  - the session's branch as a sighting.
- **Enterprise's LLM layers** (`enrich-session`): ticket runs, review
  inference and the owner's open tickets are §13. Its session enrichment (use
  case, complexity, autonomy, intent, decisions, success, features) is not
  ported, and is deferred indefinitely (2026-12-11, with the rest of
  session-analytics.md's E3): routing's signals stand in for work type and
  complexity.
- **Several tickets per PR** (AL-309). Every key a PR names becomes a ticket
  of that PR, and its blocks are shared among them by a rule decided then.
- **Links added and removed by hand** (AL-310).
- ~~**Unconverted spend.**~~ Built on the Metrics tab (AL-311,
  [metrics.md](metrics.md) §4).
- **Jira Data Center** (AL-312).

## 12. Open

- **What a reference costs per session.** Step 1 (2026-11-28) read prod's 93
  study references in place: the replay took 55 s at the median, 18 minutes at
  p90 and an hour at most (350 s mean), on top of a session snapshot of about
  45 s that sessions starting at the same place share. 63 of the 93 raised no
  flag, and 63 of the 71 that GitHub could check hold at least 90% of what
  their branches changed. At the mean, prod's 181 sessions a month would take
  about 18 sandbox hours. Modal's price per sandbox hour is not yet known, and
  it decides whether references for every session stay on the default
  sandbox cap.

## 13. The LLM layers (AL-308)

Enterprise's `enrich-session` (`packages/core/src/processors/enrich-session.ts`)
makes one structured model call per session. Three of its layers are ported:
ticket runs, the owner's open tickets, and review inference. Decided in the
discussion of 2026-12-01.

### What runs, and when

- **Off until an admin turns it on,** under Settings → Analysis ("Session
  enrichment"), with the model it asks (`org_analysis`'s `sessions` row,
  migrations 074, 075). "AI defect origin tracking" (metrics.md §6) is a
  second switch there, with a model and key of its own. This is the
  analysis model, apart from the mining model, which stays with the replay
  sandbox.
  - Offered by default: the first of `claude-sonnet-5-6`, `claude-sonnet-5-5`,
    `gpt-6-luna`, `deepseek-v4.1*`, `glm-5.3` and `gemini-4-neon` that the published
    configuration serves on a credential of its own (older Sonnets and Lunas
    aren't offered). With none of them, the admin picks one.
  - Turning it on mints an "Analysis" key for whoever did, so its spend shows
    on Usage apart from mining's. Turning it off revokes the key; what it
    found stays.
  - **Backfill:** only sessions active since it was turned on are enriched,
    or since 30 days before with "Also backfill sessions from the last 30
    days". Changing the model later doesn't move that.
- **An idle pass, beside the analysis loop** (control plane), once a session
  has been idle 30 minutes. It claims sessions as `session_enrichment` rows
  (gateway migration 074), under a lease, as the analysis loop claims its own.
  - Due when the session isn't synthetic, its organization has enrichment on,
    it was last active since then (or the backfill's start), its
    deterministic analysis is current for the same document, and this
    document hasn't been enriched under `ENRICH_VERSION`.
  - A resumed session keeps its earlier enrichment until it is idle again.
  - A classifier published, or Jira connected, after a session was enriched
    counts only for sessions enriched after that.
- **The pass, for one session:**
  1. its main-thread turns labelled, when it reads a PR (below);
  2. review inference, from those labels and the session's PR reads;
  3. the ticket call, when the session has a ticket to offer.
- **Everything it writes is the `enrich-session` producer's,** replaced
  whole on each pass, as the analysis loop replaces its own.

### Labels: routing's signals

- **A session's main-thread turns are labelled with the organization's own
  classifier when it reads a PR review inference could link** (one it
  didn't create, merge or explicitly review). Labels have no other reader, so
  a session with no such read isn't labelled (`labels` = `no PR read`). The
  whole session is labelled, since a review's later blocks carry its PR.
- **By `router labels --keep-answers --main-thread --no-wait`,** which the
  control plane runs as mining does. Its image carries the `router` binary.
  - `--keep-answers`: a turn some question answered keeps its answer. An
    organization that edits its signals isn't charged to label everything
    again.
  - `--no-wait`: when a study is labelling the organization, the pass comes
    back later rather than waiting on it.
- **Imported sessions are labelled too.** Their turns come from the document,
  each turn's input built with the extraction captured turns use, and their
  labels go in `classifications` under the organization and session
  (migration 073). Studies that route by signals can now pick imported
  sessions.
- **No classifier, no labels.** Review inference needs them; ticket runs
  don't.
- **A block's labels are its opening turn's.** A block a commit or a PR
  opened takes the labels of the last real user turn before it.

### Review inference (enterprise's Layer 2)

- **A PR read inside a review block becomes a `reviewed` link** (derived,
  confidence 0.6) and is charged those blocks, at the reconcile view's rank 2.
  - A review block is one whose `task_type` is `coding:review`, by name. An
    organization that renamed or removed that value gets no review
    inference.
  - Enterprise's rule otherwise, ported exactly: the PR read first in a
    review block is its target; later review blocks with no new read carry
    it forward; review blocks before the first read take the first.
  - PRs the session created, merged or explicitly reviewed are left to the
    tool-call links.
- **A read is what `parsePrRefs` already finds:** `gh pr view` and `diff`,
  GitHub MCP reads, and a PR link in a tool's input or pasted by the user.

### Ticket runs and the owner's open tickets

- **One call to the organization's analysis model,** through the gateway on
  its Analysis key, marked synthetic (`x-tuneloop-synthetic: analysis`), as
  the mining service's calls are.
  - Skipped when the session has no ticket candidates and the owner's list is
    empty.
- **What it reads:** enterprise's session digest (less the steering signal,
  which only autonomy read), the block spine, the session's candidate tickets,
  and the owner's open tickets.
  - **Candidates:** the tickets the session's own commits and PR titles name,
    and their parents and epics, as enterprise lists them (nested, with type,
    status and how the session touched each).
  - **The owner's open tickets:** enterprise's backlog pool
    (`packages/core/src/jira/backlog.ts`): up to 10 tickets assigned to the
    owner while the session ran, open then or resolved within a week after,
    with their parents. The owner is matched by sign-in email. Only for an
    organization with Jira connected.
- **What it answers:** `ticket_runs` and `backlog_runs`, enterprise's
  sparse block ranges per ticket. Enterprise's rules are kept word for word.
- **What it writes:**
  - each charged block, at confidence 0.5 for a candidate and 0.4 for an
    owner's ticket;
  - a session link for a charged ticket with none (an epic, an owner's
    ticket);
  - a row for a charged owner's ticket and its parents, through the Jira
    poll's writer, before the charges.
- **One ticket per block.** A block whose PR names a ticket goes to that
  ticket (§7); a ticket run charges only the blocks no PR's ticket reached.
  `block_artifacts_resolved` applies it.

### Exit

- A session that worked on a ticket and opened no PR has that ticket charged
  with its blocks, and the Tickets view shows the cost.
- A session whose review blocks read a PR it didn't open is linked to it as
  `reviewed` and charges it those blocks.
- An imported session's turns are labelled, and a study routing by signals
  can pick it.
