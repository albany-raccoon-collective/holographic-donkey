import type { Thread, TurnSource } from "../api.ts";
import { Link } from "../router.tsx";

/**
 * Finds a thread in the reader's own thread list (`GET /api/threads`), so a
 * page shows the title of a thread only to its members (#372). Undefined is a
 * thread that the reader is not in, or a list that did not load.
 */
export type MemberThread = (threadId: string) => Thread | undefined;

/** The link to a thread, with its title. */
export function ThreadLink({ thread }: { thread: Thread }) {
  return (
    <Link to={`/threads/${encodeURIComponent(thread.id)}`}>{thread.title}</Link>
  );
}

/** True for a message that the agent of another thread sent (#372). */
export function isAgentSource(
  source: TurnSource | undefined,
): source is { kind: "agent"; threadId: string; turnId: string } {
  return (
    typeof source === "object" && source !== null && source.kind === "agent"
  );
}

/**
 * True for a source that this page does not know, such as one from a newer
 * server (#38). Its message shows a fallback mark.
 */
export function isUnknownSource(source: TurnSource | undefined): boolean {
  return (
    source !== undefined &&
    source !== "person" &&
    source !== "github" &&
    !isAgentSource(source)
  );
}

/**
 * The mark on a message that a person did not write (#580, #372). A message
 * from GitHub names its subscriber, who is the sender and pays for the turn.
 * A message from the agent of another thread links to that thread, with its
 * title, only if the reader is a member of it. A person's message has no
 * mark. Every message view uses this one component.
 */
export function SourceMark({
  source,
  subscriber,
  memberThread,
}: {
  /** Undefined, as for a turn that the page did not load, shows no mark. */
  source: TurnSource | undefined;
  /** The display name of the sender, such as "you". */
  subscriber: string;
  memberThread?: MemberThread;
}) {
  if (isAgentSource(source)) {
    const from = memberThread?.(source.threadId);
    return (
      <span className="source-mark small">
        <span className="source-badge">From another thread</span>
        {from && (
          <>
            {" "}
            <ThreadLink thread={from} />
          </>
        )}
      </span>
    );
  }
  if (isUnknownSource(source)) {
    return (
      <span className="source-mark small">
        <span className="source-badge">From another source</span>
      </span>
    );
  }
  if (source !== "github") return null;
  return (
    <span className="source-mark small">
      <span className="source-badge">From GitHub</span>{" "}
      <span className="muted">subscribed by {subscriber}</span>
    </span>
  );
}
