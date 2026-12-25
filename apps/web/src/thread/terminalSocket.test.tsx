import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { button, render, setupDom, step } from "../test-dom.tsx";
import {
  MAX_FRAME_BYTES,
  RESIZE_INTERVAL_MS,
  TerminalSocket,
  type TerminalStatus,
  terminalUrl,
} from "./terminalSocket.ts";

setupDom();

/** A browser WebSocket that the test drives, with the frames the page sent. */
class FakeTerminalSocket {
  static all: FakeTerminalSocket[] = [];
  binaryType = "blob";
  sent: (string | Uint8Array)[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  constructor(readonly url: string) {
    FakeTerminalSocket.all.push(this);
  }
  send(frame: string | Uint8Array) {
    this.sent.push(frame);
  }
  close() {
    this.closed = true;
  }
  resizes() {
    return this.sent
      .filter((frame) => typeof frame === "string")
      .map((frame) => JSON.parse(frame));
  }
  serverClose(code: number, reason = "") {
    this.closed = true;
    this.onclose?.({ code, reason });
  }
}

let realWebSocket: unknown;
beforeEach(() => {
  realWebSocket = globalThis.WebSocket;
  FakeTerminalSocket.all = [];
  Object.assign(globalThis, { WebSocket: FakeTerminalSocket });
});
afterEach(() => {
  Object.assign(globalThis, { WebSocket: realWebSocket });
});

function open(size = { cols: 80, rows: 24 }) {
  const statuses: TerminalStatus[] = [];
  const data: Uint8Array[] = [];
  const socket = new TerminalSocket("ws://test/terminal", size, {
    onData: (bytes) => data.push(bytes),
    onStatus: (status) => statuses.push(status),
  });
  const fake = FakeTerminalSocket.all.at(-1) as FakeTerminalSocket;
  return { socket, fake, statuses, data };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("terminalUrl", () => {
  test("has the fitted cols and rows, and the thread ID as one path part", () => {
    expect(
      terminalUrl({ protocol: "https:", host: "hd.local" }, "a/b c", 132, 41),
    ).toBe("wss://hd.local/api/threads/a%2Fb%20c/terminal?cols=132&rows=41");
    expect(
      terminalUrl({ protocol: "http:", host: "localhost:5173" }, "t-1", 80, 24),
    ).toBe("ws://localhost:5173/api/threads/t-1/terminal?cols=80&rows=24");
  });

  test("clamps cols to 1-1000 and rows to 1-500", () => {
    const at = { protocol: "http:", host: "h" };
    expect(terminalUrl(at, "t", 1500, 700)).toBe(
      "ws://h/api/threads/t/terminal?cols=1000&rows=500",
    );
    expect(terminalUrl(at, "t", 0, -3)).toBe(
      "ws://h/api/threads/t/terminal?cols=1&rows=1",
    );
  });
});

describe("TerminalSocket", () => {
  test("sends input as binary frames, and output goes to the terminal", () => {
    const { socket, fake, data } = open();
    expect(fake.binaryType).toBe("arraybuffer");
    fake.onopen?.();
    socket.send("ls\r");
    expect(fake.sent).toEqual([new TextEncoder().encode("ls\r")]);
    fake.onmessage?.({ data: new Uint8Array([104, 105]).buffer });
    expect(data).toEqual([new Uint8Array([104, 105])]);
  });

  test("a paste larger than 64 KiB goes in frames of 64 KiB or less, in order", () => {
    const { socket, fake } = open();
    fake.onopen?.();
    // 70,000 characters, with a 3-byte character so a frame edge can cut it.
    const paste = `${"abcdefghij".repeat(6999)}€${"x".repeat(9)}`;
    socket.send(paste);
    const frames = fake.sent as Uint8Array[];
    expect(frames.length).toBe(2);
    for (const frame of frames) {
      expect(frame.byteLength).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    }
    const joined = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
    let at = 0;
    for (const frame of frames) {
      joined.set(frame, at);
      at += frame.length;
    }
    expect(joined).toEqual(new TextEncoder().encode(paste));
  });

  test("onBinary data goes as one byte for each character", () => {
    const { socket, fake } = open();
    fake.onopen?.();
    // An X10 mouse report for column 200: the bytes 0x80-0xFF stay one byte.
    socket.sendBinary("\x1b[M \xe8\x8a");
    expect(fake.sent).toEqual([
      new Uint8Array([0x1b, 0x5b, 0x4d, 0x20, 0xe8, 0x8a]),
    ]);
  });

  test("the status stays connecting after the socket opens, until ready", () => {
    const { fake, statuses } = open();
    fake.onopen?.();
    expect(statuses).toEqual([{ kind: "connecting" }]);
    fake.onmessage?.({ data: '{"type":"ready"}' });
    expect(statuses).toEqual([{ kind: "connecting" }, { kind: "connected" }]);
  });

  test("a resize sends one frame per change, at most one in each 100 ms", async () => {
    const { socket, fake } = open({ cols: 80, rows: 24 });
    // Before the socket opens, nothing is sent. The URL has the size.
    socket.resize(80, 24);
    expect(fake.sent).toEqual([]);
    fake.onopen?.();
    expect(fake.resizes()).toEqual([]);

    socket.resize(100, 30);
    expect(fake.resizes()).toEqual([{ type: "resize", cols: 100, rows: 30 }]);
    // The same size again is not a change.
    socket.resize(100, 30);
    // Three changes in the same 100 ms send one frame, with the last size.
    socket.resize(101, 30);
    socket.resize(102, 31);
    socket.resize(103, 32);
    expect(fake.resizes()).toHaveLength(1);
    await sleep(RESIZE_INTERVAL_MS + 30);
    expect(fake.resizes()).toEqual([
      { type: "resize", cols: 100, rows: 30 },
      { type: "resize", cols: 103, rows: 32 },
    ]);
    // A change back to a size sent before is still a change.
    await sleep(RESIZE_INTERVAL_MS);
    socket.resize(100, 30);
    expect(fake.resizes()).toHaveLength(3);
    // A size out of the limits is clamped.
    await sleep(RESIZE_INTERVAL_MS);
    socket.resize(1200, 600);
    expect(fake.resizes().at(-1)).toEqual({
      type: "resize",
      cols: 1000,
      rows: 500,
    });
  });

  test("a resize that waits is not sent after the socket closed", async () => {
    const { socket, fake } = open();
    fake.onopen?.();
    socket.resize(90, 24);
    socket.resize(91, 24);
    socket.close();
    await sleep(RESIZE_INTERVAL_MS + 30);
    expect(fake.resizes()).toEqual([{ type: "resize", cols: 90, rows: 24 }]);
    expect(fake.closed).toBe(true);
  });

  test("waiting frames show why the terminal waits, until it is ready", () => {
    const { fake, statuses } = open();
    fake.onopen?.();
    fake.onmessage?.({ data: '{"type":"waiting","reason":"start"}' });
    fake.onmessage?.({ data: '{"type":"waiting","reason":"template"}' });
    fake.onmessage?.({ data: "not json" });
    fake.onmessage?.({ data: '{"type":"waiting","reason":"something-new"}' });
    fake.onmessage?.({ data: '{"type":"ready"}' });
    expect(statuses).toEqual([
      { kind: "connecting" },
      { kind: "waiting", text: "Starting a husk now…" },
      {
        kind: "waiting",
        text: "Waits: the project is being prepared. The terminal connects when it is ready. This can take some minutes.",
      },
      { kind: "waiting", text: "Waiting for the husk…" },
      { kind: "connected" },
    ]);
  });

  test("frames with fields that a newer server adds still count (#38)", () => {
    const { fake, statuses } = open();
    fake.onopen?.();
    fake.onmessage?.({ data: '{"type":"waiting","reason":"wake","x":1}' });
    fake.onmessage?.({ data: '{"type":"ready","x":1}' });
    expect(statuses).toEqual([
      { kind: "connecting" },
      { kind: "waiting", text: "Waking the husk…" },
      { kind: "connected" },
    ]);
  });

  test("it does not reconnect by itself", async () => {
    const { fake } = open();
    fake.onopen?.();
    fake.serverClose(1006);
    await sleep(50);
    expect(FakeTerminalSocket.all).toHaveLength(1);
  });
});

describe("close codes", () => {
  const cases: [number, string, string][] = [
    [4410, "The husk paused.", "The husk paused."],
    [4410, "", "The terminal closed."],
    [
      4409,
      "Send a message to start the husk.",
      "Send a message to start the husk.",
    ],
    [4409, "", "The husk cannot start now."],
    [4401, "", "Your session ended. Log in again."],
    [
      4403,
      "",
      "You are no longer a member of this thread, or its visibility no longer lets you use the terminal.",
    ],
    [4404, "", "This thread was deleted."],
    [
      4429,
      "",
      "You have the maximum number of terminals open on this thread. Close one, then reconnect.",
    ],
    [
      1008,
      "",
      "The server closed the terminal because it did not accept a frame.",
    ],
    [1006, "", "The terminal connection was lost."],
  ];
  for (const [code, reason, text] of cases) {
    test(`${code} ${reason ? `with "${reason}"` : "with no reason"} shows its text and Reconnect`, async () => {
      // Import here: xterm.js needs the DOM that setupDom makes.
      const { StatusBar } = await import("./TerminalTab.tsx");
      const { fake, statuses } = open();
      fake.onopen?.();
      fake.serverClose(code, reason);
      const status = statuses.at(-1) as TerminalStatus;
      expect(status).toEqual({ kind: "closed", text });
      let reconnects = 0;
      const page = await render(
        <StatusBar status={status} onReconnect={() => reconnects++} />,
      );
      expect(page.querySelector("[role=alert]")?.textContent).toBe(
        `${text}Reconnect`,
      );
      await step(() => button(page, "Reconnect").click());
      expect(reconnects).toBe(1);
    });
  }

  test("a hostile reason shows as text", async () => {
    const { StatusBar } = await import("./TerminalTab.tsx");
    const reason = "<img src=x onerror=alert(1)>";
    const { fake, statuses } = open();
    fake.serverClose(4410, reason);
    const page = await render(
      <StatusBar
        status={statuses.at(-1) as TerminalStatus}
        onReconnect={() => {}}
      />,
    );
    expect(page.querySelector("img")).toBeNull();
    expect(page.textContent).toContain(reason);
  });
});

describe("TerminalTab", () => {
  test("without WebGL 2 it shows a message and opens no socket", async () => {
    const { TerminalTab, NO_WEBGL_TEXT } = await import("./TerminalTab.tsx");
    const page = await render(<TerminalTab threadId="thread-1" />);
    expect(page.textContent).toBe(NO_WEBGL_TEXT);
    expect(page.querySelector(".xterm")).toBeNull();
    expect(FakeTerminalSocket.all).toHaveLength(0);
  });
});
