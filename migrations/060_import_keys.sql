-- Local session import (docs/internal/local-session-import.md, pieces 3 and 4).
--
-- **An import token is a key of its own kind.** The control plane mints it
-- into `api_keys` beside the gateway's keys, so a session it uploads belongs
-- to its holder by the rule every reader already follows: `sessions.key_id`,
-- then `api_keys.user_id`. It is revoked from the Keys tab like any key. The
-- gateway never loads one (`Store::active_keys`), so a token left in a shell
-- history can't make model calls.
alter table api_keys add column if not exists kind text not null default 'gateway';
alter table api_keys drop constraint if exists api_keys_kind_check;
alter table api_keys add constraint api_keys_kind_check check (kind in ('gateway', 'import'));

-- An imported session is a `sessions` row with `cost_source = 'import'` and no
-- captures. `router sessions` rebuilds from captures, so it leaves such a row
-- alone, and takes over once the gateway captures the session too: the
-- captured document replaces the imported one.
