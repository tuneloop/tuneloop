-- Gateway API keys.
--
-- Only the hash is stored. The raw key is shown once at creation and is
-- unrecoverable afterwards, which is the property that makes losing the
-- database not a credential disclosure.
--
-- There is deliberately no `last_used_at` column. Updating it would mean a
-- write on the request path, which is the one thing this gateway does not do;
-- captured requests already carry `key_prefix`, so last use and request counts
-- are a query over `requests` rather than a second write path.

create table if not exists api_keys (
    id          text        primary key,
    name        text        not null,
    -- First characters of the raw key: safe to display, useless alone, and how
    -- a row is matched to the `key_prefix` on captured requests.
    prefix      text        not null,
    hash        text        not null unique,
    created_at  timestamptz not null default now(),
    revoked_at  timestamptz
);

create index if not exists api_keys_active on api_keys (hash) where revoked_at is null;
create index if not exists api_keys_prefix on api_keys (prefix);
