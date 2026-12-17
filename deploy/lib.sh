# shellcheck shell=bash
# Functions that hd-setup (on the machine) and install.sh (in the containers)
# both use. Source it; it does not run on its own.

# The Zabbly signing key for the Incus packages. add_zabbly_repo stops if the
# downloaded file has another key, or more than one key.
ZABBLY_FINGERPRINT=4EFC590696CB15B87C73A3AD82CC8797C838DCFD

# A file from deploy/ with each @NAME@ replaced by the value of $NAME.
render() {
  local text name
  text=$(<"$1") || return 1
  for name in "${@:2}"; do text=${text//@$name@/${!name}}; done
  printf '%s\n' "$text"
}

# Portals (#78). PORTAL_DOMAIN=local is mDNS mode: each portal has its own
# name, <thread id>-p<port>.local. Another domain is DNS mode, with one
# wildcard name. PORTALS_OFF is the value that turns portals off: it is on
# another registrable domain, so the server starts, and .invalid never
# resolves. Caddy sends portal requests to PORTAL_LISTEN, and asks
# INTERNAL_LISTEN before it issues a certificate. Only Caddy and the proxy
# device of hd-setup reach these two listeners.
PORTALS_OFF=husks.hd-portals.invalid
PORTAL_LISTEN=127.0.0.1:3002
INTERNAL_LISTEN=127.0.0.1:3003

# Fails unless $1 is local or a lowercase domain name with two labels or more.
portal_domain_ok() {
  [[ $1 == local || $1 =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]]
}

# The mode of PORTAL_DOMAIN $1: off, mdns, or dns.
portal_mode() {
  case "$1" in
  "$PORTALS_OFF") echo off ;;
  local) echo mdns ;;
  *) echo dns ;;
  esac
}

# The Caddy site for the portals of PORTAL_DOMAIN $1, or nothing if portals
# are off.
portal_site() {
  case "$(portal_mode "$1")" in
  off) ;;
  mdns)
    # A certificate for each portal name, when its first request comes. The
    # global on_demand_tls option asks the server first.
    printf '%s\n' \
      '# The portals, in mDNS mode: one certificate for each portal name.' \
      '*.local {' \
      '	tls internal {' \
      '		on_demand' \
      '	}' \
      "	reverse_proxy $PORTAL_LISTEN" \
      '}'
    ;;
  dns)
    printf '%s\n' \
      '# The portals, in DNS mode: one wildcard certificate.' \
      "*.$1 {" \
      '	tls internal' \
      "	reverse_proxy $PORTAL_LISTEN" \
      '}'
    ;;
  esac
}

# The Caddyfile for web host $2 and PORTAL_DOMAIN $3, from the template $1.
render_caddyfile() {
  local HD_WEB_HOST=$2 HD_PORTAL_SITE HD_INTERNAL_LISTEN=$INTERNAL_LISTEN
  HD_PORTAL_SITE=$(portal_site "$3")
  render "$1" HD_WEB_HOST HD_INTERNAL_LISTEN HD_PORTAL_SITE
}

# Applies the portal domain in hd-control (#78): PORTAL_DOMAIN,
# PORTAL_LISTEN, and INTERNAL_LISTEN in server.env, and the Caddyfile.
#
#   apply_portals <deploy dir> [domain]
#
# The domain is [domain], else the PORTAL_DOMAIN in server.env, so an update
# keeps it. The web host comes from WEB_ORIGIN in server.env. It prints
# "changed: <what>" for each change, and changes nothing else. The tests set
# HD_ETC and HD_CADDYFILE.
apply_portals() {
  local deploy=$1 domain=${2:-} etc=${HD_ETC:-/etc/holographic-donkey} caddy web_host
  local caddyfile=${HD_CADDYFILE:-/etc/caddy/Caddyfile}
  web_host=$(sed -n 's|^WEB_ORIGIN=https://||p' "$etc/server.env")
  domain=${domain:-$(sed -n 's/^PORTAL_DOMAIN=//p' "$etc/server.env")}
  domain=${domain:-$PORTALS_OFF}
  if ! portal_domain_ok "$domain"; then
    echo "The portal domain '$domain' is not local or a domain name." >&2
    return 1
  fi
  local status=0
  env_set "$etc/server.env" PORTAL_DOMAIN="$domain" \
    PORTAL_LISTEN="$PORTAL_LISTEN" INTERNAL_LISTEN="$INTERNAL_LISTEN" || status=$?
  if ((status == 2)); then
    echo "The portal settings in $etc/server.env were not written." >&2
    return 1
  fi
  if ((status == 0)); then echo "changed: PORTAL_DOMAIN=$domain in server.env"; fi
  caddy=$(render_caddyfile "$deploy/Caddyfile" "$web_host" "$domain") || return 1
  if [[ $(cat "$caddyfile" 2>/dev/null || true) != "$caddy" ]]; then
    # A new file and mv, so a kill never leaves a partial Caddyfile.
    printf '%s\n' "$caddy" >"$caddyfile.new"
    chmod 0644 "$caddyfile.new"
    mv "$caddyfile.new" "$caddyfile"
    echo "changed: Caddyfile with the portals of $domain"
  fi
}

