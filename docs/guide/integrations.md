# Integrations

An integration lets the agent in a husk use an outside service: Notion, Amp, or Discord.
The control plane keeps each credential.
No integration credential goes into a husk.

## What it is

Claude Code in the husk sees each integration as a normal MCP server, such as `notion`, `amp`, or `discord`.
Each call goes from the husk to the control plane, and the control plane sends it to the service.
A call works only while a turn runs.

| Integration | Whose credential | Who sets it up |
| --- | --- | --- |
| Notion | The OAuth sign-in of the user who sent the running turn | Each user connects it, and the project owner turns it on |
| Amp | The OAuth sign-in of the user who sent the running turn | Each user connects it, and the project owner turns it on |
| Discord | One bot for the server | An admin sets the bot token, and the project owner turns it on and lists the channels |

For Notion and Amp, the control plane uses only the grant of the turn's sender.
It never uses the grant of another user, also not as a fallback.
For Discord, the agent acts as the server's bot, not as you.

A turn gets an integration when all of these are true:

- The server serves the integration.
- The thread's project turned it on.
- For Notion and Amp: the turn's sender has a connected sign-in.
- For Discord: an admin set the bot token, and the project's channel list is not empty.

### Read-only and read and write

Each project integration is read-only or read and write.
A new project integration is read-only.
In read-only mode, the agent sees only the tools on the read list.
A call to another tool gets a tool error and does not reach the service.

| Integration | Tools in read-only mode | Tools that need read and write |
| --- | --- | --- |
| Notion | `notion-search`, `notion-fetch`, `notion-get-comments`, `notion-get-teams`, `notion-get-users`, `notion-get-user`, `notion-get-self` | All other Notion tools, also new ones |
| Amp | `orbs` | `puck`, `new_puck_conversation`, and all other Amp tools |
| Discord | `discord_list_channels`, `discord_read_messages`, `discord_read_thread` | `discord_send_message`, `discord_reply` |

The Discord tools are HD's own tools.
They work only in the channels on the project's list, and in the threads of those channels.
A message that the bot sends pings no one.

### The "problem" state

A bad server setting turns off only that integration.
The server still starts.
The integration then shows "Not available", with a text that names the bad setting.
The text never shows the value.
Connect is not possible, and a husk call gets "integration not available".

## How to use it

### In the web UI

To connect Notion or Amp (each user):

1. Open **Settings › Integrations**.
2. Select **Connect** on the Notion or Amp card. Confirm that it is you, if the page asks.
3. Sign in to the service and give access. The page then says that it is connected.

A card shows **Connected**, **Not connected**, or **Needs sign-in again**.
If your sign-in ended, select **Sign in again**.
To remove your sign-in, select **Disconnect**.
The Discord card has no button: an admin sets it up.

To turn on an integration for a project (project owner):

1. Open **Projects**, find the project, and open its **Integrations** section.
2. Select the check box of the integration.
3. Select **Read-only** or **Read and write**.
4. For Discord, add each channel ID under **Discord channels**.

To get a channel ID, turn on Developer Mode in Discord, then right-click the channel and select **Copy Channel ID**.
Only a text channel or an announcement channel can be on the list.
A thread is allowed by its channel.

To set the Discord bot (admin):

1. Open **Admin › Integrations**.
2. Enter the bot token, and select **Set token** (or **Replace token**).
3. Use the link **Add the bot to a Discord server** to invite the bot.
4. In the Discord developer portal, turn on the Message Content intent for the bot.

Without the Message Content intent, the agent cannot read the text of messages from other users.
**Remove** removes the token. The channel lists of the projects stay.

To link your Discord account to your HD account:

1. In a Discord server that has the bot, run `/hd link`.
2. The bot gives you a code that only you see. The code works one time, for 10 minutes.
3. In HD, open **Settings › Integrations › Discord**, enter the code, and confirm that it is you.

After the link, the agent gets the text of your Discord messages to the bot, between boundary lines, as data.
The agent gets only the link and an "outside author" mark for a message of a Discord user with no link.
To remove the link, select **Unlink**.

