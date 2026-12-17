-- Signals: the dimensions a rule matches on, as rows an organization edits
-- (docs/internal/signals.md §11).
--
-- `task_type` and `complexity` stop being two columns on every rule and become
-- the first two rows of a list. A rule's matches move to a child table keyed by
-- signal name, so a rule can match on any signal the organization defines --
-- and deleting a signal a rule reads is a foreign-key refusal naming nothing
-- vaguer than the constraint, not a scan.

create table if not exists org_signals (
    id          text    primary key,
    org_id      text    not null references organizations (id) on delete cascade,
    -- The key in `match:`, on the row's `signals` object, and -- `_` as `-` --
    -- the `x-tuneloop-<name>` header a `header` signal reads. The gateway
    -- validates the spelling and the reserved names at publish.
    name        text    not null,
    method      text    not null check (method in ('llm', 'header')),
    -- Handed to the classifier under `{{signals}}`. Unused for a header signal,
    -- whose values never reach the prompt.
    description text    not null default '',
    position    integer not null default 0,
    unique (org_id, name)
);

create index if not exists org_signals_org on org_signals (org_id, position);

create table if not exists org_signal_values (
    id          text    primary key,
    signal_id   text    not null references org_signals (id) on delete cascade,
    value       text    not null,
    description text    not null default '',
    position    integer not null default 0,
    unique (signal_id, value)
);

-- Null is the default template, which the gateway owns and ships. A person who
-- edits one writes text here, and "revert" writes null back -- so "modified
-- from default" is a null test rather than a string comparison with a copy of
-- the default that could go stale.
alter table org_routing add column if not exists classifier_system_prompt text;
alter table org_routing add column if not exists classifier_user_template text;

create table if not exists org_rule_matches (
    id          text    primary key,
    rule_id     text    not null references org_routing_rules (id) on delete cascade,
    org_id      text    not null,
    signal_name text    not null,
    -- Exact names and trailing-`*` globs. Whether each covers a value the
    -- signal declares is the validator's question, asked at publish.
    patterns    text[]  not null,
    position    integer not null default 0,
    unique (rule_id, signal_name),
    -- **`on delete restrict`**: deleting a signal that rules read is a
    -- decision about those rules. **`on update cascade`**: renaming a signal
    -- carries its rules with it, as renaming a tier does.
    foreign key (org_id, signal_name) references org_signals (org_id, name)
        on update cascade on delete restrict
);

create index if not exists org_rule_matches_rule on org_rule_matches (rule_id, position);

-- The seed, which is the gateway's `Signals::seed()` exactly. A Rust test holds
-- this block to it (`the_control_plane_seeds_what_the_gateway_calls_the_seed`),
-- because a single differing byte would put a `signals:` block into every
-- organization's snapshot on its next publish.
--
-- Into the template without bumping its version: it adds the signals every
-- existing ladder already routes on, so nothing an organization tracking the
-- template is offered changes.
update system_routing_template
   set document = document || jsonb_build_object('signals', $seed$
[
  {
    "name": "task_type",
    "method": "llm",
    "description": "the USER'S GOAL, not the agent's activity (an implement task\nwhere the agent reads code all turn is still coding:implement).",
    "values": [
      {
        "name": "coding:plan",
        "description": ""
      },
      {
        "name": "coding:implement",
        "description": ""
      },
      {
        "name": "coding:debug",
        "description": ""
      },
      {
        "name": "coding:review",
        "description": ""
      },
      {
        "name": "coding:explore",
        "description": ""
      },
      {
        "name": "coding:testing",
        "description": ""
      },
      {
        "name": "writing:doc",
        "description": ""
      },
      {
        "name": "writing:email",
        "description": ""
      },
      {
        "name": "writing:summary",
        "description": ""
      },
      {
        "name": "other",
        "description": ""
      }
    ]
  },
  {
    "name": "complexity",
    "method": "llm",
    "description": "how big the TASK this turn advances looked WHEN IT\nWAS ASKED — no hindsight. Complexity belongs to the task, so every turn\ninside it inherits it: \"do phase 5 now\" inside a multi-phase build is\nsubstantial, because the task is the build, not the phase.",
    "values": [
      {
        "name": "trivial",
        "description": "one-liner; no thought required (typo, rename, bump a constant)"
      },
      {
        "name": "routine",
        "description": "clear scope, known shape, one or two files"
      },
      {
        "name": "substantial",
        "description": "multi-file, design decisions needed, but bounded"
      },
      {
        "name": "open-ended",
        "description": "ambiguous scope, exploratory, will iterate"
      }
    ]
  }
]
$seed$::jsonb)
 where id = 1 and not document ? 'signals';

-- Every organization that routes gets the seed as its own rows. One that does
-- not has nowhere to use a signal -- rules and the classifier live on the
-- routing row -- and is seeded when it enables routing.
insert into org_signals (id, org_id, name, method, description, position)
select 'sig_' || substr(md5(r.org_id || (s.signal->>'name')), 1, 16),
       r.org_id, s.signal->>'name', s.signal->>'method', s.signal->>'description',
       (s.ordinality - 1)::integer
  from org_routing r
 cross join system_routing_template t
 cross join lateral jsonb_array_elements(t.document->'signals') with ordinality as s(signal, ordinality)
 where t.id = 1
on conflict (org_id, name) do nothing;

insert into org_signal_values (id, signal_id, value, description, position)
select 'sgv_' || substr(md5(g.id || (v.value->>'name')), 1, 16),
       g.id, v.value->>'name', v.value->>'description', (v.ordinality - 1)::integer
  from org_signals g
 cross join system_routing_template t
 cross join lateral jsonb_array_elements(t.document->'signals') as s(signal)
 cross join lateral jsonb_array_elements(s.signal->'values') with ordinality as v(value, ordinality)
 where t.id = 1 and s.signal->>'name' = g.name
on conflict (signal_id, value) do nothing;

-- The two typed dimensions, as match rows. Positions follow the order the
-- compiler used to write them in, which is what makes a published document
-- compile the same before and after this migration -- the migration's test.
insert into org_rule_matches (id, rule_id, org_id, signal_name, patterns, position)
select 'rmt_' || substr(md5(id || 'task_type'), 1, 16), id, org_id, 'task_type', match_task_type, 0
  from org_routing_rules where cardinality(match_task_type) > 0
on conflict (rule_id, signal_name) do nothing;

insert into org_rule_matches (id, rule_id, org_id, signal_name, patterns, position)
select 'rmt_' || substr(md5(id || 'complexity'), 1, 16), id, org_id, 'complexity', match_complexity, 1
  from org_routing_rules where cardinality(match_complexity) > 0
on conflict (rule_id, signal_name) do nothing;

alter table org_routing_rules drop column if exists match_task_type;
alter table org_routing_rules drop column if exists match_complexity;
