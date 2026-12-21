import {
  type JsonRpcCall,
  type JsonRpcResponse,
  JsonRpcResponseSchema,
} from "@holographic-donkey/protocol";
import {
  createMcpHandler,
  PROTOCOL_VERSION_META_KEY,
  Server,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import type { McpTokens } from "./auth/mcp-tokens.ts";
import { HttpError } from "./http.ts";
import type { Logger } from "./log.ts";
import {
  callTool,
  type McpCaller,
  type McpTool,
  toolAllowed,
} from "./mcp-tools.ts";

// The MCP endpoint at `/mcp` on the web listener (#511): Streamable HTTP with
// the official SDK, for the 2026-07-28 protocol and 2025-era clients. The SDK
// checks no Host, Origin, or auth header, so `serve` checks them first, in
// this order. It never reads the session cookie, so CSRF does not apply.

/** What one request carries from `serve` to its tools, through `authInfo`. */
interface RequestState {
  caller: McpCaller;
  /** The called tool's name, for the request log. */
  tool?: string;
}

const BEARER = /^Bearer +(\S+)$/i;

/** The params field that the `Mcp-Name` header repeats, by method (2026-07-28). */
const NAME_FIELD: Record<string, string> = {
  "tools/call": "name",
  "prompts/get": "name",
  "resources/read": "uri",
};

/** A header value: plain printable ASCII, else the Base64 sentinel form. */
const headerValue = (value: string) =>
  /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(value)
    ? value
    : `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`;

/**
 * The HTTP request that carries one JSON-RPC message of a husk call (#370)
 * to the SDK handler. The SDK reads the era from the body, and checks that
 * the 2026-07-28 headers repeat the body, so the headers come from the body.
 */
function rpcRequest(message: JsonRpcCall): Request {
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  });
  const meta = message.params?._meta as Record<string, unknown> | undefined;
  const version = meta?.[PROTOCOL_VERSION_META_KEY];
  if (typeof version === "string") {
    headers.set("mcp-protocol-version", version);
    headers.set("mcp-method", message.method);
    const field = NAME_FIELD[message.method];
    const name = field ? message.params?.[field] : undefined;
    if (typeof name === "string") headers.set("mcp-name", headerValue(name));
  }
  return new Request("http://husk.invalid/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(message),
  });
}

/**
 * The JSON-RPC answer with `id` in an SDK response: a JSON body, or the
 * `data:` lines of an SSE stream. Undefined if it has none.
 */
async function rpcAnswer(
  response: Response,
  id: string | number,
): Promise<JsonRpcResponse | undefined> {
  const text = await response.text();
  const bodies = (response.headers.get("content-type") ?? "").includes(
    "text/event-stream",
  )
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
    : [text];
  for (const body of bodies) {
    let value: unknown;
    try {
      value = JSON.parse(body);
    } catch {
      continue;
    }
    const parsed = JsonRpcResponseSchema.safeParse(value);
    if (parsed.success && parsed.data.id === id) return parsed.data;
    // A rejection before dispatch, such as a bad envelope, can have id null.
    const rejected = JsonRpcResponseSchema.safeParse({
      ...(value as object),
      id,
    });
    if (
      rejected.success &&
      "error" in rejected.data &&
      (value as { id?: unknown }).id == null
    ) {
      return rejected.data;
    }
  }
  return undefined;
}

/** What one husk call's JSON-RPC message gets: an answer, or `accepted` for a notification. */
export type RpcOutcome =
  | { ok: true; answer: JsonRpcResponse }
  | { ok: true; accepted: true };

export function createMcpEndpoint(deps: {
  webOrigin: string;
  mcpTokens: McpTokens;
  tools: McpTool[];
  log: Logger;
}) {
  const { webOrigin, mcpTokens, tools, log } = deps;
  const webHost = new URL(webOrigin).host;

  const handler = createMcpHandler(({ authInfo }) => {
    const state = authInfo?.extra?.state as RequestState;
    const server = new Server(
      { name: "holographic-donkey", version: pkg.version },
      { capabilities: { tools: {} } },
    );
    // Only the tools of the caller's scope (#511, Q3).
    server.setRequestHandler("tools/list", () => ({
      tools: tools
        .filter((tool) => toolAllowed(tool, state.caller.scope))
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: z.toJSONSchema(tool.input) as {
            type: "object";
            [key: string]: unknown;
          },
        })),
    }));
    server.setRequestHandler("tools/call", async (request) => {
      state.tool = request.params.name;
      return callTool(
        tools,
        state.caller,
        request.params.name,
        request.params.arguments,
        (error) =>
          log.error("mcp tool failed", { tool: request.params.name, error }),
      );
    });
    return server;
  });

  return {
    /** Serves one request. `tool` is the called tool's name, if any. */
    async serve(req: Request): Promise<{ response: Response; tool?: string }> {
      if (req.headers.get("host")?.toLowerCase() !== webHost) {
        return {
          response: new HttpError(
            "host-mismatch",
            "The request's Host is not the web UI.",
          ).toResponse(),
        };
      }
      if (
        req.headers.has("origin") &&
        req.headers.get("origin") !== webOrigin
      ) {
        return {
          response: new HttpError(
            "origin-mismatch",
            "The request's Origin is not the web UI.",
          ).toResponse(),
        };
      }
      const value = BEARER.exec(req.headers.get("authorization") ?? "")?.[1];
      const found = await mcpTokens.resolve(value);
      if (!found) {
        return {
          response: new HttpError(
            "unauthenticated",
            "Send a live MCP token in the Authorization header: Bearer <token>.",
            {},
            { "WWW-Authenticate": "Bearer" },
          ).toResponse(),
        };
      }
      const state: RequestState = {
        caller: {
          userId: found.user.id,
          scope: found.token.scope,
          tokenId: found.token.id,
        },
      };
      const response = await handler.fetch(req, {
        authInfo: {
          // The token ID, not the value, so that no SDK code holds the value.
          token: found.token.id,
          clientId: found.token.id,
          scopes: [found.token.scope],
          expiresAt: Math.floor(found.token.expiresAt.getTime() / 1000),
          extra: { state },
        },
      });
      return { response, tool: state.tool };
    },
    /**
     * Serves one JSON-RPC message of a husk call (#370) for `caller`, with
     * the same handler and tools as `/mcp`. The husk path has checked the
     * caller, so this checks no Host, Origin, or token. A request whose SDK
     * response holds no answer gets a JSON-RPC error with its `id`.
     */
    async call(caller: McpCaller, message: JsonRpcCall): Promise<RpcOutcome> {
      const state: RequestState = { caller };
      const label = caller.husk ? `husk:${caller.husk.huskId}` : "husk";
      const response = await handler.fetch(rpcRequest(message), {
        authInfo: {
          token: label,
          clientId: label,
          scopes: [caller.scope],
          extra: { state },
        },
      });
      if (!("id" in message)) {
        await response.body?.cancel();
        return { ok: true, accepted: true };
      }
      const answer = await rpcAnswer(response, message.id);
      if (answer) return { ok: true, answer };
      log.warn("husk mcp call got no answer", {
        status: response.status,
        method: message.method,
      });
      return {
        ok: true,
        answer: {
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code: -32603,
            message: `The MCP handler answered with status ${response.status} and no JSON-RPC answer.`,
          },
        },
      };
    },
    close: () => handler.close(),
  };
}
