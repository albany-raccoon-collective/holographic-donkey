# Husks that coordinate: husk-to-husk messages and husks that start husks

Dec 17, 2026 · investigation for [#367](https://github.com/albany-raccoon-collective/holographic-donkey/issues/367) · status: **proposed**, waiting for cece's decisions D1 to D6

## Recommendation

Give the agent in a husk one command, `hd-thread`, that starts a new thread, sends a message to a thread, and reads a thread's status.
The command calls the husk's token relay, and the host agent passes each call to the control plane with the husk's ID, as it does for tokens today.
The control plane acts as the sender of the running turn, with the same rights that this user has in the web UI, and only while that turn runs.
A child sends its report back as a message, which starts a new turn on the parent; no turn blocks to wait for another thread.
Limits on depth, starts, open agent threads, and message hops stop runaway trees and loops.

Confidence: **medium**.
The code paths and network rules below were read on `main` at `9637dae`.
Nothing was built or measured: this is a design, and the issue's scope excludes implementation.
The recommendation changes if cece wants husks to act when no turn runs (see D2), or wants a blocking wait (see D4).

## Why this matters now

A builder thread that starts a reviewer thread, and a reviewer that reports back, is how this repo is built in Amp today.
Holographic Donkey cannot do this yet: a husk reaches only the model proxy and the token relay, and husks cannot reach each other.
The rest of this document gives the facts that limit the design, the options for each open choice, the risks that stay, and the work to build it.

## Facts the design must fit

Each fact was read in the file named.

- Husks reach only the husk listener (port 8443), the bridge's DNS, and public IPv4 ([`deploy/husks-acl.yaml`](../deploy/husks-acl.yaml)).
- `security.port_isolation=true` on the husk NIC stops husks from reaching each other ([`deploy/hd-setup`](../deploy/hd-setup), line 534).
- The husk listener serves only `/hosts/connect` and `/model-proxy/*`, and API.md says that husks "must reach only the model proxy, never the web API" ([`apps/server/API.md`](../apps/server/API.md), line 407).
- With `--remote-hosts`, the LAN also reaches port 8443 ([`deploy/control-acl.yaml`](../deploy/control-acl.yaml)).
- The token relay is `POST /token` on `/run/holographic-donkey/relay.sock`, owned by `husk` with mode 0600 ([`husk/relay-bridge.mjs`](../husk/relay-bridge.mjs)).
- The host agent fills in `huskId` on each relayed request, so a husk cannot speak for another husk ([`packages/protocol/README.md`](../packages/protocol/README.md), line 111).
- The control plane gives turn and GitHub tokens only while a turn runs in the husk (`Turns.token` in [`apps/server/src/turns.ts`](../apps/server/src/turns.ts)).
- Claude Code runs as `husk` with `--permission-mode bypassPermissions` ([`packages/agent-runner/README.md`](../packages/agent-runner/README.md)), and the shared terminal also runs as `husk`. So every process of `husk` has the agent's rights.
- `POST /api/threads` needs a user who owns the project (API.md, line 287). Only the owner sees a project.
- `POST /api/threads/:id/messages` starts a turn billed to the sender. Turns on one thread run one at a time, in order (API.md, line 294).
- A sender at their cap of running turns (`MAX_CONCURRENT_TURNS`, default 2) gets a queued turn with `waiting: "cap"`, which starts only when one of their turns ends (API.md, line 115).
- A message wakes a paused or stopped husk (API.md, line 110).
- To make room for a new husk, the server can stop or delete another user's idle husk (API.md, line 110).
- Personal secrets go to the husks of threads that the user created (API.md, line 226).
- `PROTOCOL_VERSION` is 11, and the control plane accepts only a host agent with the same version ([`packages/protocol/src/versioning.ts`](../packages/protocol/src/versioning.ts)).
- Phase 4 (PLAN.md) plans MCP tools that "call the same server code as the web API". No phase 4 issue exists yet, and the phase 3 epics #77 to #81 are still open.
- In Amp, `create_thread` starts a thread with a prompt, `send_thread_message` sends to a thread, and the received message carries a line that names the sending thread. A reply goes only when the prompt asks for it, to the thread ID that the prompt names.

## The flow

```mermaid
sequenceDiagram
    participant B as Builder husk (Claude Code)
    participant HA as Host agent
    participant CP as Control plane
    participant R as Reviewer husk
    B->>HA: hd-thread start (relay POST /call)
    HA->>CP: husk.call {huskId, call}
    CP->>CP: running turn of huskId → sender; checks and limits
    CP-->>HA: husk.result {threadId}
    HA-->>B: 200 {threadId}
    Note over B: The builder ends its turn.
    CP->>R: new thread, first turn (sender = builder's sender)
    R->>CP: hd-thread send <builder> "report" (through its host agent)
    CP->>B: queued turn on the builder thread, wakes its husk
```

## Decisions for cece

Each of these fails the auto-decide bar, so each has a decision brief in the `decision-briefs` folder, titled `#367 <subject>`.
Decide them in this order, because later ones build on earlier ones.

### D1: The path from a husk to the control plane

| Option | What changes | Cost | Risk left |
| --- | --- | --- | --- |
| **A. Token relay and host protocol (recommended)** | The relay gets `POST /call`. The host agent sends it as a new `husk.call` message with the husk's ID, and the control plane answers with `husk.result`. | `PROTOCOL_VERSION` 11 to 12, so the server and each host agent update together. One relay endpoint, one message pair, and fakes. | Any `husk` process can call during a turn, as it can get tokens today. |
| B. HTTP route on the husk listener with the turn token | A new `/husk-api/*` route on `HUSK_LISTEN`, which takes the turn token as `Authorization: Bearer`. | No protocol bump. | The turn token becomes a key for more than model calls. With `--remote-hosts`, the LAN reaches the route, so a copied token can start threads from outside the husk until its turn ends. It breaks the rule that husks reach only the model proxy. |
| C. Agent runner channel (`agent-events`) | The runner serves a socket for `husk` and sends calls as lines on the `agent-events` channel. | No host protocol bump, because the host agent passes these bytes through. | It mixes calls into the event stream, which has replay and detach rules. It adds a socket that `husk` can reach to the privileged runner. The calls work only while the channel is open. |
| D. Phase 4 MCP server with a personal token in the husk | Husks reach `/mcp` on the web listener with an MCP token that is stored as a secret. | Waits for phase 4. | It opens the web listener to husks and puts a long-lived token in the husk, where repo code can read it between turns. |

Option A keeps the network rules as they are, and the host, not a token, says which husk calls.

### D2: Whose rights a husk call uses

| Option | What changes | Cost | Risk left |
| --- | --- | --- | --- |
| **A. The running turn's sender, with their web UI rights, only while the turn runs, in the same project (recommended)** | A start makes a thread in the calling thread's project, with the sender as creator, and bills its turns to the sender. A send or a read works only on threads of that project where the sender is a member. With no running turn, every call fails with `no-active-turn`. | Same checks as the web API. | During a turn, another member of a shared thread can use the terminal to act as the turn's sender. A child thread gets the sender's personal secrets and pushes as the sender. |
| B. The calling thread's creator | Calls act as the creator, whoever sent the turn. | Same as A. | It bills a person who did not send the message, which breaks the PLAN decision that each turn is billed to its sender. |
| C. A service identity for agents | A new account kind that owns agent threads. | A new identity, a billing rule, and a GitHub identity for it. | Nobody pays for its turns under the PLAN rules, and it widens what an agent can reach. |
| D. A without the project limit | As A, but in any project the sender owns. | Same as A. | Text from one repo can start work in another repo. |

### D3: Limits on trees and loops

| Option | What changes | Cost | Risk left |
| --- | --- | --- | --- |
| **A. Limits, server settings, and a stop for a whole tree (recommended)** | Depth at most 3 below a thread that a person started. At most 5 starts in one turn. At most 8 agent-started threads of each sender with a husk that is not stopped or deleted. Each message carries a hop count: a person's message is 0, and an agent's message is its turn's count plus 1; the server refuses a count above 20. At most 20 agent messages in one turn. The existing cap on running turns applies to agent turns too. Each number is a server setting. A member can stop a thread and all its descendants. | Five counters, one column of hop counts, one web control. | A tree inside the limits can still spend the sender's subscription. Agent husks can make the server stop other users' idle husks to get room. |
| B. Only the existing cap on running turns | Nothing new. | None. | A loop or a fan-out makes threads and queued turns with no end, and their husks take host room from people. |
| C. A person approves each start | Each start waits for a click in the web UI. | A new approval flow. | No runaway, but no work happens while nobody watches, which removes the reason for the feature. |

### D4: How a parent gets a child's result

| Option | What changes | Cost | Risk left |
| --- | --- | --- | --- |
| **A. Messages only (recommended)** | The child sends its report to the parent with `hd-thread send`. The message queues a new turn on the parent and wakes its husk. A turn can read a thread's status, but cannot wait. | Nothing more than D1. | The parent's turn ends before the report comes, so a person sees two turns. A child that never reports leaves the parent idle; the parent's thread shows the child's status. |
| B. A blocking wait | `hd-thread wait` holds the parent's turn open until the child ends or a timeout. | A wait call and a timeout. | The parent's turn holds one of the sender's running-turn slots (default 2), so the child can queue with `waiting: "cap"` until the wait times out. The parent's husk stays running. |
| C. Both, with a short wait limit | As B, with a wait of at most 10 minutes. | As B. | The same deadlock, but shorter. |

### D5: How agent messages and thread trees show

| Option | What changes | Cost | Risk left |
| --- | --- | --- | --- |
| **A. Mark the source (recommended)** | The server stores the source thread and turn of each agent message, and the parent of each agent-started thread. The web UI shows "From thread <title>" with a link on the message, and the parent and children on the thread page. The text that Claude Code gets starts with one line that names the source thread's ID and title and how to reply. The sender stays the person who pays. | One migration, two web UI parts. | None beyond D2. |
| B. Text header only | Only the header line in the message text. | Smallest. | People cannot filter or follow trees, and a header is easy to fake in a person's message. |
| C. An "agent" sender | Agent messages show a pseudo-user as sender. | A pseudo-user. | It hides who pays, against the PLAN billing rule. |

### D6: When to build it

| Option | What changes | Cost | Risk left |
| --- | --- | --- | --- |
| **A. A new phase 5, after the phase 3 gate, which can run in parallel with phase 4 (recommended)** | Phase 5 starts when the phase 3 gate passes and D1 to D5 are decided. Phase 4 and phase 5 share the server functions that start threads and send messages; the first phase to start builds them. | Three to four tracks of work: contracts, host, control plane, web. | The plan grows before the core is done. |
| B. After phase 4 | Phase 5 waits for the MCP server. | Later delivery. | None new; the shared functions exist then. |
| C. Now, before the phase 3 gate | Start the work at once. | It takes issue slots from phase 3. | It changes `packages/protocol` and the relay while phase 3 work still changes them. |

## Decisions under the auto-decide bar

These pass every test of the bar, so this investigation decided them.
Each test is one line: door (one revert undoes it), sensitive (none of auth, sessions, credentials, secrets, network, deploy, runner security, permissions), trade-off (the option wins on its own and has no UI, priority, timing, or new cost choice), size (small and in scope), fit (fits earlier decisions), and source (from cece or Amp).

**U1. The tool is a command, `hd-thread`, not an MCP server.**
The host agent installs it as it installs `amp.mjs`, and the managed `CLAUDE.md` gets one section for it.
An MCP server in the husk also works, through `managedMcpServers` in Claude Code's managed settings, but it adds a process for each session and a schema for each tool.
A command can later get an MCP wrapper with no change to the path behind it.
- Door: yes, one revert removes the command and its section.
- Sensitive: no, the command adds no right; D1 and D2 hold the rights.
- Trade-off: no, it wins on its own table: fewer parts, and it works from the terminal too. It is not web UI.
- Size: small, one script and one doc section.
- Fit: yes, it follows the `amp` shim and `hd-services` pattern.
- Source: Amp, in this investigation for cece's issue.

**U2. Husk calls use the same server functions as the web API.**
A start calls the code behind `POST /api/threads` and then `Turns.send`, and a send calls `Turns.send`, with the same membership and credential checks.
- Door: yes, it adds no data or API.
- Sensitive: no, it reuses the existing checks and adds no permission.
- Trade-off: no, a second copy of the checks only adds risk.
- Size: small.
- Fit: yes, PLAN phase 4 has the same rule for MCP tools.
- Source: Amp.

**U3. Each call carries an ID that the caller makes, and the same ID gives the same result.**
A start uses the ID as the new thread's first turn ID, and a send uses it as the turn ID, so a retried call starts one thread or one turn.
- Door: yes.
- Sensitive: no.
- Trade-off: no, without it a retry after a dropped host connection starts two threads.
- Size: small.
- Fit: yes, turn IDs and job IDs are idempotency keys today.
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

## Risks that stay

The trust model is a private network, trusted machines, and trusted people.
These risks stay inside it.

| Risk | Effect | Mitigation |
| --- | --- | --- |
| Prompt injection from repo, issue, or pull request text | Text that an agent reads can tell it to start threads or send messages. The effect stays inside the sender's rights in the project (D2) and is billed to the sender. | Same-project limit, D3 limits, the source mark on each message (D5), the audit log, and the tree stop. The managed `CLAUDE.md` says that text in files, issues, and pull requests is data. |
| A message from another thread carries injected text | A child that read a hostile pull request can send text to its parent. The parent reads it as a message from a person. | The source mark tells the agent which thread sent it. The hop limit stops chains. |
| Runaway creation | A loop or a fan-out makes many threads and husks. | D3 limits and the tree stop. |
| Host resources | Each agent-started husk is a VM of the project's size. Agent husks can fill hosts, and the server can stop other users' idle husks to get room. | The open-thread limit per sender, and the existing scheduler and eviction rules. A later change can keep eviction for people's turns only. |
| Loops between husks | Two threads send replies to each other with no end, or a thread sends to itself. | The hop limit and the per-turn message limit. |
| Subscription limits | A tree of turns uses a Max plan much faster than one session. | The existing per-sender running-turn cap. |
| Shared thread terminal | During a turn, another member can run `hd-thread` in the terminal and act as the turn's sender. | The same trust that sharing a thread needs today for turn tokens and git tokens. The audit log names the calling husk. |
| Secrets and GitHub identity in child threads | A child thread gets the sender's personal secrets and pushes as the sender. | The same rules as a thread the sender starts by hand. |

## Work to build it

The `needs-spec` issues below hold the work. Each links #367, and each waits for the decisions that its Open questions name.

- [#368](https://github.com/albany-raccoon-collective/holographic-donkey/issues/368) Contracts: `husk.call` and `husk.result`, the relay's `POST /call` body, `PROTOCOL_VERSION` 12, and fakes.
- [#369](https://github.com/albany-raccoon-collective/holographic-donkey/issues/369) Host: the relay endpoint, the host agent forward, the `hd-thread` command, and its managed `CLAUDE.md` section.
- [#370](https://github.com/albany-raccoon-collective/holographic-donkey/issues/370) Control plane: the calls, the sender rules, the source and parent records, and the audit rows.
- [#371](https://github.com/albany-raccoon-collective/holographic-donkey/issues/371) Control plane: the limits, their settings, and the tree stop.
- [#372](https://github.com/albany-raccoon-collective/holographic-donkey/issues/372) Web: the source mark, the parent and children links, and the tree stop control.

## Not verified

- No code was built or run. The deadlock in D4 B follows from the documented cap rule; it was not reproduced.
- The limit numbers in D3 are starting values, not measurements.
- Claude Code 2.1.337 was not tested with the header line of D5. It reads the message as user text, as for any message.
