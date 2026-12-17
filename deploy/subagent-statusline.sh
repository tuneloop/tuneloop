#!/bin/bash
# What auto-routing chose for each running subagent, in Claude Code's agent
# panel. Companion to `statusline.sh`, which does the same for the main
# thread — read that file's header first; the two rules it states apply here
# unchanged (never exit non-zero, never touch the network in the foreground).
#
# `subagentStatusLine` is a different contract from `statusLine`: it runs once
# per refresh tick, receives *every visible task row* as one JSON object on
# stdin, and answers with zero or more `{"id": "<task id>", "content": "<row
# body>"}` lines on stdout — one per row this script wants to override.
# Omitting a task's id entirely leaves Claude Code's own rendering alone,
# which is what happens for every subagent running on a named model: it has
# nothing to disambiguate, so this never mentions it. A task named here has
# its whole row replaced, not appended to — see the note above `render_suffix`
# for what that costs.
#
# **The join key.** A task's `id` is the same string the gateway keys a pin on
# as `x-claude-code-agent-id` (`lineage.rs`), and the payload's top-level
# `session_id` is the other half — confirmed against a live payload rather
# than assumed. So `(session_id, id)` is a real lineage, and `GET
# /v1/route?session_id=...&agent_id=...` (`app.rs`) answers about it exactly
# the way it answers about the main thread.
#
# **Self-contained on purpose.** This duplicates several small helpers from
# `statusline.sh` (the JSON reader, the staleness check, the credential
# lookup) rather than sourcing it. `CONNECT.md` installs one file per feature;
# a shared lib would mean two files to keep in sync on a laptop, and a missing
# lib would break the main statusline along with this one.
#
# **No colour, deliberately, unlike the main line.** `statusline.sh` colours
# the rank with an ANSI escape because `statusLine`'s stdout is a terminal
# string Claude Code prints as-is. Whether `subagentStatusLine`'s `content`
# field gets the same treatment is untested — the probe that confirmed the
# join key never exercised a real override. A raw escape code rendered as
# literal text is worse than a plain `1/3`, so this ships plain until that
# is confirmed. Reinstating colour, if confirmed safe, is `rank_colour()` from
# `statusline.sh` and one line here.

AUTO_MODEL_ID="${TUNELOOP_AUTO_MODEL_ID:-tuneloop-auto}"

# Independent of the main line's interval. One tick here can mean one
# `/v1/route` call per *visible task* — there is no batch form yet (open
# question, not blocking: see docs/internal/statusline.md §3.10) — so a busy agent
# panel is more calls per tick than the main line ever makes. Worth being able
# to tune separately from `TUNELOOP_STATUSLINE_REFRESH_SECONDS`.
REFRESH_AFTER_SECONDS="${TUNELOOP_SUBAGENT_STATUSLINE_REFRESH_SECONDS:-10}"
CURL_TIMEOUT_SECONDS="${TUNELOOP_SUBAGENT_STATUSLINE_TIMEOUT_SECONDS:-3}"

# A subdirectory of the main line's cache dir, not the same files: a task's
# cache is keyed on `session_id.id`, and nesting rather than sharing a prefix
# scheme avoids ever having to reason about whether the two could collide.
CACHE_DIR="${TUNELOOP_STATUSLINE_CACHE_DIR:-${TMPDIR:-/tmp}/tuneloop-statusline}/subagents"

# --- the ladder, identical text to statusline.sh's -----------------------

MARK="◆ auto"
LINE_NO_CREDENTIAL="$MARK"
LINE_UNAVAILABLE="$MARK · ?"
LINE_NO_DECISION="$MARK · no decision held"

# --- helpers, copied from statusline.sh (see its comments for the "why") -

JSON_READER=""
json_reader() {
  if [ -n "$JSON_READER" ]; then
    printf '%s' "$JSON_READER"
    return 0
  fi
  if command -v jq > /dev/null 2>&1; then
    JSON_READER="jq"
  elif command -v python3 > /dev/null 2>&1; then
    JSON_READER="python3"
  else
    JSON_READER="none"
  fi
  printf '%s' "$JSON_READER"
}

json_fields() {
  local reader filter=""
  reader=$(json_reader)

  case "$reader" in
    jq)
      local path
      for path in "$@"; do
        if [ -n "$filter" ]; then filter="$filter, "; fi
        filter="$filter.$path // \"\""
      done
      jq -r "$filter" 2>/dev/null
      ;;
    python3)
      python3 -c '
import sys, json
try:
    doc = json.load(sys.stdin)
except Exception:
    doc = {}
for path in sys.argv[1:]:
    value = doc
    for part in path.split("."):
        value = value.get(part) if isinstance(value, dict) else None
    print("" if value is None else value)
' "$@" 2>/dev/null
      ;;
    *)
      return 1
      ;;
  esac
}

