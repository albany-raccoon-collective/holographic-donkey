# Husks that coordinate: husk-to-husk messages and husks that start husks

Dec 17, 2026 · investigation for [#367](https://github.com/albany-raccoon-collective/holographic-donkey/issues/367) · status: **decided** by cece on 2026-12-17, including D3 Q2

## Decided plan

Build this after the phase 4 MCP server, and give the agent in each husk the same MCP tools that phase 4 gives a person.
The husk reaches the tools through its token relay, not over the network: a small MCP server in the husk, `hd-mcp`, passes each tool call to the relay, and the host agent passes it to the control plane with the husk's ID.
The control plane runs the phase 4 tool code as the sender of the husk's running turn, with that user's web UI rights, only while that turn runs, on every thread that the sender can reach, also shared threads in projects of other owners (D2 D).
A child sends its report back as a message, which starts a new turn on the parent; no turn blocks to wait for another thread.
The parent and child links are for cleanup and display only: no stop or archive goes from a parent to its children, and every husk can find and message every other thread that the sender can reach. The server tracks depth but does not cap it (D3).
Five other limits from D3 A stay as server settings (D3 Q2).

Confidence: **medium**.
The code paths and network rules below were read on `main` at `9637dae`.
Nothing was built or measured: this is a design, and the issue's scope excludes implementation.
The phase 4 tools are planned in PLAN.md and not built yet, so their final shape can change details here.
cece chose [#374](https://github.com/albany-raccoon-collective/holographic-donkey/issues/374) A on 2026-12-17: the harness stays in the husk. That keeps D1 A, and D2 to D6 do not depend on it. cece also decided that this choice gets no new check before #369 or before a second harness. #374 is closed.

## Why this matters now

A builder thread that starts a reviewer thread, and a reviewer that reports back, is how this repo is built in Amp today.
Holographic Donkey cannot do this yet: a husk reaches only the model proxy and the token relay, and husks cannot reach each other.
Phase 4 already plans MCP tools that start threads, send messages, and read status for a person's MCP client.
If husk coordination launches after phase 4, it needs only a new way for a husk to call those tools and the rules that make agent calls safe, not a second API.
The rest of this document gives the facts that limit the design, the options for each open choice, the risks that stay, and the work to build it.

## Facts the design must fit

Each fact was read in the file named.

- Husks reach only the husk listener (port 8443), the bridge's DNS, and public IPv4 ([`deploy/husks-acl.yaml`](../deploy/husks-acl.yaml)).
- `security.port_isolation=true` on the husk NIC stops husks from reaching each other ([`deploy/hd-setup`](../deploy/hd-setup), line 534).
- The husk listener serves only `/hosts/connect` and `/model-proxy/*`, and API.md says that husks "must reach only the model proxy, never the web API" ([`apps/server/API.md`](../apps/server/API.md), line 407).
- With `--remote-hosts`, the LAN also reaches port 8443 ([`deploy/control-acl.yaml`](../deploy/control-acl.yaml)).
- The token relay is `POST /token` on `/run/holographic-donkey/relay.sock`, owned by `husk` with mode 0600 ([`husk/relay-bridge.mjs`](../husk/relay-bridge.mjs)).
- The host agent fills in `huskId` on each relayed request, so a husk cannot speak for another husk ([`packages/protocol/README.md`](../packages/protocol/README.md), line 111).
- The control plane gives turn and GitHub tokens only while a turn runs in the husk (`Turns.token` in [`apps/server/src/turns.ts`](../apps/server/src/turns.ts)). One exception: a creating husk gets a GitHub read token for its clone when its thread has a queued turn, or when a portal starts it.
- Claude Code runs as `husk` with `--permission-mode bypassPermissions` ([`packages/agent-runner/README.md`](../packages/agent-runner/README.md)), and the shared terminal also runs as `husk`. So every process of `husk` has the agent's rights.
- `POST /api/threads` needs a user who owns the project (API.md, line 287). Only the owner sees a project.
- `POST /api/threads/:id/messages` starts a turn billed to the sender. Turns on one thread run one at a time, in order (API.md, line 294).
- A sender at their cap of running turns (`MAX_CONCURRENT_TURNS`, default 2) gets a queued turn with `waiting: "cap"`, which starts only when one of their turns ends (API.md, line 115).
- A message wakes a paused or stopped husk (API.md, line 110).
- To make room for a new husk, the server can stop or delete another user's idle husk (API.md, line 110).
- Personal secrets go to the husks of threads that the user created (API.md, line 226).
- cece chose #374 A: the harness stays in the husk. #374 found that a later move of the harness to the control plane removes the `hd-mcp` bridge and the relay's `POST /mcp`, but keeps the control plane part (#370) and D2 to D5 ([#374 decision](https://github.com/albany-raccoon-collective/holographic-donkey/issues/374#issuecomment-7791243265)).
- Claude Code writes an MCP result over 25,000 tokens or 50,000 characters to a file under `~/.claude/projects/` on the machine where it runs ([Claude Code MCP docs](https://code.claude.com/docs/en/mcp), found in the [#374 brief](https://ampcode.com/artifacts/decision-briefs/374-where-the-harness-runs-48b60f00-14ea-4b5f-9023-1719b8d1c9e0)). In a husk, that is `/home/husk`, which every `husk` process and the terminal can read.
- `PROTOCOL_VERSION` is 11, and the control plane accepts only a host agent with the same version ([`packages/protocol/src/versioning.ts`](../packages/protocol/src/versioning.ts)).
- Phase 4 (PLAN.md) plans MCP tools to list projects and threads, read a thread's events and status, start a thread, send a message, and cancel a turn. They "call the same server code as the web API". `/mcp` is on the web listener and takes only a personal MCP token. No phase 4 issue exists yet, and the phase 3 epics #77 to #81 are still open.
- Claude Code can load an MCP server from managed settings (`managedMcpServers`) or from `--mcp-config`, next to the repo's `.mcp.json` ([Claude Code MCP docs](https://code.claude.com/docs/en/mcp)).
- In Amp, `create_thread` starts a thread with a prompt, `send_thread_message` sends to a thread, and the received message carries a line that names the sending thread. A reply goes only when the prompt asks for it, to the thread ID that the prompt names.

## The flow

```mermaid
sequenceDiagram
    participant B as Builder husk (Claude Code + hd-mcp)
    participant HA as Host agent
    participant CP as Control plane (phase 4 tool code)
    participant R as Reviewer husk
    B->>HA: tools/call start_thread (relay POST /mcp)
    HA->>CP: husk.mcp {huskId, JSON-RPC request}
    CP->>CP: running turn of huskId → sender; checks and limits
    CP-->>HA: husk.mcp.result {threadId}
    HA-->>B: JSON-RPC result
    Note over B: The builder ends its turn.
    CP->>R: new thread, first turn (sender = builder's sender)
    R->>CP: tools/call send_message <builder> "report" (through its host agent)
    CP->>B: queued turn on the builder thread, wakes its husk
```

## Decisions for cece

Each of these fails the auto-decide bar, so each has a decision brief in the `decision-briefs` folder, titled `#367 <subject>`.
cece decided all six on 2026-12-17.
Each section starts with the decision. The tables keep the options and the recommendation that cece saw.
cece also decided D3 Q2: the five other D3 A limits stay.

### D6: When to build it

**Decided:** A, a new phase 5 after phase 4.

cece wrote on 2026-12-17 that this could launch after the MCP server.

| Option | What changes | Cost | Risk left |
| --- | --- | --- | --- |
| **A. A new phase 5, after phase 4 (recommended)** | Phase 5 starts when the phase 4 gate passes and D1 to D5 are decided. It reuses the phase 4 tools, their access checks, and their tests. | Four small tracks: contracts, host, control plane, web. | Delivery waits for phases 3 and 4. |
| B. In parallel with phase 4, after the phase 3 gate | Phase 4 and phase 5 share the tool code; the first phase to start builds it. | The same work, but two phases change the tool code at one time. | Merge conflicts and a tool shape that changes under two tracks. |
| C. Now, before the phase 3 gate | A separate husk API, because the tools do not exist. | A second API next to phase 4. | It changes `packages/protocol` and the relay while phase 3 work still changes them, and the separate API must later move to the tools. |

### D1: The path from a husk to the tools

**Decided:** A, MCP over the token relay. U1 applies.

| Option | What changes | Cost | Risk left |
| --- | --- | --- | --- |
| **A. MCP over the token relay (recommended)** | `hd-mcp`, a stdio MCP server in the husk, sends each JSON-RPC request to a new relay endpoint `POST /mcp`. The host agent sends it as `husk.mcp` with the husk's ID, and the control plane answers with `husk.mcp.result`. | `PROTOCOL_VERSION` 11 to 12, so the server and each host agent update together. One relay endpoint, one message pair, one small bridge, and fakes. | During a turn, any `husk` process, including a shell in the shared terminal, acts as the turn's sender. With D2 D, it can read, send to, and cancel turns on every thread that the sender can reach, also shared threads in projects of other owners, also threads that the member in the terminal is not in. This is wider than today, where a `husk` process gets only this husk's tokens. |
| B. A personal MCP token in the husk, to `/mcp` on the web listener | The husk gets an MCP token as a secret, and the husk ACL lets husks reach port 443. | No protocol bump, no bridge. | It opens the web listener to husks, against the rule in API.md. A long-lived token sits in the husk, where repo code can read it between turns and use it from anywhere on the LAN until it expires. |
| C. `/mcp` on the husk listener with the turn token | The husk listener serves the tools and takes the turn token as `Authorization: Bearer`. | No protocol bump. | The turn token becomes a key for more than model calls. With `--remote-hosts`, the LAN reaches the route, so a copied token starts threads from outside the husk until its turn ends. |
| D. Agent runner channel (`agent-events`) | The runner serves a socket for `husk` and sends calls as lines on the `agent-events` channel. | No host protocol bump. | It mixes calls into the event stream, which has replay and detach rules, and adds a socket that `husk` reaches on the privileged runner. |

Option A keeps the network rules as they are, and the host, not a token, says which husk calls.

### D2: Whose rights a husk call uses

**Decided:** D, the running turn's sender, with that user's web UI rights, only while the turn runs, on every thread that the sender can reach, also shared threads in projects of other owners, with no project filter.
A start still needs the project owner, as `POST /api/threads` does, so only a turn that the project owner sent can start a thread in that project.
Risk accepted: text from one repo can start work in another repo of the sender, and during a turn, the terminal or any `husk` process acts as the sender on every thread that the sender can reach, also shared threads in projects of other owners.

| Option | What changes | Cost | Risk left |
| --- | --- | --- | --- |
| **A. The running turn's sender, with their web UI rights, only while the turn runs, in the same project (recommended)** | The tools act as the sender, as a phase 4 `send` token of that user would. A start makes a thread in the calling thread's project, with the sender as creator, and bills its turns to the sender. `POST /api/threads` needs the project owner, so only a turn that the project owner sent can start a thread; a turn from another member gets the same refusal as in the web UI. A send, a read, or a cancel works only on threads of that project where the sender is a member. With no running turn, every call fails with `no-active-turn`. | The phase 4 checks plus a project filter. | During a turn, another member of a shared thread can use the terminal to act as the turn's sender. During the owner's turn, that member can read, send to, and cancel turns on the owner's other threads in the project, also threads that the member is not in. A child thread gets the sender's personal secrets and pushes as the sender. Members who are not the owner cannot start children. |
| B. The calling thread's creator | Calls act as the creator, whoever sent the turn. The creator is always the project owner, because `POST /api/threads` needs the owner. | Same as A. | It bills a person who did not send the message, which breaks the PLAN decision that each turn is billed to its sender. |
| C. A service identity for agents | A new account kind that owns agent threads. | A new identity, a billing rule, and a GitHub identity for it. | Nobody pays for its turns under the PLAN rules, and it widens what an agent can reach. |
| D. A without the project limit (decided) | As A, but on every thread that the sender can reach, also shared threads in projects of other owners, as the phase 4 tools allow a person. | The phase 4 checks only. | Text from one repo can start work in another repo of the sender. During a turn, the terminal or any `husk` process acts as the sender on every thread that the sender can reach, also shared threads in projects of other owners. |

### D3: Limits on trees and loops

**Decided:** Other. cece wrote: "the tree is only necessary for helpful cleanup. a parent husk archiving should not archive child husks. all husks must be able to find and talk to each other. that being said, depth is worth tracking on the fly (distance from current to farthest ancestor)."

- The server records the parent of each agent-started thread, for cleanup and display.
- No stop, pause, or archive goes from a parent to its children. There is no tree stop.
- Every thread can find and message every other thread that the sender can reach, in or out of its tree.
- The server tracks depth, the distance from a thread to its farthest ancestor, and shows it. Depth has no cap.
- **Decided, D3 Q2:** all five other A limits stay, as server settings with these start values:
  - at most 5 starts in one turn;
  - at most 8 agent-started threads of each sender with a husk that is not stopped or deleted;
  - at most 20 agent messages in one turn;
  - a hop count of at most 20;
  - a call rate limit for each husk and each sender, with a start value that [#371](https://github.com/albany-raccoon-collective/holographic-donkey/issues/371) sets. The proposal for #371 is 60 calls a minute for each husk and 120 for each sender; these values are not decided.
  None of them limits which threads can talk to each other.

| Option | What changes | Cost | Risk left |
| --- | --- | --- | --- |
| **A. Limits, server settings, and a stop for a whole tree (recommended)** | Depth at most 3 below a thread that a person started. At most 5 starts in one turn. At most 8 agent-started threads of each sender with a husk that is not stopped or deleted. Each message carries a hop count: a person's message is 0, and an agent's message is its turn's count plus 1; the server refuses a count above 20. At most 20 agent messages in one turn. The existing cap on running turns applies to agent turns too. Husk calls carry no MCP token, so the phase 4 per-token rate limit does not apply; a new rate limit for each husk and for each sender applies to them. Each number is a server setting. A member can stop a thread and all its descendants. | Five counters, one column of hop counts, one web control. | A tree inside the limits can still spend the sender's subscription. Agent husks can make the server stop other users' idle husks to get room. |
| B. Only the existing cap on running turns | Nothing new. | None. | A loop or a fan-out makes threads and queued turns with no end, and their husks take host room from people. |
| C. A person approves each start | Each start waits for a click in the web UI. | A new approval flow. | No runaway, but no work happens while nobody watches, which removes the reason for the feature. |

### D4: How a parent gets a child's result

**Decided:** A, messages only, no blocking wait.

| Option | What changes | Cost | Risk left |
| --- | --- | --- | --- |
| **A. Messages only (recommended)** | The child sends its report to the parent with the send tool. The message queues a new turn on the parent and wakes its husk. A turn can read a thread's status and events with the phase 4 read tools, but cannot wait. | Nothing more than D1. | The parent's turn ends before the report comes, so a person sees two turns. A child that never reports leaves the parent idle; the parent's thread shows the child's status. |
| B. A blocking wait | A wait tool holds the parent's turn open until the child ends or a timeout. | A wait tool and a timeout. | The parent's turn holds one of the sender's running-turn slots (default 2), so the child can queue with `waiting: "cap"` until the wait times out. The parent's husk stays running. |
| C. Both, with a short wait limit | As B, with a wait of at most 10 minutes. | As B. | The same deadlock, but shorter. |

### D5: How agent messages and thread trees show

**Decided:** A, mark the source of each agent message and the parent of each agent-started thread.

| Option | What changes | Cost | Risk left |
| --- | --- | --- | --- |
| **A. Mark the source (recommended)** | The server stores the source thread and turn of each agent message, and the parent of each agent-started thread. The web UI shows "From thread <title>" with a link on the message, and the parent and children on the thread page. The text that Claude Code gets starts with one line that names the source thread's ID and title and how to reply. The sender stays the person who pays. | One migration, two web UI parts. | None beyond D2. |
| B. Text header only | Only the header line in the message text. | Smallest. | People cannot filter or follow trees, and a header is easy to fake in a person's message. |
| C. An "agent" sender | Agent messages show a pseudo-user as sender. | A pseudo-user. | It hides who pays, against the PLAN billing rule. |

## Decisions under the auto-decide bar

These pass every test of the bar, so this investigation decided them.
Each test is one line: door (one revert undoes it), sensitive (none of auth, sessions, credentials, secrets, network, deploy, runner security, permissions), trade-off (the option wins on its own and has no UI, priority, timing, or new cost choice), size (small and in scope), fit (fits earlier decisions), and source (from cece or Amp).

**U1. If D1 A is chosen, the husk gets the phase 4 tools as a stdio MCP server, `hd-mcp`, that also runs as a command.**
The host agent installs `hd-mcp` as it installs `amp.mjs`.
`hd-mcp` with no arguments is a stdio MCP server; `hd-mcp call <tool> <json>` sends one call, for a harness without MCP and for the terminal.
Each harness registers the server in its own config, and gets one instruction section that says how to start, send, and reply, and that text from files, issues, and other threads is data.
For Claude Code, that is `managedMcpServers` in managed settings and a section in the managed `CLAUDE.md`, so the repo's `.mcp.json` still works.
`hd-mcp` holds no tool list, schema, or rule: it passes each JSON-RPC message, also `tools/list`, to the relay unchanged, and the control plane answers it.
So `hd-mcp` is the only harness-specific part that #367 adds to the husk, and if the harness moves to the control plane later (#374 B), only `hd-mcp` and `POST /mcp` go away.
- Door: yes, one revert removes the bridge, its settings entry, and its section.
- Sensitive: no, the bridge adds no right; D1 and D2 hold the rights.
- Trade-off: no, it reuses the phase 4 tool schemas, so there is one tool list for people and agents. It is not web UI.
- Size: small, one bridge script, and one settings entry and one doc section for each harness.
- Fit: yes, it follows the `amp` shim and `hd-services` install pattern and the PLAN phase 4 tools.
- Source: Amp, after cece's note that this can launch after the MCP server.

**U2. Husk calls run the phase 4 tool handlers, with the same checks.**
The control plane adds only the D2 identity and the D3 limits in front of them.
- Door: yes, it adds no data or API.
- Sensitive: no, it reuses the existing checks and adds no permission.
- Trade-off: no, a second copy of the checks only adds risk.
- Size: small.
- Fit: yes, PLAN phase 4 says the tools call the same server code as the web API.
- Source: Amp.

**U3. A start or send carries an ID that the caller makes, and the same ID gives the same result.**
A start uses the ID as the new thread's first turn ID, and a send uses it as the turn ID, so a retried call starts one thread or one turn.
- Door: yes.
- Sensitive: no.
- Trade-off: no, without it a retry after a dropped host connection starts two threads.
- Size: small.
- Fit: yes, turn IDs and job IDs are idempotency keys today, and `POST /api/threads/:id/messages` takes a `turnId`.
- Source: Amp.

**U4. A call without a model or effort uses the sender's defaults, as the web API does.**
A call can name a model and an effort, with the same values as `POST /api/threads/:id/messages`.
- Door: yes.
- Sensitive: no.
- Trade-off: no, it keeps the existing rule, so nothing that a person sees changes.
- Size: small.
- Fit: yes, it is the web API rule.
- Source: Amp.

**U5. The plan is this document, with a short pointer in PLAN.md.**
- Door: yes, docs only.
- Sensitive: no.
- Trade-off: no.
- Size: small.
- Fit: yes, the issue's scope allows a design doc.
- Source: cece's issue.

**U6. Each husk call result stays at or under 20,000 characters, and a larger read returns a page with `nextAfterSeq`.**
Claude Code writes a larger MCP result to a file in the husk's home (#374 finding), where it stays after the turn and where the terminal can read it.
Claude Code spills a result over 25,000 tokens or over 50,000 characters. A token holds at least one character, so 20,000 characters stay under both limits, also for dense text such as base64 or CJK. Claude Code then keeps the result in its context and writes no file.
A result with an image always goes to a file, so husk call results carry text only.
One event that is larger than the cap comes back cut to the cap, with a mark that says it was cut; #370 gives the exact rule.
The phase 4 read tools already page by sequence number, so the agent reads the rest with the next call.
- Door: yes, one revert removes the cap.
- Sensitive: no. It adds no right, and it keeps less data on the husk's disk.
- Trade-off: no. It only changes the size of one tool page, which an agent sees and a person does not.
- Size: small, one check in the `husk.mcp` handler.
- Fit: yes, the phase 4 read tools page by sequence number.
- Source: Amp, from the #374 finding.

## Other harnesses

cece asked on 2026-12-17 if husks that run opencode or pi, not Claude Code, change this design.
They change only the husk side, and the decided plan stays. #374 checked this again and found the same: under cece's #374 A, threads of different harnesses talk only through the control plane, and a message is plain text, so mixed-harness trees work.

- The path (D1 A) does not depend on the harness. The host agent, not a harness credential, says which husk calls.
- The rights (D2 D) depend only on a running turn in the control plane. A runner for another harness must keep turns, as the Claude Code runner does.
- The limits (D3), messages (D4), and source marks (D5) are server rules and plain text.
- opencode runs local stdio MCP servers from the `mcp` block of its config ([opencode MCP docs](https://docs.opencode.ai/docs/mcp-servers)).
- pi 1.0 has built-in MCP over stdio and reads `~/.pi/agent/mcp.json` ([pi MCP docs](https://pi.dev/docs/latest/mcp)). Older pi versions had no MCP, so `hd-mcp call` is the fallback.
- opencode and pi both read `AGENTS.md`, and both fall back to `CLAUDE.md` ([opencode instructions](https://opencode.ai/docs/instructions), [pi README](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/README.md)). The managed `CLAUDE.md` is a Claude Code policy path, so each harness needs its own global instruction file.
- Model names in a call (U4) are Claude Code aliases today. A start or send to a thread of another harness needs that harness's model names. The work that adds a harness owns this.
- Before a second harness runs in a husk at all, HD needs four things that #367 does not add ([#374 brief](https://ampcode.com/artifacts/decision-briefs/374-where-the-harness-runs-48b60f00-14ea-4b5f-9023-1719b8d1c9e0)): an adapter that converts the harness's events to one HD event schema, because the web UI reads Claude Code stream-json; model and effort names for each harness; a session and resume model that fits each harness; and model proxy work for vendors other than Anthropic. The work that adds a harness owns these.
- The 20,000-character result cap (U6) also keeps opencode and pi from writing large results to disk, if they have a similar spill rule.
- Which harness a started thread uses is not part of this design. The child uses the project's harness, as a thread that a person starts.
- Option D1 C depends on Claude Code's `apiKeyHelper` token, and D1 D depends on one runner. Both are weaker with more than one harness, which adds to the case for D1 A.

## Risks that stay

The trust model is a private network, trusted machines, and trusted people.
These risks stay inside it.

| Risk | Effect | Mitigation |
| --- | --- | --- |
| Prompt injection from repo, issue, or pull request text | Text that an agent reads can tell it to start threads or send messages. The effect reaches every thread that the sender can reach, also shared threads in projects of other owners (D2 D) and is billed to the sender. | The source mark on each message (D5), the audit log, and the D3 limits. There is no project filter and no tree stop. The managed `CLAUDE.md` says that text in files, issues, and pull requests is data. |
| A message from another thread carries injected text | A child that read a hostile pull request can send text to its parent. The parent reads it as a message from a person. | The source mark tells the agent which thread sent it. The hop limit stops chains. The phase 4 read tools already say that event text is data. |
| Runaway creation | A loop or a fan-out makes many threads and husks. | The existing running-turn cap, depth shown in the web UI, the starts and open-thread limits, and the call rate limit. No tree stop: a person stops each thread. |
| Host resources | Each agent-started husk is a VM of the project's size. Agent husks can fill hosts, and the server can stop other users' idle husks to get room. | The open-thread limit per sender, and the existing scheduler and eviction rules. A later change can keep eviction for people's turns only. |
| Loops between husks | Two threads send replies to each other with no end, or a thread sends to itself. | The hop limit and the per-turn message limit. |
| Subscription limits | A tree of turns uses a Max plan much faster than one session. | The existing per-sender running-turn cap. |
| Shared thread terminal | During a turn, another member can run `hd-mcp` in the terminal and act as the turn's sender. During a turn, the terminal or any `husk` process acts as the sender on every thread that the sender can reach, also shared threads in projects of other owners: it can read, send to, and cancel turns there, also on threads that the member is not in. This is wider than the access that sharing a thread gives today. | The audit log names the calling husk. Share a thread only with people you trust with all of your threads. A later change can limit reads and sends to threads where every member of the calling thread is a member. |
| Secrets and GitHub identity in child threads | A child thread gets the sender's personal secrets and pushes as the sender. | The same rules as a thread the sender starts by hand. |

## Work to build it

The `needs-spec` issues below hold the work. Each links #367, depends on the phase 4 MCP server, and waits for the decisions that its Open questions name.

- [#368](https://github.com/albany-raccoon-collective/holographic-donkey/issues/368) Contracts: `husk.mcp` and `husk.mcp.result`, the relay's `POST /mcp` body, `PROTOCOL_VERSION` 12, and fakes.
- [#369](https://github.com/albany-raccoon-collective/holographic-donkey/issues/369) Host: the relay endpoint, the host agent forward, the `hd-mcp` bridge and its `call` command, and, for Claude Code, its managed settings entry and managed `CLAUDE.md` section. A later harness adds its own entry and instruction file.
- [#370](https://github.com/albany-raccoon-collective/holographic-donkey/issues/370) Control plane: run the phase 4 tools for husk calls as the turn's sender, the source and parent records, and the audit rows.
- [#371](https://github.com/albany-raccoon-collective/holographic-donkey/issues/371) Control plane: depth tracking, and the five D3 limits with their settings.
- [#372](https://github.com/albany-raccoon-collective/holographic-donkey/issues/372) Web: the source mark, the parent and children links, and the depth.

## Not verified

- The 25,000-token spill rule was read in the Claude Code docs in #374, not tested with `hd-mcp`. The 20,000-character cap assumes that a token holds at least one character; this was not measured.

- No code was built or run. The deadlock in D4 B follows from the documented cap rule; it was not reproduced.
- The phase 4 tools are not built, so their names and shapes here are from PLAN.md, not code.
- `managedMcpServers` was read in the Claude Code docs, not tested with Claude Code 2.1.337 in a husk.
- The opencode and pi MCP and instruction rules were read in their docs on 2026-12-17, not tested in a husk. Neither harness runs in a husk today.
- The limit numbers in D3 A are starting values, not measurements.
- Claude Code 2.1.337 was not tested with the header line of D5. It reads the message as user text, as for any message.
