# shellcheck shell=bash
# shellcheck disable=SC2154 # hd-setup sets state_dir, deploy, src, and the others.
# Auto-update: the functions behind `hd-setup auto-update`. hd-setup sources
# this file. auto-update.test.ts tests the decisions with stubs, without Incus.
#
# hd-auto-update.timer runs `hd-setup auto-update run` every 5 minutes, from
# the copy of deploy/ in $state_dir/deploy. One run:
#
#  1. Reads the newest commit on the branch with git ls-remote, not with the
#     GitHub API.
#  2. If that commit is not deployed, finds the newest commit on the branch
#     after the deployed commit that a person approved (the approval gate,
#     #72). Only the review record of a run of the approval workflow counts:
#     see decide_approval.
#  3. Takes that commit only if it is on the branch, newer than the deployed
#     commit, its check run `check` has the conclusion success, and its check
#     runs `test-incus` and `test-incus-container` have the conclusion
#     success or the commit has no run of that workflow. Only check runs from
#     GitHub Actions count.
#  4. Waits until no turn is running, for 1 hour at most. The wait start is in
#     a file, so a reboot does not reset it. A new target starts a new wait,
#     but the update starts 3 hours after the first wait start at the latest
#     (#1071, see wait_deadline). It does not wait if the target keeps the
#     host protocol version of the deployed commit: running turns ride
#     through the restart (#772, see rides_through). Then it does not restart
#     incusd for a new library, but records that the restart is due, and a
#     later check does it (#1071, see restart_check). If an update that waits
#     restarts incusd for a new library, it also waits for the CI jobs on the
#     runners of this host, in the same wait (#862, see running_ci_jobs), and
#     drains the runners (#1071, see drain_runners). After that restart, it
#     deletes the runner containers that ran before it (#914, see
#     delete_old_runners).
#  5. Updates, and checks that the services answer. If not, it restores the
#     pre-update dump that this run made, installs the old commit, and turns
#     auto-update off.
#  6. Rebuilds husk-base if the paths in auto_rebuild_paths changed since the
#     commit that husk-base was built from. A failed rebuild after an update
#     that worked keeps auto-update on, and is tried again (#769): see
#     auto_retry_rebuild.
#
# Data from the GitHub API and from hd-control goes into git, paths, URLs,
# and bash arithmetic as root, so each value is checked before it is used.
#
# The GitHub API allows 60 calls each hour for each IP without a token, and
# other users of this IP need some. api_get makes at most $auto_api_budget
# calls in each hour. The run keeps the newest approved commit (APPROVED)
# and the one commit that passed its checks (CHECKED), so a check that only
# waits for turns makes no call.
#
# $state_dir/src is a checkout of the repo on this machine. It finds which
# commit is newer, and gives the new deploy/ files to the update.
#
# On a second machine (ROLE=host, from `hd-setup add-host`), the timer follows
# the control plane, not the head of the branch (#674, #70). auto_run_host
# reads GET /hosts/release on the husk listener of the control plane, with the
# host token. The answer names the commit that the control plane published
# after its services check (publish_release), the running turns of this host,
# and the registration of its host agent. The run installs that commit in
# hd-host only if it is on the branch, newer than the deployed commit, and a
# person approved it or a commit after it (the same gate). It waits for idle
# as on the control plane, also with the ride through, and on a failure it rolls back hd-host and turns
# auto-update off.

auto_max_wait=${HD_AUTO_MAX_WAIT:-3600}
# The hard cap of a wait in seconds, from the first wait start (#1071). A new
# target starts a new wait of auto_max_wait, but the update starts at this
# cap at the latest, also when the target changes.
auto_wait_cap=${HD_AUTO_WAIT_CAP:-10800}
# The longest time in seconds that a restart of incusd that only needrestart
# asks for waits for a check with no turn and no CI job (#1071). After it,
# the run drains the CI runners and waits for idle for auto_max_wait.
auto_restart_defer=${HD_AUTO_RESTART_DEFER:-86400}
# The drain file of the CI runners (#1071). While it exists, the runner slot
# loops on this host make no new runner container. /run is empty after a
# reboot, and a reboot also restarts incusd.
ci_drain_file=${HD_CI_DRAIN_FILE:-/run/hd-ci-drain}
# 0 turns off the ride through (#772): the update then always waits for idle.
auto_ride_through=${HD_AUTO_RIDE_THROUGH:-1}
# The file in the repo that gives the host protocol version.
auto_protocol_file=packages/protocol/src/versioning.ts
auto_api_budget=30
# The Incus projects of the self-hosted CI runners on this host (#862), a
# list separated by spaces. An empty value turns off the count of CI jobs.
ci_runner_projects=${HD_CI_RUNNER_PROJECTS-ci-runners}
# The proc file system that running_ci_jobs reads. The tests use a folder.
proc_root=/proc
# restart_held_units sets it to 1 when it restarts incus (#914).
incus_restarted=''
auto_units=(hd-auto-update.timer hd-auto-update.service)
# The directory of the units. The tests use another directory.
auto_unit_dir=/etc/systemd/system
# The longest time in seconds that `auto-update off` waits for a check.
auto_off_wait=600
# The status file in hd-control that GET /api/admin/auto-update reads (#67).
# /etc/holographic-donkey is root:hd 0750, so hd-server can read it.
auto_status_file=/etc/holographic-donkey/auto-update.json
# The release file in hd-control that GET /hosts/release reads (#673): the
# commit that passed the services check. The server's RELEASE_FILE default.
auto_release_file=/etc/holographic-donkey/release.json
# On a second machine: the route, the CA of the control plane, and the host
# token, in hd-host. The dnsmasq of the bridge maps hd-control.internal to
# the control plane, as for the host agent.
host_release_url=https://hd-control.internal:8443/hosts/release
# The route that takes the auto-update report of a second machine (#704).
host_report_url=https://hd-control.internal:8443/hosts/auto-update
# The longest lastResult and failed.reason of a report, in UTF-16 code units,
# as AUTO_UPDATE_REPORT_TEXT_MAX in packages/protocol.
host_report_text_max=1000
host_ca_file=/etc/holographic-donkey/control-plane-ca.crt
host_token_file=/etc/holographic-donkey/host-token
# The API budget on a second machine, which can share a public IP with the
# control plane. hd-setup sets auto_api_budget to it for ROLE=host.
auto_host_api_budget=10

# --- Auto-update state: key=value lines in $state_dir/auto-update -----------

