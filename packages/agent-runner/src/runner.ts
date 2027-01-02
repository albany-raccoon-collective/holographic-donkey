import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { Writable } from "node:stream";
import {
  AGENT_EVENTS_CLOSED_REASON,
  AGENT_EVENTS_DETACH_TIMEOUT_MS,
  type AgentRunnerInput,
  AgentRunnerInputSchema,
  type AgentRunnerOutputLine,
  cutUtf8,
  ENV_TOTAL_MAX_BYTES,
  type EnvEntry,
  encodeLine,
  isReservedEnvName,
  LineDecoder,
  RUNNER_RESTARTED_REASON,
  type RunnerHarness,
  type RunnerTurnEvent,
  TRANSCRIPT_ENDPOINT,
  TRANSCRIPT_EVENTS_MAX,
  TRANSCRIPT_PAGE_DEFAULT_LIMIT,
  TRANSCRIPT_SUMMARY_MAX_BYTES,
  type TranscriptEvent,
  TranscriptPageSchema,
  type TranscriptUsage,
  TURN_EVENT_BUFFER_MAX_BYTES,
  type TurnEnded,
  type TurnOutcome,
  type TurnResume,
  type TurnSeed,
  type TurnStart,
  type TurnStartOptionalField,
  turnHarness,
} from "@holographic-donkey/protocol";
import {
  AGENT_PATH_MAX_LENGTH,
  fallbackPath,
  parseAgentPath,
} from "./agent-path.ts";
import { claudeCodeHarness } from "./claude-code.ts";
import { type ContextSizes, seedMaxTokensFor } from "./context-limits.ts";
import { parseEnvFile } from "./env-file.ts";
import type {
  AnyHarness,
  Harness,
  HarnessExit,
  HarnessFile,
  HarnessPlan,
  HarnessSeed,
  HarnessServer,
  HarnessServerPlan,
  ServerHarness,
  ServerTurn,
} from "./harness.ts";
import { opencodeHarness } from "./opencode.ts";
import { piHarness } from "./pi.ts";
import { TurnEventStore, TurnLog } from "./turn-log.ts";

export {
  CLAUDE_FLAGS,
  MCP_CONFIG,
  mcpConfig,
} from "./claude-code.ts";

// Environment variables that could give Claude Code a credential of its own.
// Claude Code in a husk gets only the turn token, from `apiKeyHelper`.
const CREDENTIAL_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "HD_TEST_CLAUDE_OAUTH_TOKEN",
];

// The optional `turn.start` fields that `launch()` uses, which the runner
// reports in `runner.accepts` (#336). Add a field here only with its code.
// `turnIdEnv` needs no code: the runner sets `HD_TURN_ID` for every turn.
// `integrations` goes into the turn's `--mcp-config` (#494). `harness`
// picks the turn's harness (#1064). `seed` rebuilds the session from the
// transcript before the turn (#1088).
const ACCEPTED_TURN_START_FIELDS: TurnStartOptionalField[] = [
  "effort",
  "turnIdEnv",
  "integrations",
  "harness",
  "seed",
];

// The default most bytes of the JSON text of all transcript pages of one
// seed (`seedTranscriptMaxBytes`). A larger transcript takes the handoff
// summary (#1091).
const SEED_TRANSCRIPT_MAX_BYTES = 256 * 1024 * 1024;

/**
 * The fixed prompt of the handoff turn (#1061 Q1 D, #1091): one turn in the
 * old harness's own session, when the runner cannot rebuild the new session
 * from the whole transcript. The new session starts with its answer.
 */
export const HANDOFF_PROMPT = [
  "HD is moving this thread to a new agent session, and the new session cannot hold the whole history.",
  "Write a handoff summary for the agent that continues this thread.",
  "Do not use tools. Do not do more work.",
  "Give the goal and each request of the users, the decisions and their reasons, the work that is done (with file paths, branches, commits, and pull requests), the commands and checks that ran and their results, the open problems and failures, and the next steps.",
  "Write only the summary.",
].join("\n");

/** The text of the `notice` that the runner sends when the handoff summary ran (#1091). */
export function handoffNotice(newHarness: string, oldHarness: string): string {
  return `The agent runner could not rebuild the ${newHarness} session from the whole transcript, so the session starts from a handoff summary that ${oldHarness} wrote.`;
}

/**
 * The sum of two usages, for the handoff turn's usage in the turn's `result`
 * (#1091). An optional count is in the sum when either usage has it.
 */
export function addUsage(
  a: TranscriptUsage,
  b: TranscriptUsage,
): TranscriptUsage {
  const sum: TranscriptUsage = {
    input: a.input + b.input,
    output: a.output + b.output,
  };
  for (const key of ["cacheRead", "cacheWrite", "reasoning"] as const) {
    if (a[key] !== undefined || b[key] !== undefined) {
      sum[key] = (a[key] ?? 0) + (b[key] ?? 0);
    }
  }
  return sum;
}

/**
 * The estimated tokens of the files of a rebuilt session: one token for each
 * 4 bytes. The file format adds bytes that the model does not get, so the
 * estimate is high, not low.
 */
export function estimateTokens(files: readonly HarnessFile[]): number {
  let bytes = 0;
  for (const file of files) bytes += Buffer.byteLength(file.content);
  return Math.ceil(bytes / 4);
}

// The most bytes that the runner reads from `apiKeyHelper`.
const TOKEN_OUTPUT_MAX_BYTES = 4096;

// A turn token as it may go into an `Authorization` header: visible ASCII
// only, so a helper's output cannot add a header line.
const TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{16,4096}$/;

// Runs as Claude Code's user: writes stdin to the new file $1, with mode
// 0600. `set -C` makes the write fail if $1 exists, also as a symbolic link.
const WRITE_NEW_FILE =
  'umask 077 && mkdir -p -- "$(dirname -- "$1")" && set -C && exec cat > "$1"';

/** The most bytes that the `run` command of a seed may print (#1089). */
const SEED_COMMAND_MAX_STDOUT = 64 * 1024;

/** The reason of a server turn whose server could not start (#1066). */
const CANNOT_START_SERVER = (name: string) =>
  `The agent runner could not start ${name}.`;

const SEED_FAILED_REASON =
  "The agent runner could not rebuild the session from the thread's transcript";

/** What `seedSession()` gives. */
type SeedResult =
  | { ok: true; sessionId: string }
  | { ok: false; reason: string }
  /** The rebuild cannot work, so the handoff summary must run (#1091). */
  | { ok: "handoff"; why: string; fromSessionId: string | undefined };

// The most bytes of `envFile` the runner reads: more than 200 entries (100
// personal and 100 project secrets) of the longest name and value can take.
const ENV_FILE_MAX_BYTES = 32 * 1024 * 1024;

// The exit code of READ_ENV_FILE when the file does not exist.
const ENV_FILE_MISSING = 3;

// Prints the file in $1, at most $2 bytes. It runs as Claude Code's user.
const READ_ENV_FILE = `[ -e "$1" ] || exit ${ENV_FILE_MISSING}; exec head -c "$2" -- "$1"`;

// Runs as Claude Code's user, after setpriv: reads NAME, NUL, value, NUL
// pairs from fd 3, puts each in %ENV, closes fd 3, and runs Claude Code. Thus
// the env file's entries never reach setpriv or the cgroup wrapper, which run
// with the runner's capabilities. Perl sets each value as it is: a shell
// assignment would run arithmetic for names such as RANDOM and fail for names
// such as SHELLOPTS. `perl` is in perl-base, an essential Ubuntu package.
const APPLY_ENV = [
  'open(my $in, "<&=", 3) or die "could not open fd 3: $!\\n";',
  "my $data = do { local $/; <$in> };",
  "close($in);",
  "my @pairs = split(/\\0/, $data, -1);",
  "pop(@pairs);",
  "while (@pairs >= 2) { my $name = shift(@pairs); $ENV{$name} = shift(@pairs); }",
  'exec { $ARGV[0] } @ARGV or die "could not run $ARGV[0]: $!\\n";',
].join("\n");

