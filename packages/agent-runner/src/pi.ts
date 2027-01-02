import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type Effort,
  HARNESS_CAPABILITIES,
  type HarnessCapabilities,
  type IntegrationName,
  type ModelChoice,
  type TranscriptEvent,
  type TurnStart,
} from "@holographic-donkey/protocol";
import type {
  Harness,
  HarnessPlan,
  HarnessSeed,
  HarnessSeedInput,
} from "./harness.ts";
import { OPENCODE_MODELS } from "./opencode.ts";
import { PiTurnEvents } from "./pi-events.ts";
import { piSeedFile } from "./pi-seed.ts";

// The pi harness (#1035, #1069): one `pi -p --mode json` process for each
// turn, as for Claude Code. See the README, "pi".

/** The pi version that the husk installs (`husk/build-base.sh`). */
export const PI_VERSION = "0.73.1";

/** The provider of every model: the model proxy speaks the Anthropic API. */
export const PI_PROVIDER = "anthropic";

/** The full model ID of each HD model alias, the same as for opencode (#1035 row 12). */
export const PI_MODELS: Readonly<Record<ModelChoice, string>> = OPENCODE_MODELS;

/** The model of a turn with no model. */
export const PI_DEFAULT_MODEL: ModelChoice = "sonnet";

/**
 * The pi thinking level of each effort (#1035 row 13). pi 0.73.1 has no
 * level above `xhigh`, so `max` is not offered (`HARNESS_CAPABILITIES.pi`).
 * A turn with no effort gets no `--thinking`, which is pi's default.
 */
export const PI_THINKING: Readonly<Record<Effort, string>> = {
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  // Not offered. A turn with it gets the highest level of pi.
  max: "xhigh",
};

export const PI_CAPABILITIES: HarnessCapabilities = HARNESS_CAPABILITIES.pi;

/** The managed instructions of the husk for pi (#1065). */
export const PI_AGENTS_MD_PATH = "/etc/pi/AGENTS.md";

/**
 * The flags of a turn with no tools (`HarnessTurnContext.noTools`), such as
 * the handoff turn (#1091): pi 0.73.1 `--no-tools` turns off every tool,
 * also the tools of an extension, and `--no-extensions` and `--no-skills`
 * load no extension and no skill.
 */
export const PI_NO_TOOLS_FLAGS = [
  "--no-tools",
  "--no-extensions",
  "--no-skills",
];

/** The `hd-mcp` command (husk/hd-mcp.mjs). */
const HD_MCP_COMMAND = "hd-mcp";

/**
 * Environment names that the harness removes: a credential that pi uses in
 * place of the `apiKey` of `models.json`, and the folders of pi, so that
 * `models.json` and the sessions are where the runner writes and finds them.
 * `ANTHROPIC_API_KEY` is removed by the runner for every harness.
 */
export const PI_UNSET_ENV = [
  "ANTHROPIC_OAUTH_TOKEN",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
  "PI_PACKAGE_DIR",
  "PI_SHARE_VIEWER_URL",
];

/**
 * The paragraph that the runner appends to pi's system prompt (#1035 Q5 A).
 * pi has no MCP, so the agent calls the HD tools with `hd-mcp call` in its
 * bash tool. `hd-mcp` names the turn from `HD_TURN_ID`.
 */
