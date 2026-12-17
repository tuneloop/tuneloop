-- Routing without tiers (docs/internal/tierless-routing.md).
--
-- Each rule names an ordered list of models, and `default` -- an ordered list
-- too -- replaces `default_tier`. A model's rank is its output price, which
-- the gateway's compiler writes into the snapshot at publish, so nothing here
-- stores a rank: a list's order is only its fallback order.
--
-- **The rows are converted; published snapshots are not.** Each rule takes its
-- tier's options and the default takes the default tier's, so the next
-- publish yields the new shape with the models the organization already had.
-- A tiered snapshot already published stops loading on the gateway that reads
-- lists, and the organization republishes.
--
-- **Irreversible.** The tier tables and the two tier columns are dropped once
-- their models have been copied: a ladder's order was its rank, and lists have
-- no place to put one back.

-- A rule's models, in fallback order.
create table if not exists org_rule_models (
    rule_id  text    not null references org_routing_rules (id) on delete cascade,
    -- A gateway model id, resolved through the registry like everything else.
    model    text    not null,
    position integer not null,
    primary key (rule_id, position),
    -- A list may not name one model twice: the second entry can never be
    -- reached, because whatever made the first unservable makes this one
    -- unservable too. Refused by the validator as well; caught here so a typo
    -- fails where it was typed.
    unique (rule_id, model)
);

-- `routing.default`: where everything goes that nothing else decides -- a label
-- no rule names, no label, a classifier fall-through with nothing to hold, a
-- request the chosen model cannot serve. The safe list, not the cheap one.
-- Goes with the routing row: disabling routing removes it.
create table if not exists org_default_models (
    org_id   text    not null references org_routing (org_id) on delete cascade,
    model    text    not null,
    position integer not null,
    primary key (org_id, position),
    unique (org_id, model)
);

-- Each rule takes its tier's options, in their order. Renumbered from zero,
-- because option positions were never held unique.
insert into org_rule_models (rule_id, model, position)
select r.id,
       o.model,
       (row_number() over (partition by r.id order by o.position, o.model) - 1)::integer
  from org_routing_rules r
  join org_tiers t on t.org_id = r.org_id and t.tier_id = r.tier_id
  join org_tier_options o on o.tier_id = t.id
on conflict do nothing;

-- The default takes the default tier's. An organization whose default tier
-- named nothing gets an empty default, which the validator refuses at publish
-- by name -- the same answer it gave before.
insert into org_default_models (org_id, model, position)
select g.org_id,
       o.model,
       (row_number() over (partition by g.org_id order by o.position, o.model) - 1)::integer
  from org_routing g
  join org_tiers t on t.org_id = g.org_id and t.tier_id = g.default_tier
  join org_tier_options o on o.tier_id = t.id
on conflict do nothing;

-- Dropping the column drops the composite foreign key to `org_tiers` with it.
alter table org_routing_rules drop column if exists tier_id;
alter table org_routing drop column if exists default_tier;
drop table if exists org_tier_options;
drop table if exists org_tiers;

-- The platform template, in the same shape: `default` is the default tier's
-- options and each rule takes its tier's, converted from whatever the document
-- holds now rather than restated, so a template the platform has edited since
-- 005 converts as it stands. Everything else in it -- the seed signals, the
-- arithmetic's numbers -- is kept.
--
-- The version is bumped: an organization still tracking the template is
-- offered the new shape, which is what tracking means.
update system_routing_template t
   set document = (t.document - 'tiers' - 'default_tier' - 'rules') || jsonb_build_object(
         'default', coalesce((
           select jsonb_agg(option -> 'model' order by tier_index, option_index)
             from jsonb_array_elements(t.document -> 'tiers') with ordinality as tiers (tier, tier_index),
                  jsonb_array_elements(tier -> 'options') with ordinality as options (option, option_index)
            where tier ->> 'id' = t.document ->> 'default_tier'
         ), '[]'::jsonb),
         'rules', coalesce((
           select jsonb_agg(
                    jsonb_build_object(
                      'match', rule -> 'match',
                      'models', coalesce((
                        select jsonb_agg(option -> 'model' order by option_index)
                          from jsonb_array_elements(t.document -> 'tiers') as tiers (tier),
                               jsonb_array_elements(tier -> 'options') with ordinality as options (option, option_index)
                         where tier ->> 'id' = rule ->> 'tier'
                      ), '[]'::jsonb)
                    )
                    order by rule_index
                  )
             from jsonb_array_elements(t.document -> 'rules') with ordinality as rules (rule, rule_index)
         ), '[]'::jsonb)
       ),
       version = t.version + 1,
       updated_at = now()
 where t.document ? 'tiers';
