-- `cache_prefix_tokens` becomes the size of the prefix that was found.
--
-- No schema change. Like 014, this exists because the column's *meaning*
-- changes here and the change is invisible at the point the number is read.
--
-- **What it was.** The shadow table wrote one figure -- the whole request's
-- `cache_read + cache_creation` -- identically to every anchor the request
-- declared. A Claude Code turn declares three or four: the tool definitions,
-- the system prompt, and one or two sliding breakpoints in the conversation.
-- So a system prompt worth 3k tokens was recorded as worth 43k, because that
-- is what the *request* had cached, and a later probe that matched the system
-- prompt read 43k back out. The number was not a noisy measure of the prefix
-- at that key. It was a measure of a different prefix, stored under that key.
--
-- Nothing downstream could see this. A probe answers with the first live entry
-- it finds and reports its `tokens`; whether that figure described the entry it
-- came from was not a question the value's shape let anyone ask.
--
-- **What it is now.** The count is a property of the key: the cumulative size
-- of the prefix that key's digest covers, from the start of the request up to
-- that breakpoint. It is written at the tip alone -- the last breakpoint the
-- request declared -- because the tip is the only position whose size
-- `cache_read + cache_creation` actually measures. Earlier breakpoints are
-- still probed; they are simply not written from a request that cannot measure
-- them. They get their counts from the turns whose tip they were.
--
-- **The read path changed with it, and the two are one change.** The probe now
-- emulates Anthropic's backward walk -- roughly 20 content-block positions from
-- the tip, resuming at any earlier breakpoint -- instead of testing two fixed
-- anchors. That widens the median probe from 2 digests to 20. It also means a
-- warm reading now usually comes from a position *behind* the tip, which is
-- precisely the case the old per-request figure got wrong: a match several
-- turns back reported the length of the conversation that wrote it rather than
-- the length of the prefix it covers.
--
-- **Direction of the error.** The old figure overstated, and overstating the
-- prefix overstates what a move costs -- it holds conversations on an expensive
-- model against volume that would not have had to be rebuilt. That is the
-- expensive direction, and it is the one this column is used in: `arbitrate`
-- prices a switch against it.
--
-- **No backfill, and the boundary is sharp.** The per-key figure was never
-- recorded, and it cannot be recovered from a historical row: the row holds the
-- request's total, not the size of whichever prefix the probe matched. Rows
-- before 2026-09-16 and rows after are not the same measurement and must not be
-- aggregated together. This applies to *all* traffic, named included -- unlike
-- 014, whose boundary was routed traffic only, because this change is in the
-- table itself rather than in which probe the column reports.

comment on column requests.cache_prefix_tokens is
    'Size in tokens of the prefix the probe actually matched -- from the start '
    'of the request up to that breakpoint, not the whole request''s cached '
    'total. What a move would rebuild. Follows cache_warmth: the deciding '
    'probe''s figure on a routed turn, the shadow''s otherwise. Null whenever '
    'cache_warmth is not warm. Semantics changed 2026-09-16 (015); not '
    'comparable across that date on any traffic.';
