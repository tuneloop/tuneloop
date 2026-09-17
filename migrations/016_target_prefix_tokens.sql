-- What the model we were moving *to* already held, as the arithmetic saw it.
--
-- 014 fixed the other half of this pair: `cache_warmth` now records the probe
-- of the model being moved **away from**, which is what §2's stay-or-move
-- arithmetic prices a rebuild against. This column records the probe of the
-- model being moved **to**, which until now was not taken at all.
--
-- **Why it was missing.** `expected_value` charged the whole prefix at the
-- target's 5-minute write rate on the first call, unconditionally -- as if
-- every target's cache were empty. §3 says otherwise, and says it as the
-- consequence worth exploiting: *warmth is a question about a model, not about
-- a conversation.* A `CacheScope` deliberately excludes session, so routing
-- away leaves the old model's entry live and a switch back inside its TTL reads
-- warm. Two cases paid for the omission -- a lineage returning to a tier it
-- escalated off, and a sibling lineage that had already warmed the target in
-- the shared scope. Both were priced as full rebuilds they would not pay.
--
-- The overstatement is bounded by `prefix * (cache_write_5m - cache_read)`,
-- which at shipped Haiku rates is about $0.115 per 100k tokens, and it always
-- pushed the decision toward holding. So the error cost savings rather than
-- money, which is why it survived this long.
--
-- **What is written here.** The credit that entered the formula, in tokens,
-- after the clamp against the incumbent's own prefix. Post-clamp rather than
-- the raw probe, deliberately: the two differ exactly when the target's entry
-- describes a longer prefix than the incumbent's -- the two probes walk back to
-- breakpoints chosen independently in two different scopes -- and the clamp is
-- what stands between the formula and a saving manufactured out of arithmetic.
-- Recording the raw figure would leave that invisible in the one place it could
-- be audited.
--
-- **Null is not zero.** Null means the arithmetic never ran: named traffic, no
-- incumbent, a cold or unmarked one, an escalation, an equal-rank target, or a
-- pair the price table could not cover. Zero means it ran and the target held
-- nothing -- which is how every downgrade was priced before this change. The
-- distinction is the measurement: over the non-null rows,
--
--   count(*) filter (where target_prefix_tokens > 0)::float / count(*)
--
-- is how often the credit was worth anything at all, and it collapses to
-- unanswerable if null and zero are allowed to mean the same thing.
--
-- **No backfill.** The target was never probed, so no historical row can be
-- recovered. Rows before 2026-09-16 are null because nothing asked, not because
-- nothing was there; `route_reason <> 'inherited'` rows across that date are
-- not the same measurement. The same boundary 014 drew, for the same reason.
alter table requests add column if not exists target_prefix_tokens bigint;

comment on column requests.target_prefix_tokens is
    'Prefix the downgrade target already held, in tokens, as credited by the '
    'stay-or-move arithmetic -- post-clamp against the incumbent''s prefix. '
    'Null means the arithmetic did not run; 0 means it ran and credited '
    'nothing. Added 2026-09-16 (016); no backfill.';

-- The credited moves, which is the only reason this column exists. Partial on
-- the non-zero credit so the index stays the size of the thing being studied
-- rather than the size of the traffic -- the same shape 011 uses for holds.
create index if not exists requests_target_prefix_credited
    on requests (received_at desc)
    where target_prefix_tokens > 0;
