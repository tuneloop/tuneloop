-- The editing surface for routing.
--
-- One row per organization in `org_routing`, and the ladder and rules beside
-- it. An organization with no row here publishes no `routing:` section, which
-- is the shape every deployment has until it opts in: with no routing block
-- there is no id meaning "choose for me" and every request is served the model
-- it names.
create table if not exists org_routing (
    org_id                 text    primary key references organizations (id) on delete cascade,
    -- The id a client asks for to get a routed model. Configured rather than
    -- constant because it is a public name.
    model_id               text    not null default 'tuneloop-auto',
    -- Where everything goes when nothing else decides -- including a classifier
    -- timeout, an unreadable body and a pin miss. It is the *safe* tier, not
    -- the cheap one.
    default_tier           text    not null,
    horizon_calls          integer not null default 3,
    output_tokens_per_call bigint  not null default 350,
    switch_threshold_usd   double precision not null default 0,
    health_cooldown_ms     bigint  not null default 60000,
    -- The classifier is a sibling section in the compiled document rather than
    -- part of `routing:`, but it is edited on the same screen and an
    -- organization has at most one, so it lives on this row. Null means no
    -- `classifier:` section is published and the org's turns stay unlabelled.
    classifier_model       text,
    classifier_timeout_ms  bigint  not null default 1200,
    updated_at             timestamptz not null default now()
);

create table if not exists org_tiers (
    id       text    primary key,
    org_id   text    not null references organizations (id) on delete cascade,
    -- The id rules name. Not this row's key: a tier can be renamed.
    tier_id  text    not null,
    -- **The order is the rank.** Escalation compares positions in this list,
    -- which is why rules name tier ids and not models.
    position integer not null default 0,
    unique (org_id, tier_id)
);

create index if not exists org_tiers_org on org_tiers (org_id, position);

create table if not exists org_tier_options (
    id       text    primary key,
    tier_id  text    not null references org_tiers (id) on delete cascade,
    -- A gateway model id, resolved through the registry like everything else.
    model    text    not null,
    -- A fallback list, in order: when the first cannot be served the next one
    -- does, and the lineage follows it for the rest of the turn.
    position integer not null default 0,
    -- A tier may not list one model twice: the second entry can never be
    -- reached, because whatever made the first unservable makes this one
    -- unservable too. Refused by the validator as well; caught here so a typo
    -- fails where it was typed.
    unique (tier_id, model)
);

create table if not exists org_routing_rules (
    id                   text    primary key,
    org_id               text    not null references organizations (id) on delete cascade,
    -- The tier this rule routes to.
    --
    -- A composite foreign key rather than a bare string, and the two halves of
    -- its behaviour are chosen separately.
    --
    -- **`on delete restrict`**: deleting a tier that rules point at is a
    -- decision about those rules, and cascading would delete routing policy as
    -- a side effect of tidying a ladder. Refusing makes the UI say "three rules
    -- route here" instead.
    --
    -- **`on update cascade`**: renaming a tier must carry its rules with it. A
    -- rename is a display change, not a routing change, and without this the
    -- rename is refused outright by the constraint -- which was exactly what
    -- happened the first time it was tried.
    tier_id              text    not null,
    -- Empty array means "don't care about this dimension". All three empty is
    -- a rule that matches everything, which the validator refuses: that is
    -- what `default_tier` is for, and a second catch-all is a second place to
    -- look.
    match_task_type      text[]  not null default '{}',
    match_harness_prompt text[]  not null default '{}',
    match_complexity     text[]  not null default '{}',
    position             integer not null default 0,
    foreign key (org_id, tier_id) references org_tiers (org_id, tier_id)
        on update cascade on delete restrict
);

create index if not exists org_routing_rules_org on org_routing_rules (org_id, position);

-- The platform's default ladder, which a new organization tracks until it
-- edits one thing.
--
-- **One JSONB document rather than a mirror of the four tables above**, which
-- is where this departs from the sketch in `docs/internal/control-plane.md`. The reason
-- is that the template is never edited through the UI and cannot be validated
-- on its own -- it names models (`claude-haiku-4-5`) that only an
-- organization's own providers can serve, so there is no document to check it
-- against. The only operation is forking it into an org's rows. A mirror of
-- four tables would double every future column change for a table nobody
-- edits, to make one INSERT...SELECT out of one parse.
create table if not exists system_routing_template (
    -- A single row, enforced. Two templates would mean deciding which one a
    -- new organization tracks, and there is no principled answer.
    id         integer     primary key default 1 check (id = 1),
    -- The `routing:` block as it appears in a compiled document, minus the
    -- providers it cannot know about.
    document   jsonb       not null,
    -- Bumped when the platform changes the template. An organization still on
    -- 'template' picks up the change at its next publish; one that has forked
    -- does not, which is what `routing_source` records.
    version    integer     not null default 1,
    updated_at timestamptz not null default now()
);

-- Seeded from the routing block of the `router.config.yaml` this repository
-- shipped until R5 deleted it (recovered from `a165f03^`). That file was the
-- platform's own ladder, measured rather than invented: `horizon_calls` is the
-- cluster's median API calls per decision, `output_tokens_per_call` the mean of
-- 406 priced captured rows, and the four rules are auto-routing.md's tiering.
--
-- **One deliberate departure from that file: the Bedrock fallback options are
-- dropped.** It listed each tier as the Anthropic id followed by the Bedrock
-- alias for the same model, which is the right ladder for a deployment that
-- has both providers -- and an immediate `UnservableTierModel` for a new
-- organization that has neither. A template every new org fails to publish is
-- not a default. An organization that configures Bedrock adds the fallback
-- when it forks, which is the edit that makes the ladder its own anyway.
--
-- `on conflict do nothing`: re-running a migration must not overwrite a
-- template the platform has since edited.
insert into system_routing_template (id, document) values (1, '{
  "model_id": "tuneloop-auto",
  "default_tier": "t3",
  "horizon_calls": 3,
  "output_tokens_per_call": 350,
  "switch_threshold_usd": 0.0,
  "health_cooldown_ms": 60000,
  "tiers": [
    {"id": "t1", "options": [{"model": "claude-haiku-4-5"}]},
    {"id": "t2", "options": [{"model": "claude-sonnet-5"}]},
    {"id": "t3", "options": [{"model": "claude-opus-5"}]}
  ],
  "rules": [
    {"match": {"harness_prompt": ["security_monitor", "conversation_title"]}, "tier": "t1"},
    {"match": {"task_type": ["coding:explore", "writing:*"]}, "tier": "t1"},
    {"match": {"task_type": ["coding:implement", "coding:debug", "coding:testing"]}, "tier": "t2"},
    {"match": {"task_type": ["coding:plan", "coding:review"]}, "tier": "t3"}
  ]
}'::jsonb) on conflict (id) do nothing;
