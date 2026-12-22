import type { Thread } from "../api.ts";
import { type MemberThread, ThreadLink } from "./SourceMark.tsx";

/**
 * The parent and the children of a thread (#372), for display only. The page
 * knows only the reader's own threads (`GET /api/threads`), so it links the
 * parent only for its members, and lists only the children that the reader is
 * in. The server has no route for the children. The depth (#600) shows only
 * above 0.
 */
export function ThreadFamily({
  thread,
  threads,
  memberThread,
}: {
  thread: Thread;
  /** The reader's threads, or undefined while the list loads. */
  threads: Thread[] | undefined;
  memberThread: MemberThread;
}) {
  const parent =
    thread.parentThreadId === null
      ? undefined
      : memberThread(thread.parentThreadId);
  const children = (threads ?? []).filter(
    (t) => t.parentThreadId === thread.id,
  );
  if (thread.parentThreadId === null && children.length === 0) return null;
  return (
    <div className="thread-family muted small">
      {thread.parentThreadId !== null && (
        <p className="thread-parent">
          Started by{" "}
          {parent ? <ThreadLink thread={parent} /> : "another thread"}
          {thread.depth > 0 && (
            <span className="thread-depth"> · Depth {thread.depth}</span>
          )}
        </p>
      )}
      {children.length > 0 && (
        <section className="thread-children" aria-label="Started threads">
          Started threads:
          <ul>
            {children.map((child) => (
              <li key={child.id}>
                <ThreadLink thread={child} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
