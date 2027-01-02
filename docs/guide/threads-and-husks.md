# Threads and husks

A thread is a conversation with a Claude Code agent about one project.
Each thread gets a husk: a VM (or a container) on a host, with a clone of the project's repo.
This page tells you how a thread and its husk start, sleep, stop, come back, and go away.

## What it is

- A thread belongs to one project, and you must own the project to start a thread in it.
- Each message to a thread is a turn. The turns of one thread run one at a time, in order.
- Each turn is billed to the user who sent it, on that user's own Anthropic credential.
- The reply of a turn can show small status lines from the agent's harness.
  "Retrying the model call" means that a model call failed and the harness tries it again.
  "Compacting the context" and "Compacted the context" mean that the harness shortens the session to make room in the model's context.
  Other status lines are notices from the harness, such as a permission question.
- A thread has a harness: the agent CLI that runs its turns. It is `claude-code` (the default), `opencode`, or `pi`. You choose it when you start the thread.
- Each user who can send to a thread can change its harness between turns, with `set_thread_harness` or `PATCH /api/threads/:id/harness`. A change while a turn is queued or running gets `turn-active`.
- An agent in a husk can call `set_thread_harness` too, with the same rules. The user whose turn runs the agent is the caller, pays for the next turn, and needs the API key for `opencode` or `pi`. An agent cannot change the harness of its own thread while its turn runs.
- After a change, the next turn rebuilds the session of the new harness from the thread's transcript. Earlier thinking is not carried over, and the prompt cache misses for the whole history one time.
- That turn is billed to the user who sends it. The answer of the change gives `estimate.inputTokens`: about that many input tokens, from the last turn's usage. Give `dryRun: true` to get the estimate with no change.
- A change back to a harness that the thread used before also rebuilds the session.
- An `opencode` or `pi` thread needs an Anthropic API key in Settings. Only `claude-code` can use a Claude subscription.
  A start of such a thread, or a message to it, without an API key gets `harness-needs-api-key`. A wake, a peer message, or a GitHub event turn whose sender has no API key fails with the same text.
- A turn of an `opencode` or `pi` thread fails with "<harness> is not installed in this husk" if the husk's runner cannot run that harness.
- An `opencode` thread loads the MCP servers of the repo's `.mcp.json`, as a `claude-code` thread does, with no prompt.
  A stdio, `http`, or `sse` server loads, and `${VAR}` and `${VAR:-default}` get their values from the husk's environment and its env file.
  The runner skips a server named `hd`, an integration name, or such a name plus `_`, a server of another type, and a server that opencode does not add.
  The first turn of the thread shows a notice for each skipped server, with its name and the reason, and never its values.
  opencode adds each server one time: a change to an entry takes effect only after the opencode server of the husk starts again, such as after a restart of the husk.
- A `pi` thread runs pi 0.73.1 with its tools `read`, `bash`, `edit`, and `write`, and resumes its session in each next turn.
  pi has no MCP. It calls the HD tools with `hd-mcp call <tool> '<json arguments>'` in its `bash` tool, and the tools of an integration of the turn with `hd-mcp --server <name> call <tool> '<json arguments>'`.
  pi does not load the repo's `.mcp.json`. The first turn of a pi thread in a repo with a `.mcp.json` shows the notice "This harness does not load .mcp.json.".
  pi has no subagents, and no effort above Extra high.
  If the session file of the thread is gone, such as after a lost backup, pi starts a new session, and the turn shows a notice.
- The husk starts with the first message, not when you make the thread.
- The husk has a state: creating, running, paused, stopped, deleting, deleted, or failed.
- When the server makes a new husk for a thread, it restores the saved work of the thread's earlier husk.

The life of a husk, with the default times:

1. A running husk pauses when it had no agent work for 5 minutes and no interaction for 20 minutes.
   A message, an open thread page, the terminal, and a portal are interactions.
2. A paused husk keeps its programs in memory. A message wakes it at once.
3. A paused husk stops after 1 hour without use. The stop writes a backup of the work to the host.
   The programs in the husk end. A message starts the husk again in about 10 seconds.
4. A stopped husk is deleted after 7 days without use.
   If a stop wrote a backup after the last use, the husk is deleted after 24 hours.
   If all threads of the husk are archived, it is deleted 1 hour after the last use and the last archive.
5. The backup stays on the host. The next message makes a new husk that restores it.

A husk with a queued or running turn never pauses, stops, or is deleted.
The server also does not delete a husk while one of its threads waits for a wakeup or watches other threads.
To make room for a new husk, the server can stop or delete an idle husk of another user.
It does not touch a husk with an interaction in the last 20 minutes.

