#!/bin/bash
# What auto-routing actually chose, in Claude Code's statusline.
#
#     ◆ auto → bedrock-claude-opus-5 · t3 · coding:plan/substantial
#
# `/model` does not list `tuneloop-auto`, and a session that sets it displays
# that id forever no matter what served. The router's whole premise is that the
# choice varies per turn, and the choice is the one thing the developer cannot
# see. This reads it back from `GET /v1/route` on the gateway.
#
# Install: see deploy/CONNECT.md. No new environment variable — the credential
# already in `ANTHROPIC_CUSTOM_HEADERS` is replayed verbatim.
#
# ## Two rules this file is written around
#
# **Never exit non-zero, never print nothing.** Claude Code blanks the
# statusline on either, and a blank line reads as "the statusline is broken"
# rather than as "the gateway did not answer". So there is no `set -e`, every
# variable is read with a `:-` default, and every path ends at `exit 0` having
# printed something. The ladder in CONNECT.md is six progressively shorter true
# statements, and the bottom rung is still not blank.
#
# **The foreground never touches the network.** The `statusLine` contract is a
# 300ms debounce where a new trigger *cancels the script already running*. A
# script that blocks on an HTTPS call gets killed mid-flight by the next
# keystroke and renders nothing. So the foreground reads a cache file and
# prints, and a detached background fork refreshes that file. Serve stale,
# refresh behind.

# The id `routing.model_id` configures. A session on any other model has nothing
# to disambiguate, so it never reaches the network at all.
AUTO_MODEL_ID="${TUNELOOP_AUTO_MODEL_ID:-tuneloop-auto}"

# How long a rendered line is served before a refresh is worth forking. The pin
# floor is five minutes (`MIN_PIN_TTL_MS`), but a decision can change on any
# turn, so this tracks turns rather than the pin's lifetime.
REFRESH_AFTER_SECONDS="${TUNELOOP_STATUSLINE_REFRESH_SECONDS:-10}"

# Everything external is bounded. The prior art this is modelled on has no
# timeout anywhere, and on a slow link that is the whole failure.
CURL_TIMEOUT_SECONDS="${TUNELOOP_STATUSLINE_TIMEOUT_SECONDS:-3}"

CACHE_DIR="${TUNELOOP_STATUSLINE_CACHE_DIR:-${TMPDIR:-/tmp}/tuneloop-statusline}"

# --- the ladder --------------------------------------------------------------
# Each rung is a shorter true statement than the one above it.

MARK="◆ auto"
LINE_NO_CREDENTIAL="$MARK"            # neither env var set: nothing to ask with
LINE_UNAVAILABLE="$MARK · ?"          # the gateway did not answer, or said so
LINE_NO_DECISION="$MARK · no decision held"

# --- helpers -----------------------------------------------------------------

# Colour a tier by its *position* in the ladder, never by its id.
#
# Rank is config order rather than price, deliberately — so that a vendor's
# price change cannot silently reorder a ladder nobody edited. That means the
# colour has to be computed against `of`: a gateway configured with four tiers
# would otherwise paint its most expensive one as cheap.
#
# First is green, last is red, everything between is yellow. A one-tier ladder
# is green, because there is nothing more expensive to contrast it with.
tier_colour() {
  local id="$1" rank="$2" of="$3" code

  case "$rank:$of" in
    0:*) code=32 ;;                                    # cheapest
    *)   if [ "$((rank + 1))" -ge "$of" ]; then
           code=31                                     # dearest
         else
           code=33
         fi ;;
  esac
  printf '\033[%sm%s\033[0m' "$code" "$id"
}

