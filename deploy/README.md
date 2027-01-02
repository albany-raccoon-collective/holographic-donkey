# Deploy

Runs Holographic Donkey on your own machine with Incus: the control plane, a host agent, and the husk VMs ([#51](https://github.com/albany-raccoon-collective/holographic-donkey/issues/51)).
One script, `hd-setup`, does the setup.
Owned by the **tooling** track (`track:tooling`).

## What you need

- A machine with Ubuntu 24.04 or Debian 12, root access, and a LAN address.
  Husks are VMs, so the CPU must support virtualization (KVM).
  A second machine can run husks as containers in place of VMs, and then needs no KVM; see [Container hosts](#container-hosts).
  The containers and the husks run Ubuntu 26.04 on either machine OS.
- At least 16 GiB of free memory: 6 GiB for the control plane, 2 GiB for the host agent and the system, 4 GiB for one husk, and 4 GiB for a template build.
  Each 4 GiB more gives room for one more running husk.
  `install` stops before it changes anything if the machine is too small when it chooses the limits.
- Free disk for the husk limit: 10 GiB for `husk-base`, 10 GiB for each project template, 20 GiB for each husk, running or stopped, and 10 GiB for a template build.
  With the defaults (2 projects, one running and one stopped husk), that is 80 GiB.
- A GitHub account, to make a GitHub App.
- A Claude credential for each person who uses it.

## Install

```sh
git clone https://github.com/albany-raccoon-collective/holographic-donkey.git ~/holographic-donkey
sudo ~/holographic-donkey/deploy/hd-setup install
```

The commands in this file use the clone in `~/holographic-donkey`.
For a clone in another directory, change the path.

`install` asks for the web UI's host name, the number of projects to plan for (default 2, or `--projects <n>`), and the husk limits, and shows a default for each.
Give `--yes` to take the defaults.
Incus counts stopped VMs in the limits of a project, so the limits plan for these VMs in the project `husks`:

| VM | Memory | Instances | Disk |
| --- | --- | --- | --- |
| `husk-base`, stopped | 2 GiB | 1 | 10 GiB |
| Each project template, stopped and shrunk | 256 MiB | 1 | 10 GiB |
| Each running husk | 4 GiB | 1 | 20 GiB |
| Each stopped husk, shrunk | 256 MiB | 1 | 20 GiB |
| Each paused husk (`--paused-husks`, default 0) | 4 GiB | 1 | 20 GiB |
| Each running nested husk (`--nested-husks`, default 0), in place of a running husk | 8 GiB | 1 | 30 GiB |
| One template build | 4 GiB | 1 | 10 GiB |

The project `husks` has no CPU limit ([#565](https://github.com/albany-raccoon-collective/holographic-donkey/issues/565)).
Incus counts the CPU of each VM in the project limit, also of a stopped VM, and a stopped husk keeps 1 CPU.
So with a CPU limit, stopped husks can stop a template build or a new husk.
CPU in a VM is a share of time, not a reservation, so memory and disk are the real limits.
Each husk keeps its own CPU limit.
`install`, `add-host`, and `update` remove a CPU limit from an earlier run.
`--husk-cpu` and a saved `HUSK_CPU` have no effect: `hd-setup` gives one warning and removes `HUSK_CPU` from the install state.

The default limits fit as many running husks as the free memory of the machine holds, with one template build, and as many stopped husks as running husks.
Each paused husk takes 1 GiB of real memory from the running husks; see [Paused husks](#paused-husks).
Each nested husk takes 8 GiB of real memory; see [Nested husks](#nested-husks).
`install` stops if the limits do not fit `husk-base`, the project templates, the running husks (one if the count is not known), the paused husks, and one template build.
On a new run, `install` keeps the limits and the project count of the earlier run.
A flag changes them, and `install` says what changed.
It needs 10 to 20 minutes, most of it for the husk template.

It does these steps.
Each step first checks the current state, and makes no change if the state is already correct, so you can run `install` again at any time:

1. Installs Incus from the Zabbly packages, if it is missing.
   It stops if the Zabbly signing key does not have the fingerprint in [`lib.sh`](lib.sh).
   It also stops if the key file has any other key.
   If Incus has no storage pool, it makes the pool `hd` (driver `dir`).
   It warns if the Incus server is older than 7.6: older versions do not give the memory that a husk's guest frees back to the host ([#156](https://github.com/albany-raccoon-collective/holographic-donkey/issues/156)).
2. Makes two network ACLs and two bridges: `hdctl0` (`10.77.0.0/24`) for the containers, and `hdhusk0` (`10.77.1.0/24`) for the husks.
   Give `--net 10.78` if these networks are in use.
   It also adds a small nftables rule, so husks reach nothing on the machine itself except DHCP and DNS on their own bridge.
3. Lets the Incus API listen on `10.77.0.1:8443`, if it does not listen yet.
   If UFW is active, it adds the UFW rules that the bridges need; see [UFW](#ufw).
4. Makes two restricted Incus projects: `hd` for the containers, and `husks` for the husk VMs, with the limits you chose.
   The husks' network device has port isolation, so husks do not reach each other.
5. Makes two unprivileged Ubuntu 26.04 containers in `hd`: `hd-control` (`10.77.0.10`, 2 CPU, 6 GiB) and `hd-host` (`10.77.0.11`, 1 CPU, 1 GiB).
   A proxy device sends port 443 of the LAN address to Caddy in `hd-control`.
   In mDNS portal mode, a second proxy device makes the root-only socket for the portal names; see [Portals](#portals).
6. In `hd-control`: Postgres 18 and Redis on localhost only, Bun at the version in `package.json` (checked against [`bun.sha256`](bun.sha256)), the server from a checkout of the branch (default: `main`), the web UI, and Caddy with its own certificate authority (`tls internal`).
   It makes the credential key and runs `migrate`.
7. In `hd-host`: the host agent, with a restricted Incus certificate that works only in the project `husks`, and a host token from the control plane.
   It sets `HD_BASE_VM` in `host-agent.env` to the value of `HD_HUSK_TEMPLATE`, so template builds copy the VM that `build-husk-base.sh` builds; `update` and auto-update do this too.
   It writes the planned running count as `HD_RUNNING_HUSKS` in `host-agent.env`, if the count is known; see [Paused husks](#paused-husks).
8. On the machine: a nightly database backup, an mDNS name for the web UI if the name ends in `.local`, and in mDNS portal mode `hd-portal-mdns.service`, which announces the portal names.
9. Builds the husk template `husk-base` in `husks` with [`husk/build-base.sh`](../husk/build-base.sh).
   It builds it again if the portal domain changed since the last build.

`hd-setup` records each object and file that it makes in `/var/lib/holographic-donkey/setup-state`.
It never changes an Incus project, network, profile, or ACL that is not in that file, so it works next to other users of Incus on the same machine.
If one of its names is in use, it stops and tells you.

At the end, it prints the next steps:

1. **Trust the certificate.**
   Copy `/var/lib/holographic-donkey/caddy-root.crt` to each device that uses the web UI, and trust it with the steps in [apps/server/README.md](../apps/server/README.md#https-on-the-lan).
2. **Make the first admin.**
   This reads the password without an echo:

   ```sh
   sudo incus exec --project hd hd-control -- bash -c 'read -rsp "Password: " p; echo; printf %s "$p" | hd admin create <name>'
   ```

3. **Make a GitHub App** on GitHub, under Settings, Developer settings, GitHub Apps.
   Set the callback URL to `https://<web host>/api/github/callback`, turn off the webhook, select "Any account" for where the app can be installed, and give it these repository permissions: Contents read and write, Issues read and write, Pull requests read and write, Commit statuses read and write, Administration read-only, Metadata read.
   Issues read and write is for `gh` in husks (#264).
   An App made before #264 does not have it: add it in the App's settings, and accept the new permission on each installation.
   Until then, turns run without `gh`, and the server logs `the turn runs without a gh token`.
   Administration read-only lets the server read classic branch protection and ruleset bypass lists, to check that GitHub blocks force-push and deletion of each project's base branch (#295).
   The app cannot change a setting with it, and husk tokens never get it.
   An App made before #295 does not have it: add it the same way.
   Until then, the Projects page says that the server could not check classic protection and bypass lists.
   Commit statuses read and write lets the server set `review/agent` for `submit_review` (#776), with a token that has only this permission, for one repo, minted for one call and revoked after it.
   No husk token gets it.
   An App made before #776 does not have it: add it the same way.
   The installation owner must approve this permission on GitHub after it is added, on each installation.
   Until then, `submit_review` gets `status-not-allowed`.
   Put its private key in `/etc/holographic-donkey/github-app.pem` in `hd-control` (owner `hd`, mode 600), set the `GITHUB_APP_*` lines in `/etc/holographic-donkey/server.env` there, and restart the server:

   ```sh
   sudo incus exec --project hd hd-control -- systemctl restart hd-server
   ```

4. **Back up the credential key** one time, to a place away from the database dumps, such as a password manager.
   Without it, the dumps cannot decrypt the stored credentials.

   ```sh
   sudo incus exec --project hd hd-control -- cat /etc/holographic-donkey/credential.key
   ```

5. Open `https://<web host>`, log in, and set up a second factor.
   Invite the other people from Settings.

## Integrations (Amp and Notion)

`server.env.example` has a commented block for the Amp and Notion integrations (#495, #979, #1024).
`install.sh` writes `server.env` only on the first install.
So on an existing host, do these steps:

1. Add these three lines to `/etc/holographic-donkey/server.env` in `hd-control`:

   ```sh
   NOTION_INTEGRATION=on
   AMP_INTEGRATION=on
   OAUTH_CLIENT_ID_URL=https://albany-raccoon-collective.github.io/holographic-donkey/oauth/hd-oauth-client.json
   ```

2. Restart the server:

   ```sh
   sudo incus exec --project hd hd-control -- systemctl restart hd-server
   ```

The `redirect_uris` of the document must use the host of `WEB_ORIGIN`.
A bad value turns only that integration off, not the server (#1024).
The integrations page shows the reason.

## Commands

| Command | Does |
| --- | --- |
| `install` | Sets up everything above, or repairs what is not correct |
| `add-host` | On a second machine: only `hd-host` and the project `husks`, for an existing control plane |
| `update [--commit <c>]` | Moves both containers to a newer commit on the branch (default: the newest), runs `migrate`, and restarts. It dumps the database first, and keeps the 5 newest pre-update dumps. If `husk/`, `packages/agent-runner/`, `packages/protocol/`, or `bun.lock` changed, it rebuilds the template. It refuses an older commit. |
| `auto-update on --approvers <ids>` \| `off` | Turns on or off the timer that updates by itself to the newest commit on the branch that a person approved on GitHub and that passes CI. Off by default; see [Auto-update](#auto-update). |
| `upgrade-control` \| `upgrade-control finish` \| `upgrade-control undo` | Moves an older `hd-control` to a new Ubuntu 26.04 container with Postgres 18 and keeps the old one, stopped, as `hd-control-old`; see [Upgrade hd-control to Ubuntu 26.04](#upgrade-hd-control-to-ubuntu-2604). `finish` deletes the old container, and `undo` goes back to it. |
| `upgrade-host` \| `upgrade-host finish` \| `upgrade-host undo` | Moves an older `hd-host` to a new Ubuntu 26.04 container with its host token, Incus client key, settings, and state, and keeps the old one, stopped, as `hd-host-old`; see [Upgrade hd-host to Ubuntu 26.04](#upgrade-hd-host-to-ubuntu-2604). `finish` deletes the old container, and `undo` goes back to it. |
| `status` | Shows the husk kind (`vm` or `container`), the objects that `hd-setup` made, the containers, the services, for each host agent its last connect or disconnect and its last capacity report, and the state of auto-update |
| `uninstall` | Removes every container, project, network, ACL, trusted certificate, UFW rule, and service that `hd-setup` made, and nothing else. It keeps a final database dump in `/var/backups/holographic-donkey` and the credential key in `/var/backups/holographic-donkey-key`. Give `--purge` to delete those too. Incus stays installed. |

Run `hd-setup` with no command to see every option.

To update, pull the clone first, so the new `deploy/` files are used:

```sh
git -C ~/holographic-donkey pull && sudo ~/holographic-donkey/deploy/hd-setup update
```

To go back after a bad update, restore the dump that the update made in `hd-control` (`/var/backups/holographic-donkey/pre-update-<old>-<new>.dump`) with `pg_restore --clean`.

`install` and `add-host` record the repo and the branch in the install state: the repo from `HD_REPO_URL` (default: this repo), and the branch from `--branch` (default: `main`).
`update` and auto-update use the same repo and branch, so a fork works too.

To change the repo URL, for example after the repo moves, do these steps.
Only `install` saves the URL; `update` does not.

1. Run `install` with the new URL:

   ```sh
   sudo env HD_REPO_URL=<new URL> ~/holographic-donkey/deploy/hd-setup install
   ```

2. If auto-update is on, run `sudo ~/holographic-donkey/deploy/hd-setup auto-update on`.
   It sets `origin` of the timer's checkout in `/var/lib/holographic-donkey/src` to the new URL, and clears the approvals that it found before.
3. Set `origin` of the checkouts in the containers.
   `install.sh` clones each checkout one time and does not change its `origin` later:

   ```sh
   sudo incus exec --project hd hd-control -- git -C /opt/holographic-donkey/app remote set-url origin <new URL>
   sudo incus exec --project hd hd-host -- git -C /opt/holographic-donkey/app remote set-url origin <new URL>
   ```

If you do not do step 3 after a move on GitHub, the old URL works only through GitHub's redirect.
The redirect stops if someone makes a new repo at the old name.

### Backup size limit

When a husk stops, the host agent keeps a backup of its work in `hd-host`, and a later spawn restores it.
Give `install` or `add-host` the flag `--backup-limit-mib <n>` to set the size limit of each backup, from 1 to 1024 MiB.
The default is 100 MiB.
The flag writes `HD_BACKUP_LIMIT_MIB` in `/etc/holographic-donkey/host-agent.env` in `hd-host`, and restarts `hd-host-agent` if the value changed.
Without the flag, the value stays.
`update` refuses the flag.

- Each kept backup uses host disk up to this size.
- A husk whose git parts and session are over the limit cannot stop, so it keeps its full memory.
  The control plane tries the stop again at each pass of its sweeper.
  To fix it, raise the limit.

[apps/host-agent/README.md](../apps/host-agent/README.md#stop-backup-restore-and-resume) says what a backup holds, and what the host agent drops first.

### Paused husks

> [!WARNING]
> Do not set a paused count above 0 until [#408](https://github.com/albany-raccoon-collective/holographic-donkey/issues/408) is merged and deployed.
> Until then, nothing stops many paused husks from waking at the same time, and the host can run out of memory.

A paused husk keeps its processes and resumes in about 0.05 s, but Incus counts its full 4 GiB in the limit ([#199](https://github.com/albany-raccoon-collective/holographic-donkey/issues/199)).
With dropped caches, it holds at most about 660 MiB of real memory ([#202](https://github.com/albany-raccoon-collective/holographic-donkey/issues/202)), so the plan counts 1 GiB for each.
Give `install` or `add-host` the flag `--paused-husks <n>` to plan room for `<n>` paused husks.
The default is 0, and a new run keeps the count of the earlier run.

- Each paused husk adds 4 GiB, 1 instance, and 20 GiB to the limits of `husks`, so the memory limit goes above the real memory.
- Each paused husk takes 1 GiB of real memory, so the default plan has fewer running husks, and the same number of stopped husks.
- `--running-husks <n>` sets the number of husks that run at the same time.
  Without it, the default plan takes the count from the free memory.
  With `--paused-husks` above 0 and the `--husk-*` limits, `install` needs it, because it cannot find the count from the limits.

The planned running count goes to `/etc/holographic-donkey/host-agent.env` in `hd-host`, as `HD_RUNNING_HUSKS=<n>`: one line, a whole number from 1 to 999999.
`install` writes it if the count is known, and restarts `hd-host-agent` if the value changed.
If the count is not known, as for an install from before this setting with `--husk-*` limits, the line stays as it is, and a missing line means no count.
The host agent reads it ([#408](https://github.com/albany-raccoon-collective/holographic-donkey/issues/408)) and allows this many awake husks, and one more while no template build runs; see [apps/host-agent/README.md](../apps/host-agent/README.md#running-count).
A host that adds paused husks later must run `hd-setup` again with `--running-husks` and all three `--husk-*` limits.

### Nested husks

A project with nested Incus on gets a husk of 4 CPU, 8 GiB, and 30 GiB disk, not 2 CPU, 4 GiB, and 20 GiB ([#422](https://github.com/albany-raccoon-collective/holographic-donkey/issues/422)).
Give `install` or `add-host` the flag `--nested-husks <n>` to plan `<n>` of the running husks at this size.
The default is 0, and a new run keeps the count of the earlier run.
With 0, the plan is the same as without the flag.

- The nested husks are a part of the running husks, so `HD_RUNNING_HUSKS` stays the total running count, and the host agent counts each nested husk as one ([#408](https://github.com/albany-raccoon-collective/holographic-donkey/issues/408)).
- Each nested husk adds 4 GiB and 10 GiB to the limits of `husks`, more than a plain running husk.
- Each nested husk takes 8 GiB of real memory, so the default plan has fewer running husks, and at least `<n>`.
- If `<n>` is more than the running count, `install` stops and changes nothing.
- With the `--husk-*` limits, `install` needs `--running-husks`, because it cannot find the count from the limits.
- The stopped husks stay planned at the plain size.

### Host free space

A storage pool on a file, such as a loop file of btrfs, can be sparse: the file takes space on the host file system only as the pool fills ([#864](https://github.com/albany-raccoon-collective/holographic-donkey/issues/864)).
The pool then says that it has its full size free, but the host file system that holds the file can have less.
If that file system fills, writes into the pool fail in each VM and container on it.
The host agent runs in a container and cannot see the host file system, so `hd-setup` checks it on the host.

- `hd-setup status` shows a line for each storage pool whose source is a file: the file, its size limit, the space that it uses now, and the free space of the host file system that holds it.
- A pool on a block device or on a directory gets no line.
- If the host free space is less than the space that the pool can still grow (its size limit minus its use), `status` shows a `WARNING` line.
- Each auto-update check writes a journal line `Warning: the host file system of ... has only ... free` when that file system has less than 50 GiB free. The line does not stop the check or the update.
- To change the limit, set `HD_HOST_FREE_WARN_GIB` (whole GiB) for the check: `sudo systemctl edit hd-auto-update.service`, then add `[Service]` and `Environment=HD_HOST_FREE_WARN_GIB=100`.
- `journalctl -u hd-auto-update | grep 'host file system'` shows these lines.

When you see the warning or the line, do one of these:

1. Make more free space on the host file system: delete files that you do not need, or grow the host disk and its file system.
2. Shrink the room of the pool to grow: give the pool a smaller size limit if its file system can shrink, or move its file to a file system with more free space.
3. Do not let the pool grow more than the host free space: keep fewer husks and images in it.

## Auto-update

Auto-update updates the control plane's machine by itself when a person approves a new commit on the branch on GitHub and the commit passes CI.
It is **off by default**: `install` does not turn it on.
First make the [approval gate](#the-approval-gate) on GitHub.
Then turn auto-update on or off on the control plane's machine:

```sh
sudo ~/holographic-donkey/deploy/hd-setup auto-update on --approvers 509475
sudo ~/holographic-donkey/deploy/hd-setup auto-update off
```

Both commands are idempotent.
`on` stops with a message in each of these cases, before it changes anything:

- No approver IDs are set, or an approver ID is not a number.
  Give at most 20 IDs, separated by commas.
- The environment name has characters other than letters, digits, `.`, `_`, and `-`, or starts with `.`.
- The workflow path is not a `.yml` or `.yaml` file directly in `.github/workflows/`.
- The environment does not exist, or GitHub does not answer.
- The environment has no required reviewers.
- The environment allows deployments from all branches.
  The API without a token does not show which branches a rule allows, so `on` cannot check that the rule allows only `main`.
- GitHub cannot find the workflow, or the workflow is not active, or GitHub gives a workflow with another path.

`on` installs `hd-auto-update.timer` and `hd-auto-update.service`, and records them in the install state, so `uninstall` removes them.
It also makes a checkout of the repo in `/var/lib/holographic-donkey/src` and copies the top-level files of `deploy/` to `/var/lib/holographic-donkey/deploy`, which the timer runs.

Every 5 minutes, the timer does these steps:

1. It reads the newest commit on the branch with `git ls-remote`, which is not a GitHub API call.
   The repo must be on GitHub.
   If that commit is deployed, the check stops here.
2. It finds the newest commit after the deployed commit that a person approved.
   See [The approval gate](#the-approval-gate).
3. It takes that commit only if the commit is newer than the deployed commit, its check run `check` has the conclusion `success`, and its check runs `test-incus` and `test-incus-container` have the conclusion `success` or have no run.
   `test-incus` (VM husks) and `test-incus-container` (container husks) run only for a commit that changes the paths in `.github/workflows/incus.yml`.
   Any other state, such as pending, failure, or cancelled, means no update, and the timer checks again later.
4. It waits until no turn is `running`.
   If turns still run 1 hour after the wait started, it updates anyway.
   The wait start is in a file, so a reboot does not reset it.
   A new target, such as a newer approved commit, starts a new wait of 1 hour ([#1071](https://github.com/albany-raccoon-collective/holographic-donkey/issues/1071)).
   The update starts 3 hours after the first wait start at the latest, also when the target changes (`HD_AUTO_WAIT_CAP`, default 10800 seconds).
   The journal and `hd-setup status` give the deadline.
   It does not wait if the target commit keeps the host protocol version (#772).
   It reads `PROTOCOL_VERSION` in `packages/protocol/src/versioning.ts` at the deployed commit and at the target commit.
   If both are numbers and equal, the update starts at once, and the journal says "No wait: the update keeps host protocol version <n>."
   The restart takes some seconds, and running turns continue through it (#305).
   If the versions differ, or a read fails, it waits as above.
   If `needrestart -b` lists `incus.service` or `incus.socket` and the update does not wait, it does not restart incusd: it records that the restart is due, and a later check does it ([#1071](https://github.com/albany-raccoon-collective/holographic-donkey/issues/1071)); see [A deferred restart of incusd](#a-deferred-restart-of-incusd).
   An update that waits for idle restarts incusd in its window.
   Then the wait also counts the running CI jobs on the self-hosted runners of this machine (#862), and drains the runners; see [Security updates](#security-updates-needrestart).
   To always wait, set `HD_AUTO_RIDE_THROUGH=0`: `sudo systemctl edit hd-auto-update`, then add `[Service]` and `Environment=HD_AUTO_RIDE_THROUGH=0`.
5. It updates the same way as `update`.
   Then it checks that `hd-server` answers with HTTP 200 or 401, that `hd-host-agent` runs, and that both still do 10 seconds later.
6. It rebuilds `husk-base` if `husk/`, `packages/agent-runner/`, `packages/protocol/`, or `bun.lock` changed since the commit that `husk-base` was built from.
   See [A failed husk-base rebuild](#a-failed-husk-base-rebuild).

A lock stops two updates at the same time.
`install`, `add-host`, `update`, `uninstall`, and `auto-update on` take the same lock, so they do not run during an auto-update.
`auto-update off` stops the timer at once, and then waits until a check that runs now ends, for 10 minutes at most.
If the check still runs after 10 minutes, `off` keeps `hd-auto-update.service`, stops with an error, and asks you to run `auto-update off` again when the check ends.

If the install of the new commit fails, or the services do not answer after the restart, auto-update **rolls back**: it installs the old commit again and starts the old server.
If the update made a pre-update dump, it first restores that dump into a new database.
If the update stopped before the dump, the new code did not touch the database, so it does not restore anything.
Then it turns itself off, so a broken commit does not try again in a loop.
If a reboot stops an update in the middle, the next check does not try again: it turns auto-update off, names the pre-update dump of that update, and tells you to check the install by hand.
`hd-setup status` shows the reason.
If you turn auto-update on and the same update runs again, it renames that dump to `pre-update-<old>-<new>-<epoch>.dump` and keeps it.
To turn auto-update on again after a rollback:

1. Read the reason in `sudo ~/holographic-donkey/deploy/hd-setup status` and the steps in `journalctl -u hd-auto-update`.
2. Fix the cause, usually with a new commit on the branch.
3. Run `sudo ~/holographic-donkey/deploy/hd-setup auto-update on`.
   When it has installed the timer, it clears the reason, and the next check updates to the newest approved commit that passes CI.

`hd-setup status` shows whether auto-update is on, the gate settings, the deployed commit, the newest approved commit, the newest commit that waits for approval with the link to approve it, the last check time, the last result, and any wait for idle.
The Admin page of the web UI shows whether auto-update is on, and the time and reason of a failed auto-update (#67).
If `auto-update on` fails, it writes its error as the reason, unless an older reason is there, so the Admin page shows it too (#354).
After each `auto-update on`, `off`, and check, `hd-setup` pushes this status into `hd-control` as `/etc/holographic-donkey/auto-update.json`.
It pushes after a rollback and its database restore, so the restore cannot remove it.
The failure stays on the Admin page until `auto-update on`, a successful auto-update, or a successful `update`.
`update` on the control plane's machine also pushes the status.
If the push fails, the command goes on, and the Admin page shows the older status.
`journalctl -u hd-auto-update` shows each step of each check.

**With auto-update on, an approved commit runs as root on this machine** within 5 minutes after its CI passes: the timer runs the new commit's `deploy/` files as root.
The approval is the limit on who gets root here, so only a person may approve.

### The approval gate

A merge does not deploy.
Each push to the branch starts the workflow [`deploy-approval.yml`](../.github/workflows/deploy-approval.yml).
Its one job uses the GitHub environment `chocolate`, so it waits until a required reviewer of that environment approves it.
Approve it on GitHub, in the run of the commit: **Review deployments**, then **Approve and deploy**.
This works on a phone.
`hd-setup status` gives the link to the run.

The timer trusts only the review record of the run, from `GET /repos/{repo}/actions/runs/{run_id}/approvals`.
It does not trust deployment objects, deployment statuses, commit statuses, or the result of the job.
A workflow can make those with its own token, but it cannot approve an environment review.
The timer accepts an approval of a commit only if all of these are true:

- The run comes from the approval workflow: its `path` is the workflow file, and its `workflow_id` is the ID that `auto-update on` stored.
- The run has the event `push`, the followed branch, and the commit as its `head_sha`.
- The review record has an entry with the state `approved`, the environment of the gate, and a numeric user ID from `--approvers`.
  A login can change, so the gate uses the ID.
  Find your ID at `https://api.github.com/users/<login>`.

Data from the API that is not in the expected form, such as a record that is not a list or a user ID that is not a number, counts as no approval.
A `rejected` or `pending` review does not count.

**The gate trusts that no token of an approver can approve or change the gate.**
Never put a token with Deployments write, Administration write, or classic `repo` scope in a repo or org secret, in a workflow, in a place where CI jobs run, or in a place where agents run (husks, orbs).
With such a token, a workflow or an agent can approve a review as the approver (`POST .../pending_deployments`), or change the reviewers and the deployment branches of the environment.
A token from `gh auth login` has classic `repo` scope by default, so an approver must not log in with `gh` in a husk or an orb.

The token of the CI runner on `chocolate` (`/etc/gh-ci-runner/token`) must be a **fine-grained token with Administration write and without Deployments write**.
A classic token with `repo` scope can also register runners, but it can approve a deploy as its owner, so do not use one there.
The runner token is safe only because it stays root-only (mode 0600) on the host, and never goes into a container or a workflow.
A fine-grained token without Deployments write cannot approve a review.
It can change the environment, but the timer still checks the numeric approver ID, the event, and the branch itself.
So such a change removes a layer, but it cannot make a deploy.

**An approval of a commit approves every commit before it that is not deployed yet**, including changes to `.github/workflows/` and `deploy/`.
The timer deploys the newest approved commit that passes CI, and never goes back to an older commit.
So before you approve, look at all changes since the deployed commit (`hd-setup status` shows it), and look most carefully at changes to `.github/workflows/` and `deploy/`: they change the gate and run as root.
If you approve a commit before its CI ends, the deploy waits for CI.
If CI then fails, the approval deploys nothing; approve a later commit.

`auto-update on` stores the ID of the workflow once.
If the workflow file is deleted, renamed, or made again, its ID changes, and the timer deploys nothing until you run `auto-update on` again.

Make these settings on GitHub by hand, in **Settings → Environments**.
Agents cannot make them, because they have no Administration permission on the repo:

1. Make the environment `chocolate`.
2. Turn on **Required reviewers**, and add the person who approves deploys as its only reviewer.
   Leave **Prevent self-review** off: the person is the only reviewer, and agents cannot approve.
3. Set **Deployment branches and tags** to **Selected branches and tags**, and add only `main`.
   Then a workflow on another branch cannot use the environment.
4. Turn off **Allow administrators to bypass configured protection rules**.
   Then a repo admin cannot run the job of the environment without a review.
   Nobody tested what the review record shows after a bypass, so do not trust the timer to stop one.

The gate settings are per install, so a fork can use the gate with its own reviewers: `--approvers <ids>` (numeric user IDs, separated by commas), `--approval-env <name>` (default: `chocolate`), and `--approval-workflow <path>` (default: `.github/workflows/deploy-approval.yml`).
The environment name in the workflow file must be the same as `--approval-env`.

The approval endpoints answer without a token for a public repo, so the timer uses no token.
Without a token, GitHub allows 60 calls each hour for each IP, and CI on the same machine uses the same IP.
So the timer makes at most 30 calls each hour.
It reads a review record only for a run that is not waiting and that it did not read before, and it keeps the approvals that it found.
If the newest commit after the deployed commit has a kept approval, it does not read the runs of the approval workflow.
For a newer commit, it reads the runs again.
It keeps the commit that passed its checks, and does not read its checks again.
It does not keep a pending or failed result, and it does not see a failed rerun of the checks after they passed.
`auto-update on` clears the kept checks, so the next check reads them again.
A check with nothing new makes no call.
After the check that finds the approval, a check while the approved commit waits on CI makes 2 calls.
If a newer commit without an approval is on top of it, a check makes 3 calls, because it reads the runs again.
A check while the approved commit waits only for turns makes no call.
If it used its 30 calls, a check does nothing, and a later check goes on.

### A failed husk-base rebuild

A failed rebuild of `husk-base` after an update that worked does not roll back, and does not turn auto-update off (#769).
Husks keep the old `husk-base`, which works.

- `build-husk-base.sh` writes the commit that it builds from to the template, in the key `user.hd.base-commit`.
- Auto-update compares that commit with the new commit, so a rebuild that a run missed is done by a later update too. A template without the key, from a build before #769, uses the commit before the update.
- Before `incus launch`, `build-husk-base.sh` reads the free disk of the project `husks` (`limits.disk` minus the usage). If it is less than the 10 GiB that the build needs, it stops with a message that gives the free and the needed GiB.
- A failed rebuild records `REBUILD_PENDING=<commit>` in the auto-update state, and auto-update stays on.
- While a rebuild waits, the last result starts with `husk-base rebuild pending: <reason> (try <n> of 6)`. The reason is the last line of the build output. `hd-setup status` and the Admin page show it.
- Each check tries a waiting rebuild again before it looks for a new commit, at most once each hour. A check that tries it and fails again ends there.
- An update to a new commit while a rebuild waits also tries the rebuild, from the commit before the first failed rebuild.
- The 6 tries are for each commit. The try at the update to a new commit, such as a fix, is try 1 for that commit.
- A rebuild that passes, or that is not necessary any more, clears the wait.
- A rebuild by hand that works clears the wait at the next check, in at most 5 minutes, not after the hour: `sudo incus exec --project hd hd-host -- runuser -u hdhost -- /opt/holographic-donkey/deploy/build-husk-base.sh`. Each check reads the commit of `husk-base` while a rebuild waits.
- After 6 failed tries, the check writes the reason to `auto-update.failed` and turns auto-update off, as for a failed update. Rebuild by hand, then run `auto-update on`.
- `/var/lib/holographic-donkey/build-husk-base.log` holds the last 20 lines of the last build.
- A second machine does the same in its own `hd-host`.

### Auto-update on a second machine

A second machine (`add-host`) can follow the control plane by itself (#674).
Turn it on there with the same gate flags: `sudo ~/holographic-donkey/deploy/hd-setup auto-update on --approvers <IDs>`.
`on` stops if the control plane does not serve `GET /hosts/release` yet. Update the control plane first.

The order of updates:

1. The control plane updates, and its services check passes.
2. Only then does it write the commit to `/etc/holographic-donkey/release.json` in `hd-control`. `install`, `update`, `upgrade-control finish`, and the auto-update write it. A rollback never writes it.
3. Every 5 minutes, the timer on the second machine reads `GET /hosts/release` from `hd-host`, with the host token and the control plane's CA.
4. It installs that commit in `hd-host` only if the commit is on the branch, newer than the commit in `hd-host`, and a person approved it or a commit after it in the environment of the gate.
5. It waits until no turn runs on this host, for 1 hour at most, as on the control plane.
   It does not wait if the commit keeps the host protocol version of the commit in `hd-host`, as on the control plane.
6. The health check: `hd-host-agent` runs, and within 60 seconds the control plane accepts its connection.
7. On a failure, it installs the old commit again, writes the reason to `auto-update.failed`, and turns auto-update off. `hd-setup status` shows `FAILED` and the reason.
8. After each check, and after `auto-update on`, `auto-update off`, and `update`, it sends its status to `PUT /hosts/auto-update` from `hd-host`, for the Admin page (#704).
   The body is the status of this second machine, in the same form as the control plane's status file, plus `deployedCommit`, the commit in `hd-host`.
   The host token goes to curl on stdin, never on the command line.
   A text longer than 1000 characters is cut and ends with `…`.
   If the send fails, the command goes on and writes a warning to the journal. The Admin page then shows the older report.

After a change of the protocol version, the control plane refuses the old host agent until the second machine updates.
In that gap, the second machine takes no work, and its turns cannot start.
The gap is at most 5 minutes plus the install, because the timer does not wait for idle while the control plane refuses the host agent.
But if the update restarts incusd for a new library, the timer waits for idle in that gap too, for the turns and the CI jobs of this machine and for 1 hour at most ([#910](https://github.com/albany-raccoon-collective/holographic-donkey/issues/910)).
If the update fails in that gap, the rollback gives back a host agent that the control plane refuses, and the failure says so.
Then run `sudo ~/holographic-donkey/deploy/hd-setup update` on the second machine.

The second machine reads GitHub itself: `git` for the code, and anonymous API reads for the gate.
It makes at most 10 API calls each hour, because it can share a public IP with the control plane.

`update` on a second machine installs the commit of the control plane by default.
If the control plane does not answer at `/hosts/release`, `update` installs the head of the branch, and prints a warning that the host can be newer than the control plane.
`--commit <commit>` still installs the commit that you give.

One manual step for each second machine, after the first deploy of this feature on the control plane:

1. On the second machine, get the new `deploy/` files and install the control plane's commit: `git -C ~/holographic-donkey pull && sudo ~/holographic-donkey/deploy/hd-setup update`.
2. Then turn on auto-update there: `sudo ~/holographic-donkey/deploy/hd-setup auto-update on --approvers <IDs>`.

Without `auto-update on`, a second machine does not update by itself. Then run `update` on it after each update of the control plane.

## Upgrade hd-control to Ubuntu 26.04

An install from before [#407](https://github.com/albany-raccoon-collective/holographic-donkey/issues/407) has Ubuntu 24.04 containers, so `hd-control` runs Postgres 16.
`update` and auto-update keep these containers, and still update them in place.
They never make a new container: after an `update`, `hd-setup` prints a line that tells you to run `upgrade-control`.
New containers, from `install` or `add-host`, are Ubuntu 26.04.

`upgrade-control` moves `hd-control` to a new Ubuntu 26.04 container with Postgres 18, at the same commit:

1. It stops if a turn runs, or if `hd-control` already runs Ubuntu 26.04.
2. It stops `hd-server`, and copies from `hd-control` a database dump, `/etc/holographic-donkey` (the settings and the credential key), Caddy's data (with the root certificate that devices and `hd-host` trust), and the Redis data (the job queue).
   It keeps the dump on the machine as `/var/backups/holographic-donkey/upgrade-<commit>-<time>.dump`.
   The other files stay on the machine only until they are in the new container, so the credential key is never next to the dumps.
3. It stops the old container and renames it to `hd-control-old`.
   It does not delete or change its data.
   The new container takes its MAC address and its address `10.77.0.10`, so the DHCP lease and the proxy devices go with them.
   The old container does not start at a reboot.
4. It makes the new `hd-control`, with the same devices, and runs `install.sh control` with `HD_MOVE_DIR`.
   `install.sh` puts the files in place before the services start, and restores the dump through the `HD_RESTORE_DUMP` path.
5. It checks that the new container has the same Caddy root certificate, that `hd-server` answers, and that `hd-host` connects again.

If a step fails, `upgrade-control` deletes the new container, gives the old one its name, address, and MAC address again, and starts it.
The old container has its own database, as it was before the upgrade, so nothing is lost.
The project `hd` gets room for the third container (2 CPU, 6 GiB, 1 instance) while `hd-control-old` exists.

When the new `hd-control` works for you, delete the old container with `upgrade-control finish`.
To go back to the old container later, run `upgrade-control undo`.
It dumps the database of the new container to `/var/backups/holographic-donkey/undo-<time>.dump` first, because the old container does not have the changes made after the upgrade.
`undo` also repairs an upgrade or a rollback that a kill or a reboot stopped in the middle.
`install` and `uninstall` stop while `hd-control-old` exists, because they could lose its data: run `finish` or `undo` first.
After `undo`, run `update`, so that `hd-control` runs the same commit as `hd-host` again.
`upgrade-control` does not move `hd-host`.
`upgrade-host` moves it; see [Upgrade hd-host to Ubuntu 26.04](#upgrade-hd-host-to-ubuntu-2604).
The web UI is down from the dump until the new `hd-server` starts: 1 to 2 minutes in the tests, with a small database.
Do not start a turn before `upgrade-control` ends: the new `hd-server` answers during the last checks, and a rollback after them loses that turn.
Run `upgrade-control` in `tmux` or `screen`, so that a dropped SSH session does not stop it.
If a signal stops it, the rollback still runs.
The machine needs free disk for a second `hd-control` (about 5 GiB) until `finish`.
The nightly backup fails if it runs during the upgrade, because `hd-control` is stopped then.

## Upgrade hd-host to Ubuntu 26.04

An install from before [#407](https://github.com/albany-raccoon-collective/holographic-donkey/issues/407) also has an Ubuntu 24.04 `hd-host`.
`update` and auto-update keep it, and still update it in place.
After an `update`, `hd-setup` prints a line that tells you to run `upgrade-host`.
`upgrade-host` runs on the control plane's machine and on a second machine (`add-host`).

`upgrade-host` moves `hd-host` to a new Ubuntu 26.04 container, at the same commit:

1. It stops if an upgrade of `hd-control` is open, or if `hd-host` already runs Ubuntu 26.04.
   On the control plane's machine, it also stops if a turn runs.
   A second machine cannot read the turns, so run it there when no turn runs on that machine.
2. It stops `hd-host-agent`, and copies from `hd-host` the directories `/etc/holographic-donkey` and `/var/lib/holographic-donkey`.
   They hold the host token, the Incus client key, `host-agent.env`, the CA file, and the state of the host agent, with the backups of stopped husks.
   `hd-host` has no database.
   The copy stays on the machine only until it is in the new container, because it has the host token.
3. It stops the old container and renames it to `hd-host-old`, as `upgrade-control` does with `hd-control`.
   The new container takes its MAC address and its address `10.77.0.11`.
   The old container does not start at a reboot.
4. It makes the new `hd-host` and runs `install.sh host` with `HD_MOVE_DIR`, which puts the files in place before the host agent starts.
5. It checks that Incus trusts the client certificate of the new container, that the host agent can use the Incus API, and that the host agent registers again.
   The trust entry has the fingerprint of the client key, so the key must stay the same.
   On the control plane's machine, a new `host registered` line in the log of `hd-server` shows the register.
   On a second machine, the host agent must hold a connection to port 8443 of `CONTROL_ADDRESS` for 10 seconds, with no refusal in its log.
   A connection to the Incus API, also on port 8443, does not count.

The husks are VMs in the project `husks` on the machine, not in `hd-host`, so they stay as they are.
If a step fails, or a signal stops `upgrade-host`, it deletes the new container, gives the old one its name, address, and MAC address again, and starts it.
The project `hd` gets room for the third container (1 CPU, 1 GiB, 1 instance) while `hd-host-old` exists.

When the new `hd-host` works for you, delete the old container with `upgrade-host finish`.
To go back to the old container later, run `upgrade-host undo`.
It copies the state of the host agent in the new container to `/var/backups/holographic-donkey/undo-host-<time>.tar` first, because the old container does not have the husk backups made after the upgrade.
Each husk backup is one file in `var/lib/holographic-donkey/backups/` in that tar file.
To put one back in `hd-host`, list the files with `sudo tar -tf <tar file>`, then run:

```sh
sudo tar -xOf <tar file> var/lib/holographic-donkey/backups/<file> |
  sudo incus exec --project hd hd-host -- runuser -u hdhost -- sh -c 'cat >/var/lib/holographic-donkey/backups/<file>'
```

`undo` also repairs an upgrade or a rollback that a kill or a reboot stopped in the middle.
After a `kill -9`, run `upgrade-host undo`, then delete the work directory if it is there: `sudo find /tmp -maxdepth 2 -name files.tar`.
That `files.tar` has the host token and the Incus client key.
`install`, `add-host`, and `uninstall` stop while `hd-host-old` exists: run `finish` or `undo` first.
`upgrade-control` stops while `hd-host-old` exists, and `upgrade-host` stops while `hd-control-old` exists, so only one upgrade is open at a time.
No husk can start or stop while the host agent is down: about 1 minute in the tests.
Run `upgrade-host` in `tmux` or `screen`, so that a dropped SSH session does not stop it.
The machine needs free disk for two more copies of `/var/lib/holographic-donkey` during the upgrade, one in `/tmp` and one in the new container.
The husk backups make most of it, each up to `HD_BACKUP_LIMIT_MIB` (default 100 MiB).
`hd-host-old` keeps its copy until `finish`.

## A second machine

On the control plane's machine, install with `--remote-hosts`, so host agents on other machines can reach the husk listener on port 8443 of its LAN address.
Then make a host token:

```sh
sudo incus exec --project hd hd-control -- hd host add <second machine>
```

The second machine needs at least 10 GiB of free memory: 2 GiB for `hd-host` and the system, 4 GiB for one husk, and 4 GiB for a template build.
`add-host` plans the husk limits the same way as `install`.

On the second machine, copy `/var/lib/holographic-donkey/caddy-root.crt` from the control plane's machine, and run:

```sh
sudo ~/holographic-donkey/deploy/hd-setup add-host --control-address <control plane LAN address> --ca-file caddy-root.crt
```

It asks for the token without an echo.

## Container hosts

A host added with `add-host` can run its husks as unprivileged Incus system containers in place of VMs ([#56](https://github.com/albany-raccoon-collective/holographic-donkey/issues/56)).
VMs stay the default.
The kind is one setting for each host, and the person who owns the host chooses it.

```sh
sudo ~/holographic-donkey/deploy/hd-setup add-host --husk-kind container --control-address <control plane LAN address> --ca-file caddy-root.crt
```

### The risk that a container host takes on

**A container shares the kernel of the host machine. A VM has its own kernel.**

Public repos bring untrusted code into each husk: dependency install scripts, build scripts, and prompt injection through issues and files that makes the agent run commands. In a container, that code calls the host's kernel directly. Seccomp, AppArmor, and the user namespace block many calls, but they do not block a bug in the kernel itself. If the code uses one kernel bug to get out of its container, it is root on the host machine. Then it can:

- read and change every other husk on that host: their repos, their `~/.env` files with personal and project secrets, their Claude Code sessions, and their turn tokens while turns run;
- read the backups and the project templates on the host, which can hold project secrets that `.agents/setup` wrote;
- use the host agent's Incus certificate and host token, and ask the control plane for GitHub tokens for the husks on that host;
- if the control plane runs on the same machine (as on `chocolate`): read the database and the credential key, so every user's Anthropic credential, GitHub token, and secret;
- reach every device on the LAN from the host.

In a VM, the same kernel bug stays inside that husk. To get out, the code needs a second bug in QEMU or KVM.

So a container host is safe only if everyone who can start a thread on it trusts every repo that runs on it, and the host's kernel gets security updates quickly.

`add-host --husk-kind container` prints this text, and goes on only after you type `containers`.
`--yes` does not skip this question.
`--accept-container-risk` accepts the risk without the question, for a script.
A later run of a container host does not ask again.

`install` refuses `--husk-kind container` and changes nothing.
On the control plane's machine, an escape from one container reaches the database and the credential key, so the credentials of every user.

### What a container host does

- It skips the KVM check.
- If Incus has no storage pool, it makes the btrfs pool `hd` on a loop file in `/var/lib/incus`.
  Its size is the husk disk limit, 20 GiB for `hd-host`, and 10 GiB for images.
  If the file system has less free space, it stops.
  `uninstall` deletes this pool.
- If the pool uses the `dir` driver, it stops before it changes anything.
  `dir` does not limit the disk of a container, so one husk could fill the disk of the machine.
  Use a pool with disk quotas, such as btrfs, zfs, or lvm.
- It asks for a memory overcommit factor, from 1 to 10, default 2, or takes it from `--memory-overcommit <n>`.
  The planned memory limit of the project `husks` is this factor times the plan of a VM host.
  Incus counts the configured memory of each container in the limit, also of a stopped or frozen one, but a container uses only the memory that its processes use.
  Each husk keeps its own memory limit, so one husk cannot take more than its size.
  If many husks use their full size at the same time, the kernel stops processes in husks.
  The factor applies only when `hd-setup` plans the limit; `--husk-memory` gives the limit as it is, and a later run keeps the limit of the earlier run.
  The running count (`HD_RUNNING_HUSKS`), the instances, and the disk limit stay as for a VM host.
- It sets `restricted.containers.privilege=unprivileged` and `restricted.containers.nesting=block` on the project `husks`.
  The host agent refuses to start as `container` if the project allows privileged containers or nesting, or if the pool uses `dir`.
- It writes `HD_INSTANCE_KIND=container` in `/etc/holographic-donkey/host-agent.env` in `hd-host`, and builds `husk-base` as a container.
  `update` and auto-update build `husk-base` again with the same kind.
- It refuses `--nested-husks` above 0: containers do not allow nesting, so a project with nested Incus runs only on a VM host ([#809](https://github.com/albany-raccoon-collective/holographic-donkey/issues/809)).
- The husks use the same bridge `hdhusk0`, the same ACL `hd-husks`, the same port isolation, and the same `hd-husk-input` nftables rules as VM husks.
  The rules are the same for both kinds, but no test with real container husks has checked them yet.

To change the kind of a host, run `add-host` again with the other `--husk-kind`.
`hd-setup` refuses while the project `husks` has husks, and says which ones.
`husk-base` and the project templates do not count.
Wait until the husks are deleted, or delete them, then run `add-host` again.
It then builds `husk-base` again as the new kind, and the host agent finds the old templates stale and builds new ones.

### Container numbers

Measured on an Incus host for #56:

| | Container | VM |
| --- | --- | --- |
| Memory of an idle husk | 61 MiB | The memory that its guest touched, up to its size |
| Start to a running service | 2.5 to 2.8 s | 8.5 to 8.8 s to the first `incus exec` |
| Pause (freeze) | 41 to 46 ms | |
| Resume to the first `incus exec` | 99 to 117 ms | |
| Copy of a husk with its own UID map | 0.1 to 1.0 s | |

In a container, `df /` shows the size of the whole pool, not the husk's disk limit.
The limit still applies.

## How it fits together

| Part | Where | What |
| --- | --- | --- |
| `hd-control` | Container in project `hd`, on `hdctl0` | `hd-server` (user `hd`), Postgres, Redis, and Caddy |
| `hd-host` | Container in project `hd`, on `hdctl0` | `hd-host-agent` (user `hdhost`) |
| Husks | VMs in project `husks`, on `hdhusk0` | The base template `husk-base`, a template for each project, and the husks the host agent copies from them |
| Backups | `/var/backups/holographic-donkey` on the machine | A nightly `pg_dump`, the 14 newest |

Caddy in `hd-control` serves these sites with `tls internal`:

- `https://<web host>`, for browsers.
  Caddy passes it to `WEB_LISTEN` (`127.0.0.1:3000`).
- The portals, for browsers, on port 443 too: `*.local` with a certificate for each portal name in mDNS mode, or `*.<PORTAL_DOMAIN>` with one wildcard certificate in DNS mode.
  Caddy passes them to `PORTAL_LISTEN` (`127.0.0.1:3002`).
  See [Portals](#portals).
- `https://hd-control.internal:8443`, for host agents and husks.
  Caddy passes it to `HUSK_LISTEN` (`127.0.0.1:3001`).
  The dnsmasq of each bridge maps `hd-control.internal` to the control plane, so the clients send the name in TLS and Caddy gives them the right certificate.
  The host agent and husks trust Caddy's root certificate through `NODE_EXTRA_CA_CERTS`.

The two network ACLs hold the network rules:

- [`husks-acl.yaml`](husks-acl.yaml) on `hdhusk0`: husks reach the husk listener, the bridge's DNS, and public IPv4 addresses.
  All other traffic is rejected, so husks do not reach the web listener, the machine, the LAN, or other bridges.
- [`control-acl.yaml`](control-acl.yaml) on `hdctl0`: from outside the bridge, only two connections reach `hd-control`.
  Port 443 takes connections only from the LAN subnet, through the proxy device, which keeps the client's address.
  Port 8443 takes them only from `hdhusk0`, and also from the LAN subnet with `--remote-hosts`.
  Other bridges on the machine reach neither port.
  Bridge ACLs do not filter traffic between `hd-control` and `hd-host`, because they are on the same bridge.
  The LAN subnet is the subnet of the LAN address.
  To let more sources in, such as a VPN or a second VLAN, give `install` the full list with `--lan-subnet`, separated by commas, such as `--lan-subnet 192.168.1.0/24,100.64.0.0/10`.
  Each entry must be an IPv4 subnet in one of these ranges: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10` (shared address space, which Tailscale uses), or `169.254.0.0/16`.
  `hd-setup` refuses public ranges and `0.0.0.0/0`, and one entry must contain the LAN address.
  It refuses IPv6 entries, because the web UI listens only on the IPv4 LAN address ([#353](https://github.com/albany-raccoon-collective/holographic-donkey/issues/353)).
  It also refuses an entry that overlaps a bridge on the machine, such as `hdctl0`, `hdhusk0`, `incusbr0`, or `docker0`, because the instances on that bridge would match the rule; the error names the bridge.
  Later runs keep the list, and a new list changes the ACL.
  With UFW active, only traffic from the LAN subnets reaches the proxy devices, on any interface; see [UFW](#ufw).

The ACL cannot keep husks away from the machine itself: it allows public IPv4, which includes a public address of the machine, and Incus lets DNS reach every address of the machine before the ACLs run.
[`husk-input.nft`](husk-input.nft), loaded by `hd-husk-input.service`, lets traffic from `hdhusk0` to the machine through only for DHCP and for DNS to the bridge's own gateway, and drops the rest.

Bridge ACLs also do not filter traffic between two instances on one bridge.
`security.port_isolation=true` on the husks' network device stops husks from reaching each other.

Secrets stay outside the checkout `/opt/holographic-donkey/app`, in `/etc/holographic-donkey`, with mode 600:

- `hd-control`: `server.env` (root, because systemd reads it), `credential.key` and `github-app.pem` (owner `hd`).
- `hd-host`: `host-token` and the Incus client key in `incus/` (owner `hdhost`).

The credential key is a file, so it is never in the database dumps.

## Files

| File | Does |
| --- | --- |
| `hd-setup` | The setup script, on the machine |
| `install.sh` | Installs or updates one container: `install.sh control <commit>` or `install.sh host <commit>`. `hd-setup` pushes `deploy/` to `/opt/holographic-donkey/deploy` in each container and runs it there. |
| `server.env.example`, `host-agent.env.example` | The settings of the server and the host agent |
| `hd` | The server's CLI in `hd-control`: `hd migrate`, `hd host add <id>`, `hd admin create <name>`. It runs the command as the user `hd`. |
| `Caddyfile` | The Caddy sites. `render_caddyfile` in `lib.sh` adds the portal site. |
| `hd-server.service`, `hd-host-agent.service` | The two services in the containers |
| `build-husk-base.sh` | Builds or rebuilds `husk-base` with `husk/build-base.sh`, and adds Caddy's root certificate. Running husks keep the old template until the new one is ready. It stops before the launch if the project `husks` has less free disk than the build needs, and records the commit of the build in `user.hd.base-commit`. |
| `husks-acl.yaml`, `control-acl.yaml` | The two network ACLs |
| `husk-input.nft`, `hd-husk-input.service` | The nftables rule that keeps husks away from the machine, except DHCP and DNS |
| `lib.sh`, `bun.sha256` | Functions that both scripts use, with the Zabbly key fingerprint, and the checksums of the Bun releases. When `packageManager` in `package.json` moves to a new Bun version, add its lines to `bun.sha256`. |
| `backup.sh`, `hd-backup.service`, `hd-backup.timer` | The nightly database backup, on the machine |
| `auto-update.sh`, `hd-auto-update.service`, `hd-auto-update.timer` | Auto-update and its approval gate, on the control plane's machine. `auto-update.test.ts` tests its decisions without Incus or GitHub. The gate's workflow is `.github/workflows/deploy-approval.yml`. |
| `hd-mdns.service` | The mDNS name of the web UI, on the machine |
| `hd-portal-mdns`, `hd-portal-mdns.service` | The mDNS names of the portals, on the machine, in mDNS portal mode |
| `hd-setup.test.ts` | Tests the husk limits, the checks of the LAN subnets and their ACL rules, the portal steps, and the steps of `upgrade-control` and `upgrade-host` without Incus. It also tests the check of the Zabbly key with real gpg. |
| `testdata/` | Key files for the tests of the Zabbly key: the real Zabbly key, and two test-only keys without secret material |
| `hd-docker-forward.service` | Only on a machine with Docker; see below |
| `needrestart.test.ts` | Tests the needrestart config and the restart step of an update; see [Security updates](#security-updates-needrestart) |

## Names on the LAN

If the web host name ends in `.local`, Avahi on the machine announces it.
macOS, iOS, and Windows find it with no change.
The default name, `hd-<machine>.local`, has two labels, which every system finds.

A name with three labels, such as `hd.machine.local`, **does not resolve on Linux by default**: the usual `mdns4_minimal` entry in `/etc/nsswitch.conf` resolves only two labels.
On a Linux device, add the name with the machine's LAN address to `/etc/hosts`, or put `mdns4` after `mdns4_minimal [NOTFOUND=return]` in `/etc/nsswitch.conf` and write `.local` in `/etc/mdns.allow`.
Some Android versions also resolve only two labels.

For a name that does not end in `.local`, add it to your DNS server.

## Portals

A portal opens a web server that runs in a husk, such as a dev server, at its own host name, behind login ([#78](https://github.com/albany-raccoon-collective/holographic-donkey/issues/78)).
Thread members register the ports in the web UI.
The server setting `PORTAL_DOMAIN` chooses one of two modes:

| Mode | `PORTAL_DOMAIN` | Portal name | Setup on the LAN |
| --- | --- | --- | --- |
| mDNS (default for a `.local` web host) | `local` | `<thread id>-p<port>.local` | None |
| DNS | A domain, such as `husks.example.lan` | `<thread id>-p<port>.husks.example.lan` | One wildcard record on your DNS server |

For a web host that does not end in `.local`, portals are off until you give `--portal-domain`.
To choose a mode, run `install` with `--portal-domain local` or `--portal-domain <domain>`.
Later runs keep the choice.

**mDNS mode.**
Each portal is a separate browser site.
Caddy issues a certificate for a portal name at its first request, but only after the server says that the name is a registered portal (`/tls-ask` on `INTERNAL_LISTEN`, `127.0.0.1:3003`).
`hd-portal-mdns.service` on the machine reads the list of portal names every 2 seconds and announces each name at the LAN address with Avahi.
It reads the list through `/run/holographic-donkey/portal-names.sock`, a Unix socket that a proxy device of `hd-control` makes.
Only root can open the socket (mode 0600), and it connects only to the internal listener.
The internal listener listens only on `127.0.0.1` in `hd-control`, and Caddy does not serve it, so husks and the LAN cannot reach it.
A new portal resolves a few seconds after its registration.

**DNS mode.**
Caddy uses one wildcard certificate.
`hd-setup` cannot change your DNS server, so it prints the record to add:

```text
*.husks.example.lan -> <LAN address>
```

All portals share one browser site in DNS mode, so the server refuses requests that one portal sends to another (`Sec-Fetch-Site: same-site`).

In both modes, devices trust the portal certificates through the same Caddy root certificate as the web UI.
The husk template lets Vite accept the portal names (`HD_PORTAL_HOST_SUFFIX` in `host-agent.env`).

An install from before portals has `PORTAL_DOMAIN=husks.hd-portals.invalid` in `server.env`, and `update` and auto-update keep that value.
To turn portals on, run `update` first and then `install`, in that order.
`install` does not move the installed commit, and a server from before portals refuses `PORTAL_DOMAIN=local`.
So if the installed commit is from before portals, `install` stops before it changes anything and tells you to run `update`.
After `install` restarts `hd-server` with the new value, it checks that the server answers.
If the server does not answer, `install` puts the old `PORTAL_DOMAIN` back, restarts the server again, and stops with an error.
In mDNS mode, the socket device and the tmpfiles.d entry for `/run/holographic-donkey` stay after this stop.
They do no harm: the install state records them, so `uninstall` removes them, and the next `install` uses them again.
After this stop, the install state still has the new `PORTAL_DOMAIN`, and `server.env` has the old one.
So the next `install` without `--portal-domain` tries the new value again; give the old value with `--portal-domain` to keep it.
A change from mDNS mode to DNS mode removes the `hd-portal-names` device before the health check.
If the health check fails, `PORTAL_DOMAIN=local` comes back, but the device stays removed, so no portal name is announced until the next `install` in mDNS mode.

The server refuses a portal domain on the registrable domain of the web host, such as `husks.example.lan` for `hd.example.lan`.
`install` stops before it saves such a portal domain.
It compares the last two labels of the two names, so it also refuses two names that share a public suffix with two labels, such as `co.uk`.

Caddy 2.8 and later deprecate `ask` in `on_demand_tls`.
Ubuntu 24.04 and 26.04 both have Caddy 2.6.2, which does not have the replacement.
Before you upgrade Caddy, change the `Caddyfile` to the `permission http` module, and test again that Caddy issues no certificate when `/tls-ask` does not answer.

## Docker

Docker sets the iptables `FORWARD` policy to `DROP`, which stops the traffic of the Incus bridges.
If Docker runs on the machine, `hd-setup` installs `hd-docker-forward.service`, which lets `hdctl0` and `hdhusk0` through Docker's `DOCKER-USER` chain.
The network ACLs still filter that traffic.

## Security updates (needrestart)

On Ubuntu, `apt-daily-upgrade.service` installs security updates, and `needrestart` then restarts each service that uses an old library ([#797](https://github.com/albany-raccoon-collective/holographic-donkey/issues/797)).
A restart of `incus.service` stops the Incus API for some seconds, which cuts each open event stream and exec of the host agent and of CI jobs.
So `install`, `add-host`, `update`, and auto-update write `/etc/needrestart/conf.d/50-holographic-donkey.conf`, if needrestart is installed.
It tells needrestart not to restart `incus.service`, `incus.socket`, `incus-lxcfs.service`, and the `hd-*` units.
A restart of `incus-lxcfs.service` can break the `/proc` files that lxcfs gives to each running container, until the container restarts ([#860](https://github.com/albany-raccoon-collective/holographic-donkey/issues/860)).
The default `qr(^lxcfs)` rule of needrestart does not match the Zabbly unit name `incus-lxcfs.service`.
apt still installs the new library, and these units use it after their next restart, the next update of HD, or a reboot.
`uninstall` removes the file.

Each update runs `needrestart -b` before it installs the new commit.
This is true for `update`, and for auto-update on the control plane's machine and on a second machine.
Auto-update does this after its wait for idle.
It restarts each of these units that needrestart lists, except `incus-lxcfs.service`, and `incus.service` first.
No update restarts `incus-lxcfs.service`: it keeps the old library until the next reboot of the host.
When needrestart lists `incus-lxcfs.service`, the update log and `hd-setup status` show a line that says that a reboot of the host applies the new library.
It writes a line for each restart to its output, which for auto-update is the journal of `hd-auto-update`.
It does not restart `hd-auto-update.service`, which runs the update, or `hd-backup.service`, which uses the new libraries at its next start.
Before auto-update restarts `incus.service` or `incus.socket`, it also waits until no CI job runs on the self-hosted runners of this machine, because the restart cuts the jobs in the runner containers ([#862](https://github.com/albany-raccoon-collective/holographic-donkey/issues/862)).
During that wait, it drains the runners; see [The drain of the CI runners](#the-drain-of-the-ci-runners).
An update that does not wait for idle defers the restart of incusd; see [A deferred restart of incusd](#a-deferred-restart-of-incusd).
It counts each `Runner.Worker` process in `/proc` whose cgroup path has a segment `lxc.payload.<project>_<container>`, for each Incus project in `HD_CI_RUNNER_PROJECTS` (default `ci-runners`, a list separated by spaces).
The GitHub runner starts one `Runner.Worker` process for each job, and the process stops when the job ends.
The count needs no token, no GitHub API call, and no Incus API call.
An empty `HD_CI_RUNNER_PROJECTS` turns off the count: `sudo systemctl edit hd-auto-update`, then add `[Service]` and `Environment=HD_CI_RUNNER_PROJECTS=`.
The turns and the CI jobs share one wait start and one limit of 1 hour (and the cap of 3 hours), so a stuck or fake worker cannot hold a security restart for longer.
The result line gives both counts, for example `waiting: 0 turn(s) and 1 CI job(s) run.`, and at the forced start the journal gives the number of CI jobs that the restart can cut.
An update that does not restart incusd does not wait for the CI jobs.
After a restart of Incus, the update waits 60 seconds at most for the Incus API.
If the API does not answer, the update stops before it changes a container, and auto-update tries again at its next check.
The first auto-update to a commit with this change runs the earlier `deploy/` copy, so it does not write the file.
The next update writes it.
To write it at once, run `sudo ~/holographic-donkey/deploy/hd-setup update`.

### The drain of the CI runners

When auto-update will restart incusd, it drains the CI runners of this machine first, so the restart does not cut a CI job, such as a merge-queue job ([#1071](https://github.com/albany-raccoon-collective/holographic-donkey/issues/1071)).
An update that does not restart incusd does not drain.
The drain uses the file `/run/hd-ci-drain` (`HD_CI_DRAIN_FILE`):

- Drain start: auto-update writes the file, and the journal says "Drain start".
- While the file exists, the runner slot loops make no new runner container. New jobs wait in GitHub.
- At each check during the drain, auto-update deletes each `ghr*` container in `HD_CI_RUNNER_PROJECTS` that runs no CI job (no `Runner.Worker` process, as the count of CI jobs finds them), so an idle runner takes no next job. It writes one journal line for each deleted container.
- A container that runs a job stays, and its job runs to its end.
- After the restart of incusd, auto-update removes the file, and the journal says "Drain end". The loops then make new containers, and the jobs that wait in GitHub start.
- A check that has no restart of incusd to wait for removes a drain file that an earlier check left. `auto-update off` also removes it. `/run` is empty after a reboot.

The drain needs the runner slot loop on the host (`~/incus-setup` on chocolate, outside this repo) to check the file before it makes a new container, and to wait while the file exists.
A loop without this check makes new containers during the drain, and auto-update then only waits for the jobs, as before.
A runner that auto-update deletes in the drain was idle, so GitHub shows it offline until GitHub removes it.
A job can start in an idle runner between the check of `/proc` and the delete, but that window is short.
An empty `HD_CI_RUNNER_PROJECTS` turns off the drain.

### A deferred restart of incusd

A library security update, such as libexpat, makes needrestart list `incus.service`, but the HD code does not need the restart ([#1071](https://github.com/albany-raccoon-collective/holographic-donkey/issues/1071)).
So an update that does not wait for idle (the host protocol version stays) deploys the HD code at once, restarts the other held units, and does not restart incusd.
The journal says "Restart due since <time>", and `hd-setup status` shows the due restart.
Each later check of the timer then does this, while needrestart still lists an incus unit:

1. If no turn and no CI job runs, it drains, restarts incusd, deletes the old runner containers, and ends the drain. The journal says "Restart done", and the result is "restarted incusd for a new library".
2. Else, 24 hours after the restart became due (`HD_AUTO_RESTART_DEFER`, default 86400 seconds), it starts the drain, and waits for no turn and no CI job, for 1 hour at most (`HD_AUTO_MAX_WAIT`). Then it restarts incusd, also if jobs still run, and the journal gives the number of jobs that the restart can cut.
3. Else, it waits for the next check.

An update that waits for idle for its own reason, such as a new host protocol version, restarts incusd in its own window, with the drain, and that ends the due restart.
If needrestart no longer lists an incus unit, for example after a reboot, the due restart ends without a restart.
Until the restart, incusd keeps the old library, for 25 hours at most.

### CI runner containers after a restart of incusd

A restart of incusd cuts the CI jobs in the runner containers, and the old containers can stay ([#914](https://github.com/albany-raccoon-collective/holographic-donkey/issues/914)).
Before auto-update restarts incusd, it records the containers whose names start with `ghr` in each project of `HD_CI_RUNNER_PROJECTS` (`incus list --project <project> --format csv -c n`).
When incusd answers again, auto-update runs `incus delete -f --project <project> <name>` for each recorded container that still exists.
It does not touch a container that a slot loop made after the restart.
It writes one journal line for each deleted container, and one line for each failed list or delete, with only the project and container names.
A failed list or delete does not fail the update.
An update that does not restart incusd lists and deletes no runner container.
`hd-setup update` does not do this cleanup: it is only in auto-update.

The runner slot loop on the host is outside this repo, in `~/incus-setup` on chocolate.
Before the loop makes a new container for its slot, it must delete each old container of its own slot (`ghr<slot>-*`).
It must try a failed delete again, for example 5 times with 10 seconds between the tries.
The cleanup of auto-update covers only the restarts that auto-update does, not other restarts of incusd or a reboot of the host.

## UFW

If UFW is active when `install` or `add-host` runs, `hd-setup` adds the rules that the two bridges need, and records each one, so `uninstall` removes only those:

- On `hdctl0` and `hdhusk0`: DHCP in, DNS in to the bridge's own gateway, and routed traffic in from the bridge.
  On `hdhusk0`, the `hd-husks` ACL still filters that traffic, so husks reach only the husk listener and the internet.
  On `hdctl0`, the ACL lets all outgoing traffic through, so `hd-control` and `hd-host` reach the internet, the LAN, and other bridges, the same as without UFW.
- On `hdctl0` only: the Incus API port, so `hd-host` reaches Incus.
- On the control plane's machine: routed traffic from each LAN subnet and out on `hdctl0` to port 443 of `hd-control` (and 8443 with `--remote-hosts`), for the proxy devices.
  The rule has no input interface, so a LAN subnet that arrives on another interface, such as `tailscale0` or a VLAN interface, gets this path too.
  Traffic from the bridges of other Incus projects does not get this path, because `hd-setup` refuses a LAN subnet that overlaps a bridge on the machine.
  `hd-setup` checks the bridges only when it runs, so a bridge made after `install` inside a listed LAN subnet gets this UFW path to `hd-control`, as it already gets a path through the ACL.

Husks get nothing else on the machine: `husk-input.nft` drops all other traffic from `hdhusk0` to the machine before UFW sees it, also for a port that UFW opens to everyone.
A rule that UFW already had stays yours, and `uninstall` keeps it.
If you turn UFW on later, run `install` again.
`install` also removes a rule that an earlier version of `hd-setup` added and this version does not need.

## On chocolate

`chocolate` already runs Incus for `orb-vms`, `ci-vms`, and other projects.
Run `install` there with the names and limits from #51.
Make the [approval gate](#the-approval-gate) on GitHub, and then turn on auto-update with `ceceradio` (user ID `509475`) as the only approver:

```sh
sudo ~/holographic-donkey/deploy/hd-setup install --web-host hd-chocolate.local \
  --projects 2 --husk-memory 15GiB --husk-instances 8 --husk-disk 120GiB
sudo ~/holographic-donkey/deploy/hd-setup auto-update on --approvers 509475
```

Chocolate uses mDNS portal mode, the default for `hd-chocolate.local`.
An install from before portals gets them with these three steps, in this order.
Pull the clone, run `update` so that the installed commit has portals, and then run `install`.
The `install` run adds the socket device and `hd-portal-mdns`, turns on portals in `hd-control`, and builds `husk-base` again one time (10 to 20 minutes):

```sh
git -C ~/holographic-donkey pull
sudo ~/holographic-donkey/deploy/hd-setup update
sudo ~/holographic-donkey/deploy/hd-setup install --yes
```

The limits fit these VMs at the same time: the stopped `husk-base`, two project templates, two running 4 GiB husks, two stopped husks, and one template build.
The running husks and the build use at most 12 GiB of real memory.
The stopped VMs count 3 GiB in the limit, but use no real memory.
An install from before these limits (12 GiB, 4 instances, 70 GiB) does not fit two templates, so run this `install` command again to raise them.

After [#408](https://github.com/albany-raccoon-collective/holographic-donkey/issues/408) is deployed, and not before, chocolate can plan [paused husks](#paused-husks).
With 4 paused husks, 1 husk runs at a time, or 2 while no template build runs, and the running husks, the paused husks, and a build still use at most 12 GiB of real memory:

```sh
sudo ~/holographic-donkey/deploy/hd-setup install --paused-husks 4 --running-husks 1 \
  --husk-memory 27GiB --husk-instances 11 --husk-disk 180GiB
```

Chocolate's `hd-control` is from before [#407](https://github.com/albany-raccoon-collective/holographic-donkey/issues/407), with Ubuntu 24.04 and Postgres 16.
Move it to Ubuntu 26.04 and Postgres 18 one time, when no turn runs, in `tmux`.
If auto-update already deployed the newest commit, `update` installs the same commit again.

```sh
git -C ~/holographic-donkey pull
sudo ~/holographic-donkey/deploy/hd-setup update
sudo ~/holographic-donkey/deploy/hd-setup upgrade-control
```

Then open the web UI and check it.
When it works, delete the old container:

```sh
sudo ~/holographic-donkey/deploy/hd-setup upgrade-control finish
```

Chocolate's `hd-host` is from before #407 too, with Ubuntu 24.04.
Move it after `upgrade-control finish`, one time, when no turn runs, in `tmux`:

```sh
git -C ~/holographic-donkey pull
sudo ~/holographic-donkey/deploy/hd-setup update
sudo ~/holographic-donkey/deploy/hd-setup upgrade-host
```

It prints `hd-host runs Ubuntu 26.04` at the end.
Then run `sudo ~/holographic-donkey/deploy/hd-setup status`.
Check that it shows `hd-host: active`, and under Hosts a line `chocolate: host registered at <time>` with a time after the upgrade.
When it works, delete the old container:

```sh
sudo ~/holographic-donkey/deploy/hd-setup upgrade-host finish
```

If something is wrong before `finish`, go back to the old container with `sudo ~/holographic-donkey/deploy/hd-setup upgrade-host undo`.

Make one change by hand, because `ci-vms` is not part of Holographic Donkey.
Lower its memory, so a CI job and the husks fit at the same time, and record it with its undo step in `/home/cece/incus-setup/UNDO.md`:

```sh
incus project get ci-vms limits.memory   # write down the old value for the undo step
incus project set ci-vms limits.memory=8GiB
```
