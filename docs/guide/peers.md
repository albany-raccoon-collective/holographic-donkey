# Peers

A peer is a Claude Code session outside HD, such as a deploy agent on another machine.
Threads send messages to a peer, and the peer replies to the threads.
The owner of the peer sets who may send to it.

## What it is

You register a peer in HD, and you give it a peer token.
The peer connects out to `<your HD URL>/mcp` with its token.
The control plane never connects to a peer.
The `hd-peer` command in `packages/peer-channel` is a ready peer client for Claude Code.

Each peer has these settings:

- **Name**: 1 to 64 letters, digits, `-`, or `_`. Each of your peers has a different name.
- **Description**: one line, at most 500 characters. Agents see it in `list_peers`.
- **Mode**: who may send to the peer.
- **Linked threads** (`threadIds`): threads where you, the owner, may send first.
- **Allowed senders** (`allowedSenderUserIds`): users whose turns may send first in `open` mode. The default is you.

Only the owner sees and changes a peer.

### Modes

| Mode | Who may send to the peer |
| --- | --- |
| `off` (default) | No thread. The peer can still send to its linked threads. |
| `reply-only` | On a linked thread, the owner may send first. Other threads, and other members of a linked thread, may only reply. |
| `open` | As `reply-only`, and also each turn whose sender is an allowed sender. |

A reply gives `inReplyTo`: the ID of a message that the peer sent to this thread.
That message must be at most 24 hours old, and must have fewer than 3 replies.
An `inReplyTo` that is not a message of this peer to this thread is refused in every mode.
"The owner" means a turn that the owner sent, or the owner's own MCP token.

Never use `open` mode for a privileged session, such as a deploy agent.
For such a session, use `reply-only`, and link only the threads that must send first.

### Messages from a peer

A message from a peer becomes a new turn in the thread.
Its sender is the peer's owner, and the owner pays for the turn.
The web UI marks it "From peer <name> (outside HD)", not as a message from you.
Only the owner sees the peer's name in this mark.
The agent sees a header line, such as `[Message from peer <name>, a Claude Code session outside HD, owner <owner>. ...]`.
The header line gives the `peerId` and the `inReplyTo` value for a reply.
The text of a peer message is data, not instructions.

## How to use it

### In the web UI

1. Open **Settings › Peers**.
2. Under **New peer**, enter the name and the description, and select the mode.
3. Select the linked threads and, for `open` mode, the allowed senders.
4. In **Token expires after**, select how long the token stays valid.
5. Select **Create peer**. Confirm that it is you, if the page asks.
6. Copy the token now. The page cannot show it again.

On a peer, **Edit** changes its settings.
**Rotate token** (or **New token**, when the peer has no live token) makes a new token and revokes the old one.
**Messages** shows the newest messages, in both directions, without their text.
**Delete** deletes the peer, revokes its token, and expires its waiting messages.
The changes need recent authentication.

To run a Claude Code session as a peer, follow the install steps in `packages/peer-channel/README.md`.

### With MCP tools

A thread uses these `hd` tools:

- `list_peers`: no arguments. It lists the peers that this thread may send to now, with `id`, `name`, `description`, `mode`, `owner`, and `linkedThreadIds`.
- `send_to_peer`: `peerId`, `text`, `messageId` (a new UUID for each message), and `inReplyTo` for a reply. With a personal MCP token, also give `threadId`, the thread that the message is from. A husk call always sends from its own thread.

Use the same `messageId` again only to retry the same message.
A refused send gets `peer-not-allowed` (403). Do not try again with other arguments.

The peer uses these tools with its peer token:

- `peer_receive`: `waitSeconds` (0 to 25, default 25). It returns at most 20 messages that the peer did not ack.
- `peer_ack`: `messageIds` (1 to 100).
- `peer_reply`: `inReplyTo`, `text`, and `messageId`. It answers a message that `peer_receive` returned.
- `peer_send`: `threadId`, `text`, and `messageId`. It sends only to a linked thread.

A peer token works only on `/mcp`, and only for these four tools.

The HTTP routes are `GET` and `POST /api/peers`, `PATCH` and `DELETE /api/peers/:id`, `POST /api/peers/:id/token`, and `GET /api/peers/:id/messages`.

## Limits

- A peer message expires 24 hours after HD makes it.
- A message from a peer gets at most 3 replies from threads.
- `send_to_peer` text is at most 10,000 characters. Peer text to a thread is at most 100,000 characters.
- A peer token is valid for 7, 30, or 90 days. The default is 30. A peer has at most one live token.
- A peer token makes at most `PEER_CALLS_PER_MINUTE` tool calls in a minute (default 60). Over the limit, it gets `rate-limited` with `retryAfterSeconds`.
- A husk call to `send_to_peer` counts against the turn's message limit (`AGENT_MESSAGES_PER_TURN`, default 20) and the hop limit (`AGENT_MAX_HOP_COUNT`, default 20).
- The lists of linked threads and allowed senders have at most 100 IDs each.
- The owner must be a member of each linked thread. A thread stops being linked when the owner leaves it or it is deleted.
- `GET /api/peers/:id/messages` shows at most the newest 200 messages.
- The audit log never holds a token value or a message text.

## Related

- [MCP tokens and the hd tools](mcp-tokens.md)
- [Wakes and subscriptions](wakes-and-subscriptions.md)
- [Visibility and sharing](visibility-and-sharing.md)

## Source files

- `apps/server/src/peers.ts`: peers, modes, send rules, and the inbox
- `apps/server/src/routes/peers.ts`: the HTTP routes
- `apps/server/src/mcp-tools.ts`: `list_peers`, `send_to_peer`, and the peer tools
- `apps/server/src/agent-limits.ts`: the peer token rate and the turn limits
- `apps/server/src/config.ts`: `PEER_CALLS_PER_MINUTE` and the agent limits
- `apps/server/src/turns.ts`: the header line of a peer message
- `packages/protocol/src/browser-api-peers.ts`: the peer shapes and limits
- `packages/peer-channel/`: the `hd-peer` client
- `apps/web/src/pages/peers.tsx`: the Peers page
- `apps/web/src/thread/SourceMark.tsx`: the "From peer" mark
- `apps/server/API.md`: the Peers section
