# Artifacts UX Overhaul (AL-330)

Design and implementation summary for bringing the `/artifacts` tab (`Artifacts.tsx`, `pr-table.ts`, `ticket-table.ts`, `Sessions.tsx`, `routes/artifacts.ts`, `routes/sessions.ts`, and `packages/store`) into alignment with the `/metrics` overhaul (`AL-329` / PR #288).

---

## 1. Chrome, Windowing & Filters

- **Heading & scope bar:** Adds a concise page subtitle, changes the default `<WindowPicker>` range from `14d` to `30d` (matching `Sessions` and `Metrics`), keeps the admin `Team` selector right-aligned, and replaces non-admin prose paragraphs with a compact read-only `<Badge>` (`Team: <Name>` or `My activity`).
- **Active + completed windowing (`include_active=1`):** Decouples lifecycle `Status` (`All | Open | Merged | Closed` on PRs; `All | Active | Done | Won't do` on Tickets) from `Time`. In a finite window `[from, to)`, completed items match by `completed_at` and open/active items match by latest session activity or `created_at` (retaining open parent epics above matched children), removing the old `"Choose All to see open ones too"` banner and its vertical layout shift.
- **Instant client-side filters & history sync:** Adds `Repository` and `Size` (`XS`–`XL`) multi-selects on PRs, `Type` multi-select and URL-persisted `unmeasured=1` toggle on Tickets, `pushState` + `popstate` support, and an in-memory query cache so Browser Back from `/sessions` restores state without flashing `"Loading…"`.

---

## 2. Table Layout, Columns, Sorting & Copy

- **Card framing & scroll viewport:** Wraps both tables in `<Card>` with contextual count + deduplicated spend summaries in `<CardHeader>`, `Trends in Metrics →` navigation, `Expand all / Collapse all` on nested ticket trees, `max-h-[calc(100vh-290px)]` scrolling, sticky `<th aria-sort>` button headers, fixed `<colgroup>` widths, and pulse loading skeletons.
- **Pull requests:** Dedicated sortable `Size` (`XS`–`XL`) column, proportional spend bars, thousands-separated currency (`usd`), calendar dates (`formatDateShort`), repo-grouped PR number sorting, lifecycle status sorting (`open → merged → closed`), and recent-activity default sorting.
- **Tickets:** Two-line `Ticket` cell (`[Key + Type + +N sub-items]` on line 1, full-width summary on line 2) to eliminate mid-word title truncation, a sortable `Closed` column, auto-hidden `Points` column when unused, natural Jira key sorting (`AL-2` before `AL-10`), and Jira / `Settings → Analysis` status callouts.
- **Plain-language wording:** Replaces `not measured` → `No spend`, `Show N unmeasured tickets` → `Show N mentioned-only tickets`, `none` → `—`, and `No title — not fetched from Jira` → `Untitled` / `Pending Jira sync`.

---

## 3. Session Drill-In Reconciliation & Store Performance

- **Exact `{n} →` session counts:** Excludes synthetic sessions (`sessions.synthetic IS NULL`) from `artifactList`, computes `linkedSessions` across non-synthetic charged + linked sessions (including ticket subtrees), folds `Sessions` into a single `{n} →` column, and passes `linked=1` on drill-in so `/artifacts` and `/sessions` always list the same sessions.
- **Attributed vs. total session cost on `/sessions`:** Returns per-session `artifactCostUsd` from `GET /api/sessions?artifact_id=...` (and counts link-only hidden sessions when `artifact_linked=1`), rendering `$X.XX of $Y.YY` in the `Sessions` table while an artifact filter chip is active.
- **Bounded single-pass SQL (`artifactListWithTotals`):** Materializes candidate rows (`pop`) before joining `block_usage` and `usage_facts`, folds whole `cost_usd` and scoped `share_usd` into a single `FILTER (WHERE in_scope)` pass, skips ticket resolution branches on PR queries, and parallelizes GitHub/Jira/Analysis status checks in `GET /api/artifacts`.