# Pull several fields out of one JSON document in a single process.
#
# The document is on stdin and the arguments are dotted paths; one line comes
# back per path, empty for anything absent. Batched deliberately: the foreground
# has a ~10ms budget, and three separate `jq` invocations spend most of it on
# process startup.
#
# `jq` first because it is what this kind of script normally uses, `python3`
# after it because plenty of machines have one and not the other — including the
# one this was written on. A missing parser must never mean a permanently blank
# statusline, which is the failure mode the prior art's hard dependency has.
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
        # `// ""` renders an absent field as empty rather than as `null`. Note
        # it leaves `0` alone: only false and null are falsy in jq, so a rank of
        # zero — the cheapest tier, the one this most needs to get right —
        # survives.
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

# Strip a trailing `[1m]` (any casing), the same convention `registry.rs`'s
# `strip_1m_suffix` applies before matching. The gateway advertises both
# `tuneloop-auto` and `tuneloop-auto[1m]` (`docs/context-windows.md`), and
# Claude Code picks either spelling into `model.id` on stdin here -- an exact
# match against the bare id would treat the `[1m]` session as a named model
# and never call the gateway at all.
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

# A session id becomes both a URL query value and a cache filename, so it is
# checked rather than trusted. `..` or a slash here would be a path traversal
# against the cache directory; anything outside this class is not a session id
# any harness produces.
is_safe_session_id() {
  case "$1" in
    "" | *[!A-Za-z0-9._-]* ) return 1 ;;
    *..* ) return 1 ;;
    * ) return 0 ;;
  esac
}

# --- the background refresh --------------------------------------------------

# Ask the gateway, render, and replace the cache file. Runs detached, with its
# output discarded: nothing in here can reach the statusline except through the
# file it writes.
refresh() {
  local session_id="$1" cache="$2" stamp="$3" lock="$4"

  # The mutex, so that concurrent triggers do not stampede the gateway. `mkdir`
  # is the atomic test-and-set; losing the race is the normal case and is not an
  # error. NOTE: the cache directory has to exist before this can succeed --
  # getting that order wrong means the lock is never taken and the refresh never
  # runs, which is invisible because the foreground still prints a stale line.
  mkdir -p "$CACHE_DIR" 2>/dev/null

  # A refresh killed outright would otherwise leave a lock nothing ever clears,
  # and the line would freeze at whatever it last said -- silently, because a
  # stale line still prints. Everything below is bounded by `curl --max-time`,
  # so a lock older than a minute belongs to a refresh that did not finish.
  if [ -d "$lock" ] && is_older_than "$lock" 60; then
    rmdir "$lock" 2>/dev/null
  fi

  if ! mkdir "$lock" 2>/dev/null; then
    return 0
  fi

  # Released explicitly rather than from a `trap ... EXIT`.
  #
  # This runs inside a background subshell, and bash does not fire an EXIT trap
  # registered there -- verified on bash 3.2, which is what macOS ships as
  # /bin/bash. A trap here looks right, never runs, and leaks the lock on every
  # single refresh, so the sweep above becomes the only thing releasing it and
  # the line updates at most once a minute.
  refresh_locked "$session_id" "$cache" "$stamp"
  rmdir "$lock" 2>/dev/null
  return 0
}

