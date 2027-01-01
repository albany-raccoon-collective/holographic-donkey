import type {
  GatewayConnect,
  GatewayHandlers,
  GatewayTimers,
} from "../discord-gateway.ts";
import { BOT_ID, GUILD_ID } from "./fake-discord.ts";

// A fake Discord gateway socket and fake timers (#1047, #1048), so that no
// test reaches the real Discord or sleeps.

export const RESUME_URL = "wss://resume.gateway.test";

export interface FakeSocket {
  url: string;
  sent: { op: number; d: unknown }[];
  closedWith?: number;
  handlers: GatewayHandlers;
}

/** The Discord gateway, as a list of fake sockets that the test drives. */
export class FakeGateway {
  readonly sockets: FakeSocket[] = [];
  private seq = 0;
  readonly connect: GatewayConnect = (url, handlers) => {
    const socket: FakeSocket = { url, sent: [], handlers };
    this.sockets.push(socket);
    return {
      send: (data) => socket.sent.push(JSON.parse(data)),
      close: (code) => {
        socket.closedWith = code;
      },
    };
  };
  get last(): FakeSocket {
    const socket = this.sockets.at(-1);
    if (!socket) throw new Error("no socket");
    return socket;
  }
  frame(frame: Record<string, unknown>) {
    this.last.handlers.message(JSON.stringify(frame));
  }
  hello() {
    this.frame({ op: 10, d: { heartbeat_interval: 41_250 } });
  }
  dispatch(t: string, d: unknown) {
    this.seq++;
    this.frame({ op: 0, s: this.seq, t, d });
  }
  ready() {
    this.dispatch("READY", {
      v: 10,
      session_id: "session-1",
      resume_gateway_url: RESUME_URL,
      user: { id: BOT_ID, username: "hd-test-bot", bot: true },
      guilds: [{ id: GUILD_ID, unavailable: true }],
      application: { id: BOT_ID, flags: 0 },
    });
  }
}

/** Timers that fire only when the test says so. */
export class FakeTimers implements GatewayTimers {
  private next = 0;
  readonly pending = new Map<number, { run: () => void; ms: number }>();
  set(run: () => void, ms: number) {
    const id = ++this.next;
    this.pending.set(id, { run, ms });
    return id;
  }
  clear(handle: unknown) {
    this.pending.delete(handle as number);
  }
  /** Fires each pending timer once, in the order they were set. */
  fireAll() {
    const due = [...this.pending.entries()];
    this.pending.clear();
    for (const [, timer] of due) timer.run();
  }
}