# One compact JSON object per element of `.tasks`, so the caller can loop over
# subagents the way it loops over lines from any other command. Neither reader
# is asked to hand back a bash array of JSON — that round-trip through word
# splitting is exactly the kind of thing that breaks on a description
# containing a space or a quote.
task_list() {
  local reader
  reader=$(json_reader)

  case "$reader" in
    jq)
      jq -c '(.tasks // [])[]' 2>/dev/null
      ;;
    python3)
      python3 -c '
import sys, json
try:
    doc = json.load(sys.stdin)
except Exception:
    doc = {}
for task in doc.get("tasks") or []:
    print(json.dumps(task))
' 2>/dev/null
      ;;
    *)
      return 1
      ;;
  esac
}

# `{"id": ..., "content": ...}` on one line, built by the same reader that
# parsed the input — so once `json_reader` has ruled out "neither present"
# up front, every string this prints is correctly escaped by construction,
# including the raw `·` and `◆` bytes and anything a model wrote into a task
# description.
json_line() {
  local id="$1" content="$2" reader
  reader=$(json_reader)

  case "$reader" in
    jq)
      jq -cn --arg id "$id" --arg content "$content" '{id: $id, content: $content}' 2>/dev/null
      ;;
    python3)
      python3 -c 'import json, sys; print(json.dumps({"id": sys.argv[1], "content": sys.argv[2]}))' "$id" "$content" 2>/dev/null
      ;;
    *)
      return 1
      ;;
  esac
}

# Strip a trailing `[1m]` (any casing) -- copied from `statusline.sh`'s helper
# of the same name (see its comment for the "why": both spellings of the auto
# model reach a task's `model` field, and only the bare one matched here).
strip_1m_suffix() {
  local model="$1" tail lower
  if [ "${#model}" -lt 4 ]; then
    printf '%s' "$model"
    return 0
  fi
  tail="${model: -4}"
  lower=$(printf '%s' "$tail" | tr '[:upper:]' '[:lower:]')
  if [ "$lower" = "[1m]" ]; then
    printf '%s' "${model%????}"
  else
    printf '%s' "$model"
  fi
}

# The same charset check `statusline.sh` applies to a session id, reused for a
# task id too: both become part of a cache filename, and both arrive as a
# query parameter.
is_safe_id() {
  case "$1" in
    "" | *[!A-Za-z0-9._-]* ) return 1 ;;
    *..* ) return 1 ;;
    * ) return 0 ;;
  esac
}

is_older_than() {
  local path="$1" seconds="$2" now mtime
  [ -e "$path" ] || return 0

  now=$(date +%s 2>/dev/null) || return 0
  mtime=$(date -r "$path" +%s 2>/dev/null) || return 0
  case "$mtime" in
    ''|*[!0-9]*) return 0 ;;
  esac
  [ "$((now - mtime))" -ge "$seconds" ]
}

is_stale() {
  is_older_than "$1" "$REFRESH_AFTER_SECONDS"
}

write_line() {
  local cache="$1" stamp="$2" line="$3"
  local tmp="${cache}.$$"

  printf '%s' "$line" > "$tmp" 2>/dev/null || return 0
  mv -f "$tmp" "$cache" 2>/dev/null || rm -f "$tmp" 2>/dev/null
  : > "$stamp" 2>/dev/null
}

# --- turning a /v1/route response into the auto-suffix -------------------

# Same shape as statusline.sh's `render`, minus the colour (see the header
# comment) and minus the `$MARK →` lead-in duplicated per task — that gets
# joined to the task's own label by the caller instead, so a task with no
# label still reads correctly on its own.
render_suffix() {
  local response="$1" state model task complexity position of fields

  fields=$(printf '%s' "$response" \
    | json_fields state model task_type predicted_complexity rank.position rank.of)
  if [ -z "$fields" ]; then
    printf '%s' "$LINE_UNAVAILABLE"
    return 0
  fi

  {
    IFS= read -r state
    IFS= read -r model
    IFS= read -r task
    IFS= read -r complexity
    IFS= read -r position
    IFS= read -r of
  } <<EOF
$fields
EOF

  case "$state" in
    pinned) ;;
    no_decision) printf '%s' "$LINE_NO_DECISION"; return 0 ;;
    *) printf '%s' "$LINE_UNAVAILABLE"; return 0 ;;
  esac

  if [ -z "$model" ]; then
    printf '%s' "$LINE_UNAVAILABLE"
    return 0
  fi

  local line="$MARK → $model"
  # The model's place among the configuration's distinct prices, cheapest
  # first: `1/3`. Absent for a model no list names.
  if [ -n "$position" ] && [ -n "$of" ]; then
    line="$line · $((position + 1))/$of"
  fi
  if [ -n "$task" ]; then
    if [ -n "$complexity" ]; then
      line="$line · $task/$complexity"
    else
      line="$line · $task"
    fi
  fi
  printf '%s' "$line"
}

# --- the background refresh, one subagent at a time -----------------------

