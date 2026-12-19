#!/usr/bin/env bash
# Installs the SDLC factory into a Git repo and its GitHub settings.
#
# Usage: install.sh <target repo dir> --config <factory.json> [--apply] [--force]
#                   [--only files,labels,github]
#
# Without --apply, it changes nothing and prints what it would do.
# Steps:
#   files   Copies the skills, WORKFLOW.md, the templates, and the workflows
#           into the target, writes .agents/factory.json, and adds the
#           factory lines to AGENTS.md and CONTRIBUTING.md. It keeps a target
#           file that differs from the kit, unless you give --force.
#   labels  Makes or updates the labels with `gh label create --force`.
#   github  Sets the merge settings, the default branch ruleset (required
#           checks, review/agent, squash only, merge queue), and the deploy
#           environment with its required reviewers.
# Needs: bash, jq, and gh signed in as a repo admin (labels and github only).
set -euo pipefail

kit="$(cd "$(dirname "$0")" && pwd)"
target="" config="" apply=0 force=0 only="files,labels,github"

while (($#)); do
  case "$1" in
    --config) config="$2"; shift 2 ;;
    --apply) apply=1; shift ;;
    --force) force=1; shift ;;
    --only) only="$2"; shift 2 ;;
    -h | --help) sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "Unknown option: $1" >&2; exit 2 ;;
    *) target="$1"; shift ;;
  esac
done

if [[ -z "$target" || -z "$config" ]]; then
  echo "usage: install.sh <target repo dir> --config <factory.json> [--apply] [--force] [--only files,labels,github]" >&2
  exit 2
fi
[[ -d "$target" ]] || { echo "Target $target is not a directory." >&2; exit 2; }
target="$(cd "$target" && pwd)"
jq empty "$config" || { echo "Config $config is not valid JSON." >&2; exit 2; }

cfg() { jq -r "$1" "$config"; }

missing=""
for key in repo defaultBranch decider.name checkCommand requiredChecks statusTokenSecret tracks limits.slots; do
  if [[ "$(jq --arg k "$key" 'getpath($k | split("."))' "$config")" == "null" ]]; then missing+=" $key"; fi
done
[[ -z "$missing" ]] || { echo "Config $config has no value for:$missing" >&2; exit 2; }
[[ "$(cfg .repo)" != "OWNER/NAME" ]] || { echo "Set repo in $config." >&2; exit 2; }

repo="$(cfg .repo)"
branch="$(cfg .defaultBranch)"
queue="$(cfg '.mergeQueue.enabled // false')"
deploy="$(cfg '.deploy.enabled // false')"

mode="Dry run: nothing changes. Give --apply to make these changes."
((apply)) && mode="Applying changes."
echo "$mode"
echo "Target: $target  Repo: $repo  Default branch: $branch"

step_on() { [[ ",$only," == *",$1,"* ]]; }

# Runs a command, or prints it in a dry run.
run() {
  if ((apply)); then "$@"; else printf '  would run:'; printf ' %q' "$@"; echo; fi
}

# Fills the placeholders of one payload file.
render() {
  local runs_on
  runs_on="$(jq -c '.deploy.runsOn // ["ubuntu-latest"]' "$config")"
  sed -e "s#__DEFAULT_BRANCH__#${branch}#g" \
    -e "s#__DEPLOY_ENV__#$(cfg '.deploy.environment // ""')#g" \
    -e "s#__DEPLOY_RUNS_ON__#${runs_on//,/, }#g" "$1"
}

