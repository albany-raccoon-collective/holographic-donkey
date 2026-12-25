# Host agent Incus tests

The real Incus tests of the host agent are opt-in.
[README.md](README.md#tests) says how to run them.
Each section below describes one test, in the order they run.
The tests are in two groups that share no state (#433).
Group a is Spawn, Workspace of an older base VM, Nested Incus, Memory reclaim, Terminal, Turn survival, Turn window, and Runner unit check in a build.
Group b is Template build, Stop and restore, Setup secrets, Services, Running count, and Runner hardening.
`HD_INCUS_KIND` (`vm` or `container`, default `vm`) is the kind of the base and of every husk (#56).
Nested Incus and Memory reclaim run only with `vm`.
A container host forbids nesting, and a container has no guest page cache to reclaim.
With two projects, the groups run at the same time, one in each project.
After each test, an `afterEach` hook deletes the husks and templates that the test made, also when it failed (#462).
So each test starts with only the base VM, and no test uses a husk or template of an earlier test.

## Spawn, access, and secrets

It spawns a husk from the template, runs `exec`, checks the git credential helper (read for a fetch, write only for a push, refused for another repo), that `husk` has no sudo, and the socket owners, opens an `agent-events` channel to the runner, sends `tools/list` through `hd-mcp` as `husk` while the turn runs and checks that the fake control plane got it with the husk's ID and the turn's ID (#369), opens `portal` channels to HTTP servers that `husk` runs on `127.0.0.1` and on `::1` and checks that `connect.mjs` runs as `husk`, checks that a port where nothing listens closes its channel with a reason, checks that a login shell of `husk` has `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS` (set `HD_PORTAL_HOST_SUFFIX` if the base VM was built with another suffix), checks that Claude Code runs as `husk` with no capabilities and that `husk` cannot open the runner socket, pauses and wakes the husk with a tmux process running, and deletes it.
It checks that `/usr/bin/claude --version` gives the version that `build-base.sh` pins, and that the runner has `HD_CLAUDE_PATH=/usr/bin/claude` (#238).
It checks that `/workspace` is `root:root 755` and holds only `repo` and `worktrees`, both `husk:husk`, and that `husk` cannot move the repo, delete the worktrees directory, or make a link in `/workspace` (#653).
It also spawns the husk with test secrets and checks that `/home/husk/.env` is `husk:husk` 0600, that `hd-runner` cannot read it, that login and interactive bash shells of `husk` and a systemd unit with `EnvironmentFile=` read each value back exactly, and that a secret removed while the husk is paused is gone after the wake.

## Workspace of an older base VM

For #653, it makes a husk from the base VM with no spawn job.
It checks that the base VM has `/workspace` as `root:root 755`, and `repo` and `worktrees` as `husk:husk 755`.
Then it gives the layout of an older base VM: `/workspace` is `husk:husk`, with no `worktrees` directory.
It runs `installHuskFiles`, and checks that `/workspace` is `root:root 755` and that `repo` and a new `worktrees` are `husk:husk 755`.
Then it gives `/workspace` to `husk` again, and `husk` replaces the worktrees directory, and then the repo, with a link to `/etc`.
Each time, it checks that `installHuskFiles` fails and names the link, that `/etc` did not change, and that `/workspace` is `root:root 755`.

## Template build

It runs `build-template` jobs for this repo: it checks the template's limits, that a husk from it has the Bun that `.agents/setup` installs, that the recorded `PATH` file is root's and `husk` cannot change it, and that a stand-in for Claude Code started by the runner finds `bun` by name in a non-interactive shell (#226) and gets `running` from `systemctl --user is-system-running` in `sh` (#265), that a second build at another commit replaces the first, that `templates.prune` of a deleted project deletes that project's template while a spawn copies it, and the spawn succeeds, and that a spawn from a template of another base VM fails with `no-template`.
The stand-in also checks that its `PATH` is the recorded file and that the runner logged no fallback `PATH`, and the test checks that the build's write script replaces a file, a folder, or a link at the recorded `PATH` file with a `root:root 644` file (#238).
The planted file starts as `husk:husk 600`, so the check shows that the script sets the owner and the mode.
It also plants a link at `agent-path.new` to a file in husk's home, and checks that the target does not change and that `agent-path` ends as a regular file.
It checks that the husk has Ubuntu's own Postgres 18 from setup, and no PGDG apt source (#407).
It keeps at most three VMs.

## Stop and restore

It stops a husk with an unpushed commit, an uncommitted change, an untracked file, a session file, a file in `.amp/in/orb-backup/`, and symlinks out of the repo.
It checks that the project's memory usage counts 256 MiB for the stopped husk and the full size again after the wake, and that `.agents/resume` ran as `husk` and did not hold the wake past about 10 s.
A second `stop` of the stopped husk must keep the saved `user.hd.size`.
It also stops a git worktree in `/workspace/worktrees/wt1` with an unpushed commit on its own branch and an untracked file.
Then it deletes the husk with `keepBackup`, spawns the next husk with `restoreFrom`, and checks that all five come back on the same branch, with `restored: true`.
It checks that the worktree comes back with its branch, commit, and untracked file, in a `/workspace` that is `root:root 755` (#653).
Last, it checks that a wake that Incus refuses for lack of quota fails with `no-capacity` and leaves the husk stopped and shrunk.

## Setup secrets

It builds a template whose `.agents/setup` writes a test secret to a file, prints it, and copies the env to `/home/husk/.env`: it checks that no process on the host has the value in its arguments while setup runs, that the log has the value only masked, that a copy of the template has the value in the file and has no `/home/husk/.env`, `setup.env`, or the `hd-svc-*` unit that setup wrote, and that a rebuild with a higher `secretsVersion` gets a new name and deletes the older template.
It keeps at most three VMs.

## Nested Incus

For #417, it builds a template of a project with `nestedIncus` on, with a stand-in `.agents/setup` that records `incus version`, and checks that the name ends in `-n` and that setup saw Incus.
It spawns a 2 CPU, 3 GiB husk from the template.
In a copy of the runner unit's sandbox, as `husk` through `setpriv` with no supplementary groups, as Claude Code runs, it launches a 1 CPU, 1 GiB `images:ubuntu/26.04` VM, waits until `incus exec` works, and deletes it.
It checks that the VM is in `husk`'s restricted project `user-1500`, and that the host project's memory usage does not change, so the test VM uses the husk's own size.
The host needs nested KVM.

## Memory reclaim

For #156, it spawns a 4 GiB husk, checks that the guest has free-page reporting (bit 5 of the balloon features), fills its cache with a 3000 MiB file, and pauses it with and without `reclaim`.
It checks that the guest has more than 3 GiB free after `reclaim`, and that the paused VM then holds less than 2 GiB.
It logs the memory that Incus reports for each paused VM and the time of this repo's `bun run typecheck` before and after each wake.

## Services

It spawns a husk whose repo has a `.amp/services.yaml` with four services.
With no command, `web` and `idle` become `ready`, and `crash`, which exits with code 3, becomes `failed` with its exit code, while the spawn succeeds.
The test checks that `web` runs in `user@1500.service`, that a secret and an `env` value with quotes, `$`, a backslash, and spaces reach a service unchanged, and that `/etc/claude-code/CLAUDE.md` is `root:root 644`.
In a copy of the runner unit's sandbox, as `husk` through `setpriv`, it reads the file, cannot write it, and restarts `web` with `hd-services`.
After a pause and wake, and after a stop and start, the services are `ready` again, except one that `hd-services stop` stopped.

## Terminal

It opens `terminal` channels to a husk: it checks that typed input runs in the shell, that `systemctl --user is-system-running` in the shell says `running` (#265), that `tmux list-clients` shows the open's size and then the resize's size, that each pane is `husk`'s and in `hd-terminal.service`, that two channels share the session, that output over the credit window waits for credit and then arrives, that `exit` in the last window closes the channels and a new open gets a new `main` in the unit, and that a pause closes the channel with `The husk paused.` and the windows are back after the wake.

## Turn survival across a dropped host connection

It spawns a husk with a stand-in script for Claude Code, starts a turn, and drops the host connection after two events (#305).
While the host connection is down, the turn prints two more events to the runner's disk buffer.
After the host reconnects, the test opens a new `agent-events` channel with `turn.resume` from sequence number 2 and checks that events 3 and 4 replay in order, that event 5 and `turn.ended` arrive live, and that `turn.ack` removes the stored event files from `/var/lib/hd-runner/events`.
It then starts a second turn that completes while the host connection is down, and checks that `turn.resume` replays its missed events before `turn.ended` and cleans up after `turn.ack`.

## Turn window

For #508, it spawns a husk and replaces Claude Code with a stand-in that the runner starts.
The stand-in opens a window in `main` of the shared tmux session, as `managed-claude.md` tells Claude Code to do, and writes the window's process ID.
In the first turn, the stand-in ends by itself.
In the second turn, the stand-in and a control process in the turn's cgroup ignore `SIGTERM`, and the turn gets `turn.stop`.
Only the `cgroup.kill` of the runner ends them.
The test checks that the first turn is `completed` and the second is `cancelled`.
It waits until the runner has killed and removed the turn's cgroup, and checks that the control process is gone.
Then it checks that the processes of both windows still run in `hd-terminal.service`, and that `tmux list-windows` still lists both windows with their process IDs.
After the test, it removes the stand-in from the runner's env file and restarts the runner.

## Running count

For #408, it starts with only the base VM, so the base VM and two copies fit the project's disk limit.
It makes two husks without spawn jobs, pauses one, and starts the host agent with a running count of 1.
Its driver also lists a third husk with no VM as running, so two husks count as awake.
Then a wake of the paused husk and a spawn fail with `no-capacity`, the paused VM stays `Frozen`, and the spawn makes no VM.
After a pause job of a running husk, the wake of the paused husk succeeds.

## Runner hardening

For #56 D3, it spawns a husk.
It checks that `agent-runner.service` has `NoNewPrivileges`, `ProtectKernelTunables`, and `ProtectControlGroups` set to `yes`.
It checks that the last entry of `DropInPaths` is the hardening drop-in, and that the runner has `NoNewPrivs: 1`.
In a container, it also checks that the LXC drop-in `zzz-lxc-service.conf` is in `DropInPaths`.
So the test shows that the hardening drop-in wins over the LXC drop-in.
Then it adds a probe drop-in and restarts the unit.
The probe is an `ExecStartPre` that becomes uid 0 with `setpriv`, through the unit's `CAP_SETUID`.
The probe checks that it is uid 0 with `NoNewPrivs: 1`.
It checks that it cannot do these things:
- `mknod` a block device, or find a block device in `/dev`.
- Write `/proc/sys/vm/swappiness`, or open `/sys/power/state` for writing.
- Make a cgroup in `system.slice`, or write `/etc`.

In a container, the test spawns a second husk.
It checks that both husks have `security.idmap.isolated=true`, and that their `volatile.idmap.current` values differ.

## Runner unit check in a build

For #56 D3, it runs two builds whose `.agents/setup` deletes the hardening drop-in, or adds a drop-in with `NoNewPrivileges=no`.
It checks that each build fails with a reason that names the property, and that the build instance is gone.
