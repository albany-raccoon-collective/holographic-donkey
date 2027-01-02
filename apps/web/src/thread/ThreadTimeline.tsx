import type { ResultPart } from "@holographic-donkey/protocol";
import { Fragment } from "react";
import type { ModelChoice, ThreadNotice, TurnSource, Usage } from "../api.ts";
import { Link } from "../router.tsx";
import { formatTime, formatTokens, modelLabel } from "../ui.tsx";
import { Markdown } from "./Markdown.tsx";
import {
  isAgentSource,
  isPeerSource,
  isWakeSource,
  type MemberThread,
  mcpTokenName,
  SourceMark,
} from "./SourceMark.tsx";
import type {
  PartialBlock,
  Timeline,
  TimelineItem,
  ToolResult,
  Turn,
} from "./timeline.ts";

// Every string from the agent or a user goes into the page as a React text
// node, never as HTML. The agent's text is Markdown, which `Markdown.tsx`
// turns into React elements.

type Props = {
  timeline: Timeline;
  /** The display name for a user ID. */
  userName: (userId: string) => string;
  /**
   * The name in "billed to <name>" for a turn's sender, such as "you" for
   * the viewer. Without it, the page uses `userName`.
   */
  payerName?: (userId: string) => string;
  /**
   * The usage the API billed to a turn's sender, from its `Turn`. Without it,
   * a turn shows the token counts from its `result` or `step` events.
   */
  billed?: (turnId: string) => Usage | undefined;
  /**
   * The sender of a turn, from its `Turn`. The page uses it when the stream
   * has no `turn.started` for the turn, such as a turn that failed before it
   * started.
   */
  sender?: (turnId: string) => string | undefined;
  /** Lines the server posted in the thread, oldest first. */
  notices?: ThreadNotice[];
  /**
   * When a turn was created, from its `Turn`. A notice shows before the
   * first turn created after it.
   */
  createdAt?: (turnId: string) => string | undefined;
  /** The model of a turn, from its `Turn`. Undefined shows no model. */
  model?: (turnId: string) => ModelChoice | (string & {}) | null | undefined;
  /**
   * The message a turn's sender wrote, from its `Turn`. Claude Code does not
   * send it back as a `user` event, so the page shows it above the reply. A
   * `user` text event replaces it.
   */
  messageText?: (turnId: string) => string | undefined;
  /**
   * Who wrote a turn's message, from its `Turn` (#580). A message from GitHub
   * gets a mark. Undefined shows no mark.
   */
  source?: (turnId: string) => TurnSource | undefined;
  /** The reader's own threads, for the link on a message from another thread (#372). */
  memberThread?: MemberThread;
};

/**
 * The notice kinds of a harness switch (#1092), from the server's
 * `harness-switch.ts`. The timeline shows them as a marker with a label, and
 * the server's text: who switched, from and to which harness, and that
 * earlier thinking is not carried over. `seed-not-supported` means that the
 * new session started without the earlier context.
 */
export const HARNESS_MARKERS: Record<
  string,
  { label: string; className: string }
> = {
  "harness-changed": { label: "Harness switched.", className: "switched" },
  "seed-not-supported": {
    label: "Started without the earlier context.",
    className: "no-context",
  },
};

