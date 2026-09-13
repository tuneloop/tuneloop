-- What was actually asked, and what actually came back.
--
-- 007 records the *answer* on the request row, which is what grouping queries
-- want. This is the evidence behind it: the exact prompt sent, the raw response
-- parsed out of, and which build produced them.
--
-- Two reasons it is a table rather than more columns on `requests`.
--
-- **Re-classification must not destroy the previous answer.** The first 108
-- turns were labelled by an extractor that joined a message's text blocks, so a
-- developer who ran a slash command before typing had the echo, its stdout and
-- their question handed over as one ask. Fixing that means re-running, and the
-- interesting artifact is the *diff* -- which labels moved, and whether the
-- ones that moved are the ones the bug predicts. Overwriting a column answers
-- none of that. An append-only table makes every re-run comparable against
-- every earlier one, which matters more here than usual: `task_type` has no
-- ground truth to check against, so a disagreement between two of our own runs
-- is one of the few real signals available.
--
-- **A prompt is a body, and bodies do not belong in the row.** §7's split is
-- ~1KB of queryable metadata per request with content behind a reference. A
-- classifier prompt is up to ~12KB. Keeping it off `requests` keeps that row
-- the cheap thing it is designed to be -- and these are read when debugging one
-- classification, never in aggregate.

create table if not exists classifications (
    id              bigserial primary key,
    -- No foreign key: `requests` rows arrive through the spool and a
    -- classification is always written after the row it describes, but tying
    -- the two together would make a capture problem fail a classifier write
    -- for no benefit. The join is on this column either way.
    request_id      text        not null,
    created_at      timestamptz not null default now(),

    -- Which model answered, as the gateway model id.
    model           text        not null,
    -- What the classifier decided, or null when it could not.
    task_type       text,
    -- `ok`, or an error kind: `no_body`, `not_extractable`, `upstream`, `parse`.
    status          text        not null,
    error           text,

    -- The exact call. Split rather than concatenated because the system half is
    -- fixed and the user half is what varies, so a diff across runs shows the
    -- change rather than the boilerplate around it.
    prompt_system   text,
    prompt_user     text,
    -- The provider's whole response, so a label that looks wrong can be traced
    -- to what the model actually said rather than to what we made of it. Same
    -- rule as capture: store what we did not generate.
    response        jsonb,

    input_tokens    bigint,
    output_tokens   bigint,
    cost_usd        double precision,
    took_ms         bigint
);

-- The join, and the only access pattern: everything about one request, newest
-- first, so "what did the last run say" is the first row.
create index if not exists classifications_request
    on classifications (request_id, created_at desc);

-- Comparing runs: the distribution as of a given build.
create index if not exists classifications_created
    on classifications (created_at desc);
