import type { TurnSource } from "../api.ts";

/**
 * The mark on a message that a person did not write (#580). A message from
 * GitHub names its subscriber, who is the sender and pays for the turn.
 * A person's message has no mark. #372 adds a mark for messages from agents
 * here, so that every message view uses this one component.
 */
export function SourceMark({
  source,
  subscriber,
}: {
  /** Undefined, as for a turn that the page did not load, shows no mark. */
  source: TurnSource | undefined;
  /** The display name of the sender, such as "you". */
  subscriber: string;
}) {
  if (source !== "github") return null;
  return (
    <span className="source-mark small">
      <span className="source-badge">From GitHub</span>{" "}
      <span className="muted">subscribed by {subscriber}</span>
    </span>
  );
}
