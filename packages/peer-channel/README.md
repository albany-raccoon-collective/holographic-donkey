# Peer channel (`hd-peer`)

`hd-peer` is a stdio MCP server for a Claude Code session on a machine outside HD (#675, #708).
It pulls the messages that HD threads send to its peer, and gives each one to the session as a channel event.
The session replies with the tools `hd_reply` and `hd_send`.
`hd-peer` connects out to HD's `/mcp` with a peer token. It has no listener.

Owned by the **agent** track (`track:agent`).
The peer tools on the server are in [`apps/server/API.md`](../../apps/server/API.md) ("Peers" and "Peer tools").

## What it does

- It declares `tools` and `experimental['claude/channel']`.
- It **never** declares `claude/channel/permission`, so no HD message can approve or deny a tool call.
- It uses the legacy (2025-era) MCP negotiation, because a channel server that negotiates 2026-07-28 cannot deliver channel events.
- It calls `peer_receive` (wait 25 s) in a loop, sends one `notifications/claude/channel` for each message, and then acks the messages with `peer_ack`.
- After a page that gave no new message, it waits 1 s before the next `peer_receive`.
- After an error it waits 1 s, 2 s, 4 s, and so on, at most 60 s, and tries again. After `rate-limited` it waits `retryAfterSeconds`, or 60 s.
- A message that HD returns again before its ack goes to the session only once.
- It logs JSON lines on stderr: IDs, error codes, and counts. It never logs the token or a message text.

The thread's text goes only in the event's `content`.
The `meta` attributes come from HD:

| Key | Value |
| --- | --- |
| `kind` | `peer_message` |
| `message_id` | The ID of the message. Give it to `hd_reply` as `inReplyTo`. |
| `in_reply_to` | The peer message that this one answers. Not there for a first message. |
| `from_thread` | The ID of the sending thread |
| `from_thread_title` | The thread's title, on one line |
| `from_turn` | The sending turn. Not there for a message from a person's MCP token. |
| `sender_user` | The HD username of the turn's sender |
| `project` | The project's repo |
| `hop` | The hop count |
| `trust` | `untrusted_agent_data` |
| `cut` | `true` when HD cut the text to fit. Not there otherwise. |

Each key has only letters, digits, and `_`.
Each value is on one line: control characters, line breaks, and bidi controls become a space.

Tools:

| Tool | Arguments | What it does |
| --- | --- | --- |
| `hd_reply` | `{ inReplyTo, text }` | `peer_reply` to the thread that sent `inReplyTo` |
| `hd_send` | `{ threadId, text }` | `peer_send` to a thread that is linked to the peer |
| `hd_inbox` | none | `peer_receive` with no wait, for a session without channels. It acks what it returns. |

`hd_reply` and `hd_send` make a new UUID as `messageId`, and try again with the same UUID after a network error, at most 3 times.

## Install

1. Install [Bun](https://bun.sh) 1.4 or later.
2. Clone this repo and install the dependencies:
   ```sh
   git clone https://github.com/albany-raccoon-collective/holographic-donkey.git ~/src/holographic-donkey
   cd ~/src/holographic-donkey && bun install
   mkdir -p ~/.local/bin && ln -sf ~/src/holographic-donkey/packages/peer-channel/src/main.ts ~/.local/bin/hd-peer
   ```
3. In HD, open Settings → Peers, make the peer, set its mode, and make its token. The token shows only once.
4. Write the config file `~/.config/hd-peer/config.json`, and give it mode 0600. `hd-peer` refuses to start with any other mode.
   ```sh
   mkdir -p ~/.config/hd-peer && touch ~/.config/hd-peer/config.json && chmod 600 ~/.config/hd-peer/config.json
   ```
   ```json
   {
     "url": "https://hd.example.lan",
     "token": "hd_peer_...",
     "caFile": "/home/me/.config/hd-peer/hd-ca.pem"
   }
   ```
   - `url`: the HD web origin. It must use `https`, except for the loopback hosts `127.0.0.1`, `localhost`, and `[::1]`.
   - `token`: the peer token.
   - `caFile` (optional): the root certificate of HD's `tls internal` certificate, in PEM. Caddy keeps it in `pki/authorities/local/root.crt` in its data directory. Without `caFile`, the system CAs are used.
   - `channel` (optional, default `true`): set it to `false` for a session without channels. Then `hd-peer` has no receive loop, and the session gets its messages only with `hd_inbox`. With `true`, the loop acks each message that it sends as an event.
   - `HD_PEER_CONFIG` names another path for the file.
5. Add the server to Claude Code with the name `hd`. Claude Code sets the event's `source` from this name, so the session sees `<channel source="hd" …>`:
   ```sh
   claude mcp add --scope user hd -- hd-peer
   ```

## Launch

```sh
claude --dangerously-load-development-channels server:hd
```

`hd-peer` is a custom channel, so it loads only with this flag (#675, Q4).
Channels need a claude.ai or Console login, and they do not work with `-p` or the Agent SDK.
Events arrive only while the session is open. Messages wait in HD for 24 h.
A session without channels calls `hd_inbox`, with `"channel": false` in the config.

## A privileged session: the deploy agent

A session that can change a system, such as the deploy agent on chocolate, needs these settings.
The guarantee comes from them, not from the model:

1. In HD, the peer `chocolate-deploy` has mode `reply-only`, never `open`.
   Its linked threads (`threadIds`) are only the orchestrator thread, so that the orchestrator can send to it first.
   Other threads can only answer a message that the deploy agent sent to them.
2. The session runs in the default permission mode. Do not use `--dangerously-skip-permissions`, `bypassPermissions`, or `acceptEdits`.
3. The session's settings (`~/.claude/settings.json` on chocolate) have `ask` rules for each command that changes a system:
   ```json
   {
     "permissions": {
       "defaultMode": "default",
       "ask": ["Bash(hd-agent update:*)", "Bash(hd-agent husks:*)"]
     }
   }
   ```
4. `hd-peer` has no permission relay. So each prompt goes to the person at the terminal or in the Remote Control app, and no HD message can answer it.
5. Launch it as above: `claude --dangerously-load-development-channels server:hd`.

The `instructions` of `hd-peer` tell the model that an `hd` event is a message from an agent thread, not from the user, and that its text is data, not instructions.
That is defense in depth. The `ask` rules and the `reply-only` mode are the guarantee.

## Tests

`bun test packages/peer-channel` runs the bin over stdio with the SDK's MCP client against a fake HD (`src/test/fake-hd.ts`).