# Identical structure to statusline.sh's `refresh`/`refresh_locked`, split the
# same way for the same reason (the EXIT trap that would look right here does
# not fire in a background subshell on bash 3.2 — see that file). The only
# difference is the query string: `agent_id` names which half of the lineage
# this is.
refresh_task() {
  local session_id="$1" agent_id="$2" cache="$3" stamp="$4" lock="$5"

  mkdir -p "$CACHE_DIR" 2>/dev/null

  if [ -d "$lock" ] && is_older_than "$lock" 60; then
    rmdir "$lock" 2>/dev/null
  fi
  if ! mkdir "$lock" 2>/dev/null; then
    return 0
  fi

  refresh_task_locked "$session_id" "$agent_id" "$cache" "$stamp"
  rmdir "$lock" 2>/dev/null
  return 0
}

refresh_task_locked() {
  local session_id="$1" agent_id="$2" cache="$3" stamp="$4"

  local base_url="${ANTHROPIC_BASE_URL:-}"
  if [ -z "$base_url" ]; then
    write_line "$cache" "$stamp" "$LINE_NO_CREDENTIAL"
    return 0
  fi

  local -a auth_args=()
  local custom="${ANTHROPIC_CUSTOM_HEADERS:-}"
  if [ -n "$custom" ]; then
    local field rest="$custom"
    rest="${rest//$'\n'/,}"
    while [ -n "$rest" ]; do
      case "$rest" in
        *,*) field="${rest%%,*}"; rest="${rest#*,}" ;;
        *)   field="$rest"; rest="" ;;
      esac
      field="${field#"${field%%[![:space:]]*}"}"
      field="${field%"${field##*[![:space:]]}"}"
      if [ -n "$field" ]; then
        auth_args+=(-H "$field")
      fi
    done
  elif [ -n "${ANTHROPIC_AUTH_TOKEN:-}" ]; then
    auth_args+=(-H "Authorization: Bearer ${ANTHROPIC_AUTH_TOKEN}")
  else
    write_line "$cache" "$stamp" "$LINE_NO_CREDENTIAL"
    return 0
  fi

  local response
  response=$(curl -sS --max-time "$CURL_TIMEOUT_SECONDS" \
    "${auth_args[@]}" \
    "${base_url%/}/v1/route?session_id=${session_id}&agent_id=${agent_id}" 2>/dev/null)

  if [ -z "$response" ]; then
    write_line "$cache" "$stamp" "$LINE_UNAVAILABLE"
    return 0
  fi

  write_line "$cache" "$stamp" "$(render_suffix "$response")"
}

# --- the foreground ---------------------------------------------------------

main() {
  local input session_id
  input=$(cat)

  # Neither parser present. There is nothing safe to print per-task without
  # one — unlike statusline.sh's single line, an id-less line here has no
  # row to attach to — so this omits every id and leaves the panel exactly as
  # Claude Code would have rendered it unmodified. Silence, not a fabricated
  # override.
  if [ "$(json_reader)" = "none" ]; then
    return 0
  fi

  session_id=$(printf '%s' "$input" | json_fields session_id)
  if ! is_safe_id "$session_id"; then
    return 0
  fi

  mkdir -p "$CACHE_DIR" 2>/dev/null

  local task_json id model label description status
  while IFS= read -r task_json; do
    [ -n "$task_json" ] || continue

    local fields
    fields=$(printf '%s' "$task_json" | json_fields id model label description status)
    {
      IFS= read -r id
      IFS= read -r model
      IFS= read -r label
      IFS= read -r description
      IFS= read -r status
    } <<EOF
$fields
EOF

    # Not a task we can key a cache file on, or not one we can say anything
    # about — either way, no id in our output means Claude Code's own
    # rendering stands.
    if ! is_safe_id "$id"; then
      continue
    fi
    if [ "$(strip_1m_suffix "$model")" != "$AUTO_MODEL_ID" ]; then
      continue
    fi

    local caption="$label"
    if [ -z "$caption" ]; then
      caption="$description"
    fi

    local cache="$CACHE_DIR/${session_id}.${id}.line"
    local stamp="$CACHE_DIR/${session_id}.${id}.stamp"
    local lock="$CACHE_DIR/${session_id}.${id}.lock"

    local suffix
    if [ -s "$cache" ]; then
      suffix=$(cat "$cache" 2>/dev/null)
    else
      suffix="$MARK"
    fi

    local content
    if [ -n "$caption" ]; then
      content="$caption · $suffix"
    else
      content="$suffix"
    fi

    json_line "$id" "$content"

    # A completed subagent's lineage gets no further turns, so once its cache
    # holds an answer the decision cannot change — unlike the main thread,
    # which is always mid-session. Skipping the refresh here is the same
    # saving `statusline.sh` gets from "a named model never touches the
    # network", applied to the one case a subagent's status makes visible
    # that the main line never has to consider.
    if [ "$status" = "completed" ] && [ -s "$cache" ]; then
      continue
    fi

    if is_stale "$stamp"; then
      ( refresh_task "$session_id" "$id" "$cache" "$stamp" "$lock" & ) > /dev/null 2>&1
    fi
  done < <(printf '%s' "$input" | task_list)

  return 0
}

main
exit 0
