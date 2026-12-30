import { createHash } from "node:crypto";
import {
  type HuskMcp,
  type HuskMcpResult,
  huskMcpServer,
  type IntegrationName,
  type JsonRpcResponse,
} from "@holographic-donkey/protocol";
import type { HuskCallRates } from "./agent-limits.ts";
import type { Db } from "./db.ts";
import { type GatewayCaller, integrationNotAvailable } from "./integrations.ts";
import type { Logger } from "./log.ts";
import type { RpcOutcome } from "./mcp.ts";
import { type McpCaller, toolError } from "./mcp-tools.ts";

// MCP calls from a husk (#370). The host agent sends each JSON-RPC message
// of `hd-mcp` in the husk as `husk.mcp`, with the husk's ID. The control
// plane runs it with the tools and the JSON-RPC handler of `/mcp`. It runs it
// as the sender of the turn that the call names, with scope `send` (#367 D2
// D, #367 U2, #617). The tools check the sender's rights, as for the web UI. Some
// husks have no running turn, or no running turn that is the call's
// `turnId` (#592, #371), or two running turns and a call whose `turnId` the
// host agent chose (#617). Such a husk gets `no-active-turn` for every message,
// also `initialize`. Each `tools/call` counts against the husk call rates
// (#371).
//
// After a reconnect, the host agent sends each unanswered `husk.mcp` again,
// unchanged, with the same `requestId` (#629). The server keeps the answer of
// each frame by host ID and `requestId`. A resend gets the first answer, or
// waits for the first run. It does not run or count again. The map is in
// memory, so a resend after a server restart can run a call again.

type Answer = HuskMcpResult["response"];

/**
 * How long the server keeps an answer after the call ends (#629). This is
 * longer than the 60 s that the host agent waits for an answer.
 */
export const KEEP_ANSWER_MS = 5 * 60_000;

/** The most answers that the server keeps for one host (#629). */
export const MAX_KEPT_PER_HOST = 10_000;

interface Kept {
  hostId: string;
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
      /**
       * Runs one JSON-RPC message for an integration (#495), as the sender of
       * the running turn: `Integrations.call`. Absent: every integration
       * gets "integration not available".
       */
      integration?: (
        caller: GatewayCaller,
        name: IntegrationName,
        message: HuskMcp["message"],
      ) => Promise<Answer>;
      /** The husk call rates (#371). */
      rates: HuskCallRates;
      /** Milliseconds, for the expiry of the kept answers. */
      now: () => number;
      /** The most kept answers for each host. The default is `MAX_KEPT_PER_HOST`. */
      maxKeptPerHost?: number;
    },
  ) {}

  /** The answer of each frame, by host ID and `requestId` (#629). */
  private readonly kept = new Map<string, Kept>();

  /** How many answers the server keeps now. */
  get keptCount(): number {
    return this.kept.size;
  }

  /**
   * Answers one `husk.mcp` from `hostId`. The key of a frame is its host ID
   * and `requestId`. A frame with the key of an earlier frame, and the same
   * content, gets the answer of the earlier frame. This is also true while
   * that call still runs. A host agent restart starts its request IDs again.
   * So a different frame with the same key runs on its own and takes the key.
   * A thrown run is kept too, so its resend gets `unavailable` again.
   *
   * At the limit of a host, the oldest ended entry of that host goes first.
   * If all the entries of the host still run, the call runs without a kept
   * answer.
   */
  answer(hostId: string, request: HuskMcp): Promise<Answer> {
    const now = this.deps.now();
    const key = JSON.stringify([hostId, request.requestId]);
    let count = 0;
    let oldest: string | undefined;
    let oldestEnd = Number.POSITIVE_INFINITY;
    for (const [k, kept] of this.kept) {
      if (kept.expiresAt <= now) {
        this.kept.delete(k);
      } else if (kept.hostId === hostId && k !== key) {
        count++;
        if (kept.expiresAt < oldestEnd) {
          oldest = k;
          oldestEnd = kept.expiresAt;
        }
      }
    }
    const frame = createHash("sha256")
      .update(JSON.stringify(request))
      .digest("hex");
    const kept = this.kept.get(key);
    if (kept?.frame === frame) return kept.answer;
    const answer = this.run(hostId, request);
    if (count >= (this.deps.maxKeptPerHost ?? MAX_KEPT_PER_HOST)) {
      if (oldest === undefined) {
        this.deps.log.warn("husk mcp answer not kept: all entries run", {
          hostId,
        });
        return answer;
      }
      this.kept.delete(oldest);
    }
    const entry: Kept = {
      hostId,
      frame,
      answer,
      expiresAt: Number.POSITIVE_INFINITY,
    };
    this.kept.set(key, entry);
    const ended = () => {
      entry.expiresAt = this.deps.now() + KEEP_ANSWER_MS;
    };
    answer.then(ended, ended);
    return answer;
  }

  /**
   * Runs one `husk.mcp` from `hostId`. When the call comes, the husk must be
   * on that host, and `request.turnId` must be a running turn of it. For
   * `turnIdFrom: "host"`, it must also be the husk's only running turn
   * (#616, #617). The check binds the call to the husk, not to a process in
   * it, so a turn can name another running turn of the same husk. So a call of
   * an ended turn gets `no-active-turn`. This is also true for a resend after
   * a reconnect whose first copy did not come. A turn that ends during the
   * call does not stop it. The next call gets `no-active-turn`.
   */
  private async run(hostId: string, request: HuskMcp): Promise<Answer> {
    // Every running turn of the husk, so that the fallback rule can count
    // them (#616): a turn that the host agent chose (`turnIdFrom: "host"`)
    // runs only while it is the husk's one running turn. The husk names its
    // turn only when turns can run at the same time in it.
    const running = await this.deps.db.query<{
      id: string;
      thread_id: string;
      sender_user_id: string;
    }>(
      `SELECT t.id, t.thread_id, t.sender_user_id FROM turns t
       JOIN husks h ON h.id = t.husk_id
       WHERE t.husk_id = $1 AND h.host_id = $2 AND h.state <> 'deleted'
         AND t.status = 'running'`,
      [request.huskId, hostId],
    );
    const turn = running.find((row) => row.id === request.turnId);
    if (!turn || (request.turnIdFrom === "host" && running.length > 1)) {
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
    const server = huskMcpServer(request);
    if (server !== "hd") {
      // An integration (#495): only the grant of this turn's sender.
      if (!this.deps.integration) return integrationNotAvailable(message);
      return this.deps.integration(
        {
          userId: turn.sender_user_id,
          threadId: turn.thread_id,
          turnId: turn.id,
          huskId: request.huskId,
        },
        server,
        message,
      );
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
