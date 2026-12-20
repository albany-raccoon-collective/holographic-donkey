#!/usr/bin/env bash
{ set +x; } 2>/dev/null # xtrace would print the token
# Sets the review/agent commit status on one commit.
# Usage: set-status.sh <token-var-name> <owner/repo> <sha> <success|failure> <description> [target_url]
#
# <token-var-name> is the NAME of the environment variable (an Amp secret) that
# holds the token, as the repo's CONTRIBUTING.md documents it. It is used for
# this call alone, because Amp's own GitHub token gets a 403 on the statuses
# API. The token should be fine-grained, limited to the repo, with only
# "Commit statuses: write". The token is never printed.
# Exit codes: 0 status set, 2 bad arguments, 3 token missing, 4 API call failed.
set -uo pipefail

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  sed -n '3,11p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
fi

token_var="${1:-}"
repo="${2:-}"
sha="${3:-}"
state="${4:-}"
description="${5:-}"
target_url="${6:-}"

if [[ ! "$token_var" =~ ^[A-Za-z_][A-Za-z0-9_]*$ || ! "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ \
  || ! "$sha" =~ ^[0-9a-f]{40}$ || ! "$state" =~ ^(success|failure)$ || -z "$description" ]]; then
  echo "usage: set-status.sh <token-var-name> <owner/repo> <40-char sha> <success|failure> <description> [target_url]" >&2
  exit 2
fi

token="${!token_var:-}"
if [[ -z "$token" ]]; then
  echo "$token_var is not set, so review/agent was not set on $sha. Ask the user to store the status token as the Amp secret $token_var." >&2
  exit 3
fi

# GitHub cuts status descriptions at 140 characters.
args=(-f "state=$state" -f "context=review/agent" -f "description=${description:0:140}")
[[ -n "$target_url" ]] && args+=(-f "target_url=$target_url")

if ! output="$(GH_TOKEN="$token" gh api "repos/$repo/statuses/$sha" "${args[@]}" --jq '.state + " " + .context' 2>&1)"; then
  echo "Setting review/agent on $sha failed: $output" >&2
  exit 4
fi
echo "Set $output on $sha"
