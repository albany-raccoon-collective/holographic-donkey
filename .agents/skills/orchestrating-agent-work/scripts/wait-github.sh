#!/usr/bin/env bash
# Waits for a change on GitHub, so that the HD orchestrator session wakes when
# this background command ends. See SKILL.md, "Wake and poll".
#
# Usage:
#   wait-github.sh [--timeout SECONDS] [--interval SECONDS] [--repo OWNER/NAME]
#                  SNAPSHOT [--pr N]... [--issue N]...
#
# Every interval (default 30 s), the script reads the watched pull requests,
# the watched issues, and the open pull requests and open issues of the repo
# with gh. It compares the
# result with the SNAPSHOT file. At the first change, it prints one line for
# each change, writes the new snapshot, and exits 0. If SNAPSHOT does not
# exist, the first read writes it, and the script waits for a change.
#
# After --timeout seconds (default 600) with no change, it says so and exits 0.
# A failed gh call is not a change: the script reads again at the next
# interval. If no read succeeds before the time limit, it exits 1.
#
# The output has only numbers, SHAs, final states, and links into the repo
# (https://github.com/<owner>/<repo>/...). It never has titles, comment text,
# or other author text. Without --repo, it gets the repo with gh repo view
# one time, at the first read that succeeds.
set -uo pipefail

usage() {
  echo "usage: wait-github.sh [--timeout SECONDS] [--interval SECONDS] [--repo OWNER/NAME] SNAPSHOT [--pr N]... [--issue N]..." >&2
  exit 2
}

timeout=600
interval=30
repo=()
repo_name=""
snapshot=""
prs=()
issues=()

is_number() { [[ $1 =~ ^[0-9]+$ ]]; }
is_seconds() { [[ $1 =~ ^[0-9]+([.][0-9]+)?$ ]]; }

while (($# > 0)); do
  case $1 in
  --timeout)
    is_number "${2:-}" || usage
    timeout=$2
    shift 2
    ;;
  --interval)
    is_seconds "${2:-}" || usage
    interval=$2
    shift 2
    ;;
  --repo)
    [[ ${2:-} =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || usage
    repo=(--repo "$2")
    repo_name=$2
    shift 2
    ;;
  --pr)
    is_number "${2:-}" || usage
    prs+=("$2")
    shift 2
    ;;
  --issue)
    is_number "${2:-}" || usage
    issues+=("$2")
    shift 2
    ;;
  -*) usage ;;
  *)
    [[ -z $snapshot ]] || usage
    snapshot=$1
    shift
    ;;
  esac
done
[[ -n $snapshot ]] || usage

# Each snapshot line is "<key><TAB><value>". The key starts with the subject
# ("pr <n>", "issue <n>", "open-pr", or "open-issue"). Each value is a number, a SHA, a
# state, or a link. jq replaces any other value with "invalid", and any link
# outside https://github.com/<owner>/<repo>/ with "other", so author text cannot
# get into the output. Checks and statuses without a final result are left
# out, so only a final result is a change.
jq_lib='
  def safe(re): if type == "string" and test(re) then . else "invalid" end;
  def state: safe("^[A-Z_]+$");
  def link: if . == null then "none"
    elif type == "string" and startswith($base) and test("^https://github[.]com/[A-Za-z0-9._~/?#=&%:+-]+$") then .
    else "other" end;
  def hash: tostring | explode | reduce .[] as $c (7; (. * 31 + $c) % 1000000007);
'

read_pr() {
  local json
  json=$(gh pr view "$1" "${repo[@]}" --json headRefOid,state,reviews,comments,statusCheckRollup 2>/dev/null) || return 1
  jq -er --arg n "$1" --arg base "$base" "$jq_lib"'
    "pr \($n) watched\tyes",
    "pr \($n) head\t\(.headRefOid | safe("^[0-9a-f]{40}$"))",
    "pr \($n) state\t\(.state | state)",
    "pr \($n) reviews\t\(.reviews | length) \(.reviews[-1].state // "NONE" | state)",
    "pr \($n) comments\t\(.comments | length) \(.comments[-1].url | link)",
    (.statusCheckRollup // []
      | map(if .__typename == "StatusContext"
        then select(.state != "PENDING" and .state != "EXPECTED")
          | {key: ("s" + (.context | hash | tostring)), state: .state, url: .targetUrl}
        else select(.status == "COMPLETED")
          | {key: ("c" + ("\(.workflowName // "")/\(.name)" | hash | tostring)),
          state: .conclusion, url: .detailsUrl}
        end)
      | group_by(.key) | map(last) | .[]
      | "pr \($n) check \(.key)\t\(.state | state) \(.url | link)")
  ' <<<"$json"
}

