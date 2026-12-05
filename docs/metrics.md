# Metrics: teams, and the Metrics tab

The plan of record for porting enterprise's Metrics tab
(`~/projects/tuneloop-enterprise/apps/server/src/client/kpis.ts` and
`metrics/`), one metric at a time, and for the teams it is read through.
Decided in the discussion of 2026-12-01. Paths below that start `packages/`
or `apps/` are in `~/projects/tuneloop-enterprise`.

The four metrics, in the order they are built:

1. **Cost per shipped artifact** (§4).
2. **Time to ship** (§5).
3. **Defect rate** (§6): enterprise's AI defect rate, over every merged PR.
4. Code churn rate: not ported for now (decided 2026-12-01).

Enterprise's fifth, Session Outcome Rate, is not ported. Each metric gets its
own section here when its turn comes.

Status (2026-12-01): teams (§1–3), cost per shipped artifact (§4) and time
to ship (§5) built, in three stacked PRs; defect rate (§6) in two more,
its pipeline and its page. Its model steps (2026-12-02) behind their own
switch under Settings → Analysis. UX overhaul (2026-12-05, AL-329): see
`docs/metrics-ux.md`.

## 1. Why teams come first

Most of these metrics don't mean much across an organization. Teams doing
different kinds of work aren't comparable: one team's cost per merged PR says
nothing about another's. So the Metrics tab is read per team, and teams are
built before any metric, so that no metric is first built on the organization
alone and reworked later.

For the same reason there are **no side-by-side team comparisons**:
enterprise's per-team rows, its team splits of the spend and throughput
charts, and its team drill-in page are all left out. A team picker narrows
the page to one team; within it, numbers are compared over time.

## 2. What a team is

- **A team is a set of people.** Each person is on at most one team at a
  time. Enterprise's team↔repo mapping (`team_repos`) is not ported: nothing
  here reaches a team through a repo (§3).
- **Memberships are dated** (`team_memberships`, control-plane migration 019):
  - a person's first assignment covers all their history, so a new team
    starts with its members' past sessions;
  - a later move, or leaving a team, counts from the moment it is made, and
    so does leaving the organization: a removed person's sessions stay with
    the teams they ran them on;
  - a session belongs to the team its owner was on when it started. The owner
    is the person whose key opened it (session-analytics.md §2).
  - Enterprise looks up the owner's current team when it reads, so a move
    rewrites both teams' past. Dated memberships keep history where it was.
- **Sessions whose owner was on no team are "No team",** a value of the team
  picker, so the gap between the teams and the organization is visible.
- **Only owners and admins manage teams:** create, rename and delete them,
  and put people on them (Settings). Deleting a team deletes its memberships,
  so its sessions become No team.
- **The team-lead role** (enterprise's `team-lead`, 004): a member who leads
  their current team.
  - A lead sees their team's metrics and artifacts, and opens their team's
    sessions as well as their own.
  - For everything else a lead is a member.
  - A team lead on no team is treated as a member.
  - Enterprise lets a lead add people to their team; here only owners and
    admins do, since adding someone hands the lead that person's history.

## 3. Whose numbers: the spender rule

**One rule, everywhere: spend belongs to the team of the session that spent
it.** An artifact (a PR or a ticket) reaches a team when one of the team's
sessions touched it: a link of any role, a review included, or a charged
block.

Enterprise has two rules. A PR reaches a team through its repo and keeps its
full cost there, while spend (and tickets) go by the spender. On one page
those disagree: a review by team B of team A's PR is in A's cost per PR but
in B's spend. Here the spender rule decides both.

- **On Metrics,** an artifact counts the scope's own spend on it, and the
  scope's denominator is the artifacts it paid into (enterprise's
  `scopeCostPredicate` and `scopeCostPopulation`, on the team axis, with no
  repo opt-out). Team numbers add up to the organization's, less No team's.
- **On Artifacts,** a team filter lists what the team's sessions touched, but
  shows each artifact's **whole cost**, with a second column for the team's
  share. The share column is what reconciles with Metrics.
