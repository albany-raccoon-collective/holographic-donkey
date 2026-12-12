# Host agent

Runs on each husk host, connects out to the control plane, and drives Incus there: creating, pausing, waking, and deleting husk VMs, building each project's template, cloning the project's repo, and carrying terminal, portal, and agent event streams back. Compiled to one binary with Bun.

Owned by the **host** track (`track:host`). See [PLAN.md](../../PLAN.md#phase-2-core-four-tracks).

## Commands

```sh
bun run build                     # dist/host-agent, one binary with the husk scripts inside
host-agent run --url wss://<control plane>:<HUSK_LISTEN port>/hosts/connect \
  --host-id chocolate --host-token-file /etc/holographic-donkey/host-token --project ci-vms \
  --base husk-base
```

`run` connects to the control plane's `HUSK_LISTEN` port at `/hosts/connect`, with `Authorization: Bearer <host token>` and no `Origin` header. The host token is the one `hd host add` printed; keep it in a file with mode 600, which `run` checks. `run` refuses a URL that is not `wss://`, and never logs the token. `run` keeps job IDs and unacked results in `--state-dir` (default `/var/lib/holographic-donkey`), so a restart never runs a job twice.

## Stop, backup, restore, and resume

- `pause`: first, the host agent gives the guest's file cache back to the host (#156). It runs `sync`, `drop_caches=3`, and `compact_memory` as root in the guest, with a 30 s timeout. Then it waits 5 s for each GiB of `limits.memory`, at most 20 s, while the guest reports the free pages through the balloon device (Incus 7.6 and later turn this on for each VM). Then it pauses the VM. A paused 4 GiB husk then holds about 0.6 GiB instead of about 4 GiB. If the drop fails, the host agent logs it and pauses all the same. The pause that a failed wake does as a fallback does not drop the cache.
- `stop`: if the husk is paused, the host agent resumes it. It writes the backup, stops the relay, runs `sync` in the guest, and stops the VM with `incus stop --force`. Then it saves the husk's `limits.cpu` and `limits.memory` in the instance config key `user.hd.size`, and sets `limits.memory=256MiB` and `limits.cpu=1`. A stop of a stopped husk writes no backup (`backup: null`) and only makes sure of the shrink. It never saves the shrunk size over the saved size.
- `wake` of a stopped husk: after `env.request`, the host agent sets the saved size back, and then runs `incus start`. If Incus refuses the size for the project quota (`Reached maximum aggregate value`), the job fails with `no-capacity`, and the husk stays stopped and shrunk. Any other error fails the job with its own message, because the control plane waits for room after `no-capacity`.
- The backup is one file per husk in `<state dir>/backups/`, mode 0600, named from a SHA-256 of the husk ID. Each stop replaces it. `husk/backup.mjs` collects the parts in the husk as `husk`: a `git bundle` of the commits that no remote branch has (`HEAD --branches --not --remotes`), the checked-out branch and commit, a binary diff of the uncommitted changes (staged and not staged), a binary diff of the untracked files that git does not ignore, the regular files in `/home/husk/.claude/projects/-workspace-repo/`, and the regular files in `.amp/in/orb-backup/`. The host agent reads each part as `husk`, and stops at one byte over the size that the husk gave.
- The limit is `HD_BACKUP_LIMIT_MIB` MiB (default 100), which `run` passes as `backupLimitBytes`. `run` does not start if the value is not a whole number from 1 to 1024. The upper bound is 1024 because `husk/backup.mjs` refuses a restore input over 1 GiB, and the host agent and the husk both read the whole file into memory. `hd-setup install --backup-limit-mib <n>` sets the value; see [deploy/README.md](../../deploy/README.md#backup-size-limit).
- Each kept backup uses host disk up to the limit. Over the limit, the host agent drops `untracked`, then `orb-backup`, and lists them in `dropped`. It never drops the git parts or the session; if they alone are over the limit, the stop fails and the VM keeps running with its full memory. The control plane tries the stop again at each pass of its sweeper. To fix it, raise the limit.
- `spawn` with `restoreFrom`: after the clone, the host agent restores the backup as `husk` with `husk/backup.mjs`, and then deletes the file. If the bundle or the commit needs commits that the clone does not have, such as a branch pushed after the template build, it fetches every branch of `origin`. The token relay does not run yet, so the fetch uses the clone's token, which goes on stdin and to git in `GIT_CONFIG_*` variables, as in the clone. With no backup file, it reports `restored: false`. If the restore step fails, the spawn fails with `restore-failed`, and the host agent keeps the backup file, so the control plane can try again with a new husk. Other spawn failures, such as a failed clone, keep their own codes.
- `delete` removes the husk's backup unless `keepBackup` is true. Without `keepBackup`, it succeeds also for a husk that does not exist, and removes the backup. With `keepBackup`, such a husk fails with `husk-not-found`.
- `.agents/resume` runs as `husk` from `/workspace/repo` at the end of each spawn (after the clone, the restore, and `~/.env`) and each wake of a husk that did not run. It runs in its own session. The host agent waits up to 10 s, then lets it run on. Its output goes to `/home/husk/.cache/holographic-donkey/resume.log`. A resume script that does not start is logged, and does not fail the job.

A backup comes from a husk, so the host agent and `backup.mjs` treat it as untrusted. The script does not back up symlinks in the session and `orb-backup` directories, and skips a directory there that is a symlink. A symlink in the repo goes into the diff only as a link, and git does not read through it. At restore, git refuses to apply a diff through a symlink or out of the repo. The session and `orb-backup` files go into a new directory, which then replaces the target. The script refuses a bad path, such as one with `..`, and a directory on the way that is a symlink.

Build the base VM with [`husk/build-base.sh`](../../husk/build-base.sh).

## Terminal

A `terminal` channel attaches to the shared tmux session of `hd-terminal.service` in the husk (#77).

- The husk must be `running`. The host agent first checks, as `husk`, that the husk has `/etc/systemd/system/hd-terminal.service` and that `tmux -L hd-terminal -N list-sessions` answers. A husk from a template without the unit gets a reason that says to start a new thread. A server that does not answer gets a reason that names the unit.
- Then it runs `incus exec -t` as `husk` (UID 1500) with `TERM=xterm-256color` in `/workspace/repo`, inside a Bun PTY with the open's `cols` and `rows`: `tmux -L hd-terminal -N new-session -A -s <session> -c /workspace/repo`. If a person closed the last shell, this makes the session again in the unit's server. `-N` never starts a tmux server outside the unit.
- `terminal.resize` sets the size of the channel's PTY. Credit for input goes back once the PTY has the bytes.
- A Bun PTY reads its output at once and cannot stop. So when the channel waits for credit and 64 KiB of output waits in the host agent, the host agent stops `incus exec` with SIGSTOP, and continues it when it reads again. tmux in the husk then waits too, and sends a redraw later. On the `orb-vms` Incus server, a pause of 20 s worked, and after a pause of 30 s `incus exec` ended with exit code 1 when it continued, also with no output waiting. Then the channel closes with a reason that says the browser did not read its output for too long, and a new open attaches to the same session.
- When `incus exec` ends, the channel closes with `The terminal ended: tmux exited with code <n>.`, such as after `exit` in the last window. A `pause`, `stop`, or `delete` job closes terminal channels as it closes every other channel of the husk (see below).

## Templates

`run` builds each project's template when the control plane sends a `build-template` job. There is no separate command.

- One build runs at a time on each host. The others wait.
- The build copies the base VM (`--base` or `HD_BASE_VM`, default `husk-base`) at 2 CPUs, 4 GiB, and 10 GiB, and installs the husk scripts.
- It asks for the clone token with `token.request`, with the build job's ID in `huskId`. The token goes to the clone on stdin only, never in the job, a log, or a command's arguments. The clone is put at `baseCommit` on the base branch.
- It asks for the project's secrets with `env.request`, with the build job's ID in `huskId`. If that fails, the build fails, and the error names the step. It writes the entries with `formatEnvFile()` to `/run/holographic-donkey/setup.env` (root, 0600, text on stdin).
- It runs `.agents/setup` as root with `HOME=/home/husk` (the `husk` user has no sudo), and gives `husk` back its home and the repo. A wrapper exports the entries of `setup.env`, deletes the file, then starts setup, so the values are never in a command's arguments or in `incus exec --env`.
- Setup can print a value. The host agent replaces each value, and each line of a value with more than one line, with `[secret NAME]` in setup's output before the output goes to the log or to an error. A value that setup changed, such as in base64, is not found (#91).
- Before and after setup, it compares `agent-runner.service`, `agent-runner.socket`, `hd-api-key-helper`, `hd-terminal.service`, `tmux.conf`, and the scripts in `/opt/holographic-donkey` with the host agent's copies of the files in `husk/`. If one differs, the build fails, and the reason names the file.
- After setup, it records the `PATH` for Claude Code (#226). Setup often adds a tool's folder to `PATH` only in `~/.bashrc`, which Claude Code's non-interactive shells do not read. The host agent runs `bash -ilc` as `husk` with a 30 s timeout, and takes only the `PATH` between two marks, so text that the rc files print is ignored. It keeps the `PATH` only if it is absolute folders separated by `:`, with no control characters, and at most 8192 characters (`parseAgentPath()` in `packages/agent-runner`). It writes it to `/etc/holographic-donkey/agent-path`, root's, mode 0644, in a root-owned 0755 folder, so `husk` cannot change it. If the shell fails, times out, or prints no valid `PATH`, the host agent logs it, deletes the file, and the build goes on; the agent runner then uses its fallback `PATH`.
- Before the save, it deletes `/run/holographic-donkey/setup.env` and `/home/husk/.env`, so the template has no env file. A husk gets its own `~/.env` at spawn.
- It stops the VM and keeps it as the template, named `tpl-<8 hex of a hash of the project ID>-<12 hex of the commit>-s<secretsVersion>`, with `limits.cpu=1` and `limits.memory=256MiB`. The template keeps the project ID in `user.hd.template-project` and the base VM's `volatile.uuid` in `user.hd.base-uuid`.
- Only after the save, it deletes the project's older templates. A delete waits until no spawn copies the template, and a spawn that starts during the delete fails with `no-template`.
- A failed build deletes its VM and saves no template. A build VM that a host agent restart left is deleted at the next build.
- On `templates.prune` (#209), the host agent deletes every template of each named project, and no other template. It never deletes a template because its project is missing from the list. The prune runs under the build lock, so a build of a project that was deleted during the build saves its template first, and the prune then deletes it. A delete waits until no spawn copies the template. A failed delete is logged and does not stop the other deletes; the next `templates.prune` tries again.

A `spawn` fails with `no-template` if its template does not exist. If a build made the template from another base VM than the current one, such as before `husk-base` was rebuilt, the spawn also fails with `no-template` and deletes the template.

## Modules

| File | Does |
| --- | --- |
| `agent.ts` | The protocol side: register, capacity, heartbeats, jobs run once per job ID, husk state reports, the token relay, and `agent-events`, `terminal`, and `portal` channels |
| `driver.ts` | The driver interface, and the local process and PTY wrappers that the Incus driver uses |
| `connection.ts` | The WebSocket transport, and reconnecting with backoff |
| `job-store.ts` | Job IDs and results on disk, kept 24 hours after `job.ack` |
| `incus.ts` | The Incus driver: `incus copy` of a stopped template, waiting for `incus exec`, pause, resume, `delete -f`, the template methods, and API calls with `?project=`. Every name it passes to `incus` is a checked instance name after `--`. Capacity is the project's limits less its usage; with no project disk limit, disk is the real size and free space of the default profile's root pool. |
| `template.ts` | Builds a project's template from a `build-template` job, and names templates |
| `lifecycle.ts` | The backup file of a stop, the restore of a spawn with `restoreFrom`, and `.agents/resume` |
| `husk-files.ts` | Installs the scripts from `husk/` and the managed `CLAUDE.md` in each new husk, turns on linger for `husk`, clones the repo with a throwaway token, and writes the husk's env file |
| `bundle.ts` | A Bun macro that bundles `husk/services/cli.ts` (`hd-services`) into one Node script when the host agent is built |
| `fake-driver.ts` | A driver whose husks live in memory, for tests |

## In-husk interface

Agreed on #25:

- The token relay is HTTP on `/run/holographic-donkey/relay.sock`, owned by `husk`, mode 0600. `POST /token` takes the `request` field of `TokenRequestSchema` without a `huskId`, and answers with the `response` field of `TokenResponseSchema`: 200 when `ok`, 403 for `no-active-turn` and `repo-not-allowed`, 503 for `unavailable`, 400 for a bad request. The host agent runs `husk/relay-bridge.mjs` in each running husk as root, so it adds the husk's ID itself.
- The agent runner listens on `/run/holographic-donkey/agent-runner.sock`, which systemd creates for it (`agent-runner.socket`), owned by `hd-runner`, mode 0600. `/run/holographic-donkey` is root:root 0755 through tmpfiles.d. The host agent connects to it as root, one connection per `agent-events` channel, and passes bytes through unchanged. It takes the runner's output only as fast as the control plane grants credit.
- The repo is cloned to `/workspace/repo`, owned by `husk`. `exec` jobs run there as `husk`.
- The husk's secrets (#80) are in `/home/husk/.env` (`HUSK_ENV_PATH`), owned by `husk`, mode 0600, in the `formatEnvFile()` format. The host agent gets them with `env.request` and writes the file as `husk`, with the text on stdin and a rename from a temporary file in the same directory. In a `spawn`, it writes the file after the clone and before the token relay starts. In a `wake`, it sends `env.request` before the VM starts, so a failed request fails the job and the husk stays paused or stopped; it writes the file once the VM runs. A `wake` of a husk that runs already, such as after a host agent restart during a wake, does not start the VM again but writes the file again. If a wake fails after the VM runs, the host agent removes the old file as root; if that fails, it pauses the VM, and then stops it with `incus stop --force`, and the state reason says which. The write and the remove time out after 30 s. With no entries, the file has only its header, so a removed secret leaves the husk. The host agent skips reserved names. Values never go into a job result, a log, a command's arguments, or an error message.
- Each `portal` channel is one TCP connection to a port in the husk (#78 D4). The host agent runs `node /opt/holographic-donkey/connect.mjs --tcp <port>` as `husk` with `incus exec`, because code in the husk listens on the port. The script connects to `127.0.0.1:<port>`, then to `[::1]:<port>` if nothing listens on IPv4. The host agent passes bytes through unchanged, with the same credit rules as `agent-events`. A channel for a husk that is not running closes at once with `husk <id> is not running`, and starts no process. If nothing listens on either address, the channel closes with `Nothing listens on port <port> in husk <id>.` When the server closes the connection, the channel closes with `The server on port <port> in husk <id> closed the connection.` The control plane limits the number of open channels for each husk (#78 D4); the host agent does not.
- When a `pause`, `stop`, or `delete` job starts, the host agent closes every open channel of the husk (`agent-events`, `portal`, and `terminal`), and kills each channel's process or PTY in the husk (#174). The `stream.close` reason names the action: `HUSK_PAUSED_REASON` and `HUSK_STOPPED_REASON` from `packages/protocol`, or the host agent's `HUSK_DELETED_CHANNEL_REASON` (`The husk was deleted.`). Until the job ends, a new channel for the husk closes at once with the same reason and starts no process. So no channel is open during the `reclaim` of a `pause`, the backup of a `stop`, or while the driver acts. After a wake, the control plane opens new channels.

## Services

Each husk runs the services of its repo's `.amp/services.yaml` with `hd-services` (`husk/services/`, #79). Services are systemd user units of `husk`, so they keep running through a pause and come back after a stop and start.

- At spawn, the host agent installs `/opt/holographic-donkey/hd-services.mjs`, `/usr/local/bin/hd-services`, and the managed `/etc/claude-code/CLAUDE.md`. It runs `loginctl enable-linger husk`, and waits up to 10 s for husk's user manager. Spawn does this, not `build-base.sh`, so a template from an older base VM also works.
- After each spawn and each wake of a `stopped` husk, after `~/.env` and `.agents/resume`, it runs `hd-services ensure --boot --json` as `husk`, with a 120 s timeout. `--boot` does not start a service that `hd-services stop` stopped. A failure is logged and does not fail the job. A wake from `paused` runs nothing.
- It runs `hd-services watch` as `husk` in each running husk, and starts it again 5 s after it exits. Each line is a report. The host agent checks it with `ServicesReportSchema`, and drops a bad line or a line over 256 KiB with a log entry. It sends `husk.services` at most once a second for each husk, with the latest report. It keeps the latest report of each husk, and sends it again after each `register.accepted`. It forgets the report when the husk stops or is deleted, and takes no report from a husk that is not running.
- A unit runs `/bin/bash -l` with a script that sources `~/.env` with `set -a`, as the setup wrapper does, then sets `PORT` and the service's `env`, and runs the command. Units do not use `EnvironmentFile=`. They have `NoNewPrivileges=yes`, so a service cannot gain privileges through a setuid program.
- `build-template` deletes `hd-svc-*` units and their links in `/home/husk/.config/systemd/user`, and their start scripts in `/home/husk/.local/state/hd-services`, before the save, so a husk starts only the services of its own file.

## Secrets

Values never travel in a job: Redis keeps jobs, and the control plane resends them. The host agent asks for them with `env.request` over its own connection, and the relay never forwards that message, so code in a husk cannot ask for values.

## Tests

`bun test` runs the host agent against `FakeControlPlane` with the fake driver. The real Incus test is opt-in:

```sh
HD_MODEL_PROXY_URL=http://<control plane>:<HUSK_LISTEN port> husk/build-base.sh husk-base
cd apps/host-agent
HD_INCUS_PROJECT=ci-vms HD_INCUS_TEMPLATE=husk-base HD_TEST_GITHUB_TOKEN=<token> bun run test:incus
```

The tests, in the order they run:

1. It spawns a husk from the template, runs `exec`, checks the git credential helper (read for a fetch, write only for a push, refused for another repo), that `husk` has no sudo, and the socket owners, opens an `agent-events` channel to the runner, opens `portal` channels to HTTP servers that `husk` runs on `127.0.0.1` and on `::1` and checks that `connect.mjs` runs as `husk`, checks that a port where nothing listens closes its channel with a reason, checks that a login shell of `husk` has `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS` (set `HD_PORTAL_HOST_SUFFIX` if the base VM was built with another suffix), checks that Claude Code runs as `husk` with no capabilities and that `husk` cannot open the runner socket, pauses and wakes the husk with a tmux process running, and deletes it. It also spawns the husk with test secrets and checks that `/home/husk/.env` is `husk:husk` 0600, that `hd-runner` cannot read it, that login and interactive bash shells of `husk` and a systemd unit with `EnvironmentFile=` read each value back exactly, and that a secret removed while the husk is paused is gone after the wake.
2. It runs `build-template` jobs for this repo: it checks the template's limits, that a husk from it has the Bun that `.agents/setup` installs, that the recorded `PATH` file is root's and `husk` cannot change it, and that a stand-in for Claude Code started by the runner finds `bun` by name in a non-interactive shell (#226), that a second build at another commit replaces the first, that `templates.prune` of a deleted project deletes that project's template while a spawn copies it, and the spawn succeeds, and that a spawn from a template of another base VM fails with `no-template`. It keeps at most three VMs.
3. It stops a husk with an unpushed commit, an uncommitted change, an untracked file, a session file, a file in `.amp/in/orb-backup/`, and symlinks out of the repo. It checks that the project's memory usage counts 256 MiB for the stopped husk and the full size again after the wake, and that `.agents/resume` ran as `husk` and did not hold the wake past about 10 s. A second `stop` of the stopped husk must keep the saved `user.hd.size`. Then it deletes the husk with `keepBackup`, spawns the next husk with `restoreFrom`, and checks that all five come back on the same branch, with `restored: true`. Last, it checks that a wake that Incus refuses for lack of quota fails with `no-capacity` and leaves the husk stopped and shrunk.
4. It builds a template whose `.agents/setup` writes a test secret to a file, prints it, and copies the env to `/home/husk/.env`: it checks that no process on the host has the value in its arguments while setup runs, that the log has the value only masked, that a copy of the template has the value in the file and has no `/home/husk/.env`, `setup.env`, or the `hd-svc-*` unit that setup wrote, and that a rebuild with a higher `secretsVersion` gets a new name and deletes the older template. It keeps at most three VMs.
5. For #156, it spawns a 4 GiB husk, checks that the guest has free-page reporting (bit 5 of the balloon features), fills its cache with a 3000 MiB file, and pauses it with and without `reclaim`. It checks that the guest has more than 3 GiB free after `reclaim`, and that the paused VM then holds less than 2 GiB. It logs the memory that Incus reports for each paused VM and the time of this repo's `bun run typecheck` before and after each wake.
6. It spawns a husk whose repo has a `.amp/services.yaml` with four services. With no command, `web` and `idle` become `ready`, and `crash`, which exits with code 3, becomes `failed` with its exit code, while the spawn succeeds. The test checks that `web` runs in `user@1500.service`, that a secret and an `env` value with quotes, `$`, a backslash, and spaces reach a service unchanged, and that `/etc/claude-code/CLAUDE.md` is `root:root 644`. In a copy of the runner unit's sandbox, as `husk` through `setpriv`, it reads the file, cannot write it, and restarts `web` with `hd-services`. After a pause and wake, and after a stop and start, the services are `ready` again, except one that `hd-services stop` stopped.
7. It opens `terminal` channels to a husk: it checks that typed input runs in the shell, that `tmux list-clients` shows the open's size and then the resize's size, that each pane is `husk`'s and in `hd-terminal.service`, that two channels share the session, that output over the credit window waits for credit and then arrives, that `exit` in the last window closes the channels and a new open gets a new `main` in the unit, and that a pause closes the channel with `The husk paused.` and the windows are back after the wake.

Set `HD_INCUS_DISK_GIB` (default 10) for a smaller husk disk.
