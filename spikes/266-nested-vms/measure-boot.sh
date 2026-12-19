#!/usr/bin/env bash
# Boots a 1 GiB VM <count> times with boot-loop.sh, nested in the outer VM or
# direct in orb-vms (the control), and prints the table.
# In nested mode it also prints the outer VM's memory: from the outer VM's
# own `free -m` before the loop, and the most memory.usage that the host's
# Incus reported for the outer VM while the loop ran (sampled each 2 s).
# Usage: spikes/266-nested-vms/measure-boot.sh nested|direct [count]
source "$(dirname "$0")/lib.sh"
mode=$1
count=${2:-3}

case "$mode" in
direct)
  "$here/boot-loop.sh" hd266-direct "$count"
  ;;
nested)
  incus file push "$here/boot-loop.sh" "$outer/root/boot-loop.sh" --mode 0755
  echo "outer free -m before:"
  in_outer free -m
  samples=$(mktemp)
  (
    while :; do
      incus query "/1.0/instances/$outer/state?project=$(incus project get-current)" | jq -r '.memory.usage' >>"$samples" || true
      sleep 2
    done
  ) &
  sampler=$!
  in_outer /root/boot-loop.sh hd266-l2 "$count"
  kill "$sampler"
  sort -n "$samples" | awk 'END { printf "outer memory.usage seen by the host: max %d MiB over %d samples\n", $1 / 1048576, NR }'
  rm -f "$samples"
  ;;
*)
  echo "Usage: $0 nested|direct [count]" >&2
  exit 2
  ;;
esac
