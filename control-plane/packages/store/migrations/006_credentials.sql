-- What a sealed credential carries besides the ciphertext.
--
-- `org_providers.credential` has held the `SealedCredential` since 004; this
-- adds the three columns around it that nothing can read from inside a jsonb
-- blob without knowing its per-kind shape.
--
-- `credential_key_version` is the one `docs/internal/control-plane.md` asks for by name,
-- and it is a column rather than a jsonb read because of what a rotation
-- actually needs: *find every provider still sealed under version N*. Reaching
-- that through the blob means `credential->'key'->>'key_version'` for an API
-- key and `credential->'access_key'->>'key_version'` for an AWS triple -- a
-- query that has to know the union, and a new kind silently drops out of the
-- sweep. The column does not care which kind it is.
--
-- The check constraint is what keeps the two honest. A provider whose
-- credential was cleared but whose version was left behind would read as sealed
-- to any rotation sweep and as unset to everything else; the two fields are one
-- fact and the database is where that is stated.
alter table org_providers
    add column if not exists credential_key_version integer,
    -- Who set it and when. Not an audit log -- there is no table of attempts --
    -- but a credential is the one thing here that is written and never read
    -- back, so "this was set on Tuesday by someone who has since left" is the
    -- only thing the surface can say about material nobody can look at.
    add column if not exists credential_set_at timestamptz,
    add column if not exists credential_set_by text;

-- `users` is in this ledger, unlike `org_config_versions.published_by` -- which
-- is a bare `text` precisely because it points across the boundary into a table
-- the gateway's migrations own. Here the reference is local, so it is a real
-- one, and removing a member leaves the credential in place with nobody named.
do $$
begin
    alter table org_providers
        add constraint org_providers_credential_set_by_fkey
        foreign key (credential_set_by) references users (id) on delete set null;
exception
    when duplicate_object then null;
end
$$;

do $$
begin
    alter table org_providers
        add constraint org_providers_credential_version_pairs
        check ((credential is null) = (credential_key_version is null));
exception
    when duplicate_object then null;
end
$$;

-- What a rotation sweeps. Partial, because a provider with no credential is
-- never a candidate and there is no version to compare it against.
create index if not exists org_providers_credential_key_version
    on org_providers (credential_key_version)
    where credential is not null;

comment on column org_providers.credential_key_version is
    'Which master key sealed this provider''s credential. A rotation finds its '
    'work here rather than by reaching into the per-kind shape of the blob.';
