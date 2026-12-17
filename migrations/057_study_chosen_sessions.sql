-- A study can be given sessions by hand (docs/internal/studies.md, "Sessions chosen by
-- hand"; AL-258), besides those it picks at random. The control plane writes
-- each one's row as it makes the study, unlabelled; the mining service labels
-- them first and keeps every one whose start resolves, touched by the rule or
-- not.
alter table study_sessions add column if not exists chosen boolean not null default false;

-- `sessions_wanted` is how many it picks at random, on top of those it was
-- given: none, when it was given its sessions alone. Before 057 a study was
-- given none, so it was all of them.
alter table studies drop constraint if exists studies_sessions_wanted_check;
alter table studies add constraint studies_sessions_wanted_check check (sessions_wanted >= 0);
