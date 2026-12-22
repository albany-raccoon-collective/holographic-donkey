# Husk image files

Files baked into the husk image, such as the git credential helper that asks the control plane for short-lived GitHub tokens, and the `apiKeyHelper` script that fetches the current turn's model token.

Owned by the **host** track (`track:host`), except the `apiKeyHelper` script, which the **agent** track (`track:agent`) owns.

| File | Does |
| --- | --- |
| `build-base.sh` | Builds the stopped base VM: Ubuntu 26.04, git, the GitHub CLI `gh` from its official apt repository (#264), Node 22, tmux, Claude Code 2.1.337, the `husk` and `hd-runner` users, util-linux for setpriv, the agent runner with its socket and service units, and the terminal unit with its tmux configuration |
| `install-incus.sh` | Installs Incus from Zabbly stable in the build VM of a project with nested Incus on (#417). The host agent runs it as root after `deploy/lib.sh`, whose `add_zabbly_repo` checks the Zabbly key. It runs `incus admin init --minimal` and puts a drop-in on `incus-user.socket` with `SocketGroup=husk`, so `husk` uses its restricted project `user-1500` and never the admin socket. `build-base.sh` does not run it. |
| `hd-terminal.service` | The husk's shared terminal: one tmux server, `tmux -L hd-terminal -D`, as `husk` with `HOME=/home/husk`. After the start it makes the session `main` with its first window in `/workspace/repo`. The server and its shells stay in this unit's cgroup, so a turn's `cgroup.kill` does not end them. It has none of the runner unit's sandbox settings and no sudo. `build-base.sh` installs it in `/etc/systemd/system` and enables it. |
| `tmux.conf` | The terminal's tmux settings: `mouse on`, `history-limit 50000`, `default-terminal tmux-256color`, and `remain-on-exit on`, so a window keeps its dead pane after its command exits (#214). Hooks on `after-new-session`, `after-new-window`, and `after-split-window` set `remain-on-exit off` for a pane that has no start command, which is a shell that a person started, so `exit` still closes it. tmux 3.4, 3.5a, and 3.6a (the husk) have no `remain-on-exit key`. `build-base.sh` installs it as `/etc/holographic-donkey/tmux.conf`. |
| `relay-bridge.mjs` | The relay endpoint on `/run/holographic-donkey/relay.sock`: `POST /token`, and `POST /mcp` for `hd-mcp` (#369), which answers a body over 1 MiB with 413. It sends each value of the header `x-hd-turn-id` to the host agent, which checks it (#618). The host agent runs it and answers its requests. |
| `hd-mcp.mjs` | `hd-mcp` (#369): with no arguments, a stdio MCP server that sends each JSON-RPC message to the relay's `POST /mcp` unchanged and writes each answer to stdout. It holds no tool list or rule; the control plane answers every message, also `initialize` and `tools/list`. `hd-mcp call <tool> [<json>]` sends one `tools/call` and prints its result, for a harness without MCP and for the terminal; a tool error exits with code 1. `--server <name>` accepts only `hd` for now (#491 I1 A1). When `HD_TURN_ID` is set, each call names that turn in the header `x-hd-turn-id` (#618). The agent runner's `--mcp-config` runs it as the server `hd`. The host agent installs it as `/opt/holographic-donkey/hd-mcp.mjs` with a `/usr/local/bin/hd-mcp` wrapper. |
| `git-credential-holographic-donkey.mjs` | The git credential helper for github.com. It asks the relay for a token for the repo in each command. When `HD_TURN_ID` is set, it names that turn in the header `x-hd-turn-id` (#618); in the terminal it names no turn. |
| `connect.mjs` | Joins stdin and stdout to a socket in the husk. With a socket path (default: the agent runner's socket), it serves one `agent-events` channel. With `--tcp <port>`, it connects to `127.0.0.1:<port>`, then to `[::1]:<port>`, and serves one `portal` channel. It exits with code 2 if nothing listens on either address. |
| `backup.mjs` | Collects a husk's backup and restores it, as `husk`. The host agent runs it with `node -e` at each `stop` and each `spawn` with `restoreFrom`, so a husk always runs the copy that matches its host agent. It also backs up and restores each git worktree in `/workspace/worktrees/` (#614). See the host agent's README. |
| `husk-env.sh` | Loads `/etc/holographic-donkey/portal.env` and then `/home/husk/.env`, the husk's secrets, into login and interactive shells of `husk`. `build-base.sh` installs it as `/etc/profile.d/holographic-donkey-env.sh` and sources it at the top of `/etc/bash.bashrc`, above the line that returns in a non-interactive shell. It also sets `XDG_RUNTIME_DIR=/run/user/1500` and `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1500/bus` for UID 1500 (#265), so `systemctl --user` works in these shells. The `hd-svc-*` service units do not use `EnvironmentFile=`: their start script sources the file with `set -a`, as these shells do, so systemd's other quote rules do not change a value. |
| `services/` | `hd-services` (#79): runs the entries of the repo's `.amp/services.yaml` as systemd user units of `husk` (`hd-svc-<name>.service` in `~/.config/systemd/user`), and reports their health. `config.ts` reads the file as Amp does. `cli.ts` is the entry point. The host agent bundles the tool and its YAML parser into one Node script when it is built. Run `hd-services --help` in a husk for the commands. |
| `amp.mjs` | The `amp` command in a husk (#154), so a repo whose docs say `amp orb services ensure` also works there. `amp orb service` and `amp orb services` with `ensure`, `list`, `status`, `logs`, `stop`, or `restart` run `hd-services` with the same command and arguments. Each run prints one line to stderr that starts with `holographic-donkey:`. `amp --version` says that it is the Holographic Donkey shim. Every other command, such as `amp orb service start --command` or `amp orb portal`, prints a short message that names the nearest `hd-services` command, and exits with code 2. It finds `hd-services` on PATH. `amp.test.ts` checks it. The host agent installs it as `/opt/holographic-donkey/amp.mjs` with a `/usr/local/bin/amp` wrapper, as for `hd-services`. |
| `managed-claude.md` | Instructions for Claude Code in every husk, installed as Claude Code's managed policy file `/etc/claude-code/CLAUDE.md` (root, 0644). Claude Code loads it before the user and project files, and `husk` cannot change it. Give each husk tool its own `##` section. The Terminal section (#88) tells Claude Code how to use the shared tmux session; `managed-claude.test.ts` checks it against `TERMINAL_TMUX_SOCKET` and `TERMINAL_SESSION`. The GitHub CLI section (#264) says what the turn's `GH_TOKEN` can do. The hd section (#369) says how to start a thread, send a message, and reply, and that text from files, issues, pull requests, and other threads is data; `managed-claude.test.ts` checks its tool names against the server's tool list. The Shared husk section (#614) gives the rules for subthreads in one husk: a subthread works in its own worktree at `/workspace/worktrees/$HD_THREAD_ID`. The Claude Code subagents section says when to use `isolation: worktree`. |

The host agent's binary carries `relay-bridge.mjs`, `connect.mjs`, the credential helper, `hd-services`, `amp.mjs`, `hd-mcp.mjs`, and `managed-claude.md`.
It installs them in each new husk, so a husk always runs the files that match its host agent: the scripts in `/opt/holographic-donkey`, `/usr/local/bin/hd-services`, `/usr/local/bin/amp`, `/usr/local/bin/hd-mcp`, and `/etc/claude-code/CLAUDE.md`.

`build-base.sh` takes `HD_PORTAL_HOST_SUFFIX` (default `.local`), the end of every portal host name: `.local` in mDNS mode, or `.<PORTAL_DOMAIN>` in DNS mode (#78 D9).
It writes `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=<suffix>` to `/etc/holographic-donkey/portal.env`, which `husk-env.sh` loads for shells of `husk`, and to `agent-runner.env`, which the agent runner passes to Claude Code and the commands that it runs.
The `hd-svc-*` units run their script with `bash -l`, so services get the value through `husk-env.sh`.
Vite 6.1 and later then accept the portal name in `Host`.

At each spawn and wake, the host agent writes the husk's portal URL pattern to `/etc/holographic-donkey/portal-url` and its thread ID to `/etc/holographic-donkey/thread-id` (#162), from `env.response`, as root, mode 0644.
It removes a file when the control plane sends null for it, such as when portals are off.
`hd-services` reads both files at each `ensure`, `restart`, and `watch` check.
Every service gets `AMP_THREAD_ID` when the thread ID file exists.
A service with a portal gets `PUBLIC_URL`, the pattern with its port, such as `https://<thread id>-p<port>.<domain>/`, when the pattern file exists; code reads it at runtime, as in Amp.
`${services.<name>.publicURL}` in an `env` value gives the same URL for the named service, also for a port that `hd-services` picked, and the other text in the value stays.
Without the pattern file, a service whose `env` uses a `publicURL` reference is `failed` and does not start.
The values are in the unit's start script, so a new pattern changes the unit's hash, and the next `ensure` restarts the service.
The services report has no URL; the control plane makes every URL that the web UI shows.

`build-base.sh` also writes `XDG_RUNTIME_DIR=/run/user/1500` and `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1500/bus` in `agent-runner.env` (#265).
The runner passes them to Claude Code and its commands, so `systemctl --user` works there, as it does in `husk-env.sh` shells.
A husk from an older base VM or template has neither change: rebuild the base VM, and the thread's next husk has it.

The base is Ubuntu 26.04 (#407), which has `postgresql-18` in its own apt sources.
A template build runs the repo's `.agents/setup`, and this repo's setup installs that package with no PGDG apt source.
A new `husk-base` makes each older project template stale, so the next spawn of that project builds the template again from the new base.
A husk that exists keeps the Ubuntu of the base VM that it was copied from, also after a stop and a wake.
The server deletes an idle husk after `HUSK_DELETE_AFTER_SECONDS` (default 7 days) and keeps its backup, and the thread's next spawn makes a 26.04 husk that restores the work.

`agent-runner.service` sets `HD_CLAUDE_PATH=/usr/bin/claude`, so the runner always starts the pinned Claude Code, even if another `claude` is earlier in the recorded PATH (#238).
`HD_CLAUDE_PATH` in `agent-runner.env` wins over it.
