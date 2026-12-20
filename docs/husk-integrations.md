# Built-in integrations for husk agents: Amp, Discord, and Notion

Dec 20, 2026 · investigation for [#491](https://github.com/albany-raccoon-collective/holographic-donkey/issues/491) · status: **decided** by cece on 2026-12-20: I1 A1, I2 A, I3 A, I4 A, I5 B, I6 A

## Recommendation

Build option A1, an integration gateway on the control plane that the husk reaches over the token relay.
A person connects an integration one time in the web UI, and the control plane keeps the credential.
Claude Code in the husk sees a normal MCP server with the usual name, such as `notion`, and the usual tools.
Each call goes from a small stdio bridge in the husk to the relay, then through the host agent to the control plane.
The control plane finds the running turn of the husk, takes the credential of that turn's sender (or the server's Discord bot), and sends the call to the real service.
No integration credential enters a husk, so turns of different senders on one thread keep their own credentials apart.

Confidence: **medium**.
The repo facts below were read on `main` at `55e8e14`, and the service facts were read and probed on 2026-12-20.
Nothing was built or run in a husk: the issue's scope excludes implementation.
Two facts are not verified and can change details: whether Amp's and Notion's sign-in accepts a redirect to a LAN-only control plane, and the lifetime of Amp's access tokens.
If cece accepts long-lived integration secrets in husks, option C works today with no code, for bearer tokens, or for OAuth after a manual sign-in in each husk.

## Decided