What a stop keeps, in the backup:

- The commits that no remote branch has, and the checked-out branch and commit.
- The uncommitted changes, staged and not staged.
- The untracked files that git does not ignore.
- The Claude Code session of the repo, so the agent remembers earlier turns.
- The files in `.amp/in/orb-backup/`, and each subthread worktree in `/workspace/worktrees/`.

A new husk does not get the files that git ignores, files in `$HOME` outside the Claude Code session, `/tmp`, or nested Incus and Docker state.
Push a branch to GitHub to keep work safe in all cases.

## How to use it

### In the web UI

- **Start a thread**: on the start page, choose a project, type an optional title, and click **New thread**.
  Then type your first message and click **Send**. The husk starts with this message.
- **Pick a harness**: the **Harness** menu of the new-thread form has **Claude Code** (the default), **opencode**, and **pi**. The start page, the Projects page, and each project page have it.
  **opencode** and **pi** need an Anthropic API key. Without one, the menu turns them off and says "Needs an Anthropic API key. Add one in Account."
- **Read the harness badge**: a thread that does not use Claude Code shows a badge with its harness name, such as "opencode", in the thread header and in the sidebar. A Claude Code thread has no badge.
- **Choose an effort**: the **Effort** menu of an opencode thread lists only the efforts that opencode can use (High, Extra high, Max) and "Your default".
  The menu of a pi thread lists Low, Medium, High, Extra high, and "Your default".
  If your default effort is not one of them, the message does not send it, and the harness uses its own default. The form tells you so.
- **Switch the harness of a thread**: open the **Harness** panel on the thread page, and choose a harness in the **Thread harness** menu. Each user who can send to the thread can do this.
  The menu is off while a turn is queued or running. Switch between turns.
  Before the switch, a notice tells you the cost: the first turn after the switch reads the transcript again, about N input tokens, billed to you. If the thread has no turn with usage yet, the notice says that no estimate is available.
  Click **Switch harness** to switch, or **Cancel** to keep the harness. Cancel changes nothing.
  The new harness rebuilds the session from the transcript. The messages, the replies, and the tool results (cut to a size limit) carry over. Earlier thinking is not carried over.
  The API-key rule of the new-thread menu applies here too. If the server refuses the switch, the panel shows its reason.
- **Read the switch marker**: the timeline shows a "Harness switched." marker where the switch happened, with who switched, and from and to which harness.
  If the runner of the husk cannot rebuild the session, the timeline shows a "Started without the earlier context." marker. The new session then starts without the earlier turns.
- **Read the husk state**: the thread header shows a label, such as "Husk running", "Husk paused", or "Husk stopped".
  For a paused husk, a note tells you when it stops. In the last 3 days before a delete, a warning tells you when.
- **Wait for a turn**: a queued turn shows **Waiting** and a reason.
  The reasons are your cap of running turns, no room on a host, the project's setup template that builds, or a turn of another thread in the same husk.
- **Cancel** a queued or running turn. **Send now** cancels the running turn and runs your queued message next.
- **Archive** hides the thread for all members and pauses the husk. A new message unarchives it. **Unarchive** keeps the husk paused.
- **Delete husk** (creator only) deletes the VM to free its disk. The thread and the backup stay.
  The next message starts a new husk and restores the work. It is off while a turn is queued or running.
- **Delete thread** (creator only) stops a running turn and deletes the husk, its files, and its backup.
  The thread moves to the **Deleted** section of the sidebar. It is read-only.
- **Undelete** (creator only) brings a deleted thread back with no husk. Its next message starts a fresh husk from the default branch.
- **Retry restore** and **Start fresh**: if a restore fails twice, the thread is blocked and each new turn fails.
  Retry restore keeps the saved work and tries again with the next message.
  Start fresh deletes the saved work and the Claude Code session, after a confirm dialog.

### With MCP tools

The `hd` MCP server has these tools for threads and husks:

- `start_thread`: `projectId`, `title` (optional), `turnId` (a new UUID), `text`, and optional `model`, `effort`, `notify`, and `harness`.
  To start an `opencode` or `pi` thread, give `harness: "opencode"` or `harness: "pi"`. `POST /api/threads` takes the same `harness`.
