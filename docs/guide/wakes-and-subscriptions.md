# Wakes and subscriptions

A thread can wait for an event without a long turn and without polling.
A wake queues one turn in a thread when an event occurs.
The events are a timer, the end of a turn in another thread, a call of `hd-wake` in a husk, and events on GitHub.

## What it is

A wake turn is a normal turn with a header line. The header line says what caused it.
The text of a wake is data, not instructions.

HD has these sources of wake turns:

- **Wakeup (timer):** one wake at a time that you set. `schedule_wakeup` makes it.
- **Idle wakeup:** one wake after the thread is quiet for a time. `schedule_wakeup` with `idleFor` makes it.
- **Turn end:** one wake when a turn that you started ends. Give `notify` to `start_thread`, `start_subthread`, or `send_message`.
- **Thread subscription:** one wake at each turn end in a watched thread. `subscribe_threads` makes it.
- **`hd-wake`:** one wake from any process in a husk, also after its turn ended.
- **GitHub subscription:** one message with the matching GitHub events of the project's repo. `subscribe_github` makes it.

A wake turn is sent as the creator of the thread that gets it.
So it uses that person's credential, counts against that person's cap, and that person pays for it.
A GitHub event message is sent as the subscriber, with the same rules.

While a wake turn waits in the queue, more wakes join it as more blocks. They do not queue more turns.
A wake to an archived thread unarchives it. A wake to a deleted thread is dropped.

## How to use it

### In the web UI

The thread page has two panels:

- **Pending wakeups (n):** each pending wakeup, with its due time, its text, and who scheduled it. The panel only lists them. Agents and MCP clients schedule and cancel wakeups.
- **GitHub subscriptions (n):** each active subscription, with its event kinds, its filter, its subscriber, and its end time. Any member can click **Remove** to end a subscription. The panel has no form to add one.

A member who can write the thread sees the GitHub subscriptions panel. A deleted thread shows neither panel.
The web UI has no panel for thread subscriptions. `get_thread` lists them in `threadSubscriptions`.

### With MCP tools

**Wakeups.**

- `schedule_wakeup`: `wakeupId` (a new UUID), `text`, and exactly one of `inSeconds`, `at` (an ISO time), or `idleFor` (seconds). `threadId` is required with an MCP token. From a husk, it defaults to your thread.
- `list_wakeups`: `threadId`. It lists the pending wakeups, soonest first.
- `cancel_wakeup`: `wakeupId`.

An idle wakeup fires when no other wake of the thread is queued and no turn of the thread starts for `idleFor` seconds.
Each other wake and each turn start moves its time to that moment plus `idleFor`.
Each wakeup fires one time, then it is gone.

**Turn end.** Add `notify: {"on": ["ended"], "threadId": "<thread ID>"}` to a start or send call.
When the turn ends (completed, failed, or cancelled), the notify thread gets a wake with the last assistant text of the turn.
From a husk, `threadId` defaults to your thread. With an MCP token, it is required.

**Thread subscriptions.**

- `subscribe_threads`: `threadId` (the thread that wakes), `watchThreadIds`, `includeSubthreads` (default false), `expiresInDays` (default 7).
- `unsubscribe_threads`: `threadId` and `watchThreadIds`.

With `includeSubthreads: true`, the subscription also covers each subthread of a watched thread, also a subthread that starts later.
A thread cannot watch itself. A second call for the same pair of threads renews it.

**GitHub subscriptions.**

- `subscribe_github`: `threadId`, `kinds`, `filter`, `includeOutsideAuthors`, `ci`, `expiresInDays`.
- `list_github_subscriptions`: `threadId`.
- `unsubscribe_github`: `threadId` and `subscriptionId`.

