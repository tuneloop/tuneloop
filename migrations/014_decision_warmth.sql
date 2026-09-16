-- `cache_warmth` becomes the reading the router actually decided on.
--
-- No schema change. This migration exists because the column's *meaning*
-- changes here, and a column whose meaning changed on a date nobody wrote down
-- is worse than a column that was always wrong: the error is invisible at the
-- point it is read, which is the only point that matters.
--
-- **What it was.** 006 defined it as what the prefix shadow table said before
-- the response arrived, and `shadow.rs` produced it -- from the capture task,
-- scoped to `model_upstream`, the model the request was *served* on. In shadow
-- mode nothing routed, served and incumbent were the same model, and that was
-- the whole of the question.
--
-- **Why that stopped being true.** R5 put the decision on the request path,
-- and §2's `arbitrate` asks a different question than this column answered:
-- what does the model we are moving *away from* still hold? The shadow answers
-- for the model we moved *to* -- which, on exactly the turns where the router
-- moved, has usually never been probed before and so reads `cold`. `Cold` is
-- the branch that says a move is free. So the column recorded every move as
-- having been free, including the ones that paid a full prefix rebuild, and it
-- did so most reliably on the rows the number exists to judge. Not a noisy
-- measurement of the decision: a different measurement, shaped like it.
--
-- Found by trying to audit one: a session moved t3 -> t1 mid-conversation with
-- 47,701 tokens live on the incumbent, and the row said `cold`. Nothing in the
-- database could say whether the router had been right, because what it was
-- told was never written down.
--
-- **What it is now.** On a turn that took a decision with an incumbent to hold
-- against, this is the request path's own probe of that incumbent -- the value
-- `arbitrate` was handed. Everywhere else, unchanged: named traffic and turns
-- with no incumbent keep the shadow's counterfactual, which is honest there
-- because nothing asked on the path. Exactly the rule `pin_hit` has followed
-- since R5, and for the same reason.
--
-- **Null gains a meaning.** §8's third state: a prefix table that did not
-- answer. `arbitrate` treats it as warm so a blip never buys a rebuild, but no
-- prediction was made, and this column is scored against `cache_read_tokens` --
-- so recording one would enter the table's own outage into its error rate. The
-- written values are still `warm`, `cold`, `unmarked`; an unavailable table now
-- writes null rather than a guess.
--
-- **No backfill, and the boundary is sharp.** The deciding probe was never
-- recorded, so it cannot be recovered for any historical row. On routed traffic
-- -- `route_reason is not null and route_reason <> 'inherited'` -- rows before
-- 2026-09-16 and rows after are not the same measurement and must not be
-- aggregated together. Rows for named traffic are comparable throughout.

comment on column requests.cache_warmth is
    'What the router was told about the incumbent''s prefix when it decided: '
    'warm | cold | unmarked. On named traffic and turns with no incumbent, the '
    'shadow''s counterfactual instead. Null means no prediction was made -- '
    'including a prefix table that did not answer. Semantics changed '
    '2026-09-16 (014); not comparable across that date on routed traffic.';

comment on column requests.cache_prefix_tokens is
    'Prefix size behind a warm reading, in tokens -- what a move would rebuild. '
    'Follows cache_warmth: the deciding probe''s figure on a routed turn, the '
    'shadow''s otherwise. Null whenever cache_warmth is not warm.';
