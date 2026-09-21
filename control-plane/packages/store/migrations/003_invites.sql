-- Outstanding invitations.
--
-- An invite does two things: it mints a `pending` row in `users` -- so the
-- member list can show who has been invited without a union across two tables,
-- and so the role an admin chose is decided once and stored where it will be
-- read -- and it records the token that claims that row. Accepting is an
-- `update ... where status = 'pending'`, which two concurrent accepts cannot
-- both win.
create table if not exists invites (
    id         text        primary key,
    org_id     text        not null references organizations (id) on delete cascade,
    -- The pending `users` row this invite claims. The cascade means revoking
    -- an invite is a delete of the user row, and deleting the user row cannot
    -- leave a token behind that still resolves.
    user_id    text        not null references users (id) on delete cascade,
    -- The address it was sent to, kept beside `users.email` on purpose: this
    -- is what was mailed and does not change if the account is later renamed.
    email      text        not null,
    -- sha256 hex of the token. The token itself is in the accept URL and is
    -- never stored -- an admin who can read this table still cannot accept an
    -- invitation on someone else's behalf. Unique so a lookup is by index
    -- rather than a scan, which also makes a token collision a write error
    -- instead of an ambiguous read.
    token_hash text        not null unique,
    -- Denormalized from `users.role` so the invite records what was offered,
    -- which is what an audit of "who granted admin" needs after the fact.
    role       text        not null check (role in ('owner', 'admin', 'member')),
    invited_by text        references users (id) on delete set null,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null,
    accepted_at timestamptz
);

create index if not exists invites_org on invites (org_id);
-- One outstanding invite per pending user: re-inviting replaces rather than
-- accumulates, so a revoked-then-reissued address cannot be claimed by the
-- token from the first attempt.
create unique index if not exists invites_user_outstanding
    on invites (user_id) where accepted_at is null;