The kinds are `issue.opened`, `issue.closed`, `issue.comment`, `pr.opened`, `pr.closed`, `pr.merged`, `pr.review`, `pr.review_comment`, `ci.completed`, `pr.pushed`, `deploy.waiting`, `deploy.completed`, and `status.changed`.
The filter is `{type: "repo"}` (the default), `{type: "number", number}`, or `{type: "branch", branch}`.
`ci` is `each-run` (the default: one message for each workflow run) or `settled` (one message for a head commit when no run of that head is pending).
`ci.completed` does not include commit statuses, such as `review/agent`. Add `status.changed` to get them.
An event of an author that GitHub does not list as owner, member, or collaborator does not wake the thread.
With `includeOutsideAuthors: true`, it wakes the thread, but the message does not contain its text.
A comment that a turn of the thread posted itself does not wake that thread.
The routes are `GET`, `POST`, and `DELETE` on `/api/threads/:id/github-subscriptions`.

**`hd-wake` in a husk.** Run it from any process in the husk. It needs no token and no running turn.

```sh
hd-wake "done: the build ended with exit code 0"
hd-wake --thread <thread ID> "done: tests"
```

The thread is `--thread`, else `HD_THREAD_ID`, else the thread that owns the husk.
It accepts only the husk's own thread or one of its subthreads.
On success, it prints the ID of the wake turn. A refusal (`not-allowed`, `rate-limited`, `dropped`, or `unavailable`) exits with code 1.
For a long job, start it in a terminal window and put `; hd-wake "done: ..."` at its end. Then end the turn.

## Limits

- A wakeup is 60 seconds to 30 days (2,592,000 seconds) away. A thread has at most 20 pending wakeups.
- A wakeup whose time passed while the server was down fires when the server starts.
- `subscribe_threads` takes at most 100 watched threads. A thread subscription lasts 1 to 30 days, 7 by default.
- A GitHub subscription lasts 1 to 30 days, 7 by default. It also ends when its issue or pull request closes (with a number filter), when the thread is archived or deleted, or when the subscriber leaves the thread.
- A thread has at most 20 active GitHub subscriptions, and a user has at most 50.
- GitHub events wait 10 seconds so that more events can join when the thread is idle, and 30 seconds when it has a queued or running turn. Then they wait for the thread's turns to end. A batch waits at most 5 minutes.
- The server reads GitHub every 10 seconds by default, so an idle thread gets an event in about 10 to 25 seconds.
- A merge-queue CI run counts as a CI result of its pull request, so a subscription with a number or branch filter on that pull request sees a merge-queue failure.
- One GitHub message has at most 50 events. A thread gets at most 12 GitHub messages in an hour. More events wait for the next message.
- A subscribe needs a GitHub App installation for the project and an Anthropic credential for you.
- One husk can queue at most 30 `hd-wake` wakes in an hour.
- The text of a wake is cut to 4,000 characters. One wake turn has at most 50 blocks; then one line counts the dropped wakes.
- A wake turn has the hop count of its cause plus 1. A wake over `AGENT_MAX_HOP_COUNT` (default 20) is dropped, so two threads that watch each other stop.
- No web route makes a wake.

## Related

- [MCP tokens and the hd tools](mcp-tokens.md)
- [Subthreads](subthreads.md)
- [Threads and husks](threads-and-husks.md)
- [Wakes in API.md](../../apps/server/API.md#wakes)
- [GitHub subscriptions in API.md](../../apps/server/API.md#github-subscriptions)

## Source files

- `apps/server/src/wakes.ts`: wakes, wakeups, thread subscriptions, and `hd-wake`
- `apps/server/src/idle-wakeups.ts`: the idle wakeups
- `apps/server/src/github-subscriptions.ts`: GitHub subscriptions, match, and delivery
- `apps/server/src/github-events.ts`: the GitHub event kinds
- `apps/server/src/routes/github-subscriptions.ts`: the GitHub subscription routes
- `apps/server/src/mcp-tools.ts`: the wake and subscription tools
- `packages/protocol/src/wakes.ts`: wake limits and tool inputs
- `apps/web/src/thread/PendingWakeupsPanel.tsx`: the Pending wakeups panel
- `apps/web/src/thread/GithubSubscriptionsPanel.tsx`: the GitHub subscriptions panel
- `husk/hd-wake.mjs`: `hd-wake` in the husk
- `apps/server/API.md`: the wake and GitHub subscription rules