export function ThreadTimeline({
  timeline,
  userName,
  payerName = userName,
  billed,
  sender,
  notices = [],
  createdAt,
  model,
  messageText,
  source,
  memberThread,
}: Props) {
  // Each notice shows before the first turn created after it, or at the end.
  // A notice never shows before an older notice.
  const turnTimes = timeline.turns.map((turn) => {
    const at = createdAt?.(turn.turnId);
    return at === undefined ? null : Date.parse(at);
  });
  const slots: ThreadNotice[][] = turnTimes.map(() => []);
  const atEnd: ThreadNotice[] = [];
  let earliest = 0;
  for (const notice of notices) {
    const at = Date.parse(notice.at);
    const found = turnTimes.findIndex(
      (time, i) => i >= earliest && time !== null && at < time,
    );
    if (found === -1) {
      earliest = turnTimes.length;
      atEnd.push(notice);
    } else {
      earliest = found;
      slots[found]?.push(notice);
    }
  }
  const noticeViews = (list: ThreadNotice[]) =>
    list.map((notice) => {
      const marker = notice.kind ? HARNESS_MARKERS[notice.kind] : undefined;
      return (
        <p
          key={`${notice.at} ${notice.message}`}
          className={
            marker
              ? `thread-notice harness-marker ${marker.className}`
              : "thread-notice"
          }
          role="note"
          data-kind={marker ? notice.kind : undefined}
        >
          {marker && <strong>{marker.label} </strong>}
          {notice.message}{" "}
          <time className="muted" dateTime={notice.at}>
            {formatTime(notice.at)}
          </time>
        </p>
      );
    });
  return (
    <div className="timeline">
      {timeline.turns.map((turn, i) => {
        return [
          ...noticeViews(slots[i] ?? []),
          <TurnView
            key={turn.turnId}
            turn={turn}
            userName={userName}
            payerName={payerName}
            billed={billed}
            senderUserId={turn.senderUserId ?? sender?.(turn.turnId)}
            model={model?.(turn.turnId)}
            message={messageText?.(turn.turnId)}
            source={source?.(turn.turnId)}
            memberThread={memberThread}
          />,
        ];
      })}
      {noticeViews(atEnd)}
      {timeline.invalidCount > 0 && (
        <p className="notice" role="status">
          Skipped {timeline.invalidCount} message
          {timeline.invalidCount === 1 ? "" : "s"} from the server that did not
          match the agent event format.
        </p>
      )}
    </div>
  );
}

const statusLabel: Record<Turn["status"], string> = {
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
};

/**
 * One turn as two messages (#477): the sender's message, then Claude's reply
 * with the model, who pays for it, its status, and its usage.
 */
function TurnView({
  turn,
  userName,
  payerName,
  billed,
  senderUserId,
  model,
  message,
  source,
  memberThread,
}: {
  turn: Turn;
  userName: (userId: string) => string;
  payerName: (userId: string) => string;
  billed: Props["billed"];
  senderUserId: string | undefined;
  model: ModelChoice | (string & {}) | null | undefined;
  message: string | undefined;
  source: TurnSource | undefined;
  memberThread: MemberThread | undefined;
}) {
  const sender =
    senderUserId === undefined ? "Unknown sender" : userName(senderUserId);
  // Show the message from the turn unless a `user` event already carried it.
  // That event comes first, and its text can differ from the turn's, so do not
  // compare them. A later prompt item is a text block next to a tool result.
  const showMessage = message !== undefined && turn.items[0]?.kind !== "prompt";
  // The reply starts at the first item that is not a message. The items
  // before it are the sender's words.
  const found = turn.items.findIndex((item) => item.kind !== "prompt");
  const replyAt = found === -1 ? turn.items.length : found;
  return (
    <div className="turn-group" data-turn-id={turn.turnId}>
      <article
        className="turn turn-user"
        aria-label={
          source === "github"
            ? `Message from GitHub, sent as ${sender}`
            : isAgentSource(source)
              ? `Message from another thread, sent as ${sender}`
              : isPeerSource(source)
                ? `Message from a peer outside HD, sent as ${sender}`
                : isWakeSource(source)
                  ? `Wake message, sent as ${sender}`
                  : mcpTokenName(source) !== null
                    ? `Message from ${sender}, sent through an MCP token`
                    : `Message from ${sender}`
        }
      >
        <header className="turn-header">
          <span className="turn-sender">{sender}</span>
          {senderUserId !== undefined && (
            <SourceMark
              source={source}
              subscriber={payerName(senderUserId)}
              memberThread={memberThread}
            />
          )}
        </header>
        {showMessage && <p className="item-prompt">{message}</p>}
        {turn.items.slice(0, replyAt).map((item) => (
          <ItemView key={item.key} item={item} />
        ))}
      </article>
      <article
        className={`turn turn-agent turn-${turn.status}`}
        aria-label="Reply from Claude"
      >
        <header className="turn-header">
          <span className="turn-sender">Claude</span>
          {model !== undefined && (
            <span className="turn-model muted small">{modelLabel(model)}</span>
          )}
          {senderUserId !== undefined && (
            <span className="turn-payer muted small">
              billed to {payerName(senderUserId)}
            </span>
          )}
          <span className={`turn-status status-${turn.status}`}>
            {statusLabel[turn.status]}
          </span>
          <TurnUsage turn={turn} billed={billed?.(turn.turnId)} />
        </header>
        {turn.items.slice(replyAt).map((item) => (
          <ItemView key={item.key} item={item} />
        ))}
        {turn.partial.map((block) => (
          <PartialView key={block.partId} block={block} />
        ))}
        {turn.status === "failed" && turn.reason && (
          <p className="turn-reason" role="alert">
            <ReasonText text={turn.reason} />
          </p>
        )}
        {turn.status === "cancelled" && (
          <p className="turn-reason cancelled">The turn was cancelled.</p>
        )}
      </article>
    </div>
  );
}

