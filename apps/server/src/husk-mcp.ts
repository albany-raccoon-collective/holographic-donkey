import { createHash } from "node:crypto";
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
//
// After a reconnect, the host agent sends each unanswered `husk.mcp` again,
// unchanged, with the same `requestId` (#629). The server keeps the answer of
// each frame by host ID and `requestId`, so a resend gets the first answer,
// or waits for the first run, and does not run or count again. The map is in
// memory: a resend after a server restart can run a call again.

type Answer = HuskMcpResult["response"];

/**
 * How long the server keeps an answer after the call ends (#629): longer than
 * the 60 s that the host agent waits for an answer.
 */
export const KEEP_ANSWER_MS = 5 * 60_000;

interface Kept {
  /** The SHA-256 of the frame: a resend is the same frame. */
  frame: string;
  answer: Promise<Answer>;
  /** When the entry goes; never while the call runs. */
  expiresAt: number;
}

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
      /** Milliseconds, for the expiry of the kept answers. */
      now: () => number;
    },
  ) {}

  /** The answer of each frame, by host ID and `requestId` (#629). */
  private readonly kept = new Map<string, Kept>();

  /** How many answers the server keeps now. */
  get keptCount(): number {
    return this.kept.size;
  }

  /**
   * Answers one `husk.mcp` from `hostId`. A frame that has the key of an
   * earlier frame (host ID and `requestId`) and is the same frame gets the
   * answer of the earlier frame, also while that call still runs. A
   * different frame with the same key, such as after a host agent restart
   * that starts its request IDs again, runs on its own and takes the key.
   */
  answer(hostId: string, request: HuskMcp): Promise<Answer> {
    const now = this.deps.now();
    for (const [key, kept] of this.kept) {
      if (kept.expiresAt <= now) this.kept.delete(key);
    }
    const key = JSON.stringify([hostId, request.requestId]);
    const frame = createHash("sha256")
      .update(JSON.stringify(request))
      .digest("hex");
    const kept = this.kept.get(key);
    if (kept?.frame === frame) return kept.answer;
    const entry: Kept = {
      frame,
      answer: this.run(hostId, request),
      expiresAt: Number.POSITIVE_INFINITY,
    };
    this.kept.set(key, entry);
    const ended = () => {
      entry.expiresAt = this.deps.now() + KEEP_ANSWER_MS;
    };
    entry.answer.then(ended, ended);
    return entry.answer;
  }

  /**
   * Runs one `husk.mcp` from `hostId`. The husk must be on that host, and
   * its running turn must be `request.turnId`, when the call comes. So a
   * call of an ended turn, also one that the host agent sends again after a
   * reconnect and that did not come before, gets `no-active-turn`. A turn
   * that ends during the call does not stop it; the next call gets
   * `no-active-turn`.
   */
  private async run(hostId: string, request: HuskMcp): Promise<Answer> {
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
