-- The segmenter's catch-up flag (segmenter 3, `mining/src/tuneloop_mining/segment.py`).
--
-- The mining model cuts a thread into tasks and gives each its task type, the
-- type of what the task finally delivered. The online classifier labels each
-- turn as it comes, and may reach that type only once the task's intent is
-- clear. Each candidate records the first of its turns, from 0, that the
-- organization's question labelled with the task's type; null when none was:
-- a task whose type routing never saw on its turns. Nothing is left out for
-- it. A candidate cut before segmenter 3 has none.
alter table tr_candidates add column if not exists type_reached_at integer;
