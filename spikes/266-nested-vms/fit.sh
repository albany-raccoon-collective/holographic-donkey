#!/usr/bin/env bash
# Tests whether a husk-base build plus one 1 GiB test husk fit in the 4 GiB
# outer VM. Run setup-outer.sh first.
#
# 1. Starts a 1 CPU, 1 GiB test VM in the outer VM.
# 2. While it runs, runs husk/build-base.sh in the outer VM against its own
#    Incus. That builds husk-base as a nested 2 CPU, 2 GiB, 10 GiB VM.
#    HD_MODEL_PROXY_URL is a dummy: the build only writes it to a file.
# 3. Deletes the test VM, copies husk-base to a 1 GiB test husk, boots it.
# A sampler in the outer VM writes `free -m` each 2 s; another one in the orb
# reads the host's memory.usage for the outer VM. At the end the script
# prints the peaks, the outer disk use, and any OOM kill in the outer VM.
# Usage: spikes/266-nested-vms/fit.sh
source "$(dirname "$0")/lib.sh"

now() { date +%s.%N; }
since() { awk -v a="$1" -v b="$(now)" 'BEGIN { printf "%.1f", b - a }'; }

in_outer sh -c 'for vm in husk-base hd266-test hd266-husk1; do incus delete -f "$vm" 2>/dev/null || true; done'
in_outer systemctl stop hd266-sampler 2>/dev/null || true
in_outer rm -f /root/free.log
in_outer systemd-run --quiet --unit hd266-sampler sh -c \
  'while :; do free -m | awk -v t=$(date +%s) "/^Mem:/ { print t, \$3, \$7 }" >> /root/free.log; sleep 2; done'
host_samples=$(mktemp)
(
  while :; do
    incus query "/1.0/instances/$outer/state?project=$(incus project get-current)" | jq -r '.memory.usage' >>"$host_samples" || true
    sleep 2
  done
) &
sampler=$!
trap 'kill $sampler 2>/dev/null || true; in_outer systemctl stop hd266-sampler 2>/dev/null || true' EXIT

echo "== 1 GiB test VM"
in_outer incus launch images:ubuntu/24.04 hd266-test --vm -c limits.cpu=1 -c limits.memory=1GiB
in_outer sh -c 'for i in $(seq 1200); do incus exec hd266-test -- true 2>/dev/null && break; sleep 0.1; done'

echo "== husk-base build, with the test VM running"
t0=$(now)
build_status=0
in_outer env HD_MODEL_PROXY_URL=http://192.0.2.1:9 /root/repo/husk/build-base.sh husk-base \
  >/tmp/hd266-build.log 2>&1 || build_status=$?
echo "build exit $build_status after $(since "$t0") s (log: /tmp/hd266-build.log)"
tail -5 /tmp/hd266-build.log
in_outer incus exec hd266-test -- free -m | awk '/^Mem:/ { print "test VM after build: used", $3, "MiB, available", $7, "MiB" }'
in_outer incus delete -f hd266-test

if [ "$build_status" = 0 ]; then
  echo "== 1 GiB test husk from husk-base"
  t0=$(now)
  in_outer incus copy husk-base hd266-husk1 -c limits.cpu=1 -c limits.memory=1GiB
  copy=$(since "$t0")
  t0=$(now)
  in_outer incus start hd266-husk1
  in_outer sh -c 'for i in $(seq 1200); do incus exec hd266-husk1 -- true 2>/dev/null && break; sleep 0.1; done'
  echo "copy ${copy} s, start to agent $(since "$t0") s"
  in_outer incus exec hd266-husk1 -- sh -c 'claude --version; free -m'
  in_outer incus delete -f hd266-husk1
fi

kill "$sampler" 2>/dev/null || true
in_outer systemctl stop hd266-sampler || true
echo "== Peaks"
in_outer sort -k2 -n /root/free.log | awk 'END { print "outer used: max", $2, "MiB" }'
in_outer sort -k3 -n /root/free.log | awk 'NR == 1 { print "outer available: min", $3, "MiB" } END { print "samples:", NR }'
sort -n "$host_samples" | awk 'END { printf "outer memory.usage seen by the host: max %d MiB\n", $1 / 1048576 }'
rm -f "$host_samples"
echo "== Outer disk"
in_outer df -h /
in_outer du -sh /var/lib/incus/storage-pools/default 2>/dev/null || true
echo "== OOM kills in the outer VM"
in_outer sh -c 'dmesg | grep -i -E "out of memory|oom-kill" || echo none'
