-- The dataset builder (docs/dataset-builder.md): a dataset filtered by
-- signals, filled first from tasks already frozen that match, then by mining
-- only the candidates that match, in rounds until it is full.
--
-- Gateway ledger, as `datasets` is (029): the mining service writes it, and
-- both it and the control plane read the views.

-- `{signal: [values]}`: a task matches when, for every signal named, its
-- label is one of the values. Null is every task.
alter table datasets add column if not exists filters jsonb;
-- The mining round, and how many tasks the dataset held when it began. A
-- dataset short once its tasks have all ended is mined again for the rest,
-- unless that round added none (`db.close_datasets`).
alter table datasets add column if not exists round integer not null default 1;
alter table datasets add column if not exists round_started_with integer not null default 0;
-- Why a done dataset holds fewer tasks than its size.
alter table datasets add column if not exists short_reason text;

-- Whether a task's labels pass a dataset's filters: the one definition, which
-- the worker's claims, these views and the control plane all call. A task with
-- no label for a filtered signal does not pass: a turn still short of data, or
-- a session that never sent a header signal's header.
create or replace function tr_labels_match(labels jsonb, filters jsonb) returns boolean
language sql immutable as $$
    select filters is null or not exists (
        select 1 from jsonb_each(filters) f
         where not coalesce(f.value ? (labels ->> f.key), false))
$$;

-- The sessions mining could pick in [p_since, p_until): rebuilt, and not
-- marked synthetic (041: a replay, or the mining model's own calls, which say
-- so themselves). A dataset picks from these
-- (`db._PICKABLE`), and the control plane counts those no dataset has picked
-- yet, so the two agree on what is mineable.
create or replace function tr_mineable_sessions(p_org text, p_since timestamptz, p_until timestamptz)
returns table (session_id text, key_id text, started_at timestamptz)
language sql stable as $$
    select s.session_id, s.key_id, s.started_at
    from sessions s
    where s.org_id = p_org
      and exists (select 1 from session_blobs b where b.org_id = s.org_id and b.session_id = s.session_id)
      and (p_since is null or s.started_at >= p_since)
      and (p_until is null or s.started_at < p_until)
      and s.synthetic is null
$$;

-- The frozen tasks whose sessions started in [p_since, p_until) and are not
-- marked synthetic, each task's latest freezing: what a dataset reuses from
-- (`tr_dataset_pool`), and what the control plane's builder lists for one
-- being made. A task frozen from a replay is never developer work to reuse.
create or replace function tr_frozen_in_range(p_org text, p_since timestamptz, p_until timestamptz)
returns table (task_id text, task_key text, session_id text, labels jsonb, frozen_at timestamptz, key_id text)
language sql stable as $$
    select t.id, t.task_key, t.session_id, t.labels, t.frozen_at, s.key_id
    from (select distinct on (u.task_key) u.id, u.task_key, u.session_id, u.labels, u.frozen_at
            from tr_tasks u where u.org_id = p_org
           order by u.task_key, u.frozen_at desc, u.id) t
    join sessions s on s.org_id = p_org and s.session_id = t.session_id
    where (p_since is null or s.started_at >= p_since)
      and (p_until is null or s.started_at < p_until)
      and s.synthetic is null
$$;

-- A dataset's mined candidates: its sessions' candidates under its question
-- and segmenter (`tr_mining_candidates`: fix spans included, less those a span
-- replaced) that its filters take. Every claim reads this rather than the
-- join, so a candidate no ready dataset's filters take is cut and kept, but
-- never snapshotted.
create or replace view tr_dataset_candidates as
select d.id as dataset_id, c.*
from datasets d
join dataset_sessions ds on ds.org_id = d.org_id and ds.dataset_id = d.id
join tr_mining_candidates c on c.org_id = d.org_id and c.session_id = ds.session_id
                           and c.fingerprint = d.fingerprint and c.segmenter_version = d.segmenter_version
where tr_labels_match(c.labels, d.filters);

-- The frozen tasks a dataset may hold, each task's latest freezing:
--
-- - those of its own candidates, as before;
-- - any other from its range (`tr_frozen_in_range`) whose labels, as frozen,
--   its filters take, on its owners' keys when it names any. A task frozen
--   for another dataset, or before this one was made, is reused rather than
--   mined again.
--
-- The first is not a case of the second: a candidate's labels are its
-- dataset's question's, and a task frozen under another question keeps that
-- one's.
create or replace view tr_dataset_pool as
with latest as (
    select distinct on (org_id, task_key) org_id, id, task_key, session_id, labels, frozen_at
    from tr_tasks
    order by org_id, task_key, frozen_at desc, id
)
select c.org_id, c.dataset_id, t.id as task_id, t.task_key, t.frozen_at
from tr_dataset_candidates c
join latest t on t.org_id = c.org_id and t.task_key = c.task_key
union
select d.org_id, d.id, t.task_id, t.task_key, t.frozen_at
from datasets d
cross join lateral tr_frozen_in_range(d.org_id, d.since, d.until) t
where tr_labels_match(t.labels, d.filters)
  and (d.owners is null
       or exists (select 1 from api_keys k where k.id = t.key_id and k.org_id = d.org_id
                   and k.user_id = any(d.owners)));

-- Where each of a dataset's tasks stands (039), now over its mined candidates
-- as its filters take them, and the tasks it reused (`reused`), which are
-- frozen from the start.
create or replace view tr_task_progress as
with every_task as (
    -- The dataset's own candidates, that its filters take.
    select c.org_id, c.dataset_id, c.task_key, c.session_id, c.agent_id, c.first_request_id, c.last_request_id,
           c.turns, c.task_type, c.labels, c.origin, c.derived_from, c.fix_root, false as reused
    from tr_dataset_candidates c
    union all
    -- The tasks it holds that are not among them: reused, frozen for another
    -- dataset or before it was made. Their span comes from the frozen task.
    select x.org_id, x.dataset_id, u.task_key, u.session_id,
           coalesce(u.host -> 'source' ->> 'agent_id', 'main'), u.host -> 'source' ->> 'first_request_id',
           u.host -> 'source' ->> 'last_request_id', (u.host -> 'source' ->> 'turns')::int, u.task_type, u.labels,
           case when sp.task_key is null then 'labels' else 'fix' end, sp.derived_from, sp.fix_root, true
    from dataset_tasks x
    join tr_tasks u on u.org_id = x.org_id and u.id = x.task_id
    left join lateral (select f.task_key, f.derived_from, f.fix_root from tr_fix_spans f
                        where f.org_id = u.org_id and f.task_key = u.task_key limit 1) sp on true
    where not exists (select 1 from tr_dataset_candidates c
                       where c.org_id = x.org_id and c.dataset_id = x.dataset_id and c.task_key = u.task_key)
),
t as (
    select d.org_id, d.id as dataset_id, c.task_key, c.session_id, c.agent_id, c.first_request_id,
           c.last_request_id, c.turns, c.task_type, c.labels, c.origin, c.derived_from, c.fix_root, c.reused,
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
    from every_task c
    join datasets d on d.org_id = c.org_id and d.id = c.dataset_id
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
       snapshot_status, draft_status, verify_status, fix_status, reused
from judged;
