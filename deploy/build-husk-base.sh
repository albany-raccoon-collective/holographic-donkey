#!/usr/bin/env bash
# Builds or rebuilds the husk template in hd-host, with husk/build-base.sh.
#
# Usage, as root in hd-host:
#   runuser -u hdhost -- /opt/holographic-donkey/deploy/build-husk-base.sh
#
# It builds the new template as <template>-next, so running husks and spawns
# keep the old one until the new one is ready. It then adds the control
# plane's CA certificate: Claude Code in a husk connects to the model proxy
# with TLS, and Caddy's certificate comes from its own CA. Last, it replaces
# the old template. While it runs, the new instance uses one husk slot:
# 2 CPU, 2 GiB, and 10 GiB of disk in the project husks. It builds a VM, or a
# container on a container host (HD_INSTANCE_KIND=container).
#
# Before the build, it checks that the project has the free disk for the new
# VM (#769). After the build, it writes the commit that it built from to the
# template, in the key user.hd.base-commit. `build-husk-base.sh --built-commit`
# prints that commit, or nothing for a template without it. Auto-update reads
# it, so it rebuilds a template that is older than the deployed commit.
#
# deploy/build-husk-base.test.ts sources this file to test stop_next and the
# disk check with a fake incus. Only a run of the file runs main.
set -euo pipefail

# How long the guest boot may take before the stop (#665).
BOOT_WAIT_S=300
# How long a graceful stop may take before the stop is forced (#665).
STOP_TIMEOUT_S=120
# How long the sync before a forced stop may take.
SYNC_TIMEOUT_S=30
# The root disk of the new VM in GiB: root,size in husk/build-base.sh.
BUILD_DISK_GIB=10
# The key of the template that holds the commit of the build.
BASE_COMMIT_KEY=user.hd.base-commit
# The commit that install.sh installed in this container.
INSTALLED_COMMIT_FILE=/opt/holographic-donkey/installed-commit

# Waits for the boot of VM $1 to end. An ACPI power-button press that comes
# before systemd-logind watches the button is lost, and the guest then never
# stops (#665). `is-system-running` exits with a code that is not zero for
# `degraded`, and `timeout` exits with 124. The stop has a forced fallback,
# so a boot that does not end only writes a log line.
wait_for_boot() {
  local vm=$1 state code=0
  state=$(incus "${project[@]}" exec "$vm" -- \
    timeout "$BOOT_WAIT_S" systemctl is-system-running --wait) || code=$?
  case $state in
    running | degraded) return 0 ;;
  esac
  if ((code == 124)); then
    echo "The boot of $vm did not end in $BOOT_WAIT_S s. Stopping it all the same."
  else
    echo "The boot of $vm ended as '$state' (exit code $code). Stopping it all the same."
  fi
}

# Stops VM $1: first gracefully, then forced, as the host agent does (#317).
# A forced stop can lose writes that are only in the guest's page cache, such
# as the CA certificate, so a sync comes first.
stop_next() {
  local vm=$1
  if incus "${project[@]}" stop --timeout "$STOP_TIMEOUT_S" -- "$vm"; then
    return 0
  fi
  # The guest can stop just after the time-out.
  if [[ $(incus "${project[@]}" list --format csv --columns s -- "^$vm\$") == STOPPED ]]; then
    echo "The graceful stop of $vm failed, but $vm is stopped."
    return 0
  fi
  echo "The graceful stop of $vm failed. Syncing its disks, then forcing the stop."
  if ! incus "${project[@]}" exec "$vm" -- timeout "$SYNC_TIMEOUT_S" sync; then
    echo "The sync in $vm failed. Forcing the stop all the same."
  fi
  incus "${project[@]}" stop --force -- "$vm"
  echo "Forced the stop of $vm."
}

# Prints the kind of the template: HD_INSTANCE_KIND from host-agent.env,
# which hd-setup writes on a container host (#56), else vm. Fails for any
# other value.
base_kind() {
  local kind=${HD_INSTANCE_KIND:-vm}
  case $kind in
    vm | container) printf '%s\n' "$kind" ;;
    *)
      echo "HD_INSTANCE_KIND in host-agent.env must be vm or container, not '$kind'." >&2
      return 1
      ;;
  esac
}

# GiB with one decimal, from bytes.
gib() {
  awk -v b="$1" 'BEGIN { printf "%.1f", b / 1073741824 }'
}

