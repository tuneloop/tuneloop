-- Browser login sessions.
--
-- A session is a random id in this table and the browser carries only that id,
-- in an httpOnly cookie. A row rather than a JWT because logout, suspension
-- and "sign out everywhere" have to take effect at once: a signed token is
-- valid until it expires no matter what the database says, and this control
-- plane is where someone revokes an admin's access in a hurry.
create table if not exists auth_sessions (
    id           text        primary key,
    user_id      text        not null references users (id) on delete cascade,
    created_at   timestamptz not null default now(),
    expires_at   timestamptz not null,
    -- Written on a throttle, not on every request -- see `auth-sessions.ts`.
    -- All it answers is "active recently", so a few minutes of staleness is
    -- the point rather than a defect.
    last_seen_at timestamptz not null default now()
);

-- "Sign out everywhere", and the cascade's own lookup.
create index if not exists auth_sessions_user on auth_sessions (user_id);
-- Expired rows are swept by a periodic delete; without this that sweep is a
-- sequential scan of every live session.
create index if not exists auth_sessions_expires on auth_sessions (expires_at);
