-- GitHub failing a fix's blame, told apart from a fix with nothing to blame
-- (docs/internal/metrics.md §6, AL-317). Both were `no-blame`, which the sweep retried
-- only for two weeks after the close and the page counted as a fix that
-- pointed to no one PR.
--
-- blame-failed: GitHub blamed none of the fix's files. The trace failed, and
-- is tried again; a row already blamed for the same fix is kept instead.
alter table defects drop constraint if exists defects_origin_resolver_check;
alter table defects add constraint defects_origin_resolver_check
    check (origin_resolver in ('gate', 'agent', 'none', 'no-blame', 'blame-failed'));

-- The files GitHub failed to blame on the row's last trace, left out of its
-- evidence (their removed lines still count in the gate's share, for no
-- one). A row with any is tried again, and never replaces one blamed from
-- every file of the same fix.
alter table defects add column if not exists unblamed_paths text[] not null default '{}';
