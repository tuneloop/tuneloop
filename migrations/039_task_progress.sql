-- Where each of a dataset's tasks stands in mining (docs/benchmarks-ui.md): the
-- stage it reached, what came of it there, and whether it has come to an end.
-- The mining worker marks a ready dataset done once every one of its tasks has
-- ended (`db.close_datasets`), and the control plane's Benchmarks tab shows
-- the rows, so both read this one definition.
--
-- Gateway ledger, as 033-035 are: the mining service (`mining/`, Python)
-- writes `tr_mining_versions`, and both it and the control plane read the view.

-- The versions the mining worker's claims take, and its limits: what each
-- task's rows are read at. A row of another version is not the task's (a new
-- planner snapshots every task again). The worker records its own as it starts
-- (`db.record_versions`); seeded with today's, so the view is never read at
-- none.
create table if not exists tr_mining_versions (
    one              boolean     primary key default true check (one),
    snapshot_version integer     not null,
    draft_version    integer     not null,
    verify_version   integer     not null,
    -- The fix rounds a line of fixes gets, and the tries a failing job gets.
    max_rounds       integer     not null,
    max_attempts     integer     not null,
    updated_at       timestamptz not null default now()
);
insert into tr_mining_versions (snapshot_version, draft_version, verify_version, max_rounds, max_attempts)
values (2, 1, 1, 2, 3)
on conflict (one) do nothing;

