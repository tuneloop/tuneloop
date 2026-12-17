---
title: Engineering Metrics
---

# Engineering Metrics

When you change models or roll out [Auto Model Routing](/features/auto-routing), offline replay studies estimate how a configuration performs on past sessions, and online engineering metrics show how delivery speed, cost per artifact, and code quality hold up in production.

The **Metrics** tab tracks three outcome KPIs governed by a global **Time window** (`7d | 14d | 30d | 90d | All | Custom`, defaulting to `30d`) and **Team** scope (`All teams`, a specific team, or `No team`; team leads and individual members automatically see their own team or personal activity scope).

![Tuneloop Engineering Metrics: Cost per shipped artifact, Time to ship, and Defect rate](/images/metrics-overview.png)

::: info Why teams are viewed one at a time
Teams working on greenfield UI apps and teams maintaining low-level distributed storage engines naturally have very different PR sizes, cycle times, and per-PR costs. Tuneloop scopes **Metrics** to a single team (or the whole organization) tracked over time rather than ranking teams side by side.
:::

## 1. Cost per Shipped Artifact

**Headline KPI:** Average session spend per **merged pull request** and per **closed ticket** (shown side by side with period-over-period `%` deltas).

Drill-down panels provide:
- **Cost per merged PR / closed ticket over time:** Daily, weekly, or monthly trend with hover details (`$X.XX avg · N shipped · $Y.YY total spend`).
- **Dimensional breakdowns:** Group PR cost by **Repository** or **PR size** (`XS` 1–10 lines, `S` 11–100, `M` 101–500, `L` 501–1.5k, `XL` 1.5k+), and group ticket cost by **Ticket type** (Story, Task, Bug, Epic).
- **Pull requests / Tickets by spend:** Table sorted by highest spend, filterable by `Shipped`, `Open & unmerged`, or `All`, with `Sessions →` drill-ins.
- **Session spend by outcome:** Stacked bar splitting 100% of developer session spend into **Shipped**, **Open / unmerged**, and **Unlinked sessions** (see [Spend Attribution](/features/spend-attribution)).

## 2. Time to Ship

**Headline KPI:** Median cycle time to ship **merged pull requests** and **closed tickets**.

- **How duration is measured:** From the timestamp a PR or ticket was opened (or from the start of its **first linked coding-agent session**, if agent work began before the PR or ticket was created) through to PR merge or ticket resolution. Including pre-PR coding session time captures the full start-to-merge engineering cycle rather than just code-review wait time.
- **Breakdowns & inspection:** Plot median duration over time, compare across **Repository**, **PR size** (`XS`–`XL`), or **Ticket type**, and inspect individual merged PRs and closed tickets with direct links to GitHub, Jira, and contributing `Sessions →`.

## 3. Defect Rate

**Headline KPI:** The percentage of merged pull requests that led to a bug ticket within a configurable **Detection window** (`14d` on the headline tile; adjustable across `7d | 14d | 30d | 90d | Any time` in the detail view). Requires both [GitHub](/integrations/github) and [Jira](/integrations/jira) integrations.

### How Defect Tracing Works

1. **Closed bug sweep:** Tuneloop polls closed Jira bug/defect tickets and identifies their **fix PRs** (from commit/branch/PR references).
2. **Origin tracing (`git blame` + optional LLM trace agent):** Tuneloop inspects the lines removed or modified by the fix PR and traces their provenance via `git blame` back to the **introducing (origin) PR**. When line blame spans multiple PRs or structural refactors (and **AI defect origin tracking** is enabled in **Settings → Analysis**), an LLM trace agent inspects commit history and diffs to identify the root-cause introducing PR and summarize the root cause.
3. **Origin-cohort accounting:**
   - Defects are bucketed on the **introducing PR's merge date**, not the date the bug was fixed, so a bug-bash sprint never spikes the current week's defect rate.
   - Numerator is **distinct defective merged PRs** (one PR causing two bug tickets counts as one defective PR in the rate, with both bug chips linked on its row).
   - Recent merge cohorts younger than the active detection window (`< 14d` since merge) are marked **Window still open** on the trend chart so maturing cohorts aren't misread as zero-defect drops.

### Slicing & Drill-Downs

- **Breakdowns:** Slice defect rate by **Coding agent** (based on which agent authored the introducing PR's lines, plus `No agent`), **Repository**, or **PR size** (`XS`–`XL`), scoped by **Team**.
- **End-to-end bug chains:** Expand any bug row to see detection time, fix time, root-cause summary, the **introducing PR** (and its originating coding session link), and the **fix PR** (and its fixing coding session link).

![Defect rate bug chain: tracing a resolved Jira bug to its introducing PR, fix PR, root cause, and coding sessions](/images/metrics-defect-rate.png)
