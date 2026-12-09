-- Antigravity (`agy`) as a replay and study harness (AL-334).
alter table replay_runs drop constraint if exists replay_runs_harness_check;
alter table replay_runs add constraint replay_runs_harness_check
    check (harness in ('claude-code', 'codex', 'opencode', 'pi', 'antigravity'));

alter table study_runs drop constraint if exists study_runs_harness_check;
alter table study_runs add constraint study_runs_harness_check
    check (harness in ('claude-code', 'codex', 'opencode', 'pi', 'antigravity'));
