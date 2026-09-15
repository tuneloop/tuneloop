#!/bin/bash
#
# Claude Code statusline for tuneloop auto-routing.
#
# Reads Claude Code settings from stdin, returns the model auto-routing chose,
# the task type it was classified as, and the tier that pair sits in.
#
# Installed as: cp deploy/statusline.sh ~/.claude/statusline-tuneloop.sh
# Then configure in Claude Code settings:
#   "statusLine": "~/.claude/statusline-tuneloop.sh"
#

set -euo pipefail

# Read the settings object from stdin.
settings=$(cat)

# Extract session_id and model.id from the settings object.
session_id=$(echo "$settings" | jq -r '.session_id // empty')
model_id=$(echo "$settings" | jq -r '.model.id // empty')

# If the model is not tuneloop-auto, it's a named model — no ambiguity to resolve.
if [[ "$model_id" != "tuneloop-auto" ]]; then
    display_name=$(echo "$settings" | jq -r '.model.display_name // .model.id')
    echo "◆ $display_name"
    exit 0
fi

# Otherwise, we need to query the gateway for the actual decision.
# Cache directory and files.
cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/claude-tuneloop"
cache_file="$cache_dir/route-$session_id.json"
stamp_file="$cache_dir/route-$session_id.stamp"
lock_dir="$cache_dir/lock-$session_id"

# Helper to render the response JSON into the statusline format.
render_route() {
    local json="$1"
    local state=$(echo "$json" | jq -r '.state // empty')
    local model=$(echo "$json" | jq -r '.model // empty')
    local task_type=$(echo "$json" | jq -r '.task_type // empty')
    local tier=$(echo "$json" | jq -r '.tier // empty')

    case "$state" in
        pinned)
            # Full line: model · tier · task_type
            if [[ -n "$tier" && "$tier" != "null" ]]; then
                tier_id=$(echo "$tier" | jq -r '.id // empty')
                rank=$(echo "$tier" | jq -r '.rank // empty')
                of=$(echo "$tier" | jq -r '.of // empty')
                if [[ -n "$task_type" && "$task_type" != "null" ]]; then
                    echo "◆ auto → $model · $tier_id · $task_type"
                else
                    echo "◆ auto → $model · $tier_id"
                fi
            else
                # Model in no tier
                if [[ -n "$task_type" && "$task_type" != "null" ]]; then
                    echo "◆ auto → $model · $task_type"
                else
                    echo "◆ auto → $model"
                fi
            fi
            ;;
        no_decision)
            echo "◆ auto · no decision held"
            ;;
        unavailable)
            echo "◆ auto · ?"
            ;;
        *)
            echo "◆ auto · ?"
            ;;
    esac
}

# Check if cache is fresh (within 30 seconds).
refresh_needed=false
if [[ -f "$cache_file" && -f "$stamp_file" ]]; then
    stamp=$(cat "$stamp_file")
    now=$(date +%s)
    if (( now - stamp < 30 )); then
        # Cache is fresh, render and return.
        render_route "$(cat "$cache_file")"
        exit 0
    fi
    refresh_needed=true
else
    refresh_needed=true
fi

# If no cache yet, try to use a stale value if one exists.
if [[ -f "$cache_file" ]]; then
    render_route "$(cat "$cache_file")"
else
    # No cache at all — fall back to minimal line.
    if [[ -n "$ANTHROPIC_CUSTOM_HEADERS$ANTHROPIC_AUTH_TOKEN" ]]; then
        echo "◆ auto"
    else
        echo "◆ auto"
    fi
fi

# Fork background refresh (detached, no wait).
if [[ "$refresh_needed" == "true" ]]; then
    (
        # Lock to prevent concurrent refreshes from stampeding.
        if mkdir "$lock_dir" 2>/dev/null; then
            trap "rmdir '$lock_dir' 2>/dev/null || true" EXIT

            # Build the curl command with authentication headers.
            curl_opts=("--silent" "--max-time" "3" "--fail-with-body")

            # Add authentication. Try ANTHROPIC_CUSTOM_HEADERS first, then ANTHROPIC_AUTH_TOKEN.
            if [[ -n "${ANTHROPIC_CUSTOM_HEADERS:-}" ]]; then
                # Split comma-separated headers and add each as -H flag.
                IFS=',' read -ra headers <<<"$ANTHROPIC_CUSTOM_HEADERS"
                for header in "${headers[@]}"; do
                    header="${header#"${header%%[![:space:]]*}"}"  # trim leading space
                    curl_opts+=("-H" "$header")
                done
            elif [[ -n "${ANTHROPIC_AUTH_TOKEN:-}" ]]; then
                curl_opts+=("-H" "Authorization: Bearer $ANTHROPIC_AUTH_TOKEN")
            fi

            # Fetch the route decision.
            if response=$(curl "${curl_opts[@]}" \
                "$ANTHROPIC_BASE_URL/v1/route?session_id=$session_id" 2>/dev/null); then
                # Write cache atomically.
                mkdir -p "$cache_dir"
                echo "$response" >"$cache_file.tmp"
                mv "$cache_file.tmp" "$cache_file"
                date +%s >"$stamp_file.tmp"
                mv "$stamp_file.tmp" "$stamp_file"
            fi
        fi
    ) &
    disown 2>/dev/null || true
fi

exit 0
