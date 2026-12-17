-- Transcripts uploaded from a developer's machine (docs/internal/local-session-import.md, piece 4).
--
-- Each upload is one session's files as the client bundled them, kept as it
-- arrived, so a change to the import can parse every upload again. The parse
-- loop (`import-loop.ts`) turns each one into the gateway's `sessions` row and
-- `session_blobs` document; the gateway never reads this table.
--
-- **The same bytes twice are one upload.** A session that grew arrives with a
-- new hash, and once it parses, the older uploads of that session are deleted:
-- the newest holds every file the older ones did.
create table if not exists session_uploads (
    org_id        text        not null references organizations (id) on delete cascade,
    id            text        not null,
    -- Whose: the import token's holder, and the token (`api_keys`, kind 'import').
    user_id       text        not null references users (id) on delete cascade,
    key_id        text        not null,
    -- `claude-code-jsonl`, `codex-jsonl`, `pi-jsonl` or `opencode-raw`.
    format        text        not null,
    -- The harness's own id for the session, as the client named it.
    session_key   text,
    -- An OpenCode subagent's parent session (`session.parent_id`): its rows go
    -- into its parent's document, so the two are parsed together.
    parent_key    text,
    -- sha256 of the bundle as received, before gzip.
    content_hash  text        not null,
    bytes         bigint      not null,
    -- What the client said besides the bundle (client version, machine, repo context).
    meta          jsonb       not null,
    -- The bundle, gzipped.
    gz            bytea       not null,
    received_at   timestamptz not null default now(),

    -- The parse loop's state. `import_version` is the import's version the
    -- upload was last parsed under: a newer one parses it again.
    import_version integer,
    parsed_at      timestamptz,
    -- The sessions it made, and why it made none when it made none.
    session_ids    text[],
    parse_note     text,
    -- A lease, as `sessions.claimed_at` is for `router sessions`.
    claimed_at     timestamptz,
    attempts       integer     not null default 0,
    parse_error    text,

    primary key (org_id, id),
    unique (org_id, content_hash)
);

create index if not exists session_uploads_session on session_uploads (org_id, format, session_key, received_at desc);
create index if not exists session_uploads_parent on session_uploads (org_id, parent_key) where parent_key is not null;
