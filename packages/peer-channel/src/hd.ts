import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import pkg from "../package.json" with { type: "json" };
import type { Config } from "./config.ts";
import { type ReceivedMessage, ReceivedMessageSchema } from "./meta.ts";

/** A tool error from HD: the error shape of the web API (`apps/server/API.md`). */
export class HdToolError extends Error {
  override name = "HdToolError";
  constructor(
    readonly code: string,
    message: string,
    /** For `rate-limited`. */
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

/** The result of `peer_receive`. `dropped` holds IDs whose message has a wrong shape. */
export interface Received {
  messages: ReceivedMessage[];
  dropped: string[];
  more: boolean;
}

/** The peer tools of HD, as `hd-peer` uses them. */
export interface Hd {
  receive(waitSeconds: number): Promise<Received>;
  ack(messageIds: string[]): Promise<string[]>;
  reply(args: {
    inReplyTo: string;
    text: string;
    messageId: string;
  }): Promise<Record<string, unknown>>;
  send(args: {
    threadId: string;
    text: string;
    messageId: string;
  }): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

/** Over the idle limit of a `/mcp` request (60 s) and the longest wait (25 s). */
const REQUEST_TIMEOUT_MS = 70_000;

/**
 * A client of HD's `/mcp` with the peer token. It connects at the first
 * call, and again at the next call after an error, so that one broken
 * connection does not stop `hd-peer`.
 */
export function connectHd(config: Config): Hd {
  let client: Promise<Client> | undefined;

  const fetchWithCa: typeof fetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit) =>
      fetch(input, {
        ...init,
        ...(config.ca !== undefined && { tls: { ca: config.ca } }),
      }),
    { preconnect: fetch.preconnect },
  );

  const connect = async () => {
    const transport = new StreamableHTTPClientTransport(
      new URL("/mcp", config.url),
      {
        requestInit: { headers: { authorization: `Bearer ${config.token}` } },
        fetch: fetchWithCa,
      },
    );
    const c = new Client({ name: "hd-peer", version: pkg.version });
    await c.connect(transport);
    return c;
  };

  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    client ??= connect();
    let result: Awaited<ReturnType<Client["callTool"]>>;
    try {
      const c = await client;
      result = await c.callTool(
        { name, arguments: args },
        { timeout: REQUEST_TIMEOUT_MS },
      );
    } catch (error) {
      // Connect again at the next call.
      const old = client;
      client = undefined;
      old?.then((c) => c.close()).catch(() => {});
      throw error;
    }
    const value = (result.structuredContent ?? {}) as Record<string, unknown>;
    if (result.isError) {
      const e = (value.error ?? {}) as Record<string, unknown>;
      throw new HdToolError(
        typeof e.code === "string" ? e.code : "internal",
        typeof e.message === "string" ? e.message : `${name} failed`,
        typeof e.retryAfterSeconds === "number"
          ? e.retryAfterSeconds
          : undefined,
      );
    }
    return value;
  };

  return {
    async receive(waitSeconds) {
      const value = await call("peer_receive", { waitSeconds });
      const messages: ReceivedMessage[] = [];
      const dropped: string[] = [];
      for (const item of Array.isArray(value.messages) ? value.messages : []) {
        const parsed = ReceivedMessageSchema.safeParse(item);
        if (parsed.success) messages.push(parsed.data);
        else if (typeof item?.id === "string") dropped.push(item.id);
      }
      return { messages, dropped, more: value.more === true };
    },
    async ack(messageIds) {
      const value = await call("peer_ack", { messageIds });
      return Array.isArray(value.acked) ? (value.acked as string[]) : [];
    },
    reply: (args) => call("peer_reply", args),
    send: (args) => call("peer_send", args),
    async close() {
      const old = client;
      client = undefined;
      await old?.then((c) => c.close()).catch(() => {});
    },
  };
}
