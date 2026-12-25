import {
  type TerminalServerFrame,
  type TerminalWaitReason,
  TerminalWaitReasonSchema,
} from "@holographic-donkey/protocol";
import { z } from "zod";

// The terminal WebSocket of a thread (#86, #77 decision 5):
// `GET /api/threads/:id/terminal?cols=&rows=`. Binary frames carry terminal
// bytes both ways. The browser sends text frames only to resize. Before the
// husk runs, the server sends text frames that say why the terminal waits.

/** What the Terminal tab shows above the terminal. */
export type TerminalStatus =
  | { kind: "connecting" }
  | { kind: "connected" }
  | { kind: "waiting"; text: string }
  | { kind: "closed"; text: string };

/** The least time between two resize frames. */
export const RESIZE_INTERVAL_MS = 100;
/** The largest binary frame the server accepts. A larger one closes with 1008. */
export const MAX_FRAME_BYTES = 64 * 1024;

/** Keeps a size in the limits of the server: cols 1-1000, rows 1-500. */
export function clampSize(
  cols: number,
  rows: number,
): { cols: number; rows: number } {
  const clamp = (n: number, max: number) =>
    Math.min(Math.max(Math.floor(n) || 1, 1), max);
  return { cols: clamp(cols, 1000), rows: clamp(rows, 500) };
}

export function terminalUrl(
  location: { protocol: string; host: string },
  threadId: string,
  cols: number,
  rows: number,
): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  const size = clampSize(cols, rows);
  return `${scheme}//${location.host}/api/threads/${encodeURIComponent(threadId)}/terminal?cols=${size.cols}&rows=${size.rows}`;
}

const waitTexts: Record<TerminalWaitReason, string> = {
  start: "Starting a husk now…",
  wake: "Waking the husk…",
  cap: "Waits: you already have your maximum number of running turns. The terminal connects when one of your turns ends.",
  room: "Waits: no host has room for a husk now. The terminal connects when room comes back.",
  template:
    "Waits: the project is being prepared. The terminal connects when it is ready. This can take some minutes.",
};

/** Why the terminal waits, in words. Null: a reason that this page does not know. */
export function waitText(reason: TerminalWaitReason | null): string {
  return reason === null ? "Waiting for the husk…" : waitTexts[reason];
}

const closeTexts: Record<number, string> = {
  1008: "The server closed the terminal because it did not accept a frame.",
  4401: "Your session ended. Log in again.",
  4403: "You are no longer a member of this thread, or its visibility no longer lets you use the terminal.",
  4404: "This thread was deleted.",
  4409: "The husk cannot start now.",
  4410: "The terminal closed.",
  4429: "You have the maximum number of terminals open on this thread. Close one, then reconnect.",
};

/**
 * Why the terminal closed. The reason in the close frame comes first, such
 * as "The husk paused." It is shown as text only.
 */
export function closeText(code: number, reason: string): string {
  if (reason.trim() !== "") return reason;
  return closeTexts[code] ?? "The terminal connection was lost.";
}

/**
 * A text frame from the server. A `waiting` frame with a reason that this page
 * does not know, such as one from a newer server, has the reason null.
 */
type ServerFrame = TerminalServerFrame | { type: "waiting"; reason: null };

// Loose: a newer server can add fields to a frame.
const ServerFrameSchema = z.discriminatedUnion("type", [
  z.looseObject({
    type: z.literal("waiting"),
    reason: z
      .string()
      .transform(
        (reason) => TerminalWaitReasonSchema.safeParse(reason).data ?? null,
      ),
  }),
  z.looseObject({ type: z.literal("ready") }),
]);

function parseServerFrame(data: string): ServerFrame | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    // A frame that is not JSON is skipped.
    return null;
  }
  const frame = ServerFrameSchema.safeParse(value);
  if (!frame.success) return null;
  return frame.data.type === "ready"
    ? { type: "ready" }
    : { type: "waiting", reason: frame.data.reason };
}

