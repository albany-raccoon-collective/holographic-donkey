# Host agent

Runs on each husk host, connects out to the control plane, and drives Incus there: creating, pausing, waking, and deleting husk VMs, building each project's template, cloning the project's repo, and carrying terminal, portal, and agent event streams back.
Compiled to one binary with Bun.

Owned by the **host** track (`track:host`).
See [PLAN.md](../../PLAN.md#phase-2-core-four-tracks).

## Commands

```sh
bun run build                     # dist/host-agent, one binary with the husk scripts inside
host-agent run --url wss://<control plane>:<HUSK_LISTEN port>/hosts/connect \
  --host-id chocolate --host-token-file /etc/holographic-donkey/host-token --project ci-vms \
  --base husk-base
```

`run` connects to the control plane's `HUSK_LISTEN` port at `/hosts/connect`, with `Authorization: Bearer <host token>` and no `Origin` header.
The host token is the one `hd host add` printed; keep it in a file with mode 600, which `run` checks.
`run` refuses a URL that is not `wss://`, and never logs the token.
`run` keeps job IDs and unacked results in `--state-dir` (default `/var/lib/holographic-donkey`), so a restart never runs a job twice.

## Lost Incus connection

When incusd restarts or is down, each `incus exec` exits with code 255 and an Incus error on stderr (#798, #800).
A command in a husk can also exit with 255, so the host agent reads the last line of stderr that is not empty too (`isIncusLost` in `driver.ts`).
It is a lost Incus connection only with exit code 255 and one of these lines:

- It starts with `Error: Lost connection to the event listener`.
- It starts with `Error: The incus daemon doesn't appear to be started`.
- It contains `connect: connection refused`, and `/1.0` or `unix.socket`.

Then:

- `exec` throws `IncusLostError`, whose message starts with `Incus lost the connection to husk H.`, and does not return exit code 255.
  The job fails with that message.
  The waits for the agent and the DNS after a start still retry.
- A process from `open` keeps the last 4 KiB of its stderr, and still sends its stderr on to the host agent's stderr.
  A terminal keeps the last 4 KiB of its PTY output, because `incus exec -t` writes its errors to the PTY.
- A channel whose process lost Incus, or whose terminal check lost Incus, closes with `INCUS_LOST_REASON`: `Incus lost the connection to husk H.`
  The host agent logs one line for each such close.

## Incus state drift

An `incusd` restart can start a frozen VM again while the host agent runs, with no job (#1038).
So the host agent reads `driver.list()` again on each capacity tick (60 s), and once after each `register.accepted`, before the first capacity report.
For each known husk whose Incus state differs, it sets the Incus state, sends `husk.state`, and logs one line with the old and the new state.
It changes only the states `running`, `paused`, and `stopped`, from and to.
It does not change a husk that had a lifecycle job (a lock) when the read started, or that took a lock while the list was read.
It does not change a VM that it does not know: the server reconcile handles that (#1029).
If the list read fails, such as when Incus lost its connection, it logs the error and changes nothing.
A husk that becomes `running` gets its token relay and services watcher; a husk that becomes `stopped` loses them.

## Container husks

`--instance-kind vm|container` or `HD_INSTANCE_KIND` sets what the host's husks are (#56 D1).
The default is `vm`.
`container` runs husks as unprivileged Incus system containers.
These containers share the host's kernel.
#56 gives the risk that a container host takes on.
`run` sends the kind in `register` as `instanceKind` (#56 D7).
`run` does not start if the value is not `vm` or `container`.

- Before it connects, a `container` host checks Incus (#56 D4, D5).
  If one check fails, `run` exits with code 1, and the error says what to change.
  - The project must have `restricted=true`.
  - The project must not have `restricted.containers.privilege=allow`.
  - The project must not have `restricted.containers.nesting=allow`.
  - The pool of the default profile's root disk must not use the `dir` driver, because `dir` does not limit a container's disk.
- Each copy of a container gets `security.idmap.isolated=true`, for a husk and for a build.
  So each husk has its own UID range (#56 D4).
- A container runs `incus exec` about 0.25 s after `incus start`.
  At that time, systemd and the network are not ready.
  So for a container, `spawn`, `wake`, and a build start also wait until `systemctl is-system-running --wait` prints `running` or `degraded`.
  This wait is inside the same 600 s limit as the wait for the agent (#853).
  If the agent answers only at the end of that limit, the host agent reads the state one time after it with `systemctl is-system-running` (no `--wait`, 5 s limit), so the timeout error always names the last state (#826).
  Then the DNS wait starts.
- After the wait for the agent (and for a container, for systemd), the host agent logs one line with the boot time: `husk <instance> booted in <seconds> s` (#853).
- If the boot wait of a VM runs out of time, the host agent logs the last 40 lines of `incus console --show-log` (10 s limit) with the instance name (#1163).
  It drops each line that matches `token|secret|key|password|authorization` (no case), removes control characters and values that look like a token, and cuts each line at 300 characters.
  A failed read is logged and does not change the job's result.
- If the boot wait of a `spawn` runs out of time, the host agent logs `husk <instance> boot timed out, trying again`, deletes the new VM, copies the template again, and starts it one time more (#1163).
  The second boot wait has the same 600 s limit (#1167), and the server waits 27 min for a spawn result.
  If it also runs out of time, the spawn fails with the boot error and `(tried two times)`.
  A `wake` is never started again, because its VM holds the husk's data.
- `pause` is a freeze, as for a VM (#56 D2).
  For a container, the reclaim of the page cache before a pause (#156) does nothing, because a container has no guest kernel.
- `stop`, the quota shrink, `exec`, and the channels work as for a VM.
- A template whose Incus type is not the host's kind is `stale` (#56 D9).
  A spawn from it fails with `no-template` and deletes it.
  Then the control plane builds a new one.
- A build fails before the copy if the base VM is not the host's kind.
  The error says to build the base again with `husk/build-base.sh --kind <kind>`.
- To build a container base, run `husk/build-base.sh --kind container`.
- A container host refuses a `build-template` or `spawn` job of a project with `nestedIncus: true` before the copy (#809 part 2).
  The job fails with `internal`, and the error says that the project has nested Incus on, that container husks cannot run it, and that only a VM host can build or run its husks.
  The scheduler places such a project only on a VM host (#809 part 1), so this is a second guard.

## Disk capacity

- The capacity report keeps a build reserve out of `diskGiB.free`, never below 0 (#768).
  The reserve is `HD_BUILD_RESERVE_GIB` GiB (default 12): the 10 GiB root disk of one build VM, plus 2 GiB for the cached image, which Incus counts in the project's `limits.disk`.
  It applies with a project disk limit and with the pool space when there is no limit.
  So the control plane places no husk in that room, and evicts a stopped husk first when a spawn needs it.
  A project template build and a `husk-base` rebuild do not check the capacity, so they can use the reserve.
  0 keeps no reserve, and `run` does not start if the value is not a whole number from 0 to 1024.
- With a project disk limit, `diskGiB.free` is the lower of `limit - usage` and the real free space of the root pool less a margin of 20 GiB (`POOL_MARGIN_GIB`), then less the build reserve (#779).
  A thin pool (btrfs, ZFS, a sparse loop file) can have less real free space than the quota leaves.
  `diskGiB.total` stays the limit.
  The margin does not cover the growth of running husks to their full size.
  If the pool read fails, the free disk is `limit - usage`, and the host agent logs the error at most once a minute.
  The free space of the host file system that holds a loop file is not in the report (#864).

## Git author

- In a `spawn`, after the clone, the host agent sets the husk user's global git `user.name` and `user.email` (#650).
  `user.name` is the `identity.login` of the `github` `read` token answer, the account that the husk pushes as.
  `user.email` is `<login>@users.noreply.github.com`, so no real email address goes into a husk.
  The values go to `git config --global` as arguments, without a shell.
  If the step fails, the spawn fails with the git error.
  The config stays as it was at the spawn, and husks that exist now get it at their next spawn.

## A project with no repo

A project can have no repo (#1032): `repo` and `baseBranch` are null in its jobs.

- A `spawn` asks for no clone token, clones nothing, and sets no git author.
  `/workspace/repo` stays the empty directory of the base VM, and the agent runner works there.
- The spawn installs `husk/managed-claude-no-repo.md` as the managed `CLAUDE.md`, and the empty root file `/opt/holographic-donkey/no-repo` (`HUSK_FILES.noRepoMarker`).
  The marker tells `husk/backup.mjs` and `husk/gh.mjs` that the husk has no repo.
  Only a spawn writes it, so a template never has it.
- A `build-template` job with no repo fails with `internal` and a message that starts with `project-has-no-repo:`, before the build VM is made.
  The control plane sends no such job; this is the second guard.
- A nested Incus refusal on a container host names the project ID in place of the repo.
- The backup and the restore of such a husk use no git: see the next section.

## Stop, backup, restore, and resume

- `pause`: first, the host agent gives the guest's file cache back to the host (#156).
  It runs `sync`, `drop_caches=3`, and `compact_memory` as root in the guest, with a 30 s timeout.
  Then it waits 5 s for each GiB of `limits.memory`, at most 20 s, while the guest reports the free pages through the balloon device (Incus 7.6 and later turn this on for each VM).
  Then it pauses the VM.
  A paused 4 GiB husk then holds about 0.6 GiB instead of about 4 GiB.
  If the drop fails, the host agent logs it and pauses all the same.
  The pause that a failed wake does as a fallback does not drop the cache.
- `stop`: if the husk is paused, the host agent resumes it.
  It writes the backup, stops the relay, runs `sync` in the guest, and stops the VM with `incus stop --force`.
  Then it saves the husk's `limits.cpu` and `limits.memory` in the instance config key `user.hd.size`, and sets `limits.memory=256MiB` and `limits.cpu=1`.
  A stop of a stopped husk writes no backup (`backup: null`) and only makes sure of the shrink.
  It never saves the shrunk size over the saved size.
- `wake` of a stopped husk: after `env.request`, the host agent sets the saved size back, and then runs `incus start`.
  If Incus refuses the size for the project quota (`Reached maximum aggregate value`), the job fails with `no-capacity`, and the husk stays stopped and shrunk.
  Any other error fails the job with its own message, because the control plane waits for room after `no-capacity`.
- `spawn`: if Incus refuses the `incus copy` for the project quota (`Reached maximum aggregate value`), the host agent deletes a partial copy, and the job fails with `no-capacity` (#669).
  The host agent then forgets the husk without a `failed` report, and sends a capacity report also if the numbers did not change.
  If the delete of the partial copy fails, the job fails with the delete error.
  Any other copy error fails the job with its own message.
- The backup is one file per husk in `<state dir>/backups/`, mode 0600, named from a SHA-256 of the husk ID.
  Each stop replaces it.
  `husk/backup.mjs` collects the parts in the husk as `husk`: a `git bundle` of the commits that no remote branch has (`HEAD --branches --not --remotes`), the checked-out branch and commit, a binary diff of the uncommitted changes (staged and not staged), a binary diff of the untracked files that git does not ignore, the regular files in `/home/husk/.claude/projects/-workspace-repo/`, and the regular files in `.amp/in/orb-backup/`.
  It also backs up each git worktree of the repo at `/workspace/worktrees/<id>`, where a subthread works (#614): its branch and commit in the part `worktrees`, its uncommitted changes in `worktree-changes`, and its untracked files in `worktree-untracked`.
  The bundle also has the HEAD of each worktree (`worktrees/<name>/HEAD`), so a detached worktree keeps its commits.
  A backup from a husk without worktrees has none of these parts, so it has the same form as a backup from an older host agent, and a newer host agent restores both.
  The part `opencode` has the regular files in `/home/husk/.local/share/opencode/`, the data folder of opencode with its DB `opencode.db`, and the part `pi-session` has those in `/home/husk/.pi/agent/sessions/`, the session folder of pi (#1065).
  A missing folder gives no part, so a backup from before #1065 has neither part and restores as before.
  The `opencode` part keeps only `opencode.db`, `opencode.db-wal`, `opencode.db-shm`, `storage/`, and `repos/` from that folder: an allowlist, so `auth.json`, `mcp-auth.json`, and any file that a later opencode adds stay in the husk (#1112).
  Its `opencode.db` is a `VACUUM INTO` copy, consistent also while `opencode serve` writes, with no `-wal` and no `-shm`; only as a fallback does the part hold the three files as they are, with `"opencodeDb": "files"` in the JSON line of `prepare` (#1112).
- A husk with no repo (#1032) gets a backup with `"mode": "files"`, a null `head`, and a null `branch` in the header.
  Its `untracked` part is a file archive of the regular files in `/workspace/repo`, also a `.git` that the agent made, but not `.amp/in/orb-backup/`.
  Its `worktree-untracked` part is a file archive of the regular files in `/workspace/worktrees`.
  The `session`, `orb-backup`, `opencode`, and `pi-session` parts are as for a husk with a repo.
  Empty directories and symlinks are not kept.
  The restore puts the files into `/workspace/repo` and `/workspace/worktrees`, needs no token and no `origin`, and fails if a name exists there.
  A backup of the other mode fails the restore with `restore-failed`, and the backup file stays.
  The host agent reads each part as `husk`, and stops at one byte over the size that the husk gave.
- The limit is `HD_BACKUP_LIMIT_MIB` MiB (default 100), which `run` passes as `backupLimitBytes`.
  It is one limit for the whole husk: the repo and every worktree.
  `run` does not start if the value is not a whole number from 1 to 1024.
  The upper bound is 1024 because `husk/backup.mjs` refuses a restore input over 1 GiB, and the host agent and the husk both read the whole file into memory.
  `hd-setup install --backup-limit-mib <n>` sets the value; see [deploy/README.md](../../deploy/README.md#backup-size-limit).
- Each kept backup uses host disk up to the limit.
  Over the limit, the host agent drops `untracked`, then `orb-backup`, and lists them in `dropped`.
  `untracked` in `dropped` means the untracked files of the repo and of every worktree.
  It never drops the git parts, the session, `opencode`, or `pi-session`; if they alone are over the limit, the stop fails and the VM keeps running with its full memory.
  The control plane tries the stop again at each pass of its sweeper.
  To fix it, raise the limit.
- `spawn` with `restoreFrom`: after the clone, the host agent restores the backup as `husk` with `husk/backup.mjs`, and then deletes the file.
  If the bundle or the commit needs commits that the clone does not have, such as a branch pushed after the template build, it fetches every branch of `origin`.
  The token relay does not run yet, so the fetch uses the clone's token, which goes on stdin and to git in `GIT_CONFIG_*` variables, as in the clone.
  With no backup file, it reports `restored: false`.
  If the restore step fails, the spawn fails with `restore-failed`, and the host agent keeps the backup file, so the control plane can try again with a new husk.
  Other spawn failures, such as a failed clone, keep their own codes.
  The restore adds each worktree with `git worktree add` at `/workspace/worktrees/<id>`, then applies its diffs there.
- `delete` removes the husk's backup unless `keepBackup` is true.
  Without `keepBackup`, it succeeds also for a husk that does not exist, and removes the backup.
  With `keepBackup`, such a husk fails with `husk-not-found`.
- `spawn` and `wake` wait until `getent hosts github.com` works in the guest before they return, once a second for up to 120 s, as `husk/build-base.sh` does (#445).
  The clone starts after that, so a guest whose network is not ready yet does not fail it with `Could not resolve host`.
  After 120 s, the job fails with `timeout` and a `no DNS in the husk` message.
- `.agents/resume` runs as `husk` from `/workspace/repo` at the end of each spawn (after the clone, the restore, and `~/.env`) and each wake of a husk that did not run.
  It runs in its own session.
  The host agent waits up to 10 s, then lets it run on.
  Its output goes to `/home/husk/.cache/holographic-donkey/resume.log`.
  A resume script that does not start is logged, and does not fail the job.

A backup comes from a husk, so the host agent and `backup.mjs` treat it as untrusted.
The script does not back up symlinks in the session, `opencode`, `pi-session`, and `orb-backup` directories, and skips a directory there that is a symlink.
A symlink in the repo goes into the diff only as a link, and git does not read through it.
At restore, git refuses to apply a diff through a symlink or out of the repo.
The session, `opencode`, `pi-session`, and `orb-backup` files go into a new directory, which then replaces the target.
The script refuses a bad path, such as one with `..`, and a directory on the way that is a symlink.
The script backs up a worktree only if `/workspace/worktrees` and the worktree's directory are real directories, and git records the worktree at that path.
A symlink there to a worktree, or to a directory outside, is not followed.
At restore, the script refuses a `/workspace/worktrees` that is a symlink, and a worktree path that exists, so `git worktree add` never writes through a symlink.

Build the base VM with [`husk/build-base.sh`](../../husk/build-base.sh).

## Running count

`HD_RUNNING_HUSKS` is the planned number of husks that run at the same time (#408).
`hd-setup` writes it to `host-agent.env`; see [deploy/README.md](../../deploy/README.md#paused-husks).
`run` does not start if the value is not a whole number from 1 to 999999.
With no value, the host agent limits no awake husks, as before #408.

- A husk is awake while it runs, while its spawn runs, and while its wake runs. A paused or stopped husk is not awake.
- The host agent allows the count of awake husks, and one more while no template build runs, because the plan keeps room for one build.
  This keeps to the real memory plan: the count of husks and one build, or one more husk in the room of the build.
  Before #408, Incus could fit more awake husks, such as on a new host whose planned stopped husks do not exist yet, but more husks than this do not fit the real memory.
- A `spawn` or a `wake` of a paused or stopped husk over the limit fails with `no-capacity`, before it changes anything.
  The error has `reason: "awake-limit"`, and the control plane then pauses an idle running husk (#419).
  No other refusal has a reason.
- Two wakes at the same time cannot take the same slot: a wake holds its slot from its start, and a failed wake gives it back.
- A `build-template` job waits until no more husks are awake than the count, and while it waits or runs, no husk takes its room.
- A `stop` of a paused husk resumes it for the backup without a slot, because the stop frees the room again soon after.
- After a `pause`, `stop`, `delete`, or build, the host agent sends `capacity` also if the numbers did not change, because Incus counts a paused husk's memory, and the report starts the turns that wait for room.
- While registered, the host agent also reads the capacity every 60 s and sends it if it changed, so a change of the project limits starts the waiting turns with no husk event (#593).

## Terminal

A `terminal` channel attaches to the shared tmux session of `hd-terminal.service` in the husk (#77).

- The husk must be `running`.
  The host agent first checks, as `husk`, that the husk has `/etc/systemd/system/hd-terminal.service` and that `tmux -L hd-terminal -N list-sessions` answers.
  A husk from a template without the unit gets a reason that says to start a new thread.
  A server that does not answer gets a reason that names the unit.
- Then it runs `incus exec -t` as `husk` (UID 1500) with `TERM=xterm-256color` in `/workspace/repo`, inside a Bun PTY with the open's `cols` and `rows`: `tmux -L hd-terminal -N new-session -A -s <session> -c /workspace/repo`.
  If a person closed the last shell, this makes the session again in the unit's server.
  `-N` never starts a tmux server outside the unit.
- `terminal.resize` sets the size of the channel's PTY.
  Credit for input goes back once the PTY has the bytes.
- A Bun PTY reads its output at once and cannot stop.
  So when the channel waits for credit and 64 KiB of output waits in the host agent, the host agent stops `incus exec` with SIGSTOP, and continues it when it reads again.
  tmux in the husk then waits too, and sends a redraw later.
  On the `orb-vms` Incus server, a pause of 20 s worked, and after a pause of 30 s `incus exec` ended with exit code 1 when it continued, also with no output waiting.
  Then the channel closes with a reason that says the browser did not read its output for too long, and a new open attaches to the same session.
- When `incus exec` ends, the channel closes with `The terminal ended: tmux exited with code <n>.`, such as after `exit` in the last window.
  A `pause`, `stop`, or `delete` job closes terminal channels as it closes every other channel of the husk (see below).

## Templates

`run` builds each project's template when the control plane sends a `build-template` job.
There is no separate command.

- One build runs at a time on each host.
  The others wait.
- The build copies the base VM (`--base` or `HD_BASE_VM`, default `husk-base`) at 2 CPUs, 4 GiB, and 10 GiB, and installs the husk scripts.
- It asks for the clone token with `token.request`, with the build job's ID in `huskId`.
  The token goes to the clone on stdin only, never in the job, a log, or a command's arguments.
  The clone is put at `baseCommit` on the base branch.
- If the project has `nestedIncus` on (#417), it then installs Incus as root with a 10 min timeout: `add_zabbly_repo` from `deploy/lib.sh`, which checks the Zabbly key, then [`husk/install-incus.sh`](../../husk/install-incus.sh).
  The script installs `incus` from Zabbly stable, runs `incus admin init --minimal` (dir storage, `incusbr0`), and gives the `incus-user` socket to the `husk` group with a drop-in.
  So `husk`, also as Claude Code with no supplementary groups, uses its restricted Incus project `user-1500`: no privileged containers, and disk devices only from `/home/husk`.
  `husk` does not get the admin socket.
  Setup runs after the install, so it can use Incus.
  If the install fails, the build fails with its exit code and the end of its stderr.
  Test VMs run inside the husk, so they use the husk's own CPUs, memory, and disk, and die with the husk.
  `husk-base` does not change.
- It asks for the project's secrets with `env.request`, with the build job's ID in `huskId`.
  If that fails, the build fails, and the error names the step.
  It writes the entries with `formatEnvFile()` to `/run/holographic-donkey/setup.env` (root, 0600, text on stdin).
- It runs `.agents/setup` as root with `HOME=/home/husk` (the `husk` user has no sudo), and gives `husk` back its home and the repo.
  A wrapper exports the entries of `setup.env`, deletes the file, then starts setup, so the values are never in a command's arguments or in `incus exec --env`.
- Setup can print a value.
  The host agent replaces each value, and each line of a value with more than one line, with `[secret NAME]` in setup's output before the output goes to the log or to an error.
  A value that setup changed, such as in base64, is not found (#91).
- Before and after setup, it runs `systemctl daemon-reload`, then `systemctl show agent-runner.service` (#56 D3).
  It compares these properties:
  - `NoNewPrivileges`, `ProtectKernelTunables`, `ProtectControlGroups`, and `PrivateDevices` must be `yes`.
  - `ProtectSystem` must be `strict`, and `ProtectHome` must be `read-only`.
  - `CapabilityBoundingSet` and `AmbientCapabilities` must be `cap_setgid cap_setuid cap_setpcap`.
  - The last entry of `DropInPaths` must be the hardening drop-in, `/etc/systemd/system/agent-runner.service.d/zzzz-holographic-donkey.conf`.
  - After setup, `DropInPaths` must be the same list as before setup.

  If one property differs, the build fails, and the reason names the property.
  A base VM from before #56 has no drop-in, so its builds fail until you build it again with `husk/build-base.sh`.
  This check runs before the file check.
  So if setup deletes the drop-in, or adds a drop-in that turns a setting off, the reason names the property.
- Before and after setup, it compares `agent-runner.service`, the hardening drop-in, `agent-runner.socket`, `hd-api-key-helper`, `hd-terminal.service`, `tmux.conf`, and the scripts in `/opt/holographic-donkey` with the host agent's copies of the files in `husk/`.
  If one differs, the build fails, and the reason names the file.
- After setup, it records the `PATH` for Claude Code (#226).
  Setup often adds a tool's folder to `PATH` only in `~/.bashrc`, which Claude Code's non-interactive shells do not read.
  The host agent runs `bash -ilc` as `husk` with a 30 s timeout, and takes only the `PATH` between two marks, so text that the rc files print is ignored.
  It keeps the `PATH` only if it is absolute folders separated by `:`, with no control characters, and at most 8192 characters (`parseAgentPath()` in `packages/agent-runner`).
  It writes it to `/etc/holographic-donkey/agent-path`, root's, mode 0644, in a root-owned 0755 folder, so `husk` cannot change it.
  If the shell fails, times out, or prints no valid `PATH`, the host agent logs it, deletes the file, and the build goes on; the agent runner then uses its fallback `PATH`.
- Before the save, it deletes `/run/holographic-donkey/setup.env` and `/home/husk/.env`, so the template has no env file.
  A husk gets its own `~/.env` at spawn.
- It stops the VM and keeps it as the template, named `tpl-<8 hex of a hash of the project ID>-<12 hex of the commit>-s<secretsVersion>`, and `-n` at the end with nested Incus on, with `limits.cpu=1` and `limits.memory=256MiB`.
  The template keeps the project ID in `user.hd.template-project` and the base VM's `volatile.uuid` in `user.hd.base-uuid`.
- The stop is graceful (`incus stop --timeout 60`), so the template has a clean journal (#317).
  If the graceful stop fails, such as when the guest does not shut down in 60 s, the host agent logs it.
  Then, if the VM is stopped already, the save goes on.
  If the VM still runs, the host agent runs `sync` in the guest with a 30 s timeout, and stops the VM with `incus stop --force`.
  If the forced stop fails but the VM is stopped, such as after a shutdown during the sync, the host agent logs it and the save goes on.
- Only after the save, it deletes the project's older templates.
  A delete waits until no spawn copies the template, and a spawn that starts during the delete fails with `no-template`.
- A failed build deletes its VM and saves no template.
  A build VM that a host agent restart left is deleted at the next build.
- On `templates.prune` (#209), the host agent deletes every template of each named project, and no other template.
  It never deletes a template because its project is missing from the list.
  It lists the instances one time and keeps the templates of the named projects (#247).
  If the list fails, the host agent logs it and deletes nothing; the next `templates.prune` tries again.
  The prune runs under the build lock, so a build of a project that was deleted during the build saves its template first, and the prune then deletes it.
  A delete waits until no spawn copies the template.
  A failed delete is logged and does not stop the other deletes; the next `templates.prune` tries again.

A `spawn` fails with `no-template` if its template does not exist.
If a build made the template from another base VM than the current one, such as before `husk-base` was rebuilt, the spawn also fails with `no-template` and deletes the template.

## Modules

| File | Does |
| --- | --- |
| `agent.ts` | The protocol side: register, capacity, heartbeats, jobs run once per job ID, husk state reports, the token relay, and `agent-events`, `terminal`, and `portal` channels |
| `driver.ts` | The driver interface, and the local process and PTY wrappers that the Incus driver uses |
| `connection.ts` | The WebSocket transport, and reconnecting with backoff |
| `job-store.ts` | Job IDs and results on disk, kept 24 hours after `job.ack` |
| `incus.ts` | The Incus driver: `incus copy` of a stopped template, waiting for `incus exec`, pause, resume, `delete -f`, the template methods, and API calls with `?project=`. Every name it passes to `incus` is a checked instance name after `--`. Capacity is the project's limits less its usage; with no project disk limit, disk is the real size and free space of the default profile's root pool. With no project CPU limit, all host cores are free, because CPU is a share of time (#565). |
| `template.ts` | Builds a project's template from a `build-template` job, and names templates |
| `lifecycle.ts` | The backup file of a stop, the restore of a spawn with `restoreFrom`, and `.agents/resume` |
| `husk-files.ts` | Installs the scripts from `husk/` and the managed `CLAUDE.md` (with or without a repo) in each new husk, turns on linger for `husk`, clones the repo with a throwaway token, and writes the husk's env file |
| `bundle.ts` | A Bun macro that bundles `husk/services/cli.ts` (`hd-services`) into one Node script when the host agent is built |
| `fake-driver.ts` | A driver whose husks live in memory, for tests |

## In-husk interface

Agreed on #25:

- The token relay is HTTP on `/run/holographic-donkey/relay.sock`, owned by `husk`, mode 0600.
  `POST /token` takes `RelayTokenRequestSchema`, so the body cannot name `huskId` or `turnId`, and answers with the `response` field of `TokenResponseSchema`: 200 when `ok`, 403 for `no-active-turn` and `repo-not-allowed`, 503 for `unavailable`, 400 for a bad request.
  The host agent runs `husk/relay-bridge.mjs` in each running husk as root, so it adds the husk's ID itself.
- When the relay exits, the host agent starts it again after 0.5 s, then 1, 2, and 5 s for exits in a row, then 5 s for each later exit (#801).
  A relay that ran 30 s or more starts again after 0.5 s.
  A stop or a delete resets the backoff, and a husk that is not running gets no new relay.
  An incusd restart ends each `incus exec`, so the relay is back soon after Incus is back.
- On stdin end, the relay bridge removes its socket path only if it is still the socket that it made (the same `dev` and `ino`), so it never removes the socket of a newer bridge (#801).
- Both `POST /token` and `POST /mcp` take the optional header `x-hd-turn-id`, `RELAY_TURN_ID_HEADER` (#616, #618).
  The bridge sends each value of the header to the host agent as Node got it, in `turnIdHeader`, and the host agent checks them with `parseRelayTurnIdHeader`.
  Two or more headers, or a value that is not an `Id`, get 400, and nothing goes to the control plane.
  The host agent puts the value in `turnId` of `token.request`, or in `turnId` of `husk.mcp` with `turnIdFrom: "husk"`, and the control plane checks that the turn runs in that husk.
  With no header, a `token.request` has no `turnId`, and `husk.mcp` gets the running turn below with `turnIdFrom: "host"`.
- The same socket serves `POST /mcp` (#369): one JSON-RPC message, `RelayMcpRequestSchema`.
  The bridge answers a body over 1 MiB with 413 and passes the body to the host agent as text.
  The host agent answers 400 for a body that is not one JSON-RPC message, or that names `huskId` or `turnId`.
  It sends `husk.mcp` with the husk's ID, the turn's ID, and the checked body unchanged, not the parsed object (#585 review).
  It answers with the `response` of `husk.mcp.result` and the status of `relayMcpStatus`: 200 also for a notification's `accepted` and for a tool error or a JSON-RPC error.
  The running turn comes from the `agent-events` channel: a `turn.start` or the turn in a `turn.resume` from the control plane sets it, and that turn's `turn.ended` from the runner, an empty `turn.resume`, a stop, or a delete clears it.
  The host agent only reads the `agent-events` lines that it relays; it does not change, hold back, or reorder a byte (decision on #369).
- The same socket serves `POST /wake` (#771, W6) for `hd-wake`: `RelayWakeRequestSchema`, a `text` and an optional `threadId`.
  The bridge answers a body over 1 MiB with 413 and passes the body to the host agent as text.
  The host agent answers 400 for a body that is not valid, such as one that names `huskId` or `wakeId`.
  It sends `husk.wake` with the husk's ID, a new `wakeId`, and `threadId` (null when the body has none).
  A wake needs no running turn, and no turn or token goes with it; the header `x-hd-turn-id` does not go on.
  It answers with the `response` of `husk.wake.result` and the status of `relayWakeStatus`: 200, 403 for `not-allowed` and `dropped`, 429 for `rate-limited`, and 503 for `unavailable`.
  The control plane checks the thread (the husk's own thread or one of its subthreads) and the limit of 30 wakes an hour for each husk.
  Without a connection, the wake waits for a reconnect until `WAKE_TIMEOUT_MS` (60 s), and goes again with the same `wakeId` after each `register.accepted`.
  At the timeout, the relay answers 503, and the host agent drops the wake, so it never goes after a later reconnect.
  Only lines from the control plane set the running turn (#592); a husk names its turn only in the header (decision 3A on #608).
  When the call has no header and no turn runs, the host agent sends no `husk.mcp` and answers 403 `no-active-turn` itself (#592).
  Without a connection, the call waits and is sent again after the next `register.accepted`, with its first `turnId`.
  After `MCP_TIMEOUT_MS` (60 s) with no answer, it answers 503 `unavailable`, and drops a late answer.
- The agent runner listens on `/run/holographic-donkey/agent-runner.sock`, which systemd creates for it (`agent-runner.socket`), owned by `hd-runner`, mode 0600.
  `/run/holographic-donkey` is root:root 0755 through tmpfiles.d.
  The host agent connects to it as root, one connection per `agent-events` channel, and passes bytes through unchanged.
  It takes the runner's output only as fast as the control plane grants credit.
- The repo is cloned to `/workspace/repo`, owned by `husk`.
  `/workspace` itself is `root:root 755`, so `husk` cannot replace `/workspace/repo` or `/workspace/worktrees` with a symlink that the runner's `ReadWritePaths=` would follow (#653).
  At spawn and at template build, before the clone, the host agent makes `/workspace` root's again, creates a missing `/workspace/worktrees` as `husk`'s, and fails the job if one of the three paths is a symlink or not a directory.
  `exec` jobs run there as `husk`.
- The husk's secrets (#80) are in `/home/husk/.env` (`HUSK_ENV_PATH`), owned by `husk`, mode 0600, in the `formatEnvFile()` format.
  The host agent gets them with `env.request` and writes the file as `husk`, with the text on stdin and a rename from a temporary file in the same directory.
  In a `spawn`, it writes the file after the clone and before the token relay starts.
  In a `wake`, it sends `env.request` before the VM starts, so a failed request fails the job and the husk stays paused or stopped; it writes the file once the VM runs.
  A `wake` of a husk that runs already, such as after a host agent restart during a wake, does not start the VM again but writes the file again.
  If a wake fails after the VM runs, the host agent removes the old file as root; if that fails, it pauses the VM, and then stops it with `incus stop --force`, and the state reason says which.
  The write and the remove time out after 30 s.
  With no entries, the file has only its header, so a removed secret leaves the husk.
  The host agent skips reserved names.
  Values never go into a job result, a log, a command's arguments, or an error message.
- After the env file, the host agent writes `portalUrl` from the same answer to `/etc/holographic-donkey/portal-url` and `threadId` to `/etc/holographic-donkey/thread-id` (#162), as root, mode 0644, one line each, with a rename from a temporary file.
  It removes a file when its field is null, and checks `portalUrl` again with `PortalUrlPatternSchema`.
  A failed write fails the job, as a failed env file write does, so `hd-services ensure` always reads the current files.
- Each `portal` channel is one TCP connection to a port in the husk (#78 D4).
  The host agent runs `node /opt/holographic-donkey/connect.mjs --tcp <port>` as `husk` with `incus exec`, because code in the husk listens on the port.
  The script connects to `127.0.0.1:<port>`, then to `[::1]:<port>` if nothing listens on IPv4.
  If a server listens on both addresses at the port, the channel always goes to the one on `127.0.0.1` (#350).
  The host agent passes bytes through unchanged, with the same credit rules as `agent-events`.
  A channel for a husk that is not running closes at once with `husk <id> is not running`, and starts no process.
  If nothing listens on either address, the channel closes with `Nothing listens on port <port> in husk <id>.`
  When the server closes the connection, the channel closes with `The server on port <port> in husk <id> closed the connection.`
  The control plane limits the number of open channels for each husk (#78 D4).
- The host agent also allows at most 64 open channels for each husk (`MAX_HUSK_CHANNELS`, #175), for `agent-events`, `portal`, and `terminal` together.
  It is a second line of defense behind the lower limit of the control plane.
  A `stream.open` over the limit gets `stream.close` with `The husk has too many open channels (limit 64).`, starts no process, and the host agent logs a warning with the husk ID.
  The connection and the other channels stay open.
  A closed channel frees its slot at once, and the limit of one husk does not change the limit of another husk.
  If the process of a channel does not start, the channel closes and frees its slot: a `terminal` channel with `TERMINAL_DOWN_REASON`, and other channels with `could not start a process in husk <id>`.
- When a `pause`, `stop`, or `delete` job starts, the host agent closes every open channel of the husk (`agent-events`, `portal`, and `terminal`), and kills each channel's process or PTY in the husk (#174).
  The `stream.close` reason names the action: `HUSK_PAUSED_REASON` and `HUSK_STOPPED_REASON` from `packages/protocol`, or the host agent's `HUSK_DELETED_CHANNEL_REASON` (`The husk was deleted.`).
  Until the job ends, a new channel for the husk closes at once with the same reason and starts no process.
  So no channel is open during the `reclaim` of a `pause`, the backup of a `stop`, or while the driver acts.
  After a wake, the control plane opens new channels.
- When a wake fails after the env file write, the host agent closes the husk's channels in the same way, with the reason `The husk's wake failed.` (`HUSK_WAKE_FAILED_CHANNEL_REASON`, #183).
  It does this before it removes the old env file or pauses or stops the VM, and before the husk becomes `failed`.

## Services

Each husk runs the services of its repo's `.amp/services.yaml` with `hd-services` (`husk/services/`, #79).
Services are systemd user units of `husk`, so they keep running through a pause and come back after a stop and start.

- At spawn, the host agent installs `/opt/holographic-donkey/hd-services.mjs`, `/usr/local/bin/hd-services`, `/opt/holographic-donkey/amp.mjs` with its wrapper `/usr/local/bin/amp` (the `amp` shim), `/opt/holographic-donkey/hd-mcp.mjs` with its wrapper `/usr/local/bin/hd-mcp` (#369), `/opt/holographic-donkey/hd-wake.mjs` with its wrapper `/usr/local/bin/hd-wake` (#771), and the managed `/etc/claude-code/CLAUDE.md`.
  It runs `loginctl enable-linger husk`, and waits up to 10 s for husk's user manager.
  Spawn does this, not `build-base.sh`, so a template from an older base VM also works.
- After each spawn and each wake of a `stopped` husk, after `~/.env` and `.agents/resume`, it runs `hd-services ensure --boot --json` as `husk`, with a 120 s timeout.
  `--boot` does not start a service that `hd-services stop` stopped.
  A failure is logged and does not fail the job.
  A wake from `paused` runs nothing.
- The `amp` shim (`husk/amp.mjs`, #154) maps `amp orb service(s) ensure|list|status|logs|stop|restart` to `hd-services`, and refuses every other command with exit code 2.
  If setup installs the real Amp CLI for `husk`, it links `~/.local/bin/amp`.
  Ubuntu's `~/.profile` puts that folder before `/usr/local/bin` when it exists, so the real CLI wins in login shells, in the Terminal's tmux shells, and in the PATH that the host agent records for Claude Code (#226).
  The shim wins in a plain `bash -c` or `sh -c`, and when setup installs the real CLI as `root`, which uses `/root`.
- It runs `hd-services watch` as `husk` in each running husk, and starts it again after it exits, with the backoff of the relay (#801).
  Each line is a report.
  The host agent checks it with `ServicesReportSchema`, and drops a bad line or a line over 256 KiB with a log entry.
  It sends `husk.services` at most once a second for each husk, with the latest report.
  It keeps the latest report of each husk, and sends it again after each `register.accepted`.
  It forgets the report when the husk stops or is deleted, and takes no report from a husk that is not running.
- A unit runs `/bin/bash -l` with a script that sources `~/.env` with `set -a`, as the setup wrapper does, then sets `PORT` and the service's `env`, and runs the command.
  Units do not use `EnvironmentFile=`.
  They have `NoNewPrivileges=yes`, so a service cannot gain privileges through a setuid program.
- `build-template` deletes `hd-svc-*` units and their links in `/home/husk/.config/systemd/user`, and their start scripts in `/home/husk/.local/state/hd-services`, before the save, so a husk starts only the services of its own file.

## Secrets

Values never travel in a job: Redis keeps jobs, and the control plane resends them.
The host agent asks for them with `env.request` over its own connection, and the relay never forwards that message, so code in a husk cannot ask for values.

## Tests

`bun test` runs the host agent against `FakeControlPlane` with the fake driver.
The real Incus test is opt-in:

```sh
HD_MODEL_PROXY_URL=http://<control plane>:<HUSK_LISTEN port> husk/build-base.sh husk-base
cd apps/host-agent
HD_INCUS_PROJECT=ci-vms HD_INCUS_TEMPLATE=husk-base HD_TEST_GITHUB_TOKEN=<token> bun run test:incus
```

This runs every test in one project, one after another.
To run the two test groups at the same time, set `HD_INCUS_PROJECT_B` to a second project that has its own copy of the base VM.
Then group a runs in `HD_INCUS_PROJECT` and group b in `HD_INCUS_PROJECT_B`, and each output line starts with its group and project.
Set `HD_INCUS_GROUP=a` or `b` to run one group alone.
Set `HD_INCUS_KIND=container` to run every test with container husks (#56).
Then the base must be a container from `husk/build-base.sh --kind container`.
The memory reclaim and nested Incus tests run only with `vm`.

[`TESTS.md`](TESTS.md) describes each Incus test, in the order they run.

In CI, the workflow [`incus.yml`](../../.github/workflows/incus.yml) runs this test on each self-hosted runner on `chocolate`.
Each runner has its own two Incus projects, such as `ci-vms` and `ci-vms-b`.
The runner host sets the project names in `HD_CI_INCUS_PROJECT` and `HD_CI_INCUS_PROJECT_B`.
The first step of the job fails with a message if the runner does not set both.
The job builds the base VM in the first project and copies it to the second.
Group a runs in the first project and group b in the second, at the same time.
The last step deletes every VM in both projects, also after a failure.

Set `HD_INCUS_DISK_GIB` (default 10) for a smaller husk disk.
