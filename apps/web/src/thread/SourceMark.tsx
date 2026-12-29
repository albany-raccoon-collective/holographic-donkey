import type { Thread, TurnSource } from "../api.ts";
import { usePeerName } from "../peerNames.ts";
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

/** True for a message from a Claude Code session outside HD (#675, #709). */
export function isPeerSource(
  source: TurnSource | undefined,
): source is { kind: "peer"; peerId: string; inReplyTo: string | null } {
  return (
    typeof source === "object" && source !== null && source.kind === "peer"
  );
}

/**
 * True for a wake turn (#771): the server queued it for a wake of the thread.
 * `wake` says which kind; a kind that this page does not know still is a wake.
 */
export function isWakeSource(
  source: TurnSource | undefined,
): source is { kind: "wake"; wake: string; threadId?: string } {
  return (
    typeof source === "object" && source !== null && source.kind === "wake"
  );
}

/**
 * True for a person's message with a path (#939): `via` is `web`, `mcp`, or a
 * path that this page does not know. Such a message is a person's message, as
 * the string `"person"` is.
 */
export function isPersonSource(
  source: TurnSource | undefined,
): source is { kind: "person"; via: string } {
  return (
    typeof source === "object" && source !== null && source.kind === "person"
  );
}

/**
 * The MCP token of a person's message that came through one (#939), or null.
 * The source has the token's ID and name, never its value.
 */
export function mcpTokenName(source: TurnSource | undefined): string | null {
  if (!isPersonSource(source) || source.via !== "mcp") return null;
  const name = (source as { tokenName?: unknown }).tokenName;
  return typeof name === "string" ? name : null;
}

/** The text for a message that came through an MCP token (#939). */
export function mcpPathText(user: string, tokenName: string): string {
  const owner = user === "you" ? "your" : `${user}'s`;
  return `sent through ${owner} MCP token ${tokenName}`;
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
    !isPersonSource(source) &&
    !isAgentSource(source) &&
    !isPeerSource(source) &&
    !isWakeSource(source)
  );
}

/**
 * The mark on a message that a person did not write (#580, #372). A message
 * from GitHub names its subscriber, who is the sender and pays for the turn.
 * A message from the agent of another thread links to that thread, with its
 * title, only if the reader is a member of it. A message from a peer names
 * the peer only to its owner, and has its own style, so that it never looks
 * like a person's message (#709). A wake turn says which wake queued it, and
 * for a turn end, links to the watched thread only if the reader is a member
 * of it (#771). A person's message that came through an MCP token names the
 * token (#939). Any other person's message has no mark, also one from the web
 * UI or from before #939. Every message view uses this one component.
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
  const peerName = usePeerName(isPeerSource(source) ? source.peerId : null);
  if (isPeerSource(source)) {
    return (
      <span className="source-mark small">
        <span className="source-badge peer">
          {peerName === undefined
            ? "From a peer (outside HD)"
            : `From peer ${peerName} (outside HD)`}
        </span>
      </span>
    );
  }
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
  if (isWakeSource(source)) {
    const watched =
      source.wake === "turn-ended" && typeof source.threadId === "string"
        ? memberThread?.(source.threadId)
        : undefined;
    return (
      <span className="source-mark small">
        <span className="source-badge wake">{wakeLabel(source.wake)}</span>
        {watched && (
          <>
            {" "}
            <ThreadLink thread={watched} />
          </>
        )}
      </span>
    );
  }
  const tokenName = mcpTokenName(source);
  if (tokenName !== null) {
    return (
      <span className="source-mark small">
        <span className="muted">{mcpPathText(subscriber, tokenName)}</span>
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

/** The text of a wake mark. A wake kind that this page does not know gets a general text. */
export function wakeLabel(wake: string): string {
  switch (wake) {
    case "turn-ended":
      return "Wake: a watched turn ended";
    case "timer":
      return "Wake: a scheduled wakeup";
    case "husk":
      return "Wake: a process in the husk";
    default:
      return "Wake";
  }
}
