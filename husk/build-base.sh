#!/usr/bin/env bash
# Builds the base husk VM: Ubuntu 26.04 with git, the GitHub CLI (gh), Node 22,
# tmux, Claude Code 2.1.337, opencode 1.19.6, and pi 0.73.1, then stops it. A
# stopped VM is a template: the host agent copies it for each new husk, and
# `build-template` copies it to build a setup snapshot.
#
# With --kind container (or HD_INSTANCE_KIND=container), it builds an
# unprivileged system container in place of a VM (#56). The host agent of a
# container host copies it the same way. The default kind is vm.
#
# It also installs the agent track's files from this checkout: the agent
# runner (compiled from packages/agent-runner/src/main.ts with Bun) as
# /usr/local/bin/hd-agent-runner, husk/api-key-helper.sh as
# /usr/local/bin/hd-api-key-helper, and husk/agent-runner.socket and
# husk/agent-runner.service, both enabled. husk/agent-runner-hardening.conf
# goes in /etc/systemd/system/agent-runner.service.d/ in both kinds, so the
# LXC generator of a container image cannot turn off the runner's
# NoNewPrivileges, ProtectKernelTunables, and ProtectControlGroups (#56 D3). systemd makes the runner's socket
# as hd-runner with mode 0600 and passes it to the runner.
#
# husk/hd-terminal.service and husk/tmux.conf give each husk its shared
# terminal: a tmux server that systemd runs as husk (#77). The unit is enabled.
#
# opencode and pi (#1065) have no turn yet: their harnesses come in #1066 and
# #1069. The image has /usr/share/holographic-donkey/opencode-models.json, the
# models.dev catalog at build time, root's and mode 0644, which the opencode
# harness gives to opencode in OPENCODE_MODELS_PATH. It also has
# @opencode-ai/plugin, at the opencode version, in /home/husk/.config/opencode.
# The host agent writes the managed config of both tools at each spawn
# (installHuskFiles).
#
# husk/husk-env.sh goes in /etc/profile.d, and the top of /etc/bash.bashrc
# sources it, so login and interactive shells of husk load /home/husk/.env.
#
# Usage: HD_MODEL_PROXY_URL=<url> [HD_PORTAL_HOST_SUFFIX=<suffix>] husk/build-base.sh [--kind vm|container] [name]
# (default name: husk-base; default kind: HD_INSTANCE_KIND, else vm)
# HD_MODEL_PROXY_URL is the model proxy on the control plane's HUSK_LISTEN
# port, not the web origin. It goes in /etc/holographic-donkey/agent-runner.env.
#
# HD_PORTAL_HOST_SUFFIX (default .local) is the end of every portal host name:
# .local in mDNS mode, or .<PORTAL_DOMAIN> in DNS mode (#78 D9). It becomes
# __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS, so Vite accepts the portal name in
# Host. It goes in agent-runner.env, which the runner passes to Claude Code,
# and in /etc/holographic-donkey/portal.env, which husk-env.sh loads for
# shells of husk.
#
# agent-runner.env also has XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS for
# husk (UID 1500), so `systemctl --user` works in Claude Code's commands (#265).
# husk-env.sh sets the same two for login and Terminal shells.
# Set INCUS_PROJECT to use a project other than the remote's current one.
set -euo pipefail

kind=${HD_INSTANCE_KIND:-vm}
name=
while [ $# -gt 0 ]; do
  case $1 in
    --kind)
      if [ $# -lt 2 ]; then
        echo "--kind needs a value: vm or container." >&2
        exit 2
      fi
      kind=$2
      shift 2
      ;;
    --kind=*)
      kind=${1#--kind=}
      shift
      ;;
    -*)
      echo "Unknown option $1. Usage: husk/build-base.sh [--kind vm|container] [name]" >&2
      exit 2
      ;;
    *)
      if [ -n "$name" ]; then
        echo "Give at most one name, not '$name' and '$1'." >&2
        exit 2
      fi
      name=$1
      shift
      ;;
  esac
done
name=${name:-husk-base}
case $kind in
  vm) instance_type=(--vm) ;;
  container) instance_type=() ;;
  *)
    echo "The kind must be vm or container, not '$kind'." >&2
    exit 2
    ;;
esac
image=${IMAGE:-images:ubuntu/26.04}
root=$(cd "$(dirname "$0")/.." && pwd)
project=()
if [ -n "${INCUS_PROJECT:-}" ]; then project=(--project "$INCUS_PROJECT"); fi

