import type { Thread, User } from "../api.ts";
import { formatTime } from "../ui.tsx";

type PendingWakeup = NonNullable<Thread["pendingWakeups"]>[number];

/**
 * The thread's pending wakeups (#771), soonest first, as the server sends them
 * in the thread. Each wakeup queues one wake turn at its time. Agents and MCP
 * clients schedule and cancel wakeups, and no web route changes them, so the
 * panel only lists them.
 *
 * The text of a wakeup comes from the agent or the MCP client, so it shows
 * only as text.
 */
export function PendingWakeupsPanel({
  wakeups,
  members,
  me,
}: {
  wakeups: PendingWakeup[];
  members: User[];
  me: User;
}) {
  const names = new Map(members.map((m) => [m.id, m.displayName]));
  const creator = (id: string) =>
    id === me.id ? "you" : (names.get(id) ?? "a former member");
  return (
    <details className="panel pending-wakeups">
      <summary>Pending wakeups ({wakeups.length})</summary>
      <p className="muted small">
        At its time, each wakeup queues one turn in this thread, with its text.
        Agents and MCP clients schedule and cancel wakeups.
      </p>
      {wakeups.length === 0 && (
        <p className="muted">This thread has no pending wakeups.</p>
      )}
      <ul className="list">
        {wakeups.map((wakeup) => (
          <li key={wakeup.id} data-wakeup-id={wakeup.id}>
            <div className="grow">
              <div>Due on {formatTime(wakeup.fireAt)}</div>
              <div className="wakeup-text">{wakeup.text}</div>
              <div className="muted">
                Scheduled by {creator(wakeup.creatorUserId)} on{" "}
                {formatTime(wakeup.createdAt)}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </details>
  );
}