export function piToolsParagraph(
  integrations: readonly IntegrationName[] | undefined,
): string {
  const lines = [
    "# HD tools",
    "",
    `This harness has no MCP. Call the HD tools that the instructions above name, such as \`get_thread\` or \`send_message\`, with the bash tool: \`${HD_MCP_COMMAND} call <tool> '<json arguments>'\`. It prints the JSON result of the call.`,
  ];
  if (integrations && integrations.length > 0) {
    lines.push(
      `Call the tools of an integration of this turn with \`${HD_MCP_COMMAND} --server <name> call <tool> '<json arguments>'\`. The integrations of this turn: ${integrations.map((name) => `\`${name}\``).join(", ")}.`,
    );
  } else {
    lines.push("This turn has no integrations.");
  }
  return lines.join("\n");
}

/** The pi folder of a HOME. */
export function piAgentDir(home: string): string {
  return join(home, ".pi", "agent");
}

/** The session folder of pi 0.73.1 for a working directory: `--<cwd with / as ->--`. */
export function piSessionDir(home: string, cwd: string): string {
  const safe = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(piAgentDir(home), "sessions", safe);
}

/** A word for `sh`: the value in single quotes. */
function shellWord(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * The `models.json` of pi (#1069): the `anthropic` provider goes to the
 * model proxy, and its key is the stdout of `apiKeyHelper`, which pi runs
 * again for each request (`!<command>`). It holds no key and no token.
 */
export function piModelsJson(options: {
  anthropicBaseUrl: string;
  apiKeyHelper: string;
}): string {
  const config = {
    providers: {
      [PI_PROVIDER]: {
        baseUrl: options.anthropicBaseUrl.replace(/\/+$/, ""),
        apiKey: `!${shellWord(options.apiKeyHelper)}`,
      },
    },
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * The start step of each pi turn, as Claude Code's user. Its arguments: the
 * pi executable, the pi folder, the `models.json` text, the session folder,
 * the session ID to resume (or empty), then the arguments of pi.
 *
 * 1. It writes `models.json` again (a new file, then a rename), so a change
 *    by the agent does not stay. If that fails, it prints the start line
 *    `models-failed` and exits, and pi does not start.
 * 2. For a resume, it finds the session file `<folder>/<ts>_<id>.jsonl` and
 *    gives pi its path: pi 0.73.1 asks a question for an ID of another
 *    folder, also with `-p`. An ID with a character other than a hex digit
 *    or `-` is not looked up. With no file, it prints `session-missing`, and
 *    pi starts a new session.
 * 3. For a new thread, it prints `mcp-json` if the repo has a `.mcp.json`.
 *
 * A start line goes to stdout before pi starts, so it comes before pi's
 * session header (`PiTurnEvents` takes it only there).
 */
export const PI_START_SCRIPT = `set -u
pi=$1 dir=$2 models=$3 sessions=$4 id=$5
shift 5
umask 077
tmp="$dir/.models.json.hd-$$"
if ! { mkdir -p "$dir" && printf '%s' "$models" > "$tmp" && mv -fT "$tmp" "$dir/models.json"; }; then
  rm -f "$tmp"
  echo '{"type":"hd_start","code":"models-failed"}'
  exit 1
fi
if [ -n "$id" ]; then
  case $id in
  *[!0-9a-fA-F-]*) ;;
  *)
    for f in "$sessions"/*_"$id".jsonl; do
      if [ -f "$f" ]; then exec "$pi" "$@" --session "$f"; fi
    done
    ;;
  esac
  echo '{"type":"hd_start","code":"session-missing"}'
elif [ -e .mcp.json ]; then
  echo '{"type":"hd_start","code":"mcp-json"}'
fi
exec "$pi" "$@"
`;

export interface PiHarnessOptions {
  /** The pi executable. */
  piPath: string;
  /** pi's working directory, such as `/workspace/repo`. */
  cwd: string;
  /** The model proxy URL, as for Claude Code's `ANTHROPIC_BASE_URL`. */
  anthropicBaseUrl: string;
  /** The `apiKeyHelper` command that prints the turn token. */
  apiKeyHelper: string;
  /** The managed instructions. Default `PI_AGENTS_MD_PATH`. */
  agentsMdPath?: string;
  /** More environment values. Only for tests. */
  env?: Record<string, string>;
}

/** The state of one pi turn. */
export type PiTurnState = PiTurnEvents;

/** The pi model ID of a turn. */
export function piModel(model: ModelChoice | null): string {
  return PI_MODELS[model ?? PI_DEFAULT_MODEL];
}

