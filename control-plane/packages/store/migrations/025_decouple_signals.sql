-- Decouple signals and the classifier from auto-routing (`org_routing`) so an
-- organization can configure signals and a classifier, publish them, and run
-- signal-routed benchmark studies before enabling live auto-routing.

create table if not exists org_classifier (
    org_id         text    primary key references organizations (id) on delete cascade,
    kind           text    not null default 'llm' check (kind in ('llm', 'decision')),
    model          text,
    timeout_ms     bigint  not null default 1200,
    system_prompt  text,
    user_template  text,
    recheck_every  integer,
    recheck_max    integer,
    updated_at     timestamptz not null default now()
);

insert into org_classifier (
    org_id, kind, model, timeout_ms, system_prompt, user_template, recheck_every, recheck_max, updated_at
)
select org_id,
       classifier_kind,
       classifier_model,
       classifier_timeout_ms,
       classifier_system_prompt,
       classifier_user_template,
       classifier_recheck_every,
       classifier_recheck_max,
       updated_at
  from org_routing
on conflict (org_id) do nothing;

alter table org_routing drop column if exists classifier_kind;
alter table org_routing drop column if exists classifier_model;
alter table org_routing drop column if exists classifier_timeout_ms;
alter table org_routing drop column if exists classifier_system_prompt;
alter table org_routing drop column if exists classifier_user_template;
alter table org_routing drop column if exists classifier_recheck_every;
alter table org_routing drop column if exists classifier_recheck_max;
