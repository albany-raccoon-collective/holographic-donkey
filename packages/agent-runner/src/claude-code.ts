import { join } from "node:path";
import {
  type ClaudeCodeEvent,
  ClaudeCodeEventSchema,
  fromClaudeCode,
  HARNESS_CAPABILITIES,
  type IntegrationName,
  type TranscriptEvent,
  type TurnOutcome,
  type TurnStart,
} from "@holographic-donkey/protocol";
import {
  claudeCodeProjectDir,
  claudeCodeSeedFile,
} from "./claude-code-seed.ts";
import type { Harness, HarnessPlan } from "./harness.ts";

/** The Claude Code version that the husk installs (`husk/build-base.sh`). */
export const CLAUDE_CODE_VERSION = "2.1.337";

/** Claude Code's flags for one turn, without `--settings`, `--model`, `--effort`, and `--resume`. */
export const CLAUDE_FLAGS = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  // With -p, Claude Code ignores the showThinkingSummaries setting, so new
  // models send thinking blocks with no text. This hidden flag of Claude Code
  // 2.1.337 asks for summaries (#562). `bun run test:claude` checks it.
  "--thinking-display",
  "summarized",
] as const;

/**
 * The flags of a turn with no tools (`HarnessTurnContext.noTools`, #1091).
 * With them, Claude Code 2.1.337 starts no MCP server, also not the repo's
 * `.mcp.json` servers, reports no tools in its `init` event, and sends no
 * `tools` to the model. `--tools=` is the empty list: `--tools` takes more
 * than one value, so the `=` form keeps the next argument out of it.
 */
export const NO_TOOLS_FLAGS = [
  "--tools=",
  "--strict-mcp-config",
  `--mcp-config=${JSON.stringify({ mcpServers: {} })}`,
] as const;

/** The `hd-mcp` command (husk/hd-mcp.mjs), which the host agent installs at spawn. */
const HD_MCP_COMMAND = "/usr/local/bin/hd-mcp";

/**
 * The `--mcp-config` of a turn without `integrations` (#369): one stdio
 * server, `hd`, that runs `hd-mcp`. The runner does not pass
 * `--strict-mcp-config`, so the repo's `.mcp.json` still loads.
 */
export const MCP_CONFIG = {
  mcpServers: {
    hd: { type: "stdio", command: HD_MCP_COMMAND, args: [] },
  },
} as const;

/**
 * The `--mcp-config` of one turn (#494): the `hd` server first, unchanged,
 * then one stdio server `hd-mcp --server <name>` for each integration of the
 * turn, in the order of `turn.start`. It holds no credential: the control
 * plane uses the sender's grant for each call. A turn with no integrations
 * gets `MCP_CONFIG` itself.
 */
export function mcpConfig(
  integrations: readonly IntegrationName[] | undefined,
): McpConfig {
  if (!integrations || integrations.length === 0) return MCP_CONFIG;
  const servers: McpConfig["mcpServers"] = { ...MCP_CONFIG.mcpServers };
  for (const name of integrations) {
    servers[name] = {
      type: "stdio",
      command: HD_MCP_COMMAND,
      args: ["--server", name],
    };
  }
  return { mcpServers: servers };
}

type McpConfig = {
  mcpServers: Record<
    string,
    { type: "stdio"; command: string; args: readonly string[] }
  >;
};

// Environment variables that the harness removes, because the turn sets them
// with a flag. `CLAUDE_CODE_EFFORT_LEVEL` wins over `--effort` in Claude Code.
const TURN_FLAG_ENV = ["CLAUDE_CODE_EFFORT_LEVEL"];

const CANNOT_START_REASON = "The agent runner could not start Claude Code.";

export interface ClaudeCodeHarnessOptions {
  /** The Claude Code executable. */
  claudePath: string;
  /** Claude Code's working directory, such as `/workspace/repo`. */
  cwd: string;
  /** The model proxy URL, passed as `ANTHROPIC_BASE_URL`. */
  anthropicBaseUrl: string;
  /** The `apiKeyHelper` command Claude Code runs to get the turn token. */
  apiKeyHelper: string;
  /** More Claude Code flags, such as `--permission-mode`. A turn's `model` and `effort` come after them. */
  extraArgs?: string[];
}

/** The state of one Claude Code turn. */
export interface ClaudeCodeTurnState {
  log: (message: string) => void;
  /** The `result` event's outcome, once Claude Code printed it. */
  result?: TurnOutcome;
}

