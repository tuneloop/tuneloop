"""Task mining after candidates (docs/session-analytics.md, E5 and E7).

`router mine` (Rust) labels a dataset's sessions and segments them into
candidate tasks. This service takes the candidates from there: each task's
starting state as a sandbox snapshot, and what a code task's own calls changed.
"""
