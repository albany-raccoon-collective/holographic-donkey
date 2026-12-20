#!/usr/bin/env bash
# Installs or updates Holographic Donkey in an Ubuntu 26.04 container. An
# install from before #407 has Ubuntu 24.04 containers, and this script still
# updates them.
#
# Usage: install.sh control <commit>   in hd-control: the server, Postgres, Redis, Caddy
#        install.sh host <commit>      in hd-host: the host agent and the Incus client
#
# Run it as root, from a copy of this deploy/ directory, which hd-setup pushes
# to /opt/holographic-donkey/deploy. <commit> is a commit on origin/main, or
# origin/main itself. The app checkout is /opt/holographic-donkey/app, owned
# by root.
#
# The first control install needs HD_WEB_HOST, such as hd-chocolate.local.
# Later runs take it from server.env. HD_PORTAL_DOMAIN sets the portal domain
# (#78). Without it, the first run takes local for a .local web host, else no
# portals, and later runs keep the value in server.env. The first host
# install needs HD_HOST_ID.
# HD_BRANCH is the branch to follow (default: main).
#
# The same command updates: it refuses to move to an older commit, dumps the
# database before the checkout moves (control only), runs `bun install
# --frozen-lockfile`, builds, runs `migrate`, and restarts the service.
#
# The auto-update rolls back with HD_ROLLBACK=1: then it accepts an older
# commit and makes no dump. With HD_RESTORE_DUMP=<dump> (control only), it
# stops hd-server and restores the dump into a new database before `migrate`.
# It stops if the dump does not exist.
#
# `hd-setup upgrade-control` installs a new hd-control with HD_MOVE_DIR=<dir>.
# <dir> has files.tar, the settings and the Caddy and Redis data of the old
# hd-control, and hd.dump, its database. The files go in place before the
# services use them, and hd.dump goes through the HD_RESTORE_DUMP path.
# `hd-setup upgrade-host` installs a new hd-host with HD_MOVE_DIR=<dir>. There,
# <dir> has files.tar, the settings, the host token, the Incus client key, and
# the state of the old hd-host. The files go in place before the host agent
# starts.
set -euo pipefail

role=${1:-}
commit=${2:-}
if [[ $role != control && $role != host ]] || [[ -z $commit ]]; then
  echo "Usage: $0 control|host <commit on main>" >&2
  exit 2
fi
if [[ $(id -u) != 0 ]]; then
  echo "Run $0 as root." >&2
  exit 2
fi