# The refresh proper, with the lock already held.
refresh_locked() {
  local session_id="$1" cache="$2" stamp="$3"

  local base_url="${ANTHROPIC_BASE_URL:-}"
  if [ -z "$base_url" ]; then
    # Not pointed at a gateway at all, so there is nothing this could display.
    write_line "$cache" "$stamp" "$LINE_NO_CREDENTIAL"
    return 0
  fi

  # The credential, replayed rather than parsed.
  #
  # `ANTHROPIC_CUSTOM_HEADERS` is how CONNECT.md has every Claude Code user
  # present the gateway key. Splitting it on commas and passing each field to
  # curl as a `-H` means the key value is never extracted, assigned or
  # interpolated — there is no variable holding a credential to leak into a
  # trace, a log line or a `set -x`. CONNECT.md's two-header form falls out for
  # free: `x-tuneloop-repo` rides along and the gateway ignores it here.
  local -a auth_args=()
  local custom="${ANTHROPIC_CUSTOM_HEADERS:-}"
  if [ -n "$custom" ]; then
    local field rest="$custom"
    # Commas separate headers; newlines are accepted too, since a developer who
    # set the variable across lines meant the same thing.
    rest="${rest//$'\n'/,}"
    while [ -n "$rest" ]; do
      case "$rest" in
        *,*) field="${rest%%,*}"; rest="${rest#*,}" ;;
        *)   field="$rest"; rest="" ;;
      esac
      # Trim surrounding whitespace, which CONNECT.md's `, ` form leaves behind.
      field="${field#"${field%%[![:space:]]*}"}"
      field="${field%"${field##*[![:space:]]}"}"
      if [ -n "$field" ]; then
        auth_args+=(-H "$field")
      fi
    done
  elif [ -n "${ANTHROPIC_AUTH_TOKEN:-}" ]; then
    # The form `.claude.env.example` uses. The single fallback, and nothing
    # else — note the `:-`, without which this line exits the script on the
    # documented setup where only the header variable is set.
    auth_args+=(-H "Authorization: Bearer ${ANTHROPIC_AUTH_TOKEN}")
  else
    write_line "$cache" "$stamp" "$LINE_NO_CREDENTIAL"
    return 0
  fi

  local response
  response=$(curl -sS --max-time "$CURL_TIMEOUT_SECONDS" \
    "${auth_args[@]}" \
    "${base_url%/}/v1/route?session_id=${session_id}" 2>/dev/null)

  if [ -z "$response" ]; then
    # Unreachable, timed out, or refused. "?" rather than a stale model: the
    # line must never present a decision we could not confirm as current.
    write_line "$cache" "$stamp" "$LINE_UNAVAILABLE"
    return 0
  fi

  write_line "$cache" "$stamp" "$(render "$response")"
}

# Turn the endpoint's JSON into the line, or into the right rung of the ladder.
render() {
  local response="$1" state model task complexity tier_id rank of effort line fields

  fields=$(printf '%s' "$response" \
    | json_fields state model task_type predicted_complexity tier.id tier.rank tier.of \
      effort.applied)
  if [ -z "$fields" ]; then
    printf '%s' "$LINE_UNAVAILABLE"
    return 0
  fi

  # One line per field, in the order asked for.
  {
    IFS= read -r state
    IFS= read -r model
    IFS= read -r task
    IFS= read -r complexity
    IFS= read -r tier_id
    IFS= read -r rank
    IFS= read -r of
    IFS= read -r effort
  } <<EOF
$fields
EOF

  case "$state" in
    pinned) ;;
    # A miss is not a failure. The pin expiring *means* the next request decides
    # afresh, which is precisely what there is to report.
    no_decision) printf '%s' "$LINE_NO_DECISION"; return 0 ;;
    *) printf '%s' "$LINE_UNAVAILABLE"; return 0 ;;
  esac

  if [ -z "$model" ]; then
    printf '%s' "$LINE_UNAVAILABLE"
    return 0
  fi

  line="$MARK → $model"
  # A model in no tier renders with no tier rather than an invented one — which
  # is the honest answer `tier_of` gives, and also what a gateway with no
  # `routing:` section returns for everything.
  if [ -n "$tier_id" ] && [ -n "$rank" ] && [ -n "$of" ]; then
    line="$line · $(tier_colour "$tier_id" "$rank" "$of")"
  fi
  # The reasoning rung the lineage is served at -- the tier's floor or the
  # client's own `/effort`, whichever is dearer, after the model's ceiling
  # (effort-routing.md §9). Absent where nothing was applied, and on a gateway
  # older than the field, which a dotted path reads as empty.
  if [ -n "$effort" ]; then
    line="$line · $effort"
  fi
  # Absent until the classifier has labelled a turn on this lineage. The two
  # fields come from one classifier call (`classify.rs`'s `Labels`), so they
  # arrive together or not at all -- joined by `/` rather than another `·` to
  # show that pairing, not just adjacency.
  if [ -n "$task" ]; then
    if [ -n "$complexity" ]; then
      line="$line · $task/$complexity"
    else
      line="$line · $task"
    fi
  fi
  printf '%s' "$line"
}

