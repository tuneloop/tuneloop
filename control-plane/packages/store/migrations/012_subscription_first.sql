-- Whether the router serves a caller from their own subscription first.
--
-- Null is "not chosen", and the gateway's compiler decides at publish: on
-- exactly when a provider forwards the caller's own subscription. So a setting
-- nobody chose follows the providers, rather than freezing whatever was true
-- when routing was enabled. Every row written before this column is null.
alter table org_routing add column if not exists use_subscription_models_first boolean;