deploy=$(cd "$(dirname "$0")" && pwd)
repo_url=${HD_REPO_URL:-https://github.com/albany-raccoon-collective/holographic-donkey.git}
branch=${HD_BRANCH:-main}
rollback=${HD_ROLLBACK:-}
base=/opt/holographic-donkey
app=$base/app
etc=/etc/holographic-donkey
export DEBIAN_FRONTEND=noninteractive

step() { printf '\n== %s\n' "$*"; }

# `incus file push -r` does not change the mode of a directory that exists, so
# a push of a 0700 copy can leave this directory 0700. Then hdhost cannot run
# build-husk-base.sh from it (#531). Give it the mode of a normal install.
chown root:root "$base/deploy"
chmod 0755 "$base/deploy"

# shellcheck source=lib.sh
. "$deploy/lib.sh"

step "Packages"
packages=(git ca-certificates curl unzip jq)
if [[ $role == control ]]; then
  packages+=(postgresql redis-server caddy)
else
  # The Incus client comes from Zabbly, the same source as hd-setup uses.
  add_zabbly_repo
  packages+=(incus-client)
fi
apt-get update -q
apt-get install -yq "${packages[@]}"

step "Checkout of $commit"
install -d -m 0755 "$base"
if [[ ! -d $app/.git ]]; then
  git clone --quiet "$repo_url" "$app"
fi
git -C "$app" fetch --quiet origin "$branch"
target=$(git -C "$app" rev-parse --verify --quiet "$commit^{commit}") || {
  echo "$commit is not a commit in $repo_url." >&2
  exit 1
}
if ! git -C "$app" merge-base --is-ancestor "$target" "origin/$branch"; then
  echo "$commit is not on origin/$branch." >&2
  exit 1
fi
current=$(cat "$base/installed-commit" 2>/dev/null || true)
if [[ -z $rollback && -n $current ]] && ! git -C "$app" merge-base --is-ancestor "$current" "$target"; then
  echo "$target is older than the installed commit $current. Install a newer commit." >&2
  exit 1
fi
if [[ -z $rollback && $role == control && -n $current && $current != "$target" ]]; then
  # A dump before the new code touches the database, so a bad migration
  # never loses data.
  install -d -m 0700 -o postgres -g postgres /var/backups/holographic-donkey
  dump=/var/backups/holographic-donkey/pre-update-${current:0:12}-${target:0:12}.dump
  # A dump that stops in the middle keeps the .part name, so a rollback
  # never restores it.
  runuser -u postgres -- sh -c 'umask 077 && pg_dump --format=custom --file="$1.part" hd && mv "$1.part" "$1"' sh "$dump"
  echo "Dumped the database to $dump"
  # Keep the 5 newest pre-update dumps. The pattern also finds the dumps that
  # auto-update renamed. A .part file is a dump that stopped in the middle.
  ls -1t /var/backups/holographic-donkey/pre-update-*.dump | tail -n +6 | xargs -r rm --
  rm -f /var/backups/holographic-donkey/pre-update-*.dump.part
fi
git -C "$app" checkout --quiet --detach "$target"

step "Bun"
bun_version=$(jq -r '.packageManager | sub("^bun@"; "")' "$app/package.json")
install_bun "$bun_version"
ln -sf /opt/bun/bin/bun /usr/local/bin/bun
bun --version
(cd "$app" && bun install --frozen-lockfile)

if [[ $role == control ]]; then
  step "Service user, Postgres, and Redis"
  id hd >/dev/null 2>&1 ||
    useradd --system --user-group --home-dir /nonexistent --shell /usr/sbin/nologin hd
  if [[ -n ${HD_MOVE_DIR:-} ]]; then
    # Caddy's data has the root certificate that devices and hd-host trust,
    # and Redis has the job queue. The services are stopped, so Redis does
    # not write its empty data over the file. tar gives each file its owner
    # by name, because the users have other IDs in this container.
    systemctl stop caddy redis-server
    tar -C / -xpf "$HD_MOVE_DIR/files.tar"
    # pg_restore runs as postgres, so the dump goes where the pre-update
    # dumps are.
    install -d -m 0700 -o postgres -g postgres /var/backups/holographic-donkey
    HD_RESTORE_DUMP=/var/backups/holographic-donkey/moved-from-old-control.dump
    install -m 0600 -o postgres -g postgres "$HD_MOVE_DIR/hd.dump" "$HD_RESTORE_DUMP"
    echo "Moved the files of the old hd-control from $HD_MOVE_DIR"
  fi
  install -d -m 0750 -o root -g hd "$etc"
  # Ubuntu's defaults already listen only on localhost. Check it, so a
  # changed default does not open them to the bridge.
  grep -Eq "^#?listen_addresses = 'localhost'" /etc/postgresql/*/main/postgresql.conf
  grep -Eq '^bind 127\.0\.0\.1 -::1$' /etc/redis/redis.conf
  systemctl enable --now postgresql redis-server

  if [[ -f $etc/server.env ]]; then
    HD_WEB_HOST=$(sed -n 's|^WEB_ORIGIN=https://||p' "$etc/server.env")
  else
    : "${HD_WEB_HOST:?Set HD_WEB_HOST for the first install}"
    DB_PASSWORD=$(openssl rand -hex 24)
    # Portals: local for a .local web host, else off, unless HD_PORTAL_DOMAIN
    # gives the domain.
    HD_PORTAL_DOMAIN_FIRST=$PORTALS_OFF
    if [[ $HD_WEB_HOST == *.local ]]; then HD_PORTAL_DOMAIN_FIRST=local; fi
    HD_PORTAL_DOMAIN_FIRST=${HD_PORTAL_DOMAIN:-$HD_PORTAL_DOMAIN_FIRST}
    HD_PORTAL_LISTEN=$PORTAL_LISTEN HD_INTERNAL_LISTEN=$INTERNAL_LISTEN
    umask 077
    render "$deploy/server.env.example" DB_PASSWORD HD_WEB_HOST HD_PORTAL_DOMAIN_FIRST \
      HD_PORTAL_LISTEN HD_INTERNAL_LISTEN >"$etc/server.env"
    umask 022
    echo "Wrote $etc/server.env. Add the GitHub App settings to it."
  fi
  # A first install, or a new hd-control with the server.env of an old one:
  # the role gets the password from DATABASE_URL in server.env.
  if [[ $(runuser -u postgres -- psql -Atc "SELECT 1 FROM pg_roles WHERE rolname = 'hd'") != 1 ]]; then
    DB_PASSWORD=$(sed -n 's|^DATABASE_URL=postgres://hd:\([0-9a-f]\{1,\}\)@.*|\1|p' "$etc/server.env")
    if [[ -z $DB_PASSWORD ]]; then
      echo "DATABASE_URL in $etc/server.env has no password that install.sh wrote." >&2
      exit 1
    fi
    # The password goes on stdin, so it is not in the process list.
    runuser -u postgres -- psql -q -v ON_ERROR_STOP=1 \
      <<<"CREATE ROLE hd LOGIN PASSWORD '$DB_PASSWORD'; CREATE DATABASE hd OWNER hd;"
    unset DB_PASSWORD
  fi
  chown root:root "$etc/server.env"
  chmod 0600 "$etc/server.env"

  # The `hd` command: the server's CLI as the service user, with the settings.
  install -m 0755 "$deploy/hd" /usr/local/bin/hd

  if [[ ! -f $etc/credential.key ]]; then
    (cd "$app" && bun apps/server/src/main.ts key create "$etc/credential.key")
    echo "Made $etc/credential.key. Back it up one time, by hand, away from the database backups."
  fi
  chown hd:hd "$etc/credential.key"
  chmod 0600 "$etc/credential.key"

  step "Web UI build"
  (cd "$app/apps/web" && bun run build >/dev/null)

  if [[ -n ${HD_RESTORE_DUMP:-} ]]; then
    if [[ ! -f $HD_RESTORE_DUMP ]]; then
      echo "The dump $HD_RESTORE_DUMP does not exist. The database was not changed." >&2
      exit 1
    fi
    step "Restore $HD_RESTORE_DUMP"
    # A new database, so no table of the failed update stays. A new
    # hd-control has no hd-server yet.
    if [[ -f /etc/systemd/system/hd-server.service ]]; then systemctl stop hd-server; fi
    runuser -u postgres -- dropdb --if-exists --force hd
    runuser -u postgres -- createdb --owner hd hd
    runuser -u postgres -- pg_restore --exit-on-error --dbname hd "$HD_RESTORE_DUMP"
  fi

  step "Migrate"
  hd migrate

  step "Caddy"
  # The portal settings in server.env and the Caddyfile. The restart below
  # gives them to hd-server.
  apply_portals "$deploy" "${HD_PORTAL_DOMAIN:-}" | sed 's/^changed: //'
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
  systemctl enable caddy
  systemctl reload-or-restart caddy

  step "hd-server"
  install -m 0644 "$deploy/hd-server.service" /etc/systemd/system/hd-server.service
  systemctl daemon-reload
  systemctl enable hd-server
  systemctl restart hd-server
else
  step "Service user"
  id hdhost >/dev/null 2>&1 ||
    useradd --system --user-group --home-dir /var/lib/holographic-donkey --shell /usr/sbin/nologin hdhost
  if [[ -n ${HD_MOVE_DIR:-} ]]; then
    # tar gives each file its owner by name, because hdhost can have another
    # ID in this container.
    tar -C / -xpf "$HD_MOVE_DIR/files.tar"
    echo "Moved the files of the old hd-host from $HD_MOVE_DIR"
  fi
  install -d -m 0755 -o root -g root "$etc"
  # The Incus client config with the restricted certificate for `husks`.
  install -d -m 0700 -o hdhost -g hdhost "$etc/incus"
  if [[ ! -f $etc/host-agent.env ]]; then
    : "${HD_HOST_ID:?Set HD_HOST_ID for the first install}"
    render "$deploy/host-agent.env.example" HD_HOST_ID >"$etc/host-agent.env"
  fi

  step "Host agent build"
  (cd "$app/apps/host-agent" && bun run build >/dev/null)
  install -m 0755 "$app/apps/host-agent/dist/host-agent" /usr/local/bin/hd-host-agent

  step "hd-host-agent"
  install -m 0644 "$deploy/hd-host-agent.service" /etc/systemd/system/hd-host-agent.service
  systemctl daemon-reload
  systemctl enable hd-host-agent
  if [[ -f $etc/host-token && -f $etc/control-plane-ca.crt ]]; then
    systemctl restart hd-host-agent
  else
    echo "Not started: $etc/host-token or $etc/control-plane-ca.crt is missing."
  fi
fi

if [[ -d $app/deploy ]]; then
  # The next update runs the deploy/ files of this commit. `cp
  # --remove-destination` gives each file a new inode, so this running
  # script is not changed under bash. Only the top-level files: a subfolder
  # such as testdata/ is for the tests, and `cp` without -r fails on it.
  find "$app/deploy" -maxdepth 1 -type f -exec cp --remove-destination --preserve=mode -t "$base/deploy/" {} +
fi
echo "$target" >"$base/installed-commit"
step "Installed $target ($role)"
