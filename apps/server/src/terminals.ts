import type {
  StreamChannel,
  TerminalServerFrame,
  TerminalWaitReason,
} from "@holographic-donkey/protocol";
import type { ServerWebSocket } from "bun";
import { z } from "zod";
import type { AuditLog } from "./audit.ts";
import { type Db, one } from "./db.ts";
import type { Subscriber, ThreadEvents } from "./events.ts";
import { HttpError } from "./http.ts";
import type { HostHub } from "./hub.ts";
import { currentHuskId, JOB_TIMEOUT_MS } from "./husks.ts";
import type { Logger } from "./log.ts";
import { usableThread } from "./thread-access.ts";
import type { Turns } from "./turns.ts";

// The thread terminal (#77, #86): a browser WebSocket to the shared tmux
// session of the thread's husk, over a `terminal` channel through the host
// hub. API.md has the frames, the limits, and the close codes. Terminal
// bytes are never logged or stored.

/** The most terminal sockets of one user on one thread. */
export const MAX_TERMINALS = 4;
/** The largest binary frame from the browser. */
export const MAX_INPUT_FRAME = 64 * 1024;
/**
 * Output: the host gets more credit only while the socket buffers less than
 * this. Input: more than this waiting for the host's credit closes the socket.
 */
export const MAX_BUFFERED = 1024 * 1024;
/** How long a waiting terminal waits before it tries the husk again. */
const RETRY_MS = 2000;
/** Input touches the husk at most this often. */
const TOUCH_INTERVAL_MS = 60_000;
/** WebSocket close reasons are at most 123 bytes. */
const MAX_REASON_BYTES = 123;

const SizeSchema = z.strictObject({
  cols: z.int().min(1).max(1000),
  rows: z.int().min(1).max(500),
});
type Size = z.infer<typeof SizeSchema>;
const ResizeSchema = SizeSchema.extend({ type: z.literal("resize") });

/** The size in the query, or undefined if it is missing or out of range. */
export function parseSize(url: URL): Size | undefined {
  const number = (name: string) => {
    const text = url.searchParams.get(name);
    return text !== null && /^[0-9]{1,4}$/.test(text) ? Number(text) : NaN;
  };
  const size = SizeSchema.safeParse({
    cols: number("cols"),
    rows: number("rows"),
  });
  return size.success ? size.data : undefined;
}

/** Why a terminal waits for the husk, as the `waiting` frame says it. */
type Waiting = TerminalWaitReason;

/** The JSON text of a frame to the browser. */
const frameText = (frame: TerminalServerFrame) => JSON.stringify(frame);

export type TerminalData = {
  kind: "terminal";
  threadId: string;
  userId: string;
  sessionId: string;
  /** True if the user is a member of the thread at the open (#718). */
  member: boolean;
  ip: string;
  size: Size;
  terminal?: Terminal;
};

export interface TerminalsDeps {
  db: Db;
  hub: HostHub;
  turns: Turns;
  events: ThreadEvents;
  audit: AuditLog;
  log: Logger;
  /** How long an open waits for the host's first answer. Default 10 minutes. */
  jobTimeoutMs?: number;
  now: () => Date;
}

/** Cuts a close reason to MAX_REASON_BYTES of UTF-8, at a character. */
function cutReason(reason: string): string {
  const encoder = new TextEncoder();
  const chars = Array.from(reason);
  while (encoder.encode(chars.join("")).length > MAX_REASON_BYTES) chars.pop();
  return chars.join("");
}

/** The terminal sockets of the web listener. */
export class Terminals {
  /** Open sockets, by thread and user. */
  private readonly sockets = new Map<string, Set<Terminal>>();

  constructor(private readonly deps: TerminalsDeps) {}

  /** Serves a socket that passed the upgrade checks. */
  opened(ws: ServerWebSocket<TerminalData>): void {
    const key = `${ws.data.threadId}/${ws.data.userId}`;
    const set = this.sockets.get(key) ?? new Set<Terminal>();
    if (set.size >= MAX_TERMINALS) {
      ws.close(
        4429,
        `You have ${MAX_TERMINALS} terminals open on this thread. Close one first.`,
      );
      // A refused socket is audited too, with no husk and no duration.
      const { threadId, userId, ip } = ws.data;
      const record = (action: "terminal.opened" | "terminal.closed") =>
        this.deps.audit.record({
          action,
          actorUserId: userId,
          ip,
          details:
            action === "terminal.opened"
              ? { threadId, huskId: null }
              : { threadId, huskId: null, code: 4429, durationMs: 0 },
        });
      void record("terminal.opened")
        .then(() => record("terminal.closed"))
        .catch((error) =>
          this.deps.log.error("terminal audit failed", { threadId, error }),
        );
      return;
    }
    this.sockets.set(key, set);
    const terminal = new Terminal(ws, this.deps, () => {
      set.delete(terminal);
      if (set.size === 0) this.sockets.delete(key);
    });
    set.add(terminal);
    ws.data.terminal = terminal;
    terminal.start();
  }
}