To turn on the Discord router (admin):

1. Open **Admin › Integrations**, and find **Discord router**.
2. Select **Turn on**, and confirm.

When the bot is set, the server makes the project **Discord**, with no repo.
The first **Turn on** makes its one router thread, which all users can read.
You are the creator of the router thread, and each router turn runs on your Anthropic account.
A later **Turn off** and **Turn on**, also by another admin, does not change who pays.
The panel shows the user who pays.
Each @-mention of the bot in a channel with no Discord subscription goes to the router thread, in each channel that the bot can see.
The router thread can read and reply in each channel where a person mentioned the bot.
**Turn off** stops all router turns at once.

### With MCP tools

The `hd` MCP tools do not set up integrations.
In a husk, the agent calls the integration tools directly, such as `mcp__notion__notion-search` or `mcp__discord__discord_read_messages`.
`discord_read_messages` takes `channelId`, `limit` (1 to 50, default 25), and `before`.
`discord_read_thread` takes `threadId` and `limit`.
`discord_send_message` takes `channelId` and `content`.
`discord_reply` takes `channelId`, `messageId`, and `content`.

The HTTP routes are `GET /api/integrations`, `POST /api/me/integrations/:name/connect`, `DELETE /api/me/integrations/:name`, `PUT /api/projects/:id/integrations`, `PUT /api/admin/integrations/discord`, `PUT /api/projects/:id/integrations/discord/channels`, `POST /api/me/integrations/discord/link`, and `PUT /api/admin/integrations/discord/router`.

## Limits

- An admin turns on Notion with `NOTION_INTEGRATION=on` in the server env. `NOTION_MCP_URL` changes the Notion MCP server. The default is `https://mcp.notion.com/mcp`.
- An admin turns on Amp with `AMP_INTEGRATION=on`. Amp also needs `OAUTH_CLIENT_ID_URL`: an `https` URL, with a path, of the client ID metadata document.
- Each of these switches is `on` or `off`. The default is off.
- Discord needs no env setting. It is on when an admin sets the bot token.
- Connect, disconnect, and each change of a project's integrations or channels need recent authentication.
- Only the project owner sees and changes the project's integrations and its Discord channels.
- A Discord channel list has at most 50 channels.
- A Discord message has at most 2000 characters.
- A sign-in that does not finish in 10 minutes ends.
- One upstream answer is at most 1 MiB. One upstream MCP request has a 55 s time limit.
- Each tool call counts against the husk call rates (`HUSK_CALLS_PER_MINUTE`, default 60, and `SENDER_HUSK_CALLS_PER_MINUTE`, default 120).
- The audit log records each connect, each removal, each project change, and each tool call. It never records the arguments, the result, or a message text.

## Related

- [Projects and members](projects-and-members.md)
- [Secrets](secrets.md)
- [MCP tokens and the hd tools](mcp-tokens.md)
- [Built-in integrations for husk agents](../husk-integrations.md): the design and its decisions.

## Source files

- `apps/server/src/integrations.ts`: the gateway, OAuth for Notion and Amp, and the read lists
- `apps/server/src/discord.ts`: the Discord bot, the channel list, and the Discord tools
- `apps/server/src/discord-link.ts`: the `/hd link` codes and the Discord account links
- `apps/server/src/discord-router.ts`: the Discord project, the router thread, and its switch
- `apps/server/src/routes/integrations.ts`: the HTTP routes
- `apps/server/src/config.ts`: the integration env settings and their problems
- `apps/server/src/husk-mcp.ts`: the husk calls and their rates
- `packages/agent-runner/src/runner.ts`: the MCP servers of each turn
- `packages/protocol/src/browser-api-integrations.ts`: the request and response shapes
- `apps/web/src/pages/integrations.tsx`: the Settings, Admin, and project pages
- `apps/server/API.md`: the Integrations section
- `docs/husk-integrations.md`: the design