export interface AgentRunnerOptions {
  /** Where the runner keeps turn IDs and unacked outcomes. Must survive a husk stop. */
  stateDir: string;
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
  /** The environment for Claude Code. Default: the runner's own. Credentials are removed. */
  env?: Record<string, string | undefined>;
  /**
   * A file in the `formatEnvFile()` format, such as `HUSK_ENV_PATH`, that the
   * runner reads at each turn start, as `claudeUser`, and adds to Claude
   * Code's environment. It skips reserved names (`isReservedEnvName()`), and
   * the runner's own values come after the file. If the file is missing,
   * does not parse, cannot be read in `envFileTimeoutMs`, or its entries are
   * over `ENV_TOTAL_MAX_BYTES`, the turn starts without it. Only a `perl` step that already runs as `claudeUser` gets the
   * entries. Default: no file.
   */
  envFile?: string;
  /** How long the read of `envFile` can take. Default 5 s. */
  envFileTimeoutMs?: number;
  /**
   * A root-owned file with the PATH for Claude Code, such as
   * `AGENT_PATH_FILE`, that the runner reads at each turn start. If it is
   * missing or not valid (`parseAgentPath()`), Claude Code gets
   * `fallbackPath()`. Only the `perl` step after `setpriv` sets it, so the
   * runner finds `setpriv`, `sh`, and `perl` with its own PATH. Default: no
   * file, and Claude Code gets the runner's PATH.
   */
  pathFile?: string;
  /**
   * The user Claude Code runs as, when it is not the runner's own user. In a
   * husk the runner runs as `hd-runner` with CAP_SETUID and CAP_SETGID, and
   * Claude Code runs as `husk`, so code that agents write cannot reach the
   * runner's socket or its turn log. `HOME` is set to the user's home.
   */
  claudeUser?: { uid: number; gid: number; home: string };
  /**
   * The runner's own delegated cgroup v2 directory, such as
   * `/sys/fs/cgroup/system.slice/agent-runner.service` (see `ownCgroupDir`).
   * When set, each turn runs in a new child cgroup, and a stop kills that
   * whole cgroup after the grace time, which also reaches tools that left
   * Claude Code's process group. Without it, a stop kills the process group.
   */
  cgroupDir?: string;
  /** How long Claude Code gets to exit after SIGTERM before SIGKILL. Default 5 s. */
  killGraceMs?: number;
  /** How long running turns stay alive with no open `agent-events` channel. Default 5 minutes. */
  detachTimeoutMs?: number;
  /** Maximum bytes on disk for one turn's stored events. Default 64 MiB. */
  eventBufferMaxBytes?: number;
  /** Diagnostics. Never gets a token or message text. */
  log?: (message: string) => void;
  /**
   * The control plane's husk listener, where the runner reads the
   * transcript of a seed turn (`TRANSCRIPT_ENDPOINT`). Default: the origin
   * of `anthropicBaseUrl`, because the model proxy is on the same listener.
   */
  controlPlaneUrl?: string;
  /** How long the seed of a turn can take: the token, the pages, and the write. Default 5 minutes. */
  seedTimeoutMs?: number;
  /**
   * The most bytes of the JSON text of all transcript pages of one seed.
   * Over it, the runner uses the handoff summary (#1091). Default 256 MiB.
   */
  seedTranscriptMaxBytes?: number;
  /**
   * The most tokens of a rebuilt session (`estimateTokens()`). Over it, the
   * runner uses the handoff summary (#1091). Default: the limit of the turn's model and harness (`seedMaxTokensFor()`, #1169).
   */
  seedMaxTokens?: number;
  /** The context sizes for `seedMaxTokensFor()`. Default `CONTEXT_SIZE_TOKENS`. Only for tests. */
  contextSizes?: ContextSizes;
  /**
   * The harnesses that the runner can run (#1064). Default: only
   * `claude-code`, made from `claudePath`, `cwd`, `anthropicBaseUrl`,
   * `apiKeyHelper`, and `extraArgs`.
   */
  harnesses?: AnyHarness[];
  /**
   * The opencode executable (#1066). When it is set and the file exists,
   * the default harnesses also have `opencode`. Default: none.
   */
  opencodePath?: string;
  /**
   * The pi executable (#1069). When it is set and the file exists, the
   * default harnesses also have `pi`. Default: none.
   */
  piPath?: string;
  /** The text file that pi appends to its system prompt, as `PI_AGENTS_MD_PATH` (#1065). Default `PI_AGENTS_MD_PATH`. */
  piAgentsMdPath?: string;
  /** How long the start of a server harness can take. Default 60 s. */
  serverStartTimeoutMs?: number;
  /**
   * Gets each output line of a harness, before the translation. Only for
   * tests in the same process, such as `bun run test:claude`: never a log.
   */
  onHarnessLine?: (turnId: string, line: string) => void;
}

interface RunningTurn {
  start: TurnStart;
  harness: Harness;
  /** The harness's own state of the turn. */
  state: unknown;
  child: ChildProcess;
  /** Last `turn.event` sequence number assigned for this turn (0 before the first). */
  seq: number;
  /** The turn's own cgroup directory, when the runner has `cgroupDir`. */
  cgroup?: string;
  /** Set when `turn.stop` or a detach timeout ends the turn first. */
  ended: boolean;
  /** Set when the process never started, such as a missing executable. */
  spawnFailed?: boolean;
  /**
   * The usage of the handoff turn (#1091), which the runner adds to the
   * usage of the turn's first `result` event, then clears.
   */
  handoffUsage?: TranscriptUsage;
}

/** A turn on a server harness (#1066). */
interface RunningServerTurn {
  start: TurnStart;
  harness: ServerHarness;
  seq: number;
  ended: boolean;
  handoffUsage?: TranscriptUsage;
  server?: RunningServer;
  /** The harness's handle, after the turn started on the server. */
  turn?: ServerTurn;
  /** Stops the start: the token and the wait for the server. */
  startAbort: AbortController;
}

/** The process of a server harness (#1066), one for each harness. */
interface RunningServer {
  harness: ServerHarness;
  spawned: SpawnedHarness;
  plan: HarnessServerPlan;
  handle: HarnessServer;
  /** Resolves true when the server can take turns. */
  ready: Promise<boolean>;
  /** The IDs of the turns that run on it. */
  turns: Set<string>;
  closed: boolean;
  /** Called with the exit (such as `exit code 3`) when the server ended, as for a handoff turn (#1187). */
  onClose: Set<(how: string) => void>;
  /** The kill of a `fail()` or a stop, once. */
  killed: boolean;
  startAbort: AbortController;
}

/** The process of a harness and its cgroup (`spawnHarness`). */
interface SpawnedHarness {
  child: ChildProcess;
  cgroup?: string;
  /** The environment of the process, with the entries of the `perl` step. */
  env?: Record<string, string>;
}

/** A turn whose `envFile` read has not finished, so it has no process yet. */
interface StartingTurn {
  /** Set when `turn.stop` or a detach timeout ends the turn first. */
  ended: boolean;
  /** Stops the read. The turn then does not start. */
  cancel: () => void;
}

interface ActiveChannel {
  send: (data: Uint8Array) => void;
  /** Turns whose live events and outcome may be emitted on this channel. */
  liveTurns: Set<string>;
}

/** The runner's end of one `agent-events` connection. */
export interface AgentEventsConnection {
  /** Passes bytes the control plane sent. */
  receive(data: Uint8Array): void;
  /** Tells the runner the connection closed. */
  closed(): void;
}

/**
 * Runs one Claude Code process per turn and follows the turn rules in
 * `packages/protocol/src/agent-events.ts`.
 */
export class AgentRunner {
  private readonly log: TurnLog;
  private readonly events: TurnEventStore;
  private readonly running = new Map<string, RunningTurn>();
  private readonly starting = new Map<string, StartingTurn>();
  private channel?: ActiveChannel;
  private detachTimer?: ReturnType<typeof setTimeout>;
  private readonly diag: (message: string) => void;
  private readonly harnesses: ReadonlyMap<string, AnyHarness>;
  private readonly serverTurns = new Map<string, RunningServerTurn>();
  private readonly servers = new Map<string, RunningServer>();
  /** Server starts that wait for a port, by harness ID. */
  private readonly serverStarts = new Map<string, Promise<RunningServer>>();

  constructor(private readonly options: AgentRunnerOptions) {
    this.diag = options.log ?? (() => {});
    const harnesses: AnyHarness[] = options.harnesses ?? [
      claudeCodeHarness({
        claudePath: options.claudePath,
        cwd: options.cwd,
        anthropicBaseUrl: options.anthropicBaseUrl,
        apiKeyHelper: options.apiKeyHelper,
        extraArgs: options.extraArgs,
      }),
    ];
    // A husk from a base image before #1065 has no opencode, so the runner
    // does not list it in `runner.accepts`.
    if (
      !options.harnesses &&
      options.opencodePath &&
      existsSync(options.opencodePath)
    ) {
      harnesses.push(
        opencodeHarness({
          opencodePath: options.opencodePath,
          cwd: options.cwd,
          anthropicBaseUrl: options.anthropicBaseUrl,
        }),
      );
    }
    // A husk from a base image before #1065 has no pi either.
    if (!options.harnesses && options.piPath && existsSync(options.piPath)) {
      harnesses.push(
        piHarness({
          piPath: options.piPath,
          cwd: options.cwd,
          anthropicBaseUrl: options.anthropicBaseUrl,
          apiKeyHelper: options.apiKeyHelper,
          ...(options.piAgentsMdPath
            ? { agentsMdPath: options.piAgentsMdPath }
            : {}),
        }),
      );
    }
    this.harnesses = new Map(harnesses.map((h) => [h.id, h]));
    this.log = new TurnLog(options.stateDir);
    // A turn with no outcome on disk was running when the last runner process ended.
    for (const turnId of this.log.interrupted) {
      this.log.saveEnded({
        type: "turn.ended",
        turnId,
        outcome: { status: "failed", reason: RUNNER_RESTARTED_REASON },
      });
    }
    this.events = new TurnEventStore(
      options.stateDir,
      options.eventBufferMaxBytes ?? TURN_EVENT_BUFFER_MAX_BYTES,
    );
    // Remove event files left by turns that were already acked before a crash.
    this.events.prune(new Set(this.log.unacked.keys()));
  }

  /** Turn IDs whose harness process runs, or that run on a server harness. */
  get runningTurnIds(): string[] {
    return [...this.running.keys(), ...this.serverTurns.keys()];
  }

  /** The PID of the running process of a server harness, such as `opencode`. Only for tests. */
  serverPid(harness: string): number | undefined {
    const server = this.servers.get(harness);
    return server && !server.closed ? server.spawned.child.pid : undefined;
  }

  /**
   * Serves a new `agent-events` connection. It replaces any earlier one and
   * cancels any detach timeout. Replay waits for `turn.resume`.
   */
  attach(send: (data: Uint8Array) => void): AgentEventsConnection {
    clearTimeout(this.detachTimer);
    this.detachTimer = undefined;
    const ch: ActiveChannel = { send, liveTurns: new Set() };
    this.channel = ch;
    const lines = new LineDecoder();
    return {
      receive: (data) => {
        for (const line of lines.push(data)) {
          let message: AgentRunnerInput;
          try {
            message = AgentRunnerInputSchema.parse(JSON.parse(line));
          } catch {
            this.diag(
              "ignored a line that is not a valid agent runner message",
            );
            continue;
          }
          this.receive(ch, message);
        }
      },
      closed: () => {
        if (this.channel !== ch) return;
        this.channel = undefined;
        if (this.hasActiveTurns()) this.startDetachTimer();
      },
    };
  }

