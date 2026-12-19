#!/usr/bin/env bash
# Launches the outer VM at the default husk size, prints its nested KVM
# facts, and installs Incus (Zabbly stable, as deploy/install.sh does) and
# Bun in it. Then it pushes this checkout to /root/repo in the outer VM, so
# husk/build-base.sh can run there.
# Usage: spikes/266-nested-vms/setup-outer.sh
source "$(dirname "$0")/lib.sh"

if ! incus info "$outer" >/dev/null 2>&1; then
  incus launch images:ubuntu/24.04 "$outer" --vm \
    -c limits.cpu=2 -c limits.memory=4GiB -d root,size=20GiB
fi
wait_agent "$outer"

echo "== Nested KVM in $outer"
in_outer sh -c '
  grep -m1 "model name" /proc/cpuinfo
  printf "cpu flags: %s\n" "$(grep -m1 -o -w "vmx\|svm" /proc/cpuinfo || echo none)"
  ls -l /dev/kvm || true
  lsmod | grep -E "^kvm" || true
  for m in kvm_intel kvm_amd; do
    f=/sys/module/$m/parameters/nested
    [ -r "$f" ] && echo "$m nested=$(cat "$f")"
  done
  true
'

# Wait for DNS, as husk/build-base.sh does.
for _ in $(seq 120); do
  in_outer getent hosts pkgs.zabbly.com >/dev/null 2>&1 && break
  sleep 1
done

incus file push --create-dirs "$root/deploy/lib.sh" "$root/deploy/bun.sha256" "$outer/root/deploy/"
bun_version=$(jq -r '.packageManager | sub("^bun@"; "")' "$root/package.json")
in_outer bash -euo pipefail -c "
  export DEBIAN_FRONTEND=noninteractive
  source /root/deploy/lib.sh
  add_zabbly_repo
  apt-get install -yq incus jq unzip git
  install_bun $bun_version
  ln -sf /opt/bun/bin/bun /usr/local/bin/bun
  # The dir storage driver and the default incusbr0 bridge.
  incus admin init --minimal
  incus version
  bun --version
"

# This checkout without node_modules or .git, then bun install in the VM.
tar -C "$root" --exclude=./node_modules --exclude='*/node_modules' --exclude=./.git \
  --exclude=./.amp -czf /tmp/hd266-repo.tgz .
incus file push /tmp/hd266-repo.tgz "$outer/root/repo.tgz"
rm -f /tmp/hd266-repo.tgz
in_outer bash -euo pipefail -c '
  rm -rf /root/repo && mkdir /root/repo && tar -C /root/repo -xzf /root/repo.tgz
  rm /root/repo.tgz
  cd /root/repo && bun install --frozen-lockfile >/dev/null
'
echo "== $outer is ready"
