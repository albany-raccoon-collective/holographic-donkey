import type { ServerWebSocket } from "bun";

// A fake of the thread terminal WebSocket (#86), for the dev server. It plays
// a small shell that echoes input, so a person can see each state of the
// Terminal tab: waiting for a husk, connected with colors, and closed by a
// pause (4410).

/** Why a terminal waits before it connects. */
export type TerminalWait = "start" | "wake" | "cap" | "room" | "template";

export type TerminalSize = { cols: number; rows: number };
type Socket = ServerWebSocket<{
  threadId: string;
  userId: string;
  terminal: TerminalSize | null;
}>;

const MAX_BINARY_FRAME = 64 * 1024;
/** How long the fake takes to start a new husk, and to wake a paused one. */
const START_MS = 4000;
const WAKE_MS = 1000;

const ESC = "\x1b[";
const color = (code: string, text: string) => `${ESC}${code}m${text}${ESC}0m`;
const enc = new TextEncoder();

/** Checks the `cols` and `rows` of an open, as the server does. */
export function parseTerminalSize(url: URL): TerminalSize | null {
  const cols = Number(url.searchParams.get("cols"));
  const rows = Number(url.searchParams.get("rows"));
  return validSize(cols, rows) ? { cols, rows } : null;
}

function validSize(cols: unknown, rows: unknown): boolean {
  return (
    Number.isInteger(cols) &&
    Number.isInteger(rows) &&
    (cols as number) >= 1 &&
    (cols as number) <= 1000 &&
    (rows as number) >= 1 &&
    (rows as number) <= 500
  );
}

export function createFakeTerminals(options: {
  /** Why a terminal on the thread waits now, null when the husk runs, or a reason to refuse it with 4409. */
  wait: (
    threadId: string,
    userId: string,
  ) => TerminalWait | null | { refuse: string };
  /** The fake started or woke the thread's husk. */
  started: (threadId: string) => void;
  /** The `pause` command paused the thread's husk. */
  paused: (threadId: string) => void;
}) {
  type Session = {
    line: string;
    ready: boolean;
    timer?: ReturnType<typeof setTimeout>;
  };
  const sessions = new Map<Socket, Session>();

  const write = (ws: Socket, text: string) =>
    ws.send(enc.encode(text.replaceAll("\n", "\r\n")));
  const prompt = (ws: Socket) =>
    write(
      ws,
      `${color("1;32", `husk@${ws.data.threadId}`)}:${color("1;34", "~/repo")}$ `,
    );

  function ready(ws: Socket, session: Session) {
    session.ready = true;
    ws.send(JSON.stringify({ type: "ready" }));
    const size = ws.data.terminal;
    write(
      ws,
      `${color("1;32", "Fake husk terminal")} on the dev server. Size: ${size?.cols}x${size?.rows}.\n` +
        `Commands: ${["colors", "seq N", "size", "pause"].map((c) => color("36", c)).join(", ")}. Other input is echoed.\n`,
    );
    prompt(ws);
  }

  /** Waits for the husk, as the server waits for a start, a wake, or room. */
  function poll(ws: Socket, session: Session, last: TerminalWait | null) {
    const wait = options.wait(ws.data.threadId, ws.data.userId);
    if (wait !== null && typeof wait === "object") {
      ws.close(4409, wait.refuse);
      return;
    }
    if (wait === null) return ready(ws, session);
    if (wait !== last)
      ws.send(JSON.stringify({ type: "waiting", reason: wait }));
    if (wait === "start" || wait === "wake") {
      session.timer = setTimeout(
        () => {
          options.started(ws.data.threadId);
          ready(ws, session);
        },
        wait === "start" ? START_MS : WAKE_MS,
      );
      return;
    }
    session.timer = setTimeout(() => poll(ws, session, wait), 1000);
  }

  function run(ws: Socket, line: string) {
    const [command, arg] = line.trim().split(/\s+/);
    if (command === "colors") {
      const blocks = (from: number) =>
        Array.from(
          { length: 8 },
          (_, i) => `${ESC}${from + i}m  ${ESC}0m`,
        ).join("");
      write(
        ws,
        `${blocks(40)}\n${blocks(100)}\n${color("31", "red")} ${color("32", "green")} ${color("33", "yellow")} ${color("34", "blue")} ${color("35", "magenta")} ${color("36", "cyan")} ${color("1", "bold")} ${color("4", "underline")}\n`,
      );
    } else if (command === "seq") {
      const count = Math.min(Math.max(Number(arg) || 0, 0), 100_000);
      write(
        ws,
        `${Array.from({ length: count }, (_, i) => i + 1).join("\n")}\n`,
      );
    } else if (command === "size") {
      write(ws, `${ws.data.terminal?.cols}x${ws.data.terminal?.rows}\n`);
    } else if (command === "pause") {
      options.paused(ws.data.threadId);
      ws.close(4410, "The husk paused.");
      return;
    } else if (command) {
      write(ws, `${line}\n`);
    }
    prompt(ws);
  }

  function input(ws: Socket, session: Session, text: string) {
    for (const char of text) {
      // Arrow keys and other escape sequences come in one frame each. They do
      // nothing in the fake shell.
      if (char === "\x1b") return;
      if (char === "\r") {
        write(ws, "\n");
        const line = session.line;
        session.line = "";
        run(ws, line);
        if (ws.readyState !== WebSocket.OPEN) return;
      } else if (char === "\x7f") {
        if (session.line === "") continue;
        session.line = session.line.slice(0, -1);
        write(ws, "\b \b");
      } else if (char === "\x03") {
        session.line = "";
        write(ws, "^C\n");
        prompt(ws);
      } else if (char >= " ") {
        session.line += char;
        write(ws, char);
      }
    }
  }

  return {
    open(ws: Socket) {
      const session: Session = { line: "", ready: false };
      sessions.set(ws, session);
      poll(ws, session, null);
    },
    message(ws: Socket, data: string | Buffer) {
      const session = sessions.get(ws);
      if (!session) return;
      if (typeof data !== "string") {
        if (data.byteLength > MAX_BINARY_FRAME) {
          ws.close(1008, "The frame is too large.");
        } else if (session.ready) {
          input(ws, session, new TextDecoder().decode(data));
        }
        return;
      }
      let frame: { type?: unknown; cols?: unknown; rows?: unknown } = {};
      try {
        frame = JSON.parse(data);
      } catch {}
      if (frame.type !== "resize" || !validSize(frame.cols, frame.rows)) {
        ws.close(1008, "Unknown text frame.");
        return;
      }
      ws.data.terminal = {
        cols: frame.cols as number,
        rows: frame.rows as number,
      };
    },
    close(ws: Socket) {
      clearTimeout(sessions.get(ws)?.timer);
      sessions.delete(ws);
    },
  };
}
