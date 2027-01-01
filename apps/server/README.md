# Server

The control plane: thread server, job queue, scheduler, host hub, and the GitHub App connections that mint tokens for husks.

Owned by the **control plane** track (`track:control-plane`).
See [PLAN.md](../../PLAN.md#phase-2-core-four-tracks).
The browser API is in [API.md](API.md).

## Four listeners

| Listener | Setting | Serves | Who reaches it |
| --- | --- | --- | --- |
| Web | `WEB_LISTEN` (default `127.0.0.1:3000`) | The web UI, `/api/*`, and `/mcp` | Browsers and MCP clients, through Caddy |
| Husk | `HUSK_LISTEN` (default `0.0.0.0:3001`) | `/hosts/connect`, `GET /hosts/release`, `PUT /hosts/auto-update`, and `/model-proxy/*` | Host agents and husks |
| Portal | `PORTAL_LISTEN` (default `127.0.0.1:3002`) | Portal pages, by `Host` | Browsers, through Caddy |
| Internal | `INTERNAL_LISTEN` (default `127.0.0.1:3003`) | `GET /tls-ask?domain=` and `GET /portal-names` | Caddy, and the machine's mDNS service through a proxy device |

Husks run code that agents write.
Let husks reach only the husk port with a firewall, never the web, portal, or internal port.
The husk listener has no idle limit (`idleTimeout: 0`), so a model stream that is quiet while the model thinks stays open (#553).

## Host release

`GET /hosts/release` on the husk listener tells a host's auto-update which commit the control plane runs, and how idle the host is (#673, #70).
It uses the host token, as `/hosts/connect` does: `Authorization: Bearer <host token>`.
A request with `Origin` gets 403, a missing or unknown token gets 401, and another method gets 405.
The body is `HostRelease` from `packages/protocol`, with `Cache-Control: no-store`, and it is outside `PROTOCOL_VERSION`.
`commit` comes from `RELEASE_FILE` (default `/etc/holographic-donkey/release.json`), which deploy writes after an update passed its services check.
The server reads the file on each request; a missing or bad file gives `commit: null` and a warning, at most one each minute.
`runningTurns` counts the `running` turns on the husks of the calling host only.
`registration` is `accepted` while the host has a registered connection.
Else it is `refused-protocol` if the hub recorded an `incompatible-protocol` rejection for this host after its last accepted connection, and `none` if not.
The hub keeps the refusals in memory, so a restart of `hd-server` clears them.

## Host auto-update report

`PUT /hosts/auto-update` on the husk listener takes the auto-update report of a second machine (#702, option A of #691).
It uses the host token and the same refusals as `GET /hosts/release`: 403 with `Origin`, 401 for a missing or unknown token, and 405 for another method.
The body is `HostAutoUpdateReportSchema` from `packages/protocol`; a body that is not JSON or does not parse gets 400, and a body over 8 KiB gets 413.
The host comes from the token, never from the body, so a host writes only its own row.
The table `host_auto_updates` keeps one row for each host: the last report and `received_at`, the server's time when it got the report.
A new report replaces the row, and a good report gets 204.
`GET /api/admin/hosts` gives the row in `autoUpdate` of each host, or null when the host has no report.

## Terminal

A thread member opens the husk's shared tmux session in the browser (#77, #86).
`terminals.ts` serves `GET /api/threads/:id/terminal` on the web listener, and sends bytes and resizes over a `terminal` stream channel through the host hub, with credit for back pressure.
It wakes a paused or stopped husk, or starts a husk for a thread with none, and opens the channel under the thread's lock, so no terminal opens while a pause, stop, or lifecycle delete runs.
[API.md](API.md#thread-terminal-websocket) has the frames, the limits, and the close codes.

## Portals

A portal is a port of a thread's husk that the thread's members open in a browser (#78).
`portals.ts` has the portals API, the portal login, and the proxy.
The proxy sends each request over `portal` stream channels through the host hub, with one keep-alive agent for each husk and port.
Each husk has at most 32 open portal channels; an idle channel closes after 30 seconds.
`/tls-ask` answers 200 only for a registered portal name, so Caddy issues on-demand certificates only for portals.
`/portal-names` lists one registered name on each line, for the service that announces them with Avahi.
API.md has the login rules.
A service with a `portal` entry in the husk's services report registers its port by itself (#161), and when nothing answers on a port, the page shows the health of the service on that port.
`env.response` gives a husk its thread ID and its portal URL pattern, `https://<thread id>-p{port}.<PORTAL_DOMAIN>/`, from the same rule as the portal links (#162).
The pattern is null when the last label of `PORTAL_DOMAIN` is `invalid` (portals off), and for a domain that does not give a canonical URL, such as a Unicode domain; the server then logs `no portal URL pattern for husks`.

The model proxy from `packages/model-proxy` is mounted at `/model-proxy` on the husk listener.
Set `ANTHROPIC_BASE_URL` in husks to `https://<control plane>:<husk port>/model-proxy`.

## MCP endpoint

`/mcp` lets an MCP client, such as Claude Code, use the control plane as a user (#511).
`mcp.ts` checks the `Host`, the `Origin`, and the Bearer token, then gives the request to the SDK's `createMcpHandler`.
`mcp-tools.ts` holds the tool registry, with no HTTP code, so #370 can run the same tools for husk calls.
To add a tool, add it to `mcpTools` with a name, a description, a Zod input object, a scope, and a handler.
`callTool` caps each result at 20,000 characters (`MAX_RESULT_CHARS`), for every caller.
A tool that returns a list uses `fitPage`, so that a page holds as many items as fit.
`list_threads` makes the thread views of its page only, in rounds of 40, 80, and so on, until a round does not fit (#982).
`GET /api/threads` and `list_threads` make the views of a list with `threadViews` in `routes/threads.ts`: one query for each kind of data, for all threads of the list.
`store_list` makes its own pages, because its `nextAfter` can be a key of 256 characters, more than the room of `fitPage` (#773).
`store.ts` holds the object store for husks (#773): the access rules of the `thread` and `project` scopes, the limits, the versions, and the purge with a thread delete and a project delete.
`ci-rerun.ts` holds `rerun_failed_jobs` (#940): it runs only the failed jobs of a failed run of the thread's project repo, or of a cancelled run that no newer run of its workflow replaced (#1162), at most 2 times for each run (the table `ci_reruns`), with one-use GitHub App tokens that have only Actions read or Actions write.
`routes/store.ts` holds the read and delete routes of the project Store page, with the same rules.
The send tools (`start_thread`, `send_message`, `cancel_turn`, #513) call the same functions as their routes in `routes/threads.ts`, so a turn from a tool is billed to the token's user and gets that user's cap.
`start_subthread` (#613) makes a subthread, a thread with `threads.husk_thread_id` set to the thread that owns the husk.
A husk call can omit its `parentThreadId`, and a call to `/mcp` must give it (#788).
The husk lookups, the idle checks, and the lock of the turn pump (`Turns.withThread`) go to that owner, so the turns of one husk run one at a time.
A husk whose runner accepts `turnIdEnv` runs turns of its threads at the same time (#617), up to its limit of running turns (`MAX_TURNS_PER_HUSK`, #786).
[API.md](API.md#mcp-endpoint) has the checks, the tools, and the error codes.
`husk-mcp.ts` answers `husk.mcp`, the MCP calls of the agent in a husk (#370).
It runs each JSON-RPC message with `call` of `mcp.ts`, the handler of `/mcp`, as the sender of the turn that the call names, with scope `send` (#617).
The hub answers `husk.mcp` outside its frame queue, so a slow tool does not hold the host's other frames.
A call runs only when its `turnId` is a running turn of the husk (#592, #371), and runs as that turn's sender (#617).
A call whose `turnId` the host agent chose runs only while it is the husk's one running turn (#617).
A husk whose runner accepts `turnIdEnv` runs the turns of its threads at the same time, one for each thread (#617).
The server keeps the answer of each `husk.mcp` in memory, by host ID and `requestId`, for 5 minutes after the call ends (#629).
A frame that the host agent sends again after a reconnect gets the first answer, and does not run or count again.
Each host has at most 10,000 kept answers; at the limit, its oldest ended answer goes first.
`agent-limits.ts` has the husk call limits (#371): the start and send limits run in the transaction that inserts the message, under the sender's row lock, and the call rates count in memory.
`peers.ts` has HD peers (#706): Claude Code sessions outside HD, with a peer token (`hd_peer_`), and their messages.
A peer token on `/mcp` is a peer caller: `mcp.ts` gives it only `peerTools` of `mcp-tools.ts`, and never gives the peer tools to a user.
The thread tools `list_peers` and `send_to_peer` are in `mcpTools`, and check the peer's mode, the linked threads, and the husk call limits.
A peer message becomes a turn of the peer's owner, with the source `peer` and a header line (`harnessText` in `turns.ts`).
`peer_receive` waits in memory (`PeerInbox`) for a new message of its peer, so it works only with one server process.
`routes/peers.ts` has the owner's routes.
`wakes.ts` has wakes (#771): turn-end `notify` and thread subscriptions, wakeups, `husk.wake` from `hd-wake`, and the coalescing of wake turns.
A turn end writes its wakes to `wake_outbox` in its own transaction, and `Wakes.tick` delivers them and fires due wakeups, every 5 s after `start`.
`idle-wakeups.ts` moves the `fireAt` of idle wakeups (#942): `Wakes.wakeIn` calls it for each queued wake, and the turn start in `turns.ts` calls it, both under the thread's row lock.
Each wake takes the notify thread's row lock, and a wake joins a queued wake turn under that turn's row lock, so the pump's update to running orders with it.
[API.md](API.md#wakes) has the rules.

To add the endpoint to Claude Code, follow [Use from Claude Code](#use-from-claude-code).

## Use from Claude Code

These steps add `/mcp` to Claude Code on a LAN machine, such as the HD orchestrator on chocolate (#514).
The examples use chocolate's web host, `hd-chocolate.local`; use the host of your `WEB_ORIGIN` in its place.
Claude Code 2.1.353 or newer is necessary.

The HD orchestrator runs as a separate Claude Code session, as its own Unix user (#514, #538):

- The user is `hd-orch`.
  It has no sudo rights, is in no group other than its own, and has no access to hd-agent (chocolate's root helper).
  A prompt injection in the session cannot use your `gh` admin login, your git credentials, or your SSH keys, because they are in your home, not in the home of `hd-orch`.
- It has its own config directory (`CLAUDE_CONFIG_DIR`), with its own user settings, user MCP servers, login, and history.
  Project files in the working directory, such as `.claude/settings.json`, `.mcp.json`, and `CLAUDE.md`, still load.
- It uses its own small fine-grained GitHub token in `GH_TOKEN`, not the admin login of `gh auth login`.
- Its MCP token belongs to cece's own account, as a `send` token named for chocolate (#514, Q1 A), so each turn runs on cece's subscription.

Steps 2 to 4 run in your own shell, because they use sudo.
Steps 5 to 13 run as `hd-orch`, in the tmux session of step 4.
In those steps, `~` is the home of `hd-orch`, `/home/hd-orch`.
No step reads or writes a file in your own home.
Step 2 may change the mode of the home directory itself.

1. Make a token on the Account page, under MCP tokens.
   Give it a name such as `chocolate`, the `send` scope, and an expiry.
   Copy the value: the page shows it one time.
2. Make the user, in your own shell.
   `useradd` sets no password, so nobody can log in as `hd-orch` with one; you start its session with `sudo -iu`.
   `chmod 700` closes the home to other users, so that the token files in it are private.

   ```sh
   sudo useradd -m -s /bin/bash hd-orch
   sudo chmod 700 /home/hd-orch
   id hd-orch
   ```

   `id hd-orch` must show only the group `hd-orch`.
   If it shows `sudo`, `wheel`, or another group, remove the user with `sudo userdel -r hd-orch` and find out why `useradd` added the group.
   Your own home must not be readable by `hd-orch`.
   Run `ls -ld ~`.
   If the last three characters of the mode are not `---`, other users can read it, so run `chmod 750 ~`.
   `hd-orch` is not in your group, so mode 750 closes your home to it.
3. Trust Caddy's root certificate for Claude Code, in your own shell.
   On chocolate, the root certificate is `/var/lib/holographic-donkey/caddy-root.crt`.
   Only root can read that directory, and `hd-orch` has no sudo, so copy the certificate to its config directory with sudo.
   On another machine, copy the file from chocolate to `/home/hd-orch/.config/hd/caddy-root.crt` in the same way.

   ```sh
   sudo install -d -o hd-orch -g hd-orch -m 700 /home/hd-orch/.config
   sudo install -d -o hd-orch -g hd-orch -m 700 /home/hd-orch/.config/hd
   sudo install -o hd-orch -g hd-orch -m 0644 /var/lib/holographic-donkey/caddy-root.crt /home/hd-orch/.config/hd/caddy-root.crt
   ```

4. Start a tmux session as `hd-orch`, from your own shell.
   Run all the steps that follow in this session.

   ```sh
   sudo -iu hd-orch tmux new -s orch
   ```

   To come back to the session later, run `sudo -iu hd-orch tmux attach -t orch`.
   `sudo` logs these commands, and they contain no token.
5. Install Claude Code for `hd-orch`.
   `hd-orch` cannot run your `claude`, because your install is in your own home, which `hd-orch` cannot enter.
   The installer puts `claude` in `~/.local/bin`, so add that directory to `PATH` for this shell.

   ```sh
   curl -fsSL https://claude.ai/install.sh | bash
   export PATH=~/.local/bin:$PATH
   claude --version
   ```

   The version must be 2.1.353 or newer.
   In a new shell, set `PATH` again, as in the `export` line.
6. Make the session's config directory.
   `NODE_EXTRA_CA_CERTS` adds the certificate for Claude Code only.

   ```sh
   export CLAUDE_CONFIG_DIR=~/.claude-hd-orchestrator
   export NODE_EXTRA_CA_CERTS=~/.config/hd/caddy-root.crt
   mkdir -m 700 -p "$CLAUDE_CONFIG_DIR"
   chmod 700 "$CLAUDE_CONFIG_DIR"
   ```

   `mkdir -m` sets the mode only of a new directory, so `chmod` also fixes an existing one.

7. Log the session in to Claude Code, with its own config directory.
   Without `CLAUDE_CONFIG_DIR`, the login goes to the default `~/.claude` of `hd-orch`.

   ```sh
   export CLAUDE_CONFIG_DIR=~/.claude-hd-orchestrator
   claude auth login
   claude auth status
   ```

   `claude auth status` must show `"loggedIn": true` and `"configDirectory"` with `.claude-hd-orchestrator`.
8. Add the server.
   Set `CLAUDE_CONFIG_DIR` again first, also in a new shell, so that the token goes to the session's own `.claude.json`.
   `read -rs` reads the token at a hidden prompt, so it stays out of the shell history and the tmux scrollback.
   Paste the token from step 1, then press Enter.

   ```sh
   export CLAUDE_CONFIG_DIR=~/.claude-hd-orchestrator
   export NODE_EXTRA_CA_CERTS=~/.config/hd/caddy-root.crt
   read -rs HD_MCP_TOKEN
   claude mcp add --scope user --transport http hd https://hd-chocolate.local/mcp \
     --header "Authorization: Bearer $HD_MCP_TOKEN"
   unset HD_MCP_TOKEN
   ```

9. Check it. `claude mcp list` needs no model and no login.

   ```sh
   claude mcp list
   ```

   `hd: https://hd-chocolate.local/mcp (HTTP) - ✔ Connected` means that it works.
   `HTTP 401` with `"code":"unauthenticated"` means that the token is wrong, expired, or revoked.
   `UNABLE_TO_VERIFY_LEAF_SIGNATURE` or a similar certificate error means that `NODE_EXTRA_CA_CERTS` is not set or names the wrong file.
10. Keep the config file private.
    `$CLAUDE_CONFIG_DIR/.claude.json` holds the token value.
    Claude Code makes it with mode 600; keep it that way, and keep it out of backups that other people read.

    ```sh
    chmod 600 "$CLAUDE_CONFIG_DIR/.claude.json"
    ```

11. Give the session its own GitHub token.
    Make a fine-grained personal access token for this repo only, with only the permissions that the orchestrator uses.
    Set these repository permissions, and no others:

    | Permission | Access | The orchestrator needs it for |
    | --- | --- | --- |
    | Metadata | read | Every call. GitHub adds it to each token. |
    | Pull requests | read | `gh pr list`, `gh pr view`, and `gh pr checks`. |
    | Pull requests | write | `gh pr merge --squash --match-head-commit <sha>`. In this repo, which has a merge queue, `gh` runs the GraphQL mutation `enablePullRequestAutoMerge`, which adds the pull request to the queue. The GitHub documentation names no permission for it. |
    | Contents | write | The same `gh pr merge` command. Unconfirmed: a real merge on chocolate tests it. The REST merge endpoint needs Contents: write, but `gh` does not use it. |
    | Issues | read | `gh issue list` and `gh issue view`. |
    | Issues | write | `gh issue comment`, `gh issue edit` (for example `--add-label` and `--remove-label`), and `gh api -X PATCH repos/<owner>/<repo>/issues/comments/<id>` for a decision brief. |
    | Commit statuses | read | `gh api repos/<owner>/<repo>/commits/<sha>/status`, to read `review/agent`. `gh pr checks` also reads statuses. |
    | Commit statuses | write | `.agents/skills/reviewing-pull-requests/scripts/set-status.sh`, which sets `review/agent`. |
    | Actions | read | `gh run list`, to read the CI runs of a merge commit and the deploy approval workflow. |

    A fine-grained personal access token has no Checks permission, so the orchestrator reads CI with `gh pr checks` and `gh run list`, not with the check runs API.
    Do not give the token Administration, Workflows, or any organization permission.
    The token check after this step tests that the token has no organization permission.

    Write it to a private file without the shell history:

    ```sh
    install -d -m 700 ~/.config/hd-orchestrator
    read -rs GH_TOKEN && (umask 077; printf '%s' "$GH_TOKEN" > ~/.config/hd-orchestrator/gh-token)
    unset GH_TOKEN
    ```

12. Check that `hd-orch` has only the small token, no sudo, and no way to read your files.
    In the first check, replace `<your user name>` with your own user name.

    ```sh
    u=<your user name>; test -d /home/$u && ! test -x /home/$u && echo ok
    sudo -n true
    (export GH_TOKEN="$(cat ~/.config/hd-orchestrator/gh-token)"; gh auth status; gh auth token | cut -c1-11; gh api orgs/albany-raccoon-collective/hooks)
    ```

    - The first command must print `ok`.
      `hd-orch` cannot enter your home, so it cannot read your `gh` login or your SSH keys.
      If it prints nothing, the name is wrong or your home is open: close your home as in step 2.
    - `sudo -n true` must fail, with a message such as `sudo: a password is required` or `hd-orch is not in the sudoers file`.
      If it succeeds, stop the session, and remove the sudo rights of `hd-orch`.
    - `gh auth status` must show one account, with `GH_TOKEN` as its source, and no login from `~/.config/gh`.
    - `gh auth token | cut -c1-11` must print `github_pat_`, so the token is a fine-grained token.
      Never print the whole token.
    - `gh api orgs/albany-raccoon-collective/hooks` must fail with `HTTP 403` or `HTTP 404`, so the token has no organization admin rights.
      If it prints a list, make a new token with fewer permissions, and replace the old one.
13. Start the session with the same settings each time:

    ```sh
    PATH=~/.local/bin:$PATH \
      CLAUDE_CONFIG_DIR=~/.claude-hd-orchestrator \
      NODE_EXTRA_CA_CERTS=~/.config/hd/caddy-root.crt \
      ENABLE_CLAUDEAI_MCP_SERVERS=false \
      GH_TOKEN="$(cat ~/.config/hd-orchestrator/gh-token)" \
      claude
    ```

    `ENABLE_CLAUDEAI_MCP_SERVERS=false` stops Claude Code from loading the connectors of the account's claude.ai login, such as Google Drive, into the session.
    Without it, the session has tools that the orchestrator must not use.

To revoke a token, select Revoke next to it on the Account page.
The next request with it gets `HTTP 401`.
Then, as `hd-orch` in the tmux session, remove it from Claude Code with `CLAUDE_CONFIG_DIR=~/.claude-hd-orchestrator claude mcp remove --scope user hd`, and add a new token with step 8.

## Settings

| Variable | Meaning |
| --- | --- |
| `WEB_ORIGIN` | The web UI's origin, such as `https://hd.example.lan`. Must use https. |
| `PORTAL_DOMAIN` | `local` for mDNS mode, where each portal is `<thread id>-p<port>.local`. Any other value is DNS mode, such as `husks.example-portals.lan`, with a wildcard DNS record. In DNS mode, the server refuses to start if the domain shares a registrable domain with `WEB_ORIGIN`. |
| `PORTAL_LISTEN`, `INTERNAL_LISTEN` | See [Four listeners](#four-listeners). |
| `DATABASE_URL` | Postgres. |
| `REDIS_URL` | Redis, for the job queue, login rate limits, and the one-time portal login codes (60 seconds each). |
| `CREDENTIAL_KEY_FILE` | The key that encrypts credentials, GitHub tokens, and secrets for husks at rest. Make it with `hd key create`. Keep it out of Postgres and its backups. |
| `TRUST_PROXY` | `1` to take the client IP from the last `X-Forwarded-For` entry. Set it only behind Caddy. |
| `HUSK_TEMPLATE` | The base VM a host copies for a new husk when the project has no setup template, because its newest template build failed. With nested Incus on, the husk does not start: the turn fails with the build error and a link to the Projects page (#437). |
| `BUILD_TIMEOUT_MINUTES` | How long a setup template build may run. A build that has not answered by then fails, gets no more tokens, and new husks of the project start without setup. Default 60, for a slow `.agents/setup`. With nested Incus on, the husk does not start: the turn fails with the build error and a link to the Projects page (#437). |
| `GITHUB_EVENT_POLL_SECONDS` | How often the server reads the GitHub events of each watched repo (see GitHub events). Default 10 (#1046). |
| `BASE_BRANCH_POLL_MINUTES` | How often the server reads the base branch of each project with a thread used in the last 7 days, and builds a new setup template when it moved. Default 5. |
| `WEB_DIST_DIR` | The built web UI to serve, if any. |
| `AUTO_UPDATE_STATUS_FILE` | The auto-update status that `hd-setup` pushes into `hd-control` after each auto-update command, for the Admin page (#67). Default `/etc/holographic-donkey/auto-update.json`. |
| `RELEASE_FILE` | The release that deploy writes after an update passed its services check, as `{"commit": "<sha>", "at": "<time>"}`, for `GET /hosts/release` (#673). Default `/etc/holographic-donkey/release.json`. |
| `HUSK_PAUSE_AFTER_WORK_SECONDS` | A running husk pauses after this long without agent work (a queued or running turn) and `HUSK_PAUSE_AFTER_INTERACTION_SECONDS` without interaction. Default 300. |
| `HUSK_PAUSE_AFTER_INTERACTION_SECONDS` | See above. An interaction is a message, an open thread stream, the terminal, or a portal. Default 1200. |
| `HUSK_STOP_AFTER_SECONDS` | A paused husk stops after this long without use. A stop writes a backup on the host. Default 3600. |
| `HUSK_DELETE_AFTER_SECONDS` | A stopped husk is deleted after this long without use. The host keeps its backup for the thread's next husk. Default 604800 (7 days). |
| `HUSK_STOPPED_DELETE_AFTER_SECONDS` | The delete time of a husk with a current backup (#778). A husk is deleted this long after its last use, if a stop wrote its backup after that use, and if that is earlier than `HUSK_DELETE_AFTER_SECONDS`. A paused husk shows this time too, because its stop writes the backup first. A husk that stopped with no stop job, as after a host restart, keeps `HUSK_DELETE_AFTER_SECONDS`. The host keeps the backup, and a new message spawns a new husk from it. The new husk does not get the files that git ignores, the files in `$HOME` outside the Claude Code session, `/tmp`, or nested Incus and Docker state (#777). The value must not be more than `HUSK_DELETE_AFTER_SECONDS`. Default 86400 (24 hours), or `HUSK_DELETE_AFTER_SECONDS` if that is less. |
| `HUSK_ARCHIVED_DELETE_AFTER_SECONDS` | The delete time of an archived husk (#667). A husk is archived when its owner thread and all its subthreads that are not deleted are archived. Then the husk is deleted this long after its last use and the last archive, if that is earlier than the 7-day deadline (`HUSK_DELETE_AFTER_SECONDS`). This applies only when the husk has a backup from a stop that is newer than its last use. The host keeps the backup, and a new message spawns a new husk from it. The value must not be more than `HUSK_DELETE_AFTER_SECONDS`. Default 3600, or `HUSK_DELETE_AFTER_SECONDS` if that is less. |
| `HUSK_EVICTION_WINDOW_SECONDS` | When a husk needs room, the server stops or deletes an idle husk, but not one with an interaction in this window. Default 1200. |
| `HUSK_SWEEP_INTERVAL_SECONDS` | How often the server looks for idle husks. Default 60. |
| `MAX_CONCURRENT_TURNS` | How many turns a user can have running at one time, as the sender. An admin can set another cap for each user. Default 2. |
| `MAX_TURNS_PER_HUSK` | How many turns can run at one time in one husk, over the owner thread and its subthreads (#786). A whole number from 1 to 16. With no value, the limit is `max(2, huskSize.cpus)` of the husk's project; the server reads the project's size now, also for a running husk made before a size change. A turn over the limit waits with `waiting: "husk"`. `1` runs the turns of a husk one at a time. A husk whose runner does not accept `turnIdEnv` always runs one turn at a time. |
| `AGENT_STARTS_PER_TURN` | The threads that the husk calls of one turn can start (#371). Default 5. |
| `AGENT_OPEN_THREADS_PER_SENDER` | The open agent-started threads that a sender can have when a husk call starts one (#371). API.md says which threads are open. Default 8. |
| `AGENT_MESSAGES_PER_TURN` | The messages, starts included, that the husk calls of one turn can send (#371). Default 20. |
| `AGENT_MAX_HOP_COUNT` | The highest hop count of a message from a husk call (#371). Default 20. |
| `HUSK_CALLS_PER_MINUTE` | The `tools/call` messages of one husk in any 60 seconds (#371). Default 60. |
| `SENDER_HUSK_CALLS_PER_MINUTE` | The `tools/call` messages of the husks of one sender in any 60 seconds (#371). Default 120. |
| `PEER_CALLS_PER_MINUTE` | The `tools/call` messages of one peer token on `/mcp` in any 60 seconds (#706). A call over it gets `rate-limited`. Default 60. |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY_FILE` | The GitHub App. Set its callback URL to `<WEB_ORIGIN>/api/github/callback`. |
| `NOTION_INTEGRATION` | `on` serves the Notion integration (#495). Default `off`. |
| `NOTION_MCP_URL` | The Notion MCP server, an `https` URL. Default `https://mcp.notion.com/mcp`. |
| `AMP_INTEGRATION` | `on` serves the Amp integration at `https://ampcode.com/mcp` (#979). Default `off`. |
| `OAUTH_CLIENT_ID_URL` | The `https` URL, with a path, of the client ID metadata document (CIMD) of the Amp client (#979). With `AMP_INTEGRATION=on` and no value, the Amp integration is off. |

## Integrations

The integration gateway (#495) is in `src/integrations.ts`, and its routes are in `src/routes/integrations.ts`. API.md has the routes and the rules.

- A husk's `husk.mcp` with a `server` other than `hd` goes to the gateway, after the turn check of `src/husk-mcp.ts` and the husk call rates.
- The gateway uses only the grant of the sender of the call's turn. It sends each JSON-RPC message to the integration's MCP server (Streamable HTTP, JSON or an event stream), with that grant's access token and the MCP session of the turn.
- Notion uses dynamic client registration with the redirect URI `<WEB_ORIGIN>/api/integrations/notion/callback`. The server keeps one client for each issuer and redirect URI in `integration_clients`, so it registers one time. A new `WEB_ORIGIN` gives a new client, and each user must connect again.
- Amp (#979) has no dynamic client registration. Its client is the CIMD document at `OAUTH_CLIENT_ID_URL`, and the `client_id` is that URL: a public client with PKCE S256 and no secret. The document must list the redirect URI `<WEB_ORIGIN>/api/integrations/amp/callback`. The server never fetches the document and stores no Amp client.
- Grants are in `integration_grants`, sealed with the credential key and bound to the user and the integration. A refresh holds the row `FOR UPDATE`.
- The tests use a fake Notion (`src/test/fake-notion.ts`), never the real one.
- The Amp tests use a fake Amp (`src/test/fake-amp.ts`), never `ampcode.com`.
- A bad integration setting (`NOTION_INTEGRATION`, `NOTION_MCP_URL`, `AMP_INTEGRATION`, or `OAUTH_CLIENT_ID_URL`) does not stop the server (#1024). It turns that integration off.
- At start, the server writes one `warn` line `integration not available` for each such integration, with `integration` and `problem`. The `problem` text names the setting. It never holds the value.
- `GET /api/integrations` gives that integration `available: false` and the same `problem`. A bad core setting, such as `WEB_ORIGIN`, still stops the server.
- Discord (#496) is in `src/discord.ts`: the admin's bot token (sealed in `discord_bot`), the channel allowlist of each project (`project_discord_channels`), and HD's own Discord tools. `Integrations.call` gives each `discord` message to it. The tests use a fake Discord API (`src/test/fake-discord.ts`), never the real one.
- The Discord account link (#1048) is in `src/discord-link.ts`: the one-time codes of `/hd link` (only their SHA-256, in `discord_link_codes`) and `discord_links`. The router (#1048) is in `src/discord-router.ts`: the Discord project, its router thread, the admin switch (`discord_router`), and the router events of mentions in channels with no Discord subscription. `src/test/fake-gateway.ts` is the fake gateway socket of the tests.

## gh tokens for turns

Each turn gets its own `gh` token (#264). Only the relay gives it to the husk's `gh` wrapper, for each command (#269).
The turn's environment has no `GH_TOKEN`: `turn.start` always has `ghToken: null` (#1003).

- The server makes it when the turn starts, after the turn is `running`, with the same identity as the git token: the thread's creator (a scoped user token) or the app's bot (an installation token).
- It has Contents read, Issues write, and Pull requests write, for the project's repo only, so it cannot push.
- The server seals it in the turn's `turn_tokens` row (`gh_token_sealed`), and the relay serves it from there.
- When the turn ends, the server wipes it and revokes it on GitHub: `DELETE /installation/token` for the bot, and `DELETE /applications/{client_id}/token` for the creator.
  A failed revoke is logged as `gh token not revoked`, and the token lives until it expires.
- GitHub expires it after 1 hour for the bot, and at the scoped token's `expires_at` for the creator (GitHub user tokens last at most 8 hours).
  A turn that runs longer still has `gh`, because the relay makes a new token when the old one expires soon.
- The relay serves `permission: "gh"` only for the running turn that `x-hd-turn-id` names, while its turn token is valid. A request that names no turn, a turn that does not run in the husk, and the clone before a turn get `no-active-turn`, and another repo gets `repo-not-allowed`.
  It serves the turn's sealed token while it expires in more than `GIT_TOKEN_REFRESH_MS` (5 minutes) and is for the project's current repo and identity.
  Else it makes a new one for the turn's GitHub user (#755), seals it in the same row (`gh_expires_at`, `gh_repo`, `gh_login`), and revokes the old one. The turn's end revokes the one in the row, as before.
  A `gh` token never goes into `husk_git_tokens`.
- If GitHub refuses the token, for example because the App has no Issues permission, the turn runs without `gh`, and the server logs `the turn runs without a gh token`.

## Optional turn.start fields

A husk keeps the agent runner it was made with, and an older runner refuses a `turn.start` with a field it does not know (#331).

- The server sends `runner.hello` first on each new `agent-events` channel, and a newer runner answers with `runner.accepts` (#336).
- The optional fields are `effort`, `turnIdEnv`, and `integrations` (#495).
- Each `turn.start` has `turnIdEnv` (#617), so each waits for that answer, at most `RUNNER_ACCEPTS_TIMEOUT_MS` (5 s) and at most once for each channel.
- The server leaves out each field that the runner did not name. If it leaves out `effort`, the turn runs at the default effort, and the thread gets a notice with `kind` `old-runner-effort`, at most once for each turn.
- A stop during the wait ends the turn on the server, and no `turn.start` goes out, also for a resent `turn.start`.

## A host that is away

A host that disconnects keeps its turns for a deadline, `HOST_AWAY_DEADLINE_MS` (#763).
The deadline is the runner's `AGENT_EVENTS_DETACH_TIMEOUT_MS` plus 1 minute (6 minutes now), so the server never fails a turn that the runner could still finish.
The timer is per host and in memory, and a new `register` of the host cancels it.
A server start starts the timer for each host that has husks and is not connected.
When the deadline ends, the running turns in the host's husks and the queued turns of the threads whose husk is on the host fail with "The husk's host went offline. Send the message again when the host is back."
The first `turn.ended` of a turn wins, so a late `turn.ended` from the runner changes nothing.
A queued turn fails only while it is still queued, and the fails stop if the host registers again during them.
Tests set `hostAwayTimerMs` to run the timer often, and move the clock; the deadline does not change.
No turn becomes `running`, and no `wake` goes out, for a `running`, `paused`, or `stopped` husk whose host is not connected.
Before the deadline, the turn stays `queued` with no `waiting`, and the next `register` starts it.
After the deadline, the turn fails at once with the same reason.
The husk view shows the host status from the same record (#761): `hostOnline` is true while the host is connected, and `hostOfflineSince` is the time the deadline counts from.
A server start gives no time to a host with no live husks: it is offline, and its `hostOfflineSince` is null.
At each register and disconnect of a host, the stream sends a new view to each thread whose husk view is a husk on that host.

## git tokens for husks

The git credential helper asks the relay for a token, and the relay gives one only while a turn runs, or to a creating husk that clones (#43).

- The server keeps one git token for each husk, permission (read, write), and GitHub user, sealed in `husk_git_tokens`, with the same identity as the `gh` token (#765).
  Later git commands of the same user in the same husk reuse it, across turns.
  A bot token has the user `''`. A mint for one user never replaces or revokes the current token of another user.
- A token that expires within 5 minutes is not given out again: the next request gets a new one, and the server revokes the old one.
  A token for an earlier repo name or identity of the project is replaced the same way, and a mint also revokes such stale tokens of other users.
- These paths revoke the husk's git tokens at once, with no grace period: the husk pauses, stops, fails, or is deleted (a `husk.state` report, a lifecycle job, or a host that no longer lists the husk), a spawn fails, and the thread is deleted.
- A token that GitHub mints while the husk pauses or goes away is revoked and not given out.
- These paths leave a token until it expires (1 hour for the bot, the scoped token's `expires_at` for the creator):
  - The turn ends while the husk keeps running. A git command that still runs keeps working until the husk pauses; a new request between turns is refused.
  - GitHub refuses the revoke, or the server cannot reach it. The server logs `git token not revoked`.
  - The server restarts while a mint is in flight.
- The token sweep wipes expired rows; they need no revoke.
- Each served write token is also a grant in `git_write_grants`, for the thread of each turn that the request covers, stored before the husk gets the token (#776). `submit_review` reads these rows (API.md, "Reviews"). The sweep deletes a grant 90 days after its token expires.

## Base branch rules

When a project is created, and when the Projects page opens, the server reads the base branch's rules with `GET /repos/{owner}/{repo}/rules/branches/{branch}` and a read installation token (#43).
`non_fast_forward` means force-push is blocked, and `deletion` means deletion is blocked.
The endpoint returns only active rulesets, from the repo and its organization, and gives the `ruleset_id` of each rule.
It does not show classic branch protection or a ruleset's bypass list, so the server also reads them with an installation token that has Administration read (#295):
- `GET /repos/{owner}/{repo}/branches/{branch}/protection`: `enforce_admins.enabled`, `allow_force_pushes.enabled`, and `allow_deletions.enabled`. A 404 with the message `Branch not protected` means that the branch has no classic protection.
- `GET /repos/{owner}/{repo}/rulesets/{ruleset_id}`, for each ruleset with a `non_fast_forward` or `deletion` rule: `bypass_actors`. GitHub sends `bypass_actors` only to a caller with write access to the ruleset, so a missing field is a failed read, not an empty list.

Force-push or deletion is blocked if a ruleset with an empty bypass list blocks it, or if classic protection blocks it with `enforce_admins` on.
The answer names each rule that blocks an action but that some actors can bypass: `ruleset` or `classic`.
If the app has no Administration read (403), or one of these reads fails, the answer keeps the ruleset-only result with `fullCheck: false`, and the server logs `branch protection read only in part`.
The web UI then says that classic protection and bypass lists could not be checked, and never says "not protected".
If the rulesets read fails, the answer is `unknown`, never "unprotected", and the server logs `branch rules not read`.

## GitHub App

Register the app on GitHub under Settings, Developer settings, GitHub Apps, with these settings.
The setup prompt in Settings › GitHub (`githubAppSetupPrompt` in `apps/web/src/pages/projects.tsx`) gives the same settings, so change both together.

- Homepage URL: the web origin (`WEB_ORIGIN`).
- Callback URL: `<WEB_ORIGIN>/api/github/callback`.
- Webhook: clear "Active", so the app has no webhook URL.
  The server has no webhook route, and GitHub cannot reach a server on the LAN (PLAN.md), so the server polls GitHub.
- Where can this GitHub App be installed: select "Any account".
  GitHub makes a new app "Only on this account", and then a user cannot add repos from a personal account or from another organization.
  Anyone can see and install an app on "Any account".
  The server can mint a token for each installation, so an install by a person that you do not know gives the server access to that person's repos.
- Expire user authorization tokens: on or off.
  The server accepts both. It refreshes a user token only when GitHub gives it an expiry.
- Account permissions: none.
  The calls for the signed-in user (`/user`, `/user/installations`, and `/user/installations/{id}/repositories`) need no permission.
- Also make a client secret and a private key. Set their variables in `server.env` (see Settings):
  - `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, and `GITHUB_APP_CLIENT_ID`: from the app's page.
  - `GITHUB_APP_CLIENT_SECRET`: the client secret.
  - `GITHUB_APP_PRIVATE_KEY_FILE`: the path of the private key `.pem` file.

Repository permissions, each with the code that needs it (`repoPermissions` and `branchRules` in `src/github.ts`):

| Permission | Access | Why |
| --- | --- | --- |
| Contents | Read and write | Write is for `git push` from husks. Read is for `git clone` and `git fetch`, for the `gh` token, for the base branch poll (`GET /repos/{repo}/commits/{branch}`, in Setup templates), and for the push history of `submit_review` (`GET /repos/{repo}/activity`, #776). |
| Issues | Read and write | The `gh` token (#264) reads and writes issues and comments. |
| Pull requests | Read and write | Husks push pull request branches, and the `gh` token opens and changes pull requests. |
| Commit statuses | Write | The server sets `review/agent` for `submit_review` (#776), with a token that has only this permission, for one repo, minted for one call and revoked after it. No husk token gets it. The installation owner must approve this permission on GitHub after it is added. Until then, `submit_review` gets `status-not-allowed`. |
| Administration | Read | The server reads classic branch protection and ruleset bypass lists (#295). No husk token gets it, and the app cannot change a setting with it. |
| Metadata | Read | GitHub adds it to every app. |

The app can read commit statuses, because Commit statuses write includes read (#776), but it has no permission to read Actions runs.
The GitHub event poller (see GitHub events) reads Actions runs and commit statuses with a token for Contents, Issues, and Pull requests read.
GitHub lets any token read the CI results of a public repo, so this works for public repos.
On a private repo, these two reads can answer 403 or 404: the poller logs `github event list read failed` or `github status read failed`, and still reads the other lists.
To read CI on private repos, add Actions read to the app (it has Commit statuses write since #776), add Actions read and Commit statuses read to the event token, and update this section, `deploy/README.md`, and the setup prompt.

## GitHub events

`github-events.ts` reads the new GitHub events of each watched repo, and stores each event one time in `github_events` (#578).
GitHub cannot reach the control plane on the LAN, so the server polls GitHub.
The poller watches the project repo of each active GitHub subscription (#579).
With no subscription, it sends no request.

- `GITHUB_EVENT_POLL_SECONDS` sets the time between two polls.
  Default 10 (#1046), so that an idle subscribed thread gets an event in about 10 to 25 s: the poll, the list lag, the 10 s join wait, and the 5 s delivery tick.
  The rate-limit measurement for the 10 s poll is on #1046.
- Each poll reads 4 lists of each watched repo, each with the ETag of its last answer: issues and pull requests (all states, by update time), issue comments, pull request review comments, and Actions runs.
- An unchanged list answers 304, which costs no rate limit.
- When a list changed, the poller reads more pages until it reaches its cursor, the newest update time that it read before.
  It reads at most 10 pages, and logs `github event list has more pages than the poller reads` when there are more.
- It also reads items up to 5 minutes before its cursor, because a list can show an item late, with its earlier time.
  In a check on GitHub, a review changed the pull request's `updated_at` in the issues list between 5 and 65 s after the review.
  The event keys stop repeats, so two events with the same time are both stored, and one event is stored one time.
- The first poll of a repo starts from now: it stores no old events.
  After a stop of the server, the next poll reads from the saved cursors, so it stores the events of the stop.
- The poller saves the ETag and the cursor of a list only after it stored the list's events and tracked its pull requests.
  If a read fails, the next poll reads the list again.
- Actions runs: the poller also reads the queued and the in-progress runs (`?status=queued` and `?status=in_progress`), each with an ETag.
  It keeps each run that is not completed in `github_poll_runs`, and reads it (`GET /actions/runs/{id}`) with its ETag on each poll until it completes, for at most 3 days.
  A re-run keeps its first `created_at`, so it can be far down the runs list, but these lists show it.
  A re-run that starts and completes between two polls is stored only if it is in the pages of the runs list that the poll reads.
- Tracked pull requests: at the first poll, the 50 open pull requests that GitHub updated last.
  After that, each pull request that changes in the issues list.
  At most 50 open ones for each repo: the 50 that the poller saw change last.
- For each tracked open pull request, the poller reads its reviews and the commit statuses of its head on each poll, each with an ETag.
  A commit status does not change a pull request in the issues list, and a review changes it late, so the poller does not wait for a change.
- When a tracked pull request closes, the poller reads its reviews and statuses one more time, and then no more.
- For each pull request that changed since the poller last handled it, it reads `GET /pulls/{n}` for the head.
  For each new close, it reads `GET /issues/{n}` for the person who closed it.
  An item in the overlap that the poller handled before gets no more reads.
- Event kinds: `issue.opened`, `issue.closed`, `issue.comment`, `pr.opened`, `pr.closed`, `pr.merged`, `pr.review`, `pr.review_comment`, `ci.completed` (a completed Actions run), `pr.pushed`, `deploy.waiting`, `deploy.completed`, and `status.changed` (a commit status of `success`, `failure`, or `error`, #925).
- GitHub gives a merge-queue run no `pull_requests`. When a run's head is in the repo itself and its branch is `gh-readonly-queue/<base>/pr-<n>-<sha>`, the poller gives the run PR `n` as its number and pull request (#1046), so a subscription on that PR sees a merge-queue CI failure.
- For the `ci.completed` of a run, the store also keeps `pending_runs`: the other runs of the same head in `github_poll_runs` when the poller stored the event (#925). The `settled` ci mode of a subscription uses it.
- Each event has a unique key, the kind, the repo, the number, the SHA and branch if it has them, the pull request numbers of a CI result, the actor, `author_association`, the link, the time, and an excerpt of at most 500 characters.
- The store removes NUL characters from the text, because Postgres text cannot hold them.
- The server deletes an event 7 days after it stored it.
- If GitHub answers with a rate limit, the poller sends no request for that installation until the time that GitHub gives (`retry-after`, or `x-ratelimit-reset`), or for 60 s if it gives none.
  It logs `github rate limit is low` when fewer than 500 requests are left.
- If one list or call answers 403 or 404, the poller logs it and still reads the others.
- If the poll of one repo fails, for example because the app can no longer make a token for it, the poller logs `github event poll of a repo failed` and polls the next repo.
- Readers read only `GithubEventStore`.
  A webhook relay can replace the poller later and write to the same store.

## Event log

`event-log.ts` holds the event log (#1036 part 2, #1044).
- Each change writes one `hd_events` row in its own transaction: the triggers of the migration `20261231T1900-event-log.sql` for turns, subthreads, husks, notices, GitHub subscriptions, and GitHub events, and `endedThreadSubscriptions` for thread subscriptions.
- A new row has no `seq`. `sequenceEvents` gives the seqs in order under the row lock of `hd_event_state`, so a reader with a cursor never misses an event that commits late.
- The same transaction queues the wakes of each event in `event_wakes`, and moves the cursor (`after_seq`) of each thread subscription that it matched.
- `Wakes.tick` gives the seqs, delivers the outbox and `event_wakes`, and deletes the events older than 7 days.
- `thread_subscriptions.on_events` and `turns.notify_on` hold the `on` of a subscription and of a notify (#1095). The turn-end outbox reads them too, so an `on` with no `ended` gives no turn-end wake.

## GitHub subscriptions

`github-subscriptions.ts` holds the GitHub subscriptions of threads and sends their events to the threads as messages (#579).
[API.md](API.md#github-subscriptions) has the rules.

- The matcher reads `github_events` after its cursor in `github_match_state`, and adds one `github_deliveries` row for each thread and matching event, in the transaction that moves the cursor.
- The delivery inserts the message and sets `turn_id` on its delivery rows in one transaction, with the thread's row lock, so a restart neither loses nor repeats an event.
- An archive and a delivery take the same row lock.
  The archive ends the subscriptions and drops the waiting rows in its commit.
  A delivery sends nothing to an archived thread, so an event never unarchives a thread.
- Each event also stores the author of its issue or pull request (`subject_author`, `subject_association`) and, for CI, the head repo (`head_repo`).
  The poller reads them from the issues list, `GET /pulls/{n}`, and the runs list, and keeps them for each tracked pull request.
- `tick` runs every 5 s, and soon after the store records new events.
- The matcher skips an own comment of the thread (#941): it reads the thread's `turn_events` for a `tool.result` with the comment's URL, and the `tool.call` of that result with `toolKind: "shell"` for a command that writes a comment. It reads old rows of the Claude Code shape through `fromClaudeCode()` (#1084).
- A message goes through `Wakes.wakeIn` (#1044): it joins a queued wake turn of the subscriber, else it makes a turn only when the thread is idle or its first row waited 5 min (#941), and the thread is under the hourly cap.
- Each GitHub event is also in the event log, as one `hd_events` row for each project of its repo; the message names its `seq` for the overflow line.

## Setup templates

`templates.ts` keeps one setup template for each project on each host (#81 part E).
It sends `build-template` jobs, and polls GitHub for base branch moves with `If-None-Match`, because GitHub cannot reach the control plane on the LAN.
One build runs for each project on each host at a time.
A build gets a read token for its repo with `token.request`, with the build job's ID in `huskId`, only while it runs, and only on the host that runs it.
It gets the project's secrets (never personal secrets) with `env.request` by the same rules, and the server saves the project's secrets version on the template at that time (#97).
Each project secret change increments `projects.secrets_version`.
A template with a lower version is out of date: a spawn never copies it, and the server builds it again.
After each host registers, the server sends `templates.prune` with the newest 10000 deleted projects, and it sends `templates.prune` with one project to each connected host when that project is deleted (#209).
The list never holds a live project.

## Commands

```sh
bun apps/server/src/main.ts key create /etc/holographic-donkey/credential.key
bun apps/server/src/main.ts migrate
printf '%s' "$ADMIN_PASSWORD" | bun apps/server/src/main.ts admin create admin
bun apps/server/src/main.ts host add chocolate   # prints the host token one time
bun apps/server/src/main.ts serve
```

`admin create` makes the first account, and works only while no admin exists.
Everyone else joins with an invite link from the admin.

## Migrations

Each migration is one SQL file in [`src/migrations/`](src/migrations/) (#967).
`migrate` in `db.ts` runs at each start, and runs each file that the database does not have, in the order of the file names, each in its own transaction.
The table `schema_migration_names` records the name of each file that ran.
To add a migration:

1. Add one file `src/migrations/YYYYMMDDTHHMM-<slug>.sql`, with the UTC time when you write it, such as `20261230T1415-thread-labels.sql`.
   The slug has only `a-z`, `0-9`, and `-`.
   Get the time stamp with `date -u +%Y%m%dT%H%M`.
2. Start the file with `--` comments that give the issue number and what the change is for, then the SQL.
3. Never edit, rename, or delete a file that has shipped. Add a new file instead.

Two pull requests that each add a file do not conflict, and both files run on the next start, also if the later merge has the older time stamp.
So a migration must not need a migration of another open pull request; such work waits until the other pull request merges.
The files `0001-<slug>.sql` to `0048-<slug>.sql` are the migrations from before #967, when the version of a migration was its index in one array in `db.ts`.
On the first start after #967, a database that has `schema_migrations` with versions 1..N gets the names of the first N files, with their `applied_at`, and none of them runs again.
`schema_migrations` stays as it was, so the code from before #967 still runs after a rollback.
`migrate` refuses to start, with an error that names the file, when:

- a file name is not a legacy name or a time stamp name;
- the legacy names have a gap, or a new file has a number name;
- a migration that ran has no file, as after a rename;
- `schema_migrations` has a gap in its versions;
- a legacy migration did not run, but a later one did.

Two starts at the same time, such as `serve` and an `hd` command, run each migration once: each transaction inserts the name first, so the primary key makes the second start wait, then skip the migration.
An advisory lock makes them create `schema_migration_names` and map the legacy versions once.
The server runs from the repo checkout (`deploy/hd-server.service` runs `bun apps/server/src/main.ts`), so `migrate` reads the files from the directory next to `db.ts`, and nothing bundles them.

## HTTPS on the LAN

The web UI needs HTTPS, also on the LAN, because the session cookie is `__Host-` and `Secure`, and passkeys need a secure origin.
Caddy serves it with its own local certificate authority.

1. Install Caddy on the control plane.
2. Write this Caddyfile, with your names:

   ```caddyfile
   hd.example.lan {
     tls internal
     reverse_proxy 127.0.0.1:3000
   }
   ```

3. Run `caddy run`, then `caddy trust` on the control plane.
4. Copy Caddy's root certificate to each device that uses the web UI.
   It is at `~/.local/share/caddy/pki/authorities/local/root.crt` for the user that runs Caddy, or `/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt` for the system service.
5. Trust it one time on each device:
   - macOS: open it in Keychain Access, add it to System, and set it to Always Trust.
   - Windows: open it, choose Install Certificate, Local Machine, Trusted Root Certification Authorities.
   - Linux: copy it to `/usr/local/share/ca-certificates/` and run `sudo update-ca-certificates`.
     Firefox has its own store: Settings, Certificates, Import.
   - iOS: install the profile, then turn it on in Settings, General, About, Certificate Trust Settings.
   - Android: Settings, Security, Encryption and credentials, Install a certificate, CA certificate.
6. Set `TRUST_PROXY=1` so rate limits see each browser's address.

Host agents connect to the husk port.
Put it behind Caddy with `tls internal` as well, or give host agents the CA certificate.

## Tests

`bun test apps/server` runs every test with PGlite (Postgres in WebAssembly) and an in-memory Redis, so no services are needed.
Set `HD_TEST_DATABASE_URL` to a Postgres server URL, such as `postgres://postgres:pw@127.0.0.1:5432/postgres`, to run them against real Postgres instead; each test makes and drops its own schema (`test_<random>`) in that database.
In CI, the required job `server-postgres` in [`server-postgres.yml`](../../.github/workflows/server-postgres.yml) runs them on Postgres 18 on a self-hosted runner on `chocolate`, whose base image provides the PGDG binaries.
`activeUser()` in `src/test/harness.ts` makes a user with an active session through `Sessions.create()`, with no login, so most tests pay for no Argon2id check.
Test users share one password hash, made once for each run with the production Argon2id cost.
Only the login tests that must fail many logins have a longer timeout.
`test-imports.test.ts` fails if a file outside `src/test/` imports from it.
The opt-in test in `github.live.test.ts` runs against a real test GitHub App on a scratch repo when its `HD_TEST_GITHUB_*` variables are set.

### Real Claude Code test

```sh
HD_CLAUDE_PATH=/path/to/claude bun run test:mcp-claude   # in this directory
```

`src/test/real-claude-mcp.ts` starts the server with the harness and a fake host, makes a `send` token, and adds `/mcp` to Claude Code with the steps in [Use from Claude Code](#use-from-claude-code), in a temporary `HOME` and `CLAUDE_CONFIG_DIR` (#514).
A TLS front with a test CA plays Caddy, and Claude Code trusts the CA through `NODE_EXTRA_CA_CERTS`.
Step 1 runs `claude mcp list` and checks `Connected`, the 401 text for a wrong token, the error without `NODE_EXTRA_CA_CERTS`, and a `${HD_MCP_TOKEN}` header.
Step 2 runs `claude -p`, which starts a thread with `start_thread`, reads its events with `read_events` until `turn.ended`, and replies with `send_message`.
Then the test checks in Postgres that both turns ended and have the token's user as sender.
Step 2 needs `HD_TEST_CLAUDE_OAUTH_TOKEN`, a Claude subscription OAuth token for the client's own model calls, and prints `skipped` without it.
Without `HD_CLAUDE_PATH`, the test prints `skipped` and exits 0.
`HD_TEST_CLAUDE_MODEL` sets the client's model (default: `haiku`).
CI does not run it.

To run the test as `hd-orch` on chocolate, in the tmux session of [Use from Claude Code](#use-from-claude-code), first clone the repo and install Bun for `hd-orch`.
`hd-orch` has no sudo and chocolate has no `unzip`, so the Bun install reads the zip with Python and checks it against [`deploy/bun.sha256`](../../deploy/bun.sha256).
The clone uses the `GH_TOKEN` of step 11, which must be able to read the repo.
Use `bun-linux-x64-baseline` in place of `bun-linux-x64` on a CPU without AVX2, and `bun-linux-aarch64` on an arm CPU.

```sh
export PATH=~/.local/bin:$PATH
GH_TOKEN="$(cat ~/.config/hd-orchestrator/gh-token)" \
  gh repo clone albany-raccoon-collective/holographic-donkey ~/holographic-donkey
cd ~/holographic-donkey
v=$(jq -r '.packageManager | sub("^bun@"; "")' package.json)
a=bun-linux-x64
sum=$(awk -v v="$v" -v a="$a.zip" '$1 == v && $2 == a { print $3 }' deploy/bun.sha256)
d=$(mktemp -d)
test -n "$sum" &&
  curl -fsSL -o "$d/$a.zip" "https://github.com/oven-sh/bun/releases/download/bun-v$v/$a.zip" &&
  echo "$sum  $d/$a.zip" | sha256sum -c - &&
  python3 -m zipfile -e "$d/$a.zip" "$d" &&
  install -D -m 0755 "$d/$a/bun" ~/.local/bin/bun
rm -rf "$d"
bun --version
```

The commands after `test -n "$sum"` stop at the first one that fails, so a download with the wrong hash is not installed.
`sha256sum -c` must print `OK`.
If it prints `FAILED`, the download is not the release in `deploy/bun.sha256`: the chain stops, and `bun --version` shows the old Bun or fails.
Run the next block only after `bun --version` prints the version in `package.json`.

```sh
bun install
(cd apps/server && HD_CLAUDE_PATH=~/.local/bin/claude bun run test:mcp-claude)
```
