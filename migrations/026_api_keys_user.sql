-- Every gateway key belongs to a user.
--
-- Identity for session analytics is the key (docs/internal/session-analytics.md, E0):
-- a request is attributed to whoever the key that authenticated it belongs to,
-- resolved through this column when reading rather than copied onto the
-- request, so correcting a key's user corrects its history.
--
-- **No foreign key, on purpose.** `users` is in the control plane's ledger,
-- which migrates *after* this one -- `router migrate` runs first, as the
-- gateway's init container -- so a reference from here would point at a table
-- a fresh database does not have yet. A bare `text`, like
-- `org_config_versions.published_by`, for the same reason. The control plane
-- is the only writer of this table and checks the user is in the key's
-- organization when it mints; removing a member revokes their keys there too.
alter table api_keys add column if not exists user_id text;

-- Existing keys go to their organization's earliest active owner, else its
-- earliest active admin. A placeholder, accepted as one: the keys predate the
-- rule and nothing recorded who held them.
--
-- Guarded on `users` existing, because on a fresh database it does not yet --
-- and on a fresh database `api_keys` is empty, so there is nothing to assign.
-- Unqualified on purpose: every runner sets `search_path` to the one schema it
-- migrates, so this finds the `users` beside this `api_keys` and no other.
--
-- An organization with keys and nobody to give them to **fails the
-- migration**, naming it. 019 deleted the keys it could not assign; this
-- refuses instead, because these keys are live credentials someone is using,
-- and the fix -- invite an owner, or revoke the keys and remove them -- is a
-- decision about that organization, not one a migration should make.
do $$
declare
    stranded text;
begin
    if to_regclass('users') is not null then
        update api_keys k
           set user_id = (
               select u.id
                 from users u
                where u.org_id = k.org_id
                  and u.status = 'active'
                  and u.role in ('owner', 'admin')
                order by (u.role = 'owner') desc, u.created_at, u.id
                limit 1
           )
         where k.user_id is null;
    end if;

    select string_agg(distinct org_id, ', ' order by org_id)
      into stranded
      from api_keys
     where user_id is null;

    if stranded is not null then
        raise exception 'api_keys.user_id: no active owner or admin to give existing keys to in %', stranded
            using hint = 'Make someone in each an active owner or admin, or delete its keys, then re-run.';
    end if;
end $$;

alter table api_keys alter column user_id set not null;

comment on column api_keys.user_id is
    'The user this key belongs to (`users.id`, control-plane ledger; no foreign '
    'key across the boundary). Keys minted before 026 were given their org''s '
    'earliest active owner, else earliest active admin.';
