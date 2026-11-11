-- A session's short title (mining's `titles.py`), for lists and headings:
-- what a person would call the session, in a few words, written by the
-- organization's mining model for each session a study keeps. Kept beside
-- `sessions` rather than in it, since the gateway's rebuild owns that row.
-- Readers show `sessions.first_prompt` until a session has one.
--
-- The row is also the mining worker's claim on the session: `title` is null
-- while a try is under way, and after one that failed until its claim lapses
-- and the session is tried again, up to its attempts.
create table if not exists session_titles (
    org_id        text        not null,
    session_id    text        not null,
    title         text,
    produced_by   text,
    model         text,
    input_tokens  bigint      not null default 0,
    output_tokens bigint      not null default 0,
    attempts      integer     not null default 0,
    claimed_at    timestamptz,
    created_at    timestamptz not null default now(),
    primary key (org_id, session_id)
);
