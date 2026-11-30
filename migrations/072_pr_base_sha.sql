-- A PR's base commit: GitHub's `base.sha`, the base branch's tip as the PR was last compared, and as it merged.
-- Content match diffs the PR's head against its merge base with this commit, as enterprise does. It replaces
-- `merge_commit_sha`, which GitHub's API version 2026-03-10 no longer returns.
alter table pull_requests add column base_sha text;
alter table pull_requests drop column merge_commit_sha;