/** The `claude-code` harness: Claude Code headless with stream-json in and out. */
export function claudeCodeHarness(
  options: ClaudeCodeHarnessOptions,
): Harness<ClaudeCodeTurnState> {
  const turnPlan = (start: TurnStart, args: string[]): HarnessPlan => ({
    command: options.claudePath,
    args,
    env: {
      ANTHROPIC_BASE_URL: options.anthropicBaseUrl,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
    unsetEnv: TURN_FLAG_ENV,
    stdin: `${JSON.stringify({ type: "user", message: { role: "user", content: start.text } })}\n`,
    files: [],
  });
  return {
    id: "claude-code",
    version: CLAUDE_CODE_VERSION,
    name: "Claude Code",
    capabilities: HARNESS_CAPABILITIES["claude-code"],
    plan(start, ctx) {
      if (ctx.noTools) {
        const args = [
          ...CLAUDE_FLAGS,
          // No enableAllProjectMcpServers, and no `hd` server.
          "--settings",
          JSON.stringify({ apiKeyHelper: options.apiKeyHelper }),
          ...(options.extraArgs ?? []),
          // After extraArgs, so that no flag there can give tools back.
          ...NO_TOOLS_FLAGS,
          ...(start.model ? ["--model", start.model] : []),
          ...(start.effort ? ["--effort", start.effort] : []),
          ...(start.resumeSessionId ? ["--resume", start.resumeSessionId] : []),
        ];
        return turnPlan(start, args);
      }
      const args = [
        ...CLAUDE_FLAGS,
        "--settings",
        // enableAllProjectMcpServers approves the repo's .mcp.json servers, so
        // no approval prompt can block them in `-p` mode (#783).
        JSON.stringify({
          apiKeyHelper: options.apiKeyHelper,
          enableAllProjectMcpServers: true,
        }),
        // Claude Code takes more than one value after `--mcp-config`, so the
        // `=` form keeps the next argument out of it.
        `--mcp-config=${JSON.stringify(mcpConfig(start.integrations))}`,
        ...(options.extraArgs ?? []),
        // After extraArgs, so the turn's model and effort win over a
        // `--model` or `--effort` there.
        ...(start.model ? ["--model", start.model] : []),
        ...(start.effort ? ["--effort", start.effort] : []),
        ...(start.resumeSessionId ? ["--resume", start.resumeSessionId] : []),
      ];
      return turnPlan(start, args);
    },
    newState(log) {
      return { log };
    },
    translate(line, state): TranscriptEvent[] {
      const event = parseLine(line, state);
      return event ? fromClaudeCode(event) : [];
    },
    inputDone(state) {
      // One message per process: closing stdin lets Claude Code exit cleanly.
      return state.result !== undefined;
    },
    outcome(state, exit) {
      if (state.result) return state.result;
      if (exit.spawnFailed) {
        return { status: "failed", reason: CANNOT_START_REASON };
      }
      const how = exit.signal
        ? `signal ${exit.signal}`
        : `exit code ${exit.code}`;
      return {
        status: "failed",
        reason: `Claude Code exited before it finished the turn (${how}).`,
      };
    },
    seed({ events, fromHarness, home }) {
      if (!home) throw new Error("the harness has no HOME");
      const file = claudeCodeSeedFile(events, {
        fromHarness,
        cwd: options.cwd,
        version: CLAUDE_CODE_VERSION,
      });
      return {
        sessionId: file.sessionId,
        files: [
          {
            path: join(
              claudeCodeProjectDir(home, options.cwd),
              `${file.sessionId}.jsonl`,
            ),
            content: file.jsonl,
          },
        ],
      };
    },
    sessionPaths(home) {
      // Claude Code keeps the sessions of a folder in
      // ~/.claude/projects/<the folder, with each character other than a
      // letter or a digit as `-`>, such as `-workspace-repo`.
      return [claudeCodeProjectDir(home, options.cwd)];
    },
  };
}

/** The Claude Code event of one line, and its outcome if it is the `result`. */
function parseLine(
  line: string,
  state: ClaudeCodeTurnState,
): ClaudeCodeEvent | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    state.log("Claude Code printed a line that is not JSON");
    return undefined;
  }
  const event = ClaudeCodeEventSchema.safeParse(parsed);
  if (!event.success) {
    state.log("Claude Code printed an event that does not match the contract");
    return undefined;
  }
  if (event.data.type === "result") state.result = outcomeOf(event.data);
  return event.data;
}

function outcomeOf(event: ClaudeCodeEvent): TurnOutcome {
  const result = event as {
    is_error: boolean;
    result?: string;
    api_error_status?: number | null;
  };
  return result.is_error
    ? { status: "failed", reason: resultReason(result) }
    : { status: "completed" };
}

function resultReason(result: {
  result?: string;
  api_error_status?: number | null;
}): string {
  const status = result.api_error_status
    ? ` (HTTP ${result.api_error_status})`
    : "";
  const text = result.result?.trim().slice(0, 500);
  return `Claude Code ended the turn with an error${status}${text ? `: ${text}` : "."}`;
}
