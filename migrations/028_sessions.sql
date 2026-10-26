-- Sessions rebuilt from capture (docs/session-analytics.md, E2).
--
-- Enterprise's `sessions` and `session_blobs`, ported: a summary row per
-- session, and the rebuilt session document beside it, gzipped, so a list
-- never reads conversation bytes.
--
-- **Gateway ledger, although the gateway serves nothing from them.** Both are
-- written by Rust -- the capture writer keeps `last_request_at` current, and
-- `router sessions` rebuilds -- and `router migrate` is what guarantees a table
-- exists before Rust code that writes it starts. The control plane reads them,
-- as it already reads `requests` and `api_keys`.
--
-- **No foreign key to `organizations`,** for the reason `requests.org_id` has
-- none: a session is derived from requests, which outlive their organization.
--
-- Ported without `title`, `first_prompt`, `repo`, `branch` and `cwd`: each is
-- added when there is a decision on how to fill it. `n_turns` arrives with the
-- turn logic (E3), `analyzed_at` with the analysis. `user_id` is replaced by
-- `key_id`, and the user is resolved through `api_keys.user_id` (026).
create table if not exists sessions (
    org_id              text        not null,
    session_id          text        not null,
    -- The adapter id (`claude-code`, `codex`), or the harness's own label for
    -- one with no adapter yet.
    source              text        not null,
    -- The key of the newest request: whose session this is.
    key_id              text,
    -- Set on a session that is another's subagent: opencode runs a subagent as
    -- a session of its own and names the parent in `x-parent-session-id`. Such
    -- a session is never rebuilt alone; its parent reads it as one of its
    -- subagent threads.
    parent_session_id   text,
    first_request_at    timestamptz not null,
    -- The newest request seen, by the capture writer. Idleness is measured
    -- from it, and a rebuild is due whenever it is past `rebuilt_through`.
    last_request_at     timestamptz not null,

    -- From the last rebuild; null before the first.
    provider            text,
    started_at          timestamptz,
    ended_at            timestamptz,
    n_tool_calls        integer,
    models              text[],
    tok_input           bigint,
    tok_output          bigint,
    tok_cache_create_5m bigint,
    tok_cache_create_1h bigint,
    tok_cache_read      bigint,
    -- Every request in the session, side calls and subagents included: what
    -- the gateway recorded it costing, not an estimate from tokens.
    cost_usd            double precision,
    cost_source         text        not null default 'gateway',
    content_hash        text,
    parse_version       integer,

    -- The worker's state.
    --
    -- `rebuilt_through` is the `last_request_at` the stored document reflects.
    -- `claimed_at` is a lease: a worker that dies holding one loses it when it
    -- lapses, and a worker whose lease lapsed cannot write its result.
    rebuilt_through     timestamptz,
    claimed_at          timestamptz,
    rebuild_attempts    integer     not null default 0,
    rebuild_error       text,

    primary key (org_id, session_id)
);

-- What the worker's sweep asks for: sessions with requests not yet rebuilt,
-- oldest first.
create index if not exists sessions_due on sessions (last_request_at)
    where rebuilt_through is null or rebuilt_through < last_request_at;

-- A parent's children, which its rebuild reads.
create index if not exists sessions_children on sessions (org_id, parent_session_id)
    where parent_session_id is not null;

create table if not exists session_blobs (
    org_id     text  not null,
    session_id text  not null,
    -- The session document (enterprise's `Session`), as gzipped JSON.
    gz         bytea not null,
    primary key (org_id, session_id),
    foreign key (org_id, session_id) references sessions (org_id, session_id) on delete cascade
);

-- The sessions captured before this, so the worker rebuilds history too and
-- not only what arrives after the deploy. Once, here; from now on the capture
-- writer keeps these rows (`Store::touch_session`).
--
-- The harness-to-source mapping is `session::source_of`'s, restated in SQL for
-- this one statement. The key is the newest request's: `key_id` where 027 had
-- started recording it, otherwise the prefix matched within the organization,
-- the fallback `usage.ts` uses. Requests with no organization predate 019 and
-- belong to no one, so they make no session.
insert into sessions
    (org_id, session_id, source, key_id, parent_session_id, first_request_at, last_request_at)
select span.org_id,
       span.session_id,
       case when newest.harness = 'claude-cli' then 'claude-code'
            when newest.harness like 'codex%' then 'codex'
            else coalesce(newest.harness, 'unknown') end,
       coalesce(newest.key_id,
                (select k.id from api_keys k
                  where k.org_id = span.org_id and k.prefix = newest.key_prefix
                  order by k.created_at limit 1)),
       nullif(span.parent, span.session_id),
       span.first_at,
       span.last_at
  from (select org_id, session_id, min(received_at) as first_at, max(received_at) as last_at,
               max(nullif(record -> 'request_headers' ->> 'x-parent-session-id', '')) as parent
          from requests
         where org_id is not null and session_id is not null
         group by org_id, session_id) span
  cross join lateral (
        select r.harness, r.key_id, r.key_prefix
          from requests r
         where r.org_id = span.org_id and r.session_id = span.session_id
         order by r.received_at desc
         limit 1) newest
on conflict (org_id, session_id) do nothing;

-- Every parent named has a session, captured or not, and is as recent as its
-- latest child: that is what makes a parent due when a child changes.
insert into sessions (org_id, session_id, source, key_id, first_request_at, last_request_at)
select org_id, parent_session_id, min(source), min(key_id),
       min(first_request_at), max(last_request_at)
  from sessions
 where parent_session_id is not null
 group by org_id, parent_session_id
on conflict (org_id, session_id) do update set
    first_request_at = least(sessions.first_request_at, excluded.first_request_at),
    last_request_at = greatest(sessions.last_request_at, excluded.last_request_at);
