-- Sessions that aren't developer work.
--
-- docs/internal/synthetic-traffic.md. A client marks such traffic with
-- `x-tuneloop-synthetic: <reason>` (a replay, an eval, the mining model's own
-- calls), and the capture writer copies the reason onto the session the first
-- time one of its requests carries it. A later request without the header
-- doesn't clear it, and the rebuild never writes it. Analysis that is about
-- developer work, mining's session picks first, skips a marked session;
-- routing, cost and usage still count it.
--
-- The backfill marks the mining service's own past sessions, the ones on the
-- organization's current Mining key. Mining's picks excluded them by key
-- until now, and they read the mark alone from here on, so without this they
-- would become pickable. Sessions on a Mining key that has since been
-- replaced weren't excluded before either, and stay unmarked. Past enterprise
-- replays aren't inferred or marked (decided 2026-11-04).
alter table sessions add column if not exists synthetic text;

update sessions s set synthetic = 'mining'
  from org_sandbox o
 where o.org_id = s.org_id and o.mining_key_id = s.key_id
   and s.synthetic is null;

comment on column sessions.synthetic is
    'Why this session is not developer work, as its client declared it in '
    'x-tuneloop-synthetic (trimmed, at most 64 characters); null for developer '
    'work. Set by the first request that carries it and never cleared. Added '
    '2026-11-04 (041); the Mining key''s past sessions backfilled as mining.';
