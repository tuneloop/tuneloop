#!/bin/bash
# What auto-routing actually chose, in Google Antigravity's (`agy`) statusline.
#
#     ◆ auto → anthropic/claude-opus-5 · 3/3 · coding:plan/substantial
#
# Install in ~/.gemini/antigravity-cli/settings.json:
#   {
#     "statusLine": {
#       "command": "~/.gemini/antigravity-cli/statusline-tuneloop.sh",
#       "stack_with_default": true
#     }
#   }
#
# Reuses AGY_LLM_GATEWAY_URL and AGY_LLM_GATEWAY_API_KEY (or
# AGY_LLM_GATEWAY_HEADERS) with the same two invariants as deploy/statusline.sh:
# never exit non-zero, never block the foreground on network I/O.

AUTO_MODEL_ID="${TUNELOOP_AUTO_MODEL_ID:-tuneloop-auto}"
REFRESH_AFTER_SECONDS="${TUNELOOP_STATUSLINE_REFRESH_SECONDS:-10}"
CURL_TIMEOUT_SECONDS="${TUNELOOP_STATUSLINE_TIMEOUT_SECONDS:-3}"
CACHE_DIR="${TUNELOOP_STATUSLINE_CACHE_DIR:-${TMPDIR:-/tmp}/tuneloop-agy-statusline}"

MARK="◆ auto"
LINE_NO_CREDENTIAL="$MARK"
LINE_UNAVAILABLE="$MARK · ?"
LINE_NO_DECISION="$MARK · no decision held"

rank_colour() {
  local position="$1" of="$2" code
  case "$position:$of" in
    0:*) code=32 ;;
    *)   if [ "$((position + 1))" -ge "$of" ]; then
           code=31
         else
           code=33
         fi ;;
  esac
  printf '\033[%sm%s/%s\033[0m' "$code" "$((position + 1))" "$of"
}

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
    if isinstance(value, dict):
        value = ""
    print("" if value is None else value)
' "$@" 2>/dev/null
      ;;
    *)
      return 1
      ;;
  esac
}

is_safe_session_id() {
  case "$1" in
    "" | *[!A-Za-z0-9._-]* ) return 1 ;;
    *..* ) return 1 ;;
    * ) return 0 ;;
  esac
}

write_line() {
  local cache="$1" stamp="$2" line="$3"
  local tmp="${cache}.$$"
  printf '%s' "$line" > "$tmp" 2>/dev/null || return 0
  mv -f "$tmp" "$cache" 2>/dev/null || rm -f "$tmp" 2>/dev/null
  : > "$stamp" 2>/dev/null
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

render() {
  local response="$1" state model task complexity position of line fields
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

  line="$MARK → $model"
  if [ -n "$position" ] && [ -n "$of" ]; then
    line="$line · $(rank_colour "$position" "$of")"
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

refresh_locked() {
  local session_id="$1" cache="$2" stamp="$3"
  local base_url="${AGY_LLM_GATEWAY_URL:-}"
  if [ -z "$base_url" ]; then
    write_line "$cache" "$stamp" "$LINE_NO_CREDENTIAL"
    return 0
  fi

  local -a auth_args=()
  if [ -n "${AGY_LLM_GATEWAY_API_KEY:-}" ]; then
    auth_args+=(-H "x-tuneloop-key: ${AGY_LLM_GATEWAY_API_KEY}")
  elif [ -n "${AGY_LLM_GATEWAY_HEADERS:-}" ]; then
    local field rest="${AGY_LLM_GATEWAY_HEADERS//$'\n'/,}"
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
  else
    write_line "$cache" "$stamp" "$LINE_NO_CREDENTIAL"
    return 0
  fi

  local response
  response=$(curl -sS --max-time "$CURL_TIMEOUT_SECONDS" \
    "${auth_args[@]}" \
    "${base_url%/}/v1/route?session_id=${session_id}" 2>/dev/null)
  if [ -z "$response" ]; then
    write_line "$cache" "$stamp" "$LINE_UNAVAILABLE"
    return 0
  fi
  write_line "$cache" "$stamp" "$(render "$response")"
}

refresh() {
  local session_id="$1" cache="$2" stamp="$3" lock="$4"
  mkdir -p "$CACHE_DIR" 2>/dev/null
  if [ -d "$lock" ] && is_older_than "$lock" 60; then
    rmdir "$lock" 2>/dev/null
  fi
  if ! mkdir "$lock" 2>/dev/null; then
    return 0
  fi
  refresh_locked "$session_id" "$cache" "$stamp"
  rmdir "$lock" 2>/dev/null
  return 0
}

main() {
  local input conv_id session_id model_id model_str fields
  input=$(cat)
  if [ "$(json_reader)" = "none" ]; then
    printf '%s · needs jq or python3\n' "$MARK"
    return 0
  fi

  fields=$(printf '%s' "$input" | json_fields conversationId session_id model.id model)
  {
    IFS= read -r conv_id
    IFS= read -r session_id
    IFS= read -r model_id
    IFS= read -r model_str
  } <<EOF
$fields
EOF

  session_id="${conv_id:-$session_id}"
  model_id="${model_id:-$model_str}"
  if [ -n "$model_id" ] && [ "$model_id" != "$AUTO_MODEL_ID" ]; then
    printf '%s\n' "$model_id"
    return 0
  fi
  if ! is_safe_session_id "$session_id"; then
    printf '%s\n' "$MARK"
    return 0
  fi

  local cache="$CACHE_DIR/$session_id.line"
  local stamp="$CACHE_DIR/$session_id.stamp"
  local lock="$CACHE_DIR/$session_id.lock"

  if [ -s "$cache" ]; then
    printf '%s\n' "$(cat "$cache" 2>/dev/null)"
  else
    printf '%s\n' "$MARK"
  fi

  if is_stale "$stamp"; then
    ( refresh "$session_id" "$cache" "$stamp" "$lock" & ) > /dev/null 2>&1
  fi
  return 0
}

main
exit 0
