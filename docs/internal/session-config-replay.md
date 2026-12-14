# Session config replay

Status (2026-12-11): pieces 0 to 8 are built and merged, and studies have
run in prod since 2026-11-10. Piece 9 is partly built. Studies began as an
alternative to mining tasks and replaying them one model at a time; task
mining and task replay were removed in #213 (2026-11-17), so studies are now
the only replay. Since #196 (2026-11-20) a study can also compare models
alone, with no rule ([studies.md](studies.md), "Two paths").

- Pieces 0 and 1: [tierless-routing.md](tierless-routing.md) and
  [draft-routing-configs.md](draft-routing-configs.md).
- Pieces 2 to 4, as studies: [studies.md](studies.md).
- Pieces 5 to 8: [session-grading.md](session-grading.md).
- Piece 9: a run's refusals show on its page, and model switches aren't
  counted yet.
- Not built: the open questions below that are marked later, and what
  Decisions defers.

## Idea

- The user writes a routing rule with candidate models per label, for
  example `planning: [opus, sol]`, `implement: [deepseek]`.
- Every combination is a candidate config:
  - planning on opus, implement on deepseek;
  - planning on sol, implement on deepseek.
- Whole sessions are replayed under each candidate, with the router live, as
  if the rule were in place.
- Graders judge each session as a whole, and pairwise comparisons stay.
- The result is one chart comparing the routes.
- Or no rule at all (since #196): models to try against a baseline model,
  each run as itself for the whole session.

## What changed from task mining

- **Gone:** task mining. No segmenting sessions into tasks, and no snapshot
  per task. Each session gets one reference instead (below).
- **Gone:** drift between the mined task's labels and what the router
  labels and does online.
- **Kept:** the sandbox, the environment agent, the simulated user, the
  grader, the pairwise judge and ratings. The tests on the final tree were
  kept too, then turned off for studies (AL-277, #210). Studies have pages
  of their own; the old Benchmarks tab went with task mining (#213), and the
  studies' tab took the Benchmarks name on 2026-12-01.
- **Cost of the change:** grading is coarser. It reads longer transcripts
  and judges the session's outcome rather than one task's.

## Decisions

- **Baselines:** the current auto-routing config, or one model for the
  whole session.
- **Runs are graded against the session's reference** (changed
  2026-11-10): the patch the prod session's own calls made, rebuilt at prep
  time, and a decision list taken from the prod transcript. The baseline is
  one more config, graded and judged like the candidates. This replaces "the
  original is re-run fresh, and candidates are compared with that re-run".
  See [session-grading.md](session-grading.md).
  - The patch is rebuilt by replaying the session's calls from its start, as
    task mining's snapshot stage replayed a task's ([studies.md](studies.md),
    "The session's reference"). It is a patch per branch the session
    changed, each labelled by where it is and what it was diffed from, and
    runs are graded against all of it.
- **Gates are flags, never drops.** Every kept session is run. Each
  condition that dropped a task in task mining (reads or edits that don't fit
  the start, diverged steps, unlanded lines, a call the replay can't take)
  is recorded on the session, so we learn how often each happens over whole
  sessions.
- **The router runs live.** The classifier labels the replayed trajectory,
  and models are picked from a candidate config, never pinned.
- **Routing is tier-free.** Rules name model lists and rank comes from price,
  so a combination is a mechanical edit of the rules
  ([tierless-routing.md](tierless-routing.md)).
- **Draft configs:** a routing block served as `<model_id>-<id>`, only on
  the Mining key, with the active providers and classifier
  ([draft-routing-configs.md](draft-routing-configs.md)).
  - The baseline is frozen as a draft too.
  - Subscription-first is off.
  - The control plane writes drafts and the gateway validates them.
- **Cache warmth is per session** for draft traffic, so one run's cache
  can't shift another's routing.
- **UI:** a separate Benchmarks V2 tab, sharing what it can with Benchmarks.
  The old tab goes only if this works out. (It went on 2026-11-17, and
  Benchmarks V2 became Session Replay, renamed Benchmarks on 2026-12-01.)
- **Session selection:** classify existing sessions and drop those the rule
  wouldn't touch. Repos and start state are handled as task mining handled
  them.
- **The environment agent is unchanged.** It answers from a recording or
  refuses; writes to outside systems are refused. Longer sessions mean more
  refusals, and that is measured per run.
- **The simulated user is unchanged.** Session runs name its model and the
  environment agent's explicitly, so neither is routed by the draft.
- **Grader:**
  - It is agentic, reading the session's full user and assistant messages,
    saved as files.
  - It is biased toward final outcomes (patches, writes), but free to read
    the whole trajectory.
  - It checks that every decision the user made is reflected in the
    candidate's trajectory, and penalizes deviations. This covers decisions
    made unprompted and decisions triggered by the trajectory.
  - It checks that the scope roughly matches the original's.
- **Pairwise judging** works as it did for task replay, between configs on
  the same session.
- **Classifier noise is accepted.** Labels depend on the trajectory.
- **Deferred:**
  - re-running each candidate more than once (an enhancement);
  - cost and combinations (optimized later);
  - discovery, meaning studies triggered with auto-generated rules from
    past results (an outer loop, later).

## Implementation pieces

0. **Tier-free routing** ([tierless-routing.md](tierless-routing.md)).
1. **Draft router configs**
   ([draft-routing-configs.md](draft-routing-configs.md)): routing blocks
   bound to the Mining key. The gateway routes that key's calls by the draft.
2. **Studies:** a rule plus its candidates expands into configs; with no
   rule, each model to try is a config of its own (since #196). A study also
   names its baseline and its sessions.
3. **Session selection:** label candidate sessions with the classifier and
   keep those the rule touches.
4. **Session runs:** a run per session and config, the baseline included,
   and the session's reference from its prep.
   - The sandbox starts at the session's start.
   - The harness runs the whole session, driven by the simulated user.
   - The environment agent works as it did for task replay.
5. **Grader inputs:** the session's messages written out as files, with the
   final patch and any outside writes.
6. **Session grader:** a rubric for whole sessions covering the user's
   decisions, scope and final outcomes, plus the tests on the final tree
   (off for studies since AL-277: the grader alone scores a run).
7. **Pairwise judge** for whole-session outputs.
8. **Results:** a rating and cost per config, with costs from the gateway
   (model switches and cache effects included), and the chart across routes.
9. **Run measurements:**
   - refusals per run: built, as a count in the run page's Replay heading,
     but not summed per config;
   - model switches per run, compared with the original session's online
     switches: not built. A run's calls are in `requests`, tagged with its
     id, but nothing counts its switches.

## Open questions

- **Idle gaps (open).** The simulated user replies at once, so caches never
  go cold, and the router may switch rarely. Compare the fresh baseline's
  switches with the original session's. This waits on piece 9's switch
  counts.
- **Noise floor and exposure (later):**
  - run the baseline twice on some sessions and judge the two runs against
    each other;
  - record each run's share of decisions the rule changed.

  A rule that touches few decisions gives a small effect against the whole
  session's noise, so "no difference" at low exposure means "couldn't tell".
  Neither is built: each config runs once per session. Exposure is recorded
  only at picking, as the prod session's touched turns over its labelled
  turns ([studies.md](studies.md), "Picking sessions"). A run's own share is
  not recorded, so nothing shows when a candidate's runs never reach the
  rule's model.
- **Decision list (built, AL-212):** the user's decisions are extracted once
  from the prod transcript at prep time, and every run is graded against the
  same list. Each decision is a constraint on the outcome, so a fix the user
  asked for after the original's mistake doesn't penalize a candidate that
  never made it ([session-grading.md](session-grading.md), "The decision
  list").
- **Simulator log for the grader (built, AL-212):** `simulator.txt` lists
  each of the simulated user's decisions with its reason. It explains a short
  run but doesn't excuse one: a run that diverged still owes the whole
  reference ([session-grading.md](session-grading.md), "Decisions").
- **Routing log for the grader (later):** the label and model behind each
  turn, so that where a run went wrong maps to a route. It is listed under
  "Later" in [session-grading.md](session-grading.md).
- **Forking at decisions (later, for cost):** run the baseline once and fork
  each config at its first differing decision, from a sandbox snapshot.
