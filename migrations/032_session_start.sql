-- Where a session started, as the rebuild read it off the wire
-- (crates/core/src/session/git.rs): the summary of the document's `git`
-- section, for the list to show and filter by. docs/internal/session-analytics.md
-- deferred `repo`, `branch` and `cwd` "until there is a decision on how to
-- fill them"; this is it.
--
-- Evidence, not resolution, and only what the agent declared. `repo` is
-- `owner/name` when a header's remote parses as one, else the remote as
-- given; `start_commit` is as the evidence gave it, short for Claude Code.
-- Resolving either against the organization's repos is task mining's,
-- through the repo mirror. `start_source` says what the start was read from
-- (a `GitSource`: `tuneloop_header`, `codex_header`, `claude_code_git_status`
-- or `working_directory`).

alter table sessions add column if not exists cwd text;
alter table sessions add column if not exists repo text;
alter table sessions add column if not exists branch text;
alter table sessions add column if not exists start_commit text;
alter table sessions add column if not exists start_source text;
