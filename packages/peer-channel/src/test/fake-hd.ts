import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import type { ReceivedMessage } from "../meta.ts";

/** A dummy peer token for tests. It is not real. */
export const TEST_TOKEN = `hd_peer_${"t".repeat(43)}`;

/** One tool call that the fake HD got. */
export interface FakeCall {
  name: string;
  args: Record<string, unknown>;
}

/**
 * A fake HD `/mcp` with the four peer tools. `peer_receive` returns the
 * messages of `queue` that are not acked, and waits for one when there are
 * none, as HD does. `fail` makes the next calls of a tool fail.
 */
export function startFakeHd() {
  const queue: ReceivedMessage[] = [];
  const acked = new Set<string>();
  const calls: FakeCall[] = [];
  const failNext = new Map<string, { count: number; status?: number }>();
  let wake: (() => void) | undefined;
  /** When true, a `peer_receive` that waits never returns, as for a session without channels. */
  let hold = false;
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  const result = (value: Record<string, unknown>, isError?: true) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value,
    ...(isError && { isError }),
  });

  const waiting = () => queue.filter((m) => !acked.has(m.id));

  const handler = createMcpHandler(() => {
    const server = new Server(
      { name: "fake-hd", version: "1" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler("tools/list", () => ({
      tools: ["peer_receive", "peer_ack", "peer_reply", "peer_send"].map(
        (name) => ({ name, inputSchema: { type: "object" as const } }),
      ),
    }));
    server.setRequestHandler("tools/call", async (request) => {
      const name = request.params.name;
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      calls.push({ name, args });
      if (name === "peer_receive") {
        const wait = Number(args.waitSeconds ?? 25);
        if (hold && wait > 0) {
          await held;
          return result({ messages: [], more: false });
        }
        if (waiting().length === 0 && wait > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, wait * 1000);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        }
        const messages = waiting();
        return result({ messages: messages.slice(0, 20), more: false });
      }
      if (name === "peer_ack") {
        const ids = (args.messageIds as string[]).filter(
          (id) => queue.some((m) => m.id === id) && !acked.has(id),
        );
        for (const id of ids) acked.add(id);
        return result({ acked: ids });
      }
      if (name === "peer_reply" || name === "peer_send") {
        return result({
          message: { id: args.messageId, state: "acked" },
          turnId: "turn-from-peer",
        });
      }
      return result(
        { error: { code: "forbidden", message: "Not a peer tool." } },
        true,
      );
    });
    return server;
  });

  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${TEST_TOKEN}`) {
        return Response.json(
          { error: { code: "unauthenticated", message: "No token." } },
          { status: 401 },
        );
      }
      // As HD: each request is one POST (`apps/server/API.md`).
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const body = (await req.clone().json()) as {
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      const tool = body.method === "tools/call" ? body.params?.name : undefined;
      const fail = tool ? failNext.get(tool) : undefined;
      if (fail && fail.count > 0) {
        fail.count--;
        calls.push({
          name: `${tool}:failed`,
          args: body.params?.arguments ?? {},
        });
        return new Response("down", { status: fail.status ?? 503 });
      }
      return handler.fetch(req);
    },
  });

  return {
    url: `http://127.0.0.1:${http.port}`,
    calls,
    acked,
    /** Queues a message and wakes a waiting `peer_receive`. */
    push(message: ReceivedMessage) {
      queue.push(message);
      wake?.();
    },
    /** Makes the next `count` calls of `tool` get an HTTP error. */
    fail(tool: string, count: number, status?: number) {
      failNext.set(tool, { count, ...(status !== undefined && { status }) });
    },
    /** Holds each `peer_receive` that waits, from now on. */
    holdLongPolls() {
      hold = true;
    },
    stop() {
      release();
      wake?.();
      http.stop(true);
    },
  };
}

/** A message as HD's `peer_receive` returns it. */
export function testMessage(
  id: string,
  over: Partial<ReceivedMessage["meta"]> = {},
  text = "Run the husk smoke test and report.",
): ReceivedMessage {
  return {
    id,
    text,
    createdAt: "2026-12-24T00:00:00.000Z",
    expiresAt: "2026-12-25T00:00:00.000Z",
    meta: {
      threadId: "thread-1",
      threadTitle: "husk smoke test",
      turnId: "turn-1",
      senderUserId: "user-1",
      senderUsername: "cece",
      projectId: "project-1",
      repo: "holographic-donkey",
      hopCount: 2,
      inReplyTo: "message-0",
      ...over,
    },
  };
}