- **Members** see the artifacts their own sessions touched, at their whole
  cost, with "Your share" beside it. This changes artifacts.md §2, which
  costed a member's artifacts from their sessions alone.
- **"Sessions →"** lists the sessions the viewer can open, and below them
  "and N other sessions" with what they spent on the artifact, so the list
  adds up to the cost column.

**Who gets which scope** (enterprise's `resolveMetricScope`):

| Viewer | Default | May pick |
|---|---|---|
| Owner, admin | The whole organization | Any team, No team |
| Team lead | Their team | — |
| Member | Themselves | — |

A request for anything wider is narrowed, not refused, as enterprise does.

## 4. Cost per shipped artifact

Enterprise's `metrics/costArtifact.ts` and the routes behind it
(`/api/cost-artifact`, `/api/cost-artifact-unconverted`), on a new
**Metrics** tab. Its queries are enterprise's (`costPerArtifact`,
`costCurves`, `unconvertedDetail`, `ticketItypes` in
`packages/store/src/store.ts`), ported with their tests, on the spender rule.

### The page

- **A window:** 7, 14, 30 or 90 days, or All, with each number's change
  against the window before it. Admins land on the whole organization, with
  the team picker beside the window.
- **The headline tile:** cost per merged PR, or per closed Jira item, with
  how many. Lower is better.
- **Controls:**
  - a PR / Ticket toggle (no feature kind: there are no features here);
  - a size filter for PRs, enterprise's buckets of changed lines (1–10,
    11–100, 101–500, 501–1.5k, 1.5k+). Tickets have none, since story points
    need a scale of their own.
- **Converted vs unconverted spend.** Per bucket, the spend that reached an
  artifact of this kind, split into what reached one that shipped and what
  didn't (still open, or never shipped). A note names the spend that reached
  no artifact of this kind at all. Spend is dated when it was made. This is
  AL-311.
- **Throughput:** PRs merged or Jira items closed, per bucket. On tickets, a
  Type filter narrows this panel only, since a ticket tree's money is shared
  between levels and filtering it by type would count it twice.
- **Unconverted spend:** the open and won't-do items that took the
  unconverted spend, with their sessions and last activity.

### Where it differs from enterprise

- **The spender rule** (§3), on every series: the burn and the unconverted
  table narrow by whose sessions spent, and a dollar converts when it
  reached a shipped artifact, whoever else worked on it; the headline and
  the throughput count what the scope's sessions touched and paid into.
- **Buckets are in UTC.** Enterprise buckets in the database session's time
  zone, so a day's label could move with the server's.
- **The throughput's axis rounds up to an even count,** so its halfway
  gridline is a whole number.
- **The window defaults to 30 days** (enterprise: 7), the Sessions tab's
  default.

### Left out

- Enterprise's cost treemap: the Artifacts tab lists the same rows, sortable
  by cost.
- The breakdown of spend by epic.
- Every team comparison (§1), and the team drill-in page.
- Enterprise's `reviewed` series (PRs reviewed per bucket), which no panel
  draws and which reads an outcomes table this repo doesn't have.

## 5. Time to ship

Enterprise has only a demo mock: its V2, behind `TUNELOOP_TTS_V2`
(apps/server/src/mock/time-to-ship.ts and `metrics/timeToShip.ts`), which
fabricates the durations behind the response shape the real endpoint would
return. So the panels and that shape are ported, and the durations are
defined here (discussion of 2026-12-01). Its first version, by feature, is
not ported: there are no features here.

### The clock

- **From an item's creation or its first AI work, whichever came first, to
  its merge (a PR) or close (a ticket).** Creation is a PR's opening or a
  ticket's filing in Jira. First AI work is the earliest usage row charged
  to the item (`block_artifacts_resolved`, so a ticket's are its PRs'), or,
  when nothing was charged to it, the earliest linked session's start.
- **So a ticket's time includes its wait in the backlog**, which is where AI
  work shortening the queue shows, and a PR a session only reviewed runs
  from its opening, not from the review (discussion of 2026-12-02).