# Writes content from stdin to a target path, and keeps a different file unless --force.
# The file gets mode 755 if the kit file is executable, else 644.
place() {
  local rel="$1" dest="$target/$1" src="${2:-}" tmp perm=644
  if [[ -n "$src" && -x "$src" ]]; then perm=755; fi
  tmp="$(mktemp)"
  cat >"$tmp"
  if [[ -f "$dest" ]] && cmp -s "$tmp" "$dest"; then
    echo "  same:    $rel"
  elif [[ -f "$dest" && $force -eq 0 ]]; then
    echo "  KEPT:    $rel differs from the kit. Compare them, or give --force to replace it."
  else
    if [[ -f "$dest" ]]; then echo "  replace: $rel"; else echo "  add:     $rel"; fi
    if ((apply)); then mkdir -p "$(dirname "$dest")" && cp "$tmp" "$dest" && chmod "$perm" "$dest"; fi
  fi
  rm -f "$tmp"
}

# Adds a block to the end of a file if the file does not contain the marker.
append_once() {
  local rel="$1" marker="$2" block="$3" dest="$target/$1"
  if [[ -f "$dest" ]] && grep -Fq -- "$marker" "$dest"; then
    echo "  same:    $rel already has the factory lines"
    return
  fi
  if [[ -f "$dest" ]]; then echo "  append:  $rel gets the factory lines"; else echo "  add:     $rel"; fi
  if ((apply)); then
    [[ -s "$dest" ]] && printf '\n' >>"$dest"
    printf '%s\n' "$block" >>"$dest"
  fi
}

if step_on files; then
  echo "== Files"
  (cd "$kit/payload" && find .agents .github -type f | sort) | while read -r rel; do
    rel="${rel#./}"
    case "$rel" in
      .github/workflows/review-gate.yml) [[ "$queue" == true ]] || continue ;;
      .github/workflows/deploy-approval.yml)
        [[ "$deploy" == true ]] || continue
        render "$kit/payload/$rel" | place "$(cfg .deploy.workflow)"
        continue
        ;;
    esac
    render "$kit/payload/$rel" | place "$rel" "$kit/payload/$rel"
  done
  place .agents/factory.json <"$config"
  append_once AGENTS.md "@.agents/factory/WORKFLOW.md" "## Agent workflow

This repo uses the SDLC factory. Read @.agents/factory/WORKFLOW.md for the roles and rules, and @.agents/factory.json for the project facts."
  if [[ -f "$target/CONTRIBUTING.md" ]]; then
    append_once CONTRIBUTING.md "## Agent workflow" "$(cat "$kit/payload/CONTRIBUTING.factory.md")"
  else
    append_once CONTRIBUTING.md "## Agent workflow" "# Contributing

$(cat "$kit/payload/CONTRIBUTING.factory.md")"
  fi
fi

