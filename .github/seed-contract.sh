#!/usr/bin/env bash
# Runs the seed contract test of the agent runner with the pinned Claude Code
# (#1144). The job `seed-contract` in workflows/ci.yml runs this script from
# the repo root. The pin has one place: the
# `npm install -g @anthropic-ai/claude-code@<version>` line of
# husk/build-base.sh. The script fails if it finds no pin, if the installed
# version is not the pin, or if the test fails or is skipped.
# seed-contract.test.ts tests this script.
set -euo pipefail

TEST_FILE=packages/agent-runner/src/claude-code-seed-contract.test.ts

pins=$(sed -n 's/^[[:space:]]*npm install -g @anthropic-ai\/claude-code@\([0-9][0-9A-Za-z.+-]*\)[[:space:]]*$/\1/p' husk/build-base.sh)
if [ -z "$pins" ]; then
  echo "::error::no 'npm install -g @anthropic-ai/claude-code@<version>' line in husk/build-base.sh"
  exit 1
fi
if [ "$(printf '%s\n' "$pins" | wc -l)" -ne 1 ]; then
  echo "::error::more than one Claude Code pin in husk/build-base.sh: $(printf '%s ' "$pins")"
  exit 1
fi
version=$pins
echo "Claude Code pin from husk/build-base.sh: $version"

prefix="${RUNNER_TEMP:-$(mktemp -d)}/claude-code"
npm install -g --prefix "$prefix" "@anthropic-ai/claude-code@$version"
claude="$prefix/bin/claude"

installed=$("$claude" --version)
echo "claude --version: $installed"
case "$installed" in
"$version "*) ;;
*)
  echo "::error::claude --version is '$installed', not the pin $version"
  exit 1
  ;;
esac

log=$(mktemp)
status=0
HD_CLAUDE_PATH="$claude" bun test "$TEST_FILE" 2>&1 | tee "$log" || status=$?
if [ "$status" -ne 0 ]; then
  echo "::error::the seed contract test failed (exit $status)"
  exit "$status"
fi
# The test prints `skipped:` when it does not find the pin, and bun prints
# `<n> skip` in its summary. Either one fails the job.
if grep -q '^skipped:' "$log" || grep -Eq '^[[:space:]]*[1-9][0-9]* skip' "$log"; then
  echo "::error::the seed contract test was skipped"
  exit 1
fi
if ! grep -Eq '^[[:space:]]*[1-9][0-9]* pass' "$log"; then
  echo "::error::the seed contract test output shows no passed test"
  exit 1
fi
echo "The seed contract test ran and passed with Claude Code $version."
