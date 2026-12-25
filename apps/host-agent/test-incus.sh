#!/usr/bin/env bash
# Runs the real Incus tests in src/incus.test.ts (`bun run test:incus`).
#
# Without HD_INCUS_PROJECT_B, it runs every test in HD_INCUS_PROJECT, one
# after another. This is the local run for a developer with one project.
#
# With HD_INCUS_PROJECT_B, it runs group a in HD_INCUS_PROJECT and group b in
# HD_INCUS_PROJECT_B at the same time (#433). Each project must have the
# stopped base VM HD_INCUS_TEMPLATE. Each output line starts with its group
# and project. It waits for both groups, and fails if one of them fails.
#
# HD_INCUS_KIND (vm or container, default vm) is the kind of the base and of
# every husk that the tests make (#56).
set -euo pipefail
cd "$(dirname "$0")"
export HD_INCUS_TEST=1

if [ -z "${HD_INCUS_PROJECT_B:-}" ]; then
  exec bun test src/incus.test.ts
fi
if [ -z "${HD_INCUS_PROJECT:-}" ] || [ "$HD_INCUS_PROJECT" = "$HD_INCUS_PROJECT_B" ]; then
  echo "Set HD_INCUS_PROJECT and HD_INCUS_PROJECT_B to two different Incus projects." >&2
  exit 2
fi

run() {
  echo "Group $1 runs in Incus project $2"
  HD_INCUS_GROUP=$1 HD_INCUS_PROJECT=$2 bun test src/incus.test.ts 2>&1 |
    sed -u "s/^/[$1 $2] /"
}
run a "$HD_INCUS_PROJECT" &
a=$!
run b "$HD_INCUS_PROJECT_B" &
b=$!
status_a=0
wait "$a" || status_a=$?
status_b=0
wait "$b" || status_b=$?
echo "Group a ($HD_INCUS_PROJECT) exited $status_a; group b ($HD_INCUS_PROJECT_B) exited $status_b"
[ "$status_a" -eq 0 ] && [ "$status_b" -eq 0 ]
