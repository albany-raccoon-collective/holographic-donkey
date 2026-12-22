import type {
  HuskMcp,
  HuskMcpResult,
  JsonRpcResponse,
} from "@holographic-donkey/protocol";
import type { HuskCallRates } from "./agent-limits.ts";
import { type Db, one } from "./db.ts";
import type { Logger } from "./log.ts";
import type { RpcOutcome } from "./mcp.ts";
import { type McpCaller, toolError } from "./mcp-tools.ts";

// MCP calls from a husk (#370). The host agent sends each JSON-RPC message
// of `hd-mcp` in the husk as `husk.mcp`, with the husk's ID. The control
// plane runs it with the tools and the JSON-RPC handler of `/mcp`, as the
// sender of the husk's running turn, with scope `send` (#367 D2 D, #367 U2). The tools
// check the sender's rights, as for the web UI. A husk with no running turn,
// or whose running turn is not the call's `turnId` (#592, #371), gets
// `no-active-turn` for every message, also `initialize`. Each `tools/call`
// counts against the husk call rates (#371).

type Answer = HuskMcpResult["response"];

export class HuskMcpCalls {
  constructor(
    private readonly deps: {
      db: Db;
      log: Logger;
      /** Runs one JSON-RPC message for a caller: `call` of the `/mcp` endpoint. */
      call: (
        caller: McpCaller,
        message: HuskMcp["message"],
      ) => Promise<RpcOutcome>;
      /** The husk call rates (#371). */
      rates: HuskCallRates;
    },
  ) {}

  /**
   * Answers one `husk.mcp` from `hostId`. The husk must be on that host, and
   * its running turn must be `request.turnId`, when the call comes. So a
   * call of an ended turn, also one that the host agent sends again after a
   * reconnect, gets `no-active-turn`. A turn that ends during the call does
   * not stop it; the next call gets `no-active-turn`.
   */
  async answer(hostId: string, request: HuskMcp): Promise<Answer> {
    const turn = await one<{
      id: string;
      thread_id: string;
      sender_user_id: string;
    }>(
      this.deps.db,
      `SELECT t.id, t.thread_id, t.sender_user_id FROM turns t
       JOIN husks h ON h.id = t.husk_id
       WHERE t.husk_id = $1 AND h.host_id = $2 AND h.state <> 'deleted'
         AND t.status = 'running' AND t.id = $3`,
      [request.huskId, hostId, request.turnId],
    );
    if (!turn) {
      return {
        ok: false,
        error: {
          code: "no-active-turn",
          message: "No turn is running in this husk.",
        },
      };
    }
    const caller: McpCaller = {
      userId: turn.sender_user_id,
      scope: "send",
      husk: {
        huskId: request.huskId,
        threadId: turn.thread_id,
        turnId: turn.id,
      },
    };
    const message = request.message;
    if (message.method === "tools/call" && "id" in message) {
      const refused = this.deps.rates.take(request.huskId, caller.userId);
      if (refused) {
        return {
          ok: true,
          answer: {
            jsonrpc: "2.0",
            id: message.id,
            result: toolError(refused),
          },
        };
      }
    }
    const outcome = await this.deps.call(caller, message);
    if ("accepted" in outcome) return outcome;
    return { ok: true, answer: textOnly(outcome.answer) };
  }
}

/**
 * The answer with only the text blocks of a tool result (#367 U6): Claude Code
 * writes a result with an image to a file in the husk. The tools return
 * text only, so this changes nothing today.
 */
function textOnly(answer: JsonRpcResponse): JsonRpcResponse {
  if (!("result" in answer)) return answer;
  const content = answer.result.content;
  if (!Array.isArray(content)) return answer;
  return {
    ...answer,
    result: {
      ...answer.result,
      content: content.filter(
        (block) => (block as { type?: unknown })?.type === "text",
      ),
    },
  };
}