/** The `pi` harness: pi 0.73.1 in print mode with its JSON event stream. */
export function piHarness(options: PiHarnessOptions): Harness<PiTurnState> {
  const agentsMdPath = options.agentsMdPath ?? PI_AGENTS_MD_PATH;
  // The model of the last plan, for the session event of `newState()`:
  // `launch()` calls `newState()` right after `plan()`, in the same tick.
  let model = `${PI_PROVIDER}/${piModel(null)}`;
  return {
    id: "pi",
    version: PI_VERSION,
    name: "pi",
    capabilities: PI_CAPABILITIES,
    plan(start: TurnStart, ctx): HarnessPlan {
      const home = ctx.home ?? homedir();
      const sessions = piSessionDir(home, options.cwd);
      const modelId = piModel(start.model);
      model = `${PI_PROVIDER}/${modelId}`;
      const thinking = start.effort ? PI_THINKING[start.effort] : undefined;
      const args = [
        "-p",
        "--mode",
        "json",
        "--provider",
        PI_PROVIDER,
        "--model",
        modelId,
        "--session-dir",
        sessions,
        ...(thinking ? ["--thinking", thinking] : []),
        // pi reads the text of a path that exists.
        ...(existsSync(agentsMdPath)
          ? ["--append-system-prompt", agentsMdPath]
          : []),
        // The handoff turn (#1091, #1090) reads an old transcript, which can
        // hold text from repos and tools: no tools, also none of an
        // extension, and no skills. The HD tools paragraph names tools that
        // it cannot call, so it is left out.
        ...(ctx.noTools
          ? PI_NO_TOOLS_FLAGS
          : ["--append-system-prompt", piToolsParagraph(start.integrations)]),
      ];
      return {
        command: "/bin/sh",
        args: [
          "-c",
          PI_START_SCRIPT,
          "hd-pi-start",
          options.piPath,
          piAgentDir(home),
          piModelsJson(options),
          sessions,
          start.resumeSessionId ?? "",
          ...args,
        ],
        env: {
          ...(options.env ?? {}),
          // No update check, no telemetry, and no downloads (#1035 row 16).
          PI_OFFLINE: "1",
          PI_SKIP_VERSION_CHECK: "1",
          PI_TELEMETRY: "0",
        },
        unsetEnv: PI_UNSET_ENV,
        stdin: start.text,
        // pi reads stdin to its end before it starts.
        endStdin: true,
        files: [],
      };
    },
    newState(log) {
      return new PiTurnEvents({ version: PI_VERSION, model, log });
    },
    translate(line, state): TranscriptEvent[] {
      return state.translate(line);
    },
    inputDone() {
      return true;
    },
    outcome(state, exit) {
      return state.outcome(exit);
    },
    seed: (input) => piSeed(input, options),
    sessionPaths(home) {
      // The `pi-session` backup part (#1065).
      return [join(piAgentDir(home), "sessions")];
    },
  };
}

/**
 * The seed of the pi harness (#1090): the session file of the transcript
 * (`piSeedFile()`), as a new file in the session folder of the harness. The
 * next turn resumes its ID, so the start step gives pi its path with
 * `--session`. The file is only in that folder, which the backup keeps.
 */
export function piSeed(
  input: HarnessSeedInput,
  options: Pick<PiHarnessOptions, "cwd">,
): HarnessSeed {
  if (!input.home) throw new Error("the harness has no HOME");
  const seeded = piSeedFile(input.events, {
    fromHarness: input.fromHarness,
    cwd: options.cwd,
    provider: PI_PROVIDER,
    modelId: piModel(null),
  });
  return {
    sessionId: seeded.sessionId,
    files: [
      {
        path: join(piSessionDir(input.home, options.cwd), seeded.fileName),
        content: seeded.jsonl,
      },
    ],
  };
}
