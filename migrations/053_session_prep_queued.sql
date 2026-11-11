-- A kept session's prep is `queued` from the moment a study keeps it, at the
-- mining service's prep version (`study/prep.py`), until a claim takes it:
-- queued → running → ok | failed. The control plane shows a session's latest
-- prep without knowing that version, so a session an earlier study prepped
-- showed the older prep as its own until the new one was claimed.
alter table session_prep drop constraint if exists session_prep_status_check;
alter table session_prep add constraint session_prep_status_check
    check (status in ('queued', 'running', 'ok', 'failed'));