# Sets KEY=value in the env file $1 for each KEY=value after it. Returns 0 if
# it changed the file, 1 if each value was already correct, and 2 if the file
# is missing or a write failed.
env_set() {
  local file=$1 kv changed=1
  shift
  [[ -f $file ]] || return 2
  for kv in "$@"; do
    if grep -qxF -- "$kv" "$file"; then continue; fi
    if grep -q "^${kv%%=*}=" "$file"; then
      sed -i "s|^${kv%%=*}=.*|$kv|" "$file" || return 2
    else
      # After a manual edit, the file can have no final newline.
      if [[ -s $file && -n $(tail -c 1 "$file") ]]; then printf '\n' >>"$file" || return 2; fi
      printf '%s\n' "$kv" >>"$file" || return 2
    fi
    changed=0
  done
  return "$changed"
}

# Adds the Zabbly Incus repository, after a check of its key.
add_zabbly_repo() {
  if [[ -f /etc/apt/sources.list.d/zabbly-incus-stable.sources ]]; then return; fi
  apt-get update -q
  apt-get install -yq curl ca-certificates gnupg
  local key problem=
  local -a fprs
  key=$(mktemp)
  curl -fsSL https://pkgs.zabbly.com/key.asc -o "$key"
  # apt trusts each key in the file, so the file must hold only the Zabbly key.
  # Each pub record starts a key, and so does each sec record: apt 3 (sqv)
  # also trusts a key in secret-key form. The fpr record after it is the key's
  # fingerprint. The fpr records of its subkeys follow sub and ssb records.
  mapfile -t fprs < <(gpg --show-keys --with-colons "$key" 2>/dev/null | awk -F: '$1 == "pub" || $1 == "sec" { p = 1 } $1 == "fpr" && p { print $10; p = 0 }')
  if ((${#fprs[@]} == 0)); then
    problem="The Zabbly key from https://pkgs.zabbly.com/key.asc is not a valid key."
  elif ((${#fprs[@]} > 1)); then
    problem="The file https://pkgs.zabbly.com/key.asc has ${#fprs[@]} keys, not only the Zabbly key."
  elif [[ ${fprs[0]} != "$ZABBLY_FINGERPRINT" ]]; then
    problem="The Zabbly key has the fingerprint ${fprs[0]}, not $ZABBLY_FINGERPRINT."
  fi
  if [[ -n $problem ]]; then
    rm -f "$key"
    echo "$problem Stopped." >&2
    exit 1
  fi
  install -d -m 0755 /etc/apt/keyrings
  install -m 0644 "$key" /etc/apt/keyrings/zabbly.asc
  rm -f "$key"
  cat >/etc/apt/sources.list.d/zabbly-incus-stable.sources <<EOF
Enabled: yes
Types: deb
URIs: https://pkgs.zabbly.com/incus/stable
Suites: $(. /etc/os-release && echo "$VERSION_CODENAME")
Components: main
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/zabbly.asc
EOF
  apt-get update -q
}

# Installs Bun $1 in /opt/bun from its release zip, after a check of the zip
# against the SHA-256 in bun.sha256 next to this file.
install_bun() {
  local version=$1 dir asset sum zip tmp
  dir=$(dirname "${BASH_SOURCE[0]}")
  if [[ $(/opt/bun/bin/bun --version 2>/dev/null || true) == "$version" ]]; then return; fi
  case "$(uname -m)" in
  x86_64) asset=bun-linux-x64 && grep -qw avx2 /proc/cpuinfo || asset=bun-linux-x64-baseline ;;
  aarch64) asset=bun-linux-aarch64 ;;
  *) echo "No Bun build for $(uname -m)." >&2 && exit 1 ;;
  esac
  sum=$(awk -v v="$version" -v a="$asset.zip" '$1 == v && $2 == a { print $3 }' "$dir/bun.sha256")
  if [[ -z $sum ]]; then
    echo "deploy/bun.sha256 has no checksum for Bun $version ($asset). Add it from the release's SHASUMS256.txt." >&2
    exit 1
  fi
  tmp=$(mktemp -d)
  zip=$tmp/$asset.zip
  curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v$version/$asset.zip" -o "$zip"
  if [[ $(sha256sum "$zip" | cut -d' ' -f1) != "$sum" ]]; then
    rm -rf "$tmp"
    echo "The Bun $version download does not match its checksum in deploy/bun.sha256. Stopped." >&2
    exit 1
  fi
  unzip -q "$zip" -d "$tmp"
  install -D -m 0755 "$tmp/$asset/bun" /opt/bun/bin/bun
  rm -rf "$tmp"
}
