-- What each published version was compiled from (AL-255).
--
-- `org_config_versions.compiled` is the snapshot the gateway's validator
-- expanded, and there is no way back from it to the rows a person edits. This
-- keeps the rows themselves, as `readConfigRows` returned them at publish, so
-- that:
--
-- - the editing screens can say which sections of the draft differ from the
--   version that is running, by compiling both; and
-- - rolling back to a version restores its rows as well as moving the
--   pointer, so the draft is the running configuration again rather than
--   something one Publish away from undoing the rollback.
--
-- **The rows carry sealed credentials**, as `org_providers.credential` and the
-- snapshot itself do. Nothing serves this table.
--
-- A version published before this migration has no row here and cannot be
-- restored; the next publish makes one that can.
create table if not exists config_version_sources (
    org_id         text   not null,
    version        bigint not null,
    -- `ConfigRows`, JSON-encoded.
    rows           jsonb  not null,
    -- `organizations.routing_source` at publish: whether routing was still the
    -- platform template, which a restore puts back too.
    routing_source text   not null,
    primary key (org_id, version),
    foreign key (org_id, version) references org_config_versions (org_id, version) on delete cascade
);
