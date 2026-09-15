-- R5: what the rules would have chosen, beside what actually served.
--
-- From R5 the routing rules and the expected-value arithmetic are live, so
-- `route_model` is a real choice rather than always the default tier. That
-- makes a new question askable and, without this column, unanswerable: how
-- often did the arithmetic decide **not** to move, and what did holding cost?
--
-- A hold records `route_reason = 'inherited'`, which is exactly what an
-- ordinary mid-turn continuation records -- correctly, because a hold *is*
-- serving the lineage's decision. So the hold is invisible in `route_reason`
-- and invisible in `route_model`, which names the incumbent either way. This
-- column is the only place the counterfactual survives.
--
-- Null means no decision of this request's own was taken: named traffic, a
-- continuation, an inherit, or a classifier fall-through that never reached
-- the rules. Non-null and equal to `route_model` means the rules chose and the
-- choice was applied. Non-null and different means something held it --
-- §2's arithmetic, an equal-rank target, or one of §8's two target rows, and
-- `route_reason` says which.
alter table requests add column if not exists predicted_model text;

-- The holds, which is the only reason this column exists. Partial on the
-- disagreement so the index stays the size of the thing being studied rather
-- than the size of the traffic.
create index if not exists requests_predicted_held
    on requests (received_at desc)
    where predicted_model is not null and predicted_model is distinct from route_model;