cece decided all six decisions on 2026-12-20 ([#491 decision](https://github.com/albany-raccoon-collective/holographic-donkey/issues/491#issuecomment-7879167527)).
The sections under "Decisions for cece" keep the options and the recommendation that cece saw.

- **I1 A1:** an integration gateway on the control plane, reached over the token relay. The `hd-mcp --server <name>` bridge gives Claude Code normal servers. No integration credential enters a husk.
- **I2 A:** Amp and Notion use the running turn's sender and that user's OAuth grant. Discord uses one bot for the server, set by an admin, with a channel allowlist for each project.
- **I3 A:** HD's own small set of Discord tools in the control plane, not a community server.
- **I4 A:** read-only until the project owner turns on writes for each integration.
- **I5 B:** build it after phase 5, when #368 and #369 exist. Not before phase 4.
- **I6 A:** proxy Amp's own MCP server (`https://ampcode.com/mcp`) with each user's OAuth grant.

The follow-up issues #493 to #497 wait for phase 5. #495 must first prove an OAuth sign-in that works with a LAN-only control plane.

## Why this matters now

cece wants an admin or a member to set up an integration one time, and Claude Code in a husk to use it as if it were set up in Claude Code directly.
Claude Code gets integrations as MCP servers, and the three services use three different kinds of credential: an Amp OAuth grant, a Notion OAuth grant or workspace token, and a Discord bot token.
Husks hold no long-lived credential today, and every member of a thread can read the husk's files through the terminal.
The phase 5 design ([docs/husk-coordination.md](husk-coordination.md)) already plans an MCP path from the husk to the control plane over the relay, so integrations can reuse it.
The sections below give the facts for each service and for Claude Code, compare four options, say where each secret lives, and list the decisions and the work.

## Facts for each integration

Each fact has its source. "Probed" means a `curl` from an orb on 2026-12-20.

| | Amp | Notion | Discord |
| --- | --- | --- | --- |
| MCP server | Official, hosted: `https://ampcode.com/mcp` ("Puck in other apps") | Official, hosted: `https://mcp.notion.com/mcp` | No official server for guild messages. Community servers only |
| Tools | `puck` (send a message to Puck, get its reply), `new_puck_conversation`, `orbs` | Search, read, and edit pages and databases | Depends on the server: from 2 tools (read, send) to more than 50 (also kick, ban, roles) |
| Auth | OAuth with the user's Amp account. CIMD clients connect with no setup. No dynamic client registration. Other clients need a client ID with a listed redirect URI | OAuth 2.0 code flow with PKCE and refresh tokens. Also "MCP tokens" (bearer, no browser) on Business and Enterprise plans | A bot token in `Authorization: Bot <token>`. Community servers take it in an env variable such as `DISCORD_TOKEN` |
| Scope of one credential | Puck "acts with your Amp account": it finds threads, starts and steers agents, and uses the user's connected services | One OAuth scope, `default`: "MCP tools act with your full Notion permissions" | The guilds that the bot joined, with the permissions given at invite and in channel overrides. No OAuth scope and, by secondary sources, no expiry |
| Owner | One user | One user (OAuth), or the workspace (MCP token, made by a workspace owner) | One bot, shared by everyone who uses it |
| Network from a husk | `ampcode.com`, `auth.ampcode.com`: public, allowed by the husk ACL | `mcp.notion.com`: public, allowed | `discord.com/api/v10`, `wss://gateway.discord.gg`: public, allowed |

Sources and details:

- **Amp MCP.** [Puck docs, "Use Puck in Other Apps over MCP"](https://ampcode.com/docs/puck): the URL, the three tools, CIMD, no DCR, and that workspace admins can turn Puck MCP off.
  Probed: an unauthenticated `POST https://ampcode.com/mcp` gets 401 with `resource_metadata` at `/.well-known/oauth-protected-resource/mcp`, which names `https://auth.ampcode.com`.
  That server's metadata lists `client_id_metadata_document_supported: true`, the `authorization_code`, `refresh_token`, `device_code`, and `token-exchange` grants, a revocation endpoint, and the scopes `email offline_access openid profile`. It has no narrower Amp scope.
- **Amp API.** [Amp External API v2](https://ampcode.com/api/external): a personal access token is sent as `Authorization: Bearer`, has scopes such as `amp.api:threads.meta:read`, `amp.api:threads.contents:read`, and `amp.api:threads:write`, and can be limited to one workspace.
  Create Thread and Post Thread Message need `amp.api:threads:write`, and the agent then "runs as the user, with their access and Amp credits, and is not limited to the token's other scopes".
  The [Amp SDK docs](https://ampcode.com/docs/sdk) say that the Amp CLI uses an access token in `AMP_API_KEY`.
- **Notion MCP.** [Connect to Notion MCP](https://developers.notion.com/guides/mcp/get-started-with-mcp): the URL, MCP tokens on Business and Enterprise plans for workspace owners, and that the legacy SSE endpoint retires on 2027-02-23.
  [Build an MCP client for Notion](https://developers.notion.com/guides/mcp/build-mcp-client): OAuth 2.0 with PKCE, token refresh, and "secure credential storage" are client requirements.
  Probed: `/.well-known/oauth-protected-resource/mcp` lists `scopes_supported: ["default"]`. The authorization server metadata lists a `registration_endpoint` (DCR), CIMD support, and revocation and introspection endpoints.
  The quote "MCP tools act with your full Notion permissions" is from [Notion's help center](https://www.notion.com/help/notion-mcp).
- **Notion tokens.** [Build an MCP client for Notion, "Notion MCP OAuth specifics"](https://developers.notion.com/guides/mcp/build-mcp-client): an access token "currently last[s] about eight hours", and a refresh token has "a maximum lifetime of 180 days from authorization".
  "Every refresh rotates the refresh token", and reuse of a refresh token that was rotated away "can revoke the entire connection". So the client must "serialize refreshes per grant" and treat `invalid_grant` as the end of the grant.
- **Notion local server.** [Hosting Notion MCP locally](https://developers.notion.com/guides/mcp/hosting-open-source-mcp): `notion-mcp-server` uses an integration token and "is no longer actively maintained".
- **Discord auth.** [Discord API reference, Authentication](https://docs.discord.com/developers/reference): the `Bot` header. [Discord OAuth2, Bot Users](https://docs.discord.com/developers/topics/oauth2): bot users "have full access to most API routes without using bearer tokens", and automating a user account ("self-bots") is against the terms.
  [Discord Gateway, Message Content Intent](https://docs.discord.com/developers/events/gateway): without the privileged Message Content intent, message text is empty, except in DMs, mentions, and the bot's own messages. This applies "across the APIs", also to HTTP.
- **Discord MCP servers.** No official server: [MCP Hunter, 2026-12-04](https://mcp-hunter.com/docs/discord-mcp-server), [MCP Playground, 2026-12-13](https://mcpplaygroundonline.com/blog/discord-mcp-server), and [Scalekit, 2026-10-11](http://www.scalekit.com/blog/discord-mcp-vs-api), which also says "a bot token has no OAuth scopes and no expiry".
  Discord has a docs-only MCP server at `https://docs.discord.com/mcp` ([Reduck, 2026-12-08](https://reduck.ai/use-cases/best-discord-mcp-servers)); probed, it answers `initialize` with 200. It reads only Discord's developer docs.
  The most used community server is [SaseQ/discord-mcp](https://github.com/SaseQ/discord-mcp) (Java, Docker, stdio or HTTP, more than 50 tools, also kick and ban).

## Facts about Claude Code and husks

- **A headless run cannot sign in with OAuth.** `claude -p` has no `/mcp` panel, so a sign-in must happen before, in an interactive session or with `claude mcp login` ([CLI reference](https://code.claude.com/docs/en/cli-reference); [Omniscio guide](https://omniscio.com/guides/claude-code-mcp-oauth)). The agent runner uses `claude -p` ([PLAN.md](../PLAN.md)). So Amp and Notion OAuth cannot complete inside a husk turn.
- **Claude Code keeps MCP OAuth tokens in a plain file on Linux**: `~/.claude/.credentials.json`, mode 0600 ([SecretSpec, checked on 2.1.257](https://secretspec.dev/blog/claude-code-stores-oauth-tokens-in-plaintext/)). In a husk that is `/home/husk`, which every `husk` process and the terminal can read.
- **`headersHelper`** runs a command at each connection and reconnect, with a 10 s limit, and merges the JSON object it prints into the request headers. An `Authorization` header from it turns off the OAuth fallback. For a project `.mcp.json` server, Claude Code removes env variables whose names contain `TOKEN`, `SECRET`, `KEY`, or `AUTH` from the helper's environment; for a `--mcp-config` server it does not ([Claude Code MCP docs](https://code.claude.com/docs/en/mcp)).
- **`managedMcpServers` cannot carry the bridge or a per-turn credential.** An entry is `http` or `sse` with an `https://` URL, has no `command`, `env`, or `headersHelper`, and gets no `${VAR}` expansion ([Managed MCP docs](https://code.claude.com/docs/en/managed-mcp)). `managed-mcp.json` (`/etc/claude-code/managed-mcp.json`) takes exclusive control: the repo's `.mcp.json` and `--mcp-config` stop loading.
- **`--mcp-config`** adds servers for one run, next to the repo's `.mcp.json`, from "JSON files or strings" ([CLI reference](https://code.claude.com/docs/en/cli-reference)), and is checked against `allowedMcpServers`. `--strict-mcp-config` drops all other servers. The agent runner does not pass `--mcp-config` today (no match in `packages/agent-runner/src`).
- **`${VAR}` in `.mcp.json` already works in husks.** The runner adds `/home/husk/.env` to Claude Code's environment at each turn start, and the real Claude Code test checks `${NAME}` in `.mcp.json` ([`packages/agent-runner/README.md`](../packages/agent-runner/README.md), line 71 and line 112).
- **The relay** is `POST /token` on `/run/holographic-donkey/relay.sock`, owned by `husk` with mode 0600 ([`husk/relay-bridge.mjs`](../husk/relay-bridge.mjs)). The host agent fills in `huskId` ([`packages/protocol/README.md`](../packages/protocol/README.md)). Token kinds are `turn` and `github`, and the errors are `no-active-turn`, `repo-not-allowed`, and `unavailable` ([`packages/protocol/src/host-protocol.ts`](../packages/protocol/src/host-protocol.ts), line 596).
- **Turn and GitHub tokens exist only while a turn runs.** `GH_TOKEN` reaches only that turn's Claude Code, on fd 3, and never the terminal ([`husk/managed-claude.md`](../husk/managed-claude.md); agent runner README).
- **One Claude Code process runs each turn** with `--resume` (PLAN.md, Decided). So a `--mcp-config` list can differ from turn to turn.
- **Secrets in `~/.env`** are the project's secrets and the thread creator's personal secrets, for every turn of every sender. "Every thread member can read the thread creator's personal secrets through the Terminal tab" ([`apps/server/API.md`](../apps/server/API.md), line 229 and line 259).
- **The husk ACL** allows the husk listener (port 8443), DNS, and public IPv4 ([`deploy/husks-acl.yaml`](../deploy/husks-acl.yaml)). With `--remote-hosts`, the LAN also reaches port 8443 ([docs/husk-coordination.md](husk-coordination.md)).
- **Claude Code runs with `--permission-mode bypassPermissions`** as `husk`, and the terminal also runs as `husk` (docs/husk-coordination.md). No person approves a single tool call.
- **`PROTOCOL_VERSION` is 13** ([`packages/protocol/src/versioning.ts`](../packages/protocol/src/versioning.ts)). #368 planned a bump for `husk.mcp`; that bump is now 13 to 14.

## Options

| Option | How a call goes | Where the upstream credential lives | What a husk process can read | Senders on one thread | OAuth (Amp, Notion) | Discord | A leaked value works | Guards the server can add | Cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **A1. Gateway over the relay (recommended)** | `hd-mcp --server <name>` (stdio) → relay `POST /mcp` → host agent (`husk.mcp`, adds `huskId`) → control plane → service | Control plane only, encrypted in Postgres | Nothing new. During a turn, a `husk` process can call the gateway as the turn's sender | Each call uses the running turn's sender | Yes: the control plane runs the sign-in and the refresh | Yes: the bot token stays on the control plane | Nothing to leak. A call needs a process in the husk during a turn | Read-only mode, tool allowlist, Discord channel allowlist, audit, rate limit | Protocol bump (shared with #368), bridge (shared with #369), runner `--mcp-config`, gateway, OAuth, web |
| A2. Gateway on the husk listener | Remote `http` entry in `--mcp-config` → `https://<control>:8443/integrations/<name>/mcp`, with a `headersHelper` that gets the turn token from the relay | Control plane only | The turn token, as today | As A1 | Yes | Yes | The turn token calls integrations as the sender until the turn ends, also from the LAN with `--remote-hosts` | As A1 | No protocol bump. New route on the husk listener. #367 D1 refused this pattern (C) for the phase 4 tools |
| B. Short-lived upstream token in the husk | Remote entry for the real service, with a `headersHelper` that gets an access token from the relay (new token kind `integration`) | Refresh token on the control plane; access token in the husk for each turn | The access token during the turn, and in `/proc` of Claude Code | Per turn sender | Yes. A Notion access token lasts about 8 hours; the Amp lifetime is not verified | **No**: a bot token has no short-lived child, so the husk gets the long-lived bot token | From anywhere on the internet until the access token expires, unless the control plane revokes it at turn end | None: calls go straight to the service | New token kind, helper, OAuth, web |
| C. Do nothing: secrets and the repo's `.mcp.json` | `.mcp.json` with `${VAR}` from `~/.env`; a community stdio server for Discord | `~/.env` in every husk of the project, and the Postgres secret store | All of the creator's personal and the project's integration secrets, at any time, also from the terminal | Every turn uses the creator's or the project's credential, whoever sends | Only by a manual sign-in in each husk: `claude mcp login <name> --no-browser` in the Terminal, and the token then sits in a plain file in `/home/husk` that every member can read. `claude -p` cannot sign in by itself. Bearer tokens also work: Notion MCP token (Business plans), Amp access token for the CLI or API | Yes, with the bot token in the husk | From anywhere, until someone rotates it. A Discord bot token has no expiry | None | None. It works today |

Option A1 is the only option that keeps every integration credential out of husks for all three services, supports OAuth, and gives each sender their own credential.
A2 has the same storage, but makes the turn token a key for more than model calls, which cece refused for the phase 4 tools in #367 D1.
B fails for Discord, and a leaked token works outside the LAN.
C needs no code but breaks the per-sender rule and gives every thread member the creator's integration secrets.

## Where each secret lives under A1

| Secret | Kind | Stored | Who sets it | Who can read it | A husk can read it |
| --- | --- | --- | --- | --- | --- |
| Amp OAuth grant (refresh and access token) | Per user | Postgres, encrypted with the control plane key, like the Anthropic credential | The user, in Settings | Only the control plane | No |
| Notion OAuth grant | Per user | As above | The user | Only the control plane | No |
| Notion MCP token (optional, I2) | Per project | As above | The project owner | Only the control plane | No |
| Discord bot token | Per server (or per project, I2) | As above | An admin | Only the control plane | No |
| OAuth client data (client ID, and a secret if Amp issues one) | Per server | Server config | An admin | Only the control plane | No |
| Turn token | Per turn | Already in the husk during a turn | The control plane | `husk` processes during the turn | Yes, as today. A1 does not use it for integrations |

A `husk` process can still call the gateway during a turn, through the relay, and the call acts as the turn's sender.
It cannot read or copy the credential, it cannot call outside a turn (`no-active-turn`), and it cannot call from outside the husk.

## How the setting reaches Claude Code

1. A user connects Notion or Amp in the web UI; an admin sets the Discord bot; a project owner turns integrations on for the project (see Web UI and API).
2. At each turn start, the control plane puts the names of the integrations that this sender can use in this project into `turn.start`, as a new optional field, such as `integrations: ["notion", "discord"]`. The field goes into `TURN_START_OPTIONAL_FIELDS` ([`packages/protocol/README.md`](../packages/protocol/README.md)).
3. The agent runner writes one MCP config for the turn with one stdio entry for each name, such as `"notion": { "command": "hd-mcp", "args": ["--server", "notion"] }`, and starts Claude Code with `--mcp-config <file>`. It does not pass `--strict-mcp-config`, so the repo's `.mcp.json` still loads.
4. Claude Code starts the bridges. Each bridge passes each JSON-RPC message, also `initialize` and `tools/list`, to the relay with its server name, unchanged.
5. The control plane answers `tools/list` with the service's own tool list (filtered in read-only mode), so the tool names are `mcp__notion__…`, as with a direct setup.

`managedMcpServers` cannot hold the bridge, because it accepts only `https://` remote servers (see Facts). #369 plans the `hd-mcp` entry there, so #369 must use `--mcp-config` too.

## Web UI and API additions

- **Settings → Integrations (each user):** Connect and Disconnect for Amp and Notion, with the state (connected, needs sign-in again) and the last use. Connect and Disconnect need recent authentication, as for the Anthropic credential (API.md, line 36).
- **Admin → Integrations:** turn each integration on or off for the server; set or replace the Discord bot token (write only, reauth); show the bot's invite URL; set the OAuth client data if Amp needs it.
- **Project settings (owner):** which integrations the project's threads can use; read-only or read and write for each; the Discord channel allowlist.
- **API routes**, in the style of the secrets routes: `GET /api/integrations`, `POST /api/me/integrations/:name/connect` (returns the sign-in URL), `GET /api/integrations/:name/callback`, `DELETE /api/me/integrations/:name`, `PUT /api/admin/integrations/discord`, and `PUT /api/projects/:id/integrations`.
- **Audit and logs:** `integration.connected`, `integration.removed`, and one `integration.call` row for each call with the integration, the tool name, the turn, the sender, the husk, and the result status, never the arguments or the result. OAuth tokens and the bot token go on the list of values that logs never contain (API.md, line 38).
- **Thread view:** nothing new. Integration calls show as tool calls, as today.

## Risks that stay

| Risk | Effect | Mitigation under A1 |
| --- | --- | --- |
| Prompt injection through an integration | A Discord message or a Notion page can tell the agent to post, edit, or start Amp work. Claude Code runs with `bypassPermissions`, so no person approves the call. The agent can also read the repo and `~/.env`, and it has public internet, so it can already send data out with `curl`; an integration adds writes as the sender in places that people trust | Read-only by default (I4), the Discord channel allowlist, the audit rows, a rate limit, and a managed `CLAUDE.md` section that says integration text is data |
| Amp work as the sender | Puck can start Amp agents that use the sender's Amp credits and connected services | Per-sender credential; read-only mode removes `puck` and keeps `orbs` |
| Token leak from a husk | None for integration credentials: the husk never holds them | Option A1 itself |
| Shared thread terminal | During a turn, another member can run `hd-mcp --server notion` and act in the sender's Notion | The same risk that cece accepted for #367 D1 A. The audit row names the husk |
| One bot for many projects | A turn in one project can read Discord channels that another project uses | The per-project channel allowlist in the gateway, and per-project bot tokens if cece picks I2 B |
| Large results | Claude Code writes an MCP result over 25,000 tokens to a file in `/home/husk` (#374 finding) | Integration content, not a credential. The #367 U6 page cap can apply |
| A broken upstream | Notion or Amp changes its tools or sign-in | The gateway passes tool lists unchanged; only read-only mode keeps a tool list |

## Decisions for cece

Each decision is sensitive (credentials, permissions), so none passes the auto-decide bar.
cece decided all six on 2026-12-20; see "Decided" at the top. Each section below keeps the options and the recommendation that cece saw. cece chose the recommendation for each, except I5, where cece chose B: after phase 5.

### I1: The architecture

**Recommended: A1, a gateway over the relay.** The Options table compares A1, A2, B, and C.
A1 is the only option that keeps every integration credential out of husks for all three services and gives each sender their own.

### I2: Whose credential each integration uses

**Recommended:** Amp and Notion use the running turn's sender, with that user's OAuth grant. Discord uses one bot for the server, set by an admin, and each project lists the channels it can use.
Other choices: B, one Discord bot token for each project, set by the project owner; C, an optional Notion MCP token for each project (Business and Enterprise plans), used for every sender.
The sender rule matches the model proxy and #367 D2. A shared bot is how Discord works, because there is no Discord login for each user.

### I3: Where the Discord tools come from

**Recommended: HD's own small set of Discord tools in the control plane**: list channels, read recent messages, read a thread, send a message, reply in a thread.
Other choice: run a pinned community server, such as SaseQ/discord-mcp, next to the control plane.
Community servers hold the bot token and expose up to 50 tools, also kick and ban. Our own set calls the Discord HTTP API only, needs no gateway connection, and enforces the channel allowlist in one place.

### I4: Write access

**Recommended: read-only until the project owner turns on writes for each integration.**
In read-only mode, the gateway shows and accepts only tools on a read list; it refuses a tool that is not on the list, also a new upstream tool.
Other choice: read and write from the start.

### I5: When to build it

**Recommended: after the phase 3 gate, before phase 4.** This work builds the relay MCP path first (#368 and the bridge of #369, with a server name), and phase 5 reuses it.
Other choice: after phase 5, when #368 and #369 exist.
The relay path does not depend on the phase 4 tools; only #370 does.

### I6: What "Amp" means

**Recommended: proxy Amp's own MCP server, `https://ampcode.com/mcp` (Puck), with each user's OAuth grant**, because that is what a direct Claude Code setup gets.
Other choice: HD's own Amp tools over the External API v2 with a personal access token (create a thread, post a message, read messages), if Amp's sign-in does not accept our client.
A possible way for the sign-in: the [Amp External API](https://ampcode.com/api/external) also has "Sign in with Amp" OAuth applications, which workspace admins register in workspace Applications settings. Such an app gives a registered client and its own scopes, such as `amp.api:threads:write`. The API docs say these apps are not generally available yet, and they serve the External API (`resource=https://ampcode.com/api/v2`), not `https://ampcode.com/mcp`. Whether a Sign in with Amp client can also get a token for Puck MCP is not verified.

## Work to build it

The `needs-spec` issues below hold the recommended work. Each links #491 and waits for phase 5 (I5 B).

- [#493](https://github.com/albany-raccoon-collective/holographic-donkey/issues/493) Protocol: a server name on `husk.mcp` (with #368), and the optional `turn.start` field `integrations`.
- [#494](https://github.com/albany-raccoon-collective/holographic-donkey/issues/494) Agent runner: write a per-turn MCP config and pass `--mcp-config`.
- [#495](https://github.com/albany-raccoon-collective/holographic-donkey/issues/495) Control plane: the integration gateway (credential store, call routing by the turn's sender, upstream proxy, read-only filter, audit), and the OAuth connect flow for Notion and Amp.
- [#496](https://github.com/albany-raccoon-collective/holographic-donkey/issues/496) Control plane: the Discord integration (bot token, HD's Discord tools, channel allowlist).
- [#497](https://github.com/albany-raccoon-collective/holographic-donkey/issues/497) Web: the Integrations pages for users, admins, and project owners.

The `hd-mcp` bridge with `--server` belongs to #369, and a comment on #369 gives the `managedMcpServers` finding.

## Not verified

- No code was built, and no integration ran in a husk.
- Whether Notion's DCR and Amp's sign-in accept a redirect URI on a LAN-only host. Amp has no DCR, and a CIMD client ID is an HTTPS URL that Amp's server must fetch, so a LAN-only control plane cannot serve it. Possible ways: a CIMD document on a public static URL, a client ID that Amp registers, the device code grant that `auth.ampcode.com` lists, or a Sign in with Amp application (see I6).
- The lifetime of Amp access tokens, and whether revoking an Amp or Notion access token also ends the grant. This matters only for option B.
- That a Discord bot token has no expiry: this is from secondary sources. Discord's docs do not state a lifetime.
- Whether Puck's MCP server accepts a personal access token instead of OAuth.
- That Claude Code's OAuth token file is `~/.claude/.credentials.json` on 2.1.337: the source checked 2.1.257.
- How large an MCP response the relay and the host protocol can carry; `relay-bridge.mjs` caps only the request body, at 64 KiB.