read_issue() {
  local json
  json=$(gh issue view "$1" "${repo[@]}" --json state,comments 2>/dev/null) || return 1
  jq -er --arg n "$1" --arg base "$base" "$jq_lib"'
    "issue \($n) watched\tyes",
    "issue \($n) state\t\(.state | state)",
    "issue \($n) comments\t\(.comments | length) \(.comments[-1].url | link)"
  ' <<<"$json"
}

read_open_issues() {
  local json
  json=$(gh issue list "${repo[@]}" --state open --limit 1000 --json number,url 2>/dev/null) || return 1
  jq -er --arg base "$base" "$jq_lib"'
    "open-issue watched\tyes",
    (.[] | "open-issue \(.number | tostring | safe("^[0-9]+$"))\t\(.url | link)")
  ' <<<"$json"
}

read_open_prs() {
  local json
  json=$(gh pr list "${repo[@]}" --state open --limit 1000 --json number,url 2>/dev/null) || return 1
  jq -er --arg base "$base" "$jq_lib"'
    "open-pr watched\tyes",
    (.[] | "open-pr \(.number | tostring | safe("^[0-9]+$"))\t\(.url | link)")
  ' <<<"$json"
}

# Sets base at each call. If repo_name is not set yet, it first gets it with
# gh repo view. So the script gets the name one time: at the first gh repo
# view call that succeeds. It runs in the main shell, not in a $(...)
# subshell, so the name stays for the next reads.
get_repo() {
  local name
  if [[ -z $repo_name ]]; then
    name=$(gh repo view --json nameWithOwner --jq .nameWithOwner 2>/dev/null) || return 1
    [[ $name =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || return 1
    repo_name=$name
  fi
  base="https://github.com/$repo_name/"
}

# Prints the full snapshot, sorted. Fails if any gh or jq call fails.
read_github() {
  local n
  {
    for n in "${prs[@]}"; do read_pr "$n" || return 1; done
    for n in "${issues[@]}"; do read_issue "$n" || return 1; done
    read_open_prs || return 1
    read_open_issues || return 1
  } | LC_ALL=C sort -u
}

# Prints one line for each change from the old snapshot ($1) to the new one
# ($2). A key that is gone is not a change. A new key is a change only if its
# subject was in the old snapshot, so a newly watched pull request or issue
# is not a change. A snapshot from a version that did not read the open pull
# requests has no "open-pr" subject, so the pull requests that are open
# already are not a change.
changes() {
  awk -F '\t' '
    function subject(key, f) {
      split(key, f, " ")
      return f[1] ~ /^open-/ ? f[1] : f[1] " " f[2]
    }
    NR == FNR { old[$1] = $2; seen[subject($1)] = 1; next }
    $1 in old { if (old[$1] != $2) print $1 ": " old[$1] " -> " $2; next }
    subject($1) in seen {
      if ($1 ~ /^open-/) print "new " $1 ": " $2
      else print $1 ": new " $2
    }
  ' "$1" "$2"
}

write_snapshot() {
  local tmp
  tmp=$(mktemp "$snapshot.XXXXXX") || return 1
  printf '%s\n' "$1" >"$tmp" && mv -f "$tmp" "$snapshot" || {
    rm -f "$tmp"
    return 1
  }
}

deadline=$(($(date +%s) + timeout))
ok=false
while :; do
  if get_repo && current=$(read_github); then
    ok=true
    if [[ ! -f $snapshot ]]; then
      write_snapshot "$current" || exit 1
      echo "wait-github: wrote a new snapshot; waiting for a change" >&2
    else
      found=$(changes "$snapshot" <(printf '%s\n' "$current"))
      # Print before the write: if the script stops between the two, the next
      # run shows the change again, and does not lose it.
      [[ -z $found ]] || printf '%s\n' "$found"
      if [[ $current != "$(cat "$snapshot")" ]]; then
        write_snapshot "$current" || {
          echo "wait-github: could not write $snapshot" >&2
          exit 1
        }
      fi
      [[ -z $found ]] || exit 0
    fi
  else
    echo "wait-github: a gh call failed; trying again in $interval s" >&2
  fi
  (($(date +%s) < deadline)) || break
  sleep "$interval"
done

if $ok; then
  echo "No change in $timeout s. Check the turns with get_thread, then run wait-github.sh again."
  exit 0
fi
echo "wait-github: every gh call failed for $timeout s. Check gh auth status and the network." >&2
exit 1