# Replace the cache file atomically, so a foreground `cat` racing this read
# either the old line or the new one and never half of either.
write_line() {
  local cache="$1" stamp="$2" line="$3"
  local tmp="${cache}.$$"

  printf '%s' "$line" > "$tmp" 2>/dev/null || return 0
  mv -f "$tmp" "$cache" 2>/dev/null || rm -f "$tmp" 2>/dev/null
  : > "$stamp" 2>/dev/null
}

# Whether a path's mtime is at least `seconds` old. Missing counts as old, so
# that a caller with nothing to compare against goes ahead rather than stalling.
is_older_than() {
  local path="$1" seconds="$2" now mtime
  [ -e "$path" ] || return 0

  now=$(date +%s 2>/dev/null) || return 0
  # `date -r` is the file's mtime on both BSD and GNU date.
  mtime=$(date -r "$path" +%s 2>/dev/null) || return 0
  case "$mtime" in
    ''|*[!0-9]*) return 0 ;;
  esac
  [ "$((now - mtime))" -ge "$seconds" ]
}

# Whether the cached line is old enough to be worth a refresh.
is_stale() {
  is_older_than "$1" "$REFRESH_AFTER_SECONDS"
}

# --- the foreground ----------------------------------------------------------

main() {
  local input session_id model_id display

  input=$(cat)

  # Neither parser present. Degrade to the mark and name the reason, rather
  # than to the blank line the prior art's hard dependency produces.
  if [ "$(json_reader)" = "none" ]; then
    printf '%s · needs jq or python3\n' "$MARK"
    return 0
  fi

  local fields
  fields=$(printf '%s' "$input" | json_fields model.id model.display_name session_id)
  {
    IFS= read -r model_id
    IFS= read -r display
    IFS= read -r session_id
  } <<EOF
$fields
EOF

  # A session on a named model has nothing to disambiguate — the harness already
  # displays the right thing — so this skips the network entirely.
  #
  # Note what is deliberately *not* read from stdin: `cost.total_cost_usd`. The
  # harness computes it against `tuneloop-auto` with `hasUnknownModelCost` set,
  # so for an auto session it is wrong. Correcting the harness's cost accounting
  # is a real problem and a different one; passing the number through would
  # publish a figure we know to be wrong to everyone on the team.
  if [ "$(strip_1m_suffix "$model_id")" != "$AUTO_MODEL_ID" ]; then
    printf '%s\n' "${display:-${model_id:-$MARK}}"
    return 0
  fi

  if ! is_safe_session_id "$session_id"; then
    printf '%s\n' "$MARK"
    return 0
  fi

  local cache="$CACHE_DIR/$session_id.line"
  local stamp="$CACHE_DIR/$session_id.stamp"
  local lock="$CACHE_DIR/$session_id.lock"

  # Print first, refresh second. On the very first tick there is no cache yet,
  # and the mark alone is the honest thing to show: it names the mode without
  # claiming a decision.
  if [ -s "$cache" ]; then
    printf '%s\n' "$(cat "$cache" 2>/dev/null)"
  else
    printf '%s\n' "$MARK"
  fi

  if is_stale "$stamp"; then
    # Detached, and in a subshell of its own so that the kill Claude Code sends
    # on the next trigger does not take the refresh with it.
    ( refresh "$session_id" "$cache" "$stamp" "$lock" & ) > /dev/null 2>&1
  fi

  return 0
}

main
# Unconditional: `main`'s own return value must never reach Claude Code, which
# blanks the line on any non-zero exit.
exit 0