if step_on labels; then
  echo "== Labels on $repo"
  jq -r --arg research "$(cfg '.researchLabel // ""')" '
    [ {name: "needs-spec", color: "e99695", description: "Spec is incomplete; not ready to build"},
      {name: "optimization", color: "0E8A16", description: "CI or orb speed, flaky tests, agent instructions and skills, code cleanup, stability"} ]
    + (if $research == "" then [] else [{name: $research, color: "d4c5f9", description: "Answers a question instead of shipping product code"}] end)
    + [ .tracks[] | {name: .label, color: (.color // "1d76db"), description: .description} ]
    + (.extraLabels // [])
    | .[] | [.name, .color, .description] | @tsv
  ' "$config" | while IFS=$'\t' read -r name color description; do
    run gh label create "$name" -R "$repo" --color "$color" --description "$description" --force
  done
fi

if step_on github; then
  echo "== GitHub settings on $repo"
  run gh api -X PATCH "repos/$repo" -F allow_squash_merge=true -F allow_auto_merge=true -F delete_branch_on_merge=true --silent

  ruleset_name="$(cfg '.mergeQueue.rulesetName // "protect-default-branch"')"
  ruleset="$(jq --arg name "$ruleset_name" --argjson queue "$queue" '{
    name: $name,
    target: "branch",
    enforcement: "active",
    conditions: {ref_name: {include: ["~DEFAULT_BRANCH"], exclude: []}},
    bypass_actors: [],
    rules: ([
      {type: "non_fast_forward"},
      {type: "pull_request", parameters: {
        required_approving_review_count: 0,
        dismiss_stale_reviews_on_push: true,
        required_reviewers: [],
        require_code_owner_review: false,
        require_last_push_approval: false,
        required_review_thread_resolution: false,
        allowed_merge_methods: ["squash"]}},
      {type: "required_status_checks", parameters: {
        strict_required_status_checks_policy: false,
        do_not_enforce_on_create: false,
        required_status_checks: (
          [.requiredChecks[] | {context: ., integration_id: 15368}]
          + [{context: "review/agent"}])}}
    ] + (if $queue then [{type: "merge_queue", parameters: {
        merge_method: "SQUASH",
        max_entries_to_build: 1,
        min_entries_to_merge: 1,
        max_entries_to_merge: 5,
        min_entries_to_merge_wait_minutes: 1,
        grouping_strategy: "ALLGREEN",
        check_response_timeout_minutes: 60}}] else [] end))
  }' "$config")"
  # gh prints the error body on stdout when a call fails, so keep the output only on success.
  existing="$(gh api "repos/$repo/rulesets" --jq ".[] | select(.name == \"$ruleset_name\") | .id" 2>/dev/null)" || existing=""
  rules_file="$(mktemp)"
  printf '%s\n' "$ruleset" >"$rules_file"
  echo "  ruleset $ruleset_name:"
  jq -r '.rules[] | "    " + .type + ([.parameters.required_status_checks[]?.context] | if length > 0 then ": " + join(", ") else "" end)' "$rules_file"
  if [[ -n "$existing" ]]; then
    run gh api -X PUT "repos/$repo/rulesets/$existing" --input "$rules_file" --silent
  else
    run gh api -X POST "repos/$repo/rulesets" --input "$rules_file" --silent
  fi
  ((apply)) && rm -f "$rules_file"

  if [[ "$deploy" == true ]]; then
    env_name="$(cfg .deploy.environment)"
    reviewers="[]"
    for login in $(cfg '.deploy.reviewers[]'); do
      id="$(gh api "users/$login" --jq .id 2>/dev/null)" || { echo "GitHub has no user $login (deploy.reviewers)." >&2; exit 2; }
      reviewers="$(jq -c --argjson id "$id" '. + [{type: "User", id: $id}]' <<<"$reviewers")"
    done
    env_file="$(mktemp)"
    jq -n --argjson reviewers "$reviewers" '{
      reviewers: $reviewers,
      prevent_self_review: false,
      deployment_branch_policy: {protected_branches: false, custom_branch_policies: true}
    }' >"$env_file"
    echo "  environment $env_name: required reviewers $(cfg '.deploy.reviewers | join(", ")'), deploys only from $branch"
    run gh api -X PUT "repos/$repo/environments/$env_name" --input "$env_file" --silent
    ((apply)) && rm -f "$env_file"
    has_policy="$(gh api "repos/$repo/environments/$env_name/deployment-branch-policies" \
      --jq ".branch_policies[] | select(.name == \"$branch\") | .id" 2>/dev/null)" || has_policy=""
    if [[ -z "$has_policy" ]]; then
      run gh api -X POST "repos/$repo/environments/$env_name/deployment-branch-policies" -f "name=$branch" -f type=branch --silent
    else
      echo "  same:    branch policy $branch on $env_name"
    fi
  fi
fi

cat <<EOF
== Steps for a person
- Make a fine-grained GitHub token for $repo with only "Commit statuses: write".
  Store it as the Amp secret $(cfg .statusTokenSecret). Amp's own GitHub token gets a 403 from the statuses API.
- Make sure a CI workflow runs "$(cfg .checkCommand)" on pull_request, merge_group, and push to $branch,
  with the job names $(cfg '.requiredChecks | join(", ")'). The kit does not write it.
- Commit the new files on a branch and merge them through a pull request.
EOF
