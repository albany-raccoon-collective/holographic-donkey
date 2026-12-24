import { type Hd, HdToolError } from "./hd.ts";
import { describeError, type Log } from "./log.ts";
import { channelEvent, type ReceivedMessage } from "./meta.ts";

/** The `waitSeconds` of each `peer_receive`: the longest that HD allows. */
export const WAIT_SECONDS = 25;
/**
 * The wait after a page that gave no new message, such as a page with only
 * messages that HD returned again, so that the loop never calls HD at once
 * again with no progress.
 */
export const IDLE_WAIT_MS = 1000;
/** The longest wait after an error. */
export const MAX_BACKOFF_MS = 60_000;

/** The wait after `failures` errors in a row: 1 s, 2 s, 4 s, …, at most 60 s. */
export const backoffMs = (failures: number) =>
  Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(failures, 16));

/**
 * The IDs of the messages that `hd-peer` gave to the session, by the loop
 * or by `hd_inbox`, so that a message that HD returns again (before its ack
 * arrives) goes to the session only once. It keeps the newest IDs only.
 */
export class Claims {
  private readonly ids = new Set<string>();
  constructor(private readonly max = 10_000) {}

  /** True the first time for an ID. */
  claim(id: string): boolean {
    if (this.ids.has(id)) return false;
    this.ids.add(id);
    if (this.ids.size > this.max) {
      const oldest = this.ids.values().next().value;
      if (oldest !== undefined) this.ids.delete(oldest);
    }
    return true;
  }

  release(id: string) {
    this.ids.delete(id);
  }
}

export interface ReceiverDeps {
  hd: Hd;
  claims: Claims;
  log: Log;
  /** Sends one `notifications/claude/channel`. */
  deliver(event: ReturnType<typeof channelEvent>): Promise<void>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

/** A wait that ends early when the signal aborts. */
export const abortableSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });

/**
 * Gives each new message to `give`, then acks the messages that it gave,
 * the messages that it gave before, and the messages with a wrong shape.
 * A message whose `give` fails is not acked, so HD returns it again.
 * Returns the number of new messages that it gave.
 */
export async function handle(
  deps: Pick<ReceiverDeps, "hd" | "claims" | "log">,
  messages: ReceivedMessage[],
  dropped: string[],
  give: (message: ReceivedMessage) => Promise<void>,
): Promise<number> {
  const done: string[] = [];
  let given = 0;
  let failure: unknown;
  for (const message of messages) {
    if (deps.claims.claim(message.id)) {
      try {
        await give(message);
        given++;
      } catch (error) {
        deps.claims.release(message.id);
        failure = error;
        break;
      }
    }
    done.push(message.id);
  }
  for (const id of dropped) {
    deps.log.warn("dropped a message with a wrong shape", { messageId: id });
    done.push(id);
  }
  if (done.length > 0) await deps.hd.ack(done);
  if (failure !== undefined) throw failure;
  return given;
}

/**
 * The loop: `peer_receive`, one channel notification for each message, and
 * one `peer_ack`. After a page with no new message it waits
 * `IDLE_WAIT_MS`. After an error it waits (`backoffMs`, or the
 * `retryAfterSeconds` of `rate-limited`) and tries again. It ends when the
 * signal aborts.
 */
export async function runReceiver(
  deps: ReceiverDeps,
  signal: AbortSignal,
): Promise<void> {
  let failures = 0;
  while (!signal.aborted) {
    try {
      const { messages, dropped } = await deps.hd.receive(WAIT_SECONDS);
      if (signal.aborted) return;
      const given = await handle(deps, messages, dropped, async (message) => {
        await deps.deliver(channelEvent(message));
        deps.log.info("delivered", { messageId: message.id });
      });
      failures = 0;
      if (given === 0) await deps.sleep(IDLE_WAIT_MS, signal);
    } catch (error) {
      if (signal.aborted) return;
      const wait =
        error instanceof HdToolError && error.code === "rate-limited"
          ? Math.min(
              MAX_BACKOFF_MS,
              (error.retryAfterSeconds ?? MAX_BACKOFF_MS / 1000) * 1000,
            )
          : backoffMs(failures);
      failures++;
      deps.log.warn("receive failed, trying again", {
        error: describeError(error),
        retryInMs: wait,
      });
      await deps.sleep(wait, signal);
    }
  }
}
