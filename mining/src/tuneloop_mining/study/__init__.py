"""Studies (docs/internal/studies.md): a routing rule's candidates, run over whole
sessions the rule touches.

The control plane makes a study, its configs and their routing drafts. Then:

  pick   the mining worker claims a `selecting` study, picks sessions at
         random from its range, labels their turns and routes them with every
         draft (`router labels --drafts`), and keeps those the rule touches
         whose start resolves, queuing a run per config for each (`pick.py`)
  prep   it claims a kept session's prep: the session snapshot, made as task
         mining makes one, and `draft.draft` over the session's main thread,
         frozen into the two halves a run reads (`prep.py`)
  run    the replay loop claims a run once its session is prepped and runs
         the session from its start, in its own harness, as a cell runs a
         task: the session snapshot with the harness image mounted, then the agent runs the
         simulated user drives (`run.py`)

Task snapshots, the driver, the start gate, per-task packs and mining's
verify, fix and freeze stages are not used.
"""