# aget and aunset read the file with bash builtins, not sed or grep: each
# check of the timer calls them many times, and each process start is slow on
# a loaded machine (#848).
# The last value of the key $1, or nothing if the key is not set.
aget() {
  local line value='' found=''
  if [[ -f $state_dir/auto-update ]]; then
    while IFS= read -r line || [[ -n $line ]]; do
      if [[ $line == "$1="* ]]; then value=${line#"$1="} found=1; fi
    done <"$state_dir/auto-update"
  fi
  if [[ -n $found ]]; then printf '%s\n' "$value"; fi
}
# Removes the key $1, and the empty lines. Writes the file only if that
# changes it.
aunset() {
  local line rest='' changed=''
  if [[ -f $state_dir/auto-update ]]; then
    # A last line without a newline is a change: it gets one, so a later
    # aset does not join two keys.
    while IFS= read -r line || { [[ -n $line ]] && changed=1; }; do
      if [[ -n $line && $line != "$1="* ]]; then rest+=$line$'\n'; else changed=1; fi
    done <"$state_dir/auto-update"
  else
    changed=1
  fi
  [[ -n $changed ]] || return 0
  printf '%s' "$rest" >"$state_dir/auto-update.new"
  mv "$state_dir/auto-update.new" "$state_dir/auto-update"
}
# A value is one line, so it cannot add another key.
aset() {
  aunset "$1"
  printf '%s=%s\n' "$1" "${2//$'\n'/ }" >>"$state_dir/auto-update"
}
# A number from the state, or nothing if the value is not a number.
aget_number() {
  local value
  value=$(aget "$1")
  if is_number "$value"; then printf '%s\n' "$value"; fi
}

# Records the result of a run for `hd-setup status`, and writes it to the
# journal. While a husk-base rebuild waits, the result starts with that, so
# the Admin page shows it after each check.
auto_result() {
  local note
  note=$(rebuild_note)
  aset LAST_RESULT "${note:+$note. }$*"
  say "$*"
}

# --- Host free space under a storage pool on a file (#864) -----------------

# A pool on a sparse file says it has its full size, but the file takes space
# on the host file system only as the pool fills. If that file system fills
# first, writes into the pool fail in each instance on it. The host agent
# runs in a container and cannot see it, so hd-setup checks it on the host.

# Prints "<pool><TAB><file>" for each storage pool whose source is a file. A
# pool on a block device or a directory gets no line.
file_pools() {
  local pool source
  for pool in $(incus storage list -f csv -c n 2>/dev/null); do
    source=$(incus storage get "$pool" source 2>/dev/null) || continue
    if [[ $source == /* && -f $source ]]; then printf '%s\t%s\n' "$pool" "$source"; fi
  done
}

# Prints "<size limit> <used>" in bytes for the file $1: its apparent size,
# and the space that its blocks take on the host.
file_bytes() {
  local size blocks unit
  read -r size blocks unit < <(stat -c '%s %b %B' -- "$1") || return 1
  is_number "$size" && is_number "$blocks" && is_number "$unit" || return 1
  printf '%s %s\n' "$size" "$((blocks * unit))"
}

# Prints the free bytes of the file system that holds the directory $1.
host_free_bytes() {
  local avail
  avail=$(df --output=avail -B1 -- "$1" 2>/dev/null | tail -n 1 | tr -d ' ')
  is_number "$avail" || return 1
  printf '%s\n' "$avail"
}

# The bytes of one GiB.
gib_bytes=1073741824
gib() { awk -v b="$1" -v g="$gib_bytes" 'BEGIN { printf "%.1f GiB", b / g }'; }

# The status lines: for each pool on a file, its size limit, use, and the
# host free space, and a warning if the pool can grow more than that space.
host_free_status() {
  local pool file size used free room found=''
  while IFS=$'\t' read -r pool file; do
    if ! read -r size used < <(file_bytes "$file") || ! free=$(host_free_bytes "$(dirname -- "$file")"); then
      found=1
      say "pool $pool: file $file. Cannot read its size or the free space of its host file system."
      continue
    fi
    found=1
    room=$((size > used ? size - used : 0))
    say "pool $pool: file $file, size limit $(gib "$size"), used $(gib "$used"), host free $(gib "$free")"
    if ((free < room)); then
      say "WARNING: pool $pool can still grow $(gib "$room"), but the host file system of $(dirname -- "$file") has only $(gib "$free") free. If it fills, writes into the pool fail. See \"Host free space\" in deploy/README.md."
    fi
  done < <(file_pools)
  if [[ -z $found ]]; then say "no storage pool on a file"; fi
}

# One journal line for each pool on a file whose host file system has less
# than HD_HOST_FREE_WARN_GIB (default 50) GiB free. It never stops the run.
host_free_check() {
  local limit=${HD_HOST_FREE_WARN_GIB:-50} pool file free
  # At most 6 digits, so the limit in bytes cannot overflow. 10# reads a
  # value such as 08 as decimal, not as octal.
  if [[ $limit =~ ^[0-9]{1,6}$ ]]; then
    limit=$((10#$limit))
  else
    say "Warning: HD_HOST_FREE_WARN_GIB=$limit is not a whole number of GiB with at most 6 digits. The check uses 50."
    limit=50
  fi
  while IFS=$'\t' read -r pool file; do
    free=$(host_free_bytes "$(dirname -- "$file")") || continue
    if ((free < limit * gib_bytes)); then
      say "Warning: the host file system of $(dirname -- "$file"), which holds the storage pool $pool, has only $(gib "$free") free, less than $limit GiB. If it fills, writes into the pool fail. See \"Host free space\" in deploy/README.md."
    fi
  done < <(file_pools)
  return 0
}

# --- Checks of data from outside ------------------------------------------

is_sha() { [[ $1 =~ ^[0-9a-f]{40}$ ]]; }
is_number() { [[ $1 =~ ^[0-9]+$ ]]; }

# --- Approval gate settings ------------------------------------------------

# The gate settings of this install, from the install state. Flags of
# `auto-update on` set the variables first.
gate_settings() {
  approval_env=${approval_env:-$(setting APPROVAL_ENV)}
  approval_env=${approval_env:-chocolate}
  approvers=${approvers:-$(setting APPROVERS)}
  approval_workflow=${approval_workflow:-$(setting APPROVAL_WORKFLOW)}
  approval_workflow=${approval_workflow:-.github/workflows/deploy-approval.yml}
  approval_workflow_id=$(setting APPROVAL_WORKFLOW_ID)
}

# Prints why a gate setting is not valid, or nothing. The values go into
# URLs and jq, so each one has a fixed form.
gate_problem() {
  # A name that starts with . could be .. in the URL.
  if [[ ! $approval_env =~ ^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$ ]]; then
    say "the environment name must have only letters, digits, ., _, and -, and must not start with ."
  elif [[ -z $approvers ]]; then
    say "no approver IDs are set. Give --approvers with the numeric GitHub user IDs of the people who approve deploys"
  elif [[ ! $approvers =~ ^[1-9][0-9]{0,11}(,[1-9][0-9]{0,11}){0,19}$ ]]; then
    say "the approver IDs must be numeric GitHub user IDs, at most 20 IDs, separated by commas, such as 509475"
  elif [[ ! $approval_workflow =~ ^\.github/workflows/[A-Za-z0-9_-][A-Za-z0-9._-]*\.ya?ml$ ]]; then
    say "the approval workflow must be a file in .github/workflows/"
  fi
}

# Checks the gate on GitHub for `auto-update on`, and sets
# approval_workflow_id. Stops with a message if a part of the gate is not
# there. Only the environment and the workflow are read here; the timer
# trusts only the review record of each run.
gate_check() {
  local problem env wf id
  problem=$(gate_problem)
  [[ -z $problem ]] || die "$problem."
  env=$(github_api "environments/$approval_env") ||
    die "the environment $approval_env does not exist in $gh_repo, or GitHub does not answer. Make the environment first; see deploy/README.md."
  jq -e '[.protection_rules | if type == "array" then .[] else empty end
      | select(.type == "required_reviewers") | .reviewers
      | if type == "array" then .[] else empty end] | length > 0' <<<"$env" >/dev/null 2>&1 ||
    die "the environment $approval_env has no required reviewers. Add the person who approves deploys as its only required reviewer; see deploy/README.md."
  jq -e '.deployment_branch_policy | type == "object"' <<<"$env" >/dev/null 2>&1 ||
    die "the environment $approval_env allows deployments from all branches. Set its deployment branches to $branch only; see deploy/README.md."
  wf=$(github_api "actions/workflows/${approval_workflow##*/}") ||
    die "cannot read the workflow $approval_workflow of $gh_repo from the GitHub API. Is it on $branch?"
  id=$(jq -r --arg path "$approval_workflow" \
    'if .path == $path and .state == "active" and (.id | type) == "number" then .id else empty end' <<<"$wf" 2>/dev/null) || true
  is_number "$id" || die "the workflow $approval_workflow of $gh_repo is not active, or the GitHub API gave another file."
  approval_workflow_id=$id
}

# --- Decisions -------------------------------------------------------------

# owner/name from a GitHub clone URL. Fails for another host.
github_repo() {
  [[ $1 =~ ^(https://|ssh://git@|git@)github\.com[:/]([^/]+/[^/]+)$ ]] || return 1
  printf '%s\n' "${BASH_REMATCH[2]%.git}"
}

# The state of the newest check run from GitHub Actions with the name $2 in
# the check runs $1 (JSON): success, pending, missing, one of the other
# conclusions that GitHub documents, or unknown.
check_state() {
  jq -r --arg name "$2" '
    if (.check_runs | type) != "array" then "unknown"
    else [.check_runs[] | select(.name == $name and .app.slug == "github-actions")]
      | if length == 0 then "missing"
        else max_by(.id)
          | if .status != "completed" then "pending"
            elif .conclusion | IN("success", "failure", "cancelled", "timed_out",
              "skipped", "neutral", "action_required", "stale") then .conclusion
            else "unknown" end
        end
    end' <<<"$1"
}

# The check runs that a commit needs, from the runs $1 (JSON) of the workflow
# incus.yml for the commit. check runs for each commit. incus.yml runs only
# when the commit changes its paths, so the commit needs its check runs only
# when the workflow has a run: test-incus for VM husks, and
# test-incus-container for container husks (#56). Fails if the runs are not
# a list.
required_checks() {
  local count
  count=$(jq -e '.workflow_runs | if type == "array" then length else error("not a list") end' <<<"$1" 2>/dev/null) ||
    return 1
  printf 'check\n'
  if ((count > 0)); then printf 'test-incus\ntest-incus-container\n'; fi
}

# Decides which commit to update to. Sets auto_target to the head commit, or
# to nothing, and auto_reason to why not.
# $1: the deployed commit. $2: the head of the branch. $3: the check runs of
# the head. $4: the runs of the workflow incus.yml for the head. $5: not
# empty if an earlier check found that the head passed its checks; then $3
# and $4 are not used.
decide_commit() {
  local deployed=$1 head=$2 checks=$3 runs=$4 passed=${5:-} names name state
  auto_target='' auto_reason=''
  if [[ $head == "$deployed" ]]; then
    auto_reason="up to date at ${head:0:12}"
    return 0
  fi
  if ! commit_on_branch "$head"; then
    auto_reason="${head:0:12} is not on origin/$branch"
    return 0
  fi
  if ! commit_is_newer "$deployed" "$head"; then
    auto_reason="${head:0:12} is not newer than the deployed commit ${deployed:0:12}"
    return 0
  fi
  if [[ -n $passed ]]; then
    auto_target=$head
    return 0
  fi
  if ! names=$(required_checks "$runs"); then
    auto_reason="${head:0:12}: the runs of incus.yml from the GitHub API are not a list"
    return 0
  fi
  for name in $names; do
    state=$(check_state "$checks" "$name") || state=unknown
    # The workflow has a run, but its job has not started yet.
    [[ $state == missing && $name == test-incus* ]] && state=pending
    if [[ $state != success ]]; then
      auto_reason="${head:0:12}: the check $name is $state"
      return 0
    fi
  done
  auto_target=$head
}

# The runs of the approval workflow in the runs $1 (JSON), that the gate
# accepts: from the stored workflow ID and path, for a push to the followed
# branch, with a valid commit ID and a known status. Prints
# "<commit> <run ID> <attempt> <status>" for each one, newest run first.
# Fails if the runs are not a list. A run with other values is left out.
gate_runs() {
  jq -r --arg path "$approval_workflow" --argjson wf "$approval_workflow_id" --arg branch "$branch" '
    if (.workflow_runs | type) != "array" then error("not a list")
    else [.workflow_runs[] | select(type == "object"
        and (.id | type) == "number" and (.run_attempt | type) == "number"
        and .workflow_id == $wf and .path == $path and .event == "push"
        and .head_branch == $branch
        and (.head_sha | type) == "string" and (.head_sha | test("^[0-9a-f]{40}$"))
        and (.status | IN("requested", "queued", "pending", "waiting", "in_progress", "completed")))]
      | sort_by(-.id)[] | "\(.head_sha) \(.id) \(.run_attempt) \(.status)"
    end' <<<"$1" 2>/dev/null
}

# The result of the review record $1 (JSON) of one run: approved if an entry
# has the state approved, the environment $approval_env, and a user ID in
# $approvers; none if not; unknown if the record is not a list of entries
# in the expected form. GitHub documents the states approved, rejected, and
# pending. Only approved counts.
approval_state() {
  jq -r --arg env "$approval_env" --arg ids "$approvers" '
    ($ids | split(",") | map(tonumber)) as $ok
    | if type != "array" then "unknown"
      elif any(.[]; type != "object"
          or (.state | IN("approved", "rejected", "pending") | not)
          or (.user | type) != "object" or (.user.id | type) != "number"
          or (.environments | type) != "array"
          or any(.environments[]; type != "object" or (.name | type) != "string")) then "unknown"
      elif any(.[]; .state == "approved" and (.user.id | IN($ok[]))
          and any(.environments[]; .name == $env)) then "approved"
      else "none" end' <<<"$1" 2>/dev/null || printf 'unknown\n'
}

# Finds the newest commit after the deployed commit $1 that a person
# approved. An approval of a commit also approves the commits before it.
# Sets auto_approved to that commit or to nothing, auto_pending and
# auto_pending_run to the newest commit that waits for approval and its run,
# and auto_reason. Returns 1 on an error, with the reason in auto_reason, or
# with the failed GitHub API read in auto_api_failed.
#
# Only GET .../actions/runs/{id}/approvals counts. A deployment, a commit
# status, or the job's result does not. The status of a run only selects
# which records to read: a waiting run has no review yet, and a completed
# run without an approval is not read again.
find_approved() {
  local deployed=$1 candidates runs lines approvals cached reviewed c sha id attempt status
  local -a kept
  auto_approved='' auto_pending='' auto_pending_run='' auto_reason='' auto_api_failed=''
  if ! candidates=$(commits_after "$deployed"); then
    auto_reason="cannot list the commits after ${deployed:0:12} in $src"
    return 1
  fi
  cached=$(aget APPROVED)
  # The kept approval is of the newest commit after the deployed commit, so
  # no run can approve a newer one. For a newer commit, the timer reads the
  # runs again.
  c=${candidates%%$'\n'*}
  if is_sha "$c" && [[ $c == "$cached" ]]; then
    auto_approved=$c
    return 0
  fi
  if ! runs=$(api_get "actions/workflows/$approval_workflow_id/runs?event=push&branch=$branch&per_page=100"); then
    auto_api_failed="the runs of $approval_workflow"
    return 1
  fi
  if ! lines=$(gate_runs "$runs"); then
    auto_reason="the runs of $approval_workflow from the GitHub API are not a list"
    return 1
  fi
  reviewed=" $(aget REVIEWED) "
  for c in $candidates; do
    if ! is_sha "$c"; then
      auto_reason="git gave a value that is not a commit ID"
      return 1
    fi
    if [[ $c == "$cached" ]]; then
      auto_approved=$c
      break
    fi
    while read -r sha id attempt status; do
      if [[ $sha != "$c" ]] || ! is_number "$id" || ! is_number "$attempt"; then continue; fi
      if [[ $status == waiting ]]; then
        if [[ -z $auto_pending ]]; then auto_pending=$c auto_pending_run=$id; fi
        continue
      fi
      [[ $reviewed == *" $id.$attempt "* ]] && continue
      if ! approvals=$(api_get "actions/runs/$id/approvals"); then
        auto_api_failed="the approvals of the run $id"
        return 1
      fi
      case $(approval_state "$approvals") in
      approved)
        auto_approved=$c
        aset APPROVED "$c"
        break 2
        ;;
      none) if [[ $status == completed ]]; then reviewed+="$id.$attempt "; fi ;;
      *) say "Warning: the approvals of the run $id are not in the expected form. They do not count." ;;
      esac
    done <<<"$lines"
  done
  # Keep the newest 50, so the file does not grow.
  read -ra kept <<<"$reviewed"
  if ((${#kept[@]} > 50)); then kept=("${kept[@]: -50}"); fi
  if ((${#kept[@]})); then aset REVIEWED "${kept[*]} "; else aset REVIEWED ""; fi
  if [[ -z $auto_approved ]]; then
    auto_reason="no commit after ${deployed:0:12} has an approval in the environment $approval_env"
    if [[ -n $auto_pending ]]; then
      auto_reason+=". ${auto_pending:0:12} waits for approval: https://github.com/$gh_repo/actions/runs/$auto_pending_run"
    fi
  fi
}

# Sets auto_deadline to the end of a wait in epoch seconds: the wait start $1
# of this target plus auto_max_wait, but not after the first wait start $2
# plus auto_wait_cap (#1071). Either one can be empty; with both empty,
# auto_deadline is empty.
wait_deadline() {
  auto_deadline=''
  if [[ -n ${1:-} ]]; then auto_deadline=$(($1 + auto_max_wait)); fi
  [[ -n ${2:-} ]] || return 0
  if [[ -z $auto_deadline ]] || (($2 + auto_wait_cap < auto_deadline)); then
    auto_deadline=$(($2 + auto_wait_cap))
  fi
}

# Decides on the wait for idle. Sets auto_idle to go (no turn runs), wait, or
# force (turns still run after the maximum wait).
# $1: the number of running turns. $2: the wait start in epoch seconds, or
# nothing. $3: now. $4: the first wait start, for the cap, or nothing. The
# caller checks that each one is a number.
decide_idle() {
  local running=$1 since=$2 now=$3 first=${4:-}
  if ((running == 0)); then
    auto_idle='go'
    return 0
  fi
  auto_idle='wait'
  wait_deadline "$since" "$first"
  if [[ -n $auto_deadline ]] && ((now >= auto_deadline)); then auto_idle='force'; fi
}

# Reads the wait of the target $1 (#1071): sets auto_since to its wait start
# and auto_first to the first wait start, or each to nothing. A wait start
# belongs to one target, so a new target starts a new wait. The first wait
# start stays, so the cap holds across target changes.
wait_read() {
  if [[ $(aget WAIT_TARGET) != "$1" ]]; then aunset WAIT_SINCE; fi
  auto_since=$(aget_number WAIT_SINCE)
  auto_first=$(aget_number WAIT_FIRST)
}

# Records the start of a wait for the target $1 at $2, if it has none, and
# the first wait start, if there is none. Sets auto_since and auto_first.
wait_start() {
  if [[ -z $auto_since ]]; then
    auto_since=$2
    aset WAIT_SINCE "$2"
    aset WAIT_TARGET "$1"
  fi
  if [[ -z $auto_first ]]; then
    auto_first=$2
    aset WAIT_FIRST "$2"
  fi
  wait_deadline "$auto_since" "$auto_first"
}

# Ends the wait: the update starts, or no update is due.
wait_end() {
  aunset WAIT_SINCE
  aunset WAIT_TARGET
  aunset WAIT_FIRST
}

# Pauses the wait at $1 (now): no target waits in this check, for example
# because the checks of a new target still run. The first wait start stays
# for auto_wait_cap, so a pause does not reset the cap.
wait_pause() {
  local first
  aunset WAIT_SINCE
  aunset WAIT_TARGET
  first=$(aget_number WAIT_FIRST)
  if [[ -n $first ]] && (($1 - first >= auto_wait_cap)); then aunset WAIT_FIRST; fi
}

# The text of the wait for $1 running turns and $auto_ci CI jobs (#862),
# such as "2 turn(s) run." or "0 turn(s) and 1 CI job(s) run on this host.".
# $2 is the place, such as " on this host", or nothing.
idle_text() {
  if [[ -n $auto_ci ]]; then
    printf '%s turn(s) and %s CI job(s) run%s.' "$1" "$auto_ci" "$2"
  else
    printf '%s turn(s) run%s.' "$1" "$2"
  fi
}

# The end condition of the wait: "no turn runs", or "no turn and no CI job
# run" when the wait counts CI jobs.
idle_none() {
  if [[ -n $auto_ci ]]; then printf 'no turn and no CI job run'; else printf 'no turn runs'; fi
}

# Logs the start after the maximum wait while $1 turns and $auto_ci CI jobs
# still run, with the number of CI jobs that the restart of incusd can cut.
idle_forced() {
  if [[ -n $auto_ci ]]; then
    say "$1 turn(s) and $auto_ci CI job(s) still run after the maximum wait. The update starts now. The restart of incusd can cut $auto_ci CI job(s)."
  else
    say "$1 turn(s) still run after the maximum wait. The update starts now."
  fi
}

# The host protocol version at the commit $1 in $src. Fails if git cannot
# read the file, or if the file does not have exactly one line
# `export const PROTOCOL_VERSION = <n>;`.
protocol_version() {
  local text lines
  text=$(git -C "$src" show "$1:$auto_protocol_file") || return 1
  lines=$(sed -n 's/^export const PROTOCOL_VERSION = \([0-9][0-9]*\);$/\1/p' <<<"$text")
  [[ $lines =~ ^[0-9]+$ ]] || return 1
  printf '%s\n' "$lines"
}

# Decides if the update from $1 to $2 rides through running turns (#772).
# A restart takes some seconds, and a running turn survives it (#305), if the
# host protocol stays the same. Sets auto_version to the version. Returns 1,
# and the update waits for idle, if HD_AUTO_RIDE_THROUGH is 0, if a version
# cannot be read, or if the versions differ. A restart of incusd that only
# needrestart asks for does not stop the ride through: the update defers it
# (#1071, see restart_due).
rides_through() {
  local old new
  auto_version=''
  [[ $auto_ride_through != 0 ]] || return 1
  if ! old=$(protocol_version "$1") || ! new=$(protocol_version "$2"); then
    say "Cannot read the host protocol version of ${1:0:12} or ${2:0:12}. The update waits for idle."
    return 1
  fi
  if [[ $old != "$new" ]]; then
    say "The update changes the host protocol version from $old to $new. It waits for idle."
    return 1
  fi
  auto_version=$new
}

# Prints the first incus unit that restart_held_units would restart now, and
# fails if it would restart none. It reads `needrestart -b` as
# restart_held_units does: no needrestart, or a failed run, restarts nothing.
held_incus() {
  local out unit
  [[ -x $needrestart_bin ]] || return 1
  out=$("$needrestart_bin" -b 2>/dev/null) || return 1
  while IFS= read -r unit; do
    if [[ $unit == incus.service || $unit == incus.socket ]]; then
      printf '%s\n' "$unit"
      return 0
    fi
  done < <(held_restarts "$out")
  return 1
}

# Prints the number of running CI jobs on this host (#862). The GitHub
# runner starts one Runner.Worker process for each job, and the process stops
# when the job ends. The runners are Incus containers, so the cgroup of the
# worker is lxc.payload.<project>_<container>. The function counts each PID
# in $proc_root whose comm is Runner.Worker and whose cgroup has a path
# segment that starts with lxc.payload.<project>_ for a project in
# $ci_runner_projects. It skips a PID that exits while it reads it. It uses
# no Incus API, no GitHub API, and no token, and only bash builtins (#848).
running_ci_jobs() {
  ci_workers
  printf '%s\n' "${#ci_worker_list[@]}"
}

# Sets ci_worker_list to one entry "<project> <container>" for each
# Runner.Worker process in the cgroup of a runner container, as
# running_ci_jobs counts them. A container that runs a job has an entry.
# An Incus instance name has no _, so the project is the text before the
# last _ of the segment, and it must be a project of the list exactly: with
# the projects a and a_b, lxc.payload.a_b_ghr1 is ghr1 in a_b (#1071).
ci_workers() {
  local dir comm line path seg project found rest
  local -a projects segs
  local -A known=()
  ci_worker_list=()
  read -ra projects <<<"$ci_runner_projects"
  ((${#projects[@]})) || return 0
  for project in "${projects[@]}"; do known[$project]=1; done
  for dir in "$proc_root"/[0-9]*; do
    comm=''
    { IFS= read -r comm <"$dir/comm"; } 2>/dev/null || [[ -n $comm ]] || continue
    [[ $comm == Runner.Worker ]] || continue
    found=''
    while IFS= read -r line || [[ -n $line ]]; do
      # cgroup v2 gives 0::<path>, v1 gives <id>:<controllers>:<path>.
      [[ $line == *:*:* ]] || continue
      path=${line#*:*:}
      IFS=/ read -ra segs <<<"$path"
      for seg in "${segs[@]}"; do
        [[ -z $found && $seg == lxc.payload.*_?* ]] || continue
        rest=${seg#lxc.payload.}
        project=${rest%_*}
        if [[ -n $project && -n ${known[$project]:-} ]]; then found="$project ${rest##*_}"; fi
      done
    done 2>/dev/null <"$dir/cgroup" || true
    if [[ -n $found ]]; then ci_worker_list+=("$found"); fi
  done
}

# Sets auto_ci to the number of running CI jobs if the update restarts
# incusd for a new library (held_incus), because that restart cuts the jobs
# in the runner containers (#862). Else it sets auto_ci to nothing, and the
# wait counts only the turns.
ci_jobs_to_wait_for() {
  auto_ci=''
  if held_incus >/dev/null; then auto_ci=$(running_ci_jobs); fi
}

# Checks the answer $1 of GET /hosts/release. Sets rel_commit to the commit,
# or to nothing for null, rel_running to the count of running turns, and
# rel_registration to accepted, refused-protocol, or none. Returns 1 if the
# answer is not one JSON object in that form, so a bad answer never updates.
parse_release() {
  local out commit running registration
  rel_commit='' rel_running='' rel_registration=''
  out=$(jq -r 'if type == "object" and (.commit == null or (.commit | type) == "string")
      and (.runningTurns | type) == "number" and (.registration | type) == "string"
    then "\(.commit // "null")\t\(.runningTurns)\t\(.registration)" else error("bad") end' <<<"$1" 2>/dev/null) ||
    return 1
  [[ -n $out && $out != *$'\n'* ]] || return 1
  IFS=$'\t' read -r commit running registration <<<"$out"
  if [[ $commit != null ]]; then is_sha "$commit" || return 1; else commit=''; fi
  is_number "$running" || return 1
  case $registration in
  accepted | refused-protocol | none) ;;
  *) return 1 ;;
  esac
  rel_commit=$commit rel_running=$running rel_registration=$registration
}

# --- Things that touch GitHub, git, and Incus; the tests stub these --------

github_api() {
  curl -fsSL --max-time 30 -H 'Accept: application/vnd.github+json' \
    "https://api.github.com/repos/$gh_repo/$1"
}

# The times of the timer's GitHub API calls in the last hour.
api_recent() {
  local now t calls
  now=$(date +%s)
  read -ra calls <<<"$(aget API_CALLS)"
  for t in "${calls[@]}"; do
    if is_number "$t" && ((now - t < 3600)); then printf '%s ' "$t"; fi
  done
}
# True when the timer made $auto_api_budget calls in the last hour.
api_spent() {
  local recent
  read -ra recent <<<"$(api_recent)"
  ((${#recent[@]} >= auto_api_budget))
}
# github_api for the timer. Fails without a call when the budget is used.
api_get() {
  local recent
  api_spent && return 1
  recent=$(api_recent)
  aset API_CALLS "$recent$(date +%s)"
  github_api "$1"
}
# Records a failed read of $1 from the GitHub API. Returns 0 if only the
# call budget stopped it, because the next check goes on, and 1 if not.
# Callers return with its result.
api_failed() {
  if api_spent; then
    auto_result "no update: the timer used its $auto_api_budget GitHub API calls of the last hour. A later check goes on."
    return 0
  fi
  auto_result "error: cannot read $1 from the GitHub API"
  return 1
}

commits_after() {
  git -C "$src" rev-list --topo-order "$1..origin/$branch"
}

commit_on_branch() {
  git -C "$src" merge-base --is-ancestor "$1" "origin/$branch"
}

commit_is_newer() {
  git -C "$src" merge-base --is-ancestor "$1" "$2"
}

deployed_commit() {
  in_ctl cat /opt/holographic-donkey/installed-commit
}

running_turns() {
  in_ctl runuser -u postgres -- psql -d hd -Atc "SELECT count(*) FROM turns WHERE status = 'running'"
}

# The commit that install.sh installed in hd-host.
host_deployed_commit() {
  in_host cat /opt/holographic-donkey/installed-commit
}

# curl from hd-host to the URL $1 of the control plane, with the host token
# and the control plane's CA. The other arguments go to curl before the URL.
# The token goes to curl on stdin, as a header, so it is never in a command
# argument, in the journal, or in the output. curl -f fails on a status that
# is not 2xx.
host_curl() {
  local url=$1
  shift
  # shellcheck disable=SC2016 # it expands in hd-host
  in_host sh -c 'token=$1 ca=$2 url=$3
    shift 3
    printf "Authorization: Bearer %s\n" "$(cat "$token")" |
      curl -fsS --max-time 30 --cacert "$ca" -H @- "$@" "$url"' \
    sh "$host_token_file" "$host_ca_file" "$url" "$@"
}

# GET /hosts/release from hd-host, with the host token on curl's stdin.
host_release() {
  host_curl "$host_release_url"
}

# True when the route answers, in the expected form, that the host agent of
# this host has a registered connection.
host_accepted() {
  local answer
  answer=$(host_release) && parse_release "$answer" && [[ $rel_registration == accepted ]]
}

# True when hd-host-agent runs and the control plane accepts its connection
# within 60 seconds, and both are still true 10 seconds later.
host_healthy() {
  wait_for 30 in_host systemctl is-active --quiet hd-host-agent || return
  wait_for 60 host_accepted || return
  sleep 10
  in_host systemctl is-active --quiet hd-host-agent && host_accepted
}

# Installs the old commit $1 again in hd-host, with the deploy/ files of this
# script, and no dump: hd-host has no database. The old host agent can be
# refused for its protocol version, so only an active hd-host-agent counts.
rollback_host() {
  local old=$1
  step "Roll back hd-host to ${old:0:12}"
  incus file push --project hd -r "$deploy" "hd-host/opt/holographic-donkey/" >/dev/null || return
  incus exec --project hd hd-host -- env HD_BRANCH="$branch" HD_ROLLBACK=1 \
    /opt/holographic-donkey/deploy/install.sh host "$old" || return
  wait_for 30 in_host systemctl is-active --quiet hd-host-agent || return
  sleep 10
  in_host systemctl is-active --quiet hd-host-agent
}

# True when hd-server answers /api/session with 200 or 401 (no cookie).
server_answers() {
  local code
  code=$(in_ctl curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3000/api/session) || true
  [[ $code == 200 || $code == 401 ]]
}

# True when hd-server answers and hd-host-agent runs, and both still do 10
# seconds later, so a crash loop fails.
services_healthy() {
  wait_for 60 server_answers || return
  wait_for 30 in_host systemctl is-active --quiet hd-host-agent || return
  sleep 10
  in_ctl systemctl is-active --quiet hd-server && server_answers &&
    in_host systemctl is-active --quiet hd-host-agent
}

# The functions below return at their first failed command. Callers test
# them with `if`, and bash ignores errexit inside a tested function.

# Installs the commit $1 with the deploy/ files in $2, in the containers
# that the next arguments name. Default: both containers.
update_containers() {
  local target=$1 files=$2 name names
  shift 2
  names=("$@")
  ((${#names[@]})) || names=(hd-control hd-host)
  for name in "${names[@]}"; do
    step "Update $name"
    incus file push --project hd -r "$files" "$name/opt/holographic-donkey/" >/dev/null || return
    # install.sh restarts the host agent, so it reads the new HD_BASE_VM. A
    # subshell, so an error rolls back and does not stop the run.
    if [[ $name == hd-host ]]; then (ensure_base_vm) || return; fi
    incus exec --project hd "$name" -- env HD_BRANCH="$branch" \
      /opt/holographic-donkey/deploy/install.sh "${name#hd-}" "$target" || return
  done
}

# Installs the older commit $1 again in both containers, with the deploy/
# files of this script. If $2 is a dump, hd-control first restores it.
rollback_containers() {
  local old=$1 dump=$2 name
  for name in hd-control hd-host; do
    step "Roll back $name to ${old:0:12}"
    incus file push --project hd -r "$deploy" "$name/opt/holographic-donkey/" >/dev/null || return
    incus exec --project hd "$name" -- env HD_BRANCH="$branch" HD_ROLLBACK=1 HD_RESTORE_DUMP="$dump" \
      /opt/holographic-donkey/deploy/install.sh "${name#hd-}" "$old" || return
  done
  services_healthy
}

# The paths whose change makes a new husk-base. This is the one list.
# - husk/ builds the template image.
# - packages/agent-runner/ is the agent runner that husks run.
# - packages/protocol/ holds the schemas that the runner builds in, such as
#   turn.start. A protocol change that the runner does not use also rebuilds
#   the template, which costs only build time.
# - bun.lock pins the dependencies that the runner and the template install.
auto_rebuild_paths=(husk packages/agent-runner packages/protocol bun.lock)

# The tries of a husk-base rebuild before the run turns auto-update off, and
# the seconds between two tries (#769).
auto_rebuild_tries=6
auto_rebuild_interval=3600
# The last lines of the last husk-base build, for the reason of a failure.
auto_build_log=build-husk-base.log

# The commit that husk-base was built from, from build-husk-base.sh, or
# nothing for a template that a build before #769 made.
built_template_commit() {
  in_host runuser -u hdhost -- /opt/holographic-donkey/deploy/build-husk-base.sh --built-commit
}

# Rebuilds husk-base if a path in $auto_rebuild_paths changed from the commit
# of husk-base to $2. $1 is the commit before the update: it counts only if
# husk-base has no commit, or a commit that the app checkout does not have.
# On a failure, it sets rebuild_reason.
rebuild_template() {
  local from=$1 to=$2 built code
  rebuild_reason=''
  if built=$(built_template_commit) && is_sha "$built" &&
    in_host git -C /opt/holographic-donkey/app cat-file -e "$built^{commit}"; then
    from=$built
  fi
  if [[ $from == "$to" ]] || in_host git -C /opt/holographic-donkey/app diff --quiet "$from" "$to" -- "${auto_rebuild_paths[@]}"; then
    return 0
  fi
  step "Rebuild husk-base: ${auto_rebuild_paths[*]} changed since ${from:0:12}"
  # With pipefail, the status of the pipeline is that of the build, and the
  # `||` keeps errexit off, so the log is written also for `hd-setup update`.
  code=0
  in_host runuser -u hdhost -- /opt/holographic-donkey/deploy/build-husk-base.sh 2>&1 |
    tee "$state_dir/$auto_build_log.new" || code=$?
  tail -n 20 "$state_dir/$auto_build_log.new" >"$state_dir/$auto_build_log" 2>/dev/null || true
  rm -f "$state_dir/$auto_build_log.new"
  ((code == 0)) && return 0
  rebuild_reason=$(sed '/^[[:space:]]*$/d' "$state_dir/$auto_build_log" 2>/dev/null | tail -n 1 | cut -c 1-300) || true
  rebuild_reason=${rebuild_reason:-build-husk-base.sh stopped with the status $code}
  return 1
}

# The text for a husk-base rebuild that waits, or nothing.
rebuild_note() {
  local tries
  [[ -n $(aget REBUILD_PENDING) ]] || return 0
  tries=$(aget_number REBUILD_TRIES)
  printf 'husk-base rebuild pending: %s (try %s of %s)\n' "$(aget REBUILD_REASON)" "${tries:-1}" "$auto_rebuild_tries"
}

# Forgets a rebuild that waits. With "keep", REBUILD_FROM stays.
rebuild_clear() {
  local key
  for key in REBUILD_PENDING REBUILD_TRIES REBUILD_AT REBUILD_REASON; do aunset "$key"; done
  [[ ${1:-} == keep ]] || aunset REBUILD_FROM
}

# Runs rebuild_template from $1 to $2 after an update that worked, or for a
# rebuild that waits. A failure records the rebuild as pending, and keeps
# auto-update on. After $auto_rebuild_tries failed tries, it turns
# auto-update off with auto_fail. Returns 1 if the rebuild did not pass.
rebuild_or_wait() {
  local from=$1 to=$2 tries manual kept
  # REBUILD_FROM is the commit before the first update whose rebuild failed.
  # A later update must not hide the change of a path, so it stays until a
  # rebuild passes. A commit in husk-base comes first, in rebuild_template.
  kept=$(aget REBUILD_FROM)
  if is_sha "$kept"; then from=$kept; fi
  manual="sudo incus exec --project hd hd-host -- runuser -u hdhost -- /opt/holographic-donkey/deploy/build-husk-base.sh"
  if rebuild_template "$from" "$to"; then
    if [[ -n $(aget REBUILD_PENDING) ]]; then say "The husk-base rebuild that waited passed."; fi
    rebuild_clear
    return 0
  fi
  # The tries are for each commit: a rebuild for a new commit, such as a
  # fix, starts again at try 1.
  tries=''
  if [[ $(aget REBUILD_PENDING) == "$to" ]]; then tries=$(aget_number REBUILD_TRIES); fi
  tries=$((${tries:-0} + 1))
  if ((tries >= auto_rebuild_tries)); then
    aset REBUILD_FROM "$from"
    rebuild_clear keep
    auto_fail "The update to ${to:0:12} worked, but the rebuild of husk-base failed $tries times. The last reason: $rebuild_reason. Husks keep the old husk-base. Rebuild it by hand: $manual"
    return 1
  fi
  aset REBUILD_FROM "$from"
  aset REBUILD_PENDING "$to"
  aset REBUILD_TRIES "$tries"
  aset REBUILD_AT "$(date +%s)"
  aset REBUILD_REASON "$rebuild_reason"
  say "The rebuild of husk-base failed: $rebuild_reason. Husks keep the old husk-base. Auto-update stays on, and tries again in $((auto_rebuild_interval / 60)) minutes. To rebuild by hand: $manual"
  return 1
}

# True when husk-base was built from the commit of the rebuild that waits,
# for example by a rebuild by hand.
rebuild_done() {
  local built pending
  pending=$(aget REBUILD_PENDING)
  is_sha "$pending" && built=$(built_template_commit) && [[ $built == "$pending" ]]
}

# Tries a rebuild that waits again, at most once each $auto_rebuild_interval
# seconds, for the deployed commit $1. Each check first looks at the commit
# of husk-base, so a rebuild by hand that worked clears the wait at the next
# check. Returns 1 if this run tried it and the try failed, so the run ends
# there.
auto_retry_rebuild() {
  local deployed=$1 at
  [[ -n $(aget REBUILD_PENDING) ]] || return 0
  if rebuild_done; then
    say "husk-base was built from $(aget REBUILD_PENDING), for example by hand. The rebuild does not wait any more."
    rebuild_clear
    return 0
  fi
  at=$(aget_number REBUILD_AT)
  if [[ -n $at ]] && (($(date +%s) - at < auto_rebuild_interval)); then
    say "A husk-base rebuild waits. The next try is after $(date -u -d "@$((at + auto_rebuild_interval))" '+%F %T UTC')."
    return 0
  fi
  say "Try the husk-base rebuild for ${deployed:0:12} again."
  rebuild_or_wait "$deployed" "$deployed"
}

# Pushes the release file into hd-control: the commit in installed-commit,
# and the time. GET /hosts/release names this commit to the hosts, so call
# it only after the services check of that commit passed, never before or
# after a rollback. A failure does not fail the caller: the hosts then keep
# the older release, and the next publish fixes it.
publish_release() {
  local commit
  if ! commit=$(deployed_commit) || ! is_sha "$commit"; then
    say "Warning: cannot read the installed commit in hd-control, so the release for the hosts stays as it was."
    return 0
  fi
  if jq -n --arg commit "$commit" --arg at "$(date -u '+%FT%TZ')" '{commit: $commit, at: $at}' \
    >"$state_dir/release.json" && push_release "$state_dir/release.json"; then
    say "Published the release ${commit:0:12} for the hosts."
    return 0
  fi
  say "Warning: cannot write the release to $auto_release_file in hd-control."
}

push_release() {
  incus file push --project hd --uid 0 --gid 0 --mode 0644 "$1" "hd-control$auto_release_file" >/dev/null
}

# --- needrestart (#797) ----------------------------------------------------

# After a security update of a library, such as libexpat1, needrestart
# restarts the services that use the old library. A restart of incusd cuts
# each open event stream and exec of the host agent and of CI jobs. A
# restart of lxcfs can break the FUSE files under /proc of each running
# container until the container restarts (#860). So needrestart must not
# restart incus, incus-lxcfs, or the hd-* units (the "held" units).
# The library is still updated. restart_held_units restarts incus and the
# hd-* units at the next update of HD, when no turn runs. No update restarts
# incus-lxcfs.service: it keeps the old library until the next reboot of the
# host, and status shows a line for it.
needrestart_conf=/etc/needrestart/conf.d/50-holographic-donkey.conf
# The tests use another path.
needrestart_bin=/usr/sbin/needrestart

# True if needrestart must not restart the unit $1. needrestart_text holds
# the same units as Perl regexes.
held_unit() {
  [[ $1 == incus.service || $1 == incus.socket || $1 == incus-lxcfs.service || $1 == hd-* ]]
}

# The text of $needrestart_conf. needrestart reads it as Perl. A value of 0
# in override_rc means: do not restart. \z, not $, because qr() puts a
# variable such as $) into the regex.
needrestart_text() {
  cat <<'EOF'
# Written by hd-setup of Holographic Donkey (#797). Do not change it here:
# hd-setup writes it again.
# needrestart does not restart these units after a library update, because a
# restart of incusd cuts the running husk turns and CI jobs, and a restart of
# lxcfs can break /proc in the running containers (#860). hd-setup
# restarts incus and the hd-* units at the next update of Holographic Donkey,
# when no turn runs. incus-lxcfs.service gets the new library at the next
# reboot of the host.
$nrconf{override_rc}->{qr(^incus\.service\z)} = 0;
$nrconf{override_rc}->{qr(^incus\.socket\z)} = 0;
$nrconf{override_rc}->{qr(^incus-lxcfs\.service\z)} = 0;
$nrconf{override_rc}->{qr(^hd-)} = 0;
EOF
}

# Writes $needrestart_conf if needrestart is installed. uninstall removes it.
ensure_needrestart() {
  if [[ ! -d ${needrestart_conf%/*} ]]; then
    return 0
  fi
  put_text "$(needrestart_text)" "$needrestart_conf" 0644
}

# Prints the held units to restart, one on each line, from the output $1 of
# `needrestart -b`: each held unit that uses an old library, incus first.
# Not hd-auto-update.service, which runs this update, not hd-backup.service,
# a backup that its next start runs with the new libraries, and not
# incus-lxcfs.service, which only a reboot of the host restarts (#860).
held_restarts() {
  local line unit first=() rest=()
  while IFS= read -r line; do
    [[ $line == 'NEEDRESTART-SVC: '* ]] || continue
    unit=${line#NEEDRESTART-SVC: }
    [[ $unit =~ ^[A-Za-z0-9@._:-]+$ ]] && held_unit "$unit" || continue
    case $unit in
    hd-auto-update.service | hd-backup.service | incus-lxcfs.service) ;;
    incus.socket) first=(incus.socket "${first[@]}") ;;
    incus.service) first+=("$unit") ;;
    *) rest+=("$unit") ;;
    esac
  done <<<"$1"
  if ((${#first[@]} + ${#rest[@]})); then printf '%s\n' "${first[@]}" "${rest[@]}"; fi
}

# The step of an update after the wait for idle and before the install:
# writes $needrestart_conf, and restarts the held units that use an old
# library. The install then restarts the host agent, so it connects to the
# new incusd. Fails, with the result of the run, if incusd does not answer.
# If the restart is of incusd, it also deletes the CI runner containers that
# ran before the restart (#914, see runner_containers), and ends the drain
# and the due restart (#1071).
# With $1 = defer, the update did not wait for idle (a ride through): it
# restarts no incus unit, and records that the restart of incusd is due at
# $2 (now), see restart_due.
held_restart() {
  local mode=${1:-} unit
  local -a before=()
  ensure_needrestart || say "Warning: cannot write $needrestart_conf."
  if [[ $mode == defer ]]; then
    if unit=$(held_incus); then restart_due "$unit" "$2"; fi
    restart_held_units skip-incus || true
    return 0
  fi
  if held_incus >/dev/null; then
    mapfile -t before < <(runner_containers)
    drain_start "$(date +%s)"
  fi
  if ! restart_held_units; then
    drain_end
    auto_result "error: incusd does not answer after its restart for a new library. The update did not start. The next check tries again."
    return 1
  fi
  if [[ -n $incus_restarted ]]; then
    delete_old_runners "${before[@]}"
    say "Restart done: incusd runs with the new library."
    aunset RESTART_DUE
    aunset RESTART_WAIT
  fi
  drain_end
}

# --- The drain of the CI runners before a restart of incusd (#1071) ---------
#
# A restart of incusd cuts the CI jobs in the runner containers. While the
# drain is on, $ci_drain_file exists, and the runner slot loops on this host
# make no new runner container. Each check during the drain deletes each
# runner container that runs no CI job (no Runner.Worker, see ci_workers),
# so an idle runner takes no next job. A running job continues to its end.
# New jobs wait in GitHub, and start after the restart, when the drain ends
# and the loops make new containers. With an empty HD_CI_RUNNER_PROJECTS
# there is no drain.

# Turns the drain on at $1 (now), if it is off.
drain_start() {
  local -a projects
  read -ra projects <<<"$ci_runner_projects"
  ((${#projects[@]})) || return 0
  [[ ! -e $ci_drain_file ]] || return 0
  if ! printf '%s\n' "$1" >"$ci_drain_file"; then
    say "Warning: cannot write the drain file $ci_drain_file, so the runner slot loops can start new CI jobs."
    return 0
  fi
  aset DRAIN_SINCE "$1"
  say "Drain start: the runner slot loops make no new CI runner container while $ci_drain_file exists. Each running CI job continues to its end."
}

# Turns the drain on at $1 (now), and deletes each runner container that
# runs no CI job. A failed list or delete writes one log line.
drain_runners() {
  local entry project name
  local -a containers
  local -A busy=()
  drain_start "$1"
  [[ -e $ci_drain_file ]] || return 0
  # The list first, then /proc: a job that starts between the two keeps
  # its container.
  mapfile -t containers < <(runner_containers)
  ((${#containers[@]})) || return 0
  ci_workers
  for entry in "${ci_worker_list[@]}"; do busy[$entry]=1; done
  for entry in "${containers[@]}"; do
    [[ -n $entry && -z ${busy[$entry]:-} ]] || continue
    project=${entry%% *}
    name=${entry#* }
    if incus delete -f --project "$project" "$name" >/dev/null 2>&1; then
      say "Drain: deleted the CI runner container $name in the Incus project $project: it runs no CI job, so it takes no next job."
    else
      say "Warning: cannot delete the CI runner container $name in the Incus project $project."
    fi
  done
}

# Turns the drain off, if it is on: the loops make runner containers again.
# It checks only the file, so a check with no drain starts no process.
drain_end() {
  [[ -e $ci_drain_file ]] || return 0
  rm -f "$ci_drain_file" || say "Warning: cannot remove the drain file $ci_drain_file."
  aunset DRAIN_SINCE
  say "Drain end: the runner slot loops make CI runner containers again."
}

# --- A restart of incusd that only needrestart asks for (#1071) ------------
#
# When an update rides through (no host protocol change), it deploys at once
# and does not restart incusd for a new library. It records RESTART_DUE. A
# later check (restart_check) restarts incusd when no turn and no CI job
# runs. After auto_restart_defer, it drains the runners and waits for idle
# for auto_max_wait at most (RESTART_WAIT), then restarts incusd. An update
# that waits for idle for its own reason restarts incusd in its window.

# Records that the restart of incusd for the unit $1 is due since $2, if it
# is not due yet.
restart_due() {
  local due
  due=$(aget_number RESTART_DUE)
  if [[ -z $due ]]; then
    due=$2
    aset RESTART_DUE "$2"
  fi
  say "Restart due since $(date -u -d "@$due" '+%F %T UTC'): needrestart says that $1 uses an old library. The update does not wait for it. incusd restarts at the first check with no turn and no CI job, or after a drain of the CI runners from $(date -u -d "@$((due + auto_restart_defer))" '+%F %T UTC')."
}

# The check of a due restart, in a check of the timer that did not update
# and does not wait for an update. $1 is now, $2 the number of running
# turns, or nothing if the check cannot count them, $3 the time since when
# the restart is due (RESTART_DUE). Fails only if incusd does not answer
# after the restart.
restart_check() {
  local now=$1 running=$2 due=$3 wait unit ci
  if ! unit=$(held_incus); then
    say "needrestart lists no incus unit now, so the restart of incusd that was due since $(date -u -d "@$due" '+%F %T UTC') is not needed."
    aunset RESTART_DUE
    aunset RESTART_WAIT
    drain_end
    return 0
  fi
  if ! is_number "$running"; then
    say "Cannot count the running turns, so the due restart of incusd waits for the next check."
    return 0
  fi
  ci=$(running_ci_jobs)
  wait=$(aget_number RESTART_WAIT)
  if ((running + ci == 0)); then
    say "No turn and no CI job runs. The restart of incusd that is due since $(date -u -d "@$due" '+%F %T UTC') starts now."
  elif [[ -n $wait ]] && ((now - wait >= auto_max_wait)); then
    say "$running turn(s) and $ci CI job(s) still run after the maximum wait. The due restart of incusd starts now. It can cut $ci CI job(s)."
  elif ((now - due >= auto_restart_defer)); then
    if [[ -z $wait ]]; then
      wait=$now
      aset RESTART_WAIT "$now"
    fi
    drain_runners "$now"
    auto_result "waiting: $running turn(s) and $ci CI job(s) run. The restart of incusd for a new library, due since $(date -u -d "@$due" '+%F %T UTC'), starts when no turn and no CI job run, at the latest at $(date -u -d "@$((wait + auto_max_wait))" '+%F %T UTC')."
    return 0
  else
    drain_end
    say "The restart of incusd is due since $(date -u -d "@$due" '+%F %T UTC'): $running turn(s) and $ci CI job(s) run. It starts at the first check with no turn and no CI job, or after a drain from $(date -u -d "@$((due + auto_restart_defer))" '+%F %T UTC')."
    return 0
  fi
  if ! held_restart; then
    auto_result "error: incusd does not answer after its due restart for a new library. The next check tries again."
    return 1
  fi
  auto_result "restarted incusd for a new library, due since $(date -u -d "@$due" '+%F %T UTC')"
}

# --- CI runner containers after a restart of incusd (#914) -----------------
#
# A restart of incusd cuts the CI jobs in the runner containers. The runner
# slot loop on the host then makes a new container, but the old one can stay
# and hold its CPU and memory. So auto-update records the runner containers
# before it restarts incusd, and deletes the recorded ones that still exist
# after the restart. A container that a slot loop made after the restart is
# not recorded, so it stays. The log gets only the names of the project and
# the container, never the output of incus or of a container.

# A project or container name that is safe to log and to give to incus.
safe_incus_name() { [[ $1 =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]]; }

# Prints "<project> <name>" for each container whose name starts with ghr in
# each project of $ci_runner_projects. A failed list writes one log line, to
# stderr, and prints nothing for that project.
runner_containers() {
  local project name out
  local -a projects
  read -ra projects <<<"$ci_runner_projects"
  for project in "${projects[@]}"; do
    if ! safe_incus_name "$project"; then
      say "Warning: an Incus project in HD_CI_RUNNER_PROJECTS has a name that is not valid, so the update does not list it." >&2
      continue
    fi
    if ! out=$(incus list --project "$project" --format csv -c n 2>/dev/null); then
      say "Warning: cannot list the CI runner containers of the Incus project $project." >&2
      continue
    fi
    while IFS= read -r name; do
      if [[ $name == ghr* ]] && safe_incus_name "$name"; then
        printf '%s %s\n' "$project" "$name"
      fi
    done <<<"$out"
  done
}

# Deletes each container "<project> <name>" in the arguments that still
# exists after the restart of incusd, and logs each one. A failed list or
# delete writes one log line and does not fail the update.
delete_old_runners() {
  local entry project name
  local -A now=()
  (($#)) || return 0
  while IFS= read -r entry; do
    [[ -n $entry ]] && now[$entry]=1
  done < <(runner_containers)
  for entry in "$@"; do
    [[ -n ${now[$entry]:-} ]] || continue
    project=${entry%% *}
    name=${entry#* }
    if incus delete -f --project "$project" "$name" >/dev/null 2>&1; then
      say "Deleted the CI runner container $name in the Incus project $project: it ran before the restart of incusd."
    else
      say "Warning: cannot delete the CI runner container $name in the Incus project $project."
    fi
  done
}

# Restarts the held units that use an old library, and logs each one. Call
# it only when the update has waited for idle, or with $1 = skip-incus,
# which restarts no incus unit (#1071). Fails only if incusd does not answer
# after its restart. Sets incus_restarted to 1 if it restarted incus.
restart_held_units() {
  local out unit units mode=${1:-}
  incus_restarted=''
  [[ -x $needrestart_bin ]] || return 0
  if ! out=$("$needrestart_bin" -b 2>/dev/null); then
    say "Warning: needrestart -b failed, so this update restarts no unit for a new library."
    return 0
  fi
  if lxcfs_held "$out"; then say "$lxcfs_note"; fi
  mapfile -t units < <(held_restarts "$out")
  if ((${#units[@]} == 0)); then
    say "needrestart: no unit that the update restarts uses an old library."
    return 0
  fi
  for unit in "${units[@]}"; do
    if [[ $mode == skip-incus && $unit == incus.* ]]; then continue; fi
    say "Restart $unit: needrestart says that it uses an old library."
    systemctl restart "$unit" || say "Warning: cannot restart $unit."
    if [[ $unit == incus.* ]]; then incus_restarted=1; fi
  done
  if [[ -n $incus_restarted ]] && ! incus admin waitready --timeout=60 >/dev/null 2>&1; then
    say "incusd does not answer 60 seconds after its restart."
    return 1
  fi
}

# True if the output $1 of `needrestart -b` lists incus-lxcfs.service.
lxcfs_held() { grep -qxF 'NEEDRESTART-SVC: incus-lxcfs.service' <<<"$1"; }

lxcfs_note="needrestart: incus-lxcfs.service uses an old library. No update restarts it, because a restart can break /proc in the running containers. A reboot of the host applies the new library."

# The needrestart line of status: $lxcfs_note when needrestart lists
# incus-lxcfs.service, else nothing.
needrestart_status() {
  local out
  [[ -x $needrestart_bin ]] || return 0
  out=$("$needrestart_bin" -b 2>/dev/null) || return 0
  if lxcfs_held "$out"; then say "$lxcfs_note"; fi
}

# --- Shared with hd-setup ---------------------------------------------------

# Takes the lock that install, add-host, update, uninstall, auto-update on,
# and the timer share. Fails if another one holds it.
update_lock() {
  exec 9>"$state_dir/update.lock"
  flock -n 9
}

# Copies the top-level files of the deploy/ folder $1 to the copy that the
# timer runs. Subfolders, such as testdata/, are for the tests only.
copy_deploy() {
  install -d -m 0700 "$state_dir/deploy"
  if [[ $1 != "$state_dir/deploy" ]]; then
    find "$1" -maxdepth 1 -type f -exec cp --remove-destination --preserve=mode -t "$state_dir/deploy/" {} +
  fi
}

# --- The run ---------------------------------------------------------------

# One check of the timer. Each step writes a line to the journal.
auto_run() {
  if ! update_lock; then
    say "Another update runs. This check stops."
    return 0
  fi
  local now
  now=$(date +%s)
  aset LAST_CHECK "$now"
  host_free_check
  auto_after=''
  auto_check "$now" || return
  auto_after_check "$now" running_turns
}

# After a check that returned 0 (#1071): if it did not update and does not
# wait for an update, it checks a due restart of incusd. $1 is now, $2 the
# command that prints the number of running turns.
auto_after_check() {
  local running='' due
  case $auto_after in
  applied | waiting) return 0 ;;
  esac
  # Most checks have no due restart and no drain: they make no more calls.
  due=$(aget_number RESTART_DUE)
  if [[ -z $due ]]; then
    drain_end
    return 0
  fi
  running=$("$2") || running=''
  restart_check "$1" "$running" "$due"
}

# The body of auto_run. Sets auto_after to applied when it ran an update, to
# waiting when an update waits for idle, or leaves it empty.
auto_check() {
  local now=$1 deployed remote head checks='' runs='' passed='' running updating

  # An update that a reboot or a kill stopped in the middle can have run
  # migrate. A new try would dump that database, and a rollback would
  # restore that dump in place of the good one.
  updating=$(aget UPDATING)
  if [[ -n $updating ]]; then
    auto_fail "An update stopped before it ended, for example because of a reboot: $updating. If that dump exists, it can be the only clean copy of the database: keep it. Look at journalctl -u hd-auto-update, and check the install by hand."
    return 1
  fi

  if ! deployed=$(deployed_commit) || ! is_sha "$deployed"; then
    auto_result "error: cannot read the deployed commit in hd-control, or it is not a commit ID"
    return 1
  fi
  if ! auto_retry_rebuild "$deployed"; then
    if [[ -f $state_dir/auto-update.failed ]]; then return 1; fi
    auto_result "no update: the husk-base rebuild for ${deployed:0:12} failed again"
    return 0
  fi
  if [[ -n $(gate_problem) ]] || ! is_number "$approval_workflow_id"; then
    auto_result "error: the approval gate is not set. Run: sudo deploy/hd-setup auto-update on --approvers <IDs>"
    return 1
  fi
  # git, not the GitHub API, so a check with nothing new makes no API call.
  # The answer must be one line for exactly this branch.
  if ! remote=$(git -C "$src" ls-remote --exit-code origin "refs/heads/$branch"); then remote=''; fi
  head=${remote%%$'\t'*}
  if [[ $remote != "$head"$'\t'"refs/heads/$branch" ]] || ! is_sha "$head"; then
    auto_result "error: cannot read the head of $branch in $gh_repo with git ls-remote"
    return 1
  fi
  say "Deployed: ${deployed:0:12}. Head of $gh_repo $branch: ${head:0:12}."
  if [[ $head == "$deployed" ]]; then
    wait_end
    aunset PENDING
    aunset PENDING_RUN
    auto_result "no update: up to date at ${head:0:12}"
    return 0
  fi
  if ! git -C "$src" fetch --quiet origin "$branch"; then
    auto_result "error: cannot fetch $branch into $src"
    return 1
  fi
  if ! find_approved "$deployed"; then
    if [[ -n $auto_api_failed ]]; then
      api_failed "$auto_api_failed"
      return
    fi
    auto_result "error: $auto_reason"
    return 1
  fi
  if [[ -n $auto_pending ]]; then
    aset PENDING "$auto_pending"
    aset PENDING_RUN "$auto_pending_run"
  else
    aunset PENDING
    aunset PENDING_RUN
  fi
  if [[ -z $auto_approved ]]; then
    wait_pause "$now"
    auto_result "no update: $auto_reason"
    return 0
  fi
  say "${auto_approved:0:12} is the newest commit that a person approved."
  # CHECKED is the one commit that passed its checks in an earlier check.
  if [[ $(aget CHECKED) == "$auto_approved" ]]; then
    passed=1
    say "${auto_approved:0:12} passed its checks in an earlier check. They are not read again."
  elif ! checks=$(api_get "commits/$auto_approved/check-runs?per_page=100") ||
    ! runs=$(api_get "actions/workflows/incus.yml/runs?head_sha=$auto_approved&per_page=100"); then
    api_failed "the checks of ${auto_approved:0:12}"
    return
  fi
  decide_commit "$deployed" "$auto_approved" "$checks" "$runs" "$passed"
  if [[ -z $auto_target ]]; then
    # A wait start belongs to one target. A later target starts a new wait,
    # but the cap from the first wait start stays (#1071).
    wait_pause "$now"
    auto_result "no update: $auto_reason"
    return 0
  fi
  # Only a passed result is kept. A pending or failed result can change, so
  # the next check reads it again.
  aset CHECKED "$auto_target"
  say "${auto_target:0:12} passed its checks."

  if rides_through "$deployed" "$auto_target"; then
    say "No wait: the update keeps host protocol version $auto_version."
    auto_after=applied
    auto_apply "$deployed" "$auto_target" defer "$now"
    return
  fi
  if ! running=$(running_turns) || ! is_number "$running"; then
    auto_result "error: cannot count the running turns"
    return 1
  fi
  ci_jobs_to_wait_for
  wait_read "$auto_target"
  decide_idle "$((running + ${auto_ci:-0}))" "$auto_since" "$now" "$auto_first"
  case $auto_idle in
  wait)
    wait_start "$auto_target" "$now"
    # The update restarts incusd in this window: drain the runners (#1071).
    if [[ -n $auto_ci ]]; then drain_runners "$now"; else drain_end; fi
    auto_after=waiting
    auto_result "waiting: $(idle_text "$running" '') The update to ${auto_target:0:12} starts when $(idle_none), at the latest at $(date -u -d "@$auto_deadline" '+%F %T UTC')."
    return 0
    ;;
  force) idle_forced "$running" ;;
  go) say "No turn runs${auto_ci:+ and no CI job runs}." ;;
  esac
  auto_after=applied
  auto_apply "$deployed" "$auto_target"
}

# Updates from $1 to $2, and rolls back if the update or the services fail.
# $3 = defer and $4 = now: the update did not wait for idle, so it defers a
# restart of incusd (see held_restart).
auto_apply() {
  local old=$1 new=$2 why='' dump kept moved made_dump=''
  wait_end
  dump=$backups/pre-update-${old:0:12}-${new:0:12}.dump
  say "Update from ${old:0:12} to ${new:0:12}."
  if ! held_restart "${3:-}" "${4:-}"; then return 1; fi
  if ! git -C "$src" checkout --quiet --detach "$new"; then
    auto_result "error: cannot check out ${new:0:12} in $src"
    return 1
  fi
  # A dump with this name is from an earlier try, and is older than the
  # database. A rollback must not restore it, so it gets another name. It
  # stays, because it can be the only clean dump if that try stopped in the
  # middle. install.sh keeps the 5 newest dumps, with this one. The check and
  # the rename are one call: if the call fails, the update does not start,
  # so install.sh cannot write its dump over the old one.
  kept=${dump%.dump}-$(date +%s).dump
  if ! moved=$(in_ctl sh -c 'if [ -e "$1" ]; then mv -- "$1" "$2" && echo moved; fi' sh "$dump" "$kept"); then
    auto_result "error: cannot check or rename the old dump $dump in hd-control"
    return 1
  fi
  if [[ $moved == moved ]]; then say "Kept the dump of an earlier try as $kept in hd-control."; fi
  aset UPDATING "from ${old:0:12} to ${new:0:12}, with the pre-update dump $dump in hd-control"
  if ! update_containers "$new" "$src/deploy"; then
    why="the install of ${new:0:12} failed"
  elif ! services_healthy; then
    why="the services do not answer after the restart"
  fi
  if [[ -n $why ]]; then
    # install.sh dumps before the checkout moves. If this run made no dump,
    # the new code did not touch the database.
    if in_ctl test -f "$dump"; then made_dump=$dump; fi
    auto_rollback "$old" "$new" "$why" "$made_dump"
    return 1
  fi
  # Only now, after the services check: the hosts follow this commit.
  publish_release
  # The next run uses the deploy/ files of the new commit.
  copy_deploy "$src/deploy" || say "Warning: cannot copy $src/deploy to $state_dir/deploy."
  aunset UPDATING
  # A failed rebuild does not roll back: the update worked, and husks keep
  # the old husk-base. It waits, and a later run tries it again (#769).
  if ! rebuild_or_wait "$old" "$new" && [[ -f $state_dir/auto-update.failed ]]; then
    return 1
  fi
  # A successful update clears an old failure, so the Admin page stops
  # showing it.
  rm -f "$state_dir/auto-update.failed"
  auto_result "updated from ${old:0:12} to ${new:0:12}"
}

# Installs the old commit $1 again, and restores the dump $4 if this run made
# it. Then turns auto-update off.
auto_rollback() {
  local old=$1 new=$2 why=$3 dump=$4 outcome
  say "The update failed: $why. Roll back to ${old:0:12}."
  git -C "$src" checkout --quiet --detach "$old" || say "Warning: cannot check out ${old:0:12} in $src."
  if rollback_containers "$old" "$dump"; then
    if [[ -n $dump ]]; then
      outcome="It restored the pre-update dump $dump and runs ${old:0:12} again."
    else
      outcome="This run made no pre-update dump, so it did not restore the database. It runs ${old:0:12} again."
    fi
  else
    outcome="The rollback to ${old:0:12} failed too. Look at journalctl -u hd-auto-update."
    if [[ -n $dump ]]; then outcome+=" The dump of the database before the update is $dump in hd-control."; fi
  fi
  auto_fail "The update from ${old:0:12} to ${new:0:12} failed: $why. $outcome"
}

# --- The run on a second machine (#674) ------------------------------------

# The text for a host agent that the control plane refuses for its protocol
# version. $1 is the commit of that host agent.
refused_text() {
  printf 'The control plane refuses the host agent of %s. This host takes no work until a person installs a working commit: sudo deploy/hd-setup update.' "${1:0:12}"
}

# One check of the timer on a second machine. It follows the commit that the
# control plane at $control_address publishes.
auto_run_host() {
  if ! update_lock; then
    say "Another update runs. This check stops."
    return 0
  fi
  local now
  now=$(date +%s)
  aset LAST_CHECK "$now"
  host_free_check
  auto_after='' rel_running=''
  auto_check_host "$now" || return
  auto_after_check "$now" host_running_turns
}

# The running turns of this host in the last answer of the control plane.
host_running_turns() { printf '%s\n' "$rel_running"; }

# The body of auto_run_host, with auto_after as in auto_check.
auto_check_host() {
  local now=$1 deployed answer target running updating refused='' wait=1 unit mode=''

  updating=$(aget UPDATING)
  if [[ -n $updating ]]; then
    auto_fail "An update stopped before it ended, for example because of a reboot: $updating. Look at journalctl -u hd-auto-update, and check the install in hd-host by hand."
    return 1
  fi
  if ! deployed=$(host_deployed_commit) || ! is_sha "$deployed"; then
    auto_result "error: cannot read the deployed commit in hd-host, or it is not a commit ID"
    return 1
  fi
  if ! auto_retry_rebuild "$deployed"; then
    if [[ -f $state_dir/auto-update.failed ]]; then return 1; fi
    auto_result "no update: the husk-base rebuild for ${deployed:0:12} failed again"
    return 0
  fi
  if [[ -n $(gate_problem) ]] || ! is_number "$approval_workflow_id"; then
    auto_result "error: the approval gate is not set. Run: sudo deploy/hd-setup auto-update on --approvers <IDs>"
    return 1
  fi
  if ! answer=$(host_release); then
    auto_result "error: cannot read /hosts/release from the control plane at $control_address"
    return 1
  fi
  if ! parse_release "$answer"; then
    auto_result "error: the answer of /hosts/release from the control plane at $control_address is not in the expected form"
    return 1
  fi
  aset SEEN_COMMIT "${rel_commit:-null}"
  aset SEEN_REGISTRATION "$rel_registration"
  target=$rel_commit running=$rel_running
  if [[ $rel_registration == refused-protocol ]]; then refused=1; fi
  if [[ -z $target ]]; then
    wait_pause "$now"
    auto_result "no update: the control plane publishes no release"
    return 0
  fi
  say "Deployed in hd-host: ${deployed:0:12}. The control plane runs ${target:0:12}."
  if [[ $target == "$deployed" ]]; then
    wait_end
    aunset PENDING
    aunset PENDING_RUN
    auto_result "no update: up to date at ${target:0:12}, the commit of the control plane"
    return 0
  fi
  if ! git -C "$src" fetch --quiet origin "$branch"; then
    auto_result "error: cannot fetch $branch into $src"
    return 1
  fi
  if ! commit_on_branch "$target"; then
    wait_pause "$now"
    auto_result "no update: ${target:0:12} is not on origin/$branch"
    return 0
  fi
  if ! commit_is_newer "$deployed" "$target"; then
    wait_pause "$now"
    auto_result "no update: ${target:0:12} is not newer than the deployed commit ${deployed:0:12}"
    return 0
  fi
  if ! find_approved "$deployed"; then
    if [[ -n $auto_api_failed ]]; then
      api_failed "$auto_api_failed"
      return
    fi
    auto_result "error: $auto_reason"
    return 1
  fi
  if [[ -n $auto_pending ]]; then
    aset PENDING "$auto_pending"
    aset PENDING_RUN "$auto_pending_run"
  else
    aunset PENDING
    aunset PENDING_RUN
  fi
  # An approval of a commit also approves the commits before it.
  if [[ -z $auto_approved ]] || ! commit_is_newer "$target" "$auto_approved"; then
    wait_pause "$now"
    local why="no update: ${target:0:12} has no approval in $approval_env"
    if [[ -n $auto_pending ]]; then
      why+=". ${auto_pending:0:12} waits for approval: https://github.com/$gh_repo/actions/runs/$auto_pending_run"
    fi
    auto_result "$why"
    return 0
  fi
  say "${target:0:12} has an approval in $approval_env."

  if [[ -n $refused ]]; then
    if unit=$(held_incus); then
      # The restart of incusd cuts the CI jobs on the runners of this host,
      # so the update waits for idle as an update that does not ride
      # through (#910).
      say "$(refused_text "$deployed") needrestart says that $unit uses an old library, so the update restarts incusd. It waits for idle."
    else
      # The control plane gives this host no work, so no turn waits for it.
      say "$(refused_text "$deployed") The update does not wait for idle."
      wait=''
    fi
  elif rides_through "$deployed" "$target"; then
    say "No wait: the update keeps host protocol version $auto_version."
    wait='' mode=defer
  fi
  if [[ -n $wait ]]; then
    # A wait start belongs to one target. A new target starts a new wait,
    # but the cap from the first wait start stays (#1071).
    ci_jobs_to_wait_for
    wait_read "$target"
    decide_idle "$((running + ${auto_ci:-0}))" "$auto_since" "$now" "$auto_first"
    case $auto_idle in
    wait)
      wait_start "$target" "$now"
      # The update restarts incusd in this window: drain the runners.
      if [[ -n $auto_ci ]]; then drain_runners "$now"; else drain_end; fi
      auto_after=waiting
      auto_result "waiting: $(idle_text "$running" ' on this host') The update to ${target:0:12} starts when $(idle_none), at the latest at $(date -u -d "@$auto_deadline" '+%F %T UTC')."
      return 0
      ;;
    force) idle_forced "$running" ;;
    go) say "No turn runs on this host${auto_ci:+ and no CI job runs}." ;;
    esac
  fi
  auto_after=applied
  auto_apply_host "$deployed" "$target" "$refused" "$mode" "$now"
}

# Updates hd-host from $1 to $2, and rolls back if the install or the health
# check fails. $3 is not empty if the control plane refused the host agent of
# $1 before the update. $4 = defer and $5 = now: the update did not wait for
# idle, so it defers a restart of incusd (see held_restart).
auto_apply_host() {
  local old=$1 new=$2 refused=$3 why=''
  wait_end
  say "Update hd-host from ${old:0:12} to ${new:0:12}."
  if ! held_restart "${4:-}" "${5:-}"; then return 1; fi
  if ! git -C "$src" checkout --quiet --detach "$new"; then
    auto_result "error: cannot check out ${new:0:12} in $src"
    return 1
  fi
  aset UPDATING "hd-host from ${old:0:12} to ${new:0:12}"
  if ! update_containers "$new" "$src/deploy" hd-host; then
    why="the install of ${new:0:12} failed"
  elif ! host_healthy; then
    why="the host agent did not run, or the control plane did not accept its connection, after the restart"
  fi
  if [[ -n $why ]]; then
    auto_rollback_host "$old" "$new" "$why" "$refused"
    return 1
  fi
  copy_deploy "$src/deploy" || say "Warning: cannot copy $src/deploy to $state_dir/deploy."
  aunset UPDATING
  if ! rebuild_or_wait "$old" "$new" && [[ -f $state_dir/auto-update.failed ]]; then
    return 1
  fi
  rm -f "$state_dir/auto-update.failed"
  auto_result "updated from ${old:0:12} to ${new:0:12}"
}

# Installs the old commit $1 in hd-host again. Then turns auto-update off.
auto_rollback_host() {
  local old=$1 new=$2 why=$3 refused=$4 outcome answer
  say "The update failed: $why. Roll back hd-host to ${old:0:12}."
  git -C "$src" checkout --quiet --detach "$old" || say "Warning: cannot check out ${old:0:12} in $src."
  if rollback_host "$old"; then
    outcome="It runs ${old:0:12} again."
  else
    outcome="The rollback to ${old:0:12} failed too. Look at journalctl -u hd-auto-update."
  fi
  if [[ -z $refused ]] && answer=$(host_release) && parse_release "$answer" &&
    [[ $rel_registration == refused-protocol ]]; then
    refused=1
  fi
  if [[ -n $refused ]]; then outcome+=" $(refused_text "$old")"; fi
  auto_fail "The update of hd-host from ${old:0:12} to ${new:0:12} failed: $why. $outcome"
}

# Writes the reason to the file that `hd-setup status` shows, and turns
# auto-update off, so a broken commit does not try again in a loop.
auto_fail() {
  printf '%s %s\n' "$(date -u '+%F %T UTC')" "$*" >"$state_dir/auto-update.failed"
  aunset UPDATING
  auto_update_off keep
  auto_result "failed: $* Auto-update is off."
}

# --- On and off ------------------------------------------------------------

auto_update_on() {
  local role answer
  role=$(setting ROLE)
  [[ $role == control || $role == host ]] || die "nothing is installed. Run install or add-host first."
  [[ -n $gh_repo ]] || die "auto-update reads GitHub, but the repo is $repo_url."
  if [[ $role == host ]]; then
    # A second machine follows the control plane, so it needs a way to it.
    [[ -n $control_address ]] ||
      die "this machine has no CONTROL_ADDRESS in its install state. Run add-host again with --control-address."
    exists --project hd info hd-host || die "hd-host does not exist. Run add-host again."
    in_host test -s "$host_token_file" || die "hd-host has no host token in $host_token_file. Run add-host again."
  fi
  gate_check
  if [[ $role == host ]]; then
    # One call before any change, so on does nothing if the control plane is
    # older than the route.
    if ! answer=$(host_release) || ! parse_release "$answer"; then
      die "the control plane at $control_address does not serve /hosts/release, or its answer is not in the expected form. Update the control plane first."
    fi
  fi
  save_setting APPROVAL_ENV "$approval_env"
  save_setting APPROVERS "$approvers"
  save_setting APPROVAL_WORKFLOW "$approval_workflow"
  # Stored once. If the file is deleted or made again, its new ID does not
  # match, and the timer deploys nothing until `auto-update on` runs again.
  save_setting APPROVAL_WORKFLOW_ID "$approval_workflow_id"
  # Approvals found with other gate settings do not count.
  aunset APPROVED
  aunset REVIEWED
  aunset PENDING
  aunset PENDING_RUN
  # A failed deploy turns auto-update off. After on, read the checks again.
  aunset CHECKED
  if [[ ! -d $src/.git ]]; then
    git clone --quiet "$repo_url" "$src"
    change "checkout of $repo_url in $src"
  fi
  git -C "$src" remote set-url origin "$repo_url"
  git -C "$src" fetch --quiet origin "$branch"
  # The timer runs this copy, so a change to the clone that you run
  # hd-setup from does not change it.
  copy_deploy "$deploy"
  if ! cmp -s "$deploy/hd-auto-update.service" /etc/systemd/system/hd-auto-update.service; then
    install -m 0644 "$deploy/hd-auto-update.service" /etc/systemd/system/hd-auto-update.service
    systemctl daemon-reload
    change "unit hd-auto-update.service"
  fi
  made "unit hd-auto-update.service"
  put_unit hd-auto-update.timer "$deploy/hd-auto-update.timer"
  # Only an on that worked clears the failure, so the Admin page keeps
  # showing it until then.
  if [[ -f $state_dir/auto-update.failed ]]; then
    rm -f "$state_dir/auto-update.failed"
    change "cleared the failed update"
  fi
  if [[ $role == host ]]; then
    say "Auto-update is on. It follows the control plane at $control_address, and installs its commit in hd-host only after a person with the GitHub user ID $approvers approves it in the environment $approval_env."
  else
    say "Auto-update is on. It follows $branch of $gh_repo, and deploys a commit only after a person with the GitHub user ID $approvers approves it in the environment $approval_env."
  fi
}

# True while hd-auto-update.service runs a check. A oneshot service is
# "activating" until its ExecStart ends.
auto_service_active() {
  local active
  active=$(systemctl show -P ActiveState hd-auto-update.service 2>/dev/null) || true
  [[ -n $active && $active != inactive && $active != failed ]]
}

# Turns auto-update off. $1 is "keep" when auto_fail calls it from inside
# the check, which cannot wait for itself.
#
# It stops the timer first, so no new check starts, and it never stops a
# check that runs. If the service file goes away while a check runs, systemd
# forgets that the service is oneshot: the check goes on, but its last
# journal line is "Started" and not "Finished". So it waits until the check
# ends, for $auto_off_wait seconds at most. With "keep", or if the check
# still runs at the limit, the service file stays. Without the timer,
# nothing starts it, and the next off, on, or uninstall takes care of it.
# Returns 1 if the check still runs at the limit.
auto_update_off() {
  local mode=${1:-} unit stuck='' end=$((SECONDS + auto_off_wait))
  for unit in "${auto_units[@]}"; do
    if [[ -f $auto_unit_dir/$unit ]]; then
      if [[ $unit == *.timer ]]; then
        systemctl disable --now --quiet "$unit"
      elif auto_service_active; then
        if [[ $mode != keep ]]; then
          say "An auto-update check runs now. Wait until it ends, for $auto_off_wait seconds at most."
          while auto_service_active && ((SECONDS < end)); do sleep 5; done
        fi
        if auto_service_active; then
          [[ $mode == keep ]] || stuck=1
          continue
        fi
      fi
      rm -f "$auto_unit_dir/$unit"
      change "removed $unit"
    fi
    unmade "unit $unit"
  done
  systemctl daemon-reload
  if [[ -z $stuck ]]; then drain_end; fi
  if [[ -n $stuck ]]; then
    say "The timer is off, but the check still runs after $auto_off_wait seconds, so hd-auto-update.service stays. Look at journalctl -u hd-auto-update. When the check ends, run again: sudo deploy/hd-setup auto-update off"
    return 1
  fi
  say "Auto-update is off."
}

# --- The status for the Admin page ------------------------------------------

# Prints the state of auto-update as JSON: on or off, the last check and its
# result, and the failure with its time and reason, or null.
auto_status_json() {
  local on=false last at='' reason='' failed=''
  if [[ -f $auto_unit_dir/hd-auto-update.timer ]]; then on=true; fi
  last=$(aget_number LAST_CHECK)
  if [[ -n $last ]]; then last=$(date -u -d "@$last" '+%FT%TZ'); fi
  if [[ -f $state_dir/auto-update.failed ]]; then
    failed=1
    reason=$(<"$state_dir/auto-update.failed")
    # auto_fail writes "<date> <time> UTC <reason>".
    if [[ $reason =~ ^([0-9]{4}-[0-9]{2}-[0-9]{2})\ ([0-9]{2}:[0-9]{2}:[0-9]{2})\ UTC\ (.*)$ ]]; then
      at="${BASH_REMATCH[1]}T${BASH_REMATCH[2]}Z" reason=${BASH_REMATCH[3]}
    fi
  fi
  jq -n --argjson on "$on" --arg last "$last" --arg result "$(aget LAST_RESULT)" \
    --arg failed "$failed" --arg at "$at" --arg reason "$reason" '
    def orNull: if . == "" then null else . end;
    { on: $on, lastCheck: ($last | orNull), lastResult: ($result | orNull),
      failed: (if $failed == "" then null else { at: ($at | orNull), reason: $reason } end) }'
}

push_status() {
  incus file push --project hd --uid 0 --gid 0 --mode 0644 "$1" "hd-control$auto_status_file" >/dev/null
}

# Pushes the status into hd-control, for the Admin page. Callers run it after
# the whole run, so after a rollback and its database restore. A failed push
# does not fail the command: the Admin page then shows the older status.
auto_publish() {
  if auto_status_json >"$state_dir/auto-update.json" && push_status "$state_dir/auto-update.json"; then
    return 0
  fi
  say "Warning: cannot write the auto-update status to $auto_status_file in hd-control."
}

# --- The report of a second machine (#704) ---------------------------------

# Prints the body of PUT /hosts/auto-update: the status of auto_status_json,
# plus deployedCommit, the commit in hd-host or null. A text longer than
# $host_report_text_max UTF-16 code units, as JavaScript counts them, is cut
# and ends with "…", so the server does not refuse the report.
host_report_json() {
  local deployed
  deployed=$(host_deployed_commit 2>/dev/null) || deployed=''
  is_sha "$deployed" || deployed=''
  auto_status_json | jq -c --arg commit "$deployed" --argjson max "$host_report_text_max" '
    def width: if . > 65535 then 2 else 1 end;
    def units: explode | map(width) | add // 0;
    def cap:
      if units <= $max then .
      else (explode | reduce .[] as $c ({ n: 0, out: [], full: false };
          if .full or .n + ($c | width) > $max - 1 then .full = true
          else .n += ($c | width) | .out += [$c] end)
        | .out | implode) + "…"
      end;
    .lastResult |= (if . == null then null else cap end)
    | .failed |= (if . == null then null else .reason |= cap end)
    | .deployedCommit = (if $commit == "" then null else $commit end)'
}

# PUT /hosts/auto-update from hd-host, with the body $1, and the host token
# on curl's stdin (host_curl). The body has no secret.
host_report() {
  host_curl "$host_report_url" -X PUT -H "Content-Type: application/json" \
    --data-binary "$1" -o /dev/null
}

# Sends the status of this second machine to the control plane, for the
# Admin page (#691, option A). Callers run it after each check, and after
# on, off, and update. A failed send does not fail the command: it writes a
# warning to the journal, and the Admin page then shows the older report.
auto_report() {
  local body
  if body=$(host_report_json) && host_report "$body"; then
    return 0
  fi
  say "Warning: cannot send the auto-update status to the control plane at ${control_address:-its address}."
}

# The EXIT trap of `auto-update on` on the control plane. If on failed, it
# writes the reason to the failure file, so the Admin page shows it (#354).
# An older failure stays, because it tells more. Then it pushes the status.
auto_on_exit() {
  local code=$?
  if ((code != 0)) && [[ ! -f $state_dir/auto-update.failed ]]; then
    printf '%s %s\n' "$(date -u '+%F %T UTC')" \
      "\`auto-update on\` failed: ${die_message:-it stopped with status $code. Look at its output.}" \
      >"$state_dir/auto-update.failed"
  fi
  auto_publish
}

# $1 is the role of this machine: control or host.
auto_status() {
  local role=${1:-control}
  step "Auto-update"
  if [[ ! -f $auto_unit_dir/hd-auto-update.timer ]]; then
    say "off"
  elif [[ $role == host ]]; then
    say "on: follows the control plane at ${control_address:-an address that is not set}"
  else
    say "on: follows $branch of ${gh_repo:-$repo_url}"
  fi
  if [[ $role == host ]]; then
    if exists --project hd info hd-host; then say "deployed commit in hd-host: $(host_deployed_commit)"; fi
    local seen
    seen=$(aget SEEN_COMMIT)
    if [[ -n $seen ]]; then
      say "last answer of the control plane: commit $seen, registration $(aget SEEN_REGISTRATION)"
    fi
  elif exists --project hd info hd-control; then
    say "deployed commit: $(deployed_commit)"
  fi
  say "approval gate: environment ${approval_env:-not set}, approver IDs ${approvers:-not set}, workflow $approval_workflow (ID ${approval_workflow_id:-not set})"
  local last since updating sha id
  sha=$(aget APPROVED)
  if is_sha "$sha"; then say "newest approved commit: $sha"; fi
  sha=$(aget PENDING)
  id=$(aget_number PENDING_RUN)
  if is_sha "$sha" && [[ -n $id ]]; then
    say "waits for approval: $sha. Approve it at https://github.com/${gh_repo}/actions/runs/$id"
  fi
  last=$(aget_number LAST_CHECK)
  if [[ -n $last ]]; then say "last check: $(date -u -d "@$last" '+%F %T UTC')"; fi
  last=$(aget LAST_RESULT)
  say "last result: ${last:-no check yet}"
  updating=$(aget UPDATING)
  if [[ -n $updating ]]; then say "an update runs now, or stopped in the middle: $updating"; fi
  local note at
  note=$(rebuild_note)
  if [[ -n $note ]] && rebuild_done; then
    say "husk-base was built from $(aget REBUILD_PENDING), for example by hand. The next check, in at most 5 minutes, clears the pending rebuild."
  elif [[ -n $note ]]; then
    at=$(aget_number REBUILD_AT)
    say "$note, for the commit $(aget REBUILD_PENDING)${at:+. The next try is after $(date -u -d "@$((at + auto_rebuild_interval))" '+%F %T UTC')}. The last lines of the build are in $state_dir/$auto_build_log."
  fi
  since=$(aget_number WAIT_SINCE)
  if [[ -n $since ]]; then
    wait_deadline "$since" "$(aget_number WAIT_FIRST)"
    say "waiting for idle since $(date -u -d "@$since" '+%F %T UTC'); updates at the latest at $(date -u -d "@$auto_deadline" '+%F %T UTC')"
  fi
  since=$(aget_number RESTART_DUE)
  if [[ -n $since ]]; then
    say "restart of incusd for a new library due since $(date -u -d "@$since" '+%F %T UTC'); it waits for a check with no turn and no CI job, and drains the CI runners from $(date -u -d "@$((since + auto_restart_defer))" '+%F %T UTC')"
  fi
  since=$(aget_number DRAIN_SINCE)
  if [[ -n $since && -e $ci_drain_file ]]; then
    say "drain of the CI runners since $(date -u -d "@$since" '+%F %T UTC'): the runner slot loops make no new container while $ci_drain_file exists"
  fi
  if [[ -f $state_dir/auto-update.failed ]]; then
    say "FAILED: $(cat "$state_dir/auto-update.failed")"
    say "Fix the cause, then turn it on again: sudo deploy/hd-setup auto-update on"
  fi
}
