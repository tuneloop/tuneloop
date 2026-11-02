-- Sessions that only a harness's side calls opened.
--
-- The capture writer opened a session for every request that named one, and
-- harnesses send some of their own calls under an id of their own -- Codex its
-- titles, Claude Code its rate-limit probes -- so each became a session of one
-- request. The rebuild refuses those (no request on the main thread), so they
-- never reach the Sessions tab, but they fill `sessions` and every count over
-- it. `Store::touch_session` no longer opens a session for a side call; this
-- deletes the ones it already had.
--
-- A session goes when every request naming it in its organization is a side
-- call (`harness_prompt_kind` set) and there is at least one: a session with
-- no requests to judge it by is left alone. Matched on organization and id
-- alone, not on whose key the request was on, so a real request from anyone
-- keeps the session -- the narrower reading. One that has a document
-- (`session_blobs`) or that a dataset picked is kept whatever its requests,
-- since something was made from it; the mining tables name a session only
-- through a dataset's picks. `requests` is not touched: sessions are derived
-- from it.
--
-- The lock keeps capture writers off `sessions` while the delete runs. A
-- request written after the delete's snapshot could otherwise be counted
-- against a row the delete then removes, leaving a real session with no row
-- until its next request. The file runs as one transaction, so the lock is
-- held only until the delete commits.
lock table sessions in share row exclusive mode;

delete from sessions s
 where exists (select 1 from requests r
                where r.org_id = s.org_id and r.session_id = s.session_id
                  and r.harness_prompt_kind is not null)
   and not exists (select 1 from requests r
                    where r.org_id = s.org_id and r.session_id = s.session_id
                      and r.harness_prompt_kind is null)
   and not exists (select 1 from session_blobs b
                    where b.org_id = s.org_id and b.session_id = s.session_id)
   and not exists (select 1 from dataset_sessions d
                    where d.org_id = s.org_id and d.session_id = s.session_id);