/**
 * One terminal socket. It never reconnects by itself: after a close, the
 * Terminal tab shows the reason and a Reconnect button.
 */
export class TerminalSocket {
  private socket: WebSocket;
  private encoder = new TextEncoder();
  private opened = false;
  private stopped = false;
  /** The size the server knows: from the URL, then from each resize frame. */
  private sentSize: { cols: number; rows: number };
  private wantedSize: { cols: number; rows: number };
  private lastResizeAt = Number.NEGATIVE_INFINITY;
  private resizeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    url: string,
    size: { cols: number; rows: number },
    handlers: {
      onData: (bytes: Uint8Array) => void;
      onStatus: (status: TerminalStatus) => void;
    },
  ) {
    this.sentSize = clampSize(size.cols, size.rows);
    this.wantedSize = this.sentSize;
    this.socket = new WebSocket(url);
    this.socket.binaryType = "arraybuffer";
    handlers.onStatus({ kind: "connecting" });
    // The status stays "connecting" until the server sends `waiting` or
    // `ready`. Terminal bytes come only after `ready`.
    this.socket.onopen = () => {
      this.opened = true;
      this.flushResize();
    };
    this.socket.onmessage = (event: MessageEvent) => {
      if (typeof event.data === "string") {
        const frame = parseServerFrame(event.data);
        if (frame?.type === "waiting") {
          handlers.onStatus({ kind: "waiting", text: waitText(frame.reason) });
        } else if (frame?.type === "ready") {
          handlers.onStatus({ kind: "connected" });
        }
        return;
      }
      handlers.onData(new Uint8Array(event.data as ArrayBuffer));
    };
    this.socket.onclose = (event: CloseEvent) => {
      clearTimeout(this.resizeTimer);
      if (this.stopped) return;
      this.stopped = true;
      handlers.onStatus({
        kind: "closed",
        text: closeText(event.code, event.reason ?? ""),
      });
    };
  }

  /** Sends what the user typed (xterm.js `onData`), as UTF-8. */
  send(data: string) {
    this.sendBytes(this.encoder.encode(data));
  }

  /**
   * Sends a binary string from xterm.js `onBinary`, such as an X10 mouse
   * report: each character is one byte, so 0x80-0xFF stay one byte.
   */
  sendBinary(data: string) {
    this.sendBytes(Uint8Array.from(data, (c) => c.charCodeAt(0) & 0xff));
  }

  /** Sends bytes in binary frames of MAX_FRAME_BYTES or less, in order. */
  private sendBytes(bytes: Uint8Array<ArrayBuffer>) {
    if (!this.opened || this.stopped) return;
    for (let at = 0; at < bytes.length; at += MAX_FRAME_BYTES) {
      this.socket.send(bytes.subarray(at, at + MAX_FRAME_BYTES));
    }
  }

  /**
   * Asks for a new size. The server gets at most one resize frame in each
   * RESIZE_INTERVAL_MS, with the latest size, and no frame for the size it
   * already has.
   */
  resize(cols: number, rows: number) {
    this.wantedSize = clampSize(cols, rows);
    this.flushResize();
  }

  private flushResize() {
    if (!this.opened || this.stopped || this.resizeTimer !== undefined) return;
    const wait = this.lastResizeAt + RESIZE_INTERVAL_MS - Date.now();
    if (wait > 0) {
      this.resizeTimer = setTimeout(() => {
        this.resizeTimer = undefined;
        this.flushResize();
      }, wait);
      return;
    }
    const { cols, rows } = this.wantedSize;
    if (cols === this.sentSize.cols && rows === this.sentSize.rows) return;
    this.socket.send(JSON.stringify({ type: "resize", cols, rows }));
    this.sentSize = { cols, rows };
    this.lastResizeAt = Date.now();
  }

  /** Closes the socket, for example when the tab or the page closes. */
  close() {
    this.stopped = true;
    clearTimeout(this.resizeTimer);
    this.socket.close();
  }
}
