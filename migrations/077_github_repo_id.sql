-- GitHub's immutable numeric repository id on `github_repos`, so a repo
-- renamed or transferred on GitHub keeps its poll cursor and moves its
-- historical PRs, artifacts, defects, sessions and recipes with it.
alter table github_repos add column if not exists github_id bigint;
create unique index if not exists github_repos_github_id
    on github_repos (org_id, github_id)
    where github_id is not null;
