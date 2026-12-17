"""The mining service: what studies (docs/internal/studies.md) run on.

A study's sessions labelled with the organization's own classifier
(`router labels`) and routed by its drafts; each kept session's starting
state as a sandbox snapshot, its spec drafted over its whole main thread, its
reference replayed from the snapshot and its decision list; then its runs in
the replay loop, graded, judged and rated.
"""