  /**
   * Stops every running turn's process, and the env file read of each
   * starting turn, for a runner shutdown. The turns fail on the next start.
   */
  async shutdown(): Promise<void> {
    clearTimeout(this.detachTimer);
    this.detachTimer = undefined;
    for (const turn of this.starting.values()) {
      turn.ended = true;
      turn.cancel();
    }
    for (const turn of this.serverTurns.values()) {
      turn.ended = true;
      turn.startAbort.abort();
    }
    this.serverTurns.clear();
    const servers = [...this.servers.values()].filter((s) => !s.closed);
    const exits = [
      ...[...this.running.values()].map((turn) => turn.child),
      ...servers.map((server) => server.spawned.child),
    ].map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) resolve();
          else child.once("close", () => resolve());
        }),
    );
    const turns = [...this.running.values()];
    for (const turn of turns) {
      turn.ended = true;
      this.kill(turn);
    }
    for (const server of servers) this.killServer(server);
    await Promise.all(exits);
    // The runner is exiting, so end what is left of each turn now.
    for (const turn of turns) {
      const group = turn.child.pid;
      if (turn.cgroup) this.killCgroup(turn.cgroup);
      else if (group !== undefined && groupExists(group)) {
        this.signal(group, "SIGKILL");
      }
    }
    this.events.close();
    this.log.close();
  }

  private hasActiveTurns(): boolean {
    for (const turn of this.starting.values()) if (!turn.ended) return true;
    for (const turn of this.running.values()) if (!turn.ended) return true;
    for (const turn of this.serverTurns.values()) if (!turn.ended) return true;
    return false;
  }

  private startDetachTimer(): void {
    clearTimeout(this.detachTimer);
    const timeoutMs =
      this.options.detachTimeoutMs ?? AGENT_EVENTS_DETACH_TIMEOUT_MS;
    this.detachTimer = setTimeout(() => {
      this.detachTimer = undefined;
      if (this.channel) return;
      for (const turnId of [
        ...this.starting.keys(),
        ...this.running.keys(),
        ...this.serverTurns.keys(),
      ]) {
        this.stop(turnId, {
          status: "failed",
          reason: AGENT_EVENTS_CLOSED_REASON,
        });
      }
    }, timeoutMs);
    this.detachTimer.unref?.();
  }

  private receive(ch: ActiveChannel, message: AgentRunnerInput): void {
    switch (message.type) {
      case "runner.hello":
        this.emitTo(ch, {
          type: "runner.accepts",
          turnStartFields: ACCEPTED_TURN_START_FIELDS,
          harnesses: this.acceptedHarnesses(),
        });
        return;
      case "turn.resume":
        this.onResume(ch, message);
        return;
      case "turn.start": {
        const ended = this.log.unacked.get(message.turnId);
        if (ended) {
          this.emitTo(ch, ended);
          return;
        }
        // A running turn, or an ended and acked one, starts nothing.
        if (this.log.started.has(message.turnId)) return;
        this.start(ch, message);
        return;
      }
      case "turn.stop":
        if (
          this.running.has(message.turnId) ||
          this.starting.has(message.turnId) ||
          this.serverTurns.has(message.turnId)
        ) {
          ch.liveTurns.add(message.turnId);
          this.stop(message.turnId, message.outcome);
        }
        return;
      case "turn.ack":
        this.log.saveAcked(message.turnId);
        this.events.delete(message.turnId);
        return;
    }
  }

  /** The `harnesses` of `runner.accepts`: each harness and its capabilities. */
  private acceptedHarnesses(): RunnerHarness[] {
    return [...this.harnesses.values()].map((h) => ({
      id: h.id,
      capabilities: h.capabilities,
    }));
  }

  private onResume(ch: ActiveChannel, message: TurnResume): void {
    const cursors = new Map(
      message.turns.map((cursor) => [cursor.turnId, cursor.afterSeq]),
    );
    // Stop any running or starting turn that the control plane ended while away.
    // Its outcome is sent once in the unacked loop below.
    for (const turnId of [
      ...this.starting.keys(),
      ...this.running.keys(),
      ...this.serverTurns.keys(),
    ]) {
      if (!cursors.has(turnId)) {
        this.stop(turnId, {
          status: "failed",
          reason: AGENT_EVENTS_CLOSED_REASON,
        });
      }
    }
    for (const [turnId, afterSeq] of cursors) {
      const isActive =
        this.running.has(turnId) ||
        this.starting.has(turnId) ||
        this.serverTurns.has(turnId);
      const ended = this.log.unacked.get(turnId);
      if (!isActive && !ended) continue;
      if (afterSeq === 0) {
        const started = this.log.startedInfo.get(turnId);
        if (started) this.emitTo(ch, started);
      }
      const { events, lastSeq } = this.events.readAfter(turnId, afterSeq);
      let expected = afterSeq + 1;
      for (const item of events) {
        if (item.seq > expected) {
          this.emitTo(ch, {
            type: "turn.dropped",
            turnId,
            dropped: item.seq - expected,
            afterSeq: expected - 1,
            throughSeq: item.seq - 1,
          });
        }
        this.emitTo(ch, item);
        expected = item.seq + 1;
      }
      if (lastSeq >= expected) {
        this.emitTo(ch, {
          type: "turn.dropped",
          turnId,
          dropped: lastSeq - expected + 1,
          afterSeq: expected - 1,
          throughSeq: lastSeq,
        });
      }
      if (ended) this.emitTo(ch, ended);
      else ch.liveTurns.add(turnId);
    }
    for (const [turnId, ended] of this.log.unacked) {
      if (!cursors.has(turnId)) this.emitTo(ch, ended);
    }
  }

  private start(ch: ActiveChannel, start: TurnStart): void {
    // The ID reaches the disk before the process starts.
    this.log.saveStarted(start.turnId, start.threadId, start.senderUserId);
    ch.liveTurns.add(start.turnId);
    this.emitTo(ch, {
      type: "turn.started",
      turnId: start.turnId,
      threadId: start.threadId,
      senderUserId: start.senderUserId,
    });
    const harness = this.harnesses.get(turnHarness(start));
    if (!harness) {
      // The control plane sends such a turn only to a runner that lists the
      // harness (#1067), so this is a backstop: no process starts.
      this.diag(
        `turn ${start.turnId}: the runner has no harness ${turnHarness(start)}`,
      );
      this.end(start.turnId, {
        status: "failed",
        reason: `The agent runner cannot run the ${turnHarness(start)} harness.`,
      });
      return;
    }
    const envFile = this.options.envFile;
    if (!start.seed && !envFile) {
      this.launch(start, harness);
      return;
    }
    const turn: StartingTurn = { ended: false, cancel: () => {} };
    this.starting.set(start.turnId, turn);
    void (async () => {
      let launchStart = start;
      let entries: EnvEntry[] | undefined;
      let entriesRead = false;
      let seq = 0;
      let handoffUsage: TranscriptUsage | undefined;
      const fail = (reason: string) => {
        this.starting.delete(start.turnId);
        turn.ended = true;
        this.diag(
          `turn ${start.turnId}: could not rebuild the session: ${reason}`,
        );
        this.end(start.turnId, {
          status: "failed",
          reason: `${SEED_FAILED_REASON}: ${reason}.`,
        });
      };
      if (start.seed) {
        const seed = start.seed;
        const seeded: SeedResult = await this.seedSession(
          start,
          seed,
          harness,
          turn,
        ).catch((error: Error) => ({
          ok: false as const,
          reason: `an error happened (${error.name})`,
        }));
        if (turn.ended) {
          this.starting.delete(start.turnId);
          return;
        }
        if (seeded.ok === false) {
          fail(seeded.reason);
          return;
        }
        let sessionId: string;
        if (seeded.ok === "handoff") {
          // The handoff turn runs in the husk like the turn itself, so it
          // gets the same environment file.
          entries = envFile
            ? await this.readEnvFile(start.turnId, envFile, turn)
            : undefined;
          entriesRead = true;
          if (turn.ended) {
            this.starting.delete(start.turnId);
            return;
          }
          this.diag(
            `turn ${start.turnId}: the handoff summary runs, because ${seeded.why}`,
          );
          const handed = await this.handoffSession(
            start,
            seed,
            harness,
            seeded.fromSessionId,
            entries,
            turn,
          ).catch((error: Error) => ({
            ok: false as const,
            reason: `an error happened (${error.name})`,
          }));
          if (turn.ended) {
            this.starting.delete(start.turnId);
            return;
          }
          if (!handed.ok) {
            fail(
              `${seeded.why}, and the handoff summary failed: ${handed.reason}`,
            );
            return;
          }
          sessionId = handed.sessionId;
          handoffUsage = handed.usage;
          // The control plane learns that the handoff ran, so the timeline
          // can say it.
          const old = this.harnesses.get(seed.fromHarness);
          this.sendEvents(start.turnId, ++seq, [
            {
              kind: "notice",
              parentCallId: null,
              text: handoffNotice(harness.name, old?.name ?? seed.fromHarness),
            },
          ]);
        } else {
          sessionId = seeded.sessionId;
        }
        // The contract: with a seed, the runner ignores `resumeSessionId`.
        launchStart = { ...start, resumeSessionId: sessionId };
      }
      if (!entriesRead) {
        entries = envFile
          ? await this.readEnvFile(start.turnId, envFile, turn)
          : undefined;
      }
      this.starting.delete(start.turnId);
      if (!turn.ended) {
        this.launch(launchStart, harness, entries, seq, handoffUsage);
      }
    })();
  }

  /**
   * Rebuilds the session of a seed turn (#1061, #1088): gets the turn token
   * from `apiKeyHelper` as Claude Code's user, reads the transcript from the
   * control plane with it, has the harness write the session, and writes
   * its files as Claude Code's user. The token stays in memory: it goes
   * only into the `Authorization` header, never into argv, a file, a
   * diagnostic, or an event. The reason of a failure has no value in it.
   */
  private async seedSession(
    start: TurnStart,
    seed: TurnSeed,
    harness: AnyHarness,
    turn: StartingTurn,
  ): Promise<SeedResult> {
    const seedHarness = harness.seed?.bind(harness);
    if (!seedHarness) {
      return {
        ok: false,
        reason: `the ${harness.name} harness cannot rebuild a session`,
      };
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(this.options.seedTimeoutMs ?? 5 * 60_000),
    ]);
    turn.cancel = () => controller.abort();
    try {
      const token = await this.turnToken(start, signal);
      if (!token.ok) return token;
      const read = await this.readTranscript(seed, token.token, signal);
      if (!read.ok) return read;
      const handoff = (why: string): SeedResult => ({
        ok: "handoff",
        why,
        fromSessionId: read.sessions.get(seed.fromHarness),
      });
      if (read.tooLarge !== undefined) {
        return handoff(`the transcript has more than ${read.tooLarge} bytes`);
      }
      let seeded: ReturnType<typeof seedHarness>;
      try {
        seeded = seedHarness({
          events: read.events,
          fromHarness: seed.fromHarness,
          home: this.harnessHome(),
        });
      } catch (error) {
        return handoff(
          `the ${harness.name} writer failed (${(error as Error).message})`,
        );
      }
      const maxTokens =
        this.options.seedMaxTokens ??
        seedMaxTokensFor(harness.id, start.model, this.options.contextSizes);
      const tokens = estimateTokens(seeded.files);
      if (tokens > maxTokens) {
        return handoff(
          `the rebuilt session has about ${tokens} tokens, more than ${maxTokens}`,
        );
      }
      const written = await this.writeSeed(seeded, signal);
      if (!written.ok) return written;
      return { ok: true, sessionId: seeded.sessionId };
    } finally {
      turn.cancel = () => {};
    }
  }

  /** The HOME that the harness runs with. */
  private harnessHome(): string | undefined {
    return (
      this.options.claudeUser?.home ?? (this.options.env ?? process.env).HOME
    );
  }

  /**
   * Writes a rebuilt session: its files, each as a new file, then its `run`
   * command, such as `opencode import` (#1089).
   */
  private async writeSeed(
    seeded: HarnessSeed,
    signal: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const written = await this.writeNewFiles(seeded.files, signal);
    if (!written.ok || !seeded.run) return written;
    return this.runSeedCommand(seeded.run, signal);
  }

  /**
   * Runs the `run` command of a rebuilt session as Claude Code's user, with
   * the environment of a server: no turn IDs and no credential variable.
   * Its output is dropped, because it can hold transcript text.
   */
  private async runSeedCommand(
    run: NonNullable<HarnessSeed["run"]>,
    signal: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const env: Record<string, string | undefined> = {
      ...(this.options.env ?? process.env),
      ...run.env,
    };
    delete env.HD_THREAD_ID;
    delete env.HD_TURN_ID;
    for (const name of [...CREDENTIAL_ENV, ...run.unsetEnv]) delete env[name];
    const user = this.options.claudeUser;
    if (user) env.HOME = user.home;
    const [command, args] = this.asClaudeUser(run.command, run.args);
    const ran = await this.runHelper(command, args, {
      env,
      maxStdout: SEED_COMMAND_MAX_STDOUT,
      signal,
    });
    if (!ran.ok) return { ok: false, reason: `the import ${ran.reason}` };
    if (ran.code !== 0) {
      return {
        ok: false,
        reason: `the import failed (${ran.signal ? `signal ${ran.signal}` : `exit code ${ran.code}`})`,
      };
    }
    return { ok: true };
  }

  /** Writes the files of a rebuilt session, each as a new file. */
  private async writeNewFiles(
    files: readonly HarnessFile[],
    signal: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    for (const file of files) {
      const written = await this.writeNewFile(file, signal);
      if (!written.ok) return written;
    }
    return { ok: true };
  }

  /**
   * The handoff summary (#1061 Q1 D, #1091): runs one turn with
   * `HANDOFF_PROMPT` in the old harness's own session, then rebuilds the new
   * session from only its answer. The handoff turn is a part of the seed
   * turn: it has the seed turn's `HD_TURN_ID`, so `apiKeyHelper` gives it
   * the seed turn's token, and the model proxy bills it to the seed turn's
   * sender. It gets no other credential.
   */
  private async handoffSession(
    start: TurnStart,
    seed: TurnSeed,
    harness: AnyHarness,
    fromSessionId: string | undefined,
    entries: EnvEntry[] | undefined,
    turn: StartingTurn,
  ): Promise<
    | { ok: true; sessionId: string; usage: TranscriptUsage | undefined }
    | { ok: false; reason: string }
  > {
    const old = this.harnesses.get(seed.fromHarness);
    if (!old) {
      return {
        ok: false,
        reason: `the runner has no ${seed.fromHarness} harness`,
      };
    }
    if (fromSessionId === undefined) {
      return {
        ok: false,
        reason: `the transcript has no ${old.name} session`,
      };
    }
    const seedHarness = harness.seed?.bind(harness);
    if (!seedHarness) {
      return {
        ok: false,
        reason: `the ${harness.name} harness cannot rebuild a session`,
      };
    }
    const summary =
      old.kind === "server"
        ? await this.runServerHandoffTurn(
            start,
            old,
            fromSessionId,
            entries,
            turn,
          )
        : await this.runHandoffTurn(start, old, fromSessionId, entries, turn);
    if (!summary.ok || turn.ended) {
      return summary.ok
        ? { ok: false, reason: "the turn was stopped" }
        : summary;
    }
    let seeded: ReturnType<typeof seedHarness>;
    try {
      seeded = seedHarness({
        events: [
          {
            kind: "compaction",
            parentCallId: null,
            phase: "end",
            trigger: "handoff",
            summary: summary.summary,
          },
        ],
        fromHarness: seed.fromHarness,
        home: this.harnessHome(),
      });
    } catch (error) {
      return {
        ok: false,
        reason: `the ${harness.name} writer failed (${(error as Error).message})`,
      };
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(this.options.seedTimeoutMs ?? 5 * 60_000),
    ]);
    turn.cancel = () => controller.abort();
    try {
      const written = await this.writeSeed(seeded, signal);
      if (!written.ok) return written;
      return { ok: true, sessionId: seeded.sessionId, usage: summary.usage };
    } finally {
      turn.cancel = () => {};
    }
  }

  /**
   * Runs the handoff turn in the old harness, as Claude Code's user, through
   * `spawnHarness()`, so it has the seed turn's IDs and no credential
   * variable. Its events do not go to the control plane: only its last text
   * goes into the new session. A stop of the turn kills it.
   */
  private runHandoffTurn(
    start: TurnStart,
    old: Harness,
    sessionId: string,
    entries: EnvEntry[] | undefined,
    turn: StartingTurn,
  ): Promise<
    | { ok: true; summary: string; usage: TranscriptUsage | undefined }
    | { ok: false; reason: string }
  > {
    const handoffStart: TurnStart = {
      ...start,
      text: HANDOFF_PROMPT,
      resumeSessionId: sessionId,
      harness: old.id,
      seed: undefined,
      integrations: undefined,
    };
    const plan = old.plan(handoffStart, {
      home: this.harnessHome(),
      noTools: true,
    });
    if (plan.files.length > 0) {
      return Promise.resolve({
        ok: false,
        reason: "the runner cannot write the files of its plan",
      });
    }
    const state = old.newState((message) =>
      this.diag(`turn ${start.turnId}: handoff: ${message}`),
    );
    let spawned: SpawnedHarness;
    try {
      spawned = this.spawnHarness(handoffStart, plan, entries, old.name);
    } catch (error) {
      return Promise.resolve({
        ok: false,
        reason: `${old.name} could not start (${(error as Error).message})`,
      });
    }
    const { child, cgroup } = spawned;
    return new Promise((resolve) => {
      let lastText: string | undefined;
      let resultText: string | undefined;
      let usage: TranscriptUsage | undefined;
      let spawnFailed = false;
      const lines = new LineDecoder();
      child.stdout?.on("data", (chunk: Buffer) => {
        for (const line of lines.push(chunk)) {
          for (const event of old.translate(line, state)) {
            if (event.parentCallId !== null) continue;
            if (event.kind === "text" && event.text.trim().length > 0) {
              lastText = event.text;
            } else if (event.kind === "result") {
              if (event.text) resultText = event.text;
              if (event.usage) {
                usage = usage ? addUsage(usage, event.usage) : event.usage;
              }
            }
          }
          if (old.inputDone(state)) child.stdin?.end();
        }
      });
      // Its stderr can hold a value, so the runner drops it.
      child.stderr?.on("data", () => {});
      child.stdin?.on("error", () => {});
      child.on("error", () => {
        if (child.pid === undefined) spawnFailed = true;
      });
      turn.cancel = () => this.kill(spawned);
      child.on("close", (code, signal) => {
        turn.cancel = () => {};
        if (cgroup) removeCgroup(cgroup);
        if (turn.ended) {
          resolve({ ok: false, reason: "the turn was stopped" });
          return;
        }
        const outcome = old.outcome(state, { code, signal, spawnFailed });
        if (outcome.status !== "completed") {
          resolve({
            ok: false,
            reason: `the ${old.name} turn did not complete`,
          });
          return;
        }
        const summary = lastText ?? resultText;
        if (summary === undefined) {
          resolve({
            ok: false,
            reason: `the ${old.name} turn gave no summary`,
          });
          return;
        }
        resolve({
          ok: true,
          summary: cutUtf8(summary, TRANSCRIPT_SUMMARY_MAX_BYTES),
          usage,
        });
      });
      // A harness that reads stdin to its end, such as pi, gets it closed.
      if (plan.endStdin) child.stdin?.end(plan.stdin);
      else child.stdin?.write(plan.stdin);
    });
  }

  /**
   * Runs the handoff turn on the server of a server harness (#1187), such
   * as opencode, in the old session, with `noTools`. It gets the seed
   * turn's token from `apiKeyHelper` with the seed turn's `HD_TURN_ID`, so
   * the model proxy bills the seed turn's sender. Its events do not go to
   * the control plane: only its last text goes into the new session. A stop
   * of the turn aborts it, and kills the server if the server does not
   * stop it in `killGraceMs`, as for `turn.stop`.
   */
  private async runServerHandoffTurn(
    start: TurnStart,
    old: ServerHarness,
    sessionId: string,
    entries: EnvEntry[] | undefined,
    turn: StartingTurn,
  ): Promise<
    | { ok: true; summary: string; usage: TranscriptUsage | undefined }
    | { ok: false; reason: string }
  > {
    type Summary =
      | { ok: true; summary: string; usage: TranscriptUsage | undefined }
      | { ok: false; reason: string };
    const stopped: Summary = { ok: false, reason: "the turn was stopped" };
    const handoffStart: TurnStart = {
      ...start,
      text: HANDOFF_PROMPT,
      resumeSessionId: sessionId,
      harness: old.id,
      seed: undefined,
      integrations: undefined,
    };
    const controller = new AbortController();
    let server: RunningServer | undefined;
    let handle: ServerTurn | undefined;
    let settle: (result: Summary) => void = () => {};
    const result = new Promise<Summary>((resolve) => {
      settle = resolve;
    });
    turn.cancel = () => {
      controller.abort();
      settle(stopped);
      const running = server;
      if (!handle || !running) return;
      handle.abort();
      const aborted = handle;
      const timer = setTimeout(() => {
        if (aborted.settled || running.closed) return;
        this.diag(
          `turn ${start.turnId}: handoff: ${old.name} did not stop the turn in time, so the runner stops ${old.name}`,
        );
        this.killServer(running);
      }, this.options.killGraceMs ?? 5000);
      timer.unref?.();
    };
    try {
      try {
        server = await this.ensureServer(old);
      } catch (error) {
        return {
          ok: false,
          reason: `${old.name} could not start (${(error as Error).message})`,
        };
      }
      if (turn.ended) return stopped;
      const [ready, token] = await Promise.all([
        server.ready,
        this.turnToken(start, controller.signal),
      ]);
      if (turn.ended) return stopped;
      if (!ready || server.closed) {
        return { ok: false, reason: `${old.name} did not become ready` };
      }
      if (!token.ok) return token;
      const onClose = (how: string) =>
        settle({ ok: false, reason: `${old.name} exited (${how})` });
      server.onClose.add(onClose);
      let lastText: string | undefined;
      let resultText: string | undefined;
      let usage: TranscriptUsage | undefined;
      handle = old.runTurn(
        server.handle,
        {
          start: handoffStart,
          token: token.token,
          env: entries ?? [],
          noTools: true,
        },
        {
          events: (events) => {
            for (const event of events) {
              if (event.parentCallId !== null) continue;
              if (event.kind === "text" && event.text.trim().length > 0) {
                lastText = event.text;
              } else if (event.kind === "result") {
                if (event.text) resultText = event.text;
                if (event.usage) {
                  usage = usage ? addUsage(usage, event.usage) : event.usage;
                }
              }
            }
          },
          end: (outcome) => {
            if (outcome.status !== "completed") {
              this.diag(
                `turn ${start.turnId}: handoff: the ${old.name} turn ended ${outcome.status}`,
              );
              settle({
                ok: false,
                reason: `the ${old.name} turn did not complete`,
              });
              return;
            }
            const summary = lastText ?? resultText;
            settle(
              summary === undefined
                ? { ok: false, reason: `the ${old.name} turn gave no summary` }
                : {
                    ok: true,
                    summary: cutUtf8(summary, TRANSCRIPT_SUMMARY_MAX_BYTES),
                    usage,
                  },
            );
          },
          log: (message) =>
            this.diag(`turn ${start.turnId}: handoff: ${message}`),
        },
      );
      const summary = await result;
      server.onClose.delete(onClose);
      return turn.ended ? stopped : summary;
    } finally {
      turn.cancel = () => {};
    }
  }

  /** The turn token from `apiKeyHelper`, run as Claude Code's user with `HD_TURN_ID`. */
  private async turnToken(
    start: TurnStart,
    signal: AbortSignal,
  ): Promise<{ ok: true; token: string } | { ok: false; reason: string }> {
    const user = this.options.claudeUser;
    const env: Record<string, string | undefined> = {
      ...(this.options.env ?? process.env),
      HD_THREAD_ID: start.threadId,
      HD_TURN_ID: start.turnId,
    };
    for (const name of CREDENTIAL_ENV) delete env[name];
    if (user) env.HOME = user.home;
    const [command, args] = this.asClaudeUser("sh", [
      "-c",
      this.options.apiKeyHelper,
    ]);
    const run = await this.runHelper(command, args, {
      env,
      maxStdout: TOKEN_OUTPUT_MAX_BYTES,
      signal,
    });
    if (!run.ok) return { ok: false, reason: `apiKeyHelper ${run.reason}` };
    if (run.code !== 0) {
      return {
        ok: false,
        reason: `apiKeyHelper failed (${run.signal ? `signal ${run.signal}` : `exit code ${run.code}`})`,
      };
    }
    const token = run.stdout.toString("utf8").split("\n")[0]?.trim() ?? "";
    if (!TOKEN_PATTERN.test(token)) {
      return { ok: false, reason: "apiKeyHelper printed no turn token" };
    }
    return { ok: true, token };
  }

  /** All events of the transcript of a seed, page by page. */
  private async readTranscript(
    seed: TurnSeed,
    token: string,
    signal: AbortSignal,
  ): Promise<
    | {
        ok: true;
        events: TranscriptEvent[];
        /** The last session ID of each harness in the transcript. */
        sessions: Map<string, string>;
        /** The byte limit, when the pages are over it. `events` is then empty. */
        tooLarge?: number;
      }
    | { ok: false; reason: string }
  > {
    let base: URL;
    try {
      base = new URL(
        this.options.controlPlaneUrl ??
          new URL(this.options.anthropicBaseUrl).origin,
      );
    } catch {
      return { ok: false, reason: "the control plane URL is not valid" };
    }
    if (base.protocol !== "http:" && base.protocol !== "https:") {
      return { ok: false, reason: "the control plane URL is not HTTP" };
    }
    let events: TranscriptEvent[] = [];
    const sessions = new Map<string, string>();
    let tooLarge: number | undefined;
    let after: string | undefined;
    let bytes = 0;
    for (let page = 1; ; page++) {
      const url = new URL(TRANSCRIPT_ENDPOINT.path, base);
      url.searchParams.set("ref", seed.transcriptRef);
      if (after !== undefined) url.searchParams.set("after", after);
      url.searchParams.set("limit", String(TRANSCRIPT_PAGE_DEFAULT_LIMIT));
      let text: string;
      try {
        const response = await fetch(url, {
          method: TRANSCRIPT_ENDPOINT.method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/json",
          },
          // The token must not follow a redirect to another origin.
          redirect: "error",
          signal,
        });
        if (!response.ok) {
          await response.body?.cancel();
          return {
            ok: false,
            reason: `the control plane answered HTTP ${response.status} for transcript page ${page}`,
          };
        }
        text = await response.text();
      } catch (error) {
        return {
          ok: false,
          reason: signal.aborted
            ? "the transcript did not arrive in time"
            : `transcript page ${page} could not be read (${(error as Error).name})`,
        };
      }
      bytes += Buffer.byteLength(text);
      const maxBytes =
        this.options.seedTranscriptMaxBytes ?? SEED_TRANSCRIPT_MAX_BYTES;
      if (bytes > maxBytes && tooLarge === undefined) {
        // The handoff summary needs the last session of the old harness, so
        // the runner reads the rest of the pages, but keeps no events.
        tooLarge = maxBytes;
        events = [];
      }
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        return { ok: false, reason: `transcript page ${page} is not JSON` };
      }
      const parsed = TranscriptPageSchema.safeParse(json);
      if (!parsed.success) {
        return {
          ok: false,
          reason: `transcript page ${page} does not match the contract`,
        };
      }
      for (const item of parsed.data.items) {
        const event = item.event;
        if (event.kind === "session" && event.parentCallId === null) {
          sessions.set(event.harness, event.sessionId);
        }
        if (tooLarge === undefined) events.push(event);
      }
      const next = parsed.data.nextCursor;
      if (next === null) return { ok: true, events, sessions, tooLarge };
      if (next === after || parsed.data.items.length === 0) {
        return {
          ok: false,
          reason: `transcript page ${page} does not move forward`,
        };
      }
      after = next;
    }
  }

  /** Writes a new file as Claude Code's user, with mode 0600. */
  private async writeNewFile(
    file: HarnessFile,
    signal: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const [command, args] = this.asClaudeUser("sh", [
      "-c",
      WRITE_NEW_FILE,
      "sh",
      file.path,
    ]);
    const run = await this.runHelper(command, args, {
      env: this.options.env ?? process.env,
      stdin: file.content,
      maxStdout: 0,
      signal,
    });
    if (!run.ok) return { ok: false, reason: `the session file ${run.reason}` };
    if (run.code !== 0) {
      return {
        ok: false,
        reason: `the session file could not be written (${run.signal ? `signal ${run.signal}` : `exit code ${run.code}`})`,
      };
    }
    return { ok: true };
  }

  /**
   * Runs a short helper in its own process group, and gives its stdout (at
   * most `maxStdout` bytes). Its stderr is dropped, because it can hold a
   * value. An abort, or a stop of the turn, kills its group.
   */
  private runHelper(
    command: string,
    args: string[],
    options: {
      env: Record<string, string | undefined>;
      stdin?: string;
      maxStdout: number;
      signal: AbortSignal;
    },
  ): Promise<
    | {
        ok: true;
        code: number | null;
        signal: NodeJS.Signals | null;
        stdout: Buffer;
      }
    | { ok: false; reason: string }
  > {
    return new Promise((resolve) => {
      if (options.signal.aborted) {
        resolve({ ok: false, reason: "was stopped" });
        return;
      }
      let helper: ChildProcess;
      try {
        helper = spawn(command, args, {
          cwd: this.options.cwd,
          env: options.env,
          stdio: [
            options.stdin === undefined ? "ignore" : "pipe",
            "pipe",
            "ignore",
          ],
          detached: true,
        });
      } catch (error) {
        resolve({
          ok: false,
          reason: `could not start (${(error as Error).message})`,
        });
        return;
      }
      let done = false;
      const chunks: Buffer[] = [];
      let size = 0;
      const kill = () => {
        if (helper.pid !== undefined) this.signal(helper.pid, "SIGKILL");
      };
      const finish = (
        result:
          | {
              ok: true;
              code: number | null;
              signal: NodeJS.Signals | null;
              stdout: Buffer;
            }
          | { ok: false; reason: string },
      ) => {
        if (done) return;
        done = true;
        options.signal.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = () => {
        kill();
        finish({ ok: false, reason: "was stopped or took too long" });
      };
      // A stop of the turn aborts the signal (`seedSession`).
      options.signal.addEventListener("abort", onAbort);
      helper.stdout?.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > options.maxStdout) {
          kill();
          finish({ ok: false, reason: "printed too much" });
          return;
        }
        chunks.push(chunk);
      });
      helper.on("error", (error) => {
        finish({ ok: false, reason: `could not start (${error.message})` });
      });
      helper.on("close", (code, signal) => {
        finish({ ok: true, code, signal, stdout: Buffer.concat(chunks) });
      });
      if (options.stdin !== undefined) {
        helper.stdin?.on("error", () => {});
        helper.stdin?.end(options.stdin);
      }
    });
  }

  /**
   * Starts the harness for a turn. With `fileEntries` (when the runner has
   * an `envFile`) or a `pathFile`, a `perl` step after `setpriv` reads them
   * and the PATH on fd 3, puts them in the environment, and runs the
   * harness. The runner's own values are reserved names, so no entry can
   * change them. `seq` is the last `turn.event` seq that the runner already
   * sent for the turn, such as the handoff notice (#1091).
   */
  private launch(
    start: TurnStart,
    harness: AnyHarness,
    fileEntries?: EnvEntry[],
    seq = 0,
    handoffUsage?: TranscriptUsage,
  ): void {
    if (harness.kind === "server") {
      this.launchServerTurn(start, harness, fileEntries, seq, handoffUsage);
      return;
    }
    const user = this.options.claudeUser;
    const baseEnv = this.options.env ?? process.env;
    const plan = harness.plan(start, { home: user?.home ?? baseEnv.HOME });
    const state = harness.newState((message) =>
      this.diag(`turn ${start.turnId}: ${message}`),
    );
    const cannotStart = (message: string) => {
      this.diag(
        `turn ${start.turnId}: could not start ${harness.name}: ${message}`,
      );
      this.end(
        start.turnId,
        harness.outcome(state, { code: null, signal: null, spawnFailed: true }),
      );
    };
    if (plan.files.length > 0) {
      // No process harness gives files (#1064): pi writes its models.json
      // in its own start step (#1069). A harness that needs files must add
      // the write as Claude Code's user first.
      cannotStart("the runner cannot write the files of its plan");
      return;
    }
    let spawned: SpawnedHarness;
    try {
      spawned = this.spawnHarness(start, plan, fileEntries, harness.name);
    } catch (error) {
      cannotStart((error as Error).message);
      return;
    }
    const { child, cgroup } = spawned;
    const turn: RunningTurn = {
      start,
      harness,
      state,
      child,
      seq,
      cgroup,
      ended: false,
      handoffUsage,
    };
    this.running.set(start.turnId, turn);

    const lines = new LineDecoder();
    child.stdout?.on("data", (chunk: Buffer) => {
      for (const line of lines.push(chunk)) this.onHarnessLine(turn, line);
    });
    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
    });
    child.stdin?.on("error", () => {});
    child.on("error", (error) => {
      if (child.pid === undefined) turn.spawnFailed = true;
      this.diag(
        `turn ${start.turnId}: could not start ${harness.name}: ${error.message}`,
      );
    });
    child.on("close", (code, signal) => {
      this.running.delete(start.turnId);
      // A tool can outlive a turn that ended by itself. Its cgroup stays
      // until the unit stops.
      if (cgroup) removeCgroup(cgroup);
      if (turn.ended) return;
      turn.ended = true;
      const exit: HarnessExit = {
        code,
        signal,
        spawnFailed: turn.spawnFailed === true,
      };
      if (!harness.inputDone(state) && stderrTail)
        this.diag(
          `turn ${start.turnId}: ${harness.name} stderr: ${stderrTail.trim()}`,
        );
      this.end(start.turnId, harness.outcome(state, exit));
    });

    if (plan.endStdin) child.stdin?.end(plan.stdin);
    else child.stdin?.write(plan.stdin);
  }

  /**
   * Starts the process of a plan as Claude Code's user, in its own process
   * group and, with `cgroupDir`, in a new cgroup. The environment has the
   * turn's `HD_THREAD_ID` and `HD_TURN_ID`, and no credential variable, so
   * the harness gets only the turn token of `start.turnId` from
   * `apiKeyHelper`. Throws if the process cannot start.
   */
  private spawnHarness(
    start: Pick<TurnStart, "threadId" | "turnId"> | undefined,
    plan: Pick<HarnessPlan, "command" | "args" | "env" | "unsetEnv">,
    fileEntries: EnvEntry[] | undefined,
    name: string,
  ): SpawnedHarness {
    // PATH is a reserved name, so no file entry has it. It reaches the
    // harness through the `perl` step, after `setpriv`: a husk folder in the
    // spawn's PATH would let `husk` choose what the runner starts with its
    // capabilities.
    const path = this.agentPath(
      start ? `turn ${start.turnId}` : `the ${name} server`,
      name,
    );
    // The runner ignores `start.ghToken` (#1003): the turn's gh token never
    // goes into the harness's environment. The husk's gh wrapper gets it
    // from the relay for each command (#269).
    const turnEntries: EnvEntry[] =
      path === undefined ? [] : [{ name: "PATH", value: path }];
    const entries =
      turnEntries.length === 0
        ? fileEntries
        : [...(fileEntries ?? []), ...turnEntries];
    const user = this.options.claudeUser;
    const baseEnv = this.options.env ?? process.env;
    const env: Record<string, string | undefined> = {
      ...baseEnv,
      ...plan.env,
      // The turn's own thread ID (#612), so an agent in a shared husk can
      // make its worktree at /workspace/worktrees/<thread-id>. It is not a
      // secret, and it replaces any value in the runner's own environment.
      HD_THREAD_ID: start?.threadId,
      // The turn's own ID (#619), so that `apiKeyHelper` and the other
      // helpers can name their turn in the relay header `x-hd-turn-id`
      // (#616). The runner sets it for every turn, also when `turn.start`
      // has no `turnIdEnv`, and it replaces any value in its own environment.
      HD_TURN_ID: start?.turnId,
    };
    // A server is not the process of one turn: it gets no turn IDs (#1066).
    if (!start) {
      delete env.HD_THREAD_ID;
      delete env.HD_TURN_ID;
    }
    for (const name of [...CREDENTIAL_ENV, ...plan.unsetEnv]) delete env[name];

    if (user) env.HOME = user.home;

    let child: ChildProcess;
    let cgroup: string | undefined;
    try {
      let [command, commandArgs] = entries
        ? this.asClaudeUser("perl", [
            "-e",
            APPLY_ENV,
            "--",
            plan.command,
            ...plan.args,
          ])
        : this.asClaudeUser(plan.command, plan.args);
      if (this.options.cgroupDir) {
        // A shell moves itself into the turn's new cgroup, then runs the
        // harness, so every process the turn starts begins in that cgroup. If
        // the move fails, nothing starts.
        cgroup = join(
          this.options.cgroupDir,
          `${start ? "turn" : "server"}-${randomUUID()}`,
        );
        mkdirSync(cgroup);
        commandArgs = [
          "-c",
          'echo 0 > "$0/cgroup.procs" && exec "$@"',
          cgroup,
          command,
          ...commandArgs,
        ];
        command = "sh";
      }
      child = spawn(command, commandArgs, {
        cwd: this.options.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe", ...(entries ? ["pipe" as const] : [])],
        // Its own process group, so a stop's SIGTERM also reaches its tools.
        detached: true,
      });
    } catch (error) {
      if (cgroup) removeCgroup(cgroup);
      throw error;
    }
    if (entries) {
      const pipe = child.stdio[3] as Writable;
      // EPIPE if the step exits before it reads, for example if perl is missing.
      pipe.on("error", () => {});
      pipe.end(
        entries.map(({ name, value }) => `${name}\0${value}\0`).join(""),
      );
    }
    const given: Record<string, string> = {};
    for (const [name, value] of Object.entries(env)) {
      if (value !== undefined) given[name] = value;
    }
    for (const { name, value } of entries ?? []) given[name] = value;
    return { child, cgroup, env: given };
  }

  /**
   * Reads `envFile` as Claude Code's user, so a symbolic link in the file's
   * place cannot read the runner's own files. Gives its entries without
   * reserved names, or none if the file is missing, does not parse, its
   * entries are over `ENV_TOTAL_MAX_BYTES`, or the read does not end in
   * `envFileTimeoutMs`. The read is asynchronous, so a
   * blocked or stopped helper cannot block the runner, and at the deadline the
   * runner kills the helper's process group. Diagnostics never contain a value.
   */
  private readEnvFile(
    turnId: string,
    path: string,
    turn: StartingTurn,
  ): Promise<EnvEntry[]> {
    const startsWithout = (reason: string) =>
      this.diag(`turn ${turnId}: the turn starts without ${path}: ${reason}`);
    return new Promise((resolve) => {
      const [command, args] = this.asClaudeUser("sh", [
        "-c",
        READ_ENV_FILE,
        "sh",
        path,
        String(ENV_FILE_MAX_BYTES + 1),
      ]);
      let helper: ChildProcess;
      try {
        // Its own process group, so the runner can kill it and its children.
        helper = spawn(command, args, {
          stdio: ["ignore", "pipe", "ignore"],
          detached: true,
        });
      } catch (error) {
        startsWithout(`it could not be read (${(error as Error).message})`);
        resolve([]);
        return;
      }
      let done = false;
      const chunks: Buffer[] = [];
      let size = 0;
      const finish = (entries: EnvEntry[], kill = false) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        helper.stdout?.destroy();
        if (kill && helper.pid !== undefined)
          this.signal(helper.pid, "SIGKILL");
        resolve(entries);
      };
      const timeoutMs = this.options.envFileTimeoutMs ?? 5000;
      const timer = setTimeout(() => {
        startsWithout(`it could not be read in ${timeoutMs} ms`);
        finish([], true);
      }, timeoutMs);
      turn.cancel = () => finish([], true);
      helper.stdout?.on("data", (chunk: Buffer) => {
        size += chunk.length;
        chunks.push(chunk);
        if (size > ENV_FILE_MAX_BYTES) {
          startsWithout(`it has more than ${ENV_FILE_MAX_BYTES} bytes`);
          finish([], true);
        }
      });
      helper.on("error", (error) => {
        startsWithout(`it could not be read (${error.message})`);
        finish([]);
      });
      helper.on("close", (code, signal) => {
        if (done) return;
        if (code === ENV_FILE_MISSING) {
          startsWithout("it does not exist");
          finish([]);
        } else if (code !== 0) {
          startsWithout(
            `it could not be read (${signal ? `signal ${signal}` : `exit code ${code}`})`,
          );
          finish([]);
        } else {
          const text = decodeUtf8(Buffer.concat(chunks));
          const parsed = text === undefined ? undefined : parseEnvFile(text);
          if (parsed === undefined) startsWithout("it is not valid UTF-8");
          else if (!parsed.ok) {
            startsWithout(`it does not parse at line ${parsed.line}`);
          }
          const entries = parsed?.ok
            ? this.withoutReserved(turnId, path, parsed.entries)
            : [];
          // A backstop for the control plane's check (#111): a larger
          // environment can make exec fail with E2BIG.
          const bytes = entries.reduce(
            (sum, e) =>
              sum + Buffer.byteLength(e.name) + Buffer.byteLength(e.value),
            0,
          );
          if (bytes > ENV_TOTAL_MAX_BYTES) {
            startsWithout(
              `its entries have ${bytes} bytes, more than ${ENV_TOTAL_MAX_BYTES}`,
            );
            finish([]);
          } else finish(entries);
        }
      });
    });
  }

  /** Drops reserved names (`isReservedEnvName()`), and names them in a diagnostic. */
  private withoutReserved(
    turnId: string,
    path: string,
    entries: EnvEntry[],
  ): EnvEntry[] {
    const kept: EnvEntry[] = [];
    const skipped: string[] = [];
    for (const entry of entries) {
      if (isReservedEnvName(entry.name)) skipped.push(entry.name);
      else kept.push(entry);
    }
    if (skipped.length > 0) {
      this.diag(
        `turn ${turnId}: skipped reserved names in ${path}: ${skipped.join(", ")}`,
      );
    }
    return kept;
  }

  /**
   * The PATH for Claude Code from `pathFile`, or `fallbackPath()` if the file
   * is missing or not valid. Undefined without `pathFile`. The file is
   * root's, so the runner reads it itself; it reads only a regular file.
   */
  private agentPath(label: string, name: string): string | undefined {
    const file = this.options.pathFile;
    if (!file) return undefined;
    let reason: string;
    try {
      const stat = statSync(file);
      if (!stat.isFile()) reason = "it is not a regular file";
      else if (stat.size > AGENT_PATH_MAX_LENGTH) reason = "it is too long";
      else {
        const path = parseAgentPath(readFileSync(file, "utf8"));
        if (path) return path;
        reason = "it is not a list of absolute folders";
      }
    } catch (error) {
      reason =
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? "it does not exist"
          : `it could not be read (${(error as Error).message})`;
    }
    const env = this.options.env ?? process.env;
    const home = this.options.claudeUser?.home ?? env.HOME ?? "/";
    this.diag(
      `${label}: ${name} gets the fallback PATH, not ${file}: ${reason}`,
    );
    return fallbackPath(env.PATH, home);
  }

  private onHarnessLine(turn: RunningTurn, line: string): void {
    if (turn.ended) return;
    const { turnId } = turn.start;
    this.options.onHarnessLine?.(turnId, line);
    // The `events` shape: the transcript events of one line, under one
    // `seq`. The control plane removes a start of a secret at each cut of
    // these events before it masks them (#1140). A line with no event takes
    // no `seq`.
    this.deliverEvents(turn, turn.harness.translate(line, turn.state));
    // One message per process: closing stdin lets the harness exit cleanly.
    if (turn.harness.inputDone(turn.state)) turn.child.stdin?.end();
  }

  /**
   * Sends the transcript events of one harness line or server event as one
   * `turn.event`, with the usage of the handoff turn in the first `result`.
   */
  private deliverEvents(
    turn: { start: TurnStart; seq: number; handoffUsage?: TranscriptUsage },
    translated: TranscriptEvent[],
  ): void {
    const { turnId } = turn.start;
    let events = translated;
    const handoffUsage = turn.handoffUsage;
    if (handoffUsage && events.some((event) => event.kind === "result")) {
      // The handoff turn is a part of this turn, so its usage counts in the
      // turn's usage, such as for the cost notice of a switch (#1061 Q4 A).
      turn.handoffUsage = undefined;
      events = events.map((event) =>
        event.kind === "result"
          ? {
              ...event,
              usage: event.usage
                ? addUsage(event.usage, handoffUsage)
                : handoffUsage,
            }
          : event,
      );
    }
    if (events.length > TRANSCRIPT_EVENTS_MAX) {
      this.diag(
        `turn ${turnId}: a harness line gave ${events.length} events; the runner sends the first ${TRANSCRIPT_EVENTS_MAX}`,
      );
      events.length = TRANSCRIPT_EVENTS_MAX;
    }
    if (events.length > 0) this.sendEvents(turnId, ++turn.seq, events);
  }

  /** Sends one `turn.event` in the `events` shape. */
  private sendEvents(
    turnId: string,
    seq: number,
    events: TranscriptEvent[],
  ): void {
    const turnEvent: RunnerTurnEvent = {
      type: "turn.event",
      turnId,
      seq,
      events,
    };
    // The event reaches the disk before it is sent, so a disconnect or
    // runner restart cannot lose it (up to eventBufferMaxBytes).
    this.events.append(turnEvent);
    if (this.channel?.liveTurns.has(turnId)) {
      this.emitTo(this.channel, turnEvent);
    }
  }

  /**
   * Runs a turn on a server harness (#1066): starts the server if none
   * runs, gets the turn token from `apiKeyHelper` as Claude Code's user, and
   * gives both to the harness. The token stays in memory: the harness puts
   * it only into the server's stdin pipe.
   */
  private launchServerTurn(
    start: TurnStart,
    harness: ServerHarness,
    fileEntries: EnvEntry[] | undefined,
    seq: number,
    handoffUsage: TranscriptUsage | undefined,
  ): void {
    const { turnId } = start;
    const turn: RunningServerTurn = {
      start,
      harness,
      seq,
      ended: false,
      handoffUsage,
      startAbort: new AbortController(),
    };
    this.serverTurns.set(turnId, turn);
    const fail = (reason: string) => {
      this.diag(`turn ${turnId}: could not start ${harness.name}: ${reason}`);
      this.endServerTurn(turn, {
        status: "failed",
        reason: CANNOT_START_SERVER(harness.name),
      });
    };
    void (async () => {
      let server: RunningServer;
      try {
        server = await this.ensureServer(harness);
      } catch (error) {
        fail((error as Error).message);
        return;
      }
      if (turn.ended) return;
      turn.server = server;
      server.turns.add(turnId);
      const [ready, token] = await Promise.all([
        server.ready,
        this.turnToken(start, turn.startAbort.signal),
      ]);
      if (turn.ended) return;
      if (!ready || server.closed) {
        fail("the server did not become ready");
        return;
      }
      if (!token.ok) {
        this.diag(`turn ${turnId}: no turn token: ${token.reason}`);
        this.endServerTurn(turn, {
          status: "failed",
          reason: `The agent runner could not get the turn token: ${token.reason}.`,
        });
        return;
      }
      turn.turn = harness.runTurn(
        server.handle,
        { start, token: token.token, env: fileEntries ?? [] },
        {
          events: (events) => {
            if (!turn.ended) this.deliverEvents(turn, events);
          },
          end: (outcome) => this.endServerTurn(turn, outcome),
          log: (message) => this.diag(`turn ${turnId}: ${message}`),
        },
      );
    })();
  }

  /** Ends a server turn with an outcome, once. */
  private endServerTurn(turn: RunningServerTurn, outcome: TurnOutcome): void {
    if (turn.ended) return;
    turn.ended = true;
    turn.startAbort.abort();
    const { turnId } = turn.start;
    if (this.serverTurns.get(turnId) === turn) this.serverTurns.delete(turnId);
    turn.server?.turns.delete(turnId);
    this.end(turnId, outcome);
  }

  /**
   * `turn.stop` of a server turn: ends it at once, and asks the server to
   * abort it. If the server does not settle the turn in `killGraceMs`, the
   * runner kills the server's cgroup, as for a Claude Code process, which
   * also ends the other turns on that server.
   */
  private stopServerTurn(turn: RunningServerTurn, outcome: TurnOutcome): void {
    if (turn.ended) return;
    this.endServerTurn(turn, outcome);
    const server = turn.server;
    const handle = turn.turn;
    if (!server || !handle) return;
    handle.abort();
    const timer = setTimeout(() => {
      if (handle.settled || server.closed) return;
      this.diag(
        `turn ${turn.start.turnId}: ${server.harness.name} did not stop the turn in time, so the runner stops ${server.harness.name}`,
      );
      this.killServer(server);
    }, this.options.killGraceMs ?? 5000);
    timer.unref?.();
  }

  /** The running server of a harness, or a new one. */
  private ensureServer(harness: ServerHarness): Promise<RunningServer> {
    const running = this.servers.get(harness.id);
    if (running && !running.closed && !running.killed) {
      return Promise.resolve(running);
    }
    const pending = this.serverStarts.get(harness.id);
    if (pending) return pending;
    const started = (async () => {
      try {
        const port = await freePort();
        return this.startServer(harness, port);
      } finally {
        this.serverStarts.delete(harness.id);
      }
    })();
    this.serverStarts.set(harness.id, started);
    return started;
  }

  /**
   * Starts the server of a harness as Claude Code's user, through
   * `spawnHarness()`, in its own cgroup, with no turn IDs and no credential
   * variable. Its stdin stays open for the control lines of the harness.
   * Its stdout and stderr are dropped, because they can hold a value. When
   * it exits, each turn on it fails, and the next turn starts a new one.
   */
  private startServer(harness: ServerHarness, port: number): RunningServer {
    const plan = harness.serverPlan({ home: this.harnessHome(), port });
    let spawned: SpawnedHarness;
    try {
      spawned = this.spawnHarness(undefined, plan, undefined, harness.name);
    } catch (error) {
      plan.cleanup();
      throw error;
    }
    const { child, cgroup } = spawned;
    const startAbort = new AbortController();
    const server: RunningServer = {
      harness,
      spawned,
      plan,
      handle: {
        url: plan.url,
        authorization: plan.authorization,
        env: spawned.env ?? {},
        control: (message) => {
          if (server.closed) return;
          child.stdin?.write(`${JSON.stringify(message)}\n`);
        },
        fail: (reason) => {
          // A stop of the server also ends its event stream.
          if (server.closed || server.killed) return;
          this.diag(`${harness.name}: ${reason}; the runner stops it`);
          this.killServer(server);
        },
      },
      ready: Promise.resolve(false),
      turns: new Set(),
      closed: false,
      onClose: new Set(),
      killed: false,
      startAbort,
    };
    this.servers.set(harness.id, server);
    child.stdout?.on("data", () => {});
    child.stderr?.on("data", () => {});
    child.stdin?.on("error", () => {});
    child.on("error", (error) => {
      this.diag(`could not start ${harness.name}: ${error.message}`);
    });
    child.on("close", (code, signal) => {
      server.closed = true;
      startAbort.abort();
      if (this.servers.get(harness.id) === server)
        this.servers.delete(harness.id);
      harness.disconnect(server.handle);
      plan.cleanup();
      if (cgroup) removeCgroup(cgroup);
      const how = signal ? `signal ${signal}` : `exit code ${code}`;
      this.diag(`${harness.name} exited (${how})`);
      for (const listener of [...server.onClose]) listener(how);
      for (const turnId of [...server.turns]) {
        const turn = this.serverTurns.get(turnId);
        if (!turn) continue;
        this.endServerTurn(turn, {
          status: "failed",
          reason: `${harness.name} exited while the turn ran (${how}).`,
        });
      }
    });
    const timeoutMs = this.options.serverStartTimeoutMs ?? 60_000;
    server.ready = harness
      .connect(
        server.handle,
        AbortSignal.any([startAbort.signal, AbortSignal.timeout(timeoutMs)]),
      )
      .catch(() => false)
      .then((ok) => {
        if (!ok && !server.closed) {
          this.diag(`${harness.name} did not become ready in ${timeoutMs} ms`);
          this.killServer(server);
        }
        return ok && !server.closed;
      });
    return server;
  }

  /** Stops a server: SIGTERM, then its cgroup or process group after the grace time. */
  private killServer(server: RunningServer): void {
    if (server.closed || server.killed) return;
    server.killed = true;
    server.startAbort.abort();
    server.spawned.child.stdin?.end();
    this.kill(server.spawned);
  }

  private stop(turnId: string, outcome: TurnOutcome): void {
    const serverTurn = this.serverTurns.get(turnId);
    if (serverTurn) {
      this.stopServerTurn(serverTurn, outcome);
      return;
    }
    const turn = this.running.get(turnId) ?? this.starting.get(turnId);
    if (!turn || turn.ended) return;
    turn.ended = true;
    if ("cancel" in turn) turn.cancel();
    else this.kill(turn);
    this.end(turnId, outcome);
  }

  /**
   * Sends SIGTERM to Claude Code's process group, so Claude Code can stop
   * its tools. After the grace time, it kills every process left in the
   * turn's cgroup, or without a cgroup, in the group. The group can outlive
   * its leader: a tool that ignores SIGTERM stays after Claude Code exits.
   * A tool in a new session is not in the group, but it is in the cgroup.
   */
  private kill(turn: SpawnedHarness): void {
    const group = turn.child.pid;
    if (group === undefined) return;
    this.signal(group, "SIGTERM");
    const timer = setTimeout(() => {
      if (turn.cgroup) this.killCgroup(turn.cgroup);
      else if (groupExists(group)) this.signal(group, "SIGKILL");
    }, this.options.killGraceMs ?? 5000);
    timer.unref?.();
  }

  /** Sends SIGKILL to every process in a turn's cgroup, then removes it once it is empty. */
  private killCgroup(cgroup: string): void {
    try {
      writeFileSync(join(cgroup, "cgroup.kill"), "1");
    } catch (error) {
      // ENOENT: the turn ended and its empty cgroup is already gone.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.diag(`could not kill ${cgroup}: ${(error as Error).message}`);
      }
      return;
    }
    // The processes exit soon after cgroup.kill, but not at once.
    let tries = 0;
    const remove = () => {
      if (removeCgroup(cgroup) || ++tries >= 50) return;
      setTimeout(remove, 100).unref?.();
    };
    remove();
  }

  /**
   * Runs a command as `claudeUser` through `setpriv`, which also clears every
   * capability set and sets no_new_privs, so nothing it runs can gain
   * privileges. Dropping the bounding set needs the runner's CAP_SETPCAP. With Node's `uid` and `gid` alone,
   * Claude Code would keep the runner's CAP_SETUID: Linux clears ambient
   * capabilities on a user change only when the old user is root.
   */
  private asClaudeUser(command: string, args: string[]): [string, string[]] {
    const user = this.options.claudeUser;
    if (!user) return [command, args];
    return [
      "setpriv",
      [
        `--reuid=${user.uid}`,
        `--regid=${user.gid}`,
        "--clear-groups",
        "--no-new-privs",
        "--bounding-set=-all",
        "--inh-caps=-all",
        "--ambient-caps=-all",
        "--",
        command,
        ...args,
      ],
    ];
  }

  private signal(group: number, signal: "SIGTERM" | "SIGKILL"): void {
    if (!this.options.claudeUser) {
      try {
        process.kill(-group, signal);
      } catch {
        // The group has already exited.
      }
      return;
    }
    // Without CAP_KILL the runner cannot signal another user's processes, so
    // a helper that runs as Claude Code's user sends the signal.
    const [command, args] = this.asClaudeUser("kill", [
      "-s",
      signal.slice(3),
      "--",
      `-${group}`,
    ]);
    const helper = spawn(command, args, { stdio: "ignore" });
    helper.on("error", (error) => {
      this.diag(`could not send ${signal} to Claude Code: ${error.message}`);
    });
  }

  private end(turnId: string, outcome: TurnOutcome): void {
    const ended: TurnEnded = { type: "turn.ended", turnId, outcome };
    // The outcome reaches the disk before `turn.ended` is sent.
    this.log.saveEnded(ended);
    if (this.channel?.liveTurns.has(turnId)) {
      this.emitTo(this.channel, ended);
    }
    this.channel?.liveTurns.delete(turnId);
    if (!this.hasActiveTurns()) {
      clearTimeout(this.detachTimer);
      this.detachTimer = undefined;
    }
  }

  private emitTo(ch: ActiveChannel, message: AgentRunnerOutputLine): void {
    if (this.channel !== ch) return;
    try {
      ch.send(encodeLine(message));
    } catch {
      // The connection is closing; `closed()` follows.
    }
  }
}

/** The text of UTF-8 bytes, or undefined if they are not valid UTF-8. A BOM stays in the text. */
function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return undefined;
  }
}

/**
 * The cgroup v2 directory of this process, such as
 * `/sys/fs/cgroup/system.slice/agent-runner.service`. The runner can make
 * turn cgroups in it only when systemd delegates it (`Delegate=yes`).
 */
export function ownCgroupDir(): string {
  const line = readFileSync("/proc/self/cgroup", "utf8")
    .split("\n")
    .find((l) => l.startsWith("0::"));
  if (!line) throw new Error("this process is not in a cgroup v2 hierarchy");
  return join("/sys/fs/cgroup", line.slice(3));
}

/** Removes an empty turn cgroup. Returns false while a process is left in it. */
function removeCgroup(cgroup: string): boolean {
  try {
    rmdirSync(cgroup);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** True while a process group has a process, even one of another user. */
function groupExists(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A free TCP port on 127.0.0.1, for a server harness. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() =>
        port > 0 ? resolve(port) : reject(new Error("no free port")),
      );
    });
  });
}
