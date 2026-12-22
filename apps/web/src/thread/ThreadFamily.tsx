import type { Thread } from "../api.ts";
import { type MemberThread, ThreadLink } from "./SourceMark.tsx";

/** True for a thread that shares the husk of another thread (#611, #615). */
export const isSubthread = (thread: Thread): boolean =>
  thread.kind === "subthread" && thread.huskThreadId !== null;

/**
 * The mark of a subthread (#615). It is text with a dashed border, so a
 * subthread looks different from a child thread also without color.
 */
export function SubthreadBadge() {
  return (
    <span className="badge subthread" title="Shares the husk of another thread">
      Subthread
    </span>
  );
}

/**
 * The parent and the children of a thread (#372), for display only. The page
 * knows only the reader's own threads (`GET /api/threads`), so it links the
 * parent only for its members, and lists only the children that the reader is
 * in. The server has no route for the children. The depth (#600) shows only
 * above 0. A subthread names the thread whose husk it shares (#615), and a
 * child subthread has the "Subthread" mark.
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
  const huskOwnerId = isSubthread(thread) ? thread.huskThreadId : null;
  const huskOwner =
    huskOwnerId === null ? undefined : memberThread(huskOwnerId);
  if (
    thread.parentThreadId === null &&
    children.length === 0 &&
    huskOwnerId === null
  ) {
    return null;
  }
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
      {huskOwnerId !== null && (
        <p className="thread-husk-owner">
          <SubthreadBadge /> Shares the husk of{" "}
          {huskOwner ? <ThreadLink thread={huskOwner} /> : "another thread"}
        </p>
      )}
      {children.length > 0 && (
        <section className="thread-children" aria-label="Started threads">
          Started threads:
          <ul>
            {children.map((child) => (
              <li key={child.id}>
                <ThreadLink thread={child} />
                {isSubthread(child) && <SubthreadBadge />}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
