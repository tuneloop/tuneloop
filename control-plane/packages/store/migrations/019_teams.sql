-- Teams, their dated memberships, and the team-lead role (docs/internal/metrics.md §2).
--
-- A team is a set of people, and nothing else: no repos, no visibility level.
-- Each person is on at most one team at a time. Only the control plane reads
-- these, so they are in this ledger beside `users`.

create table if not exists teams (
    org_id     text        not null references organizations (id) on delete cascade,
    id         text        not null,
    name       text        not null,
    created_at timestamptz not null default now(),
    primary key (org_id, id)
);
-- Names are unique within an organization, whatever their case: two teams
-- called "Platform" and "platform" can't be told apart in a picker.
create unique index if not exists teams_org_name on teams (org_id, lower(name));

-- Who was on which team, when. A session belongs to the team its owner was on
-- when it started, so a move keeps the past where it was:
--
-- - a person's first assignment covers all their history (`valid_from` null),
--   so a new team starts with its members' past sessions;
-- - a later move, or leaving, closes the current row now and opens the next
--   one now (`valid_from`), so it counts from the moment it is made.
--
-- The current row is the one with `valid_to` null; there is at most one.
-- Deleting a team deletes its rows, so its sessions become No team. Removing a
-- person from the organization closes their current row (`deleteMember`) and
-- keeps the rest, so the sessions they ran stay with the teams they ran them
-- on: `user_id` names no `users` row for that reason. A session finds its
-- person through its key, which outlives them too.
create table if not exists team_memberships (
    org_id     text        not null,
    user_id    text        not null,
    team_id    text        not null,
    valid_from timestamptz,
    valid_to   timestamptz,
    created_at timestamptz not null default now(),
    foreign key (org_id, team_id) references teams (org_id, id) on delete cascade,
    check (valid_from is null or valid_to is null or valid_from <= valid_to)
);
create unique index if not exists team_memberships_current on team_memberships (org_id, user_id)
    where valid_to is null;
create index if not exists team_memberships_user on team_memberships (org_id, user_id, valid_from);
create index if not exists team_memberships_team on team_memberships (org_id, team_id);

-- The team-lead role: a member who also sees their current team's sessions,
-- artifacts and metrics. Users and invitations both carry a role, so both
-- checks widen. 001 and 003 declared them inline, so their names are
-- Postgres's; each is dropped by its definition, not its name, as
-- enterprise's 004 does, and added back under a name of its own.
do $do$
declare
    c record;
begin
    for c in
        select conrelid::regclass as tbl, conname
          from pg_constraint
         where conrelid in ('users'::regclass, 'invites'::regclass)
           and contype = 'c'
           and pg_get_constraintdef(oid) like '%role%'
    loop
        execute format('alter table %s drop constraint %I', c.tbl, c.conname);
    end loop;
end
$do$;
alter table users add constraint users_role_check
    check (role in ('owner', 'admin', 'team-lead', 'member'));
alter table invites add constraint invites_role_check
    check (role in ('owner', 'admin', 'team-lead', 'member'));
