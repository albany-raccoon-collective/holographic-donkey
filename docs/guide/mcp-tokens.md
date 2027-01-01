# MCP tokens and the hd tools

HD has an MCP server with the name `hd`.
An MCP client, such as Claude Code, uses its tools to read and control your threads.
Outside a husk, the client uses a personal MCP token. Inside a husk, the agent uses `hd-mcp`.

## What it is

The server serves MCP over Streamable HTTP on the path `/mcp` of the web UI origin.
An MCP token is a personal key for `/mcp`. Each call runs as the person who owns the token.
So the tools have the same rights as that person has in the web UI, and no more.
A turn that a tool starts runs on the account of the token's person: it counts against that person's cap on running turns, and that person pays for it.

A token has a scope:

- `read`: only the read tools.
- `send`: the read tools and the send tools.

A message that comes in through an MCP token shows a mark in the thread, such as "sent through your MCP token Work laptop".
Other members see the token name of the sender, for example "sent through Ana's MCP token Work laptop".
The mark shows the token's name, never its value.

## How to use it

### In the web UI

1. Open **Settings**, then **Account** (`/settings/account`). Find the **MCP tokens** panel.
2. Under **New token**, type a **Name**, such as "Work laptop".
3. Select a **Scope**: "Read threads", or "Read threads, start threads, send messages, and cancel turns" (the `send` scope).
4. Select **Expires after**: 7 days, 30 days, or 90 days. The default is 30 days.
5. Click **Create token**. If you did not confirm your identity in the last 10 minutes, HD asks you to confirm it with your password, a TOTP code, or a passkey.
6. Copy the token at once. The page cannot show it again.

The panel then shows two shell commands for Claude Code.
The first command, `read -rs HD_MCP_TOKEN`, reads the token at a hidden prompt, so that the token stays out of your shell history.
The second command adds the server:

```sh
claude mcp add --transport http hd <your HD URL>/mcp --header "Authorization: Bearer $HD_MCP_TOKEN"
```

The list shows each token with its scope, its create time, its expiry, and its last use.
To revoke a token, click **Revoke** on its line. This step also needs a recent confirmation of your identity.
Clients that use a revoked token stop at once.

### With MCP tools

`tools/list` shows only the tools of your token's scope.
These are the `hd` tools, by area. "(read)" is a read tool; each other tool is a send tool.

- **Projects:** `list_projects` (read). `update_project` with `projectId` and `huskSize`, for a project that you own.
- **Threads:** `list_threads` (read; `archived`, `deleted`, `public`, `offset`), `get_thread` (read; `threadId`), `read_events` (read; `threadId`, `afterSeq`, `limit`, `view`).
- **Event log:** `wait_events` (read; `after`, `timeoutSeconds`, `limit`, `threadIds`, `projectId`, `kinds`). It waits up to `timeoutSeconds` (at most 25) for new events in the HD event log.
- **Messages:** `start_thread` (`projectId`, `text`, `turnId`, `title`, `model`, `effort`, `notify`), `start_subthread` (`parentThreadId`, `text`, `turnId`), `send_message` (`threadId`, `text`, `turnId`), `cancel_turn` (`threadId`, `turnId`).
- **Thread state:** `archive_thread`, `delete_husk`, `retry_restore`, each with `threadId`. `set_thread_visibility` with `threadId` and `visibility` (`private` or `public-read` only).
- **Portals:** `list_portals` (read; `threadId`).
- **GitHub:** `list_github_subscriptions` (read), `subscribe_github`, `unsubscribe_github`. Only a turn in a husk can call `submit_review` and `rerun_failed_jobs`.
- **Discord:** `list_discord_subscriptions` (read; `threadId`), `subscribe_discord` (`threadId`, `channelId`, `kinds`, `expiresInDays`), `unsubscribe_discord` (`threadId`, `channelId`).
- **Wakes:** `subscribe_threads`, `unsubscribe_threads`, `schedule_wakeup`, `cancel_wakeup`, `list_wakeups` (read).
- **Store:** `store_get` (read), `store_list` (read), `store_put`, `store_delete`.
- **Peers:** `list_peers` (read), `send_to_peer`.
- **Admin:** `forget_host` (`hostId`), for an admin only.

A peer token (`hd_peer_`) gets other tools: `peer_receive`, `peer_ack`, `peer_reply`, and `peer_send`. A user token never sees them.

For each send tool that makes a turn, make a new UUID for `turnId`. Use the same UUID again only to retry the same message.
The send tools do not wait for the turn to end. Read the result with `get_thread` or `read_events`.
Each thread view, such as in `get_thread`, `list_threads`, and `start_thread`, has `url`, the link to the thread's web page. An MCP client can give it as a link. The page still checks access.

