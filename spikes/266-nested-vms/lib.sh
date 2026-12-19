# shellcheck shell=bash
# Shared settings for the #266 spike scripts. Source it.
# The scripts run from an orb on the chocolate-incus provider, against the
# restricted host remote and its orb-vms project (see the root AGENTS.md).
set -euo pipefail

export INCUS_CONF=${INCUS_CONF:-/opt/incus-client/config}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$here/../.." && pwd)

# The outer VM has the default husk size: 2 CPU, 4 GiB, 20 GiB disk.
outer=${OUTER:-hd266-outer}

# Runs a command in the outer VM as root.
in_outer() { incus exec "$outer" -- "$@"; }

# Waits until the incus agent in VM $1 runs commands.
wait_agent() {
  local i
  for i in $(seq 1200); do
    incus exec "$1" -- true 2>/dev/null && return 0
    sleep 0.1
  done
  echo "The agent in $1 did not start." >&2
  return 1
}
