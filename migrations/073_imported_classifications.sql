-- Labels for imported turns (docs/internal/local-session-import.md, "Still open for
-- studies", 2).
--
-- A session the control plane imported from a transcript has no `requests`
-- rows, so `router labels` classifies the turns its document declares and
-- records each answer here alone, keyed as captured turns' are by the turn's
-- opening id: the `requestId` the document puts on the message that opens it.
--
-- **That id is the harness's, not the gateway's.** Claude Code's are uuids,
-- but pi's, OpenCode's and Codex's need not be unique beyond their session,
-- so a bare `request_id` could name another organization's turn. An imported
-- turn's row names its organization and session too, and imported reads are
-- scoped by them. Null on every captured row: its `request_id` is the
-- gateway's own, and captured reads join on it as before.
alter table classifications add column if not exists org_id text;
alter table classifications add column if not exists session_id text;

-- An imported session's answers, newest first: what labelling it skips and
-- what its labels are read from. Partial, so it holds imported rows only.
create index if not exists classifications_imported
    on classifications (org_id, session_id, request_id, created_at desc)
    where session_id is not null;