- **An item no session worked on before it shipped is left out**, however
  long ago it was opened, so a session that only read a PR after it merged
  adds nothing. Synthetic sessions count for nothing.
- **The population is cost per artifact's:** merged PRs a session is linked
  to, in repos the App reaches; done tickets at every level of the tree.
- **Under a team or a person** (§3), the items are what their sessions
  touched, and each keeps its whole time: its clock starts at its creation
  or the first spend anyone put into it, as Artifacts shows whole cost.

### The page

- **A tile per metric.** Clicking one shows its panels below, as
  enterprise's tiles do; the URL carries which.
- **Time to ship's tile:** the median for PRs and for Jira items side by
  side, with how many and the change against the span before. Lower is
  better.
- **Controls:** the page's PR / Ticket toggle; a size filter for PRs, a Type
  filter for tickets, each narrowing every panel; a breakdown by repository
  or size (PRs) or by Type (tickets).
- **Shipping rate & speed:** per bucket, how many shipped (bars) and their
  median time to ship (a line, one per group with a breakdown).
- **Time to ship by group:** each group's median, fastest first, against the
  overall median.
- **The shipped items:** newest first or slowest first, each with when its
  clock started, when it shipped, and its sessions.

### Left out

- "Where the time goes", the mock's stage funnel, and every stage split.
  They would need PR reviews and Jira status history, which aren't read.
- The breakdowns by author (it ranks people) and by team (§1).
- The mock's AI-assisted tag: every item here was reached by a session.
- The day/week/month picker: the bucket follows the window, as on §4.

## 6. Defect rate

Enterprise's AI defect rate (docs/plans/ai-defect-rate.md,
packages/store/src/defects.ts and defect-rate.ts,
apps/worker/src/defect-trace.ts and defect-blame.ts), ported, and read over
every merged PR rather than the AI-assisted ones (discussion of
2026-12-02).

### What it measures

- **The rate:** of the PRs merged in a window, in repositories the App
  reaches, the share whose lines caused a confirmed bug that surfaced
  within W days of the merge (default 14).
- **A defect** is a Jira Bug closed as done. Won't-do and its kin (won't
  fix, duplicate, cannot reproduce) never count.
- **Its origin** is the PR, or bare commit, that last wrote the lines the
  fix removed: git blame, at the commit before the fix landed.
- **W gates the rate only.** Every chained bug shows in the lists, however
  late it surfaced. A bucket younger than W is still maturing.

### The pipeline

A sweep, a queue and a trace, in the control plane:

- **The sweep** (`defect-loop.ts`) polls each organization's Jira: the bugs
  resolved in the last 30 days on the first pass, then those updated since
  the last pass, which catches closes and reopens. Enterprise traced on
  Jira's webhook instead; here nothing inbound is received (artifacts.md §2).
  It needs Jira and the GitHub App both.
  - 30 days, not enterprise's 90, because the GitHub poll's first pass reads
    30 days of PRs (artifacts.md §4): an older bug's fix PR is never in the
    record, so the bug could only be `unlinked`.
  - A bug with no fix PR yet, or whose blame GitHub failed (wholly or for
    some files), is traced again once a day for two weeks after it closed or
    was first traced, whichever is later. The two polls run apart, so a bug
    closed as its PR merged is often traced before the PR is polled; and the
    first sweep traces bugs closed up to 30 days before.
  - A Jira or GitHub error fails the trace, which the queue retries hourly,
    five times, then a day after the last when its row is one to retry,
    rather than deciding on whatever answered: enterprise read an error as
    "no evidence". GitHub failing every file of a fix's blame is recorded
    `blame-failed`, apart from a fix with nothing to blame (`no-blame`), and
    never over a row already blamed for the same fix.
