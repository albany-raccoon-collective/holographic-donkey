#!/usr/bin/env bash
# Deletes the outer VM (with every nested VM in it), the direct control VMs,
# and the image alias that boot-loop.sh made in orb-vms.
# Usage: spikes/266-nested-vms/cleanup.sh
source "$(dirname "$0")/lib.sh"

incus delete -f "$outer" 2>/dev/null || true
for vm in $(incus list -c n -f csv | grep -E '^hd266-direct-[0-9]+$' || true); do incus delete -f "$vm"; done
incus image delete hd266-ubuntu-2404-vm 2>/dev/null || true
incus list -c ns
incus image list -c lfs