if [ -z "${HD_MODEL_PROXY_URL:-}" ]; then
  echo "Set HD_MODEL_PROXY_URL to the control plane's model proxy URL." >&2
  exit 2
fi
portal_suffix=${HD_PORTAL_HOST_SUFFIX:-.local}
if ! [[ $portal_suffix =~ ^\.[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || [[ $portal_suffix == *..* ]]; then
  echo "HD_PORTAL_HOST_SUFFIX must be a DNS suffix that starts with a dot, such as .local" >&2
  exit 2
fi
for file in packages/agent-runner/src/main.ts husk/api-key-helper.sh husk/agent-runner.socket husk/agent-runner.service husk/agent-runner-hardening.conf husk/hd-terminal.service husk/tmux.conf; do
  if [ ! -f "$root/$file" ]; then
    echo "$root/$file is missing; the agent track (#26) adds it." >&2
    exit 2
  fi
done
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
bun build --compile "$root/packages/agent-runner/src/main.ts" \
  --outfile "$build/hd-agent-runner" >/dev/null
printf '__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=%s\n' "$portal_suffix" > "$build/portal.env"
# UID 1500 is husk, as in useradd below. husk's systemd user manager makes
# /run/user/1500/bus once linger is on (installHuskFiles in the host agent).
{
  printf 'HD_MODEL_PROXY_URL=%s\n' "$HD_MODEL_PROXY_URL"
  cat "$build/portal.env"
  printf 'XDG_RUNTIME_DIR=/run/user/1500\n'
  printf 'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1500/bus\n'
} > "$build/agent-runner.env"

incus "${project[@]}" launch "$image" "$name" "${instance_type[@]}" \
  -c limits.cpu=2 -c limits.memory=2GiB -d root,size=10GiB

# `incus start` returns before the guest can run commands; wait for its agent.
for _ in $(seq 1200); do
  incus "${project[@]}" exec "$name" -- true 2>/dev/null && break
  sleep 0.1
done
# A container runs commands before systemd and its network are up (#56 D4).
# is-system-running exits 1 for degraded, which is good enough here.
if [ "$kind" = container ]; then
  incus "${project[@]}" exec "$name" -- timeout 120 systemctl is-system-running --wait >/dev/null 2>&1 || true
fi
for _ in $(seq 120); do
  incus "${project[@]}" exec "$name" -- getent hosts deb.nodesource.com >/dev/null 2>&1 && break
  sleep 1
done

incus "${project[@]}" exec "$name" -- bash -euo pipefail -c '
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  # util-linux has setpriv, which the runner uses to start Claude Code as
  # husk with no capabilities.
  apt-get install -yq git tmux curl ca-certificates jq unzip util-linux
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -yq nodejs
  # gh, from the official GitHub CLI apt repository (#264). It has no login: the
  # gh wrapper of the host agent gets a token from the relay for each command
  # (#269).
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
    -o /etc/apt/keyrings/githubcli-archive-keyring.gpg
  chmod 0644 /etc/apt/keyrings/githubcli-archive-keyring.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    > /etc/apt/sources.list.d/github-cli.list
  apt-get update -q
  apt-get install -yq gh
  # The agent runner uses the hidden flag --thinking-display; before a bump, run `bun run test:claude` in packages/agent-runner (#562).
  npm install -g @anthropic-ai/claude-code@2.1.337
  # opencode and pi (#1065). Before a bump, run the opt-in real tests of the
  # opencode harness (#1066) and the pi harness (#1069). Keep the version of
  # @opencode-ai/plugin below the same as opencode-ai. At each opencode bump,
  # check the allowlist of the opencode backup part (HOME_PARTS in
  # husk/backup.mjs) against the files in its data folder (#1112).
  npm install -g opencode-ai@1.19.6 @mariozechner/pi-coding-agent@0.73.1
  # The catalog that opencode reads in place of a fetch of models.dev
  # (OPENCODE_MODELS_PATH, set by the opencode harness).
  install -d -o root -g root -m 0755 /usr/share/holographic-donkey
  curl -fsSL https://models.dev/api.json -o /tmp/opencode-models.json
  jq -e ".anthropic.models | length > 0" /tmp/opencode-models.json >/dev/null
  install -o root -g root -m 0644 /tmp/opencode-models.json \
    /usr/share/holographic-donkey/opencode-models.json
  rm -f /tmp/opencode-models.json
  apt-get clean
  # The husk user runs Claude Code and the code it writes, so it gets no
  # sudo. Keep UID 1500 the same as HUSK_UID in apps/host-agent/src/incus.ts.
  # build-template runs .agents/setup as root instead.
  useradd --create-home --uid 1500 --user-group --shell /bin/bash husk
  # agent-runner.service has ReadWritePaths=/workspace/repo
  # -/workspace/worktrees /home/husk /tmp, and systemd does not start it if
  # a path without "-" is missing, so they exist from the first boot. The
  # clone at spawn fills the empty /workspace/repo. A subthread makes its
  # worktree in /workspace/worktrees (#614).
  # /workspace itself belongs to root, mode 0755, so husk cannot replace
  # repo or worktrees with a symlink. systemd follows a symlink in
  # ReadWritePaths=, so such a link would make its target writable for the
  # runner (#653). Spawn checks and fixes this again for older base VMs.
  install -d -o root -g root -m 0755 /workspace
  install -d -o husk -g husk -m 0755 /workspace/repo /workspace/worktrees
  install -d -o husk -g husk -m 0750 /home/husk
  # At each start, opencode installs @opencode-ai/plugin at its own version in
  # each config folder, also ~/.config/opencode, in the background. It skips
  # the install when the folder has node_modules and its package-lock.json
  # names the plugin (Npm.install in opencode 1.19.6), so the image has both.
  install -d -o husk -g husk -m 0755 /home/husk/.config /home/husk/.config/opencode
  (cd /home/husk && runuser -u husk -- env HOME=/home/husk \
    npm install --prefix /home/husk/.config/opencode \
    --save-exact --ignore-scripts --no-audit --no-fund @opencode-ai/plugin@1.19.6)
  rm -rf /home/husk/.npm
  npm cache clean --force
  # The agent runner runs as its own user, hd-runner, and owns its socket and
  # state. Claude Code, the repo, the relay socket, and the terminal belong to husk.
  # StateDirectory= in the unit creates /var/lib/hd-runner, so the image does not.
  useradd --system --user-group --no-create-home \
    --home-dir /var/lib/hd-runner --shell /usr/sbin/nologin hd-runner
  # Holds relay.sock (husk, 0600) and agent-runner.sock (hd-runner, 0600).
  # The host agent creates relay.sock as root, so the owner of this
  # directory does not matter to it.
  echo "d /run/holographic-donkey 0755 root root -" > /etc/tmpfiles.d/holographic-donkey.conf
  git --version; gh --version; node --version; claude --version
  opencode --version; PI_OFFLINE=1 pi --version
'

push() { incus "${project[@]}" file push --create-dirs --uid 0 --gid 0 --mode "$3" "$1" "$name$2"; }
push "$build/hd-agent-runner" /usr/local/bin/hd-agent-runner 0755
push "$root/husk/api-key-helper.sh" /usr/local/bin/hd-api-key-helper 0755
push "$root/husk/agent-runner.socket" /etc/systemd/system/agent-runner.socket 0644
push "$root/husk/agent-runner.service" /etc/systemd/system/agent-runner.service 0644
push "$root/husk/agent-runner-hardening.conf" /etc/systemd/system/agent-runner.service.d/zzzz-holographic-donkey.conf 0644
push "$root/husk/hd-terminal.service" /etc/systemd/system/hd-terminal.service 0644
push "$root/husk/tmux.conf" /etc/holographic-donkey/tmux.conf 0644
push "$build/agent-runner.env" /etc/holographic-donkey/agent-runner.env 0644
push "$build/portal.env" /etc/holographic-donkey/portal.env 0644
push "$root/husk/husk-env.sh" /etc/profile.d/holographic-donkey-env.sh 0644
# At the top, because Ubuntu's bash.bashrc returns at once in a
# non-interactive shell.
incus "${project[@]}" exec "$name" -- sh -euc '
  { echo "[ -r /etc/profile.d/holographic-donkey-env.sh ] && . /etc/profile.d/holographic-donkey-env.sh"; cat /etc/bash.bashrc; } > /etc/bash.bashrc.new
  chmod 644 /etc/bash.bashrc.new
  mv /etc/bash.bashrc.new /etc/bash.bashrc
'
incus "${project[@]}" exec "$name" -- systemctl enable agent-runner.socket agent-runner.service hd-terminal.service

incus "${project[@]}" stop "$name"
