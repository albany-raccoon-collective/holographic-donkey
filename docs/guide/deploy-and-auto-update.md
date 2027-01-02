# Deploy and auto-update

This page tells how a new HD version gets to the control plane and to the hosts.
A merge to `main` does not deploy. A person must approve each deploy on GitHub.
For the operator steps, read [deploy/README.md](../../deploy/README.md).

## What it is

An install of HD has a control plane machine and can have more host machines ("second machines", from `hd-setup add-host`).
`hd-setup` on each machine installs, updates, and rolls back HD.

**The approval gate.** Each push to `main` starts the workflow `deploy-approval.yml`.
Its one job uses the GitHub environment `chocolate`, so it waits until a required reviewer approves it.
Only a person approves. Agents cannot approve a deploy.
The approval of a commit also approves each commit before it that is not deployed yet.
This includes changes to `.github/workflows/` and `deploy/`, which run as root on the machine.

**Auto-update on the control plane.** When auto-update is on, a systemd timer checks every 5 minutes. It:

1. Reads the newest commit on the branch.
2. Finds the newest commit after the deployed commit that a person approved.
3. Takes it only if its check run `check` passed, and `test-incus` and `test-incus-container` passed or did not run.
4. Waits until no turn runs, for 1 hour at most. It does not wait if the new commit keeps the host protocol version: running turns then continue through the restart.
   A newly approved commit starts a new wait of 1 hour, but the update starts 3 hours after the first wait start at the latest.
   If the update restarts incusd, the wait also waits for the CI jobs on the machine, and drains the CI runners: running jobs finish, and new jobs wait in GitHub until the restart ends.
   An update that does not wait (same host protocol version) does not restart incusd for a new library. A later check restarts it when no turn and no CI job runs, or drains and restarts it 24 hours later at the latest.
5. Updates, then checks that `hd-server` and `hd-host-agent` answer.
6. Rebuilds the `husk-base` image if `husk/`, `packages/agent-runner/`, `packages/protocol/`, or `bun.lock` changed.

If the install or the check fails, auto-update rolls back to the old commit and turns itself off.
A failed `husk-base` rebuild does not roll back. Husks keep the old image, and the timer tries the rebuild again.

**Auto-update on a second machine.** The control plane publishes its commit after its update passes the check.
The timer on the second machine reads that commit and installs it if a person approved it, or a commit after it.
It waits for the turns on its own host, as the control plane does.
On a failure, it rolls back and turns itself off.

**Threads after an update.** A thread whose turn ran through an update gets a notice "HD updated at <time> (<commit>)".

## How to use it

### In the web UI

The **Admin** page (`/admin`) is for admins only. It shows:

- **Auto-update:** On or Off, the time of the last check, and the time and reason of the last failed auto-update.
- **Host auto-update:** a warning for each host whose last report has a failure.
- **Auto-update of each host**, under **Hosts:** for each host, its registration, its auto-update state, its last check, its last result, and its deployed commit. A report older than 15 minutes shows as no report.

An admin also sees a banner on each page when auto-update needs attention:
"Auto-update is off after a failure", "Auto-update failed", or "Auto-update has not run for 30 minutes".
The banner has the link **Open Admin**.

To approve a deploy, open the run of the commit on GitHub. Click **Review deployments**, then **Approve and deploy**.
Before you approve, read all changes since the deployed commit. `hd-setup status` shows the deployed commit and the link to the run.

### With MCP tools

No `hd` tool deploys, approves, or turns auto-update on.
A thread can watch the gate with `subscribe_github` and the kinds `deploy.waiting` and `deploy.completed`.
See [Wakes and subscriptions](wakes-and-subscriptions.md).

The web UI reads `GET /api/admin/auto-update` and `GET /api/admin/hosts`.
A host uses `GET /hosts/release` and `PUT /hosts/auto-update` on the husk listener, with its host token.

**On the machine.** An operator runs these commands:

```sh
sudo ~/holographic-donkey/deploy/hd-setup auto-update on --approvers <numeric GitHub user IDs>
sudo ~/holographic-donkey/deploy/hd-setup auto-update off
sudo ~/holographic-donkey/deploy/hd-setup status
git -C ~/holographic-donkey pull && sudo ~/holographic-donkey/deploy/hd-setup update
```

After a rollback, read the reason in `hd-setup status` and `journalctl -u hd-auto-update`, fix the cause, and run `auto-update on` again.

## Limits

- Auto-update is off by default. `install` does not turn it on.
- The timer checks every 5 minutes. It waits for idle turns for 1 hour at most (`HD_AUTO_MAX_WAIT`, default 3600 seconds).
- `HD_AUTO_RIDE_THROUGH=0` makes each update wait for idle turns.
- A wait ends 3 hours after the first wait start at the latest, also when the approved commit changes (`HD_AUTO_WAIT_CAP`, default 10800 seconds).
- A restart of incusd that only needrestart asks for waits 24 hours at most for a quiet check (`HD_AUTO_RESTART_DEFER`, default 86400 seconds). Until then, incusd keeps the old library.
- The drain of the CI runners needs the runner slot loop on the machine to make no new container while `/run/hd-ci-drain` exists (`HD_CI_DRAIN_FILE`).
- The control plane timer makes at most 30 GitHub API calls in an hour. A second machine makes at most 10.
- `--approvers` takes at most 20 numeric user IDs. The gate checks the ID, not the login.
- The timer never goes back to an older commit. `update` refuses an older commit.
- `update` keeps the 5 newest pre-update database dumps.
- A `husk-base` rebuild gets 6 tries for each commit, at most one try each hour. After 6 failed tries, auto-update turns off.
- The banner "Auto-update has not run for 30 minutes" shows when auto-update is on and its last check is older than 30 minutes.
- The environment settings on GitHub (required reviewers, branch `main` only, no admin bypass) are made by hand. Agents cannot make them.
- Never put a token that can approve deployments in a husk, an orb, a CI job, or a repo secret.

## Related

- [Threads and husks](threads-and-husks.md)
- [Wakes and subscriptions](wakes-and-subscriptions.md)
- [Auto-update in deploy/README.md](../../deploy/README.md#auto-update)
- [The approval gate in deploy/README.md](../../deploy/README.md#the-approval-gate)
- [Host release in the server README](../../apps/server/README.md#host-release)

## Source files

- `.github/workflows/deploy-approval.yml`: the approval job and its environment
- `deploy/auto-update.sh`: the auto-update check, wait, update, and rollback
- `deploy/hd-setup`: the `hd-setup` commands
- `deploy/hd-auto-update.timer`: the 5-minute timer
- `deploy/install.sh`: the install and update steps
- `deploy/README.md`: the operator steps and the gate settings
- `apps/server/src/host-release.ts`: `GET /hosts/release` and the "HD updated" notice
- `apps/server/src/host-auto-update.ts`: the auto-update status and host reports
- `apps/server/src/routes/admin.ts`: the admin auto-update and hosts routes
- `packages/protocol/src/host-release.ts`: the release and report shapes
- `packages/protocol/src/browser-api-auth.ts`: the auto-update alert
- `apps/web/src/pages/admin.tsx`: the Admin page panels
- `apps/web/src/Shell.tsx`: the auto-update banner