-- One row per dataset and task (`tr_mining_candidates`: the candidates and the
-- spans fixes made, less those a span replaced).
--
-- `stage` is the first not done, in order: snapshot, draft, verify, fix (a
-- verdict of fix), freeze (a pass not frozen into this dataset yet), or
-- frozen. `status` is what came of it there:
--   waiting        nothing claimed it yet
--   running        claimed
--   retrying       failed, with tries left
--   gave_up        failed at every try (`max_attempts`)
--   dropped        a gate or the verifier dropped it (`reasons`, `dropped_by`)
--   out_of_rounds  judged fix with the line's rounds spent
--   unchanged      a fix ran and applied nothing that made a new version
--   frozen         frozen and held by this dataset
-- and `ended` is whether it stops there. A frozen task held only by another
-- dataset is not this one's end until it is attached (`db.attach_frozen`).
--
-- Every stage's row is the one at the recorded version: the snapshot by its
-- key (span, type, the organization's provider and Modal token, the planner's
-- version; `db._SNAPSHOT_KEY`), the draft job by drafting version, and the
-- verdict on the task's latest spec version by verifying version. Without a
-- sandbox setup no snapshot is the organization's, so its tasks wait.
create or replace view tr_task_progress as
with t as (
    select d.org_id, d.id as dataset_id, c.task_key, c.session_id, c.agent_id, c.first_request_id,
           c.last_request_id, c.turns, c.task_type, c.labels, c.origin, c.derived_from, c.fix_root,
           s.status as snapshot_status, s.attempts as snapshot_attempts, s.reasons as snapshot_reasons,
           j.status as draft_status, j.attempts as draft_attempts, j.reasons as draft_reasons,
           ld.version as spec_version,
           v.status as verify_status, v.verdict, v.attempts as verify_attempts, v.reasons as verify_reasons,
           v.checks as verify_checks, v.findings as verify_findings,
           f.status as fix_status, f.attempts as fix_attempts, f.reasons as fix_reasons,
           -- The line's spent rounds: the fixes that ran to the end, on any task of it.
           (select count(*) from tr_llm_fixes r
             where r.org_id = c.org_id and r.fix_root = coalesce(c.fix_root, c.task_key)
               and r.status = 'ok')::int as rounds,
           held.id as task_id,
           m.max_rounds, m.max_attempts
    from datasets d
    join dataset_sessions ds on ds.org_id = d.org_id and ds.dataset_id = d.id
    join tr_mining_candidates c on c.org_id = d.org_id and c.session_id = ds.session_id
                               and c.fingerprint = d.fingerprint and c.segmenter_version = d.segmenter_version
    left join tr_mining_versions m on true
    left join org_sandbox o on o.org_id = d.org_id
    left join tr_snapshots s
           on s.org_id = c.org_id
          and s.key = left(encode(sha256(convert_to(concat_ws('|', c.session_id, c.agent_id, c.first_request_id,
                                                              c.last_request_id, c.task_type, o.provider,
                                                              coalesce(o.modal_token_id, ''),
                                                              m.snapshot_version::text), 'UTF8')), 'hex'), 24)
    left join tr_draft_jobs j on j.org_id = c.org_id and j.task_key = c.task_key and j.draft_version = m.draft_version
    left join tr_latest_drafts ld on ld.org_id = c.org_id and ld.task_key = c.task_key
    left join tr_verifications v on v.org_id = c.org_id and v.task_key = c.task_key and v.version = ld.version
                                and v.verify_version = m.verify_version
    left join tr_llm_fixes f on f.org_id = c.org_id and f.task_key = c.task_key and f.version = ld.version
    left join lateral (
        select u.id from dataset_tasks x
        join tr_tasks u on u.org_id = x.org_id and u.id = x.task_id
        where x.org_id = d.org_id and x.dataset_id = d.id and u.task_key = c.task_key
        order by u.frozen_at desc limit 1) held on true
),
staged as (
    select t.*,
           case when task_id is not null then 'frozen'
                when snapshot_status is distinct from 'ok' then 'snapshot'
                when draft_status is distinct from 'ok' then 'draft'
                when verify_status is distinct from 'ok' or verdict is distinct from 'fix' and verdict is distinct from 'pass'
                    then 'verify'
                when verdict = 'pass' then 'freeze'
                else 'fix' end as stage
    from t
),
judged as (
    select staged.*,
           case stage
               when 'frozen' then 'frozen'
               when 'freeze' then 'waiting'
               when 'snapshot' then case when snapshot_status is null then 'waiting'
                                         when snapshot_status = 'failed' and snapshot_attempts >= max_attempts then 'gave_up'
                                         when snapshot_status = 'failed' then 'retrying'
                                         else snapshot_status end
               when 'draft' then case when draft_status is null then 'waiting'
                                      when draft_status = 'failed' and draft_attempts >= max_attempts then 'gave_up'
                                      when draft_status = 'failed' then 'retrying'
                                      else draft_status end
               when 'verify' then case when verify_status is null then 'waiting'
                                       when verify_status = 'failed' and verify_attempts >= max_attempts then 'gave_up'
                                       when verify_status = 'failed' then 'retrying'
                                       when verify_status = 'running' then 'running'
                                       when verdict = 'drop' then 'dropped'
                                       else 'waiting' end
               else case when fix_status is null and rounds >= max_rounds then 'out_of_rounds'
                         when fix_status is null then 'waiting'
                         when fix_status = 'ok' then 'unchanged'
                         when fix_status = 'failed' and fix_attempts >= max_attempts then 'gave_up'
                         when fix_status = 'failed' then 'retrying'
                         else fix_status end
           end as status
    from staged
)
select org_id, dataset_id, task_key, session_id, agent_id, first_request_id, last_request_id, turns, task_type,
       labels, origin, derived_from, fix_root, stage, status,
       status in ('frozen', 'dropped', 'gave_up', 'out_of_rounds', 'unchanged') as ended,
       -- Why, from the stage it stands at: the job's own reasons.
       coalesce(case stage when 'snapshot' then snapshot_reasons when 'draft' then draft_reasons
                           when 'verify' then verify_reasons when 'fix' then fix_reasons end, '[]'::jsonb) as reasons,
       -- A verdict of drop: the mechanical checks that failed with severity
       -- drop, and the verifier's criteria judged drop; its summary.
       case when stage = 'verify' and status = 'dropped' then coalesce((
           select jsonb_agg(name) from (
               select x ->> 'name' as name from jsonb_array_elements(verify_checks) x
                where x ->> 'ok' = 'false' and x ->> 'severity' = 'drop'
               union all
               select k from jsonb_each(coalesce(verify_findings -> 'criteria', '{}'::jsonb)) e(k, val)
                where val ->> 'verdict' = 'drop') n), '[]'::jsonb)
       end as dropped_by,
       verify_findings ->> 'summary' as verdict_summary,
       verdict, spec_version, rounds, task_id,
       snapshot_status, draft_status, verify_status, fix_status
from judged;
