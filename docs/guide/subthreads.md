# Subthreads

A subthread is a thread that runs in the husk of another thread.
It has its own conversation and its own Claude Code session, but it makes no new husk.
Use subthreads when several agents must work on the same files, services, or VM.

## What it is

- A subthread runs in the husk of the thread that owns the husk.
  A subthread of a subthread also runs in that same husk.
- It shares the owner's project, repo, terminal, portals, and services.
- It gets the members of its parent thread when it starts.
- It always has the visibility of the thread that owns its husk. A change on the owner applies to its subthreads at once.
- Each turn is billed to its own sender, as in each thread.
- A subthread starts in `/workspace/repo`, the same folder as the owner.
  Each turn has the env var `HD_THREAD_ID` with its own thread ID.
  So tell the subthread to make its own git worktree, such as:
  `git -C /workspace/repo worktree add /workspace/worktrees/$HD_THREAD_ID -b <branch>`.
- A stop of the husk backs up each worktree in `/workspace/worktrees/`, and the restore adds them again.

How the turns of one husk run:

- A husk with a new runner runs the turns of its threads at the same time, up to the husk's limit of running turns.
- A husk with an older runner runs them one at a time.
- A turn over the limit waits with the reason `husk`. When a turn of the husk ends, the next queued turn starts: a **Send now** turn first, then the oldest.

## How to use it

### In the web UI

You cannot start a subthread in the web UI. An agent or an MCP client starts it.
After that, you use it as a thread:

- The sidebar shows each subthread in the group of its parent thread.
- The thread page of a subthread shows a **Subthread** mark and "Shares the husk of" with a link to the owner thread.
- The page of a parent lists its children under "Started threads".
- The **Terminal** tab of a subthread opens the terminal of the shared husk.
- A subthread has no **Delete husk** button. Delete the husk from the thread that owns it.
- The visibility panel of a subthread only shows the level. Change it on the owner thread.

### With MCP tools

Start a subthread with the `hd` tool `start_subthread`:

- `parentThreadId`: the parent thread. An agent in a husk can omit it, and then the parent is its own thread. An MCP token call must give it.
- `turnId`: a new UUID. Use the same UUID only to retry the same call.
- `text`: the first message. Say what the subthread must do, and which branch and worktree to use.
- `title`, `model`, `effort`: optional.
- `notify`: optional, `{on: ["ended"], threadId?}`. It wakes a thread when the subthread's turn ends.

The call returns the subthread and its queued turn. It does not wait for the turn to end.
Use `send_message`, `get_thread`, `read_events`, and `cancel_turn` on a subthread as on any thread.
`get_thread` shows `kind: "subthread"` and `huskThreadId`, the thread that owns the husk.

Who can start a subthread:

- You must be able to send to the parent: a member, or any user of a `public-read-write` thread.
- You must be the creator of the thread that owns the husk. Another user gets `forbidden`, and must use `start_thread` for a thread with its own husk.
- An archived parent gets `thread-archived`. Send the parent a message to unarchive it first.
- If the husk is paused or stopped, the first turn of the subthread wakes it.

## Limits

- The running turns of one husk: `MAX_TURNS_PER_HUSK` if an admin sets it (1 to 16).
  Without it, the limit is the larger of 2 and the project's husk CPUs.
- The open agent-started threads of one sender: `AGENT_OPEN_THREADS_PER_SENDER` (default 8).
  A start over it gets `open-thread-limit`.
  A thread stops being open when its husk stops or is deleted, or when the thread is deleted.
  This limit applies to subthreads that a husk starts and to subthreads that an MCP token starts.
- A turn in a husk can start at most `AGENT_STARTS_PER_TURN` threads (default 5), else `turn-start-limit`.
- A turn in a husk can send at most `AGENT_MESSAGES_PER_TURN` messages (default 20), else `turn-message-limit`. Starts count as messages.
- The hop count of a message is at most `AGENT_MAX_HOP_COUNT` (default 20), else `hop-limit`.
- Archive of a subthread only hides it. Archive of the owner does not archive its subthreads.
  The husk pauses only when no thread of the husk has a queued or running turn.
- You cannot delete the owner thread while a subthread that is not deleted runs in its husk: `thread-has-subthreads`. Delete the subthreads first.
- Delete of a subthread stops its turn and removes its worktree `/workspace/worktrees/<id>`.
  If the husk is not running, or the removal fails, the owner thread gets a `worktree-not-removed` notice with the command to remove it.
- You cannot undelete a subthread, because its worktree is gone.
- `delete_husk` on a subthread gets `husk-is-shared`.
- A failed restore blocks the owner. Retry restore on a subthread clears the block of the owner.

## Related

- [Threads and husks](threads-and-husks.md): the husk lifecycle and the backup.
- [Visibility and sharing](visibility-and-sharing.md): who can read and write a thread.
- [Wakes and subscriptions](wakes-and-subscriptions.md): `notify` and `subscribe_threads`.
- [Husks that coordinate](../husk-coordination.md): the design of agent-started threads and their limits.

## Source files

- `apps/server/src/routes/threads.ts`: `startSubthread`, and the delete rules for owners and subthreads
- `apps/server/src/turns.ts`: subthread start, husk turn limit, and worktree removal
- `apps/server/src/agent-limits.ts`: open-thread, start, message, and hop limits
- `apps/server/src/config.ts`: the env vars of the limits
- `apps/server/src/mcp-tools.ts`: the `start_subthread` tool definition
- `packages/protocol/src/browser-api.ts`: `StartSubthreadToolInputSchema`
- `packages/agent-runner/src/runner.ts`: `HD_THREAD_ID` in each turn
- `apps/web/src/thread/ThreadFamily.tsx`: the Subthread mark and the parent and child links
- `apps/web/src/Shell.tsx`: the sidebar groups
- `husk/backup.mjs`: the backup of the worktrees
- `docs/husk-coordination.md`: the design of agent-started threads