- **The trace** (`defect-trace.ts`), per bug:
  - its fix PR: its key in a merged PR's branch or title, then a session
    that worked on both, then a PR the ticket's text names as the fix. Of
    those, the last merged by the ticket's close, else the first within an
    hour after it (a ticket is often closed a moment before its merge).
    A PR merged later is a follow-up naming a closed ticket (tests, docs),
    never its fix; enterprise took the newest merge, follow-ups included;
  - the fix's landed diff, blamed through GitHub's GraphQL at the commit
    before it, each blamed commit resolved to the innermost PR that carried
    it, past reformatting commits (`defect-blame.ts`). The PRs are asked for
    after the blame, for only the commits that own the fix's lines: in one
    query, as enterprise did, GitHub gives up on a large file. A file GitHub
    still won't blame is left out, its removed lines counting in the 60%
    below for no one, so it can stop a link but never make one; the row
    records which, and never replaces one blamed from every file of the
    same fix;
  - the origin, when one PR or commit holds at least 60% of the blamed
    removed lines and at least 3: `linked`, `traced`. Otherwise `untraced`;
    with no fix PR, `unlinked`. Both are shown, and neither is counted.
    A line the walk can't follow past a reformat counts in the 60% for no
    one; enterprise left it out, so 3 known lines of 10 read as 100%.
  - **with the model** (below), the gated origin checked and the rest
    investigated, which can link some untraced bugs as `inferred`;
  - the session that wrote most of the origin's blamed lines, read from the
    ledger on the exact lines blamed, and its agent. Recorded
    (`ai_introduced`), and not reported as a share. An inferred origin none
    of whose blamed lines a session wrote takes the PR's dominant session.
- **Rows** (`defects`, control-plane migration 020) are written whole per
  ticket, so a re-trace converges; a reopened ticket's row is deleted.

### The model steps

Enterprise's veto and investigation agent (`defect-trace.ts`,
`defect-agent.ts`), ported as they are, asking the model picked for them
through the gateway (`gateway-model.ts`, marked
`x-tuneloop-synthetic: analysis`). Three differences. A diff they read keeps
the fix's files first and cuts one too long to fit, where enterprise dropped
it, so a large origin file went missing from the diff meant to show it. When
GitHub refuses a PR's whole diff past its 20,000-line limit (406), both
`get_pr` and the veto's dossier keep the title, description and commits and
fall back to paginated per-file patches from `/pulls/{n}/files`, fix's files
first, where enterprise failed `get_pr` outright and left the veto without a
diff (AL-319). And the agent's actions are tools of their own, one call per
turn, where enterprise made them values of one forced `next_action` tool:
models that think refuse a forced tool, and offered it unforced they called
the actions as tools the request never declared, so the agent could finish
but never look anything up (AL-314).

- **Off until an admin turns it on:** Settings → Analysis, "Turn on
  LLM-based defect origin tracking" (`org_analysis`'s `defects` row, gateway
  migration 075). It has its own model and its own "Defect tracking" key,
  apart from session enrichment's (artifacts.md §13): the agent reads code
  over up to nine calls a bug, where enrichment reads every idle session, so
  each can be on a model sized to its work, and each one's spend shows on
  Usage apart. Turning it off revokes its key.
- **The veto,** one call, when the gate fired: it reads the bug, the
  fix's blame-annotated diff and the origin's own change, and confirms or
  disputes it. A confirm keeps the `traced` link; a dispute hands the bug to
  the agent. It can't name another origin.
- **The investigation agent,** when the gate didn't fire (a fix that only
  adds lines, or blame spread across PRs) or the veto disputed. Each turn
  it picks one action (read a PR, read a commit, read more of a file with
  its blame, blame a line past the commit that last touched it) or
  finishes; at most 8 actions, and the turn after the last offers only
  finish. It asks at high effort (the veto at medium): at medium it often
  finished without opening what it named. Its finish links only at high confidence,
  and code checks it: a PR it saw this run that merged into this repo
  before the fix and isn't the fix; or a commit it saw, before the fix, in
  the code the fix was applied to, and carried by no merged PR. Such a link
  is `inferred`.