/**
 * A turn's failure reason. A URL of this site, such as the Projects page
 * after a failed nested Incus build (#437), is a link. Other URLs stay text.
 */
function ReasonText({ text }: { text: string }) {
  return text.split(/(https?:\/\/\S+)/).map((part, i) => {
    const url = i % 2 === 1 ? URL.parse(part) : null;
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: the parts never move.
      <Fragment key={i}>
        {url && url.origin === location.origin ? (
          <Link to={url.href}>{part}</Link>
        ) : (
          part
        )}
      </Fragment>
    );
  });
}

function TurnUsage({ turn, billed }: { turn: Turn; billed?: Usage }) {
  let input: number;
  let output: number;
  let title: string;
  if (billed) {
    input =
      billed.inputTokens +
      billed.cacheCreationInputTokens +
      billed.cacheReadInputTokens;
    output = billed.outputTokens;
    title = "Tokens billed to this turn's sender";
  } else if (turn.usage) {
    input =
      turn.usage.input +
      (turn.usage.cacheWrite ?? 0) +
      (turn.usage.cacheRead ?? 0);
    output = turn.usage.output;
    title = "Tokens Claude Code reported for this turn";
  } else {
    return null;
  }
  return (
    <span className="turn-usage" title={title}>
      {formatTokens(input)} in · {formatTokens(output)} out
    </span>
  );
}

function ItemView({ item }: { item: TimelineItem }) {
  switch (item.kind) {
    case "prompt":
      return <p className="item-prompt">{item.text}</p>;
    case "text":
      return <Markdown className="item-text" text={item.text} />;
    case "thinking":
      return (
        <details className="item-thinking">
          <summary>Thinking</summary>
          {item.text === "" ? (
            <p className="muted">The model did not share its thinking.</p>
          ) : (
            <p>{item.text}</p>
          )}
        </details>
      );
    case "tool": {
      // A tool call starts collapsed (#476). React sets `open` only when the
      // element mounts, so a call the user opens stays open when its result
      // or a later event arrives.
      const summary = toolSummary(item.input);
      return (
        <details className="item-tool">
          <summary>
            <span className="tool-name">{item.name}</span>
            <span className="tool-summary" title={summary || undefined}>
              {summary}
            </span>
            {item.result === null ? (
              <span className="tool-state">
                {item.elapsedSeconds === undefined
                  ? "running"
                  : `running ${item.elapsedSeconds}s`}
              </span>
            ) : item.result.isError ? (
              <span className="tool-state tool-error">error</span>
            ) : null}
          </summary>
          <pre className="tool-input">{json(item.input)}</pre>
          {item.result && <ToolResultView result={item.result} />}
        </details>
      );
    }
    case "error":
      return <p className="item-error">Claude Code stopped: {item.detail}</p>;
    case "status":
      return <p className="item-status muted small">{item.text}</p>;
    case "unknown":
      return (
        <details className="item-unknown">
          <summary>Unsupported {item.label}</summary>
          <pre>{json(item.value)}</pre>
        </details>
      );
  }
}

function ToolResultView({ result }: { result: ToolResult }) {
  const text =
    typeof result.output === "string"
      ? result.output
      : result.output.map(partText).join("\n");
  return (
    <pre className={result.isError ? "tool-result tool-error" : "tool-result"}>
      {text}
    </pre>
  );
}

function PartialView({ block }: { block: PartialBlock }) {
  if (block.kind === "text")
    return <Markdown className="item-text streaming" text={block.text} />;
  return <p className="item-thinking streaming">{block.text}</p>;
}

function partText(part: ResultPart): string {
  if (part.type === "text") return part.text;
  return `[image ${part.mimeType}]`;
}

/** A short hint for a tool call, such as the file path it writes. */
function toolSummary(input: Record<string, unknown>): string {
  for (const key of ["file_path", "path", "command", "pattern", "url"]) {
    const value = input[key];
    if (typeof value === "string") return value;
  }
  return "";
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? String(value);
}