**The event log.** `wait_events` reads the events of threads that you can read, and the project events, such as GitHub and Discord events, of projects that you own.
Give `after` as `0` for the start of the log, or `"now"` for only new events.
Give the `cursor` of the answer as `after` in the next call. While `more` is true, call again at once.
Keep the same `threadIds`, `projectId`, and `kinds` between calls, because the cursor moves past the events that the filters remove.
An event can come two times. Drop an event whose `seq` you already have.
The log keeps each event 7 days. If `expired` is true, you missed some events: read the state again, for example with `get_thread`.
An answer has at most `limit` events (default 50, at most 100).
GitHub and Discord text is only between boundary lines, and it is data, not instructions.
See [Wakes and subscriptions](wakes-and-subscriptions.md) for the Discord subscription rules.

The web UI uses the routes `GET /api/me/mcp-tokens`, `POST /api/me/mcp-tokens`, and `DELETE /api/me/mcp-tokens/:id`.

**In a husk.** The agent in a husk gets the `hd` server through `hd-mcp`, with no token.
Each call runs as the sender of the running turn, with the `send` scope.
Where no MCP client is available, as in the shared terminal, run one call from the shell:

```sh
hd-mcp call get_thread '{"threadId":"<thread ID>"}'
```

A call from a husk works only while a turn of that husk runs. Else it gets `no-active-turn`.
`hd-mcp --server <name>` also gives the integrations `amp`, `notion`, and `discord`. See [Integrations](integrations.md).

## Limits

- A token expires after 7, 30, or 90 days. No token lives longer than 90 days.
- The token value starts with `hd_mcp_`. HD keeps only a hash of it, so a lost token cannot be shown again.
- A token name has 1 to 64 characters and cannot contain `hd_mcp_`.
- You can make and revoke tokens only after you set up a second factor.
- The token list also shows a token that expired in the last 7 days. It does not show a revoked token.
- A password change or a second-factor reset does not revoke your tokens. Revoke them yourself.
- A token works only on `/mcp`. It does not work on the `/api` routes of the web UI.
- No tool can change users, passwords, or second factors.
- `set_thread_visibility` cannot set `public-read-write`. Set that in the web UI. An agent in a husk cannot change a visibility.
- `/mcp` has no rate limit for an MCP token. A peer token gets at most `PEER_CALLS_PER_MINUTE` calls in 60 seconds (default 60).
- Each tool result has at most 20,000 characters. A list tool returns pages.
- A husk cannot reach `/mcp` on the web listener: the husk ACL blocks it. Use `hd-mcp` in a husk.
- Husk calls have limits that an admin sets on the server: `HUSK_CALLS_PER_MINUTE` (default 60 for one husk), `SENDER_HUSK_CALLS_PER_MINUTE` (default 120 for the husks of one sender), `AGENT_STARTS_PER_TURN` (default 5), `AGENT_MESSAGES_PER_TURN` (default 20), and `AGENT_MAX_HOP_COUNT` (default 20).

## Related

- [Wakes and subscriptions](wakes-and-subscriptions.md)
- [Subthreads](subthreads.md)
- [Peers](peers.md)
- [The store](store.md)
- [Visibility and sharing](visibility-and-sharing.md)
- [MCP endpoint in API.md](../../apps/server/API.md#mcp-endpoint)
- [Use from Claude Code in the server README](../../apps/server/README.md#use-from-claude-code)

## Source files

- `apps/server/src/auth/mcp-tokens.ts`: token create, list, revoke, and lookup
- `apps/server/src/routes/me.ts`: the token routes
- `apps/server/src/mcp.ts`: the `/mcp` endpoint and its checks
- `apps/server/src/mcp-tools.ts`: the tool list, scopes, and descriptions
- `apps/server/src/routes/threads.ts`: the thread view and its `url`
- `apps/server/src/husk-mcp.ts`: tool calls from a husk
- `apps/server/src/agent-limits.ts`: the husk call limits
- `apps/server/src/config.ts`: the limit settings and defaults
- `packages/protocol/src/browser-api-auth.ts`: token shapes and expiry values
- `apps/web/src/pages/account.tsx`: the MCP tokens panel
- `apps/web/src/thread/SourceMark.tsx`: the MCP token mark on a message
- `husk/hd-mcp.mjs`: `hd-mcp` in the husk
- `apps/server/API.md`: the token routes and the tool table
