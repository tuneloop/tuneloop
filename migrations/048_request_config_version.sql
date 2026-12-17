-- The published snapshot each request was served under
-- (docs/internal/draft-routing-configs.md). A routing draft runs on its
-- organization's active classifier and providers, so a publish mid-study
-- changes them under the study's runs; with this a study can flag the runs
-- that mixed versions. Written for all traffic, routed or not.
--
-- Also what recovers which rule decided a row, now that `route_tier` is not
-- written (docs/internal/tierless-routing.md): the row's labels against the rules of
-- this version.
--
-- Null on every row before this, and on a gateway serving a configuration
-- file, which has no version.
alter table requests add column if not exists config_version bigint;

comment on column requests.config_version is
    'The organization''s active_config_version this request was served under, '
    'as the gateway held it; null for a gateway serving a file. Added by 048.';
