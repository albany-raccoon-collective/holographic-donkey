#!/usr/bin/env bash
# Boots a 1 CPU, 1 GiB Ubuntu 24.04 VM $2 times in the Incus that `incus`
# reaches here, and prints one tab-separated line for each boot. Then it
# deletes the VM. measure-boot.sh runs it in the outer VM (nested) and in
# the orb (direct, the control).
#
# Columns: run, seconds to `incus launch` return, to the incus agent, to
# `systemctl is-system-running --wait`, guest MiB used and available after
# 20 s idle, and the QEMU RSS in MiB (only when QEMU runs on this machine).
# Usage: boot-loop.sh <name prefix> <count>
set -euo pipefail
prefix=$1
count=${2:-3}
image=images:ubuntu/24.04

now() { date +%s.%N; }
since() { awk -v a="$1" -v b="$(now)" 'BEGIN { printf "%.1f", b - a }'; }

# Fetch the image first, so no boot time holds the download.
incus image info hd266-ubuntu-2404-vm >/dev/null 2>&1 ||
  incus image copy "$image" "$(incus remote get-default):" --vm --alias hd266-ubuntu-2404-vm >/dev/null 2>&1 ||
  true
if incus image info hd266-ubuntu-2404-vm >/dev/null 2>&1; then image=hd266-ubuntu-2404-vm; fi

printf 'run\tlaunch_s\tagent_s\tsystemd_s\tguest_used_mib\tguest_avail_mib\tqemu_rss_mib\n'
for i in $(seq "$count"); do
  name=$prefix-$i
  t0=$(now)
  incus launch "$image" "$name" --vm -c limits.cpu=1 -c limits.memory=1GiB >/dev/null
  launch=$(since "$t0")
  for _ in $(seq 1200); do
    incus exec "$name" -- true 2>/dev/null && break
    sleep 0.1
  done
  agent=$(since "$t0")
  incus exec "$name" -- systemctl is-system-running --wait >/dev/null 2>&1 || true
  systemd=$(since "$t0")
  sleep 20
  read -r used avail < <(incus exec "$name" -- free -m | awk '/^Mem:/ { print $3, $7 }')
  rss=-
  pid=$(pgrep -f -- "-name $name" 2>/dev/null | head -1 || true)
  if [ -n "$pid" ]; then rss=$(awk '/^VmRSS/ { printf "%d", $2 / 1024 }' "/proc/$pid/status"); fi
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$i" "$launch" "$agent" "$systemd" "$used" "$avail" "$rss"
  incus delete -f "$name" >/dev/null
done
