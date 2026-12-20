import { createMcpHandler, Server } from "@modelcontextprotocol/server";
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
    close: () => handler.close(),
  };
}
