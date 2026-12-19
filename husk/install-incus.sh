# shellcheck shell=bash
# Installs Incus in a build VM of a project with nested Incus on (#417).
# The host agent runs it as root, after the text of deploy/lib.sh, which
# defines add_zabbly_repo. husk-base does not run it.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

add_zabbly_repo
apt-get install -yq incus
# The dir storage pool and the incusbr0 bridge, as in the #266 spike.
incus admin init --minimal

# husk gets only the incus-user socket, which gives it the restricted project
# user-1500: no privileged containers, and disk devices only from /home/husk.
# The agent runner starts Claude Code with no supplementary groups, so the
# socket belongs to husk's own group, not to the package's incus group.
install -d -m 0755 /etc/systemd/system/incus-user.socket.d
cat >/etc/systemd/system/incus-user.socket.d/holographic-donkey.conf <<'EOF'
[Socket]
SocketGroup=husk
EOF
systemctl daemon-reload
systemctl stop incus-user.service incus-user.socket
systemctl start incus-user.socket
incus version
