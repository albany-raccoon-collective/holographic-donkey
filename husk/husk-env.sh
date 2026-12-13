# Loads the husk's settings and secrets (#80) into login and interactive
# shells of the husk user: first /etc/holographic-donkey/portal.env, which
# build-base.sh writes (#78 D9), then /home/husk/.env, which the host agent
# writes at each spawn and wake.
# build-base.sh installs this file as /etc/profile.d/holographic-donkey-env.sh
# and sources it at the top of /etc/bash.bashrc, above its non-interactive
# return. It is plain sh, because sh login shells read /etc/profile.d too.
# It also sets XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS (#265), so
# `systemctl --user` reaches husk's systemd user manager. agent-runner.env has
# the same two values for Claude Code.
# UID 1500 is the husk user (HUSK_UID in apps/host-agent/src/incus.ts).
if [ "$(id -u)" = 1500 ]; then
  XDG_RUNTIME_DIR=/run/user/1500
  DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1500/bus
  export XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS
  set -a
  [ -r /etc/holographic-donkey/portal.env ] && . /etc/holographic-donkey/portal.env
  [ -r /home/husk/.env ] && . /home/husk/.env
  set +a
fi
