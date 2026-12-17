-- The idle pass (docs/internal/artifacts.md §13): enterprise's LLM layers, run once a
-- session has been idle a while.
--
-- Settings → Analysis: an organization's sessions are enriched while it has a
-- row here. `model` is asked through the gateway on the organization's
-- "Analysis" key (`key_id`, sealed under the organization in `key`, as the
-- Mining key is), so its spend shows apart from mining's. Only sessions active
-- since `enrich_from` are enriched: when it was turned on, or 30 days before
-- with the backfill.
create table if not exists org_analysis (
    org_id      text        primary key,
    model       text        not null,
    key_id      text        not null,
    key         jsonb       not null,
    enrich_from timestamptz not null,
    updated_by  text,
    updated_at  timestamptz not null default now()
);

-- A session's enrichment, beside `session_analysis` and claimed the same way:
-- due when its document changed since (`content_hash`), or under an older
-- `version`. The row is also the claim.
create table if not exists session_enrichment (
    org_id       text        not null,
    session_id   text        not null,
    version      integer     not null,
    -- `sessions.content_hash` of the document enriched.
    content_hash text,
    claimed_at   timestamptz,
    -- `sessions.content_hash` when it was claimed: what a claim gives up on
    -- after its last attempt, so a document written meanwhile stays due.
    claimed_hash text,
    attempts     integer     not null default 0,
    error        text,
    -- How its turns were labelled: `labelled`, or why they weren't
    -- (`refused: <reason>`, or `no PR read`: nothing for review inference to
    -- link). What says why a session has no review links.
    labels       text,
    -- Whether the analysis model was asked about its tickets.
    asked        boolean,
    enriched_at  timestamptz,
    primary key (org_id, session_id)
);

-- The block rows every cost query reads (071), with the idle pass's ticket
-- charges.
--
-- PRs: unchanged, at most one per block by enterprise's ranks; the idle pass's
-- derived reviews are rank 2.
--
-- Tickets: one per block. A block whose PR names a ticket (`pr_ticket`) goes to
-- that ticket, as in 071; the idle pass charges a ticket directly only for a
-- block no PR's ticket reached. The PR's ticket is evidence; a ticket run is
-- the model's judgement.
create or replace view block_artifacts_resolved as
with ranked as (
    select ba.org_id, ba.session_id, ba.block_idx, ba.artifact_id, ba.role, ba.source, ba.confidence,
           ba.producer,
           row_number() over (
               partition by ba.org_id, ba.session_id, ba.block_idx
               order by case
                            when ba.producer = 'pr-attribution' then 4
                            when ba.producer = 'outcomes-git' and ba.role = 'reviewed' then 3
                            when ba.producer = 'enrich-session' and ba.role = 'reviewed' then 2
                            else 1
                        end desc,
                        case when a.ident ~ '^[0-9]+$' then a.ident::bigint end asc nulls last,
                        ba.artifact_id asc
           ) as n
      from block_artifacts ba
      join artifacts a on a.org_id = ba.org_id and a.id = ba.artifact_id and a.kind = 'pr'
),
pr_tickets as (
    select r.org_id, r.session_id, r.block_idx, pt.ticket_id
      from ranked r
      join pr_ticket pt on pt.org_id = r.org_id and pt.pr_id = r.artifact_id
     where r.n = 1
),
charged as (
    select ba.org_id, ba.session_id, ba.block_idx, ba.artifact_id, ba.role, ba.source, ba.confidence,
           ba.producer,
           row_number() over (
               partition by ba.org_id, ba.session_id, ba.block_idx
               order by ba.confidence desc nulls last, ba.artifact_id asc
           ) as n
      from block_artifacts ba
      join artifacts a on a.org_id = ba.org_id and a.id = ba.artifact_id and a.kind = 'ticket'
     where ba.producer = 'enrich-session'
)
select org_id, session_id, block_idx, artifact_id, role, source, confidence, producer
  from ranked
 where n = 1
union all
select org_id, session_id, block_idx, ticket_id, 'contributed', 'derived', null, 'pr-ticket'
  from pr_tickets
union all
select c.org_id, c.session_id, c.block_idx, c.artifact_id, c.role, c.source, c.confidence, c.producer
  from charged c
 where c.n = 1
   and not exists (select 1 from pr_tickets p
                    where p.org_id = c.org_id and p.session_id = c.session_id and p.block_idx = c.block_idx);