- **Kept on the row:** the verdict and rationale (`llm_verdict`), the
  insight (category, root cause, what would have caught it,
  `llm_insight`), the model's pinpoint of the code (the culprit blocks),
  and which model answered (`llm_model`, control-plane migration 021), or
  that the model failed (`llm_failed`, 022).
- **Re-traced once:** while it is on and a model can be reached, the sweep
  queues, a pass's worth at a time, the blamed bugs the model hasn't
  answered for: those traced with blame alone, once, whenever traced; and
  those whose model call failed, whose veto came back with no verdict, or
  whose veto disputed and agent failed, daily for two weeks after the
  close, and once more when it is next turned on. A model that fails leaves
  the gate's answer. Blame alone is read from the row, not from its time
  against the switch's: a pass that began while the switch was off traces
  without the model, and writes after it went on (AL-315).
- **Cost:** one call for a bug the gate settles, up to nine for one it
  doesn't, on the Defect tracking key's Usage.
### The page

- **The tile:** the rate, how many of how many merged PRs, and the change
  against the span before. Lower is better.
- **Controls:** the lookback W (7, 14, 30, 90 days, or none) and a
  breakdown by agent, size or repository. A PR's agent is the one whose
  sessions wrote most of its lines; a PR no session wrote lines of is "No
  agent". Defect rate reads PRs alone, so the PR / Ticket toggle isn't
  shown.
- **The strip:** the rate, the bugs chained, the median days a bug hid
  (latent) and to fix it, and how many closed bugs couldn't be chained.
- **Defect rate over time:** a bar per bucket, hatched while younger than W;
  with a breakdown, a bar per group.
- **Defect rate by group:** worst first, against the overall rate.
- **Bugs:** newest first, badged traced, inferred (linked by the model),
  untraced or no fix PR; a row opens its chain: what introduced it, what
  fixed it, the model's root cause when it was asked, and the code it lived
  in before the fix, the traced lines marked.
- **PRs that led to defects.**

Under a team (§3), the PRs are those its sessions touched, and the bugs
those whose origin (or, with none, fix) PR its sessions touched. An
unlinked bug has neither, so a team's view leaves it out, as enterprise's
does.

### Where it differs from enterprise

- **Every merged PR counts, not only AI-assisted ones** (content match
  credited a session with a line, `pr_attributions.added_ai > 0`). Most PRs
  are AI-assisted, so the two rates are close, and the agent breakdown still
  reads the rest apart. A PR content match hasn't read yet is sized by
  GitHub's line counts.
- **No share of bugs AI-introduced, and no AI / not tag on a bug.** A bug's
  row says which session wrote its origin, when one did.
- **The merge commit comes from GraphQL's `mergeCommit`.** REST's
  `merge_commit_sha` is gone from API version 2026-03-10.
- **The model steps are behind their own switch,** off by default, on a
  model picked for them, where enterprise ran them whenever an LLM was
  configured, on a heavier sibling of its model when one was set. Its calls
  aren't grouped into a Langfuse trace.
- **No `artifact_links`.** Enterprise mirrored each chain as links between
  artifacts; there is no such table here, and nothing reads them.
- **Scope is the spender rule** (§3), where enterprise reached a PR through
  its repo; and there is no team breakdown (§1).
- **Week buckets are keyed `2026-W29` (UTC) in the API** and formatted as
  calendar dates (`Jul 20`, `Jul 20 – Jul 26, 2026`) on chart axes and hover
  popovers (AL-329).
- **The bug opens in its row,** not a drawer, and links `origin_session_id` /
  `fix_session_id` to `/sessions?win=all&session=<id>` when the viewer has
  permission to open that session; `artifacts` deduplicates origin PRs when
  one PR caused multiple bugs (`docs/metrics-ux.md`, AL-329).
- **Not shown yet:** the bugs by root-cause category (enterprise's
  composition chart), and the insight's category on a bug.

## 7. Decisions made while building

Kept in `.claude/experiments/metrics/DECISIONS.md` in the main checkout,
and summarized in each PR.