- `send_message`: `threadId`, `turnId`, `text`, and optional `model`, `effort`, and `notify`.
- `list_threads`: `archived`, `deleted`, `public`, and `offset` for the next page.
- `get_thread`: `threadId`. It gives the husk state, the turns, and the notices.
- `read_events`: `threadId`, `afterSeq`, and `view` (`"text"` keeps only the main parts).
- `cancel_turn`: `threadId` and `turnId`.
- `archive_thread`: `threadId`.
- `delete_husk`: `threadId`. Creator only. The delete runs in the background, and `get_thread` shows the state `deleting`.
- `retry_restore`: `threadId`, when `get_thread` shows `restoreFailed`.

These tools do not wait for a turn to end. Read the result with `get_thread` or `read_events`.
The HTTP routes are under `/api/threads`, such as `POST /api/threads/:id/delete-husk`. See [API.md](../../apps/server/API.md#threads).

## Limits

| Setting (env var of the server) | Default |
| --- | --- |
| `HUSK_PAUSE_AFTER_WORK_SECONDS` | 300 (5 minutes) |
| `HUSK_PAUSE_AFTER_INTERACTION_SECONDS` | 1200 (20 minutes) |
| `HUSK_STOP_AFTER_SECONDS` | 3600 (1 hour) |
| `HUSK_DELETE_AFTER_SECONDS` | 604800 (7 days) |
| `HUSK_STOPPED_DELETE_AFTER_SECONDS` | 86400 (24 hours), not more than the delete time |
| `HUSK_ARCHIVED_DELETE_AFTER_SECONDS` | 3600 (1 hour), not more than the delete time |
| `HUSK_EVICTION_WINDOW_SECONDS` | 1200 (20 minutes) |
| `MAX_CONCURRENT_TURNS` | 2 running turns for each sender. An admin can set another cap for a user on the Admin page. |

- The default husk size is 2 CPUs, 4096 MiB memory, and 20 GiB disk.
  With nested Incus, it is at least 4 CPUs, 8192 MiB, and 30 GiB.
  The smallest size is 1 CPU, 256 MiB, and 1 GiB. The project owner sets it; see [Projects and members](projects-and-members.md).
- A new size applies only to new husks. A running husk keeps its size until it is made again, such as after Delete husk.
- The backup limit is `HD_BACKUP_LIMIT_MIB` on each host (default 100, from 1 to 1024).
  Over the limit, the host drops the untracked files first, then `orb-backup`.
  If the git parts and the session alone are over the limit, the stop fails and the husk keeps running.
- A message text is at most 100,000 characters.
- A stop frees memory but no disk. Only a delete frees disk.

## Related

- [Subthreads](subthreads.md): more threads in one husk.
- [Visibility and sharing](visibility-and-sharing.md): who can read and write a thread.
- [Projects and members](projects-and-members.md): the project and its husk size.
- [Wakes and subscriptions](wakes-and-subscriptions.md): wakeups keep a husk from deletion.

## Source files

- `apps/server/src/routes/threads.ts`: thread routes, start, archive, delete husk, retry restore
- `apps/server/src/turns.ts`: turn queue, waiting reasons, husk turn limit
- `apps/server/src/harness-switch.ts`: a harness change, seed turns, and the transcript for the runner
- `apps/server/src/husks.ts`: husk state and the sweeper that pauses, stops, and deletes idle husks
- `apps/server/src/scheduler.ts`: how the server picks a host for a new husk
- `apps/server/src/caps.ts`: the cap of running turns for each sender
- `apps/server/src/config.ts`: lifecycle settings and their env vars
- `apps/server/src/routes/projects.ts`: default and nested husk sizes
- `apps/server/src/mcp-tools.ts`: the MCP tool definitions
- `apps/server/API.md`: husk lifecycle, failed restore, and thread routes
- `apps/web/src/pages/threads.tsx`: the new thread form and the thread page
- `apps/web/src/thread/Harness.tsx`: the harness menu, the harness badge, the API-key rule of the menu, and the harness switch of a thread
- `apps/server/src/harness-switch.ts`: the cost estimate of a switch, the seed turn, and the notices of a switch
- `packages/protocol/src/agent-events.ts`: `HARNESS_CAPABILITIES`, the capabilities of each harness
- `packages/agent-runner/src/pi.ts`: the pi harness, its models.json, its session files, and the HD tools paragraph
- `apps/web/src/thread/timeline.ts`: the items of a turn's reply, and its status lines
- `apps/host-agent/README.md`: stop, backup, restore, and the backup limit
- `apps/host-agent/src/lifecycle.ts`: backup parts and the drop order
- `husk/backup.mjs`: what the backup collects in the husk
