-- When each of a study's steps ran (docs/internal/studies.md, "A study's steps";
-- AL-295), so its page can list them with their times: the harness image,
-- the base image, the recipe agent, each repo's image build, the session
-- preps, then the runs. A step finished before the study began reads as
-- skipped there. The runs had their times already (`study_runs.started_at`).

-- The harness image's claim, and how this claim makes it: `pull` (the
-- published image, on Docker) or `build` (Modal, or a pull that failed).
alter table harness_images add column if not exists started_at timestamptz;
alter table harness_images add column if not exists finished_at timestamptz;
alter table harness_images add column if not exists how text check (how in ('pull', 'build'));

-- A recipe request's own steps, this claim's: `base`, the base image fetched
-- onto the engine when it wasn't there ({since, until, pulled}; Docker only),
-- then `agent`, the recipe agent's run ({since}; it ends at `finished_at`).
alter table recipe_requests add column if not exists steps jsonb not null default '{}';

-- When a version's build was claimed (`finished_at`: when it ended).
alter table sandbox_recipes add column if not exists started_at timestamptz;

-- When a prep was claimed (`finished_at`: when it ended).
alter table session_prep add column if not exists started_at timestamptz;
