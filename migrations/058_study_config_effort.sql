-- The reasoning effort a config's runs start their harness with (docs/internal/studies.md,
-- "Effort"; AL-270): one for the baseline and one for every candidate, chosen
-- when the study is made. Null is the harness's own default, which is what
-- every config made before 058 ran with. Part of the config's identity when
-- set, so a run made at one effort is never reused for another.
alter table study_configs add column if not exists effort text;
alter table study_configs drop constraint if exists study_configs_effort_check;
alter table study_configs add constraint study_configs_effort_check
    check (effort in ('low', 'medium', 'high', 'xhigh', 'max'));