/** One browser terminal socket, and its channel once the husk runs. */
export class Terminal {
  private readonly startedAt: number;
  private closing = false;
  private channel?: StreamChannel;
  private hostId?: string;
  private huskId: string | null = null;
  private waiting?: Waiting;
  /** Input and a resize from before the channel opened. */
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private pendingSize?: Size;
  /** Output the socket took that the host has no credit for yet. */
  private owed = 0;
  private answered = false;
  private answerTimer?: ReturnType<typeof setTimeout>;
  private lastTouch = Number.NEGATIVE_INFINITY;
  private unsubscribe?: () => void;
  /** The `terminal.opened` audit entry, which goes before `terminal.closed`. */
  private recordedOpen: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly ws: ServerWebSocket<TerminalData>,
    private readonly deps: TerminalsDeps,
    private readonly forget: () => void,
  ) {
    this.startedAt = deps.now().getTime();
  }

  start(): void {
    const { threadId, userId, sessionId, member } = this.ws.data;
    const subscriber: Subscriber = {
      userId,
      sessionId,
      member,
      close: (code, reason) => this.close(code, reason),
    };
    this.unsubscribe = this.deps.events.subscribe(threadId, subscriber);
    this.recordedOpen = this.recordOpen().catch((error) =>
      this.deps.log.error("terminal audit failed", { threadId, error }),
    );
    void this.checkAgain(subscriber)
      // A refused check closed the socket, so `connect` does nothing.
      .then(() => this.connect())
      .catch((error) => {
        this.deps.log.error("terminal open failed", { threadId, error });
        this.close(1011, "The server could not open the terminal.");
      });
  }

  /**
   * Checks the write access again after the subscribe: a visibility change
   * or a member removal between the upgrade's check and the subscribe closed
   * no socket (#753). If it refuses, the socket closes with 4403.
   */
  private async checkAgain(subscriber: Subscriber): Promise<void> {
    const { threadId, userId } = this.ws.data;
    try {
      const { member } = await usableThread(
        this.deps.db,
        userId,
        threadId,
        "write",
      );
      subscriber.member = member;
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      // A thread deleted in the gap closes as `closeThread` does.
      if (error.code === "thread-deleted") {
        this.close(4404, "thread deleted");
      } else this.close(4403, "not a member");
    }
  }

  /** A text frame from the browser: only a resize. */
  text(message: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {}
    const resize = ResizeSchema.safeParse(parsed);
    if (!resize.success) {
      this.close(1008, "The terminal accepts only resize text frames.");
      return;
    }
    const size = { cols: resize.data.cols, rows: resize.data.rows };
    if (this.channel && this.hostId) {
      this.deps.hub.resizeTerminal(this.hostId, this.channel, size);
    } else {
      this.pendingSize = size;
    }
  }

  /** A binary frame from the browser: terminal input. */
  input(message: Uint8Array): void {
    if (this.closing) return;
    if (message.length > MAX_INPUT_FRAME) {
      this.close(1008, "A terminal frame is larger than 64 KiB.");
      return;
    }
    this.touch();
    const bytes = new Uint8Array(message);
    const channel = this.channel;
    if (!channel) {
      this.pending.push(bytes);
      this.pendingBytes += bytes.length;
      if (this.pendingBytes > MAX_BUFFERED) {
        this.close(1008, "Too much terminal input waits for the husk.");
      }
      return;
    }
    if (channel.closed) return;
    channel.write(bytes);
    if (channel.bufferedBytes > MAX_BUFFERED) {
      this.close(1008, "Too much terminal input waits for the husk.");
    }
  }

  /** The socket can take more: give the host the credit it waits for. */
  drain(): void {
    this.credit();
  }

  /** Closes the socket and the channel. */
  close(code: number, reason: string): void {
    if (this.closing) return;
    this.closing = true;
    clearTimeout(this.answerTimer);
    this.channel?.close();
    this.ws.close(code, cutReason(reason));
  }

  /** The socket closed, from either side. */
  closed(code: number): void {
    this.closing = true;
    clearTimeout(this.answerTimer);
    this.channel?.close();
    this.unsubscribe?.();
    this.forget();
    const { threadId, userId, ip } = this.ws.data;
    void this.recordedOpen
      .then(() =>
        this.deps.audit.record({
          action: "terminal.closed",
          actorUserId: userId,
          ip,
          details: {
            threadId,
            huskId: this.huskId,
            code,
            durationMs: this.deps.now().getTime() - this.startedAt,
          },
        }),
      )
      .catch((error) =>
        this.deps.log.error("terminal audit failed", { threadId, error }),
      );
  }

  /** Records `terminal.opened` with the thread's current husk, if any. */
  private async recordOpen(): Promise<void> {
    const { threadId, userId, ip } = this.ws.data;
    const husk = await one(this.deps.db, currentHuskId("$1"), [threadId]);
    await this.deps.audit.record({
      action: "terminal.opened",
      actorUserId: userId,
      ip,
      details: { threadId, huskId: (husk?.id as string | undefined) ?? null },
    });
  }

  /**
   * Waits until the thread's husk runs, then opens the channel. Wakes a
   * paused or stopped husk, and starts a husk for a thread with none.
   */
  private async connect(): Promise<void> {
    const { db, turns } = this.deps;
    const { threadId, userId } = this.ws.data;
    while (!this.closing) {
      const husk = await one(
        db,
        `SELECT state FROM husks WHERE id = (${currentHuskId("$1")})`,
        [threadId],
      );
      const state = husk?.state as string | undefined;
      if (state === "running" || state === "paused" || state === "stopped") {
        if (state !== "running") this.wait("wake");
        const awake = await turns.husks.whenAwake(threadId, (target) =>
          this.attach(target),
        );
        if (awake && "value" in awake) return;
        const outcome = awake?.wake;
        if (outcome === "timeout") {
          this.close(4409, "The husk's host did not answer the wake.");
          return;
        }
        if (typeof outcome === "object") {
          this.close(4409, `The husk did not wake: ${outcome.error}`);
          return;
        }
        if (outcome === "no-room") this.wait("room");
      } else {
        // No husk, or one that a spawn makes now.
        this.wait("start");
        const outcome = await turns.startHusk(threadId, userId);
        if (outcome === "running") continue;
        if (typeof outcome === "object") {
          this.close(4409, `The husk did not start: ${outcome.error}`);
          return;
        }
        this.wait(outcome);
      }
      await Bun.sleep(RETRY_MS);
    }
  }

  /**
   * Opens the channel to the running husk. It runs under the thread's lock,
   * so no pause, stop, or delete of the husk runs at the same time.
   */
  private attach(target: { huskId: string; hostId: string }): void {
    if (this.closing) return;
    const { hub } = this.deps;
    let channel: StreamChannel;
    try {
      channel = hub.openTerminal(
        target.hostId,
        target.huskId,
        this.ws.data.size,
      );
    } catch {
      this.close(4409, "The husk's host is not connected. Try again later.");
      return;
    }
    this.channel = channel;
    this.hostId = target.hostId;
    this.huskId = target.huskId;
    channel.onData = (data) => this.output(data);
    channel.onClose = (reason) =>
      this.close(4410, reason ?? "The terminal closed.");
    // A host agent that never answers would keep the socket open forever.
    this.answerTimer = setTimeout(() => {
      if (!this.answered) {
        this.close(4410, "The husk's host did not answer the terminal open.");
      }
    }, this.deps.jobTimeoutMs ?? JOB_TIMEOUT_MS);
    this.ws.send(frameText({ type: "ready" }));
    if (this.pendingSize)
      hub.resizeTerminal(target.hostId, channel, this.pendingSize);
    const pending = this.pending;
    this.pending = [];
    this.pendingBytes = 0;
    for (const bytes of pending) this.input(bytes);
  }

  /** Output from the husk. */
  private output(data: Uint8Array): void {
    this.answered = true;
    clearTimeout(this.answerTimer);
    // 0: dropped, as the socket closes. Credit only what the socket took.
    if (this.ws.send(data) === 0) return;
    this.owed += data.length;
    this.credit();
  }

  private credit(): void {
    if (
      this.owed > 0 &&
      this.channel &&
      this.ws.getBufferedAmount() < MAX_BUFFERED
    ) {
      this.channel.credit(this.owed);
      this.owed = 0;
    }
  }

  private wait(reason: Waiting): void {
    if (this.closing || this.waiting === reason) return;
    this.waiting = reason;
    this.ws.send(frameText({ type: "waiting", reason }));
  }

  /** Input counts as an interaction for the husk's idle timers. */
  private touch(): void {
    const now = this.deps.now().getTime();
    if (now - this.lastTouch < TOUCH_INTERVAL_MS) return;
    this.lastTouch = now;
    const { threadId } = this.ws.data;
    void this.deps.turns.husks
      .touch(threadId)
      .catch((error) =>
        this.deps.log.error("husk touch failed", { threadId, error }),
      );
  }
}
