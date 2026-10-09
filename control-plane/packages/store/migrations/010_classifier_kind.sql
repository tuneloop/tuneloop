-- Whether the classifier is a generative model or a decision model.
--
-- `llm` asks any model a provider serves for one JSON object over its own
-- wire; `decision` asks a model with a decision API -- OpenAI's gpt-6-luna,
-- TypeSafe's Jev -- one typed question per signal. Every row written before
-- this column was an `llm` classifier, which is the default.
alter table org_routing add column if not exists classifier_kind text not null default 'llm'
    check (classifier_kind in ('llm', 'decision'));
