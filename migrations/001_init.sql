-- Captured gateway traffic.
--
-- Two things are stored per request. `record` is the full CaptureRecord as
-- written, and is authoritative; the columns beside it are projections of that
-- document, present because something indexes or aggregates them. A field that
-- earns a query graduates to a column, and everything else still arrives
-- without a migration -- which matters while the record shape is still moving.
--
-- Bodies are not here. They live in the blob store and are referenced by
-- digest: 150KB requests are ordinary for a coding agent, and multi-megabyte
-- bytea means WAL amplification and TOAST churn on every insert, for data no
-- query needs.

create table if not exists schema_migrations (
    version    text primary key,
    applied_at timestamptz not null default now()
);

create table if not exists requests (
    id                      text primary key,
    received_at             timestamptz not null,
    key_prefix              text        not null,

    -- routing
    provider_id             text        not null,
    transport                text        not null,
    model_requested         text,
    model_transport          text        not null,
    path                    text        not null,
    unmatched_route         boolean     not null default false,

    -- outcome
    stream                  boolean     not null,
    status                  integer     not null,
    client_aborted          boolean     not null default false,
    stop_reason             text,
    error_kind              text,

    -- timing
    ttft_ms                 bigint,
    duration_ms             bigint      not null,

    -- usage. `absent` is a real answer and distinct from zero: a provider that
    -- did not report is not a provider that reported nothing.
    usage_source            text        not null,
    input_tokens            bigint      not null default 0,
    output_tokens           bigint      not null default 0,
    cache_read_tokens       bigint      not null default 0,
    cache_creation_tokens   bigint      not null default 0,
    cache_creation_5m       bigint      not null default 0,
    cache_creation_1h       bigint      not null default 0,
    thinking_tokens         bigint      not null default 0,

    -- who sent it. session and agent are the hierarchy that turns individual
    -- requests back into a session with its subagents.
    harness                 text,
    session_id              text,
    agent_id                text,

    -- request shape, so the common questions never open a body
    request_bytes           bigint      not null,
    response_bytes          bigint      not null,
    message_count           integer     not null default 0,
    tool_count              integer     not null default 0,
    system_bytes            bigint      not null default 0,

    -- bodies, by digest
    request_blob            text,
    response_blob           text,

    -- the whole record, authoritative
    record                  jsonb       not null
);

-- Indexed for building eval datasets, not only for time-range scans. LiteLLM's
-- equivalent indexes start time, end user and session, which is enough for
-- budget checks and useless for "every review turn on the payments repo".
create index if not exists requests_received_at on requests (received_at desc);
create index if not exists requests_session     on requests (session_id, received_at);
create index if not exists requests_agent       on requests (agent_id, received_at) where agent_id is not null;
create index if not exists requests_model       on requests (model_requested, received_at);
create index if not exists requests_harness     on requests (harness, received_at);
create index if not exists requests_errors      on requests (received_at) where status >= 400;
create index if not exists requests_aborted     on requests (received_at) where client_aborted;
create index if not exists requests_record      on requests using gin (record jsonb_path_ops);