# Stops with a message if the project has less free disk than the new VM
# needs (#769). Incus counts the root disk size of each VM in the project
# against limits.disk, so a launch over the limit fails. A project without a
# disk limit (-1) passes.
check_free_disk() {
  local state limit usage need free
  if ! state=$(incus query "/1.0/projects/$INCUS_PROJECT/state"); then
    echo "Cannot read the state of the project $INCUS_PROJECT, so the build stops."
    return 1
  fi
  if ! read -r limit usage < <(jq -r '.resources.disk // {}
      | [.limit, .usage]
      | if all(type == "number") then map(floor | tostring) | join(" ") else error("bad") end' <<<"$state" 2>/dev/null) ||
    [[ ! $limit =~ ^-?[0-9]+$ || ! $usage =~ ^[0-9]+$ ]]; then
    echo "The state of the project $INCUS_PROJECT has no disk limit and usage in the expected form, so the build stops."
    return 1
  fi
  ((limit >= 0)) || return 0
  need=$((BUILD_DISK_GIB * 1073741824))
  free=$((limit - usage))
  if ((free < need)); then
    echo "The project $INCUS_PROJECT has $(gib "$free") GiB of free disk (limit $(gib "$limit") GiB, used $(gib "$usage") GiB), but the build needs $BUILD_DISK_GIB GiB. Delete husks that are not used, or raise limits.disk of the project, then build again."
    return 1
  fi
  echo "The project $INCUS_PROJECT has $(gib "$free") GiB of free disk. The build needs $BUILD_DISK_GIB GiB."
}

# Writes the commit that install.sh installed in this container to the VM $1,
# so auto-update knows the commit of the template. A commit that it cannot
# read is not written: the template then has no commit, and auto-update
# compares the commits of the update.
record_commit() {
  local vm=$1 commit
  commit=$(cat "$INSTALLED_COMMIT_FILE" 2>/dev/null) || commit=''
  if [[ $commit =~ ^[0-9a-f]{40}$ ]]; then
    incus "${project[@]}" config set -- "$vm" "$BASE_COMMIT_KEY=$commit"
    echo "Built from $commit"
  else
    echo "Cannot read the installed commit, so $vm records no commit."
  fi
}

# Prints the commit that the template $1 was built from, or nothing.
built_commit() {
  local commit
  commit=$(incus "${project[@]}" config get -- "$1" "$BASE_COMMIT_KEY") || return 0
  if [[ $commit =~ ^[0-9a-f]{40}$ ]]; then printf '%s\n' "$commit"; fi
}

main() {
  set -a
  # shellcheck source=/dev/null
  . /etc/holographic-donkey/host-agent.env
  set +a
  export INCUS_CONF=/etc/holographic-donkey/incus
  export INCUS_PROJECT=$HD_INCUS_PROJECT
  local ca=/etc/holographic-donkey/control-plane-ca.crt
  local template=$HD_HUSK_TEMPLATE
  local next=$template-next
  project=(--project "$HD_INCUS_PROJECT")
  # The host name suffix of the portals, such as .local, from host-agent.env.
  # husk/build-base.sh gives it to Vite in the husk (#78, D9). hd-setup sets it.
  export HD_PORTAL_HOST_SUFFIX=${HD_PORTAL_HOST_SUFFIX:-}

  if [[ ${1:-} == --built-commit ]]; then
    built_commit "$template"
    return 0
  fi

  if incus "${project[@]}" info -- "$next" >/dev/null 2>&1; then
    echo "Deleting $next from a build that did not finish"
    incus "${project[@]}" delete --force -- "$next"
  fi
  # After the delete: a VM from a build that did not finish uses disk too.
  check_free_disk
  local kind
  kind=$(base_kind) || exit 2
  /opt/holographic-donkey/app/husk/build-base.sh --kind "$kind" "$next"

  incus "${project[@]}" start -- "$next"
  for _ in $(seq 1200); do
    incus "${project[@]}" exec "$next" -- true 2>/dev/null && break
    sleep 0.1
  done
  # The runner passes its environment to Claude Code, so Claude Code trusts
  # this CA too.
  incus "${project[@]}" file push --uid 0 --gid 0 --mode 0644 \
    "$ca" "$next/etc/holographic-donkey/control-plane-ca.crt"
  incus "${project[@]}" exec "$next" -- sh -euc '
    mkdir -p /etc/systemd/system/agent-runner.service.d
    printf "[Service]\nEnvironment=NODE_EXTRA_CA_CERTS=/etc/holographic-donkey/control-plane-ca.crt\n" \
      > /etc/systemd/system/agent-runner.service.d/control-plane-ca.conf
  '
  record_commit "$next"
  wait_for_boot "$next"
  stop_next "$next"

  if incus "${project[@]}" info -- "$template" >/dev/null 2>&1; then
    incus "${project[@]}" delete -- "$template"
  fi
  incus "${project[@]}" move -- "$next" "$template"
  echo "Built $template in $HD_INCUS_PROJECT"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  main "$@"
fi
